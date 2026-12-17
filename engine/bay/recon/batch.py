"""Runs the hand-written reader over every front of an area, unchanged, and says what each step did. It reads nothing itself.

    batch.py cpu1 [ID ...]   # unroll.py, then groundfloor.py look: what needs no GPU, 3 fronts at a time, skipping what is already made
    batch.py cpu2 [ID ...]   # after detect.py and groundfloor.py find: parse.py, groundfloor.py read and onto, check_parsed.py
    batch.py sheet OUTDIR [ID ...]   # one contact sheet a merged front: parse.py's picture of the merged front, in OUTDIR/ID.png
    batch.py table OUT.json          # the table: one row a front, read from the files the steps wrote
    batch.py gpu FOLDER_ROOT # on the GPU machine: detect.py then groundfloor.py find for every front in FOLDER_ROOT/unrolled and FOLDER_ROOT/ground

A step that fails is recorded in ROOT/batch.json with its error and the batch goes on. Seconds are wall time, per front and step.
This file changes no rule of the reader: it only runs the steps in order and keeps their times."""
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import world

LOCK = threading.Lock()

HERE = Path(__file__).parent
PY = sys.executable
LOG = world.ROOT / 'batch.json'


def ids():
    return [f['id'] for f in json.loads((world.ROOT / 'fronts/index.json').read_text())['fronts']]


def note(front, step, **what):
    with LOCK:
        log = json.loads(LOG.read_text()) if LOG.exists() else {}
        log.setdefault(front, {})[step] = what
        LOG.write_text(json.dumps(log, indent=1))


def run(front, step, cmd, made, cwd=None):
    """Runs one step unless `made` exists. Returns True when its output is there."""
    if Path(made).exists():
        return True
    t = time.time()
    p = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd, env={**os.environ, 'VW_RECON': str(world.ROOT), 'OPENBLAS_NUM_THREADS': '2', 'OMP_NUM_THREADS': '2'})
    took = round(time.time() - t, 1)
    if p.returncode or not Path(made).exists():
        note(front, step, ok=False, seconds=took, error=(p.stderr or p.stdout).strip().splitlines()[-1:] or ['no output'], tail=(p.stderr + p.stdout)[-1500:])
        print(front, step, 'FAILED', took, 's', flush=True)
        return False
    note(front, step, ok=True, seconds=took)
    print(front, step, 'ok', took, 's', flush=True)
    return True


def cpu1(front):
    fr = world.ROOT / f'fronts/{front}.json'
    if run(front, 'unroll', [PY, str(HERE / 'unroll.py'), front, str(fr)], world.ROOT / f'unrolled/{front}/unrolled.json'):
        run(front, 'look', [PY, str(HERE / 'groundfloor.py'), 'look', front, str(fr)], world.ROOT / f'ground/{front}/look.json')


def cpu2(front):
    fr = world.ROOT / f'fronts/{front}.json'
    if not (world.ROOT / f'unrolled/{front}/detections.json').exists():
        note(front, 'parse', ok=False, seconds=0, error=['no detections.json: detect.py did not run on this front'])
        return
    run(front, 'parse', [PY, str(HERE / 'parse.py'), front, str(fr)], world.ROOT / f'parsed/{front}.json')
    if not (world.ROOT / f'ground/{front}/detections.json').exists():
        note(front, 'read', ok=False, seconds=0, error=['no ground/detections.json: groundfloor.py find did not run on this front'])
        return
    if run(front, 'read', [PY, str(HERE / 'groundfloor.py'), 'read', front, str(fr)], world.ROOT / f'ground/{front}.json'):
        if (world.ROOT / f'parsed/{front}.json').exists():
            run(front, 'onto', [PY, str(HERE / 'groundfloor.py'), 'onto', str(world.ROOT / f'parsed/{front}.json'), str(world.ROOT / f'ground/{front}.json'),
                                str(world.ROOT / f'parsed/{front}-merged.json')], world.ROOT / f'parsed/{front}-merged.json')


def gpu(root):
    """Alone on the GPU machine, in one process so the models load once. Seconds are kept in each detections.json by detect.py and groundfloor.py."""
    import detect
    import groundfloor
    root = Path(root)
    models = detect.load()
    for f in sorted((root / 'unrolled').iterdir()):
        if (f / 'unrolled.json').exists() and not (f / 'detections.json').exists():
            try:
                detect.main(f, models)
            except Exception as e:
                print(f.name, 'detect FAILED', repr(e)[:300], flush=True)
    for f in sorted((root / 'ground').iterdir()):
        if f.is_dir() and (f / 'look.json').exists() and not (f / 'detections.json').exists():
            try:
                groundfloor.find([f])
            except Exception as e:
                print(f.name, 'find FAILED', repr(e)[:300], flush=True)


