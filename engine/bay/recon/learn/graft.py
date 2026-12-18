"""Put rebuilt entrances into a finished street and leave every other cell as it was (#1867).

    graft.py BASE SOURCE OUT --entrances FORMS.json --dist DIST [--also X01:10-20 ...]

BASE: a finished street.py folder. SOURCE: a folder holding, for the fronts with forms, the sheets entrance.py changed and the
solids built from them. A build from changed sheets also moves things nobody asked it to (linings, braces, paint), so OUT is
BASE's solids with only the cells of each labelled entrance taken from SOURCE, in the recess's columns: in the rows the
sheet changed, from just before the wall line to the deepest of the old and new faces; in the other rows a person walks
through, in every column of a recess that changed at all, only up to the deepest face the new sheet shows in that row of
the recess, so what the rebuild made of the rooms behind stays out. A cell whose material stays is
BASE's, and so is its paint; a new one takes the tint of the nearest BASE cell of its material. OUT is not street.py's
output, and check_paints.py does not speak for it. Needs VW_RECON. Nothing here reads a photograph."""
import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree

import answer_cells as ac
import build
import cells
import entrance

NEAR = .35              # metres before the wall line and behind the deepest face that belong to an entrance
WAY = 24                # cells over the foot: the height somebody walking up to a door needs
SKIN = .15              # metres behind the face a sheet shows that are still that face
PAINTED = (9, 10, 11, 12)       # the materials whose tint is a paint: wall, joinery, glass, metalwork


def values(solid, xyz):
    """The kind a solid holds at each position (solid coordinates), 0 for air. Later rows win, as pack.mjs lays them."""
    low = xyz.min(0)
    nx, ny, nz = xyz.max(0) - low + 1
    box = np.zeros((ny, nz, nx), np.uint16)
    runs = np.asarray(solid['runs'], np.int64).reshape(-1, 5)
    rows = np.asarray(solid['guessed'], np.int64).reshape(-1, 6)
    rows = np.concatenate([rows, np.c_[runs[:, :2], runs[:, 2], runs[:, 2] + 1, runs[:, 3:]]]) - np.r_[low[0], low[0], low[1], low[1], low[2], 0]
    meets = (rows[:, 1] > 0) & (rows[:, 0] < nx) & (rows[:, 3] > 0) & (rows[:, 2] < ny) & (rows[:, 4] >= 0) & (rows[:, 4] < nz)
    for x0, x1, y0, y1, z, kind in rows[meets].tolist():
        box[max(y0, 0):y1, z, max(x0, 0):x1] = kind
    x, y, z = (xyz - low).T
    return box[y, z, x]


def volume(f, base, forms, before, after, also=()):
    """The positions that are an entrance's to change. `f`: the front's columns, `base`: its foot in the solid's rows,
    `before` and `after`: the ground sheet without and with the entrances. `also`: spans of columns taken whole."""
    h = len(before['kind'])
    changed = (before['kind'] != after['kind']) | (before['out'] != after['out'])
    col = cells.index(f.along)
    out = []
    spans = [(*entrance.cut(*q['outer']), q.get('depth', 0), False) for q in forms] + [(a, b, 1.5, True) for a, b in also]
    for a, b, depth, whole in spans:
        a, b = max(a, 0), min(b, changed.shape[1])
        here = changed[:, a:b]
        faces = [-int(s['out'][:, a:b][here].min()) for s in (before, after) if here.any()]
        deep = max([depth, *(v / 10 for v in faces)])
        if not (whole or here.any()):
            continue
        for c in range(a, b):       # a leaf the build draws can run a column past what changed in the sheet
            rows = np.arange(h) if whole else h - 1 - np.flatnonzero(changed[:, c])          # from the foot
            here = (col == c) & (f.d <= NEAR)
            way = np.setdiff1d(np.arange(min(WAY, h)), rows)
            for r, back in [*((r, deep + NEAR) for r in rows), *((r, -after['out'][h - 1 - r, a:b].min() / 10 + SKIN) for r in way)]:
                columns = f.xz[here & (f.d >= -back)]
                out.append(np.c_[columns[:, 0], np.full(len(columns), base + r), columns[:, 1]])
    return np.unique(np.concatenate(out), axis=0) if out else np.empty((0, 3), np.int64)


