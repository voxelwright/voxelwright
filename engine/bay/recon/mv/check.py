"""How well each swept picture agrees with the stereo and with the learning lidar: a camera that does not fit shows here.

    check.py ID SET"""
import sys

import numpy as np

import volume  # noqa: F401  (finds the modules below)
import cut
import fusion
import measure
import split
import sweep

name, which = sys.argv[1:3]
wall = cut.Wall(name)
box, ret = fusion.Box(wall), measure.near(wall, split.halves()[0])[0]
for p in sweep.load(which, name):
    z, at = p.look(ret)
    on = at >= 0
    e = p.z.ravel()[at[on]] - z[on]
    e = e[np.isfinite(e)]
    print(name, which, p.who[0], f'{np.isfinite(p.z).mean():.2f} filled; lidar: {len(e)} met, lean {np.median(e) * 100:.0f} cm, half within {np.median(abs(e)) * 100:.0f} cm, {(abs(e) < .1).mean():.2f} within 10' if len(e) else 'meets no lidar')
