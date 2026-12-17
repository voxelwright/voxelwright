"""Compare raw, shop and display answers against labelled ground floors.

    python learn/check_display.py RAW SHOP DISPLAYS LABELS/sheets ...

Use the same three folders of ground answers, with area prefixes outside
VW_RECON. The optional shorter sheets are crops from the foot of the wall.
"""
import argparse
from collections import Counter
import json
import os
from pathlib import Path

import numpy as np
from scipy.ndimage import find_objects, label

import check_shop as shop


def count(truth, answer):
    """Measure the visible glass of each labelled pane, including depth seams."""
    glass = shop.ac.K['glass']
    want = truth['kind'][-35:] == glass
    known = truth['sure'][-35:] > 0
    got = answer['kind'][-35:] == glass
    depth = answer['out'][-35:]
    result = Counter(false=int((known & ~want & got).sum()))
    owner, _ = label(known & want)
    for i, box in enumerate(find_objects(owner), 1):
        pane = owner[box] == i
        if min(pane.shape) < 4:
            continue
        hit = pane & got[box]
        result['panes'] += 1
        result['missing'] += int(2 * hit.sum() < pane.sum())
        pieces = sum(label(hit & (depth[box] == d))[1] for d in np.unique(depth[box][hit]))
        result['pieces'] += pieces
        result['splits'] += max(0, pieces - 1)
        # Only compare neighbouring columns with glass in both and
        # where the reference bottom stays level.
        bottom = hit[::-1].argmax(0)
        both = hit.any(0)
        level = np.diff(pane[::-1].argmax(0)) == 0
        result['steps'] += int((both[1:] & both[:-1] & level & (np.diff(bottom) != 0)).sum())
        solids, _ = label(pane & ~hit)
        for j, part in enumerate(find_objects(solids), 1):
            y, x = part
            if y.start and x.start and y.stop < len(pane) and x.stop < pane.shape[1]:
                if pane[y.start-1:y.stop+1, x.start-1:x.stop+1].all():
                    result['islands'] += 1
    return result


def compare(spec, mass, truth, raw, before, after):
    result = Counter(walls=1)
    for key, a in [('old', before), ('new', after)]:
        measures = shop.compare(spec, mass, truth, raw, a)
        measures.update(count(truth, a))
        result.update({key + ' ' + name: n for name, n in measures.items()})
    return result


def check(total):
    if not total['walls'] or not total['old panes']:
        raise ValueError('no labelled panes')
    for name in shop.PROTECTED:
        if total['new ' + name + ' lost'] > total['old ' + name + ' lost']:
            raise ValueError('more lost ' + name)
    if 2 * total['new glass after'] >= total['old glass after']:
        raise ValueError('opaque excess in glass has not halved')
    for key in ('splits', 'steps'):
        if total['new ' + key] >= total['old ' + key]:
            raise ValueError('no reduction in ' + key)
    if total['new missing'] > total['old missing']:
        raise ValueError('more missed panes')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('raw', type=Path)
    parser.add_argument('before', type=Path)
    parser.add_argument('after', type=Path)
    parser.add_argument('labels', type=Path, nargs='+')
    args = parser.parse_args()
    root = Path(os.environ['VW_RECON'])
    labels = {p.name: p for folder in args.labels for p in folder.glob('*-0.npz')}
    total = Counter()
    for p in sorted(args.raw.glob('*-0.npz')):
        if p.name not in labels:
            continue
        area, _, front = p.stem[:-2].rpartition('-')
        folder = root.parent / area if area else root
        spec = json.loads((folder / 'fronts' / (front + '.json')).read_text())
        mass = spec['masses'][0]
        with np.load(p) as raw, np.load(args.before / p.name) as a, np.load(args.after / p.name) as b:
            h = len(raw['kind'])
            with np.load(labels[p.name]) as z:
                truth = {k: z[k][-h:] for k in ('kind', 'out', 'colour', 'sure')}
            if shop.ac.grid(mass)[0] > h:
                mass = dict(mass, y=[mass['y'][0], mass['y'][0] + h / 10])
            total.update(compare(spec, mass, truth, dict(raw), dict(a), dict(b)))
    print(json.dumps(total, indent=2))
    check(total)


if __name__ == '__main__':
    main()
