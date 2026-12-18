"""Is trim of one paint still drawn as a patchwork, and were different paints joined to cure it?

    check_patchwork.py BEFORE.npz AFTER.npz

Passes when a quarter fewer like pairs are split and at most two points more of the different pairs are joined.

Each key is a front. Stack its walls' rows from samples() in order. Also accepts the
30-wall benchmark archives which include the separate wall rows under FRONT-INDEX.
"""
import sys

import numpy as np

import measured
import shapes
from sheets import oklab


def samples(label, answer):
    """One row per known paint shape of four cells or more. Read the finished paint
    where the label puts each shape, even if the reconstruction split or missed it."""
    owner, n = shapes.pieces(label)
    size = np.bincount(owner.ravel(), minlength=n)
    first = np.unique(owner, return_index=True)[1]
    kind = label['kind'].ravel()[first]
    use = measured.paints(kind, size) & (label['sure'].ravel()[first] > 0)
    cells = np.split(np.argsort(owner.ravel(), kind='stable'), np.cumsum(size)[:-1])
    truth = oklab(label['colour'].reshape(-1, 3)[first])
    lab = oklab(answer['colour']).reshape(-1, 3)
    got = np.array([np.median(lab[c], axis=0) for c in cells])
    return np.c_[truth, got, kind, size][use]


def rates(fronts):
    """Average each share over fronts having at least one eligible pair."""
    split, joined = [], []
    for rows in fronts.values():
        if not np.isfinite(rows).all():
            raise ValueError('Non-finite shape or paint')
        i, j = np.triu_indices(len(rows), 1)
        same = rows[i, 6] == rows[j, 6]
        delta = rows[i[same]] - rows[j[same]]
        label = np.linalg.norm(delta[:, 1:3], axis=1)
        apart = np.linalg.norm(delta[:, 4:6], axis=1) > .02
        if (label <= .01).any():
            split.append(apart[label <= .01].mean())
        if (label > .06).any():
            joined.append((~apart[label > .06]).mean())
    if not split or not joined:
        raise ValueError('Need both matching and distinct labelled paints')
    return np.mean(split), np.mean(joined)


def check(before, after):
    if before.keys() != after.keys() or any(
            not np.array_equal(rows[:, [0, 1, 2, 6, 7]], after[name][:, [0, 1, 2, 6, 7]])
            for name, rows in before.items()):
        raise ValueError('Different labelled shapes')
    old, lost = rates(before)
    new, merged = rates(after)
    print(f'Patchwork {old:.3%} -> {new:.3%}, distinct paints joined {lost:.3%} -> {merged:.3%}')
    return new <= .75 * old and merged <= lost + .02


def read(path):
    with np.load(path) as z:
        fronts = {}
        for name in z:
            front, _, wall = name.rpartition('-')
            if wall.isdecimal() and front in z:
                continue
            fronts[name] = z[name]
        return fronts


if __name__ == '__main__':
    sys.exit(not check(read(sys.argv[1]), read(sys.argv[2])))
