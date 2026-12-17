"""Checks the fire escapes of a street in its finished cells, not in its sheets.

    check_metal.py SHEETS SOLIDS       fails when a railing is closed or an escape hides the wall behind it

SHEETS hold where the platforms are (`bars`), SOLIDS what `block.py` made. Looked at squarely from the street, a place belongs to
the first solid it meets. `open`: the share of a railing's band, between its floor and its top rail, where that is not iron.
`behind`: the same over the whole escape, floor to floor. `glass`: the panes seen in it. `levels`: `open` at cells of 2, 4 and 8,
where the baker keeps a coarse cell when anything is in it. The limits are what a person must see, a railing one looks through:
they were set before the first build."""
import argparse
import json
import pathlib
import sys

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent), str(HERE.parent.parent)]
import bake  # noqa: E402
import cells  # noqa: E402
import metal  # noqa: E402
import world  # noqa: E402

OPEN, BEHIND = .65, .55
IRON, GLASS = 12, 11


def square(xyz, kinds, front, s0, s1, y0, y1, step=1, off=0):
    """The material first met from the street at each (height, place along) of a patch of the front, in cells of `step`. Only what
    stands proud of the wall line can be iron of an escape."""
    on = kinds != 0
    c = xyz[on] // step
    c, at = np.unique(c, axis=0, return_index=True)
    k = kinds[on][at] & 15
    if step > 1:        # any child keeps the cell, the commonest kind names it; iron alone counts as iron
        whole = xyz[on] // step
        hard = np.unique(whole[(kinds[on] & 15) != IRON], axis=0)
        solid = set(map(tuple, hard.tolist()))
        k = np.array([9 if tuple(p) in solid else IRON for p in c.tolist()])
    along = np.asarray(front['along'], float) / np.linalg.norm(front['along'])
    ground = (c[:, [0, 2]] + .5) * step / 10 - front['origin']
    s, d, y = ground @ along, ground @ [-along[1], along[0]], (c[:, 1] + .5) * step / 10
    use = (s > s0 - step / 10) & (s < s1 + step / 10) & (y > y0 - step / 10) & (y < y1 + step / 10)
    s, d, y, k = s[use], d[use], y[use], k[use]
    order = np.argsort(d)
    S, Y = np.arange(s0 + .05, s1, .1), np.arange(y0 + .05, y1, .1)
    got = np.zeros((len(Y), len(S)), np.uint8)
    half = step / 20 + .001
    for s_, y_, k_ in zip(s[order], y[order], k[order]):
        a, b = np.searchsorted(S, [s_ - half, s_ + half])
        e, f = np.searchsorted(Y, [y_ - half, y_ + half])
        got[e:f, a:b] = k_
    return got


def platforms(bars):
    """(along from, to, floor, rail, out) of each platform in the bars of an answer."""
    floor = [b for b in bars if b[6] == metal.PARTS.index('floor') and abs(b[0] - b[3]) > 1]
    rail = [b for b in bars if b[6] == metal.PARTS.index('rail') and abs(b[0] - b[3]) > 1]
    edge = [b for b in floor if any(abs(b[0] - r[0]) < .01 and abs(b[2] - r[2]) < .01 for r in rail)]
    return [(b[0], b[3], b[1], min((r[1] for r in rail if r[1] > b[1] and abs(b[0] - r[0]) < .01)), b[2]) for b in edge]


def load(path):
    made = json.loads(path.read_text())
    xyz, kinds = cells.unpack(made['runs'])
    return xyz + [0, int(cells.index(bake.SEA)), 0], kinds


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('sheets', type=pathlib.Path)
    parser.add_argument('solids', type=pathlib.Path)
    args = parser.parse_args()
    files = {r['id']: r['file'] for r in json.loads((world.ROOT / 'fronts/index.json').read_text())['fronts']}
    bad = many = 0
    print('front  platform          open  behind  glass  open at 2, 4, 8')
    for path in sorted(args.sheets.glob('*.npz')):
        with np.load(path) as z:
            if 'bars' not in z:
                continue
            bars = z['bars']
        name = path.stem.rsplit('-', 1)[0]
        front = json.loads((world.ROOT / 'fronts' / files[name]).read_text())
        xyz, kinds = load(args.solids / f'{name}.json' if (args.solids / f'{name}.json').exists() else args.solids / files[name])
        rows = sorted(platforms(bars), key=lambda p: p[2])
        for n, (a, b, y, up, _) in enumerate(rows):
            many += 1
            low, high = np.floor(y * 10 + 1e-6) / 10 + .1, np.floor(up * 10 + 1e-6) / 10       # between the floor's cells and the rail's
            band = square(xyz, kinds, front, a + .1, b - .1, low, high - .001)
            over = [q[2] for q in rows if q[2] > y + 1 and min(b, q[1]) - max(a, q[0]) > 1]
            whole = square(xyz, kinds, front, a, b, y - .6, min(over, default=up + 1.))
            share, rest = (band != IRON).mean(), (whole != IRON).mean()
            far = [round(float((square(xyz, kinds, front, a + .1, b - .1, low, high - .001, q) != IRON).mean()), 2) for q in (2, 4, 8)]
            wrong = share < OPEN or rest < BEHIND
            bad += wrong
            print(f'{name:6s} {b - a:4.1f} m at {y - front["ground"]:4.1f} m {share:6.2f} {rest:6.2f} {(whole == GLASS).sum():6d}  {far}', 'CLOSED' if wrong else '')
    print(many, 'platforms,', bad, 'closed')
    return bad


if __name__ == '__main__':
    sys.exit(bool(main()))
