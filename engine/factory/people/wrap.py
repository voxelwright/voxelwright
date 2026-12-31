"""Clean, riggable topology wrapped onto a scanned head (#2498).

    python wrap.py SCAN.npz TEMPLATE.npz OUT.npz --face face_landmarker.task [--look sheet.png]

TEMPLATE holds the head every person shares: `v`, `f` (quads), `tri`/`bary`/`mark` (where on it each face landmark lies: triangle, weights,
the landmark's number) and `inside` (vertices no light reaches: mouth, sockets; they follow their neighbours). Metres, Z up, facing -Y.
OUT: `v` (the template's vertices on the new face), `to` (4x4, scan to body), `eyes` (centre of each eyeball, theirs left first).

One topology for everyone means one set of UVs, weights and expressions for everyone.
"""
import argparse
import numpy as np
import scipy.sparse as sp
import scipy.sparse.linalg as spla
from scipy.spatial import cKDTree
from scanio import Scan, sheet, splat, turn

IRIS = {'left': range(473, 478), 'right': range(468, 473)}
LIDS = {'left': [362, 398, 384, 385, 386, 387, 388, 466, 263, 249, 390, 373, 374, 380, 381, 382],
        'right': [33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7]}
BROWS = [70, 63, 105, 66, 107, 55, 65, 52, 53, 46, 300, 293, 334, 296, 336, 285, 295, 282, 283, 276]


LIPS = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146, 78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308,
        324, 318, 402, 317, 14, 87, 178, 88, 95]
NECK = 1.462  # below this the neck is the shared body's, so any head sits on it
# bend, stretch, pull of the landmarks, reach (m), rounds
COARSE = [(200, 2, 4.0, .030)] * 4 + [(40, .5, 3.0, .015)] * 5 + [(8, .1, 2.0, .008)] * 6 + [(1.5, .02, 1.0, .005)] * 6
FINE = [(6, .02, 1.0, .006)] * 3 + [(1.5, .01, .5, .004)] * 4 + [(.3, .003, .2, .003)] * 4 + [(.08, .002, .1, .002)] * 3


class Points:
    """The scan as something to look up the nearest skin on."""

    def __init__(self, v, n, use):
        self.v, self.n, self.use, self.some = v, n, use, use[::9]
        self.all, self.few = cKDTree(v[use]), cKDTree(v[self.some])

    def near(self, q, fine):
        t, idx = (self.all, self.use) if fine else (self.few, self.some)
        d, k = t.query(q)
        return d, self.v[idx[k]], self.n[idx[k]]

    def away(self, q):
        return self.all.query(q)[0]


def edges(f):
    e = np.vstack([f[:, [k, (k + 1) % 4]] for k in range(4)])
    return np.unique(np.sort(e, 1), axis=0)


def settle(v0, f, v, inside, points, pins, at, firm, steps, stiff=1.0):
    """Move a mesh onto the points, asking the whole way from the template to be smooth, so errors do not add up.
    `stiff` says how much smoother than elsewhere, for each vertex."""
    e, n = edges(f), len(v0)
    row = np.arange(len(e))
    D = sp.csr_matrix((np.r_[np.ones(len(e)), -np.ones(len(e))], (np.r_[row, row], np.r_[e[:, 0], e[:, 1]])), (len(e), n))
    SS = D.T @ D
    lap = sp.diags(1 / np.maximum(SS.diagonal(), 1)) @ SS
    BB = lap.T @ sp.diags(np.broadcast_to(stiff, n)) @ lap
    for i, (bend, stretch, pull, reach) in enumerate(steps):
        nv = normals(v, f)
        d, c, cn = points.near(v, steps is FINE or i >= 15)
        agree = np.abs((cn * nv).sum(1))
        w = np.clip(1.2 - d / reach, 0, 1) * np.clip((agree - .4) / .3, 0, 1)
        w = np.where(inside, 0, w) * np.clip((v0[:, 2] - NECK) / .02, 0, 1)
        # A place on the template may slide along the surface, so mostly the distance out of the surface is asked for.
        out = ((c - v) * nv).sum(1)[:, None] * nv
        goal = v + out + (c - v - out) * .1
        wl = pull * firm
        A = bend * BB + stretch * SS + sp.diags(w + np.where(v0[:, 2] < NECK - .02, .5, 1e-7)) + pins.T @ sp.diags(wl) @ pins
        v = v0 + spla.spsolve(A.tocsc(), w[:, None] * (goal - v0) + pins.T @ (wl[:, None] * (at - pins @ v0)))
    return v


