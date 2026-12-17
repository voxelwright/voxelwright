"""Puts the game beside the photograph, from the photograph's own camera.

    beside.py views x,y,z OUT [--metres 18] [--count 4] [--px 1200] [--from heldout|pano|both]
        Picks photographs that look at a point (world metres) from clearly different places, levels each one into a
        pinhole view and writes the crops and OUT/shots.json.
    node photograph.mjs --shots OUT/shots.json --out OUT/game --cells ...
    beside.py packed SURVEY_SHOTS GAME_SHOTS
        Lower solved photograph centres by the Bay sea level before judging a packed street.
    beside.py sheet OUT
        Writes OUT/beside.jpg: photograph, game, and the game's edges drawn in red on the photograph.
    beside.py score OUT x0,y0,z0,x1,y1,z1
        How well the game's edges inside a box (cells) fall on the photograph's. Needs the pictures taken with --depth.

A held-out photograph was never used to solve the cameras' shared geometry, so it is the fair one to judge by."""
import argparse
import json
import math
import pathlib
import sys

import cv2
import numpy as np

import world

sys.path.append(str(pathlib.Path(__file__).resolve().parents[1]))
import bake  # noqa: E402  (the palette's Python twin lives there)


def cut_perspective(view, photo, camera):
    """A level view cut from a perspective photograph, undoing its lens. Black where the photograph does not reach."""
    px, py = np.meshgrid(np.arange(view.w) - view.w / 2 + .5, np.arange(view.h) - view.h / 2 + .5)
    d = (view.f * view.forward + px[..., None] * view.right - py[..., None] * view.up) @ np.asarray(camera['R']).T
    K, (k1, k2) = np.asarray(camera['K']), camera['distortion'][:2]
    with np.errstate(divide='ignore', invalid='ignore'):
        x, y = d[..., 0] / d[..., 2], d[..., 1] / d[..., 2]
    r = x * x + y * y
    bend = 1 + k1 * r + k2 * r * r
    # past the radius where the lens model turns back on itself it folds a second picture into the view
    good = (d[..., 2] > 0) & (1 + 3 * k1 * r + 5 * k2 * r * r > 0)
    u = np.where(good, K[0, 0] * x * bend + K[0, 2], -1e4)
    v = np.where(good, K[1, 1] * y * bend + K[1, 2], -1e4)
    return cv2.remap(photo, u.astype(np.float32), v.astype(np.float32), cv2.INTER_AREA if K[0, 0] > 2 * view.f else cv2.INTER_LINEAR)


def candidates(point, which):
    """(photograph id, kind, path, camera, distance) of every photograph that could show a point, nearest first."""
    out = []
    for kind, name, folder in (('heldout', 'cameras_heldout.json', 'heldout'), ('pano', 'cameras.json', 'orig')):
        if which not in (kind, 'both') or not (world.ROOT / name).exists():
            continue
        for i, c in json.loads((world.ROOT / name).read_text()).items():
            path, to = world.ROOT / folder / f'{i}.jpg', np.asarray(point) - c['centre']
            if not path.exists() or 'K' in c and not shows(c, point):
                continue
            out.append((i, kind, path, c, float(np.linalg.norm(to))))
    return sorted(out, key=lambda c: c[4])


def shows(c, point):
    q, K = np.asarray(c['R']) @ (np.asarray(point) - c['centre']), np.asarray(c['K'])
    if q[2] <= 0:
        return False
    u, v = K[0, 0] * q[0] / q[2] + K[0, 2], K[1, 1] * q[1] / q[2] + K[1, 2]
    return 0 < u < 2 * K[0, 2] and 0 < v < 2 * K[1, 2]


def taken():
    """The month each photograph was taken, where the photographs' own list says."""
    import datetime
    path = world.ROOT / 'images.json'
    return {i['id']: datetime.datetime.fromtimestamp(i['captured_at'] / 1000, datetime.UTC).strftime('%Y-%m') for i in json.loads(path.read_text())} if path.exists() else {}


def views(point, out, metres, count, px, which, clear=.2):
    """Crops and shots. Two photographs taken from within 12 degrees of each other count as one place."""
    out.mkdir(parents=True, exist_ok=True)
    shots, bearings, months = [], [], taken()
    for i, kind, path, c, far in candidates(point, which):
        to = np.asarray(point) - c['centre']
        heading, pitch = math.atan2(to[0], -to[2]), math.asin(to[1] / far)
        if far < 8 or any(abs((heading - b + math.pi) % (2 * math.pi) - math.pi) < math.radians(12) for b in bearings):
            continue
        view = world.View(c['centre'], np.asarray(c['R']), heading, pitch, px, px, px * far / metres)
        photo = cv2.imread(str(path))
        crop = view.cut(photo) if kind == 'pano' else cut_perspective(view, photo, c)
        if (crop.max(2) == 0).mean() > clear:
            continue
        name = f'{len(shots)}-{i}'
        cv2.imwrite(str(out / f'{name}.photo.png'), crop)
        shots.append({'name': name, 'kind': kind, 'centre': list(map(float, c['centre'])), 'heading': heading, 'pitch': pitch, 'w': px, 'h': px, 'f': view.f, 'metres': far, 'taken': months.get(i)})
        bearings.append(heading)
        if len(shots) == count:
            break
    (out / 'shots.json').write_text(json.dumps(shots, indent=1))
    return shots