def graft(solid, source, xyz):
    """`solid` with the positions `xyz` as `source` has them, appended to its rows so nothing of its own is rewritten.
    Returns (the new solid, the positions changed, their kinds)."""
    if not len(xyz):
        return solid, xyz, np.empty(0, np.int64)
    old, new = values(solid, xyz).astype(np.int64), values(source, xyz).astype(np.int64)
    change = (old != new) & ~((old != 0) & (old & 15 == new & 15))       # the same material keeps the cell and its paint
    at, kind = xyz[change], new[change]
    pad = np.array([8, 4, 8])
    if len(at):
        low, high = at.min(0) - pad, at.max(0) + pad
        grid = np.stack(np.meshgrid(*(np.arange(a, b + 1) for a, b in zip(low, high)), indexing='ij'), -1).reshape(-1, 3)
        near = values(solid, grid).astype(np.int64)
        for material in PAINTED:
            mine = (kind != 0) & (kind & 15 == material)
            there = (near != 0) & (near & 15 == material)
            if mine.any() and there.any():
                kind[mine] = near[there][cKDTree(grid[there]).query(at[mine])[1]]
    added = cells.runs(at.astype(np.int32), kind)
    count = len(solid['runs']) // 5
    made = dict(solid, runs=list(solid['runs']) + added.ravel().tolist(),
                frontGuesses=list(solid.get('frontGuesses', [])) + list(range(count, count + len(added))))
    return made, at, kind


def flat(solid):
    """The same cells with no run laid over another, for check_pack.mjs, which asks every run for its own kind. The pack
    is built from the appended rows as they are: pack.mjs lets the later win."""
    runs = np.asarray(solid['runs'], np.int64).reshape(-1, 5)
    xyz, kinds = cells.unpack(runs)
    order = np.lexsort((np.repeat(np.arange(len(runs)), runs[:, 1] - runs[:, 0]), *xyz.T))
    last = order[np.r_[(np.diff(xyz[order], axis=0) != 0).any(1), True]]
    return dict(solid, runs=cells.runs(xyz[last].astype(np.int32), kinds[last]).ravel().tolist(), frontGuesses=[])


def sheet(folder, name):
    with np.load(folder / f'{name}-0.npz') as z:
        return dict(z)


def held(xyz, hold):
    """`xyz` without what `hold` names: those cells stay BASE's. (x, z, radius) is a whole plan column, (x, y, z, radius)
    only the rows about one cell, so a loose cell does not bring back the wall over and under it."""
    for *at, radius in hold:
        axes = [0, 2] if len(at) == 2 else [0, 1, 2]
        xyz = xyz[np.abs(xyz[:, axes] - at).max(1) > radius]
    return xyz


def rows(report):
    """{front: [(x, y, z)]} of the cells a diagnosis of pack.mjs calls loose or overloaded."""
    names = dict(re.findall(r'^(\d+) (.+)\.json$', report, re.M))
    out = {}
    for i, *at in re.findall(r'^(?:loose|overload) (\d+) (-?\d+) (-?\d+) (-?\d+)\b', report, re.M):
        out.setdefault(names[i], []).append(tuple(map(int, at)))
    return out


def merged(before, after, spans):
    """`before`'s sheet with the columns of `spans` as `after` has them, so the sheet still says what the cells are
    everywhere else. The lists of approaches are `after`'s: entrance.py leaves the others' alone."""
    out = dict(after)
    for key, old in before.items():
        if key in out and old.shape[:2] == before['kind'].shape and out[key].shape == old.shape:
            out[key] = old.copy()
            for a, b in spans:
                out[key][:, a:b] = after[key][:, a:b]
    return out


