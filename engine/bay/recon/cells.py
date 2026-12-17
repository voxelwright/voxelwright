"""Cells for the game: whole-number indices only.

The first benchmark stored cell centres (n + 0.5) and packed them with `np.rint`, which rounds halves to even.
Each pair of rows fell on one row, and 70% of B01's cells were lost (#1867). A cell index is now an integer from
the moment it is made, and `runs` refuses anything else."""
import numpy as np


def index(metres):
    """The cell holding each world point."""
    return np.floor(np.asarray(metres, float) * 10 + 1e-9).astype(np.int32)


def runs(cells, kinds):
    """(x0, x1, y, z, kind) rows for the engine's `rows` edit, x1 exclusive, sorted by y, z, x.

    `cells` is an n x 3 integer array of x, y, z. Two kinds in one cell is an error: choose before packing."""
    cells, kinds = np.asarray(cells), np.asarray(kinds)
    if not np.issubdtype(cells.dtype, np.integer):
        raise TypeError('cells must be integer indices: use index() on world points')
    if not len(cells):
        return np.empty((0, 5), np.int32)
    order = np.lexsort((cells[:, 0], cells[:, 2], cells[:, 1]))
    c, k = cells[order].astype(np.int64), kinds[order].astype(np.int64)
    same = (np.diff(c, axis=0) == 0).all(1)
    if (same & (np.diff(k) != 0)).any():
        raise ValueError(f'{int((same & (np.diff(k) != 0)).sum())} cells hold two kinds')
    keep = np.r_[True, ~same]
    c, k = c[keep], k[keep]
    joined = (np.diff(c[:, 0]) == 1) & (np.diff(c[:, 1]) == 0) & (np.diff(c[:, 2]) == 0) & (np.diff(k) == 0)
    first = np.flatnonzero(np.r_[True, ~joined])
    last = np.r_[first[1:], len(c)] - 1
    return np.c_[c[first, 0], c[last, 0] + 1, c[first, 1], c[first, 2], k[first]].astype(np.int32)


def unpack(rows):
    """The cells and kinds a run table names."""
    rows = np.asarray(rows).reshape(-1, 5)
    n = rows[:, 1] - rows[:, 0]
    start = np.repeat(rows[:, 0] - np.r_[0, np.cumsum(n)[:-1]], n)
    return np.c_[start + np.arange(n.sum()), np.repeat(rows[:, 2], n), np.repeat(rows[:, 3], n)], np.repeat(rows[:, 4], n)


def lost(cells, kinds, rows):
    """How a packed table differs from the cells it was made from: cells missing, cells added, kinds changed, empty courses."""
    want = {tuple(c): k for c, k in zip(np.asarray(cells).tolist(), np.asarray(kinds).tolist())}
    got = {tuple(c): k for c, k in zip(*(a.tolist() for a in unpack(rows)))}
    ys = {c[1] for c in want}
    return {'missing': len(want.keys() - got.keys()), 'added': len(got.keys() - want.keys()),
            'changed': sum(got[c] != want[c] for c in want.keys() & got.keys()), 'empty_courses': len(ys - {c[1] for c in got})}
