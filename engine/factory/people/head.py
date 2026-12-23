"""A wrapped head (wrap.py) -> the game's head, hands, eyes and lashes on one skin sheet (#2498).

    python head.py PERSON.json OUT_DIR

PERSON.json's `head` names the wrap, the scan of the bald head and its pictures, the scan with hair that gives the clipped sides, and the
tone of the skin. Writes OUT_DIR/{head,hands,eyes,lashes}.npz and skin_{base,normal,orm}.png.

Every person made this way has the same triangles on the same sheet, so one map can be laid over another: a scar, make-up, another beard.
"""
import os
import sys
import time
import cv2
import numpy as np
from scipy.spatial import cKDTree
from bake import Pictures, Surface, faced
from mesh import Body, Caster, Texels, bleed, compact, linear, open_sky, person, save, smooth, split, srgb, step, unit, vnormals

LUMA = np.float32([.2126, .7152, .0722])
TOLERANCE = .0004   # a quad of the base mesh is drawn in four where it would stand further off the wrap than this


def log(*a):
    print(f'[{time.perf_counter():.0f}s]', *a, flush=True)


def corners(T, uv, body):
    """The base mesh's own UVs for the corners of the template's quads."""
    key = {tuple(sorted(q)): i for i, q in enumerate(body.quads.tolist())}
    own = [key[tuple(sorted(T['src'][q].tolist()))] for q in T['f']]
    out = np.zeros((len(own), 4, 2))
    for i, k in enumerate(own):
        at = {int(a): j for j, a in enumerate(body.quads[k])}
        out[i] = [uv[k][at[int(a)]] for a in T['src'][T['f'][i]]]
    return out


def adaptive(v, f, uv, tolerance, always):
    """Triangles from quads that were each cut in four (wrap.py's `split`): fine where the shape needs it, coarse where it does not.

    `f` lists, for quad i of L, its four children at i, i + L, i + 2L, i + 3L, each as corner, edge, centre, edge before."""
    L = len(f) // 4
    c = np.stack([f[k * L:(k + 1) * L, 0] for k in range(4)], 1)
    e = np.stack([f[k * L:(k + 1) * L, 1] for k in range(4)], 1)
    m = f[:L, 2]
    off = np.linalg.norm(v[m] - v[c].mean(1), axis=1)
    fine = (off > tolerance) | always
    far = np.stack([np.linalg.norm(v[e[:, k]] - (v[c[:, k]] + v[c[:, (k + 1) % 4]]) / 2, axis=1) for k in range(4)], 1)
    cut = np.zeros(len(v), bool)
    cut[e[fine].ravel()] = True
    cut[e[far > tolerance]] = True
    t, u = [], []
    for i in range(L):
        ring, at = [], []
        for k in range(4):
            ring.append(c[i, k]), at.append(uv[i, k])
            if cut[e[i, k]]:
                ring.append(e[i, k]), at.append((uv[i, k] + uv[i, (k + 1) % 4]) / 2)
        if len(ring) == 4:
            a = np.linalg.norm(v[ring[0]] - v[ring[2]]) <= np.linalg.norm(v[ring[1]] - v[ring[3]])
            tri = ((0, 1, 2), (0, 2, 3)) if a else ((1, 2, 3), (1, 3, 0))
            t += [[ring[x] for x in q] for q in tri]
            u += [[at[x] for x in q] for q in tri]
        else:
            mid = uv[i].mean(0)
            for x in range(len(ring)):
                y = (x + 1) % len(ring)
                t.append([ring[x], ring[y], m[i]]), u.append([at[x], at[y], mid])
    return np.array(t), np.array(u)


def islands(f, uv):
    """Which piece of the UV sheet each triangle lies in."""
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import connected_components
    _, k = np.unique(np.round(uv.reshape(-1, 2) * 1e5).astype(np.int64), axis=0, return_inverse=True)
    k = k.reshape(-1, 3)
    e = np.vstack([k[:, [0, 1]], k[:, [1, 2]]])
    _, l = connected_components(csr_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), (k.max() + 1,) * 2), False)
    return l[k[:, 0]]


def lifesize(v, f, uv):
    """UVs scaled so that one unit is about a metre."""
    a = np.linalg.norm(np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]]), axis=1).sum()
    d, e = uv[:, 1] - uv[:, 0], uv[:, 2] - uv[:, 0]
    return uv * np.sqrt(a / np.abs(d[:, 0] * e[:, 1] - d[:, 1] * e[:, 0]).sum())


def magnify(u, centre, reach, much):
    """Room on the sheet for what is looked at: near `centre` the map is `much` times larger, fading out at `reach`."""
    d = u - centre
    r = np.linalg.norm(d / reach, axis=-1, keepdims=True)
    return centre + d * (1 + (much - 1) * np.exp(-r ** 2 * 1.2))


def pack(pieces, grid=512, gap=3):
    """Places pieces of UV (lists of triangles) in the unit square, the largest first, as large as they all fit."""
    lo, hi = .2, 60.0
    best = None
    for _ in range(12):
        s = (lo * hi) ** .5
        full = np.zeros((grid, grid), np.uint8)
        put = {}
        for i in sorted(range(len(pieces)), key=lambda i: -np.prod(np.ptp(pieces[i].reshape(-1, 2), 0))):
            q = pieces[i].reshape(-1, 3, 2) * s
            for turn in (0, 1):
                w = q if not turn else np.stack([-q[..., 1], q[..., 0]], -1)
                o = w.reshape(-1, 2).min(0)
                px = (w - o) * grid + gap
                size = np.ceil(px.reshape(-1, 2).max(0)).astype(int) + gap
                if size.max() > grid:
                    continue
                m = np.zeros((size[1], size[0]), np.uint8)
                for t in np.int32(np.round(px)):
                    cv2.fillConvexPoly(m, t, 1)
                m = cv2.dilate(m, np.ones((2 * gap - 1,) * 2, np.uint8))
                hit = cv2.matchTemplate(full.astype(np.float32), m.astype(np.float32), cv2.TM_CCORR)
                free = np.argwhere(hit < .5)
                if len(free):
                    y, x = free[np.argmin(free[:, 0] + free[:, 1] * .001)]
                    full[y:y + size[1], x:x + size[0]] |= m
                    put[i] = (turn, s, (np.array([x, y]) + gap) / grid - o)
                    break
            else:
                break
        if len(put) == len(pieces):
            lo, best = s, put
        else:
            hi = s
    out = []
    for i, p in enumerate(pieces):
        turn, s, o = best[i]
        q = p * s
        out.append((q if not turn else np.stack([-q[..., 1], q[..., 0]], -1)) + o)
    return out, lo


