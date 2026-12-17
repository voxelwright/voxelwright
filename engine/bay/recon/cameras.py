"""Joint spherical bundle adjustment for the Valencia drive."""

import argparse
import datetime
import json
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np
from scipy import sparse
from scipy.optimize import least_squares
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

import world
from world import ROOT

cv2.setNumThreads(1)
META = world.images()
IDS = sorted(
    (i for i, m in META.items() if m['is_pano'] and m['width'] == 7680), key=lambda i: META[i]['captured_at']
)
# These indices identify the particular drive and the two existing skyline
# fixes plus regularly spaced new ones. Do not mix in other sequences.
if len(IDS) != 136 or len({META[i]['sequence'] for i in IDS}) != 1:
    raise ValueError('Expected the 136 consecutive Valencia panoramas')
SAMPLES = sorted({67, 69, *range(0, len(IDS), 6)})
BREAKS = [n for n in range(1, len(IDS)) if META[IDS[n]]['merge_cc'] != META[IDS[n - 1]]['merge_cc']]
WORK = ROOT / 'camera-cache'
WORK.mkdir(exist_ok=True)
W = 7680
F = W / (2 * np.pi)


def targets():
    for i, m in META.items():
        month = datetime.datetime.fromtimestamp(m['captured_at'] / 1000, datetime.UTC).strftime('%Y-%m')
        if (m['make'], m['width'], month) == ('SONY', 1920, '2023-10'):
            yield i
        if (m['make'], m['width'], month) == ('Apple', 4032, '2019-12'):
            c, r = world.mapillary_camera(m, 0)
            if 70770 <= (c + 14 * r[2])[2] <= 71000:
                yield i


def features(i):
    path = WORK / f'{i}.npz'
    if path.exists():
        return
    pano = i in IDS
    im = cv2.imread(str(ROOT / ('orig' if pano else 'heldout') / f'{i}.jpg'), 0)
    if im is None:
        raise ValueError(f'Missing original for {i}')
    top = 550 if pano else 0
    scale = 0.75 if pano else min(1.0, 2400 / im.shape[1])
    crop = im[top:2960] if pano else im
    small = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    keys, desc = cv2.SIFT_create(nfeatures=12000 if pano else 6000, contrastThreshold=0.025).detectAndCompute(
        small, None
    )
    xy = (np.float32([k.pt for k in keys]) + 0.5) / scale - 0.5
    xy[:, 1] += top
    np.savez(path, xy=xy, desc=desc.astype(np.uint8))
    print(i, len(keys), flush=True)


def survey_returns():
    # wide.npz begins at z=70660, beyond the first 20 cameras.
    south, cls = world.lidar()
    north, extra = world.lidar(ROOT / 'lidar/camera-north.npz')
    keep = north[:, 2] < 70660
    return np.vstack((north[keep], south)), np.r_[extra[keep], cls]


def skyline_samples():
    import skyline

    (ROOT / 'skyline').mkdir(exist_ok=True)
    if all((ROOT / f'skyline/{IDS[n]}.json').exists() for n in SAMPLES):
        return
    points, cls = survey_returns()
    points = points[cls != 7]

    def one(i):
        path = ROOT / f'skyline/{i}.json'
        if path.exists():
            return
        c, r = world.mapillary_camera(META[i], 0)
        local = points[np.abs(points[:, 2] - c[2]) < 116]
        im = cv2.imread(str(ROOT / f'orig/{i}.jpg'))
        centre, turned, error, spread, _ = skyline.register(im, c, r, local)
        path.write_text(
            json.dumps(
                {'id': i, 'centre': centre.tolist(), 'R': turned.tolist(), 'error': error, 'spread': spread}
            )
        )
        print(i, centre - c, error, spread, flush=True)

    with ThreadPoolExecutor(5) as pool:
        list(pool.map(one, [IDS[n] for n in SAMPLES]))


def load_features(i):
    with np.load(WORK / f'{i}.npz') as data:
        d = data['desc'].astype(np.float32)
        return data['xy'], np.sqrt(d / d.sum(1, keepdims=True))


