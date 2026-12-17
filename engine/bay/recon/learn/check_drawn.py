"""Does the game draw a front in its sheet's paints, or in the tints that only name them?

    check_drawn.py SHEETS SHOTS       # SHEETS: street.py's folder, solids beside the sheets. SHOTS: colab_draw.py's pictures of it

`check_paints.py` reads the bundle. This reads the picture, which is what a person judges: until December 17, 2026 every
`--neutral` one showed tints while the bundle was right. For each wall, trim and frame in the sun, the stored paint and the tint are
each carried into the picture by one light (a gain a channel, one power for the film). Fails where the tints come out nearer.
Pictures are found by their front: E12-*.png. Needs VW_RECON."""
import argparse
import json
import pathlib
import sys

import cv2
import numpy as np

import answer_cells as ac
import bake
import block
import cells
import shapes
import world
from sheets import KINDS, oklab

LEAST, CELLS = 15, 40       # shapes a picture must show, and cells of each in the sun, before it says anything
CLIPPED = .95               # a channel burnt out to white has lost its hue
Y = np.array([.2126, .7152, .0722])


def linear(rgb):
    c = rgb / 255
    return np.where(c <= .04045, c / 12.92, ((c + .055) / 1.055) ** 2.4)


def project(shot, at):
    c = shot['camera']
    v = at - np.array(c['eyeCells'])
    deep = v @ np.array(c['forward'])
    w, h, f = (shot['rendered'][k] for k in 'whf')
    with np.errstate(divide='ignore', invalid='ignore'):
        x, y = w / 2 + f * (v @ np.array(c['right'])) / deep, h / 2 - f * (v @ np.array(c['up'])) / deep
    on = (deep > 0) & (x >= 0) & (x < w) & (y >= 0) & (y < h)
    return np.where(on, x, 0).astype(int), np.where(on, y, 0).astype(int), np.where(on, deep, np.inf)


def seen(front, folder, shot, picture):
    """A row a shape in view: its stored paint, its tint's paint, and the picture's colour at each of its cells, all linear."""
    name = front['id']
    spec, _ = block.described(front, True, block.heights(front)[0])
    xyz, kinds = cells.unpack(json.loads((folder / 'solids' / f'{name}.json').read_text())['runs'])
    solid, near = xyz[kinds != 0], np.full(picture.shape[:2], np.inf)
    for corner in np.stack(np.meshgrid(*[[0, .25, .5, .75, 1]] * 3), -1).reshape(-1, 3):
        if ((corner == 0) | (corner == 1)).any():
            x, y, deep = project(shot, solid + corner)
            np.minimum.at(near, (y, x), deep)
    material = np.array([ac.MATERIAL.get(k, 0) for k in KINDS])
    out = np.array([-spec['along'][1], 0, spec['along'][0]], float)
    survey = xyz + [0, int(cells.index(bake.SEA)), 0]
    rows = []
    ids = [i for i, m in enumerate(front['masses']) if not m.get('slab') and m in spec['masses']]
    for j, i in enumerate(ids):
        path = folder / f'{name}-{i}.npz'
        if not path.exists():
            continue
        with np.load(path) as z:
            sheet = {k: z[k] for k in ('kind', 'out', 'colour')}
        at = ac.unfold(spec, j, survey, kinds)[1]
        use = (at >= 0) & np.isin(sheet['kind'], [KINDS.index(k) for k in ('wall', 'trim', 'frame')])
        use[use] &= (kinds[at[use]] & 15) == material[sheet['kind'][use]]
        if not use.any():
            continue
        face = xyz[at[use]] + .5
        n = out * np.sign((np.array(shot['camera']['eyeCells']) - face.mean(0)) @ out)
        axis = abs(n).argmax()
        face[:, axis] += .5 * np.sign(n[axis])
        x, y, deep = project(shot, face)
        shown = np.isfinite(deep) & (deep <= near[y, x] + 1.2)
        owner, tint = shapes.pieces(sheet)[0][use], ac.TABLE[kinds[at[use]] >> 8]
        want, got = sheet['colour'][use].astype(float), linear(picture[y, x].astype(float))
        for q in np.unique(owner[shown]):
            mine = shown & (owner == q)
            if mine.sum() >= CELLS:
                rows.append((np.median(want[mine], 0), np.median(tint[mine], 0), got[mine]))
    return rows


def lit(rows):
    """The shapes' colours in the sun: the brighter of two levels of light over the whole picture."""
    light = [np.log(np.maximum(got @ Y, 1e-4) / np.maximum(want @ Y, 1e-4)) for want, _, got in rows]
    low, high = np.percentile(np.concatenate(light), [10, 90])
    for _ in range(30):
        bright = np.concatenate(light) > (low + high) / 2
        low, high = np.concatenate(light)[~bright].mean(), np.concatenate(light)[bright].mean()
    got = [(want, tint, np.median(g[s > (low + high) / 2], 0)) for (want, tint, g), s in zip(rows, light) if (s > (low + high) / 2).sum() >= CELLS]
    return [np.array(v).reshape(-1, 3) for v in zip(*[r for r in got if r[2].max() < CLIPPED])] or [np.zeros((0, 3))] * 3


def off(paint, picture):
    """How far in OKLab's a,b the middle shape is from its paint under the one light that suits them all best."""
    paint, want, best = np.log(np.maximum(paint, .002)), oklab(picture)[:, 1:], np.inf
    for power in np.arange(.3, 1.8, .05):
        rest = power * paint
        made = oklab(np.exp(rest + np.median(np.log(np.maximum(picture, .002)) - rest, 0)))[:, 1:]
        best = min(best, np.median(np.linalg.norm(made - want, axis=1)))
    return best


def check(folder, shots):
    files = {row['id']: row['file'] for row in json.loads((world.ROOT / 'fronts/index.json').read_text())['fronts']}
    bad = read = 0
    for path in sorted(shots.glob('*.png')):
        name = path.stem.split('-')[0]
        if name not in files or not (folder / 'solids' / f'{name}.json').exists():
            continue
        front = json.loads((world.ROOT / 'fronts' / files[name]).read_text())
        shot = json.loads(path.with_suffix('.json').read_text())['projection']
        rows = seen(front, folder, shot, cv2.imread(str(path))[..., ::-1])
        paint, tint, picture = lit(rows) if rows else [np.zeros((0, 3))] * 3
        if len(paint) < LEAST:
            print(f'{path.stem}: {len(paint)} shapes in the sun, too few to tell')
            continue
        a, b = off(paint, picture), off(tint, picture)
        read, bad = read + 1, bad + (b < a)
        print(f'{path.stem}: {len(paint)} shapes, {a:.4f} from their paints, {b:.4f} from their tints{"  DRAWN IN TINTS" if b < a else ""}')
    print(f'{read} pictures read, {bad} drawn in tints')
    return bad or not read


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('sheets', type=pathlib.Path)
    parser.add_argument('shots', type=pathlib.Path)
    args = parser.parse_args()
    sys.exit(bool(check(args.sheets, args.shots)))