def eyeball(eye, spec):
    """An eye's white, iris and the clear bulge in front of them, as one closed cap: v, f, uv, and how far out from the pupil in irises."""
    c, R, iris, rings, n = eye, spec['ball'], spec['iris'], 14, 28
    look = np.array([0, -1.0, 0])
    side = unit(np.cross(look, [0, 0, 1.0]))
    up = np.cross(side, look)
    r = np.r_[np.linspace(0, 1, 6), np.linspace(1.12, 1.9, rings - 6)] * iris  # distance from the axis
    r = np.minimum(r, R * .93)
    a = np.arange(n) / n * 2 * np.pi
    # The cornea is a smaller ball set into the front of the large one.
    out = np.sqrt(np.maximum(R * R - r * r, 0)) + np.maximum(0, 1 - (r / (iris * 1.12)) ** 2) * spec['bulge']
    # Past the painted disc the white goes on round the ball: an eye seen from the side shows it in the corner.
    r, out, rings = np.r_[r, R * np.sin([1.30, 1.62])], np.r_[out, R * np.cos([1.30, 1.62])], rings + 2
    v = [c + look * out[0]]
    for q in range(1, rings):
        v += [c + look * out[q] + (side * np.cos(t) + up * np.sin(t)) * r[q] for t in a]
    f = [[0, 1 + k, 1 + (k + 1) % n] for k in range(n)]
    for q in range(rings - 2):
        i, j = 1 + q * n, 1 + (q + 1) * n
        for k in range(n):
            f += [[i + k, j + k, j + (k + 1) % n], [i + k, j + (k + 1) % n, i + (k + 1) % n]]
    v, f = np.array(v), np.array(f)
    if (np.cross(v[f[0, 1]] - v[f[0, 0]], v[f[0, 2]] - v[f[0, 0]]) @ look) < 0:
        f = f[:, ::-1]
    d = v - c
    flat = np.c_[d @ side, d @ up] / iris
    far = np.linalg.norm(flat, axis=1)
    return v, f, flat * np.minimum(1, 1.95 / np.maximum(far, 1e-6))[:, None], far


def seat(W, side, spec):
    """Where the ball sits: behind both lids and touching the nearer one, its iris resting on the lower lid."""
    m = W['marks']
    up, low = m[UPPER[side]], m[LOWER[side]]
    mid = np.nanmean(m[[474, 475, 476, 477] if side > 0 else [469, 470, 471, 472]], 0)
    x = mid[0]
    floor = low[np.nanargmin(np.abs(low[:, 0] - x)), 2]
    c = np.array([x, 0, floor + spec['iris'] - spec.get('sunk', .0004)])
    rim = np.vstack([up[2:-2], low[1:-1]])
    rim = rim[np.isfinite(rim).all(1)]
    d = np.hypot(rim[:, 0] - c[0], rim[:, 2] - c[2])
    r = spec['ball'] + spec.get('lid', .0007)
    ok = d < r * .8
    c[1] = np.max(rim[ok, 1] + np.sqrt(r * r - d[ok] ** 2))
    return c


def surround(x, k, s):
    """The broad level of x round each texel, from the texels where k says it can be trusted."""
    return cv2.GaussianBlur(x * k, (0, 0), s) / np.maximum(cv2.GaussianBlur(k, (0, 0), s), 1e-4)