def match(n):
    path = WORK / f'matches{n}.npy'
    if path.exists():
        return
    cv2.setRNGSeed(n)
    index = cv2.flann_Index(load_features(IDS[n])[1], {'algorithm': 1, 'trees': 4})
    pairs = []
    for j in range(n + 1, min(n + 5, len(IDS))):
        ids, d = index.knnSearch(load_features(IDS[j])[1], 2, params={'checks': 64})
        k = np.flatnonzero(d[:, 0] < 0.76**2 * d[:, 1])
        pairs.append(np.column_stack((np.full(len(k), n), ids[k, 0], np.full(len(k), j), k)))
    np.save(path, np.vstack(pairs))
    print(n, [len(a) for a in pairs], flush=True)


def published():
    c, r = zip(*(world.mapillary_camera(META[i], META[i]['computed_altitude']) for i in IDS))
    return np.array(c), np.array(r)


def initial():
    c, r = published()
    offsets = []
    for n in SAMPLES:
        i = IDS[n]
        path = ROOT / f'skyline/{i}.json'
        a = json.loads(path.read_text())
        offsets.append([n, *(a['centre'] - c[n]), *Rotation.from_matrix(np.array(a['R']).T @ r[n]).as_rotvec()])
    off = np.array(offsets)
    # Interpolate across the final short cluster, whose steps stay continuous.
    for group in np.split(np.arange(len(c)), BREAKS[:-1]):
        inside = off[(off[:, 0] >= group[0]) & (off[:, 0] <= group[-1])]
        if len(inside):
            d = np.array([np.interp(group, inside[:, 0], a) for a in inside[:, 1:].T]).T
            c[group] += d[:, :3]
            r[group] = r[group] @ Rotation.from_rotvec(-d[:, 3:]).as_matrix()
    return c, r


def tracks(prefix=''):
    # A feature can belong to only one track. Drop components with duplicate
    # frames, and demand a cycle of descriptor matches even on three views.
    edges = np.vstack([np.load(WORK / f'{prefix}matches{n}.npy') for n in range(len(IDS) - 1)])
    size = 20000
    obs, inv = np.unique((edges.reshape(-1, 2) @ [size, 1]), return_inverse=True)
    a, b = inv.reshape(-1, 2).T
    graph = sparse.coo_matrix((np.ones(len(a)), (a, b)), shape=(len(obs),) * 2)
    count, label = sparse.csgraph.connected_components(graph, directed=False)
    cam, key = np.divmod(obs, size)
    order = np.lexsort((cam, label))
    duplicate = (np.diff(label[order]) == 0) & (np.diff(cam[order]) == 0)
    lengths = np.bincount(label)
    good = (lengths >= 3) & (np.bincount(label[a], minlength=count) >= lengths)
    good[label[order[1:][duplicate]]] = False
    # Reserve entire connected components before looking at a pose or surface.
    test = np.random.default_rng(1867).random(count) < 0.25
    if prefix:
        ray = np.empty((len(cam), 3))
        for n in range(len(IDS)):
            for side in [-1, 1]:
                m = (cam == n) & ((key >= 10000) == (side == 1))
                ray[m] = np.load(WORK / f'side{side}_{n}.npz')['ray'][key[m] % 10000]
    else:
        xy = np.empty((len(cam), 2))
        for n, i in enumerate(IDS):
            m = cam == n
            xy[m] = np.load(WORK / f'{i}.npz')['xy'][key[m]]
        u, v = ((xy + 0.5 - [W / 2, W / 4]) / F).T
        ray = np.column_stack((np.sin(u) * np.cos(v), np.sin(v), np.cos(u) * np.cos(v)))
    for name, keep in [('train', good & ~test), ('test', good & test)]:
        if name == 'test' and not prefix:
            continue
        ix = order[keep[label[order]]]
        _, point = np.unique(label[ix], return_inverse=True)
        np.savez(WORK / f'{prefix}{name}.npz', cam=cam[ix], point=point, ray=ray[ix])
        print(name, len(ix), len(np.unique(point)), np.bincount(cam[ix]).min())


def dot(a, b):
    return np.einsum('...i,...i->...', a, b)


def mul(a, b):
    return np.einsum('...ij,...j->...i', a, b)


def outer(v):
    return v[:, :, None] * v[:, None, :]


def skew(v):
    x, y, z = v.T
    o = np.zeros_like(x)
    return np.stack((o, -z, y, z, o, -x, -y, x, o), axis=1).reshape(-1, 3, 3)