def sheet(out):
    rows = []
    for s in json.loads((out / 'shots.json').read_text()):
        photo, game = cv2.imread(str(out / f"{s['name']}.photo.png")), cv2.imread(str(out / 'game' / f"{s['name']}.png"))
        edges = cv2.Canny(cv2.GaussianBlur(game, (0, 0), 1.2), 60, 150) > 0
        over = (photo * .75).astype(np.uint8)
        over[edges] = (40, 40, 255)
        cv2.putText(photo, f"{s['kind']} {s['name']} {s['metres']:.0f} m", (16, 34), cv2.FONT_HERSHEY_SIMPLEX, .9, (255, 255, 255), 2)
        rows.append(np.hstack([photo, game, over]))
    cv2.imwrite(str(out / 'beside.jpg'), np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 88])


def gradient(picture):
    """Edge strength in four directions, each scaled by what is around it, so light and colour drop out."""
    g = cv2.GaussianBlur(cv2.cvtColor(picture, cv2.COLOR_BGR2GRAY).astype(np.float32), (0, 0), 1.5)
    x, y = cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1)
    bins = np.stack([np.maximum(0, abs(x * math.cos(t) + y * math.sin(t)) - .7 * np.hypot(x, y)) for t in np.arange(4) * math.pi / 4], -1)
    return bins / (np.sqrt(np.maximum(0, cv2.blur((bins ** 2).sum(-1), (65, 65))))[..., None] + 4)


TILE, REACH_M, PLAIN = 96, .8, .02
GLASS = 11          # build.py's material: a pane shows the street opposite, so its colour says nothing