def main(path, out):
    who = person(path)
    spec, folder = who['head'], who['scans']
    body = Body(who['body'])
    size = spec['size']
    os.makedirs(out, exist_ok=True)
    W, T = np.load(f"{folder}/{spec['wrap']}"), np.load(f"{folder}/{spec['template']}")
    v, L = W['v'].astype(float), len(T['f'])
    raw = np.load(who['body'] + '/body.npz', allow_pickle=True)
    uv0 = raw['uv'].reshape(-1, 4, 2)[np.nonzero(raw['faces4'].max(1) < 13380)[0]].astype(float)
    uv = corners(T, uv0, body)
    # The scan's neck ends where the pictures did; under the collar it only has to be smooth.
    low = 1 - step(v[:, 2], 1.475, 1.515)
    v = smooth(v, W['f'], 40, .5, low)
    mid = v[W['f'][:L, 2]]
    keep = (mid[:, 2] > spec.get('from', 1.40)) & (np.abs(mid[:, 0]) < .105)
    # The inside of the mouth and of the sockets goes, but for a margin behind the lips and the lids.
    gone = W['inside'][W['f']].all(1).reshape(4, L).all(0) & (mid[:, 1] < -.03) & (mid[:, 1] > np.where(mid[:, 2] < 1.57, -.1115, -.082)) & (mid[:, 2] < 1.64)
    rims = W['marks'][LIP + sum((UPPER[k] + LOWER[k] for k in (1, -1)), [])]
    gone &= cKDTree(rims[np.isfinite(rims).all(1)]).query(mid)[0] > .0055  # a corner of the eye seen aslant still has flesh behind it
    face = (mid[:, 1] < -.055) & (mid[:, 2] > 1.52) & (mid[:, 2] < 1.64)
    pick = np.nonzero(keep & ~gone)[0]
    f, u = adaptive(v, np.vstack([W['f'][k * L:(k + 1) * L][pick] for k in range(4)]), uv[pick], spec.get('tolerance', TOLERANCE), np.zeros(len(pick), bool))
    log('head', len(f), 'triangles from', len(pick), 'quads;', int(face[pick].sum()), 'of them in the face')
    v, f, within = compact(v, f, W['inside'].astype(float))
    # With the lining gone, daylight would come through between parted lips: a dark sheet follows their inner rim a little behind it.
    rim = W['marks'][LIPS_IN]
    rim = (rim - rim.mean(0)) * [1.12, 1, 1] + rim.mean(0) + [0, .0055, 0]
    rim[1:10, 2] += .004  # the upper lip's, and the lower one's: closed lips meet in a line, which hides nothing seen aslant
    rim[11:, 2] -= .004
    mouth = dict(v=np.vstack([rim, rim.mean(0) + [0, .001, 0]]), f=np.array([[len(rim), k, (k + 1) % len(rim)] for k in range(len(rim))]))
    if np.cross(*(mouth['v'][mouth['f'][0][1:]] - mouth['v'][-1]))[1] > 0:
        mouth['f'] = mouth['f'][:, ::-1]
    # Hands: the base body's own.
    old = np.load(who['body'] + '/parts/hands.npz')
    hf = np.vstack([old['f'][:, [0, 1, 2]], old['f'][:, [0, 2, 3]]])
    hu = np.vstack([old['uvc'][:, [0, 1, 2]], old['uvc'][:, [0, 2, 3]]])
    hv, hsrc = old['v'].astype(float), old['src']
    # One sheet for all of it.
    u = lifesize(v, f, u)
    nose = u[np.argmin(np.linalg.norm(v[f].mean(1) - [0, -.13, 1.575], axis=1))].mean(0)
    main_ = islands(f, u)
    face_piece = np.bincount(main_).argmax()
    m = main_ == face_piece
    u[m] = magnify(u[m], nose, np.array([.085, .105]), spec.get('magnify', 1.7))
    hu = lifesize(hv, hf, hu) * .95
    groups = [('head', np.nonzero(main_ == i)[0]) for i in np.unique(main_)]
    hi = islands(hf, hu)
    groups += [('hands', np.nonzero(hi == i)[0]) for i in np.unique(hi)]
    EYE = .034
    disc = np.array([[[0, 0], [np.cos(a), np.sin(a)], [np.cos(a + .4), np.sin(a + .4)]] for a in np.arange(0, 6.3, .3)]) * EYE / 2
    shapes = [(u if n == 'head' else hu)[i] for n, i in groups] + [disc]
    placed, scale = pack(shapes)
    log(len(shapes), 'pieces on the sheet,', round(scale * size / 1000, 2), 'texels to a millimetre,', round(scale * size / 1000 * spec.get('magnify', 1.7), 2), 'in the face')
    for (n, i), q in zip(groups, placed):
        (u if n == 'head' else hu)[i] = q
    eye_at, eye_r = placed[-1].reshape(-1, 2)[0], EYE / 2 * scale
    B = bake_head(spec, folder, W, T, v, f, u, size, within)
    H = bake_hands(folder, spec, hv, hf, hu, old, size, B['tone'])
    E = paint_eye(spec, size, eye_at, eye_r)
    base, normal, orm, cover = [np.zeros((size, size, 3), np.float32) for _ in range(3)] + [np.zeros((size, size), bool)]
    normal[..., 2] = 1
    for p in (B, H, E):
        a = p['cover']
        base[a], normal[a], orm[a], cover[a] = p['base'][a], p['normal'][a], p['orm'][a], True
    # A corner of the sheet for lashes: almost black, not wet.
    k = size // 128
    base[-k:, :k], orm[-k:, :k], normal[-k:, :k], cover[-k:, :k] = linear(np.float32(spec['lash']) / 255), [1, .6, 0], [0, 0, 1], True
    save(f'{out}/skin_base.png', srgb(bleed(base, cover)))
    save(f'{out}/skin_normal.png', bleed(normal * .5 + .5, cover))
    save(f'{out}/skin_orm.png', bleed(orm, cover))
    dark = np.full((len(mouth['f']), 3, 2), k / size / 2)
    f, u, n = np.vstack([f, mouth['f'] + len(v)]), np.vstack([u, dark]), np.vstack([B['n'], np.tile([0, -1.0, 0], (len(mouth['v']), 1))])
    v = np.vstack([v, mouth['v']])
    w = weights_head(body, v)
    np.savez(f'{out}/head.npz', v=v, f=f, uv=u, n=n, w=w, made=np.full(len(f), 'skin'), slot='head', maps='skin')
    np.savez(f'{out}/hands.npz', v=hv, f=hf, uv=hu, n=vnormals(hv, hf), w=body.w[hsrc], made=np.full(len(hf), 'skin'), slot='body', maps='skin')
    ev, ef, eu, em = [], [], [], []
    balls = {k: seat(W, k, spec['eye']) for k in (1, -1)}
    log('eyes at', *(b.round(4) for b in balls.values()))
    for e in balls.values():
        a, b, flat, far = eyeball(e, spec['eye'])
        ef.append(b + sum(map(len, ev))), ev.append(a), eu.append(eye_at + (flat * eye_r / 1.95)[b])
        em += list(np.where(far[b].max(1) < 1.13, 'cornea', 'eye'))
    ev, ef = np.vstack(ev), np.vstack(ef)
    one = lambda n: np.eye(len(body.names))[[body.ix['Head']] * n]
    np.savez(f'{out}/eyes.npz', v=ev, f=ef, uv=np.vstack(eu), n=vnormals(ev, ef), w=one(len(ev)), made=np.array(em), slot='head', maps='skin')
    lv, lf, ln = lashes(W, v, balls)
    np.savez(f'{out}/lashes.npz', v=lv, f=lf, uv=np.full((len(lf), 3, 2), k / size / 2), n=ln, w=one(len(lv)), made=np.full(len(lf), 'lash'), slot='head', maps='skin')
    log('eyes', len(ef), 'lashes', len(lf), 'hands', len(hf))