def unit(v):
    return v / np.linalg.norm(v, axis=1, keepdims=True)


class Tracks:
    def __init__(self, name):
        with np.load(WORK / f'{name}.npz') as a:
            self.cam, self.point, self.ray = (a[k] for k in ('cam', 'point', 'ray'))
        self.index()

    def index(self):
        self.first = np.r_[0, np.flatnonzero(np.diff(self.point)) + 1]
        self.last = np.r_[self.first[1:], len(self.cam)] - 1

    def keep(self, mask):
        ix = mask[self.point]
        self.cam, self.ray = self.cam[ix], self.ray[ix]
        self.point = np.cumsum(mask)[self.point[ix]] - 1
        self.index()

    def total(self, x):
        return np.add.reduceat(x, self.first, axis=0)

    def directions(self, r):
        return np.einsum('ni,nij->nj', self.ray, r[self.cam])

    def triangulate(self, c, r):
        d = self.directions(r)
        proj = np.eye(3) - outer(d)
        return mul(np.linalg.inv(self.total(proj)), self.total(mul(proj, c[self.cam])))

    def residual(self, c, r, p):
        v = unit(p[self.point] - c[self.cam])
        return F * np.linalg.norm(v - self.directions(r), axis=1)


def diagonal(blocks):
    idx = np.arange(len(blocks))
    return sparse.bsr_matrix((blocks, idx, np.append(idx, len(idx))))


def adjust(t, c, r, p, scale, prior, survey=None):
    # Eliminate 3D points in 3x3 blocks. Left perturbation of camera-to-world
    # gives d(predicted - observed)/d(angle) = skew(observed world ray).
    v = p[t.point] - c[t.cam]
    distance = np.linalg.norm(v, axis=1)
    v /= distance[:, None]
    d = t.directions(r)
    err = F * (v - d)
    weight = 1 / (1 + dot(err, err) / scale**2)
    jp = (np.eye(3) - outer(v)) * (F / distance)[:, None, None]
    jc = np.concatenate((-jp, F * skew(d)), axis=2)
    g = weight[:, None] * err
    jp_t = jp.transpose(0, 2, 1) * weight[:, None, None]
    hp = t.total(jp_t @ jp)
    bp = -t.total(mul(jp, g))
    if survey is not None:
        normal, diff, w = survey(p)
        hp += w[:, None, None] * outer(normal)
        bp -= (w * diff)[:, None] * normal
    inv = diagonal(np.linalg.inv(hp + np.eye(3) * 1e-7)).tocsr()
    cross = sparse.bsr_matrix(
        (jp_t @ jc, t.cam, np.append(t.first, len(t.cam))), shape=(3 * len(p), 6 * len(c))
    ).tocsr()
    hc = np.zeros((len(c), 6, 6))
    bc = np.zeros((len(c), 6))
    jt = jc.transpose(0, 2, 1)
    np.add.at(hc, t.cam, (jt @ jc) * weight[:, None, None])
    np.add.at(bc, t.cam, -mul(jt, g))
    ref, sigma = prior
    hc[:, :3, :3] += np.eye(3) / sigma**2
    bc[:, :3] += (ref - c) / sigma**2
    schur = cross.T @ inv
    dc = sparse.linalg.spsolve((diagonal(hc).tocsr() - schur @ cross).tocsc(), bc.ravel() - schur @ bp.ravel())
    dp = (inv @ (bp.ravel() - cross @ dc)).reshape(-1, 3)
    dc = dc.reshape(-1, 6)
    c += dc[:, :3]
    r[:] = r @ Rotation.from_rotvec(-dc[:, 3:]).as_matrix()
    p += dp
    print(
        'bundle',
        scale,
        np.percentile(np.linalg.norm(err, axis=1), [50, 90]).round(3),
        'step',
        np.linalg.norm(dc[:, :3], axis=1).max().round(3),
        flush=True,
    )


SIDE_F = 1100
SIDE_XY = np.array([1152, 1320])


def side_axes(side):
    along = unit(np.array([[0.084, 0, 1.0]]))[0]
    down = np.array([0.0, -1.0, 0.0])
    return np.stack([side * along, down, side * np.cross(along, down)])


