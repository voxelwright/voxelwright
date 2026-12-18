"""Unrolls a building front from the street panoramas that see it.

Every mass of a frontage (build.py's `masses`) gets one flat picture a view: distance along its polyline across,
height up, SCALE pixels a metre. Side faces of bays and the facets of a turret are part of the strip. A pixel is blank
where the view cannot see the wall: from behind, at a slant under SLANT, or past another part of the front.

The cameras it is given may still be decimetres off. Views that disagree smear or double an edge, so the same patches
are first found in pairs of views and the cameras moved until their rays meet on the wall (`agree`). That needs no
marks on the building. With exact cameras it moves nothing.

    unroll.py ID [FRONTAGE.json] [--views N] [--across-days]     # reads ROOT/cameras.json or ROOT/skyline, writes ROOT/unrolled/ID/"""
import argparse
import json

import cv2
import numpy as np
from scipy.optimize import least_squares

import world

SCALE = 50      # pixels a metre
SLANT = .2      # sine of the smallest angle between a line of sight and the wall worth reading
FAR = 34.       # metres from a camera to the part of the front it reads
ABOVE = 1.2     # metres over the top of a mass, where parapets stand that the survey missed
VIEWS = 12      # the most views a front is read from
SPREAD = .5     # metres: a first pose whose starts ended further apart is not used


class Strip:
    """The flat frame of one mass: a world point, an outward normal and a face for every pixel."""

    def __init__(self, spec, mass, above=ABOVE):
        m = spec['masses'][mass]
        along = np.asarray(spec['along'], float) / np.linalg.norm(spec['along'])
        out = np.array([-along[1], along[0]])
        f = np.asarray(m['front'], float)
        self.p = np.asarray(spec['origin']) + np.outer(f[:, 0], along) + np.outer(f[:, 1], out)
        self.length = np.linalg.norm(np.diff(self.p, axis=0), axis=1)
        self.start = np.r_[0, np.cumsum(self.length)]
        self.t = np.diff(self.p, axis=0) / self.length[:, None]
        self.n = np.stack([-self.t[:, 1], self.t[:, 0]], 1)
        self.y0, self.y1 = m['y'][0], m['y'][1] + above
        self.w, self.h = int(self.start[-1] * SCALE), int(round((self.y1 - self.y0) * SCALE))
        self.a = (np.arange(self.w) + .5) / SCALE
        self.y = self.y1 - (np.arange(self.h) + .5) / SCALE
        self.face = np.clip(np.searchsorted(self.start, self.a, side='right') - 1, 0, len(self.length) - 1)
        self.xz = self.p[self.face] + (self.a - self.start[self.face])[:, None] * self.t[self.face]

    def points(self):
        p = np.empty((self.h, self.w, 3))
        p[..., 0], p[..., 1], p[..., 2] = self.xz[:, 0], self.y[:, None], self.xz[:, 1]
        return p

    def seen(self, c):
        """For every column: the sine of the angle it is seen at, 0 where the front itself hides it, and its distance."""
        v = np.array([c[0], c[2]]) - self.xz
        d = np.linalg.norm(v, axis=1)
        sine = (v * self.n[self.face]).sum(1) / d
        for k in range(len(self.length)):      # sight lines that cross another face
            a, e = self.p[k], self.p[k + 1] - self.p[k]
            q = a - self.xz
            det = v[:, 0] * e[1] - v[:, 1] * e[0]
            with np.errstate(divide='ignore', invalid='ignore'):
                r = (q[:, 0] * e[1] - q[:, 1] * e[0]) / det
                s = (q[:, 0] * v[:, 1] - q[:, 1] * v[:, 0]) / det
            sine[(r > .01 / d) & (r < 1) & (s > 0) & (s < 1) & (self.face != k)] = 0
        return np.maximum(sine, 0), d

    def cut(self, pano, c, R):
        u, v = world.pano_pixel((self.points() - c) @ R.T, *pano.shape[:2])
        return cv2.remap(pano, u.astype(np.float32), v.astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)

    def hit(self, face, c, d):
        """Where a ray from `c` meets the plane of a face, as distance along the strip and height."""
        n, t, u = self.n[face], self.t[face], self.p[face]
        k = ((u[:, 0] - c[0]) * n[:, 0] + (u[:, 1] - c[2]) * n[:, 1]) / (d[:, 0] * n[:, 0] + d[:, 2] * n[:, 1])
        x, z = c[0] + k * d[:, 0], c[2] + k * d[:, 2]
        return np.stack([self.start[face] + (x - u[:, 0]) * t[:, 0] + (z - u[:, 1]) * t[:, 1], c[1] + k * d[:, 1]], 1)


def cameras():
    exact = world.ROOT / 'cameras.json'
    if exact.exists():
        found = json.loads(exact.read_text())
        found = found.get('cameras', found)
        found = found if isinstance(found, dict) else {str(c['id']): c for c in found}
    else:
        found = {p.stem: json.loads(p.read_text()) for p in sorted((world.ROOT / 'skyline').glob('*.json'))}
        found = {i: c for i, c in found.items() if c['spread'] <= SPREAD}
    return {i: (np.array(c['centre'], float), np.array(c['R'], float), c.get('sigma_cm')) for i, c in found.items()
            if (world.ROOT / f'orig/{i}.jpg').exists()}


