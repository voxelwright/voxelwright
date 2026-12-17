"""A volume in the form the building path takes (solid.solid's front=, through block.py --volumes FOLDER).

    game.py RUN ID ...      # writes OUT/game/ID.npz: xyz int32 N x 3, kinds int32 N (material | tint << 8, 0 is air), sources uint8 N

Cells go over as they are: no wall is filled in behind them, which is the building path's work. A cell whose kind is unknown becomes plain
plaster in its own colour. Colours are as lit in October 2023, brought up by one gain for the whole front."""
import sys

import numpy as np
from scipy import ndimage

import volume
import build
from answer_cells import packed
from sheets import KINDS

SURE = .4
SPECK = 12      # cells: a loose group smaller than this is noise


def together(cell):
    """How many cells hang together with each (corners count)."""
    lo = cell.min(0)
    grid = np.zeros(cell.max(0) - lo + 1, bool)
    grid[tuple((cell - lo).T)] = True
    group = ndimage.label(grid, np.ones((3, 3, 3)))[0][tuple((cell - lo).T)]
    return np.bincount(group)[group]


def given(v, least=SURE):
    q = (v['sure'] >= least) & (v['kind'] != KINDS.index('not the building'))
    q[np.flatnonzero(q)[together(v['cell'][q]) < SPECK]] = False
    cell, colour, kind, state = v['cell'][q], v['colour'][q].astype(float), v['kind'][q].copy(), v['state'][q]
    known = np.isfinite(colour).all(1)
    colour = colour * .75 / np.percentile(colour[known] @ [.2126, .7152, .0722], 95)
    colour[~known] = np.median(colour[known], 0)
    kind[(kind == 0) | (kind == KINDS.index('opening'))] = KINDS.index('wall')
    made = packed(kind, np.clip(colour, 0, 1))
    source = np.where(state == volume.STATE['inferred'], build.SOURCES['guessed'], build.SOURCES['seen']).astype(np.uint8)
    air = v['empty']
    return {'xyz': np.concatenate([cell, air]).astype(np.int32), 'kinds': np.r_[made, np.zeros(len(air), np.int32)].astype(np.int32),
            'sources': np.r_[source, np.full(len(air), build.SOURCES['seen'], np.uint8)]}


if __name__ == '__main__':
    (volume.OUT / 'game').mkdir(parents=True, exist_ok=True)
    for name in sys.argv[2:]:
        g = given(volume.load(volume.OUT / sys.argv[1] / f'{name}.npz'))
        np.savez_compressed(volume.OUT / f'game/{name}.npz', **g)
        print(name, (g['kinds'] != 0).sum(), 'full', (g['kinds'] == 0).sum(), 'air')