def weights_head(body, v):
    w = body.near(v, body.of('Arm', 'Hand') < .25)
    return w


def bake_head(spec, folder, W, T, v, f, uv, size, within):
    d = np.load(f"{folder}/{spec['scan']}.npz")
    M = W['to']
    s = np.cbrt(np.linalg.det(M[:3, :3]))
    sv, sf = (d['v'] @ M[:3, :3].T + M[:3, 3]).astype(np.float32), d['f'].astype(np.int32)
    faced(sv, sf, v, vnormals(v, f))
    S = Surface(sv, sf)
    log('scan', len(sf))
    V, F, U, src = split(v, f, uv)
    n = vnormals(v, f)
    tx = Texels(V, F, U, n[src], size)
    hit = S.under(tx.p, tx.n, .0035, .0035)
    hn = unit(S.carry(S.n, hit))
    # Where nothing of the scan lies near (behind the lids, in the nostrils, under the collar) the light mesh speaks for itself.
    p = S.carry(S.v, hit)
    near = 1 - step(np.linalg.norm(p - tx.p, axis=1), .0015, .0035)
    near *= step(tx.p[:, 2], 1.475, 1.505)
    turn = (hn * tx.n).sum(1)
    hn = hn * np.where(turn < 0, -1, 1)[:, None]
    near *= step(np.abs(turn), .35, .6)
    hn = unit(hn * near[:, None] + tx.n * (1 - near[:, None]))
    # Where the scan's normals disagree with each other from texel to texel (a sculpted brow, a seam between views) their mean speaks.
    fine_ = tx.picture(tx.local(hn).astype(np.float32))
    k = cv2.GaussianBlur(tx.covered.astype(np.float32), (0, 0), 4)[..., None]
    mean = cv2.GaussianBlur(fine_ * tx.covered[..., None], (0, 0), 4) / np.maximum(k, .05)
    agree = np.linalg.norm(mean, axis=-1)
    agree = cv2.GaussianBlur(cv2.erode(agree, np.ones((5, 5))), (0, 0), 3).ravel()[tx.at]
    mean = unit(mean.reshape(-1, 3)[tx.at])
    a = (step(agree, .955, .99) * .75)[:, None]
    hn = tx.world(unit(mean * (1 - a) + tx.local(hn) * a))
    back = lambda q, A: (q - A[:3, 3]) @ np.linalg.inv(A[:3, :3]).T
    q, turned = back(tx.p, M).astype(np.float32), (tx.n @ (M[:3, :3] / s)).astype(np.float32)
    pic, seen = Pictures(f"{folder}/{spec['views']}", d['v'][::3]).sample(q, turned, 6, blind=np.where(tx.p[:, 1] < -.05, .05, .012), first='front')
    log(len(tx.at), 'texels; pictures cover', round(float((seen > .04).mean()), 3))
    # Where a view stops seeing the skin it does so at a pixel; the change to what is round it takes a few millimetres.
    seen = np.minimum(seen, cv2.GaussianBlur(cv2.erode(tx.picture(seen.astype(np.float32)), np.ones((7, 7))), (0, 0), 5).ravel()[tx.at])
    # ---- colour. The pictures are lit by a studio from one side. Broad light is taken out and the tone of the skin put in its place;
    # what is small stays: brows, lips, nostrils, stubble, freckles, pores.
    P = tx.p
    X = np.abs(P[:, 0])
    c = linear(np.clip(pic, 0, 1))
    lum = np.maximum(c @ LUMA, .004)
    px = tx.picture
    lipz, lidz = lip_mask(W['marks'], P), lid_mask(W['marks'], P)
    brow = brow_mask(W['marks'], P) * (1 - lidz)
    nose = np.exp(-((X - .010) / .009) ** 2 - ((P[:, 2] - 1.560) / .007) ** 2) * (P[:, 1] < -.095)
    ears = step(X, .074, .080) * (P[:, 2] > 1.55) * (P[:, 2] < 1.65) * (P[:, 1] > -.045) * (P[:, 1] < .045)
    feature = np.clip(np.maximum.reduce([lipz, brow, lidz, nose, ears * .3]), 0, 1)
    k0 = px((seen > .01).astype(np.float32))
    lg = np.log(lum)
    # Everything but the features is skin, and gives the broad level.
    clean = k0 * px(1 - np.clip(feature * 1.6, 0, 1))
    clean *= px(lg) > surround(px(lg), clean, size / 40) - .9
    per = np.median(texel(tx))  # metres
    held = cv2.GaussianBlur(clean, (0, 0), .008 / per) > .02
    good = (seen > .3) & (clean.ravel()[tx.at] > 0)
    wide = np.where(held, surround(px(lg), clean, .008 / per), np.median(lg[good]))
    tone = linear(np.float32(spec['tone']) / 255)
    log('tone of the pictures', np.uint8(srgb(np.median(c[good], 0)) * 255))
    ratio = np.log(np.maximum(c, .004)) - lg[:, None]  # colour without its light
    all_ = np.median(ratio[good], 0)
    rr = np.stack([np.where(held, surround(px(ratio[:, i]), clean, .02 / per), all_[i]) for i in range(3)], -1).reshape(-1, 3)[tx.at]
    fine = lg - wide.ravel()[tx.at]
    # On plain skin what is wider than a freckle is the studio's shade: most of it goes too.
    close = .0014 / per
    near_ = np.where(cv2.GaussianBlur(clean, (0, 0), close) > .05, surround(px(lg), clean, close), wide).ravel()[tx.at]
    fine = fine * feature + (1 - feature) * (np.clip(lg - near_, -.45, .2) * spec.get('detail', .5) + .08 * np.clip(near_ - wide.ravel()[tx.at], -.35, .2))
    # Under the jaw a picture has little but shade.
    below = (step(-tx.n[:, 2], .05, .45) * (1 - step(P[:, 2], 1.530, 1.545)))[:, None]
    fine = fine * (1 - .8 * below[:, 0]) * (1 - .7 * (1 - step(P[:, 2], 1.515, 1.535)))
    # The brows come off the pictures, which smear them, and are drawn as hairs further down.
    fine = fine * (1 - brow)
    fine = np.where(fine > 0, .09 * np.tanh(fine / .18), -1.75 * np.tanh(-fine / 1.75))  # and shine is light, not colour
    hue = np.clip((ratio - rr) * (.30 + .70 * feature[:, None]) + (rr - all_) * .06, -.6, .6) * (1 - .8 * below) * (1 - brow)[:, None]
    # Both lips are one colour: what a studio lamp above made of them goes.
    m = np.average(fine, weights=lipz + 1e-9), np.average(hue, axis=0, weights=lipz + 1e-9)
    fine = fine + (m[0] - fine) * lipz * .5
    skin = tone * np.exp(fine[:, None] + hue)
    lip = linear(np.float32(spec.get('lip', [172, 104, 92])) / 255) * np.exp(np.clip(fine - m[0], -.8, .25))[:, None]
    skin = skin + (lip - skin) * (lipz * .75)[:, None]
    ok = step(seen, .004, .03) * step(P[:, 2], 1.488, 1.522)
    # What no picture saw takes the colour round it, and the plain tone where there is none.
    col = skin * ok[:, None]
    for reach in (4, 16, 60):
        k = cv2.GaussianBlur(px(ok), (0, 0), reach)
        fill = cv2.GaussianBlur(px(skin * ok[:, None]), (0, 0), reach) / np.maximum(k, 1e-3)[..., None]
        have = step(k, .02, .2).ravel()[tx.at]
        col += (fill.reshape(-1, 3)[tx.at] * have[:, None]) * (1 - ok)[:, None]
        ok = ok + (1 - ok) * have
    col += tone * (1 - ok)[:, None]
    ok = step(seen, .004, .03)
    # ---- clipped sides and the shade of hair on the scalp, from the pictures with hair
    hair = np.zeros(len(P))
    if 'hair' in spec:
        A = np.load(f"{folder}/{spec['hair']['to']}")
        hv = np.load(f"{folder}/{spec['hair']['scan']}.npz")['v'][::3]
        k = np.cbrt(np.linalg.det(A[:3, :3]))
        hp = Pictures(f"{folder}/{spec['hair']['views']}", hv)
        # Hair stands off the skin, so its picture is looked up a little out along the normal.
        with_, how = hp.sample(back(P + tx.n * .002, A).astype(np.float32), (tx.n @ (A[:3, :3] / k)).astype(np.float32), 2, blind=.10)
        hl = np.log(np.maximum(linear(np.clip(with_, 0, 1)) @ LUMA, .002))
        ear = np.zeros(len(T['v']))
        ear[T['ear']] = 1
        d_, i_ = cKDTree(W['v'][:len(ear)]).query(P, k=4, workers=-1)
        ear = (ear[i_] / (d_ + 1e-4)).sum(1) / (1 / (d_ + 1e-4)).sum(1)
        grows = scalp_mask(P) * (1 - step(ear, .35, .65))
        scalp = grows * step(how, .02, .1)
        level = np.median(hl[(scalp < .01) & (how > .3) & (P[:, 1] < -.05) & (P[:, 2] > 1.54)])
        dark = np.clip((level - .35 - hl) / 1.7, 0, 1)
        hair = np.clip(dark, 0, 1) * scalp
        top = step(P[:, 2] - np.interp(P[:, 1], [-.10, -.06, 0, .05, .09], [1.675, 1.668, 1.660, 1.640, 1.625]), -.006, .008)
        hair = np.maximum(hair, top * grows)
        shut = cv2.morphologyEx(px(hair), cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (61, 61))).ravel()[tx.at]
        hair = hair + (shut - hair) * step(P[:, 2], 1.655, 1.665) * (P[:, 1] > -.10)
    ink = linear(np.float32(spec['hair']['colour']) / 255) if 'hair' in spec else tone
    grain = strands(P, 1)
    cover = np.clip(hair * 1.12 + (grain - .5) * .55 * np.sin(np.pi * np.clip(hair, 0, 1)), 0, 1)
    col = col * (1 - cover[:, None]) + ink * (1 + .5 * (grain - .5))[:, None] * cover[:, None]
    hairs = brow_hairs(W['marks'], P, spec.get('brow', {}), 1 / per)
    col = col * (1 - hairs[:, None]) + ink * 1.25 * hairs[:, None]
    # ---- blood near the surface, thinner skin
    cheek = np.exp(-((X - .042) / .018) ** 2 - ((P[:, 2] - 1.572) / .017) ** 2) * (P[:, 1] < -.05)
    tip = np.exp(-(X / .017) ** 2 - ((P[:, 2] - 1.567) / .012) ** 2) * (P[:, 1] < -.10)
    tint = lambda a, rgb: 1 + (a * (1 - cover))[:, None] * (np.float32(rgb) - 1)
    col = col * tint(cheek * .25, [1.02, .90, .87]) * tint(tip * .35, [1.02, .88, .85]) * tint(ears * .5, [1.05, .84, .78]) * tint(lipz * .2, [1.0, .9, .9])
    # ---- relief finer than the scan: pores, and what the pictures show of them
    nz = tx.picture(fine)
    small = (cv2.GaussianBlur(nz, (0, 0), .7) - cv2.GaussianBlur(nz, (0, 0), .0011 / per + .5)).ravel()[tx.at]
    rough_ = noise(P * 1500, 3)
    high = np.clip(small, -.16, .10) * (.3 + .5 * lipz) * (1 - brow) * ok + .018 * rough_ + .12 * grain * cover + .25 * hairs
    hn = bumped(tx, hn, high * spec.get('pores', .0003))
    on = np.where(near[:, None] > .5, p, P)  # from the scan's own surface, or a point just under it sees nothing
    deep = open_sky(on, tx.n, [S.cast], rays=48, lift=1.2e-3, reach=.07)
    deep = 1 - (1 - deep) * step(P[:, 2], 1.495, 1.525)  # the scan ends under the collar
    deep = cv2.GaussianBlur(px(deep, 1.0), (0, 0), 1.5).ravel()[tx.at]
    # Between the lips, in the nostrils and behind the lids it is dark and red.
    shut = (1 - step(deep, .04, .30)) * (P[:, 1] < -.05) * np.clip(np.maximum.reduce([lipz, lidz, nose * 1.5]), 0, 1)
    col = col * (1 - shut[:, None] * np.float32([.62, .80, .82]))
    rims = W['marks'][LIP + sum((UPPER[k] + LOWER[k] for k in (1, -1)), [])]
    flesh = (within[f].min(1) > .5)[tx.t] & (cKDTree(rims[np.isfinite(rims).all(1)]).query(P)[0] < .007)
    flesh = cv2.GaussianBlur(px(flesh.astype(np.float32)), (0, 0), 1.2).ravel()[tx.at]
    raw = np.where((P[:, 2] < 1.57)[:, None], np.float32([.045, .010, .009]), np.float32([.30, .105, .085]))
    col = col + (raw - col) * flesh[:, None]
    oil = np.exp(-(X / .020) ** 2) * (P[:, 1] < -.08) * (P[:, 2] > 1.553)
    rough = .52 - .09 * oil - .05 * cheek - .16 * lipz + .16 * hairs + .04 * noise(P * 260, 7) - np.clip(small, -.1, .1) * .3
    rough = rough * (1 - cover) + .74 * cover
    # How thin the flesh is, for light from behind: ears, a little of the nostrils.
    inward = S.cast.first(P - tx.n * 6e-4, -tx.n)[1]
    thin = np.where(np.isfinite(inward), np.exp(-np.maximum(inward, 0) / .0035), 0) * np.maximum(ears * .6, tip * .4)
    thin = cv2.GaussianBlur(px(thin), (0, 0), 3).ravel()[tx.at]
    orm = np.c_[deep, np.clip(rough, .2, 1), np.clip(thin, 0, 1)]
    return dict(base=px(np.clip(col, 0, 1)), normal=px(tx.local(hn)), orm=px(orm), cover=tx.covered, n=n, tone=tone)


