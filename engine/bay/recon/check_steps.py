"""Regression at the west block camera. Run after photograph.mjs --depth.

The crops cover plain plaster above the shop, a parapet, a footing and
the straight road edge beside the lamp. Look for vertical seams in the
finished light and teeth in the materials of the walk, ignoring shadows.
"""
import argparse
from pathlib import Path

import cv2
import numpy as np


def seams(grey, cells, depth, crop, material, height):
    # Five pixels on either side clears the narrow step face. Count only
    # lines which follow one world column through distinct height cells.
    y, x = np.mgrid[crop]
    near = np.minimum(grey[y, x-5], grey[y, x+5])
    same = np.maximum(abs(depth[y, x-5] - depth[y, x]), abs(depth[y, x+5] - depth[y, x])) <= 4
    kind = cells[y, x, 3]
    same &= (kind & 15 == material) & (cells[y, x-5, 3] == kind) & (cells[y, x+5, 3] == kind)
    if same.mean() < .4:
        raise ValueError('plain wall missing from west frame')
    dark = same & (grey[y, x] < .8 * near)
    hits = np.unique(cells[y[dark], x[dark], :3], axis=0)
    _, count = np.unique(hits[:, [0, 2]], axis=0, return_counts=True)
    return int((count >= height).sum())


def teeth(cells):
    # A vertical screen line crosses the straight kerb once. A projecting
    # concrete finger has asphalt both before and after it.
    material = cells[705:855, 190:270, 3] & 15
    road, walk = material == 6, material == 7
    if not (road.any(axis=0) & walk.any(axis=0)).all():
        raise ValueError('road or pavement missing from west frame')
    between = np.maximum.accumulate(road, axis=0) & np.maximum.accumulate(road[::-1], axis=0)[::-1]
    return int((walk & between).any(axis=0).sum())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('frames', type=Path)
    directory = parser.parse_args().frames
    image = cv2.imread(str(directory / 'west.png'), cv2.IMREAD_GRAYSCALE)
    if image is None or image.shape != (900, 1600) or image.max() == image.min():
        raise ValueError('expected a full 1600 × 900 west frame')
    cells = np.fromfile(directory / 'west.cells.bin', '<i4').reshape(900, 1600, 4)
    depth = np.fromfile(directory / 'west.depth', '<u2').reshape(900, 1600).astype(int)
    lines = seams(image, cells, depth, np.s_[265:405, 1110:1365], 9, 10)
    # The measured parapet can rise above the guessed roof. The concrete
    # footing can descend below the shop floor. Check those shorter faces too.
    lines += seams(image, cells, depth, np.s_[230:270, 902:922], 9, 4)
    lines += seams(image, cells, depth, np.s_[610:648, 1140:1170], 7, 4)
    strips = teeth(cells)
    print(f'{lines} dark wall columns, {strips} screen columns crossing extra kerbs')
    raise SystemExit(int(bool(lines or strips)))
