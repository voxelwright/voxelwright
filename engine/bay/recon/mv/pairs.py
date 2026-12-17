"""Cuts picture pairs for the stereo model from any two photographs that see a front, whatever their place and angle.

    pairs.py pano ID ...      # panoramas of the 2023 drive: pairs 2 and 4 steps apart, and 2 and 3 for the ground floor
    pairs.py more ID ...      # the photographs of other days (cameras_more.json), with each other and with the drive

Writes BIG/pack-SET/ID/{index.json,pair/*.jpg} in the form exp1's gpu_stereo.py reads. Rows of a pair are level with each other, and no
shift means the farthest corner of the box (fusion.BEHIND into the building). Each picture gets its own exposure, because what stands under
a canopy is nearly black in the photographs. Reserved photographs are refused by volume.py."""
import json
import math
import sys

import cv2
import numpy as np

import volume
import cut
import fusion
import unroll
import world

PX, MOST = .0125, 2240 * 1792       # metres a pixel at the wall, and the largest picture the GPU takes
LOW = 5.5
NOW = '2023-10-10'       # the day whose looks are wanted


class Camera:
    def __init__(self, i, c, path, day=None):
        self.i, self.c, self.R, self.path, self.day = i, np.array(c['centre'], float), np.array(c['R'], float), path, day
        self.K = np.array(c['K'], float) if 'K' in c else None
        self.k = (list(c.get('distortion') or []) + [0, 0])[:2]
        self.sharp = self.K[0, 0] if self.K is not None else 7680 / (2 * math.pi)
        # a lens model turns back on itself past some radius and folds far things into the picture: the first such radius, squared
        a, b = 5 * self.k[1], 3 * self.k[0]
        turns = [r for r in (np.roots([a, b, 1]) if abs(a) > 1e-12 else np.roots([b, 1]) if abs(b) > 1e-12 else []) if abs(np.imag(r)) < 1e-9 and np.real(r) > 0]
        self.reach = min(map(np.real, turns), default=np.inf)

    def pixel(self, d):
        """Photograph pixel of world directions, and whether the photograph has it."""
        q = d @ self.R.T
        if self.K is None:
            u, v = world.pano_pixel(q, 3840, 7680)
            return u, v, np.ones(u.shape, bool)
        with np.errstate(divide='ignore', invalid='ignore'):
            x, y = q[..., 0] / q[..., 2], q[..., 1] / q[..., 2]
        r = x * x + y * y
        bend = 1 + self.k[0] * r + self.k[1] * r * r
        u, v = self.K[0, 0] * x * bend + self.K[0, 2], self.K[1, 1] * y * bend + self.K[1, 2]
        w, h = self.K[0, 2] * 2, self.K[1, 2] * 2
        with np.errstate(invalid='ignore'):
            good = (q[..., 2] > 0) & (r < self.reach) & (u >= 0) & (v >= 0) & (u < w) & (v < h)
        return u, v, good

    def cut(self, rays, f, photo, mask=None):
        u, v, good = self.pixel(rays)
        if photo.shape[1] != 7680 and self.K is None:
            u, v = (u + .5) * photo.shape[1] / 7680 - .5, (v + .5) * photo.shape[1] / 7680 - .5
        if self.sharp > 1.5 * f:
            photo = cv2.GaussianBlur(photo, (0, 0), .4 * self.sharp / f)
        u, v = np.where(good, u, -10).astype(np.float32), np.where(good, v, -10).astype(np.float32)
        out = cv2.remap(photo, u, v, cv2.INTER_CUBIC, borderMode=cv2.BORDER_WRAP if self.K is None else cv2.BORDER_CONSTANT)
        clear = good if mask is None else good & (cv2.remap(mask, u, v, cv2.INTER_NEAREST) == 0)
        return out, clear


def panoramas():
    cams = unroll.cameras()
    volume.allowed(cams)
    return {i: Camera(i, {'centre': c, 'R': R}, world.ROOT / f'orig/{i}.jpg', NOW) for i, (c, R, _) in cams.items()}


def more(file=None):
    """Photographs of other days. The reserved ones are dropped here and refused again when a file is opened."""
    cams = json.loads((file or world.ROOT / 'cameras_more.json').read_text())
    cams = cams.get('cameras', cams)
    return {i: Camera(i, c, world.ROOT / f'orig_more/{i}.jpg', str(c.get('day') or c.get('date') or '')) for i, c in cams.items() if i not in volume.reserved()}