def sides(n):
    _c, r = published()
    im = cv2.imread(str(ROOT / f'orig/{IDS[n]}.jpg'), 0)
    y, x = np.mgrid[:1664, :2304].astype(np.float32)
    for s in [-1, 1]:
        path = WORK / f'side{s}_{n}.npz'
        if path.exists() and (WORK / f'pic{s}_{n}.jpg').exists():
            continue
        m = (side_axes(s) @ r[n].T).astype(np.float32)
        v = (x - SIDE_XY[0].item())[..., None] * m[0] + (y - SIDE_XY[1].item())[..., None] * m[1] + SIDE_F * m[2]
        u, v = world.pano_pixel(v, W // 2, W)
        pic = cv2.remap(im, u.astype('f'), v.astype('f'), cv2.INTER_LINEAR)
        cv2.imwrite(str(WORK / f'pic{s}_{n}.jpg'), pic, [cv2.IMWRITE_JPEG_QUALITY, 97])
        keys, desc = cv2.SIFT_create(nfeatures=6500, contrastThreshold=0.025).detectAndCompute(pic, None)
        xy = np.float32([k.pt for k in keys])
        ray = unit(np.c_[xy - SIDE_XY, np.full(len(keys), SIDE_F)] @ m)
        np.savez(path, ray=ray, desc=desc.astype(np.uint8))
    print(n, flush=True)


def side_match(n):
    path = WORK / f'sidematches{n}.npy'
    if path.exists():
        return
    cv2.setRNGSeed(n)
    pairs = []
    for s in [-1, 1]:

        def desc(k, s=s):
            a = np.load(WORK / f'side{s}_{k}.npz')['desc'].astype('f')
            return np.sqrt(a / a.sum(1, keepdims=True))

        index = cv2.flann_Index(desc(n), {'algorithm': 1, 'trees': 4})
        for j in range(n + 1, min(n + 6, len(IDS))):
            ids, d = index.knnSearch(desc(j), 2, params={'checks': 64})
            k = np.flatnonzero(d[:, 0] < 0.72**2 * d[:, 1])
            offset = 10000 if s == 1 else 0
            pairs.append(np.column_stack((np.full(len(k), n), ids[k, 0] + offset, np.full(len(k), j), k + offset)))
    np.save(path, np.vstack(pairs))
    print(n, [len(a) for a in pairs], flush=True)


class Survey:
    def __init__(self):
        cache = WORK / 'drive-survey.npy'
        if not cache.exists():
            p, cls = survey_returns()
            road = 50973 + 0.084 * (p[:, 2] - 70840)
            np.save(cache, p[(abs(p[:, 0] - road) < 45) & (cls < 7)])
        self.points = np.load(cache)
        self.tree = cKDTree(self.points)

    def surfaces(self, p):
        distance, ids = self.tree.query(p, 12, workers=4)
        near = self.points[ids]
        centre = near.mean(axis=1)
        delta = near - centre[:, None]
        values, axes = np.linalg.eigh(delta.transpose(0, 2, 1) @ delta / len(near[0]))
        normal = axes[:, :, 0]
        sigma = np.sqrt(np.maximum(values[:, 0], 0))
        width = np.sqrt(values[:, 1])
        return distance[:, 0], normal, dot(normal, p - centre), sigma, width

    def tie(self, radius, strength):
        def prior(p):
            d, n, e, sigma, width = self.surfaces(p)
            ok = (d < radius + 0.45) & (sigma < 0.1) & (width > 0.06)
            w = strength / (1 + (e / radius) ** 2) / (1 + (sigma / 0.05) ** 2)
            return n, e, w * ok

        return prior


def separate_flow():
    flow = Tracks('longtest')
    reserve = np.random.default_rng(42).random(len(flow.first)) < 0.33
    test = Tracks('longtest')
    test.keep(reserve)
    flow.keep(~reserve)
    return flow, test


def combined():
    t = Tracks('sidetrain')
    wide = Tracks('train')
    held = Tracks('sidetest')
    long, pool = separate_flow()
    short = Tracks('flowtest')
    # Exclude all training tracks within eight pixels of a reserved
    # observation in any frame. Mask the nadir and vehicle too.
    for source in (wide, short, long, t):
        reject = (source.ray[:, 1] > 0.62) | ((source.ray[:, 1] > 0.14) & (source.ray[:, 2] > 0.78))
        for n in range(len(IDS)):
            near = np.vstack([a.ray[a.cam == n] for a in (held, pool)])
            mask = source.cam == n
            reject[mask] |= cKDTree(near).query(source.ray[mask])[0] < 8 / F
        source.keep(~np.logical_or.reduceat(reject, source.first))
    for other in (wide, short, long):
        t.point = np.r_[t.point, other.point + t.point[-1] + 1]
        t.cam = np.r_[t.cam, other.cam]
        t.ray = np.vstack([t.ray, other.ray])
    t.index()
    return t


def fused():
    t = combined()
    c, r = initial()
    ref = c.copy()
    p = t.triangulate(c, r)
    for scale in [30, 15, 8, 5, 3, 2, 2, 2]:
        dist = np.linalg.norm(p - c[t.cam[t.first]], axis=1)
        keep = (dist > 2) & (dist < 90) & (np.maximum.reduceat(t.residual(c, r, p), t.first) < scale * 5)
        t.keep(keep)
        p = p[keep]
        adjust(t, c, r, p, scale, (ref, 0.08 if scale > 4 else 0.3))

    survey = Survey()
    for radius in [0.65] * 5 + [0.35] * 4 + [0.18] * 4 + [0.09] * 5 + [0.05] * 6:
        adjust(t, c, r, p, 1.6, (ref, 0.5), survey.tie(radius, 12 / radius**2))
    # Freeze the association pose before the final wall adjustment. Every
    # candidate, including published poses, gets scored on those same planes.
    np.savez(WORK / 'association.npz', c=c, r=r)
    t = combined()
    p = t.triangulate(c, r)
    d = t.directions(r)
    t.keep(
        (np.maximum.reduceat(t.residual(c, r, p), t.first) < 8)
        & (np.linalg.norm(d[t.first] - d[t.last], axis=1) > 0.3)
    )
    polish(t, c, r, survey)
    sigma = local_scatter(t, c, r, survey)
    poses = {i: pose_record(c[n], r[n], 'pano', sigma[n]) for n, i in enumerate(IDS)}
    save('cameras.json', poses)


def pair_targets(n):
    # Build a separate index per panorama. A repeated descriptor from
    # another camera should support the match, not suppress its ratio.
    c, _r = published()
    cv2.setRNGSeed(n)
    _xy, desc = load_features(IDS[n])
    index = cv2.flann_Index(desc, {'algorithm': 1, 'trees': 4})
    for i in targets():
        where, _rotation = world.mapillary_camera(META[i], META[i]['computed_altitude'])
        delta = c[n] - where
        if abs(delta[2]) > 20 or abs(delta[0]) > 45:
            continue
        dest = WORK / f'pair{i}_{n}.npy'
        if dest.exists():
            continue
        des = load_features(i)[1]
        ids, d = index.knnSearch(des, 2, params={'checks': 64})
        k = np.flatnonzero(d[:, 0] < 0.84**2 * d[:, 1])
        np.save(dest, np.column_stack((k, ids[k, 0])))
    print(n, flush=True)


def pose_record(c, r, kind, sigma, **kw):
    return dict(centre=c.tolist(), R=r.tolist(), kind=kind, sigma_cm=float(sigma), **kw)


def perspective(i, c, r, ground):
    a = META[i]
    f, k1, k2 = a['camera_parameters']
    w, h = a['width'], a['height']
    K = np.array([[f * w, 0, (w - 1) / 2], [0, f * w, (h - 1) / 2], [0, 0, 1.0]])
    dist = np.array([k1, k2, 0.0, 0.0, 0.0])
    where, rotation = world.mapillary_camera(a, a['computed_altitude'])
    pixels = np.load(WORK / f'{i}.npz')['xy'].astype(float)
    obs = []
    for cam in range(len(IDS)):
        path = WORK / f'pair{i}_{cam}.npy'
        if path.exists():
            k, j = np.load(path).T
            xy = np.load(WORK / f'{IDS[cam]}.npz')['xy'][j]
            u, v = ((xy + 0.5 - [W / 2, W / 4]) / F).T
            d = np.column_stack((np.sin(u) * np.cos(v), np.sin(v), np.cos(u) * np.cos(v))) @ r[cam]
            obs.append((k, cam, d))
    if len(obs) < 2:
        return
    # For each perspective keypoint, find a wide consistent pair among
    # the matched panorama rays. Only those two rays set its 3D location.
    best = np.zeros(len(pixels))
    points = np.zeros((len(pixels), 3))
    for j, (ka, na, da) in enumerate(obs):
        for kb, nb, db in obs[j + 1 :]:
            k, ia, ib = np.intersect1d(ka, kb, assume_unique=True, return_indices=True)
            u, v = da[ia], db[ib]
            cos = dot(u, v)
            baseline = c[nb] - c[na]
            depth = (u @ baseline - cos * (v @ baseline)) / np.maximum(1 - cos**2, 1e-12)
            other = depth * cos - v @ baseline
            mid = (depth[:, None] * u + baseline + other[:, None] * v) / 2
            error = np.linalg.norm(mid - depth[:, None] * u, axis=1) * F / np.maximum(1, np.minimum(depth, other))
            score = (1 - cos) / (1 + (error / 2) ** 2)
            ok = (depth > 3) & (other > 3) & (depth < 95) & (cos < 0.999) & (error < 6) & (score > best[k])
            points[k[ok]] = mid[ok] + c[na] - where
            best[k[ok]] = score[ok]
    pts, xy = points[best > 0], pixels[best > 0]
    if len(pts) < 10:
        return
    cv2.setRNGSeed(1867)
    candidates = []
    for zoom in [0.8, 0.9, 1] if w == 1920 else [1]:
        dist[:2] = k1, k2
        K[0, 0] = K[1, 1] = f * w * zoom
        found, rv, t, inlier = cv2.solvePnPRansac(
            pts,
            xy,
            K,
            dist,
            iterationsCount=1500,
            reprojectionError=w * 0.005,
            confidence=0.999,
            flags=cv2.SOLVEPNP_AP3P,
        )
        if not found or len(inlier) < 10:
            continue

        def project(x):
            K[0, 0] = K[1, 1] = f * w * x[6]
            dist[:2] = x[7:]
            return cv2.projectPoints(pts, x[:3], x[3:6], K, dist)[0][:, 0]

        x = np.r_[rv.ravel(), t.ravel(), zoom, k1, k2]
        for limit in [0.008, 0.004]:
            mask = np.linalg.norm(project(x) - xy, axis=1) < w * limit

            def residual(v, mask=mask):
                prior = (v[6:] - [1, k1, k2]) / [0.05, 0.025, 0.01] * w * 0.001
                return np.r_[(project(v)[mask] - xy[mask]).ravel(), prior]

            x = least_squares(residual, x, loss='soft_l1', f_scale=w * 0.001).x
        R = world.rotation(x[:3])
        centre = where - R.T @ x[3:6]
        e = np.linalg.norm(project(x) - xy, axis=1)
        good = (e < w * 0.004) & (((pts @ R.T)[:, 2] + x[5]) > 0)
        count = int(good.sum())
        if (
            count < 10
            or np.linalg.norm(centre - where) > 12
            or np.linalg.norm(R - rotation) > 0.5
            or abs(x[6] - 1) > 0.32
        ):
            continue
        if not plausible_height(centre, ground):
            continue
        sigma = 100 * np.median(e[good] * np.linalg.norm(pts[good] + where - centre, axis=1)) / K[0, 0]
        pose = pose_record(
            centre,
            R,
            'perspective',
            sigma,
            K=K.tolist(),
            distortion=dist.tolist(),
            inliers=count,
            median_px=float(np.median(e[good])),
        )
        candidates.append((np.sum(1 / (1 + (e[good] / (w * 0.002)) ** 2)), pose))
    if candidates:
        return max(candidates, key=lambda x: x[0])[1]


def road():
    p, k = survey_returns()
    p = p[k == 2]
    return cKDTree(p[:, [0, 2]]), p[:, 1]


def plausible_height(centre, ground):
    # Weak matches confined to one distant facade can give tiny residuals
    # while lifting a street camera to the second floor.
    tree, y = ground
    d, index = tree.query(np.asarray(centre)[[0, 2]], 40)
    return d[0] > 0.8 or 0.5 < centre[1] - np.median(y[index]) < 3


def register(c, r):
    out = {}
    ground = road()
    with ThreadPoolExecutor(6) as pool:
        for i, pose in zip(targets(), pool.map(lambda i: perspective(i, c, r, ground), targets())):
            if pose is not None:
                out[i] = pose
            print(META[i]['make'], i, pose and (pose['inliers'], round(pose['median_px'], 2)), flush=True)
    save('cameras_heldout.json', out)


def flow(n):
    path = WORK / f'long{n}.npz'
    short = WORK / f'flow{n}.npz'
    if path.exists() and short.exists():
        return
    r = published()[1]
    rays = []
    triples = []
    for s in [-1, 1]:

        def image(j, s=s):
            return cv2.imread(str(WORK / f'pic{s}_{j}.jpg'), 0)

        def axes(j, s=s):
            return side_axes(s) @ r[j].T

        def xy(j, s=s):
            ray = np.load(WORK / f'side{s}_{j}.npz')['ray'] @ axes(j).T
            return SIDE_F * ray[:, :2] / ray[:, 2:] + SIDE_XY

        im = image(n)
        start = cv2.goodFeaturesToTrack(im, 900, 0.008, 25, blockSize=5)[:, 0]
        p = {n: start}
        valid = np.ones(len(start), bool)
        for j in (n - 1, n + 1):
            m = np.load(WORK / f'sidematches{min(n, j)}.npy')
            m = m[(m[:, 2] == max(n, j)) & ((m[:, 1] >= 10000) == (s == 1))]
            i, k = (m[:, [1, 3]] % 10000).T
            if j < n:
                i, k = k, i
            if len(i) < 5:
                valid[:] = False
                break
            a, b = xy(n)[i], xy(j)[k]
            near = cKDTree(a).query(start, 5)[1]
            guess = (start + np.median((b - a)[near], axis=1)).astype('f')
            other = image(j)
            opts = {'winSize': (25, 25), 'maxLevel': 3, 'flags': cv2.OPTFLOW_USE_INITIAL_FLOW}
            dest, ok, error = cv2.calcOpticalFlowPyrLK(im, other, start, guess, **opts)
            back, rev, _ = cv2.calcOpticalFlowPyrLK(other, im, dest, start.copy(), **opts)
            valid &= (
                (ok[:, 0] > 0)
                & (rev[:, 0] > 0)
                & (error[:, 0] < 14)
                & (np.linalg.norm(back - start, axis=1) < 0.6)
            )
            p[j] = dest

        def observations(span, p=p, valid=valid):
            return np.stack(
                [
                    unit(np.c_[p[j][valid] - SIDE_XY, np.full(valid.sum(), SIDE_F)] @ axes(j))
                    for j in range(n - span, n + span + 1)
                ],
                axis=1,
            )

        if valid.any():
            triples.append(observations(1))
        if n < 2 or n >= len(IDS) - 2:
            continue
        for j in (n - 2, n + 2):
            if not valid.any():
                break
            middle = p[(n + j) // 2]
            guess = 2 * middle - start
            other = image(j)
            dest, ok, error = cv2.calcOpticalFlowPyrLK(im, other, start, guess, **opts)
            back, rev, _ = cv2.calcOpticalFlowPyrLK(other, im, dest, start.copy(), **opts)
            valid &= (
                (ok[:, 0] > 0)
                & (rev[:, 0] > 0)
                & (error[:, 0] < 16)
                & (np.linalg.norm(back - start, axis=1) < 0.8)
            )
            p[j] = dest
        if valid.any():
            rays.append(observations(2))
    np.savez(short, ray=np.vstack(triples) if triples else np.zeros((0, 3, 3)))
    np.savez(path, ray=np.vstack(rays) if rays else np.zeros((0, 5, 3)))


def flow_tracks(span, name):
    extra, cams = [], []
    for n in range(span, len(IDS) - span):
        rays = np.load(WORK / f'{name}{n}.npz')['ray']
        extra.append(rays.reshape(-1, 3))
        cams.append(np.tile(np.arange(n - span, n + span + 1), len(rays)))
    ray = np.vstack(extra)
    count = 2 * span + 1
    np.savez(
        WORK / f'{name}test.npz',
        cam=np.concatenate(cams),
        point=np.repeat(np.arange(len(ray) // count), count),
        ray=ray,
    )


def polish(t, c, r, s):
    """Constrain actual ray intersections. Free bundle landmarks can slide
    toward the surface while the photos still triangulate in front of it."""
    ref = c.copy()
    r0 = r.copy()
    # Keep corrections small and smooth between shots. Metres, then radians.
    sd = np.array([0.05, 0.02, 0.08, 0.0008, 0.0015, 0.001])
    ds = np.array([0.009, 0.006, 0.018, 0.0006, 0.0008, 0.0006])
    d1 = np.kron(np.diff(np.eye(len(c)), axis=0), np.diag(1 / ds))
    P = np.diag(np.tile(1 / sd**2, len(c))) + d1.T @ d1
    for iteration in range(8):
        p = t.triangulate(c, r)
        d, n, e, sig, width = s.surfaces(p)
        ok = (
            (d < 0.75)
            & (sig < 0.055)
            & (abs(n[:, 1]) < 0.25)
            & (width > 0.08)
            & (p[:, 1] > np.interp(p[:, 2], c[:, 2], c[:, 1]) + 0.5)
            & (abs(n[:, 0]) > 0.5)
        )
        ray = t.directions(r)
        v = p[t.point] - c[t.cam]
        j = np.eye(3) - outer(ray)
        normal = mul(np.linalg.inv(t.total(j)), n)[t.point]
        # Differentiate sum (I-dd') (p-c) = 0 wrt cameras.
        a = mul(j, normal)
        b = np.cross(ray, normal * dot(ray, v)[:, None] + v * dot(ray, normal)[:, None])
        delta = Rotation.from_matrix(r.transpose(0, 2, 1) @ r0).as_rotvec()
        state = np.c_[c - ref, delta].ravel()
        sigma = 0.045 if iteration < 3 else 0.03
        weight = ok / (1 + (e / 0.25) ** 2) ** 0.5 / sigma**2
        mat = sparse.coo_matrix(
            (np.c_[a, b].ravel(), (np.repeat(t.point, 6), (t.cam[:, None] * 6 + np.arange(6)).ravel())),
            shape=(len(p), len(state)),
        ).tocsr()
        step = np.linalg.solve(
            P + (mat.T @ sparse.diags(weight) @ mat).toarray(), -mat.T @ (e * weight) - P @ state
        ).reshape(-1, 6)
        c += step[:, :3]
        r[:] = r @ Rotation.from_rotvec(-step[:, 3:]).as_matrix()
        print('training wall cm', iteration, np.percentile(abs(e[ok]) * 100, [50, 90]), flush=True)


def local_scatter(t, c, r, s):
    """68th percentile wall scatter in nearby training tracks. No GPS accuracy claim."""
    p = t.triangulate(c, r)
    d, n, e, sigma, width = s.surfaces(p)
    wall = (d < 0.75) & (sigma < 0.04) & (width > 0.08) & (abs(n[:, 1]) < 0.2)
    errors = []
    for centre in c:
        local = wall & (abs(p[:, 2] - centre[2]) < 15)
        errors.append(np.percentile(abs(e[local]) * 100, 68) if local.sum() >= 10 else 100.0)
    return errors


def save(name, poses):
    tmp = ROOT / (name + '.part')
    tmp.write_text(json.dumps(poses, allow_nan=False))
    tmp.replace(ROOT / name)


def solved():
    poses = json.loads((ROOT / 'cameras.json').read_text())
    return tuple(np.array([poses[i][field] for i in IDS]) for field in ('centre', 'R'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', choices=['targets', 'prepare', 'solve', 'register'])
    stage = parser.parse_args().stage
    if stage == 'targets':
        (ROOT / 'heldout').mkdir(exist_ok=True)
        (WORK / 'targets.txt').write_text(''.join(i + '\n' for i in targets()))
    if stage == 'prepare':
        skyline_samples()
        with ThreadPoolExecutor(4) as pool:
            list(pool.map(features, IDS))
            list(pool.map(sides, range(len(IDS))))
            list(pool.map(match, range(len(IDS) - 1)))
            list(pool.map(side_match, range(len(IDS) - 1)))
            list(pool.map(flow, range(1, len(IDS) - 1)))
        tracks()
        tracks('side')
        flow_tracks(1, 'flow')
        flow_tracks(2, 'long')
    if stage == 'solve':
        fused()
    if stage == 'register':
        c, r = solved()
        with ThreadPoolExecutor(5) as pool:
            list(pool.map(features, targets()))
            list(pool.map(pair_targets, range(len(IDS))))
        register(c, r)


if __name__ == '__main__':
    main()