def split(f, n):
    """Every quad in four. The matrix makes the new vertices out of the old: corners first, then faces, then edges."""
    e = edges(f)
    key = {(int(p), int(q)): i for i, (p, q) in enumerate(e)}
    mid = np.array([[key[tuple(sorted((int(r[k]), int(r[(k + 1) % 4]))))] for k in range(4)] for r in f])
    L, E = len(f), len(e)
    rows = np.r_[np.arange(n), n + np.arange(L).repeat(4), n + L + np.arange(E).repeat(2)]
    up = sp.csr_matrix((np.r_[np.ones(n), np.full(4 * L, .25), np.full(2 * E, .5)], (rows, np.r_[np.arange(n), f.ravel(), e.ravel()])), (n + L + E, n))
    ce = n + np.arange(L)
    return np.vstack([np.c_[f[:, k], n + L + mid[:, k], ce, n + L + mid[:, k - 1]] for k in range(4)]), up


def rounded(v, f, up):
    """The same quads after one round of Catmull-Clark; an open edge stays where it is."""
    n, L = len(v), len(f)
    u = up @ v
    e = edges(f)
    F = u[n:n + L]
    ef = np.zeros((len(e), 3))
    cnt = np.zeros(len(e))
    key = {(int(p), int(q)): i for i, (p, q) in enumerate(e)}
    for k in range(4):
        i = np.array([key[tuple(sorted((int(r[k]), int(r[(k + 1) % 4]))))] for r in f])
        np.add.at(ef, i, F), np.add.at(cnt, i, 1)
    full = cnt == 2
    u[n + L:][full] = (v[e[full]].sum(1) + ef[full]) / 4
    val, R, Q, rim = np.zeros(n), np.zeros((n, 3)), np.zeros((n, 3)), np.zeros(n, bool)
    nf = np.zeros(n)
    m = v[e].mean(1)
    for k in range(2):
        np.add.at(val, e[:, k], 1), np.add.at(R, e[:, k], m)
        rim[e[~full, k]] = True
    for k in range(4):
        np.add.at(Q, f[:, k], F), np.add.at(nf, f[:, k], 1)
    g = ~rim & (val > 2)
    c = val[g, None]
    u[:n][g] = (Q[g] / nf[g, None] + 2 * R[g] / c + (c - 3) * v[g]) / c
    return u


def under_brows(S, marks):
    """Which points of the scan are brow hair: within 4 mm of the outline of a brow, seen from the front."""
    from matplotlib.path import Path
    from scipy.spatial import ConvexHull
    out = np.zeros(len(S), bool)
    front = S[:, 1] < -.04
    for half in (BROWS[:10], BROWS[10:]):
        q = marks[half][:, [0, 2]]
        q = q[np.isfinite(q).all(1)]
        c = q.mean(0)
        h = q[ConvexHull(q).vertices]
        h = h + (h - c) / np.linalg.norm(h - c, axis=1, keepdims=True) * .005
        box = front & (np.abs(S[:, 0] - c[0]) < .05) & (np.abs(S[:, 2] - c[1]) < .03)
        i = np.nonzero(box)[0]
        out[i[Path(h).contains_points(S[i][:, [0, 2]])]] = True
    return out


def ear(v0, f, which, S, N, side, off=.0745):
    """Lay the template's ear on the scan's: by its top, its back edge and how far it stands out first, then by the nearest points, all of
    it stretched and turned as one. Gives the vertices, where each belongs, and how far to believe it."""
    t = which[v0[which, 0] * side > 0]
    box = (S[:, 0] * side > .05) & (np.abs(S[:, 2] - 1.60) < .07) & (np.abs(S[:, 1]) < .06)
    s, sn = S[box], N[box]
    a, an = v0[t], normals(v0, f)[t]
    out = s[s[:, 0] * side > off]
    top, back, far = np.quantile(out[:, 2], .999), np.quantile(out[:, 1], .999), np.abs(out[:, 0]).max()
    p = a + [far * side - np.abs(a[:, 0]).max() * side, back - a[:, 1].max(), top - a[:, 2].max()]
    start = p.copy()
    tree = cKDTree(s)
    for i in range(80):
        d, k = tree.query(p)
        reach = .010 if i < 30 else .003
        w = np.exp(-(d / reach) ** 2) * np.clip(np.abs((sn[k] * an).sum(1)) * 2 - .6, 0, 1) + 1e-4
        A = np.c_[start - start.mean(0), np.ones(len(p))]
        X = np.linalg.solve(A.T @ (w[:, None] * A) + np.diag([4e-4, 4e-4, 4e-4, 0]), A.T @ (w[:, None] * s[k]) + np.vstack([np.eye(3) * 4e-4, np.zeros(3)]))
        p = p + (A @ X - p) * .5
        an = np.linalg.solve(X[:3].T, normals(v0, f)[t].T).T @ np.eye(3)
        an /= np.linalg.norm(an, axis=1, keepdims=True)
    d = tree.query(p)[0]
    print(f'ear: {len(t)} points of the template, {np.median(d) * 1000:.2f} mm from the scan; {np.ptp(p[:, 2]) * 1000:.0f} mm high')
    return t, p, np.exp(-(d / .002) ** 2)


