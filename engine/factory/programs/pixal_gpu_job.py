#!/usr/bin/env python3
"""Exclusive GPU worker for local Pixal3D geometry + closed-shell extraction (#1970).

Submitted via `node engine/heavy.mjs submit ml --vram <mb> --exclusive -- /usr/bin/python3 -B pixal_gpu_job.py <spec.json>`.
Runs two clean subprocesses sequentially so the OS frees 100% of Pixal3D's ~20 GB host RAM + VRAM between
`pixal_geom.py` and `pixal_shell.py`, while holding one exclusive heavy queue lease.
"""

import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

ACTIVE_CHILD = None


def _forward_signal(signum, _frame):
    if ACTIVE_CHILD is not None and ACTIVE_CHILD.poll() is None:
        try:
            ACTIVE_CHILD.terminate()
        except OSError:
            pass
    sys.exit(128 + signum)


signal.signal(signal.SIGTERM, _forward_signal)
signal.signal(signal.SIGINT, _forward_signal)


def query_gpu_free_mib():
    out = subprocess.check_output(
        ['nvidia-smi', '--query-gpu=memory.free', '--format=csv,noheader,nounits'],
        text=True,
    ).splitlines()[0].strip()
    return int(out)


def check_live_host_ram(min_avail_ram_mb, max_psi):
    """Re-verify host MemAvailable, cgroup v2 effective headroom (excluding inactive_file), and PSI right before inference."""
    problems = []
    if min_avail_ram_mb > 0:
        try:
            meminfo = Path('/proc/meminfo').read_text(encoding='utf-8')
            m = re.search(r'^MemAvailable:\s+(\d+)\s+kB', meminfo, re.M)
            if m:
                avail_mb = int(m.group(1)) // 1024
                if avail_mb < min_avail_ram_mb:
                    problems.append(f'only {avail_mb} MiB host RAM available (need >= {min_avail_ram_mb} MiB)')
        except OSError:
            pass
        try:
            cg_line = Path('/proc/self/cgroup').read_text(encoding='utf-8').splitlines()[0].strip()
            rel = cg_line.split('::')[-1]
            if rel:
                base = (
                    Path(f"/sys/fs/cgroup{rel.split('/app-t3code-agents.slice')[0]}/app-t3code-agents.slice")
                    if '/app-t3code-agents.slice' in rel
                    else Path(f'/sys/fs/cgroup{rel}')
                )
                cur_raw = (base / 'memory.current').read_text(encoding='utf-8').strip()
                if cur_raw.isdigit():
                    cur = int(cur_raw)
                    inactive = 0
                    stat_path = base / 'memory.stat'
                    if stat_path.exists():
                        ms = re.search(r'^inactive_file\s+(\d+)', stat_path.read_text(encoding='utf-8'), re.M)
                        if ms:
                            inactive = int(ms.group(1))
                    eff = max(0, cur - inactive)
                    limits = []
                    for fname in ('memory.high', 'memory.max'):
                        lp = base / fname
                        if lp.exists():
                            val = lp.read_text(encoding='utf-8').strip()
                            if val.isdigit():
                                limits.append(int(val))
                    if limits:
                        lim = min(limits)
                        headroom_mb = max(0, (lim - eff) // (1024 * 1024))
                        if headroom_mb < min_avail_ram_mb:
                            problems.append(
                                f'only {headroom_mb} MiB cgroup memory headroom remaining (need >= {min_avail_ram_mb} MiB)'
                            )
        except OSError:
            pass
    if max_psi > 0:
        try:
            psi_line = Path('/proc/pressure/memory').read_text(encoding='utf-8').splitlines()[0].strip()
            mp = re.search(r'avg10=([\d.]+)', psi_line)
            if mp and float(mp.group(1)) > max_psi:
                problems.append(f'host memory pressure PSI avg10={mp.group(1)}% exceeds {max_psi}%')
        except OSError:
            pass
    return problems


def run_measured(cmd, env):
    """Run one GPU subprocess while polling nvidia-smi for process and board peak VRAM."""
    global ACTIVE_CHILD
    t0 = time.monotonic()
    proc = subprocess.Popen(cmd, env=env)
    ACTIVE_CHILD = proc
    peak_proc = 0
    peak_board = 0
    try:
        while proc.poll() is None:
            try:
                apps = subprocess.check_output(
                    ['nvidia-smi', '--query-compute-apps=pid,used_gpu_memory', '--format=csv,noheader,nounits'],
                    text=True,
                )
                own = sum(
                    int(m.strip())
                    for pid, m in (l.split(',') for l in apps.splitlines() if ',' in l)
                    if pid.strip().isdigit() and int(pid.strip()) == proc.pid and m.strip().isdigit()
                )
                board = int(
                    subprocess.check_output(
                        ['nvidia-smi', '--query-gpu=memory.used', '--format=csv,noheader,nounits'],
                        text=True,
                    ).splitlines()[0].strip()
                )
                peak_proc = max(peak_proc, own)
                peak_board = max(peak_board, board)
            except Exception:
                pass
            try:
                proc.wait(timeout=0.25)
            except subprocess.TimeoutExpired:
                pass
        return {
            'exit': int(proc.returncode),
            'seconds': round(time.monotonic() - t0, 3),
            'process_peak_MiB': peak_proc,
            'card_peak_MiB': peak_board,
        }
    finally:
        ACTIVE_CHILD = None


def main():
    if len(sys.argv) < 2:
        raise SystemExit('usage: pixal_gpu_job.py <spec.json>')
    spec = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
    out_dir = Path(spec['out'])
    out_dir.mkdir(parents=True, exist_ok=True)
    min_free_mb = int(spec.get('min_free_mb', 20500))
    min_avail_ram_mb = int(spec.get('min_avail_ram_mb', 12288))
    max_psi = float(spec.get('max_mem_psi_avg10', 25.0))

    free_mb = query_gpu_free_mib()
    if free_mb < min_free_mb:
        print(
            f'pixal_gpu_job: only {free_mb} MiB of GPU video memory free immediately before inference (need at least {min_free_mb} MiB)',
            file=sys.stderr,
            flush=True,
        )
        sys.exit(3)

    ram_problems = check_live_host_ram(min_avail_ram_mb, max_psi)
    if ram_problems:
        print(
            f"pixal_gpu_job: insufficient host memory immediately before inference: {'; '.join(ram_problems)}",
            file=sys.stderr,
            flush=True,
        )
        sys.exit(3)

    home = spec['local_gen_home']
    Path(home).mkdir(parents=True, exist_ok=True)
    tmpdir = os.environ.get('TMPDIR') or home
    Path(tmpdir).mkdir(parents=True, exist_ok=True)

    clean_env = {
        'PATH': '/usr/local/bin:/usr/bin:/bin',
        'HOME': home,
        'TMPDIR': tmpdir,
        'HF_HUB_OFFLINE': '1',
        'OMP_NUM_THREADS': str(spec.get('omp_threads', 6)),
        'ATTN_BACKEND': spec.get('attn_backend', 'flash_attn'),
        'PIXAL3D_DIR': spec['pixal_dir'],
        'PIXAL3D_NAF_DIR': spec['naf_dir'],
        'PYTORCH_CUDA_ALLOC_CONF': 'expandable_segments:True',
    }
    if os.environ.get('CUDA_VISIBLE_DEVICES'):
        clean_env['CUDA_VISIBLE_DEVICES'] = os.environ['CUDA_VISIBLE_DEVICES']

    plan_path = out_dir / 'geom-plan.json'
    plan = {
        'views_dir': spec['views_dir'],
        'model': spec['model'],
        'out': str(out_dir),
        'seed': int(spec.get('seed', 42)),
        'resolution': int(spec.get('resolution', 1536)),
        'max_tokens': int(spec.get('max_tokens', 49152)),
        'low_vram': bool(spec.get('low_vram', True)),
        'sparse_projection': bool(spec.get('sparse_projection', True)),
    }
    plan_path.write_text(json.dumps(plan, indent=2) + '\n', encoding='utf-8')

    here = Path(__file__).resolve().parent
    geom_cmd = [spec['python'], '-u', '-B', str(here / 'pixal_geom.py'), str(plan_path)]
    geom_res = run_measured(geom_cmd, clean_env)
    if geom_res['exit'] != 0:
        sys.exit(geom_res['exit'])

    run_doc = json.loads((out_dir / 'run.json').read_text(encoding='utf-8'))
    actual_res = int(run_doc['actual_resolution'])

    shell_env = {
        'PATH': '/usr/local/bin:/usr/bin:/bin',
        'HOME': home,
        'TMPDIR': tmpdir,
    }
    if os.environ.get('CUDA_VISIBLE_DEVICES'):
        shell_env['CUDA_VISIBLE_DEVICES'] = os.environ['CUDA_VISIBLE_DEVICES']
    shell_cmd = [
        spec['python'],
        '-u',
        '-B',
        '-W',
        'ignore',
        str(here / 'pixal_shell.py'),
        str(actual_res),
        str(out_dir),
        str(int(spec.get('target', 1_000_000))),
    ]
    shell_res = run_measured(shell_cmd, shell_env)
    if shell_res['exit'] != 0:
        sys.exit(shell_res['exit'])

    report = {
        'geom': geom_res,
        'shell': shell_res,
        'actual_resolution': actual_res,
        'process_peak_MiB': max(geom_res['process_peak_MiB'], shell_res['process_peak_MiB']),
        'card_peak_MiB': max(geom_res['card_peak_MiB'], shell_res['card_peak_MiB']),
    }
    tmp = out_dir / f'gpu-report.{os.getpid()}.part.json'
    tmp.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    tmp.replace(out_dir / 'gpu-report.json')
    print(json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