def texel(tx):
    a, b, c = (tx.v[tx.f[:, k]] for k in range(3))
    ua, ub, uc = (tx.uv[tx.f[:, k]] * tx.size for k in range(3))
    e, g = ub - ua, uc - ua
    area = np.linalg.norm(np.cross(b - a, c - a), axis=1)
    return np.sqrt(area / np.maximum(np.abs(e[:, 0] * g[:, 1] - e[:, 1] * g[:, 0]), 1e-9))[tx.t]


def bumped(tx, n, h):
    """Normals bent by a height in metres painted on the sheet."""
    H = bleed(tx.picture(h), tx.covered, 4)
    dx, dy = (np.roll(H, -1, 1) - np.roll(H, 1, 1)).ravel()[tx.at] / 2, (np.roll(H, 1, 0) - np.roll(H, -1, 0)).ravel()[tx.at] / 2
    per = texel(tx)
    t = unit(tx.tan - n * (tx.tan * n).sum(1, keepdims=True))
    b = np.cross(n, t) * tx.sign[:, None]
    s = np.minimum(1, 1 / np.maximum(np.hypot(dx, dy) / per, 1e-9))
    return unit(n - t * (dx / per * s)[:, None] - b * (dy / per * s)[:, None])


def noise(p, seed):
    """Smooth noise from -1 to 1 at points; one unit is one bump."""
    i = np.floor(p).astype(np.int64)
    t = p - i
    t = t * t * (3 - 2 * t)
    out = np.zeros(len(p))
    for k in range(8):
        o = np.array([k & 1, k >> 1 & 1, k >> 2 & 1])
        q = i + o
        h = (q[:, 0] * 73856093 ^ q[:, 1] * 19349663 ^ q[:, 2] * 83492791 ^ seed * 2654435761) & 0xffffffff
        h = (h ^ h >> 13) * 1274126177 & 0xffffffff
        r = (h ^ h >> 16) / 0xffffffff * 2 - 1
        out += r * np.prod(np.where(o, t, 1 - t), 1)
    return out