def normals(v, f):
    n = np.zeros_like(v)
    a = np.cross(v[f[:, 2]] - v[f[:, 0]], v[f[:, 3]] - v[f[:, 1]])
    for k in range(4):
        np.add.at(n, f[:, k], a)
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-20)


def face_marks(scan, model, size=1024):
    """The 478 landmarks of a scanned face, as points on it, found in a picture of it from the front."""
    import mediapipe as mp
    from mediapipe.tasks import python as mpp
    from mediapipe.tasks.python import vision
    lo, hi = scan.v.min(0), scan.v.max(0)
    centre, span = (lo + hi) / 2, float((hi - lo).max()) * 1.05
    R = turn(0)
    im, who = splat(scan.v, scan.c[:, :3], R, centre, span, size)
    im[who < 0] = .5
    det = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
        base_options=mpp.BaseOptions(model_asset_path=model), num_faces=1))
    r = det.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(np.uint8(np.clip(im, 0, 1) * 255))))
    if not r.face_landmarks:
        raise SystemExit('no face found on the scan')
    p = np.array([[l.x * size, l.y * size] for l in r.face_landmarks[0]])
    q = np.clip(p.astype(int), 0, size - 1)
    at = who[q[:, 1], q[:, 0]]
    out = scan.v[np.maximum(at, 0)].copy()
    out[at < 0] = np.nan
    return out


def similar(a, b, w):
    """Scale, turn and move that takes points a onto b (Umeyama)."""
    w = w / w.sum()
    ma, mb = w @ a, w @ b
    u, s, vt = np.linalg.svd(((b - mb) * w[:, None]).T @ (a - ma))
    d = np.diag([1, 1, np.sign(np.linalg.det(u @ vt))])
    R = u @ d @ vt
    k = (s * np.diag(d)).sum() / (w * ((a - ma) ** 2).sum(1)).sum()
    M = np.eye(4)
    M[:3, :3], M[:3, 3] = k * R, mb - k * R @ ma
    return M


