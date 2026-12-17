"""One solve for all cameras of a front: marks matched between every two photographs, of any day, must meet in space.

    bundle.py ID [all]      # writes OUT/moves/bundle-ID.json, which mvs.settled takes before any other

Starts from the cameras settled on the learning half of the lidar and holds them there (HOLD), so the front stays where the survey has it
and the photographs only make the cameras agree with each other. A tenth of the marks is kept back, and the miss on those is printed."""
import json
import sys

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.sparse import coo_matrix
from scipy.spatial import cKDTree

import volume
import cut
import fuse
import fusion
import measure
import mvs
import pairs
import settle
import split
import world

TIE = .04       # metres a place may stand off the survey's surface
HOLD = {True: np.r_[.05, .03, .05, .004, .004, .004], False: np.r_[.4, .3, .4, .02, .02, .02]}      # metres, radians: the drive, other days


def project(t, c, axes, X, m):
    q = np.einsum('nij,nj->ni', axes, np.einsum('nij,nj->ni', turn(m[:, 3:]), X - c - m[:, :3]))
    return np.stack([t[:, 0] * q[:, 0] / q[:, 2] + t[:, 1], t[:, 0] * q[:, 1] / q[:, 2] + t[:, 2]], 1)


def turn(r):
    """world.rotation, many at once."""
    a = np.linalg.norm(r, axis=1)[:, None, None] + 1e-12
    k = np.zeros((len(r), 3, 3))
    k[:, 0, 1], k[:, 0, 2], k[:, 1, 2] = -r[:, 2], r[:, 1], -r[:, 0]
    k -= k.transpose(0, 2, 1)
    k = k / a
    return np.eye(3) + np.sin(a) * k + (1 - np.cos(a)) * k @ k


def meet(c1, d1, c2, d2):
    """The point between two rays, and its depth on each."""
    w = c1 - c2
    a, b, c, d, e = (d1 * d1).sum(1), (d1 * d2).sum(1), (d2 * d2).sum(1), (d1 * w).sum(1), (d2 * w).sum(1)
    den = np.maximum(a * c - b * b, 1e-9)
    s, t = (b * e - c * d) / den, (a * e - b * d) / den
    return (c1 + s[:, None] * d1 + c2 + t[:, None] * d2) / 2, s, t


def survey(wall, X):
    """Where the learning half of the lidar puts each place: the way its wall faces and how far along that the surface lies.

    Only where three returns close by agree on one surface; NaN elsewhere. Every storey and bay is asked at its own depth."""
    _, strip, along, y, out = measure.near(wall, split.halves()[0])
    j, a, h, d = fuse.locate(wall.strips, X + wall.o)
    tree = cKDTree(np.c_[strip * 100, along, y])
    far, who = tree.query(np.c_[j * 100, a, h], k=3, distance_upper_bound=.5)
    ok = (j >= 0) & np.isfinite(far).all(1)
    near = np.where(ok[:, None], out[np.where(ok[:, None], who, 0)], np.nan)
    ok &= np.ptp(near, axis=1) < .08
    at = np.where(ok, np.median(near, 1), np.nan)
    at[abs(d - at) > .2] = np.nan
    face = np.zeros((len(X), 3))
    for k in (0, 2):
        step = np.eye(3)[k] * .005
        face[:, k] = (fuse.locate(wall.strips, X + wall.o + step)[3] - fuse.locate(wall.strips, X + wall.o - step)[3]) / .01
    return face, at - d + (face * X).sum(1)