def street(base, source, out, forms, root, also, hold):
    """Write OUT's sheets, solids, tiles and names. Returns {front: cells changed}."""
    out.mkdir(parents=True)
    (out / 'graft.txt').write_text(f'{base}\n{source}\n')
    shutil.copytree(base / 'solids', out / 'solids')
    shutil.copytree(base / 'names', out / 'names')
    for path in base.glob('*.npz'):
        shutil.copy(path, out)
    said = {}
    sea = int(cells.index(ac.bake.SEA))
    for name, mine in forms.items():
        front = json.loads((root / 'fronts' / f'{name}.json').read_text())
        mass = next(m for m in front['masses'] if not m.get('slab'))
        f = build.Front(mass['front'], front['origin'], front['along'], 3.5)
        solid = json.loads((base / 'solids' / f'{name}.json').read_text())
        other = json.loads((source / 'solids' / f'{name}.json').read_text())
        xyz = volume(f, int(cells.index(mass['y'][0])) - sea, mine, sheet(base, name), sheet(source, name), also.get(name, ()))
        made, at, _ = graft(solid, other, held(xyz, hold.get(name, ())))
        (out / 'solids' / f'{name}.json').write_text(json.dumps(made, separators=(',', ':')))
        spans = [entrance.cut(*q['outer']) for q in mine] + list(also.get(name, ()))
        np.savez_compressed(out / f'{name}-0.npz', **merged(sheet(base, name), sheet(source, name), spans))
        said[name] = len(at)
    return said


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base', type=Path)
    parser.add_argument('source', type=Path)
    parser.add_argument('out', type=Path, help='a folder of this program: made again if it is there')
    parser.add_argument('--entrances', type=Path, required=True)
    parser.add_argument('--dist', type=Path, required=True)
    parser.add_argument('--also', action='append', default=[], metavar='ID:A-B', help='columns taken whole, for braces')
    parser.add_argument('--hold', action='append', default=[], metavar='ID:X[:Y]:Z:R',
                        help='cells to leave as BASE has them: a column, or with Y the rows about one cell')
    args = parser.parse_args()
    if args.out.exists() and not (args.out / 'graft.txt').is_file():
        parser.error('OUT is there and graft.py did not make it')
    also = {}
    for item in args.also:
        name, span = item.split(':')
        also.setdefault(name, []).append(tuple(map(int, span.split('-'))))
    root = Path(os.environ['VW_RECON'])
    forms = json.loads(args.entrances.read_text())
    import shop_support
    import signs
    recon = Path(__file__).resolve().parents[1]
    pack = ['node', recon / 'pack.mjs', args.out / 'solids', args.dist, args.out / 'game']
    hold = {}
    for item in args.hold:
        name, *at = item.split(':')
        if len(at) not in (3, 4):
            parser.error('--hold takes ID:X:Z:R or ID:X:Y:Z:R')
        hold.setdefault(name, []).append(tuple(map(int, at)))
    for radius in (0, 3, 8, 14, 22):
        shutil.rmtree(args.out, ignore_errors=True)
        print('cells taken into each front', street(args.base, args.source, args.out, forms, root, also, hold), flush=True)
        made = subprocess.run(pack, capture_output=True, text=True)
        print(made.stdout, made.stderr[-2000:], flush=True)
        if not made.returncode:
            break
        order = sorted(p.stem for p in (args.out / 'solids').glob('*.json'))
        names = [order[int(i) - 10000] for i in re.findall(r'^skin (\d+) checked .* loose [1-9]', made.stdout, re.M)]
        if not names:
            raise ValueError('pack.mjs rejected the street, and not for a loose cell')
        with tempfile.TemporaryDirectory() as tmp:
            trial = Path(tmp)
            shutil.copytree(args.out / 'solids/tiles', trial / 'tiles')
            for name in names:
                shutil.copy(args.out / 'solids' / f'{name}.json', trial)
            said = subprocess.run(['node', recon / 'pack.mjs', trial, args.dist, '-', '--diagnose'], capture_output=True, text=True)
        loose = shop_support.failures(said)
        # What the solver calls loose stays as it stood, those rows only, a ring wider at every try.
        where = rows(said.stdout)
        for name in loose:
            print('loose, held as BASE has it', name, radius, where.get(name), flush=True)
            hold.setdefault(name, []).extend((x, y, z, radius) for x, y, z in where.get(name, ()))
    else:
        raise ValueError(f'still loose: {loose}')
    subprocess.run([*pack, '--check-skin'], check=True)
    signs.seat(args.out, args.out / 'game', root)
    (args.out / 'asked').mkdir()
    for path in (args.out / 'solids').glob('*.json'):
        (args.out / 'asked' / path.name).write_text(json.dumps(flat(json.loads(path.read_text())), separators=(',', ':')))
    print('check the page with check_pack.mjs', args.out / 'asked', args.out / 'game')


if __name__ == '__main__':
    main()