def main():
    p = argparse.ArgumentParser()
    p.add_argument('scan'), p.add_argument('template'), p.add_argument('out')
    p.add_argument('--face', required=True), p.add_argument('--look')
    a = p.parse_args()
    T = np.load(a.template)
    v0, f = T['v'].astype(float), T['f']
    scan = Scan.load(a.scan)
    marks = face_marks(scan, a.face)
    here = np.einsum('ij,ijk->ik', T['bary'], v0[T['tri']])
    there = marks[T['mark']]
    ok = np.isfinite(there).all(1)
    # The brows and the rim of the face are where a landmark is least sure of itself.
    sure = np.where(np.abs(here[:, 0]) > .055, .15, 1.0) * np.where(np.isin(T['mark'], BROWS), .3, 1.0)
    M = similar(there[ok], here[ok], sure[ok])
    away = np.linalg.norm(there[ok] @ M[:3, :3].T + M[:3, 3] - here[ok], axis=1)
    print(f'scale {np.cbrt(np.linalg.det(M[:3, :3])):.4f}, {ok.sum()} landmarks, {np.median(away) * 1000:.1f} mm apart in the middle before the wrap')
    S = (scan.v @ M[:3, :3].T + M[:3, 3]).astype(np.float32)
    N = scan.n @ (M[:3, :3] / np.cbrt(np.linalg.det(M[:3, :3]))).T
    there = there @ M[:3, :3].T + M[:3, 3]

    # Brow hair and lashes stand off the skin in a scan; the wrap spans them and leaves them to the hair and the paint.
    flare = (np.abs(S[:, 0]) > .072) & (S[:, 2] < NECK + .04)
    use = np.nonzero((scan.c[:, :3].max(1) >= .30) & (S[:, 2] > v0[:, 2].min() - .01) & ~flare & ~under_brows(S, marks @ M[:3, :3].T + M[:3, 3]))[0]
    lid = np.isin(T['mark'][ok], sum(LIDS.values(), []))
    lips = np.isin(T['mark'][ok], LIPS)
    # A landmark that wants to go somewhere its neighbours do not is a mistake of the finder, or lies inside the mouth here.
    pull0 = there[ok] - here[ok]
    _, nb = cKDTree(here[ok]).query(here[ok], k=9)
    odd = np.linalg.norm(pull0 - np.median(pull0[nb], 1), axis=1)
    trust = np.where((odd > .004) | np.isin(T['tri'][ok], T['inside']).any(1) | np.isin(T['mark'][ok], BROWS), 0, 1)
    print(f'{int((trust == 0).sum())} landmarks left out')
    pins = sp.csr_matrix((T['bary'][ok].ravel(), (np.arange(ok.sum()).repeat(3), T['tri'][ok].ravel())), (ok.sum(), len(v0)))
    firm = sure[ok] * trust * np.where(lid, 3, np.where(lips, 2, 1))
    at = there[ok]
    # No landmark covers an ear, so each one is laid on the scan's ear as a whole first.
    for side in (1, -1):
        who, goal, sureness = ear(v0, f, T['ear'], S[use], N[use], side)
        pins = sp.vstack([pins, sp.csr_matrix((np.ones(len(who)), (np.arange(len(who)), who)), (len(who), len(v0)))]).tocsr()
        firm, at = np.r_[firm, sureness * .6], np.vstack([at, goal])
    inside = np.zeros(len(v0), bool)
    inside[T['inside']] = True
    points = Points(S, N, use)
    v = settle(v0, f, v0.copy(), inside, points, pins, at, firm, COARSE)
    f1, up = split(f, len(v0))
    fine0, inside1 = rounded(v0, f, up), (up @ inside) > .99
    # The finer mesh starts where the coarse one ended: it is only asked for lips, lids, nostrils and the folds of an ear.
    d0 = rounded(v0 + 0, f, up)
    v1 = d0 + up @ (v - v0)
    v1 = settle(fine0, f1, v1, inside1, points, pins @ sp.eye(len(v0), up.shape[0], format='csr'), at, firm, FINE, 1 + 15 * (up @ np.isin(np.arange(len(v0)), T['ear'])))
    d = points.away(v1)
    on = ~inside1 & (fine0[:, 2] > NECK + .02)
    print(f'on the scan: median {np.median(d[on]) * 1000:.2f} mm, 95% under {np.quantile(d[on], .95) * 1000:.2f} mm; {len(v1)} vertices')
    v, f, d0 = v1, f1, d
    # An eyeball: the sphere of a grown person's size that lies on what the scan shows between the lids.
    eyes = []
    for side in ('left', 'right'):
        rim = marks[LIDS[side]] @ M[:3, :3].T + M[:3, 3]
        iris = np.nanmean((marks[list(IRIS[side])] @ M[:3, :3].T + M[:3, 3]), 0)
        m = rim.mean(0)
        q = S[np.linalg.norm(S - m, axis=1) < .013]
        r = .0122
        c = iris + [0, r, 0]
        for _ in range(30):
            u = q - c
            l = np.linalg.norm(u, axis=1)
            g = l - r
            s = np.abs(g) < .0012
            if s.sum() < 50:
                break
            c = c + np.r_[0, (u[s] / l[s, None] * g[s, None]).mean(0)[1] * 1.5, 0]
        eyes.append(np.r_[c, iris])
        print(f'{side} eye at {c.round(4)}, pupil {iris.round(4)}')
    np.savez(a.out, v=v, f=f, to=M, eyes=np.array(eyes), marks=marks @ M[:3, :3].T + M[:3, 3], d=d0, inside=inside1)
    if a.look:
        import cv2
        vv, ff = v.astype(np.float32), f
        for _ in range(3):  # points enough for a picture
            c = vv[ff].mean(1)
            m = [(vv[ff[:, k]] + vv[ff[:, (k + 1) % 4]]) / 2 for k in range(4)]
            nn, L = len(vv), len(ff)
            vv = np.vstack([vv, c, *m])
            ce = nn + np.arange(L)
            ed = [nn + L * (1 + k) + np.arange(L) for k in range(4)]
            ff = np.vstack([np.c_[ff[:, k], ed[k], ce, ed[k - 1]] for k in range(4)])
        W = Scan(vv, normals(vv, ff).astype(np.float32), np.full((len(vv), 6), .6, np.float32))
        mid, span = np.float32([0, -.01, 1.60]), .32
        top = sheet(W, (0, 40, 90), mid, span, 700, colour=False, grow=2)
        low = sheet(Scan(S, N.astype(np.float32), scan.c), (0, 40, 90), mid, span, 700, colour=False)
        cv2.imwrite(a.look, np.vstack([top, low]))


main()