def pick(strip, cams, limit=VIEWS, days=None):
    """The views that show each part of the front sharply from the left, squarely and from the right: what hides a wall from one side seldom hides it from the others."""
    gain = {}
    for i, (c, *_) in cams.items():
        s, d = strip.seen(c)
        v = np.array([c[0], c[2]]) - strip.xz
        lean = (v * strip.t[strip.face]).sum(1) / np.maximum((v * strip.n[strip.face]).sum(1), .1)
        sharp = np.where((s >= SLANT) & (d < FAR), s / np.maximum(d, 5), 0)
        gain[i] = np.stack([sharp * (lean < -.4), sharp * (abs(lean) <= .4), sharp * (lean > .4)])
    chosen, best = [], np.zeros((3, strip.w))
    while gain and len(chosen) < limit:
        # Reserve a place for another date when several drives covered this wall.
        choices = gain
        if days and len(chosen) == 1:
            choices = [i for i in gain if days[i] != days[chosen[0]] and gain[i].any()] or gain
        i = max(choices, key=lambda i: (np.maximum(gain[i] - best, 0) + .1 * gain[i]).sum())
        if gain[i].sum() == 0:
            break
        best = np.maximum(best, gain[i])
        chosen.append(i)
        del gain[i]
    return chosen


def look(strips, c):
    """An upright photograph of the whole front from one camera: pixels are named there, where a tree still looks like one."""
    p = np.concatenate([s.points()[::20, ::10].reshape(-1, 3)[np.repeat((s.seen(c)[0][::10] >= SLANT)[None], len(s.y[::20]), 0).ravel()] for s in strips]) - c
    if not len(p):
        return None
    middle = p.mean(0)
    heading = np.arctan2(middle[0], -middle[2])
    side = (np.arctan2(p[:, 0], -p[:, 2]) - heading + np.pi) % (2 * np.pi) - np.pi
    up = np.arctan2(p[:, 1], np.hypot(p[:, 0], p[:, 2]))
    heading += (side.max() + side.min()) / 2
    pitch = float(np.clip((up.max() + up.min()) / 2, -.2, .35))
    half = min((side.max() - side.min()) / 2 + .1, .96)
    w = 1400
    f = w / 2 / np.tan(half)
    h = int(min(2 * f * np.tan(min((up.max() - up.min()) / 2 + .15, .9)), 1400))
    return {'heading': float(heading), 'pitch': pitch, 'w': w, 'h': h, 'f': float(f)}


def edges(img):
    g = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32), (0, 0), 1.5)
    e = np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1))
    return np.log1p(e)