def strands(p, seed):
    """0 to 1: short clipped hairs lying down and back."""
    q = p @ np.array([[1500, 0, 0], [0, 900, 260], [0, -700, 420.0]]).T
    return np.clip(.5 + .5 * noise(q, seed) + .25 * noise(q * 2.1, seed + 1), 0, 1)


def scalp_mask(p):
    """Where hair can grow on a head in this rig's pose: not the face, not the ears, not the neck below the nape."""
    x, y, z = np.abs(p[:, 0]), p[:, 1], p[:, 2]
    front = np.interp(z, [1.52, 1.56, 1.60, 1.63, 1.66, 1.69], [-.012, -.030, -.044, -.062, -.088, -.13])
    nape = np.interp(y, [-.03, .02, .05, .09], [1.575, 1.535, 1.500, 1.490])
    ear = step(x, .0745, .0785) * step(y, -.040, -.030) * (1 - step(y, .040, .050)) * step(z, 1.555, 1.565) * (1 - step(z, 1.632, 1.640))
    return step(y - front, 0, .008) * step(z - nape, 0, .012) * (1 - ear)


def ringed(marks, idx, p, grow, soft):
    """1 within an outline of landmarks seen from the front, falling to 0 outside it."""
    r = marks[idx]
    s = 6000.0
    o = np.array([-.12, 1.45])
    im = np.zeros((1440, 1440), np.uint8)
    cv2.fillPoly(im, [np.int32(np.round((r[:, [0, 2]] - o) * s))], 1)
    d = cv2.distanceTransform(1 - im, cv2.DIST_L2, 5) / s
    xy = (p[:, [0, 2]] - o) * s
    i = np.clip(np.round(xy).astype(int), 0, 1439)
    return (1 - step(d[i[:, 1], i[:, 0]], grow, grow + soft)) * (p[:, 1] < -.055)