def sheet(front, out):
    """One picture of a merged front: the sharpest photograph at each place, and the cells the parsed front (ground floor included) makes of it.
    It calls parse.beside, the picture parse.py writes, on the merged front instead of the parsed one."""
    import parse
    merged = json.loads((world.ROOT / f'parsed/{front}-merged.json').read_text())
    spec, meta, parts = parse.read(front)
    walls = [k for k, m in enumerate(spec['masses']) if not m.get('slab')]
    parse.beside(Path(out) / f'{front}.png', [(k, parts[k][0], parts[k][1], None) for k in walls], merged)


def storeys(windows, floor):
    """Window counts a storey, bottom up: windows above `floor` grouped by the height of their middle (a gap over a metre starts a new storey)."""
    mid = sorted(((sum(m['y']) / 2, m) for m in windows if sum(m['y']) / 2 > floor), key=lambda t: t[0])
    rows = []
    for y, m in mid:
        if rows and y - rows[-1][-1][0] < 1.0:
            rows[-1].append((y, m))
        else:
            rows.append([(y, m)])
    return [len(r) for r in rows]


def table(out):
    """One row a front: what the merged front holds, the faults check_parsed finds, the steps that failed, and the seconds. Reads only files."""
    import check_parsed
    log = json.loads(LOG.read_text()) if LOG.exists() else {}
    sha = subprocess.run(['git', 'rev-parse', 'HEAD'], capture_output=True, text=True, cwd=HERE).stdout.strip()
    rows = {}
    for f in ids():
        row = {'steps': log.get(f, {})}
        det, gdet = world.ROOT / f'unrolled/{f}/detections.json', world.ROOT / f'ground/{f}/detections.json'
        row['gpu_seconds'] = {'detect': json.loads(det.read_text())['took']['seconds'] if det.exists() else None,
                              'find': json.loads(gdet.read_text())['seconds'] if gdet.exists() else None}
        row['gpu_seconds']['total'] = round(sum(v or 0 for v in row['gpu_seconds'].values()), 1)
        row['seconds'] = round(sum(s.get('seconds', 0) for s in row['steps'].values()), 1)
        row['refusals'] = [f"{step}: {' '.join(v['error'])}" for step, v in row['steps'].items() if not v.get('ok')]
        front = json.loads((world.ROOT / f'fronts/{f}.json').read_text())
        merged_path = world.ROOT / f'parsed/{f}-merged.json'
        row['merged'] = merged_path.exists()
        if merged_path.exists():
            merged = json.loads(merged_path.read_text())
            ground = json.loads((world.ROOT / f'ground/{f}.json').read_text())
            parsed = json.loads((world.ROOT / f'parsed/{f}.json').read_text())
            marks = merged['marks']
            top = max((m['y'][1] for m in ground['marks'] if m['kind'] != 'paint'), default=0)
            row['ground_floor'] = {'doors': sum(m['kind'] == 'door' for m in ground['marks']), 'windows': sum(m['kind'] == 'window' for m in ground['marks']),
                                   'bays': len(ground.get('bays', [])), 'fixed': [x['what'] for x in ground.get('fixed', [])], 'standing': [x['what'] for x in ground.get('standing', [])]}
            row['windows_per_storey_above'] = storeys([m for m in marks if m['kind'] == 'window' and m.get('mass') != 0 or m['kind'] == 'window' and sum(m['y']) / 2 > top], top)
            row['windows'] = sum(m['kind'] == 'window' for m in marks)
            row['doors'] = [{'at': m['a'], 'wide': round(m['a'][1] - m['a'][0], 2), 'tall': round(m['y'][1] - m['y'][0], 2)} for m in marks if m['kind'] == 'door']
            kinds = {}
            for m in marks:
                k = m['kind'] + (':' + m['what'] if m.get('what') else '')
                kinds[k] = kinds.get(k, 0) + 1
            row['marks'] = kinds
            row['source'] = {s: sum(m.get('source') == s for m in marks) for s in ('seen', 'repeated', 'guessed')}
            row['colours'] = {k: v for k, v in merged['colours'].items() if k.startswith(('wall', 'trim', 'sash', 'glass'))}
            row['signs'], row['awnings'], row['unseen'] = len(parsed.get('signs', [])), len(parsed.get('awnings', [])), len(parsed.get('unseen', []))
            row['faults'] = check_parsed.faults(merged, front)
            row['warnings'] = check_parsed.warnings(merged, front)
        rows[f] = row
    Path(out).write_text(json.dumps({'reader_sha': sha, 'fronts': rows}, indent=1))


if __name__ == '__main__':
    what, rest = sys.argv[1], sys.argv[2:]
    if what == 'gpu':
        gpu(rest[0])
    elif what == 'table':
        table(rest[0])
    elif what == 'sheet':
        for f in rest[1:] or ids():
            if (world.ROOT / f'parsed/{f}-merged.json').exists():
                sheet(f, rest[0])
    else:
        with ThreadPoolExecutor(int(os.environ.get("VW_JOBS", 3))) as pool:
            list(pool.map({'cpu1': cpu1, 'cpu2': cpu2}[what], rest or ids()))
