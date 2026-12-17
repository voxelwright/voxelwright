"""How well each depth picture agrees with the learning half of the lidar: a camera or a pair that does not fit shows here.

    check.py ID RUN      # RUN as fusion.py, or sweep-pano, sweep-all"""
import sys

import numpy as np

import volume  # noqa: F401  (finds the modules below)
import cut
import fusion
import measure
import split


def miss(p, ret):
    z, at = p.look(ret)
    on = at >= 0
    e = p.z.ravel()[at[on]] - z[on]
    return e[np.isfinite(e)]


if __name__ == '__main__':
    import sweep
    name, which = sys.argv[1:3]
    ret = measure.near(cut.Wall(name), split.halves()[0])[0]
    every = []
    for p in sweep.load(which[6:], name) if which.startswith('sweep-') else fusion.known(name, which):
        e = miss(p, ret)
        every.append(e)
        near = e[abs(e) < .3]
        print(*p.who, f'{np.isfinite(p.z).mean():.2f} filled; {len(e)} met, {(abs(e) < .1).mean():.2f} within 10' if len(e) else 'meets no lidar',
              f'; of those within 30 cm lean {np.median(near) * 100:.0f}, half within {np.median(abs(near)) * 100:.0f}' if len(near) > 5 else '')
    e = np.concatenate(every)
    near = e[abs(e) < .3]
    print(f'{name} {which}: {len(every)} pictures, {len(e)} met, {(abs(e) < .1).mean():.3f} within 10 cm; of those within 30 cm lean {np.median(near) * 100:.1f}, half within {np.median(abs(near)) * 100:.1f}')
