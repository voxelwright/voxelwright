"""Signs that stand square to the wall: a flat board of cells out from it, with a face on each side that was seen.

A wall sheet smears such a sign: a point d out of the wall lies d * ray_along / ray_out further along it, another way in every
view. So the views of one side are laid on the plane square to the wall at a column, where they agree on what stands there.

    blades.py SHEETS MASKS OUT      # the proposals of every ground wall, for review: OUT/proposals.json and OUT/proposals.png

The program only proposes. A ladder, a fire escape's cheek or a bay's side also stands square to the wall, so which proposals are
signs is a person's or a vision model's to say, as for advertising (placements.py): the area's private review file, signs.json.
signs.py hangs what it names. Each face is from its own side's views alone, so no text is ever mirrored.
A side no photograph shows is hung with what the other says, marked `guessed`."""
import argparse
import json
import math
import os
from pathlib import Path
import sys

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import build  # noqa: E402
import cells  # noqa: E402
from sheets import PX  # noqa: E402

CELL = .1
DEEP = 26               # cells out from the wall that a face may reach
NEAR = 1, 11            # and where a board is looked for: further out, the views share too little
SLOPE = .45, 3.5        # how far along a view's ray runs for one out: less shows the board edge on, more lies it flat
SCAN = 4                # pixels a cell in which columns are searched
THICK = .15             # m: how far behind the wall line a board may reach to hold on
SPARE = 3               # cells round the review's rectangle in which its edges are looked for, where no board is found in it
SNUG = 1                # and round a found board: further out the next ledge is a better edge than the sign's own
LOOSE = 5               # cells round the review's rectangle that are surely no part of the sign: it is drawn by eye, too big
SHIFT = 3.              # columns a side's face may lie from the board's column: a sign box is thick, and each face is its own plane
BETTER = .1             # how much more alike the views have to be there before the face is moved
# A proposal: the views of different slope agree on upright edges there, and on none of the planes a wall could have there.
AGREES, BEYOND = .5, .25
HIGH, WIDE = 8, 4       # cells, at the least
CLEAR = 2.              # m over the foot of the sheet: people walk under a sign


def slope(sheet, v, column):
    ray = sheet['ray'][v][:, min(max(int(column), 0), sheet['ray'].shape[2] - 1)]
    return float(np.median(ray[:, 0] / np.maximum(ray[:, 2], .15)))


def seen_from(sheet, column, side):
    """The views that see the face of a board at `column` that looks along the wall (`side` 1) or against it (-1)."""
    return [v for v in range(len(sheet['rgb'])) if SLOPE[0] < side * slope(sheet, v, column) < SLOPE[1]]


def plane(sheet, hide, v, box, at, side, fine=2):
    """One view of the rectangle `box` (top, left, bottom, right, in cells) of the plane square to the wall at column `at`, as
    signs.laid gives a rectangle of the wall. Across it runs what a reader of that side reads: cells out from the wall on the
    side that looks against the wall's direction, and DEEP less that on the other, where the wall is on the right."""
    t, l, b, r = box
    k = PX * fine
    h, w = round((b - t) * k), round((r - l) * k)
    x = l + (np.arange(w) + .5) / k
    y = t + (np.arange(h) + .5) / k
    d = (x if side < 0 else DEEP - x)[None].astype(np.float32)
    rows = sheet['ray'].shape[1]
    ray = sheet['ray'][v][:, min(max(int(at), 0), sheet['ray'].shape[2] - 1)].astype(np.float32)
    along, up, front = (np.interp(y, np.arange(rows) + .5, ray[:, c]).astype(np.float32)[:, None] for c in range(3))
    front = np.maximum(front, .15)
    u = ((at - d * along / front) * PX - .5).astype(np.float32)
    s = ((y[:, None].astype(np.float32) + d * up / front) * PX - .5).astype(np.float32)
    clear = (sheet['seen'][v] & ~hide[v]).astype(np.uint8)
    img = cv2.remap(sheet['rgb'][v], u, s, cv2.INTER_CUBIC, borderMode=cv2.BORDER_CONSTANT)
    return img, cv2.remap(clear, u, s, cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT) > 0


def across(img):
    """The upright edges of a picture. Sills and courses run along the wall and agree wherever they are laid."""
    g = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32), (0, 0), 1.2)
    return cv2.Sobel(g, cv2.CV_32F, 1, 0)


