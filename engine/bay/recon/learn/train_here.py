"""`train.py run` on a machine whose GPU is shared (#1867): the same arguments, run as queued jobs of a few minutes each.

    train_here.py [--minutes 3.5] [--label vw1867-train] [--vram 12000] STORE OUT IDEA ... [any option of `train.py run`]

Each job goes through `engine/heavy.mjs ml` (no browser turn, `--vram` MB of the card), trains until its time is up, saves the whole state in OUT/keep and gives the
card back; the next goes on from there, until the run is whole. Run it with the python that has torch. HF_HOME, VW_HALF
and VW_BACKBONE are passed on to the jobs. Stopping this program leaves the state: the same command goes on."""
import argparse
import os
import pathlib
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
HEAVY = HERE.parents[2] / 'heavy.mjs'
PASSED = 'HF_HOME', 'VW_HALF', 'VW_BACKBONE', 'OMP_NUM_THREADS'


def job(args, minutes, label, vram=12000):
    """One queued job's command. `args` are those of `train.py run`: STORE OUT and the rest."""
    out = pathlib.Path(args[1]).resolve()
    env = [f'{k}={os.environ[k]}' for k in PASSED if k in os.environ]
    return ['node', str(HEAVY), 'ml', '--label', label, '--vram', str(vram), '--', 'env', *env, 'nice', sys.executable, '-u', str(HERE / 'train.py'), 'run', *args,
            '--keep', str(out / 'keep'), '--minutes', str(minutes)]


def whole(args, minutes, label, most=100, call=subprocess.call, vram=12000):
    """Jobs until the run is whole. Returns the exit code: of the job that failed, or 0."""
    paused = pathlib.Path(args[1]).resolve() / 'keep' / 'paused'
    for n in range(most):
        code = call(job(args, minutes, label, vram))
        if code or not paused.exists():
            return code
        print(f'job {n + 1} paused, the next goes on', flush=True)
    print(f'still not whole after {most} jobs', file=sys.stderr)
    return 1


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, allow_abbrev=False)
    ap.add_argument('--minutes', type=float, default=3.5, help='of training in one job; loading and answering come on top, and a job must stay under five')
    ap.add_argument('--label', default='vw1867-train')
    ap.add_argument('--vram', type=int, default=12000, help='MB of the card a job holds; the queue waits until it is free')
    a, rest = ap.parse_known_args()
    if len(rest) < 3:
        ap.error('STORE OUT IDEA... as for `train.py run`')
    sys.exit(whole(rest, a.minutes, a.label, vram=a.vram))