def surface(wall, low=False):
    """Points all over the front's box faces, with the way each looks."""
    s, y = np.meshgrid(np.arange(-.5, wall.width + .6, .4), np.arange(-.2, LOW if low else wall.height + .7, .4))
    s, y = s.ravel(), y.ravel()
    return wall.o + s[:, None] * wall.along + y[:, None] * np.array([0, 1., 0])


def exposed(img, clear):
    """The picture at an exposure of its own: the middle brightness of what it shows becomes a middle grey."""
    lin = (img.astype(np.float32) / 255) ** 2.2
    mid = np.median(lin[clear][:, 1]) if clear.any() else .18
    g = np.clip(.16 / max(mid, 1e-4), .7, 8)
    lin = lin * g
    return (np.clip(lin / (1 + lin) * 1.5, 0, 1) ** (1 / 2.2) * 255).astype(np.uint8)


def rectify(wall, a, b, low=False):
    """Two level pictures of the front from cameras a and b, or the reason they do not suit."""
    P = surface(wall, low)
    sees = a.pixel(P - a.c)[2] & b.pixel(P - b.c)[2]
    for c in (a, b):      # within reach and not at a grazing angle
        v = c.c - P
        n = np.linalg.norm(v, axis=1)
        sees &= (v @ wall.out / n > .18) & (n < 38)
    if sees.mean() < .12:
        return 'shared view too small'
    P = P[sees]
    mid, at = P.mean(0), (a.c + b.c) / 2
    sight = mid - at
    sight /= np.linalg.norm(sight)
    if (b.c - a.c) @ np.cross([0, -1., 0], sight) < 0:
        a, b = b, a
    x = b.c - a.c
    base = np.linalg.norm(x)
    x = x / base
    if base < .4 or abs(x @ sight) > .87 or abs(x[1]) > .5:
        return 'one behind the other'
    z = sight - (sight @ x) * x
    z /= np.linalg.norm(z)
    axes = np.array([x, np.cross(z, x), z])
    lot = np.concatenate([P + wall.out * d for d in (-fusion.BEHIND, 0, 2.)])
    deep = (lot - a.c) @ z
    if deep.min() < 1.5:
        return 'too near'
    zero, main = deep.max(), np.median((P - a.c) @ z)
    f = min(main / PX, max(a.sharp, b.sharp) * 1.4)
    q = (lot - a.c) @ axes.T
    u, v = q[:, 0] / q[:, 2], q[:, 1] / q[:, 2]
    qb = (lot - b.c) @ axes.T
    ub = qb[:, 0] / qb[:, 2] + base / zero
    u0, u1, v0, v1 = min(np.percentile(u, 1), np.percentile(ub, 1)), max(np.percentile(u, 99), np.percentile(ub, 99)), v.min(), v.max()
    f = min(f, math.sqrt(MOST / ((u1 - u0) * (v1 - v0))), 3200 / (u1 - u0))
    w, h = math.ceil((u1 - u0) * f / 32) * 32, math.ceil((v1 - v0) * f / 32) * 32
    shift = base * f * (1 / deep.min() - 1 / zero)
    if shift > .7 * w or w < 320 or h < 320:
        return f'too much shift for its size: {shift:.0f} of {w} x {h}'
    half = lambda c, cx: {'view': c.i, 'centre': (c.c - wall.o).tolist(), 'axes': axes.tolist(), 'f': f, 'w': w, 'h': h, 'cx': cx, 'cy': -v0 * f}
    return {'base': base, 'zero': zero, 'angle': math.degrees(math.atan(base * math.sqrt(1 - (x @ sight) ** 2) / np.linalg.norm(mid - at))), 'mid': (mid - wall.o).tolist(),
            'sees': float(sees.mean()), 'L': half(a, -u0 * f), 'R': half(b, -u0 * f + base * f / zero)}