def main(name, which='pano'):
    wall = cut.Wall(name)
    cams = mvs.settled(name, pairs.panoramas(), False)
    if which == 'all':
        cams |= mvs.settled(name, pairs.more(), False)
    mid = wall.o + wall.along * wall.width / 2
    tiles = []
    for c in cams.values():
        if np.hypot(*(c.c - mid)[[0, 2]]) < 36 + wall.width / 2 and (c.c - wall.o) @ wall.out > 2 and (c.K is not None or getattr(c, 'moved', False)) and (t := mvs.crop(wall, c)):
            m = world.ROOT / f'masks_more/{c.i}.png'
            mask = cv2.imread(str(m), 0) if c.K is not None and m.exists() else None
            pic, clear = c.cut(cut.pinhole(c.c, np.array(t['axes']), t['f'], t['w'], t['h']), t['f'], volume.photograph(c.path), mask)
            k, d = settle.marks(pairs.exposed(pic, clear)[..., ::-1], clear, 7000)
            t |= {'o': wall.o, 'c': c.c - wall.o, 'A': np.array(t['axes']), 'k': k, 'd': d, 'now': c.day == pairs.NOW}
            tiles.append(t)
    print(name, which, len(tiles), 'pictures', [len(t['k']) for t in tiles], flush=True)
    box, parent, obs = fusion.Box(wall), {}, {}

    def root(a):
        while parent.setdefault(a, a) != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a
    match, links = cv2.BFMatcher(), []
    for i, a in enumerate(tiles):
        for j in range(i + 1, len(tiles)):
            b = tiles[j]
            if np.linalg.norm(a['c'] - b['c']) > 22:
                continue
            ab = {m.queryIdx: m.trainIdx for m, n in match.knnMatch(a['d'], b['d'], k=2) if m.distance < .8 * n.distance}
            ba = {m.queryIdx: m.trainIdx for m, n in match.knnMatch(b['d'], a['d'], k=2) if m.distance < .85 * n.distance}
            q = np.array([(x, y) for x, y in ab.items() if ba.get(y) == x])
            if len(q) < 12:
                continue
            ray = lambda t, k: np.stack([(k[:, 0] - t['w'] / 2) / t['f'], (k[:, 1] - t['h'] / 2) / t['f'], np.ones(len(k))], 1) @ t['A']
            da, db = ray(a, a['k'][q[:, 0]]), ray(b, b['k'][q[:, 1]])
            X, s, u = meet(np.broadcast_to(a['c'], da.shape), da, np.broadcast_to(b['c'], db.shape), db)
            gap = np.linalg.norm((a['c'] + s[:, None] * da) - (b['c'] + u[:, None] * db), axis=1)
            slack = .12 if a['now'] and b['now'] else .6
            ok = (s > 1) & (u > 1) & (gap < slack) & box.inside(X + wall.o)
            # what most of the remaining marks say with a fundamental matrix of their own clears chance matches
            if ok.sum() < 12:
                continue
            try:
                F, good = cv2.findFundamentalMat(a['k'][q[ok, 0]], b['k'][q[ok, 1]], cv2.USAC_MAGSAC, 2.5, .999, 5000)
            except cv2.error:       # no model at all: the marks are chance
                continue
            if F is None or good.sum() < 12:
                continue
            for (x, y), P in zip(q[ok][good[:, 0] > 0], X[ok][good[:, 0] > 0]):
                links.append(((i, x), (j, y), P))
    for a, b, _ in links:
        parent[root(a)] = root(b)
    start = {}
    for a, b, P in links:
        r = root(a)
        obs.setdefault(r, set()).update((a, b))
        start.setdefault(r, []).append(P)
    # a track that holds two marks of one picture is two things run together
    tracks = [(sorted(v), np.median(start[r], 0)) for r, v in obs.items() if len({i for i, _ in v}) == len(v)]
    cam = np.array([i for v, _ in tracks for i, _ in v])
    pt = np.array([k for k, (v, _) in enumerate(tracks) for _ in v])
    px = np.array([tiles[i]['k'][x] for v, _ in tracks for i, x in v], float)
    X0 = np.array([P for _, P in tracks])
    drive = np.array([any(tiles[i]['now'] for i, _ in v) for v, _ in tracks])       # places the 2023 drive saw as well
    info = np.array([[t['f'], t['w'] / 2, t['h'] / 2] for t in tiles])
    C, A = np.array([t['c'] for t in tiles]), np.array([t['A'] for t in tiles])
    hold = np.array([HOLD[t['now']] for t in tiles])
    back = np.random.default_rng(2).random(len(tracks)) < .1
    sharp = np.array([t['f'] for t in tiles]) / 1200       # a pixel of a sharper picture is a smaller error
    n = len(tiles)

    def solve(use, m0, X0):
        ids = np.unique(pt[use])
        face, at_ = survey(wall, X0[ids])
        tie = np.flatnonzero(np.isfinite(at_) & (abs(np.linalg.norm(face, axis=1) - 1) < .05))
        face, stands = face[tie], at_[tie]
        at = np.searchsorted(ids, pt[use])
        ci, pi = cam[use], px[use]

        def cost(v):
            m, X = v[:6 * n].reshape(n, 6) * hold, v[6 * n:].reshape(-1, 3)
            e = (project(info[ci], C[ci], A[ci], X[at], m[ci]) - pi) / sharp[ci][:, None]
            g = np.hypot(*e.T) / 1.5
            e = e / 1.5 * np.sqrt(np.log1p(g ** 2) / np.maximum(g ** 2, 1e-12))[:, None]
            off = ((face * X[tie]).sum(1) - stands) / TIE
            off = np.sign(off) * np.sqrt(np.log1p(off ** 2)) * 2
            return np.r_[e.ravel(), v[:6 * n] * 3, off]
        k = len(ci)
        row = np.repeat(np.arange(2 * k), 9)
        col = np.concatenate([np.repeat(6 * ci, 2)[:, None] + np.arange(6), 6 * n + np.repeat(3 * at, 2)[:, None] + np.arange(3)], 1).ravel()
        row, col = np.r_[row, 2 * k + np.arange(6 * n)], np.r_[col, np.arange(6 * n)]
        r = len(tie)
        row, col = np.r_[row, 2 * k + 6 * n + np.repeat(np.arange(r), 3)], np.r_[col, (6 * n + 3 * tie[:, None] + np.arange(3)).ravel()]
        S = coo_matrix((np.ones(len(row)), (row, col)), (2 * k + 6 * n + r, 6 * n + 3 * len(ids)))
        got = least_squares(cost, np.r_[(m0 / hold).ravel(), X0[ids].ravel()], jac_sparsity=S, method='trf', x_scale='jac', max_nfev=25)
        X = X0.copy()
        X[ids] = got.x[6 * n:].reshape(-1, 3)
        e = ((face * X[ids][tie]).sum(1) - stands) * 100
        print(f'  {r} places tied to the survey, lean {np.median(e):.1f} cm, half within {np.median(abs(e)):.1f} cm')
        return got.x[:6 * n].reshape(n, 6) * hold, X

    def miss(m, X):
        return np.linalg.norm(project(info[cam], C[cam], A[cam], X[pt], m[cam]) - px, axis=1) / sharp[cam]

    def kept_back(m):
        """The miss of marks no camera was fitted to, after each got its best place."""
        use = back[pt]
        ids, at = np.unique(pt[use], return_inverse=True)
        X = X0[ids].copy()
        for _ in range(4):
            J = np.zeros((use.sum(), 2, 3))
            e = project(info[cam[use]], C[cam[use]], A[cam[use]], X[at], m[cam[use]]) - px[use]
            for k in range(3):
                d = np.eye(3)[k] * 1e-3
                J[:, :, k] = (project(info[cam[use]], C[cam[use]], A[cam[use]], (X + d)[at], m[cam[use]]) - px[use] - e) / 1e-3
            w = 1 / (1 + (np.hypot(*e.T) / 4) ** 2)
            H, g = np.zeros((len(ids), 3, 3)), np.zeros((len(ids), 3))
            np.add.at(H, at, np.einsum('nij,nik,n->njk', J, J, w))
            np.add.at(g, at, np.einsum('nij,ni,n->nj', J, e, w))
            X -= np.linalg.solve(H + np.eye(3) * 1e-2, g[..., None])[..., 0]
        return np.hypot(*(project(info[cam[use]], C[cam[use]], A[cam[use]], X[at], m[cam[use]]) - px[use]).T) / sharp[cam[use]], cam[use]
    m = np.zeros((n, 6))
    before, who = kept_back(m)
    use = ~back[pt]
    X = X0
    for limit in (12, 5):
        m, X = solve(use, m, X)
        use = ~back[pt] & (miss(m, X) < limit)
    m, X = solve(use, m, X)
    after, _ = kept_back(m)
    print(f'{len(tracks)} places, {len(cam)} marks; kept-back marks miss {np.median(before):.2f} px before and {np.median(after):.2f} after; share under 2 px {(before < 2).mean():.2f} and {(after < 2).mean():.2f}')
    out = {}
    raw = pairs.panoramas() | (pairs.more() if which == 'all' else {})
    for k, t in enumerate(tiles):
        q = who == k
        n_used = int((use & (cam == k)).sum())
        tied = int((use & (cam == k) & drive[pt]).sum())
        good = n_used >= 40 and tied >= 15 and q.sum() and np.median(after[q]) < 3
        print(f"  {t['view']} {t['day']} {n_used:4d} marks, {tied:3d} also in the drive, kept back {q.sum():3d}: {np.median(before[q]) if q.any() else 0:.1f} -> {np.median(after[q]) if q.any() else 0:.1f} px, moved {np.linalg.norm(m[k, :3]) * 100:.0f} cm {np.degrees(np.linalg.norm(m[k, 3:])):.2f} degrees{'' if good else '  NOT USED'}")
        if good:
            c = cams[t['view']]
            turned = raw[t['view']].R.T @ c.R @ world.rotation(m[k, 3:])
            out[t['view']] = np.r_[c.c + m[k, :3] - raw[t['view']].c, cv2.Rodrigues(turned)[0][:, 0]].tolist()
    (volume.OUT / f'moves/bundle-{name}.json').write_text(json.dumps(out, indent=1))
    # what was saved must show the same marks in the same places as what was solved
    saved, fitted, again = mvs.settled(name, raw), miss(m, X), np.full(len(cam), np.nan)
    for k, t in enumerate(tiles):
        if t['view'] in out:
            c, q = saved[t['view']], cam == k
            # the crop's own turn away from the photograph it was cut from stays the same
            d = (X[pt[q]] + wall.o - c.c) @ (A[k] @ cams[t['view']].R.T @ c.R).T
            again[q] = np.hypot(*(t['f'] * d[:, :2] / d[:, 2:] + [t['w'] / 2, t['h'] / 2] - px[q]).T) / sharp[k]
    q = np.isfinite(again) & use
    if abs(again[q] - fitted[q]).max() > .05:
        raise AssertionError(f'the saved cameras are not the solved ones: {abs(again[q] - fitted[q]).max():.1f} px apart')


if __name__ == '__main__':
    main(*sys.argv[1:3])
