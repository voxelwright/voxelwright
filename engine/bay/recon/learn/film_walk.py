"""Prepare a continuous eye-height route on the CPU. Only --draw starts a Colab session."""
import argparse
import json
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

import numpy as np
from scipy.ndimage import gaussian_filter1d

import check_walk
import colab_draw as draw


def route(report):
    """Use successful runs. Give the last tree extra clearance after crossing from the other side."""
    east, west = [next(p for p in report['pavements'].values() if p['side'] == s and p['reached']) for s in 'EW']
    a, b = np.array(west['start']), np.array(west['end'])
    x, z = (b-a) / np.linalg.norm(b-a)
    return [east['start'], east['end'], a, a + .8*(b-a), b + np.array([z, -x])*3]


def cameras(track, fps=24):
    """Resample the head track in horizontal metres. Ease the turn across the street, looking left at both fronts."""
    def even(xyz):
        distance = np.r_[0, np.cumsum(np.linalg.norm(np.diff(xyz[:, [0, 2]], axis=0), axis=1))]
        steps = np.arange(0, distance[-1], 1.4 / fps)
        return np.stack([np.interp(steps, distance, v) for v in xyz.T], axis=1)

    # Smooth the small changes of direction while the walker turns in place. Measure distance
    # again after smoothing so the crossing never pauses or speeds up.
    trace = even(gaussian_filter1d(np.asarray(track), 3, axis=0, mode='nearest'))
    eye = even(gaussian_filter1d(trace, fps / 8, axis=0, mode='nearest'))
    look = gaussian_filter1d(eye, fps*.6, axis=0, mode='nearest', order=1)
    yaw = np.arctan2(look[:, 0], -look[:, 2]) - np.pi/6
    return dict(fps=fps, frames=np.column_stack([eye, yaw]).tolist())


def render(dist, folder, movie):
    # Use the normal machine's setup, adapter test, file discovery, retries and cleanup.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit('stopped'))
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        work = Path(tmp)
        machine = draw.Machine('vw1867-walk-' + work.name, work / 'colab.json', work)
        shots = work / 'shots'
        shots.mkdir()
        frames = movie['frames']
        anchors = [dict(name=f'frame{i}', centre=frames[i][:3], heading=frames[i][3], pitch=.12,
                        w=1280, h=720, f=680) for i in np.linspace(0, len(frames)-1, 7, dtype=int)]
        (shots / 'warm.json').write_text(json.dumps(anchors))
        try:
            machine.start(['L4', 'A100'])
            draw.draw(machine, dist, shots, work / 'warm', 14, env='RECON_KEEP_MOVING=1')
            (machine.stage / 'route.json').write_text(json.dumps(movie))
            machine.send(['engine/bay/recon/learn/film_walk.mjs', 'route.json'])
            machine.must(f'{draw.ENV}\ncd {draw.ROOT} && timeout 2700 node engine/bay/recon/learn/film_walk.mjs',
                         2760, 'film')
            machine.fetch('^walk[.]mp4$', folder)
            if not (folder / 'walk.mp4').stat().st_size:
                raise RuntimeError('empty movie')
        finally:
            if machine.mine:
                machine.stop()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('street', type=Path)
    p.add_argument('report', type=Path)
    p.add_argument('output', type=Path)
    p.add_argument('--draw', action='store_true')
    args = p.parse_args()
    dist = args.street / 'game/dist'
    report = json.loads(args.report.read_text())
    if draw.release(dist) != report['release']:
        p.error('report and build differ')
    path = route(report)
    track = subprocess.check_output(['node', Path(__file__).with_name('walk.mjs'), dist], text=True,
                                    input=check_walk.encode(dict(paths=dict(E=path[:2], W=path[2:]), film=path)), timeout=160)
    movie = cameras(json.loads(track))
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / 'route.json').write_text(json.dumps(movie))
    print(len(movie['frames']), 'frames at', movie['fps'], 'fps')
    if args.draw:
        render(dist, args.output, movie)


if __name__ == '__main__':
    main()
