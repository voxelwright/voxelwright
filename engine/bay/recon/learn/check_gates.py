"""Check the installed street against the raw net's metalwork, including
regions the shop pass replaced with wall. No fitted gate data is read.

    check_gates.py CELLS GAME SHEETS MASKS
"""
import json
from pathlib import Path
import sys

import cv2
import numpy as np

import answer_cells as ac
import build
import cells
import gates
import street
import world


def square(front, entry, game, box):
    """First material and its signed distance per 10 cm sample, from the
    street. The survey foot can be under the pavement or above it.
    """
    y, x = box
    mass = front['masses'][0]
    f = build.Front(mass['front'], front['origin'], front['along'], 2.5)
    col = cells.index(f.along)
    ox, oy, oz = entry['origin']
    nx, ny, nz = entry['size']
    path = game / f"{entry['sort']}.cells"
    grade = np.memmap(path, '<i4', 'r', shape=(nz, nx))
    packed = np.memmap(path, '<u2', 'r', offset=4*nx*nz, shape=(ny, nz, nx))
    u, v = (f.xz - [ox, oz]).T
    use = (u >= 0) & (u < nx) & (v >= 0) & (v < nz) & (f.d < .55) & (f.d > -1.6)
    rows = cells.index(mass['y'][1]) - cells.index(ac.bake.SEA) - 1 - np.arange(y.start, y.stop) - oy
    above = (rows >= 0) & (rows < ny)
    material = np.zeros((len(rows), x.stop-x.start), np.uint16)
    depth = np.full(material.shape, np.nan)
    buried = np.zeros(material.shape, bool)
    for i in range(x.start, x.stop):
        at = np.flatnonzero(use & (col == i))
        if not len(at):
            continue
        at = at[np.argsort(-f.d[at])]
        ray = packed[rows.clip(0, ny-1)[:, None], v[at], u[at]]
        hit = above & (ray != 0).any(1)
        ground = grade[v[at], u[at]]
        valid = ground != np.iinfo('i4').max
        if valid.any():
            buried[:, i-x.start] = ~hit & (rows + oy <= ground[valid].max())
        first = (ray[hit] != 0).argmax(1)
        material[hit, i-x.start] = ray[hit, first]
        depth[hit, i-x.start] = f.d[at[first]]
    return material, depth, buried


def inspect(material, depth, buried=None):
    """Require iron AND a view past it. A 60 by 100 cm closed patch is
    large enough to hide a whole light. Test in either orientation.
    """
    steel = (material & 15) == ac.MATERIAL['metalwork']
    if np.count_nonzero(material) < gates.AREA:
        return 0., 'fewer than 60 occupied samples'
    if not steel.any():
        return 0., 'no bars'
    gap = (material != 0) & ~steel & (depth < np.nanmedian(depth[steel]) - .12)
    share = gap.sum() / np.count_nonzero(material)
    if share < .30:
        return share, 'closed'
    if steel.sum() < .1 * np.count_nonzero(material):
        return share, 'too little iron'
    # An empty ray can be a way through. Only discount empty samples
    # where the pavement recorded in the installed grid blocks them.
    clear = ~steel if buried is None else (~steel & ~buried)
    if clear.shape[0] >= 18 and clear.shape[1] >= 6:
        if np.lib.stride_tricks.sliding_window_view(clear, (18, 6)).all((2, 3)).any():
            return share, 'walk-sized gap'
    for shape in ((6, 10), (10, 6)):
        if np.all(np.array(material.shape) >= shape):
            closed = (material != 0) & ~gap
            if np.lib.stride_tricks.sliding_window_view(closed, shape).all((2, 3)).any():
                return share, 'solid patch'
    return share, ''


def check(raw, game, sheets, masks):
    cv2.setNumThreads(1)
    reserved = street.more_masks.excluded(world.ROOT)
    count = bad = 0
    for entry in json.loads((game / 'audit.json').read_text()):
        front = json.loads((world.ROOT / 'fronts' / entry['file']).read_text())
        name = front['id'] + '-0.npz'
        with np.load(raw / name) as net:
            boxes = list(gates.panels(net, front['masses'][0]))
        if not boxes:
            continue
        _, sheet = street.read(sheets / name, reserved)
        hide, _ = street.masks(masks / name, sheet['rgb'])
        # Test the whole folded gate as well. A high grade can bury a
        # slab almost entirely, leaving only a few courses to inspect.
        made = json.loads((game.parent / 'solids' / entry['file']).read_text())
        xyz, kinds = cells.unpack(made['runs'])
        surface, at = ac.unfold(front, 0, xyz + [0, int(cells.index(ac.bake.SEA)), 0], kinds)
        for box in boxes:
            form, _, _ = gates.pattern(gates.read(sheet, hide, box))
            if form in ('shutter', 'solid'):
                continue
            material = np.where(at[box] >= 0, kinds[at[box]], 0)
            folded, fault = inspect(material, surface['out'][box] / 10)
            installed, depth, buried = square(front, entry, game, box)
            opened, problem = inspect(installed, depth, buried)
            count += 1
            bad += bool(fault or problem)
            print(front['id'], box[1].start, box[1].stop, form, f'{folded:.2f} open folded, {opened:.2f} installed,',
                  f'{np.count_nonzero(installed)}/{installed.size} samples', fault or problem)
    print(f'{count-bad}/{count} ground-floor gates have bars and gaps in the installed cells')
    return bad


if __name__ == '__main__':
    sys.exit(bool(check(*map(Path, sys.argv[1:]))))
