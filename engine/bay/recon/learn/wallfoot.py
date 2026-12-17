"""Experimental wall-relative cuts of existing 10 cm sheets. No camera or model changes.

    wallfoot.py cut SHEETS GAME OUT ID ...
    wallfoot.py restore CUT READ.npz CELLS

GAME is a private pavement build. READ is train.py read's output for the cut sheets.
Only the bottom mass changes. Return each prediction to the original top-anchored
grid before fitting shapes, measuring paint or hanging signs.
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import cells
import check_ground
import more_masks
import real
import sheets
import street
import train
import world
from answer_cells import bake


def profile(front, shape, returns, walk):
    """NAVD88 at each street column. Party walls and unmeasured gaps stay unknown."""
    at, normals, cols, _ = check_ground.faces(front, np.ones(shape, np.uint8))
    ground = check_ground.seen(at, normals, returns)
    probes = walk(cells.index(at))
    paved = (probes[:, 2] == 1) & (probes[:, 3] == probes[:, 4])
    use = ~np.isfinite(ground) & paved
    foot = np.full(shape[1], np.nan)
    source = np.full(shape[1], 'unknown', dtype='U8')
    source[cols[np.isfinite(ground)]] = 'lidar'
    ground[use] = probes[use, 1] / 40 + bake.SEA
    source[cols[use]] = 'pavement'
    foot[cols] = ground
    # fold() hangs row zero from the floored top. Count whole rows
    # below the measured ground, never move a column of unknown height.
    bottom = int(cells.index(front['masses'][0]['y'][1])) - shape[0]
    shift = np.zeros(shape[1], np.int32)
    known = np.isfinite(foot)
    shift[known] = cells.index(foot[known]) - bottom
    if np.any((shift < 0) | (shift >= shape[0])):
        raise ValueError('foot outside existing sheet, need a taller cut from the panoramas')
    return dict(foot=foot, foot_source=source, foot_rows=shift)


def slide(array, shift, pad):
    """Move HW... columns down by signed whole rows, padding rather than wrapping."""
    row = np.arange(len(array))[:, None] - shift
    out = array[row.clip(0, len(array)-1), np.arange(array.shape[1])]
    out[(row < 0) | (row >= len(array))] = pad
    return out


def cut(sheet, profile):
    shift = profile['foot_rows']
    pixels = np.repeat(shift, sheets.PX) * sheets.PX
    return dict(profile, turn=sheet['turn'], relief=slide(sheet['relief'], shift, np.nan),
                ray=np.stack([slide(v, shift, [0, 0, 1]) for v in sheet['ray']]),
                seen=np.stack([slide(v, pixels, False) for v in sheet['seen']]),
                rgb=np.stack([slide(v, pixels, 0) for v in sheet['rgb']]))


def restore(answer, profile):
    shift = profile['foot_rows']
    off = sheets.KINDS.index('not the building')
    outside = np.eye(len(sheets.KINDS), dtype=np.float16)[off]
    return dict(profile, **{k: slide(answer[k], -shift, pad)
                            for k, pad in [('kind', off), ('out', 0), ('colour', 0), ('chance', outside)]})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    p = sub.add_parser('cut')
    for name in ('sheets', 'game', 'out'):
        p.add_argument(name, type=Path)
    p.add_argument('ids', nargs='+')
    p = sub.add_parser('restore')
    for name in ('cut', 'read', 'out'):
        p.add_argument(name, type=Path)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    if args.command == 'restore':
        with np.load(args.read) as data:
            for name in sorted({k.split('/')[0] for k in data}):
                with np.load(args.cut / f'{name}.npz') as f:
                    info = {k: f[k] for k in ('foot', 'foot_source', 'foot_rows')}
                raw = {k: data[f'{name}/{k}'] for k in ('kind', 'colour', 'out', 'chance')}
                answer = restore(train.bars(train.blend([raw])), info)
                np.savez_compressed(args.out / f'{name}.npz', **answer)
        return

    def walk(xz):
        query = np.c_[xz, np.ones(len(xz), int)]
        raw = subprocess.check_output(['node', HERE / 'pavement.mjs', args.game / 'dist', '--walk'],
                                      input=json.dumps(query.tolist()), text=True)
        return np.asarray(json.loads(raw))

    reserved = more_masks.excluded(world.ROOT) | real.reserved()
    points, code = world.lidar()
    returns = points[code == 2]
    for name in args.ids:
        path = args.sheets / f'{name}-0.npz'
        views, sheet = street.read(path, reserved)
        with np.load(path) as data:
            sheet['relief'] = data['relief']
        info = profile(street.survey(path), sheet['relief'].shape, returns, walk)
        result = cut(sheet, info)
        if errors := sheets.wrong(result, answer=False):
            raise ValueError(errors)
        np.savez_compressed(args.out / path.name, **result)
        (args.out / path.with_suffix('.views').name).write_text('\n'.join(views) + '\n')
        print(name, {s: int((info['foot_source'] == s).sum()) for s in ('lidar', 'pavement', 'unknown')},
              'most rows removed', info['foot_rows'].max())


if __name__ == '__main__':
    main()