LIP = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146]
LIPS_IN = [78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308, 324, 318, 402, 317, 14, 87, 178, 88, 95]  # the rim the lips close on, all the way round
BROW = ([70, 63, 105, 66, 107, 55, 65, 52, 53, 46], [300, 293, 334, 296, 336, 285, 295, 282, 283, 276])
UPPER = {1: [362, 398, 384, 385, 386, 387, 388, 466, 263], -1: [133, 173, 157, 158, 159, 160, 161, 246, 33]}
LOWER = {1: [382, 381, 380, 374, 373, 390, 249], -1: [155, 154, 153, 145, 144, 163, 7]}


def lip_mask(marks, p):
    return ringed(marks, LIP, p, 0, .0025)


def brow_mask(marks, p):
    """The brows as the pictures have them, with a margin, and the skin between them."""
    m = marks[sum(BROW, [])][:, 2]
    between = (1 - step(np.abs(p[:, 0]), .016, .022)) * step(p[:, 2], m.min() - .006, m.min()) * (1 - step(p[:, 2], m.max() + .004, m.max() + .012))
    return np.maximum.reduce([ringed(marks, b, p, .0105, .006) for b in BROW] + [between * (p[:, 1] < -.055)])


def brow_hairs(marks, p, spec, fine):
    """Two brows drawn hair by hair between the landmarks of their edges: how much of each point is hair. `fine`: texels to a metre.

    `spec`: how many hairs a side, their length and width in metres, how full the brow is and how high it sits."""
    rng = np.random.default_rng(spec.get('seed', 11))
    s, o, wide, high = 16000.0, np.array([-.075, 1.585]), 2400, 1000
    im = np.zeros((high, wide), np.float32)
    for b in BROW:
        up, low = marks[b[:5]][::-1][:, [0, 2]], marks[b[5:]][:, [0, 2]]  # from the nose outwards
        side = np.sign(up[-1, 0])
        t0 = np.linspace(0, 1, 5)
        on = lambda t, k: np.stack([np.interp(t, t0, (low + (up - low) * k)[:, i]) for i in (0, 1)], -1)
        soft = np.zeros_like(im)
        ring = np.vstack([on(np.linspace(.03, .97, 30), .22), on(np.linspace(.97, .03, 30), .80)])
        cv2.fillPoly(soft, [np.int32((ring - o) * s)], 1.0)
        im = np.maximum(im, cv2.GaussianBlur(soft, (0, 0), .0011 * s) * spec.get('fill', .42))
        for _ in range(spec.get('hairs', 420)):
            t, k = rng.uniform(0, 1) ** .9, np.clip(rng.normal(.46, .22), .05, .95)
            a = on(np.array([t]), k)[0]
            b_ = on(np.array([min(t + .05, 1.05)]), k)[0] - on(np.array([max(t - .05, 0)]), k)[0]
            along = np.arctan2(b_[1], b_[0] * side)
            # At the nose the hairs stand, along the brow they lie; from below they rise, from above they fall, and meet.
            lift = np.interp(t, [0, .12, .35, .7, 1], [1.25, .95, .55, .30, .05]) + (.5 - k) * np.interp(t, [0, .3, 1], [.2, .9, .8]) + rng.normal(0, .12)
            size = spec.get('long', .0075) * np.interp(t, [0, .15, .6, 1], [.75, 1, 1, .7]) * rng.uniform(.7, 1.15)
            q, pts = a.copy(), [a]
            for j in range(6):
                g = along + lift * (1 - j * .13)
                q = q + np.array([np.cos(g) * side, np.sin(g)]) * size / 6
                pts.append(q)
            pts = (np.array(pts) - o) * s
            line = np.zeros_like(im[:1, :1])
            x0, y0 = np.floor(pts.min(0) - 6).astype(int)
            x1, y1 = np.ceil(pts.max(0) + 6).astype(int)
            if x0 < 0 or y0 < 0 or x1 >= wide or y1 >= high:
                continue
            line = np.zeros((y1 - y0, x1 - x0), np.uint8)
            for j in range(6):
                w = max(1, int(round(spec.get('width', .00020) * s * (1 - .13 * j))))
                cv2.line(line, tuple(int(c) for c in (pts[j] - [x0, y0]) * 16), tuple(int(c) for c in (pts[j + 1] - [x0, y0]) * 16), int(255 * (1 - .10 * j)), w, cv2.LINE_AA, 4)
            box = im[y0:y1, x0:x1]
            box += (1 - box) * line / 255 * rng.uniform(.55, .95)
    im = cv2.GaussianBlur(im, (0, 0), max(s / fine * .45, .5))
    xy = np.float32((p[:, [0, 2]] - o) * s)
    out = np.concatenate([cv2.remap(im, xy[i:i + 30000, :1], xy[i:i + 30000, 1:], cv2.INTER_LINEAR, borderValue=0).ravel() for i in range(0, len(xy), 30000)])
    return out * (p[:, 1] < -.045)


def lid_mask(marks, p):
    return np.maximum(*(ringed(marks, UPPER[s] + LOWER[s], p, .0025, .005) for s in (1, -1)))