def tints(photo, hit, mine, table):
    """How far the game's own colours are from the photograph's, and whether light and dark fall in the same places.
    Both are brought to one lightness first, so sun, shade and exposure drop out: what is left is hue and strength, in
    Lab units (2 is just visible, 10 is another colour). Panes are left out."""
    kinds = hit[..., 3]
    on = mine & (kinds & 15 != GLASS) & (photo.max(2) > 0)
    own = table[kinds >> 8 & 255]
    seen = (photo[..., ::-1].astype(np.float32) / 255) ** 2.2
    far, pairs = [], []
    for y in range(0, photo.shape[0] - TILE // 2 + 1, TILE // 2):
        for x in range(0, photo.shape[1] - TILE // 2 + 1, TILE // 2):
            cell = slice(y, y + TILE // 2), slice(x, x + TILE // 2)
            if on[cell].mean() < .5:
                continue
            two = np.stack([np.median(seen[cell][on[cell]], 0), np.median(own[cell][on[cell]], 0)]).astype(np.float32) + 1e-4
            grey = two @ np.array([.2126, .7152, .0722], np.float32)
            lab = cv2.cvtColor((two / grey[:, None] * .3)[None], cv2.COLOR_LRGB2Lab)[0]
            far.append(float(np.hypot(*(lab[0, 1:] - lab[1, 1:]))))
            pairs.append(np.log(grey))
    if len(far) < 8:
        return None, None
    a, b = np.argsort(np.argsort(np.array(pairs), 0), 0).T
    return float(np.median(far)), float(np.corrcoef(a, b)[0, 1])


def score(out, box):
    """Slides each tile of the game's picture over the photograph. A tile is right when its best match is within one
    cell and a half of where it should be, and clearly better than the matches around it.
        agree   the share of what the game drew that is right. A bare wall draws little, so it can score well here
        found   the share of what the photograph shows that the game drew, and drew right. Trees and cars in front of
                the building count against everybody, so it never reaches 1
        colour_off, light    see `tints`
    One line for every photograph, and one for all of them together."""
    table = np.clip(bake.palette(), 0, 1).astype(np.float32) ** 2.2
    tiles, each = [], {}
    for s in json.loads((out / 'shots.json').read_text()):
        photo, game = cv2.imread(str(out / f"{s['name']}.photo.png")), cv2.imread(str(out / 'game' / f"{s['name']}.png"))
        hit = np.fromfile(out / 'game' / f"{s['name']}.cells.bin", np.int32).reshape(s['h'], s['w'], 4)
        far = np.fromfile(out / 'game' / f"{s['name']}.depth", np.uint16).reshape(s['h'], s['w']) / 10
        mine = ((hit[..., :3] >= box[:3]) & (hit[..., :3] < box[3:])).all(-1) & (hit[..., 3] != 0)
        A, B, dark = gradient(game), gradient(photo), photo.max(2) == 0
        each[s['name']] = {'taken': s.get('taken'), 'off': tints(photo, hit, mine, table)}
        for y in range(0, s['h'] - TILE + 1, TILE // 2):
            for x in range(0, s['w'] - TILE + 1, TILE // 2):
                cell = slice(y, y + TILE), slice(x, x + TILE)
                if mine[cell].mean() < .8 or dark[cell].any():
                    continue
                per_m = s['f'] / np.median(far[cell][mine[cell]])
                r = int(round(REACH_M * per_m))
                y0, x0, y1, x1 = y - r, x - r, y + TILE + r, x + TILE + r
                t = A[cell]
                if min(y0, x0) < 0 or y1 > s['h'] or x1 > s['w']:
                    continue
                drew, shows = t.std() >= PLAIN, B[cell].std() >= PLAIN
                u = v = best = over = 0.
                if drew:
                    c = cv2.matchTemplate(B[y0:y1, x0:x1], t, cv2.TM_CCOEFF_NORMED)
                    _, best, _, (u, v) = cv2.minMaxLoc(c)
                    u, v, over = (u - r) / per_m * 100, (v - r) / per_m * 100, best - np.median(c)
                tiles.append((s['name'], drew, shows, u, v, best, over))
    lines = {n: summary([q[1:] for q in tiles if q[0] == n]) | {'taken': e['taken'], 'colour_off': e['off'][0] and round(e['off'][0], 1),
             'light': e['off'][1] and round(e['off'][1], 2)} for n, e in each.items()}
    known = [e['off'] for e in each.values() if e['off'][0] is not None]
    return summary([q[1:] for q in tiles]) | {
        'colour_off': round(float(np.median([k[0] for k in known])), 1) if known else None,
        'light': round(float(np.median([k[1] for k in known])), 2) if known else None, 'views': lines}


def summary(tiles):
    q = np.array(tiles, float).reshape(-1, 6)
    drew, shows, t = q[:, 0] > 0, q[:, 1] > 0, q[:, 2:]
    if not drew.any():
        return {'tiles': 0, 'shown': int(shows.sum()), 'agree': None, 'found': 0.}
    right = drew & (t[:, 3] > .2) & (np.hypot(t[:, 0], t[:, 1]) <= 15)
    found = round(float((right & shows).sum() / max(1, shows.sum())), 3)
    t, right = t[drew], right[drew]
    sure = t[:, 3] > .2
    # the shift most confident tiles share, if they share one: an offset of the whole front, apart from its details
    near = np.array([(np.hypot(*(t[sure, :2] - q).T) <= 10).sum() for q in t[sure, :2]]) if sure.any() else np.zeros(0)
    peak = np.median(t[sure, :2][np.hypot(*(t[sure, :2] - t[sure, :2][near.argmax()]).T) <= 10], 0) if len(near) else np.full(2, np.nan)
    return {'tiles': len(t), 'shown': int(shows.sum()), 'agree': round(float(right.mean()), 3), 'found': found,
            'shared_across_cm': round(float(peak[0]), 1), 'shared_up_cm': round(float(-peak[1]), 1),
            'share': round(float(near.max() / len(t)), 3) if len(near) else 0., 'match': round(float(np.median(t[:, 2])), 3)}


def packed(shot):
    """The pinhole is unchanged. Only its origin moves to BAY1 coordinates."""
    x, y, z = shot['centre']
    return dict(shot, centre=[x, y - bake.SEA, z])


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('step', choices=['views', 'sheet', 'score', 'packed'])
    p.add_argument('args', nargs='+')
    p.add_argument('--metres', type=float, default=18)
    p.add_argument('--count', type=int, default=4)
    p.add_argument('--px', type=int, default=1200)
    p.add_argument('--from', dest='which', default='heldout', choices=['heldout', 'pano', 'both'])
    a = p.parse_args()
    if a.step == 'packed':
        src, dst = (pathlib.Path(name).expanduser() for name in a.args)
        if src.resolve() == dst.resolve():
            p.error('keep the survey cameras separate')
        dst.write_text(json.dumps([packed(s) for s in json.loads(src.read_text())], indent=1))
    elif a.step == 'sheet':
        sheet(pathlib.Path(a.args[0]).expanduser())
    elif a.step == 'score':
        print(json.dumps(score(pathlib.Path(a.args[0]).expanduser(), np.array([int(v) for v in a.args[1].split(',')])), indent=1))
    else:
        for s in views([float(v) for v in a.args[0].split(',')], pathlib.Path(a.args[1]).expanduser(), a.metres, a.count, a.px, a.which):
            print(s['name'], s['kind'], f"{s['metres']:.1f} m, heading {math.degrees(s['heading']) % 360:.0f}")