def matches(strips, cuts, seen):
    """Patches of one view found again in another: strip, face, view and place in each."""
    half, far, out = int(.7 * SCALE), int(.8 * SCALE), []
    for m, s in enumerate(strips):
        e = [edges(c[m]) for c in cuts]
        for i in range(len(cuts)):
            for j in range(i + 1, len(cuts)):
                both = (np.minimum(seen[i][m][0], seen[j][m][0]) > .35)
                for x in range(half + far, s.w - half - far, int(.5 * SCALE)):
                    if not both[x - half:x + half].all() or len(set(s.face[x - half // 2:x + half // 2])) > 1:
                        continue
                    for y in range(half + far, s.h - half - far, int(.7 * SCALE)):
                        patch = e[i][y - half:y + half, x - half:x + half]
                        if patch.std() < .35:
                            continue
                        r = cv2.matchTemplate(e[j][y - half - far:y + half + far, x - half - far:x + half + far], patch, cv2.TM_CCOEFF_NORMED)
                        _, top, _, (u, v) = cv2.minMaxLoc(r)
                        if top < .6 or not (2 < u < 2 * far - 2 and 2 < v < 2 * far - 2):
                            continue
                        r[max(v - 12, 0):v + 13, max(u - 12, 0):u + 13] = -1
                        if r.max() > .85 * top:
                            continue
                        out.append((m, s.face[x], i, j, s.a[x], s.y[y], s.a[x] + (u - far) / SCALE, s.y[y] - (v - far) / SCALE, top))
    return np.array(out)


def agree(strips, cams, ids, panos, rounds=3):
    """Cameras moved until matched patches land on one place, held near their first poses. Also the disagreement left."""
    first = [cams[i][:2] for i in ids]
    # a first pose from the skyline is good to about 0.3 m and a third of a degree; an adjusted one says how good it is
    loose = np.array([[.3] * 3 + [.006] * 3 if cams[i][2] is None else [cams[i][2] / 100] * 3 + [.002] * 3 for i in ids])
    now, report = list(first), []
    for _ in range(rounds):
        cuts = [[s.cut(p, *c) for s in strips] for p, c in zip(panos, now)]
        seen = [[s.seen(c[0]) for s in strips] for c in now]
        m = matches(strips, cuts, seen)
        if len(m) < 20:
            return now, report
        rays = []
        for a, b in ((2, 4), (3, 6)):     # each end of a match as a ray in its own camera
            d = np.zeros((len(m), 3))
            for k, s in enumerate(strips):
                q = m[:, 0] == k
                f, at = m[q, 1].astype(int), m[q, b] - s.start[m[q, 1].astype(int)]
                xz = s.p[f] + at[:, None] * s.t[f]
                d[q] = np.c_[xz[:, 0], m[q, b + 1], xz[:, 1]]
            for v in range(len(ids)):
                q = m[:, a] == v
                d[q] = (d[q] - now[v][0]) @ now[v][1].T
            rays.append(d)

        def pose(x, v):
            return first[v][0] + x[v, :3], world.rotation(x[v, 3:]) @ first[v][1]

        def ends(x, angle=False):
            hit, reach = np.zeros((2, len(m), 2)), np.ones(len(m))
            for e, col in enumerate((2, 3)):
                for v in range(len(ids)):
                    c, R = pose(x, v)
                    for k, s in enumerate(strips):
                        q = (m[:, col] == v) & (m[:, 0] == k)
                        if q.any():
                            hit[e, q] = s.hit(m[q, 1].astype(int), c, rays[e][q] @ R)
                            reach[q] = np.linalg.norm(s.xz[np.clip((hit[e, q, 0] * SCALE).astype(int), 0, s.w - 1)] - c[[0, 2]], axis=1)
            # as an angle: a gap in metres would shrink by walking every camera up to the wall
            return (hit[0] - hit[1]) / (reach[:, None] if angle else 1)

        def cost(x):
            x = x.reshape(-1, 6)
            gap = (ends(x, True) / .002).ravel()
            gap = np.sign(gap) * np.sqrt(2 * (np.sqrt(1 + gap ** 2) - 1)) * min(1, np.sqrt(60 * len(ids) / len(gap)))
            return np.r_[gap, (x / loose).ravel()]

        report.append(float(np.median(np.abs(m[:, [4, 5]] - m[:, [6, 7]]).max(1))))
        x = least_squares(cost, np.zeros(6 * len(ids)), max_nfev=40).x.reshape(-1, 6)
        now = [pose(x, v) for v in range(len(ids))]
        left = np.abs(ends(x)).max(1)
    report.append(float(np.median(left)))
    return now, report


def main(name, path, views=VIEWS, across_days=False):
    spec = json.loads(open(path).read())
    strips = [Strip(spec, k, ABOVE if k == len(spec['masses']) - 1 else 0) for k in range(len(spec['masses']))]
    cams = cameras()
    days = {i: m['captured_at'] // 86400000 for i, m in world.images().items()} if across_days else None
    ids = pick(strips[-1], cams, views, days)
    if not ids:
        raise ValueError(f'{name}: no camera sees the front')
    panos = [cv2.imread(str(world.ROOT / f'orig/{i}.jpg')) for i in ids]
    now, report = agree(strips, cams, ids, panos)
    out = world.ROOT / 'unrolled' / name
    out.mkdir(parents=True, exist_ok=True)
    meta = {'id': name, 'scale': SCALE, 'views': ids, 'frontage': str(path), 'disagreement': report, 'strips': [],
            'cameras': {i: {'centre': c.tolist(), 'R': R.tolist(), 'moved': (c - cams[i][0]).round(3).tolist()} for i, (c, R) in zip(ids, now)}}
    for i, pano, (c, R) in zip(ids, panos, now):
        at = look(strips, c)
        meta['cameras'][i]['look'] = at
        cv2.imwrite(str(out / f'look-{i}.jpg'), world.View(c, R, **at).cut(pano))
    for k, s in enumerate(strips):
        meta['strips'].append({'mass': k, 'y': [s.y0, s.y1], 'width': s.w, 'height': s.h, 'start': s.start.tolist()})
        rows = []
        for i, pano, (c, R) in zip(ids, panos, now):
            sine, d = s.seen(c)
            img = s.cut(pano, c, R)
            img[:, sine < SLANT] = 0
            cv2.imwrite(str(out / f'{k}-{i}.png'), img)
            rows.append(np.where(d < FAR, sine / d, 0))
        np.save(out / f'{k}-gain.npy', np.array(rows, np.float32))     # sharpness of each view at each column
    (out / 'unrolled.json').write_text(json.dumps(meta))
    print(f'{name}: {len(ids)} views, patches of two views lie {report[0] if report else float("nan"):.3f} m apart before and {report[-1] if report else float("nan"):.3f} m after')
    for i in ids:
        print(' ', i, 'moved', meta['cameras'][i]['moved'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('name')
    parser.add_argument('path', nargs='?')
    parser.add_argument('--views', type=int, default=VIEWS)
    parser.add_argument('--across-days', action='store_true')
    args = parser.parse_args()
    main(args.name, args.path or world.ROOT / f'fronts/{args.name}.json', args.views, args.across_days)
