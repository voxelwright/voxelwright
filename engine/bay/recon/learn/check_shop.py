"""Compare two streets with labelled ground floors after the structural fold.

    python learn/check_shop.py BEFORE AFTER LABELS/sheets [LABELS/sheets ...]

Later labels replace earlier readings. The test needs only answer arrays.
"""
import argparse
from collections import Counter
import json
import os
from pathlib import Path

import numpy as np

import answer_cells as ac
import build
import cells

PROTECTED = ('door', 'sign', 'frame', 'opening', 'recess')


def occupied(spec, mass, a):
    rows, _ = ac.fold(spec, mass, a, 9, True, bearing=True)
    x, y, z, paint, _ = rows[rows[:, 3] != 0].T
    # Map world centres back to the exact strip samples the fold read,
    # including diagonal cells. Compare folds by world position.
    reach = max(2.5, abs(a['out'].astype(float)).max() / 10 + .5)
    f = build.Front(mass['front'], spec['origin'], spec['along'], reach)
    lo = f.xz.min(0)
    lookup = np.full(f.xz.max(0) + 1 - lo, -1)
    lookup[tuple((f.xz - lo).T)] = np.arange(len(f.xz))
    col = lookup[x - lo[0], z - lo[1]]
    if (col < 0).any():
        raise ValueError('solid outside front')
    h, w = a['kind'].shape
    r = np.minimum(h - 1, cells.index(mass['y'])[1] - y - 1)
    c = np.clip(cells.index(f.along[col]), 0, w - 1)
    xyz = np.ascontiguousarray(np.column_stack((x, y, z)))
    return xyz.view(np.dtype((np.void, xyz.itemsize * 3))).ravel(), (r, c), f.d[col], paint & 15


def compare(spec, mass, truth, before, after):
    """Count once per world voxel. Loss is gross, even when other true cells were gained."""
    b, e = truth['kind'], truth['out']
    known = (truth['sure'] > 0) & (b != ac.K['not the building'])
    known[:-35] = False
    wanted = occupied(spec, mass, truth)[0]
    result = Counter()
    kept = {}
    for key, answer in (('before', before), ('after', after)):
        xyz, at, distance, material = occupied(spec, mass, answer)
        extra = known[at] & ~np.isin(xyz, wanted)
        # A pane has an intentionally opaque lining. Count only up to
        # its start, or one cell past deeper labelled glass.
        inside = (b[at] == ac.K['glass']) & (distance >= np.minimum(-.4, e[at] / 10 - .1))
        result['glass ' + key] = int((extra & inside & (material != ac.MATERIAL['glass'])).sum())
        result['front ' + key] = int((extra & (distance >= 0)).sum())
        for name in PROTECTED:
            k = answer['kind']
            hit = ((b == ac.K[name]) & (k == b) if name != 'recess' else
                   (e <= -3) & (answer['out'] <= -3) & ~np.isin(k, [0, ac.K['not the building']]))
            hit &= known
            if key == 'before':
                kept[name] = hit
            else:
                result[name + ' lost'] = int((kept[name] & ~hit).sum())
            result[name + ' ' + key] = int(hit.sum())
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('after', type=Path)
    parser.add_argument('labels', type=Path, nargs='+')
    args = parser.parse_args()
    root = Path(os.environ['VW_RECON'])
    labels = {p.name: p for folder in args.labels for p in folder.glob('*-0.npz')}
    counts = Counter()
    for name, p in labels.items():
        if not (args.before / name).exists():
            continue
        area, _, front = p.stem[:-2].rpartition('-')
        folder = root.parent / area if area else root
        spec = json.loads((folder / 'fronts' / (front + '.json')).read_text())
        with np.load(p) as z, np.load(args.before / name) as a, np.load(args.after / name) as b:
            truth = {k: z[k] for k in ('kind', 'out', 'colour', 'sure')}
            counts.update(compare(spec, spec['masses'][0], truth, dict(a), dict(b)))
        counts['walls'] += 1
    print(json.dumps(counts, indent=2))
    if any(counts[k + ' after'] >= counts[k + ' before'] for k in ('front', 'glass')):
        raise SystemExit('extra solids did not decrease in both regions')
    if any(50 * counts[k + ' lost'] > counts[k + ' before'] for k in PROTECTED):
        raise SystemExit('lost more than 2% of a protected kind')


if __name__ == '__main__':
    main()