def scan(sheet, hide):
    """Where edges of views of different slope agree on a plane square to the wall: (weight, column, side, box, agreement)."""
    import signs
    h, width = sheet['ray'].shape[1:3]
    k, got = SCAN, []
    box = lambda q: cv2.boxFilter(q, -1, (k * 5, k * 6))
    for at in np.arange(1., width - 1, .5):
        for side in (1, -1):
            near = NEAR[0] if side < 0 else DEEP - NEAR[1]
            views = []
            for v in seen_from(sheet, at, side):
                img, ok = plane(sheet, hide, v, (0, near, h, near + NEAR[1] - NEAR[0]), at, side, k / PX)
                if ok.mean() > .3:
                    edge = across(img)
                    edge[~ok] = 0
                    views.append((abs(slope(sheet, v, at)), edge, ok))
            if len(views) < 2:
                continue
            views.sort(key=lambda g: g[0])
            power = [box(e * e) for _, e, _ in views]
            pairs = []
            for i in range(len(views)):
                for j in range(i):
                    if views[i][0] / views[j][0] < 1.3:
                        continue
                    c = box(views[i][1] * views[j][1]) / np.sqrt(power[i] * power[j] + 1e-3)
                    c[(power[i] < 900) | (power[j] < 900) | (box((views[i][2] & views[j][2]).astype(np.float32)) < .9)] = 0
                    pairs.append(c)
            if len(pairs) < 2:
                continue
            score = np.sort(np.stack(pairs), 0)[::-1][:3].mean(0)
            _, lab, rows, _ = cv2.connectedComponentsWithStats((score > .45).astype(np.uint8))
            for i, (x, y, w, tall, area) in enumerate(rows[1:], 1):
                if area >= k * k * 8 and w >= k * 1.5 and tall >= k * 2:
                    got.append((float(score[lab == i].sum() / k / k), float(at), side, (y / k, x / k + near, (y + tall) / k, (x + w) / k + near)))
    keep = []
    for g in sorted(got, reverse=True):
        if not any(abs(q[1] - g[1]) < (6 if q[2] == g[2] else 3) and min(q[3][2], g[3][2]) > max(q[3][0], g[3][0]) for q in keep):
            keep.append(g)
    return keep


def beyond(sheet, hide, at, side, box):
    """(how alike the views are on the plane square to the wall, how alike at best on a plane a wall behind it could have)."""
    import signs
    views = seen_from(sheet, at, side)

    def mean(shown):
        got = []
        for i, (a, on, v) in enumerate(shown):
            for b, other, w in shown[:i]:
                both = on & other
                s, t = abs(slope(sheet, v, at)), abs(slope(sheet, w, at))
                if max(s, t) / min(s, t) >= 1.25 and both.mean() > .6:
                    got.append(signs.alike(a, b, both))
        return float(np.mean(sorted(got)[::-1][:4])) if len(got) >= 2 else -1.

    def of(lay):
        return mean([(across(img), ok, v) for v, (img, ok) in ((v, lay(v)) for v in views)])
    on = of(lambda v: plane(sheet, hide, v, box, at, side, 1))
    t, l, b, r = box
    deep = (l, r) if side < 0 else (DEEP - r, DEEP - l)
    x0, x1 = sorted((at - side * deep[0], at - side * deep[1]))
    wall = (t, max(x0 - 1, 0), b, min(x1 + 1, sheet['ray'].shape[2]))
    return on, max(of(lambda v: signs.laid(sheet, hide, v, wall, out, 1)) for out in np.arange(-1.2, .21, .1))


def proposals(sheet, hide):
    h = sheet['ray'].shape[1]
    got = []
    for weight, at, side, box in scan(sheet, hide):
        t, l, b, r = box
        if b - t < HIGH or r - l < WIDE or b > h - CLEAR / CELL or (t + b) / 2 < h - 55:
            continue
        on, wall = beyond(sheet, hide, at, side, box)
        if on >= AGREES and on - wall >= BEYOND:
            deep = (l, r) if side < 0 else (DEEP - r, DEEP - l)
            got.append({'at': at, 'side': side, 'rows': [round(t, 1), round(b, 1)], 'out': [round(float(q), 1) for q in deep],
                        'agree': round(on, 2), 'wall_agrees': round(wall, 2)})
    return got


def settle(sheet, hide, at, side, area):
    """The column of one side's face: where its views of the rectangle are most alike, `at` unless another is clearly better."""
    import signs
    def alike(a):
        got = [(signs.print_of(i), ok) for i, ok in (plane(sheet, hide, v, area, a, side, 1) for v in seen_from(sheet, at, side)) if ok.mean() > .5]
        pairs = sorted((signs.alike(p, q, m & n) for i, (p, m) in enumerate(got) for q, n in got[:i]), reverse=True)
        return float(np.mean(pairs[:4])) if pairs else -1.
    best = max((alike(at + d), at + d) for d in side * np.arange(0, SHIFT + .1, .5))
    return float(best[1]) if best[0] > alike(at) + BETTER else at