def choose(wall, cams, many):
    """Pairs with a photograph of another day in them that cover every part of the front from as many sides as there are."""
    P = surface(wall)
    cams = {i: c for i, c in cams.items() if (c.pixel(P - c.c)[2] & (np.linalg.norm(c.c - P, axis=1) < 34)).mean() > .1 and (c.c - wall.o) @ wall.out > 2}
    got = []
    ids = sorted(cams)
    for k, i in enumerate(ids):
        for j in ids[k + 1:]:
            if cams[i].day == cams[j].day == NOW:
                continue
            p = rectify(wall, cams[i], cams[j])
            if isinstance(p, dict) and 3 < p['angle'] < 35:
                a, b = cams[p['L']['view']], cams[p['R']['view']]
                sees = a.pixel(P - a.c)[2] & b.pixel(P - b.c)[2]
                at = (a.c + b.c) / 2 - P
                far = np.linalg.norm(at, axis=1)
                sees &= far < 34
                side = np.digitize((at @ wall.along) / far, [-.6, -.2, .2, .6])
                worth = np.exp(-((p['angle'] - 12) / 9) ** 2) / np.maximum(far, 6) * (1 if a.day == b.day else .7)
                got.append((p, (sees * worth)[:, None] * (side[:, None] == np.arange(5))))
    have, out = np.zeros((len(P), 5)), []
    while got and len(out) < many:
        gain = [(np.sqrt(have + g) - np.sqrt(have)).sum() for _, g in got]
        k = int(np.argmax(gain))
        if gain[k] <= 0:
            break
        have += got[k][1]
        out.append(got.pop(k)[0])
    return cams, out


def write(wall, name, cams, pairs, folder):
    out = folder / name
    (out / 'pair').mkdir(parents=True, exist_ok=True)
    photos, masks = {}, {}
    views = sorted({p[s]['view'] for _, p in pairs for s in 'LR'}, key=lambda i: cams[i].c @ wall.along)
    for label, p in pairs:
        p['name'] = f"{label}-{p['L']['view']}-{p['R']['view']}"
        for s in 'LR':
            c = cams[p[s]['view']]
            if c.i not in photos:
                photos[c.i] = volume.photograph(c.path)
                m = world.ROOT / f'masks_more/{c.i}.png'
                masks[c.i] = cv2.imread(str(m), 0) if c.K is not None and m.exists() else None
            rays = cut.pinhole(c.c, np.array(p[s]['axes']), p[s]['f'], p[s]['w'], p[s]['h'], p[s]['cx'], p[s]['cy'])
            img, clear = c.cut(rays, p[s]['f'], photos[c.i], masks[c.i])
            img = exposed(img, clear)
            cv2.imwrite(str(out / 'pair' / f"{p['name']}-{s}.jpg"), img, [cv2.IMWRITE_JPEG_QUALITY, 95, cv2.IMWRITE_JPEG_SAMPLING_FACTOR, cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444])
            cv2.imwrite(str(out / 'pair' / f"{p['name']}-{s}.png"), clear.astype(np.uint8) * 255)
    (out / 'index.json').write_text(json.dumps({'id': name, 'origin': wall.o.tolist(), 'views': views, 'pair': [p for _, p in pairs]}))
    print(name, len(views), 'views', len(pairs), 'pairs', round(sum(p['L']['w'] * p['L']['h'] for _, p in pairs) / 1e6), 'Mpx', [round(p['angle']) for _, p in pairs], flush=True)


def pano(name, steps=((2, 0), (4, 0), (2, 1), (3, 1)), folder='pack-pano', skip=False):
    import mvs
    wall, cams = cut.Wall(name), panoramas()
    if folder != 'pack-settle':
        cams = {i: c for i, c in mvs.settled(name, cams).items() if getattr(c, 'moved', False)}
    reach = {i: (c.c - wall.o) @ wall.along for i, c in cams.items()}
    ids = sorted((i for i, s in reach.items() if -15 < s < wall.width + 15), key=reach.get)
    done = cut.PACK / name / 'index.json'
    done = {p['name'] for p in json.loads(done.read_text())['pair'] if (cut.split.OUT / f"out/stereo/{name}/{p['name']}-R.npz").exists()} if skip and done.exists() else set()
    pairs = []
    for step, low in steps:
        for i, j in zip(ids, ids[step:]):
            p = rectify(wall, cams[i], cams[j], bool(low))
            if isinstance(p, dict) and (low or f"{step}-{p['L']['view']}-{p['R']['view']}" not in done):
                pairs.append((f"{step}{'low' if low else 'all'}", p))
    write(wall, name, cams, pairs, volume.BIG / folder)


def others(name, many=18):
    import mvs
    wall = cut.Wall(name)
    cams = {i: c for i, c in mvs.settled(name, panoramas() | more()).items() if getattr(c, 'moved', False)}
    cams, pairs = choose(wall, cams, many)
    write(wall, name, cams, [('2day', p) for p in pairs], volume.BIG / 'pack-more')


if __name__ == '__main__':
    for n in sys.argv[2:]:
        (pano if sys.argv[1] == 'pano' else others)(n)