def bake_hands(folder, spec, v, f, uv, old, size, tone):
    """The base body's own painted hands, brought to the tone of the face."""
    V, F, U, src = split(v, f, uv)
    n = vnormals(v, f)
    tx = Texels(V, F, U, n[src], size)
    from_ = np.vstack([old['uvc'][:, [0, 1, 2]], old['uvc'][:, [0, 2, 3]]])[tx.t]
    # split() keeps each triangle's corners in order.
    s = np.einsum('ij,ijk->ik', tx.w, from_)
    im = cv2.imread(os.path.join(folder, spec['hands']))[..., 2::-1].astype(np.float32) / 255
    h = linear(im)
    look = lambda a: np.concatenate([cv2.remap(a, np.float32(s[i:i + 30000, :1] * a.shape[1] - .5), np.float32((1 - s[i:i + 30000, 1:]) * a.shape[0] - .5), cv2.INTER_CUBIC).reshape(-1, *a.shape[2:]) for i in range(0, len(s), 30000)])
    c = np.maximum(look(h), .002)
    c = tone * [.99, .95, .92] * np.exp(np.clip(np.log(c / np.median(c, 0)), -1.1, .5) * .85)
    l = np.log(np.maximum(h @ LUMA, .003))
    d = look((cv2.GaussianBlur(l, (0, 0), 1.0) - cv2.GaussianBlur(l, (0, 0), 10)).astype(np.float32))
    nn = bumped(tx, tx.n, np.clip(d, -.5, .4) * .0006 + noise(tx.p * 1400, 5) * 1.0e-5)
    deep = open_sky(tx.p, tx.n, [Caster(v, f)], rays=40, lift=1e-3, reach=.05)
    px = tx.picture
    return dict(base=px(np.clip(c, 0, 1)), normal=px(tx.local(nn)), orm=px(np.c_[deep, .56 + .05 * noise(tx.p * 300, 6), deep * 0]), cover=tx.covered)


def paint_eye(spec, size, at, r):
    """White, iris and pupil, drawn straight on: 1.95 irises from the middle to the rim."""
    y, x = np.mgrid[0:size, 0:size]
    d = np.stack([(x + .5) / size - at[0], 1 - (y + .5) / size - at[1]], -1) / r * 1.95
    far = np.linalg.norm(d, axis=-1)
    cover = far < 2.05
    e = d[cover]
    q, a = far[cover], np.arctan2(e[:, 1], e[:, 0])
    rng = np.random.default_rng(3)
    E = spec['eye']
    fib = sum(np.sin(a * k + p + 2.4 * np.sin(q * 5 + p)) for k, p in zip((19, 31, 53, 83), rng.uniform(0, 6, 4))) / 4
    iris = linear(np.float32(E['colour']) / 255) * (1 + .6 * fib + .6 * np.exp(-((q - .52) / .14) ** 2) + .35 * np.clip(-e[:, 1], 0, 1))[:, None]
    iris = iris * (1 - .8 * step(q, .78, 1.0))[:, None]
    pupil = 1 - step(q, E['pupil'] - .04, E['pupil'] + .04)
    iris = iris * (1 - pupil)[:, None] + .0012 * pupil[:, None]
    white = linear(np.float32(E['white']) / 255) * (1 - np.float32([.06, .20, .22]) * step(np.abs(e[:, 0]), 1.1, 1.95)[:, None])
    vein = np.clip(1 - np.abs(noise(np.c_[e * 2.6, e[:, :1] * 0], 4)) * 9, 0, 1) * step(q, 1.25, 1.9)
    white = white * (1 - vein[:, None] * np.float32([.05, .32, .34]))
    k = step(q, .93, 1.10)[:, None]
    base, normal, orm = (np.zeros((size, size, 3), np.float32) for _ in range(3))
    base[cover] = iris * (1 - k) + white * k
    normal[cover] = [0, 0, 1]
    # The upper lid shades the ball under it.
    orm[cover] = np.c_[1 - .55 * step(e[:, 1], .30, 1.05) - .15 * step(-e[:, 1], .9, 1.5), np.where(q < 1.08, .10, .18), q * 0]
    return dict(base=base, normal=normal, orm=orm, cover=cover)


def lashes(W, v, balls):
    """Thin curved blades along the rims of the lids: a dense row above, a sparse one below."""
    rng = np.random.default_rng(5)
    tree = cKDTree(v)
    vs, fs = [], []
    for side in (1, -1):
        c = balls[side]
        for rim, count, long, lift in ((UPPER[side], 56, .0070, 1), (LOWER[side], 18, .0030, -1)):
            r = W['marks'][rim]
            r = r[np.isfinite(r).all(1)]
            s = np.r_[0, np.cumsum(np.linalg.norm(np.diff(r, axis=0), axis=1))]
            s /= s[-1]
            for t in np.sort(rng.uniform(.06, .985, count)):
                p = np.array([np.interp(t, s, r[:, k]) for k in range(3)])
                p = p + (v[tree.query(p)[1]] - p) * .5
                out = unit(p - c)
                size = long * (.62 + .38 * np.sin(np.pi * min(1, t * 1.05)) + .25 * (t - .5)) * rng.uniform(.8, 1.12)
                fan = np.array([side * (t - .42) * 1.1, 0, 0]) + rng.normal(0, .10, 3)
                d0, d1 = unit(out + [0, -.35, -.25 * lift] + fan * .6), unit(out * .45 + [0, -.25, lift * .95] + fan)
                a, b = p + d0 * size * .45, p + d0 * size * .45 + d1 * size * .55
                wide = unit(np.cross(d0, [0, 0, 1.0])) * (.00021 if lift > 0 else .00016)
                i = sum(map(len, vs))
                vs.append(np.array([p - wide, p + wide, a - wide * .8, a + wide * .8, b]))
                fs.append(np.array([[0, 1, 3], [0, 3, 2], [2, 3, 4]]) + i)
    vs, fs = np.vstack(vs), np.vstack(fs)
    nn = np.zeros_like(vs)
    for s in (1, -1):
        m = vs[:, 0] * s > 0
        nn[m] = unit(vs[m] - balls[s] + [0, 0, .004])
    return vs, fs, nn


if __name__ == '__main__':
    main(*sys.argv[1:])