def board(img, drawn):
    """The rectangle (top, left, bottom, right, in pixels) of what stands out of a loose picture of a sign, or None.
    `drawn` is the review's rectangle in it: what lies outside is surely street, and GrabCut tells the rest apart by colour."""
    h, w = img.shape[:2]
    top, left, bottom, right = (int(q) for q in drawn)
    rect = (max(left, 1), max(top, 1), min(right, w - 1) - max(left, 1), min(bottom, h - 1) - max(top, 1))
    mask = np.zeros((h, w), np.uint8)
    cv2.setRNGSeed(1)
    cv2.grabCut(img[..., ::-1].copy(), mask, rect, np.zeros((1, 65)), np.zeros((1, 65)), 6, cv2.GC_INIT_WITH_RECT)
    on = cv2.morphologyEx(((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD)).astype(np.uint8), cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    n, _, stats, _ = cv2.connectedComponentsWithStats(on)
    if n < 2:
        return None
    # every piece of some size: a board whose colour is also the shop front's is found by its print alone
    big = stats[1:][stats[1:, 4] >= .08 * stats[1:, 4].max()]
    x0, y0 = big[:, 0].min(), big[:, 1].min()
    return int(y0), int(x0), int((big[:, 1] + big[:, 3]).max()), int((big[:, 0] + big[:, 2]).max())


def face(sheet, hide, at, side, rows, out):
    """The face on one side of a board of `rows` by `out` cells at column `at`, or why there is none. The dict holds the picture,
    its rectangle in cells (rows, and cells out), the views and the sharpest of them."""
    import signs
    seeing = set(seen_from(sheet, at, side))
    if len(seeing) < 2:
        return {'why': 'not two views see this side'}
    deep = out if side < 0 else (DEEP - out[1], DEEP - out[0])
    area = int(rows[0]), int(deep[0]), int(math.ceil(rows[1])), int(math.ceil(deep[1]))
    column = settle(sheet, hide, at, side, area)
    moved = math.ceil(abs(column - at))         # on another plane the board lies further in or out than the review saw it
    area = area[0], max(area[1] - moved, 0), area[2], min(area[3] + moved, DEEP)

    def around(area, far):
        return (max(area[0] - far, 0), max(area[1] - far, 0), min(area[2] + far, sheet['ray'].shape[1]), min(area[3] + far, DEEP))

    def lay(sheet, hide, v, box, _):
        img, ok = plane(sheet, hide, v, box, column, side, signs.FINE)
        return img, ok & (v in seeing)
    loose = around(area, LOOSE)
    views = signs.stack(sheet, hide, loose, 0, area, lay)
    spare = SPARE
    if len(views) >= 2:
        k = PX * signs.FINE
        found = board(signs.compose(views)[0], [(area[i] - loose[i % 2]) * k for i in range(4)])
        if found:
            found = tuple(loose[i % 2] + found[i] / k for i in range(4))
            found = max(area[0], math.floor(found[0])), max(area[1], math.floor(found[1])), min(area[2], math.ceil(found[2])), min(area[3], math.ceil(found[3]))
            if found[2] - found[0] >= WIDE and found[3] - found[1] >= WIDE:
                area, spare = found, SNUG
    box = around(area, spare)
    views = signs.stack(sheet, hide, box, 0, area, lay)
    if len(views) < 2:
        return {'why': 'only one view shows this side, so nothing confirms it'}
    rect, sure = signs.outline(signs.compose(views)[0], area, box)
    k = PX * signs.FINE
    y0, x0, y1, x1 = (int(round((rect[i] - box[i % 2]) * k)) for i in range(4))
    cut = [(v, p[y0:y1, x0:x1], c[y0:y1, x0:x1]) for v, p, c, _, _ in views]
    cut = [(v, p, c, signs.sharpness(np.clip(p, 0, 255).astype(np.uint8), c)) for v, p, c in cut if c.mean() > .4]
    if len(cut) < 2:
        return {'why': 'only one view shows this side whole'}
    same = signs.halves(cut)
    if same < (signs.SAME if len(cut) > 3 else signs.SURE):
        return {'why': f'the views do not agree on what is printed ({same:.2f})'}
    img = signs.compose(cut)[0]
    deep = (rect[1], rect[3]) if side < 0 else (DEEP - rect[3], DEEP - rect[1])
    return {'img': img, 'rows': (rect[0], rect[2]), 'out': (max(float(deep[0]), 0.), float(deep[1])), 'same': same, 'sure': sure,
            'views': [v for v, *_ in cut], 'column': column, 'sharpest': max(cut, key=lambda g: g[3] * g[2].mean())[0]}


def other_side(faces):
    """What the side no photograph shows is given: what the seen side says, the way that side's reader reads it, and marked as guessed.
    A shop hangs a sign out to be read from both ends of the street; a bare board there reads as a black slab."""
    return {-side: dict(got, guessed=True) for side, got in faces.items() if -side not in faces}


def hang(sheet, hide, answer, wall, name, entry, views, cameras, meta, folder, host, mass_spec, spec):
    """One sign of the review file: `at` (the column), `rows`, `out`, and `faces` where a side has its own `out`.
    Returns (records, the row of answer['blades'] or None, why not)."""
    import placements
    import signs
    at, rows = float(entry['at']), entry['rows']
    faces, why = {}, []
    for side in (-1, 1):
        got = face(sheet, hide, at, side, rows, entry.get('faces', {}).get(str(side), entry['out']))
        if 'why' not in got and signs.printed(np.clip(got['img'], 0, 255).astype(np.uint8)) < signs.PRINTED:
            got = {'why': 'next to nothing is printed on it'}
        if 'why' in got:
            why.append(got['why'])
        else:
            faces[side] = got
    if not faces:
        return [], None, '; '.join(dict.fromkeys(why))
    for side, got in other_side(faces).items():
        faces[side] = got
    # a row of world cells hangs from a floored top, not from the wall's own: the rows that hold the faces, and no more
    frac = wall.y1 / CELL - cells.index(spec['masses'][mass_spec]['y'])[1]
    row0 = max(math.floor(min(q['rows'][0] for q in faces.values()) - frac), 0)
    row1 = math.ceil(max(q['rows'][1] for q in faces.values()) - frac)
    out0 = min(q['out'][0] for q in faces.values())
    out1 = max(q['out'][1] for q in faces.values())
    column = int(at)
    paints, lit = [], {}
    for side, got in faces.items():
        lit[side], paint = signs.lit(got['img'], signs.light(sheet, hide, got['sharpest'], answer, (row0, max(column - 3, 0), row1, column + 3)))
        paints.append(paint)
    board = [at, row0, row1, out0, out1, *np.mean(paints, 0)]
    xyz, _ = cells_of([board], spec, mass_spec)
    m = spec['masses'][mass_spec]
    f = build.Front(m['front'], spec['origin'], spec['along'], DEEP * CELL + .5)
    a = at * CELL
    k = min(max(int(np.searchsorted(f.start, a, side='right')) - 1, 0), len(f.length) - 1)
    t = (f.p[k + 1] - f.p[k]) / f.length[k]
    n = np.array([-t[1], t[0]])
    point = f.p[k] + (a - f.start[k]) * t
    records = []
    for side, got in faces.items():
        # as far from the board's middle as its foremost corner, and signs.PROUD further
        clear = float(((( xyz[:, [0, 2]] + .5) * CELL - point) @ (side * t)).max()) + CELL / 2 * np.abs(t).sum() + signs.PROUD
        xz = point + side * clear * t + n * sum(got['out']) / 2 * CELL
        high, low = wall.y1 - got['rows'][0] * CELL, wall.y1 - got['rows'][1] * CELL
        turn = side * t
        place = {'centre': [round(float(q), 3) for q in (xz[0], (high + low) / 2, xz[1])],
                 'turn': round(math.degrees(math.atan2(turn[0], -turn[1])) % 360, 2), 'tilt': 0.,
                 'size': [round((got['out'][1] - got['out'][0]) * CELL, 3), round(high - low, 3)]}
        ident = f"{name}-b{column}-{'a' if side < 0 else 'b'}".lower()
        cv2.imwrite(str(folder / f'{ident}.jpg'), lit[side][..., ::-1], [cv2.IMWRITE_JPEG_QUALITY, 93])
        best = views[got['sharpest']]
        evidence = []
        for i in sorted((views[v] for v in got['views']), key=lambda i: i != best):
            cam = placements.Photo(i, cameras[i], (meta[i]['height'], meta[i]['width']))
            evidence.append({'image': i, 'taken': meta[i]['captured_at'], 'corners': np.round(cam.pixel(placements.corners(place)), 1).tolist()})
        where = [row0, max(column - 1, 0), row1, column + 1]
        records.append({'id': ident, 'kind': 'name', 'mount': 'facade', 'host': host, 'face': place, 'frame': {'border': 0., 'deep': 0., 'posts': []},
                        'light': 'none', 'source': 'guessed' if got.get('guessed') else 'seen', 'evidence': [] if got.get('guessed') else evidence, 'error_cm': 10., 'state': 'standing', 'picture': f'{ident}.jpg',
                        'wall': name, 'cells': where, 'area': where, 'out': int(math.ceil(out1)), 'out_by': 'views',
                        'agree': round(got['same'], 2), 'edges': got['sure'], 'blade': {'at': at, 'side': side, 'read': got['column']}})
    return records, board, None


def cells_of(boards, spec, mass):
    """The world cells of a mass's boards, rows of (column at, top row, row past the last, cells out from, to, r, g, b): (xyz, which)."""
    m = spec['masses'][mass]
    f = build.Front(m['front'], spec['origin'], spec['along'], DEEP * CELL + .5)
    top = cells.index(m['y'])[1]
    centre = (f.xz + .5) * CELL
    xyz, which = [np.zeros((0, 3), int)], [np.zeros(0, int)]
    for n, (at, row0, row1, out0, out1, *_) in enumerate(np.asarray(boards, float)):
        a = at * CELL
        k = min(max(int(np.searchsorted(f.start, a, side='right')) - 1, 0), len(f.length) - 1)
        t = (f.p[k + 1] - f.p[k]) / f.length[k]
        rel = centre - (f.p[k] + (a - f.start[k]) * t)
        along, out = rel @ t, rel @ np.array([-t[1], t[0]])
        plank = (np.abs(along) <= CELL / 2 * np.abs(t).sum()) & (out >= -THICK) & (out <= out1 * CELL)
        inner = -THICK if out0 < 1.5 else (out0 - .5) * CELL          # a board at the wall holds on along its whole height
        for row in range(int(row0), int(row1)):
            # the plank from the board's inner edge out, and along its top row an arm back to the wall
            use = plank & ((out >= inner) | (row == int(row0)))
            xz = f.xz[use]
            xyz.append(np.column_stack([xz[:, 0], np.full(len(xz), top - 1 - row), xz[:, 1]]))
            which.append(np.full(len(xz), n))
    return np.concatenate(xyz).astype(int), np.concatenate(which)


def main():
    import more_masks
    import street
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for a in ('sheets', 'masks', 'out'):
        parser.add_argument(a, type=Path)
    args = parser.parse_args()
    cv2.setNumThreads(1)
    reserved = more_masks.excluded(Path(os.environ['VW_RECON']))
    args.out.mkdir(parents=True, exist_ok=True)
    found, rows = [], []
    for path in sorted(args.sheets.glob('*-0.npz')):
        views, sheet = street.read(path, reserved)
        hide, _ = street.masks(args.masks / path.name, sheet['rgb'])
        for n, q in enumerate(proposals(sheet, hide)):
            q = {'wall': path.stem, 'n': n} | q
            found.append(q)
            deep = q['out'] if q['side'] < 0 else [DEEP - q['out'][1], DEEP - q['out'][0]]
            box = max(q['rows'][0] - 3, 0), max(deep[0] - 3, 0), q['rows'][1] + 3, min(deep[1] + 3, DEEP)
            shown = [plane(sheet, hide, v, box, q['at'], q['side'], 1)[0][..., ::-1] for v in seen_from(sheet, q['at'], q['side'])[:4]]
            row = np.hstack([np.pad(p, ((0, 0), (0, 4), (0, 0)), constant_values=255) for p in shown])
            row = cv2.resize(row, None, fx=200 / row.shape[0], fy=200 / row.shape[0], interpolation=cv2.INTER_CUBIC)[:, :900]
            row = np.pad(row, ((18, 4), (0, 900 - row.shape[1]), (0, 0)), constant_values=40)
            cv2.putText(row, f"{path.stem} at {q['at']} side {q['side']} rows {q['rows']} out {q['out']} {q['agree']}/{q['wall_agrees']}",
                        (3, 13), 0, .42, (255, 255, 255), 1)
            rows.append(row)
        print(path.stem, sum(q['wall'] == path.stem for q in found), 'proposals', flush=True)
    (args.out / 'proposals.json').write_text(json.dumps(found, indent=1) + '\n')
    if rows:
        cv2.imwrite(str(args.out / 'proposals.png'), np.vstack(rows))


if __name__ == '__main__':
    main()
