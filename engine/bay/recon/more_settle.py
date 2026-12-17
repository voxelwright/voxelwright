"""Settle a perspective camera on the disparity of lidar patches against the fixed panoramic drive."""
import argparse
import datetime
import json
from functools import lru_cache
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial import cKDTree

import world
from more_masks import allowed
from more_views import fixed, ROOT


def returns():
    # Same half as learn/exp1/split. Use the fixed draw before filtering the survey.
    p, code = world.lidar()
    on = (code != 7) & (np.random.default_rng(1867).random(len(code)) < .5)
    across = p[:, 0] - 50978 - (p[:, 2] - 70829) * .086
    on &= (p[:, 2] > 70750) & (p[:, 2] < 71075) & (abs(across) < 24) & (p[:, 1] < 48)
    return p[on], code[on]


def surfaces(p, code):
    # Limit the survey to the two building lines. A roof just behind a cornice
    # can match the cornice in the picture, but gives a false displacement.
    across = p[:, 0] - 50978 - (p[:, 2]-70829)*.086
    on = (code == 1) & (abs(abs(across)-13) < 3.2)
    tree = cKDTree(p)
    ids = np.flatnonzero(on)
    d, near = tree.query(p[ids], 8)
    q = p[near] - p[ids, None]
    value, vec = np.linalg.eigh(q.transpose(0, 2, 1) @ q / q.shape[1])
    flat = (d[:, -1] < 1.3) & (value[:, 0] < .06**2) & (value[:, 1] > .06**2)
    good = ~flat | (abs(vec[:, 1, 0]) < .6)
    normals = np.where(flat[:, None], vec[:, :, 0], [1., 0., -.086])
    return p[ids[good]], normals[good], code[ids[good]]


def project(pose, p):
    q = (p - pose['centre']) @ np.asarray(pose['R']).T
    K = np.asarray(pose['K'])
    x = q[:, :2] / np.maximum(.1, q[:, 2:])
    s = np.sum(x*x, axis=1, keepdims=True)
    k, l = pose['distortion'][:2]
    return K[:2, 2] + K[0, 0] * x * (1 + s*(k + l*s)), q[:, 2]


def limit_r2(pose):
    """A negative radial coefficient can fold a ray outside the field back onto the picture."""
    k, l = pose['distortion'][:2]
    roots = np.roots([5*l, 3*k, 1])
    return min((r.real for r in roots if r.imag == 0 and r.real > 0), default=np.inf)


def monotone(pose, p, z):
    limit = limit_r2(pose)
    if np.isinf(limit):
        return z > 0
    return (z > 0) & (np.sum((p-pose['centre'])**2, 1) < z*z*(1 + limit))


def tangent(pose, p, normal):
    """World displacement on each tangent plane for one pixel across and down.

    Differentiate forward distortion at the known ray. Iterating undistortPoints from a pixel
    can converge to the wrong ray at the edges of a wide lens.
    """
    R = np.array(pose['R'])
    v = p - pose['centre']
    q = v @ R.T
    xy = q[:, :2] / q[:, 2:]
    r2 = (xy*xy).sum(1)
    k, l = pose['distortion'][:2]
    scale = 1 + r2*(k + l*r2)
    slope = 2*k + 4*l*r2
    outer = xy[:, :, None] * xy[:, None, :]
    inv = (np.eye(2) - outer * (slope / (scale + r2*slope))[:, None, None]) / scale[:, None, None]
    step = (inv @ R[:2]) * (q[:, 2] / pose['K'][0][0])[:, None, None]
    # Slide back along the viewing ray to remain in the tangent plane.
    a = (step * normal[:, None]).sum(2)
    b = (v * normal).sum(1)
    return step - (a / b[:, None])[:, :, None] * v[:, None]


@lru_cache(4)
def original(i):
    import cameras
    fixed()
    if i not in cameras.IDS:
        raise ValueError("unapproved panorama")
    return cv2.imread(str(ROOT / 'orig' / f'{i}.jpg'), 0)


def patches(image, xy, mat, radius):
    y, x = np.mgrid[-radius:radius+1, -radius:radius+1]
    uv = np.float32(xy[:, None] + np.stack([x.ravel(), y.ravel()], 1) @ mat)
    return cv2.remap(image, uv, None, cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP).reshape(len(xy), *x.shape)


def offset(a, b):
    m = cv2.matchTemplate(a, b, cv2.TM_CCOEFF_NORMED)
    y, x = np.unravel_index(m.argmax(), m.shape)
    if m[y, x] < .68 or min(x, y, len(m)-1-x, len(m)-1-y) < 1:
        return
    peak_score = m[y, x]
    m[max(0, y-3):y+4, max(0, x-3):x+4] -= 1
    if peak_score < m.max() + .055:
        return
    m[max(0, y-3):y+4, max(0, x-3):x+4] += 1

    def peak(l, c, r):
        return .5 * (l-r) / min(-1e-6, l+r-2*c)
    dx = peak(*m[y, x-1:x+2])
    dy = peak(*m[y-1:y+2, x])
    return np.array([x+dx, y+dy]) - len(m)//2, m[y, x]


def references(p, centre, c, by_angle, count=7):
    """Across the road, the best reference for a patch can be well down the street."""
    if not by_angle:
        for j in np.argsort(np.linalg.norm(c-centre, axis=1))[:5]:
            yield j, np.arange(len(p))
        return
    vec, rays = p-centre, p[:, None]-c
    d = np.linalg.norm(rays, axis=2)
    length = np.linalg.norm(vec, axis=1)[:, None]
    score = (rays*vec[:, None]).sum(2)/(length*d) - .035*abs(np.log(d/length))
    score[d > 65] = -2
    order = np.argsort(-score, axis=1)[:, :count]
    for j in np.unique(order):
        ix = np.flatnonzero((order == j).any(1) & (score[:, j] > .65))
        if len(ix) >= 6:
            yield j, ix


def correspondence(i, pose, surface, drive, by_angle=False, dense=False):
    import cameras
    if i not in allowed(ROOT):
        raise ValueError("unapproved image")
    img = cv2.imread(str(ROOT / 'orig_more' / f'{i}.jpg'), 0)
    h, w = img.shape
    by_angle = by_angle or dense
    if dense:
        scale, search, patch, spacing = w/2100, 36, 16, 4
    elif by_angle:
        scale, search, patch, spacing = w/1800, 36, 16, 7
    else:
        scale, search, patch, spacing = w/1600, 31, 14, 12
    c, r = drive
    p, normal, code = surface
    centre = np.array(pose['centre'])
    xy, z = project(pose, p)
    facing = abs(((p-centre)*normal).sum(1)) > (.14 if by_angle else .16)*z
    good = monotone(pose, p, z) & (z > 3) & (z < (58 if by_angle else 60)) & facing
    good &= np.minimum(xy, [w, h]-xy).min(1) > (search+4)*scale
    idx = np.flatnonzero(good)
    mask = cv2.imread(str(ROOT / 'masks_more' / f'{i}.png'), 0)
    if mask is None or mask.shape != img.shape:
        raise ValueError('need native-size exclusion mask')
    if by_angle:
        idx = idx[mask[tuple(xy[idx].astype(int).T[::-1])] == 0]
    # Avoid overweighting distant facades. One sample per picture tile.
    rng = np.random.default_rng(1867)
    rng.shuffle(idx)
    tile = np.floor(xy[idx] / (spacing*scale)).astype(int)
    idx = idx[np.unique(tile @ [1, 1000], return_index=True)[1]]
    if not by_angle:
        idx = idx[mask[tuple(xy[idx].astype(int).T[::-1])] == 0]
    xy, p, normal, code = xy[idx], p[idx], normal[idx], code[idx]
    if not len(p):
        return np.empty((0, 8))
    dp = tangent(pose, p, normal) * scale
    rows = []
    for j, ix in references(p, centre, c, by_angle, 11 if dense else 7):
        pano = original(cameras.IDS[j])
        rays = (p[ix, None] - c[j] + np.concatenate([np.zeros_like(dp[ix, :1]), dp[ix]], axis=1)) @ r[j].T
        uv = np.stack(world.pano_pixel(rays, *pano.shape), 2)
        mat = uv[:, 1:] - uv[:, :1]
        mat[..., 0] -= np.rint(mat[..., 0]/pano.shape[1])*pano.shape[1]
        valid = (np.linalg.norm(mat, axis=2).max(1) < 5) & (abs(np.linalg.det(mat)) > (.055 if by_angle else .065))
        for chunk in np.array_split(np.flatnonzero(valid), len(ix)//200+1):
            if not len(chunk):
                continue
            a = patches(img, xy[ix[chunk]], np.eye(2)*scale, search)
            b = patches(pano, uv[chunk, 0], mat[chunk], patch)
            for k, source, template in zip(ix[chunk], a, b):
                if template.std() < (9 if by_angle else 10):
                    continue
                hit = offset(source, template)
                if hit is not None:
                    delta, score = hit
                    rows.append([*p[k], *(xy[k]+scale*delta), score, code[k], j])
    return np.array(rows).reshape(-1, 8)


def adjust(pose, data):
    p, uv = data[:, :3], data[:, 3:5]
    f = pose['K'][0][0]
    # As in exp1/settle, restrict movement and turn. Fixed right camera, both image axes.
    firm = np.r_[.10, .05, .05, .006, .006, .006, .009, .015, .01]

    def moved(t):
        x = t * firm
        K = np.array(pose['K'])
        K[0, 0] = K[1, 1] = f * (1 + x[6])
        d = np.array(pose['distortion'])
        d[:2] += x[7:]
        return dict(pose, centre=(pose['centre'] + x[:3]).tolist(), R=(np.array(pose['R']) @ world.rotation(x[3:6])).tolist(),
                    K=K.tolist(), distortion=d.tolist())

    def residual(t):
        return (project(moved(t), p)[0] - uv) * (1200/f)

    def cost(t):
        e = residual(t)/1.5
        return np.r_[t, (np.sqrt(np.log1p(e**2))*np.sign(e)).ravel()*min(1, np.sqrt(120/len(p)))]

    t = least_squares(cost, np.zeros(9), max_nfev=40).x
    return moved(t), t*firm


def consistent(pose, data, triple=False):
    """One measurement per return, requiring two distinct fixed cameras to agree on where it lands."""
    if not len(data):
        return data
    scale = 1200 / pose['K'][0][0]
    _, group = np.unique(data[:, :3], axis=0, return_inverse=True)
    u = np.c_[group*10, data[:, 3:5]*scale]
    d, idx = cKDTree(u).query(u, 3 if triple else 2)
    a = np.flatnonzero(d[:, -1] < 2.5)
    different = np.diff(np.sort(data[idx[a], 7], axis=1), axis=1) > 0
    a = a[different.all(axis=1)]
    order = np.lexsort((d[a, -1], group[a]))
    take = a[order[np.unique(group[a[order]], return_index=True)[1]]]
    if triple:
        # With more references, require a third witness before averaging the closest pair.
        return consistent(pose, data[idx[take]].reshape(-1, data.shape[1]))
    result = data[take].copy()
    result[:, 3:5] = data[idx[take], 3:5].mean(axis=1)
    return result


def sensitivity(pose, p, pixels):
    """Linearized centre sensitivity, in cm. Small reprojection error alone can hide a weak depth baseline.

    Perturb observations at the measured pixel scale. Allow 1% focal and small radial coefficient
    changes, without a pose prior. This diagnoses conditioning, not surveying accuracy.
    """
    if len(p) < 6:
        return np.inf
    R, K = np.array(pose['R']), np.asarray(pose['K'])
    _, j = cv2.projectPoints(p-pose['centre'], cv2.Rodrigues(R)[0], np.zeros(3), K, np.asarray(pose['distortion']))
    # Rotation about the camera centre, translation in camera axes, relative focal length, k1 and k2.
    a = np.c_[j[:, :6], (j[:, 6]+j[:, 7])*K[0, 0], j[:, 10:12]] / max(1., pixels)
    a = np.vstack([a, np.diag([0]*6 + [100, 40, 100])])
    _, singular, v = np.linalg.svd(a, full_matrices=False)
    if singular[-1] < 1e-9:
        return np.inf
    return float(100*np.linalg.norm(v[:, 3:6] / singular[:, None]))


def accepted(p):
    return (p['sensitivity_cm'] <= 20 and p['cells'] >= 15 and p['checks'] >= 10
            and p['inliers'] >= 22 and p['fraction'] >= .70
            and p['sigma_cm'] <= 6 and p['p90_cm'] <= 20 and p['sigma_cm'] <= p['raw_cm'] + .5
            and p['moved_cm'] <= 20 and p['turned_deg'] <= .6)


def check(pose, data, triple=False):
    data = consistent(pose, data, triple)
    p = data[:, :3]
    uv, z = project(pose, p)
    if not monotone(pose, p, z).all():
        return
    before = np.linalg.norm(uv - data[:, 3:5], axis=1)
    # Entire metre boxes together. A patch seen by both panoramas can only belong to one side.
    test = np.floor(p).astype(int) @ [13, 7, 17] % 3 == 0
    if min(test.sum(), (~test).sum()) < 8:
        return
    new, move = adjust(pose, data[~test])
    uv, z = project(new, p)
    if not monotone(new, p, z).all():
        return
    after = np.linalg.norm(uv - data[:, 3:5], axis=1)
    scale = np.linalg.norm(p-new['centre'], axis=1)*100/new['K'][0][0]
    e = scale*after
    good = e < 10
    pixels = float(np.median(after[test]))
    return dict(new, sensitivity_cm=sensitivity(new, p[good], pixels), inliers=int(good.sum()),
                median_px=pixels, sigma_cm=float(np.median(e[test])),
                p90_cm=float(np.percentile(e[test], 90)), raw_cm=float(np.median((scale*before)[test])),
                moved_cm=float(np.linalg.norm(move[:3])*100), turned_deg=float(np.degrees(np.linalg.norm(move[3:6]))),
                checks=int(test.sum()), cells=len(np.unique(np.floor(p[good]), axis=0)),
                wall=int(((data[:, 6] != 2) & good).sum()), fraction=float(good[test].mean()))


def main(src, folder, ids, by_angle=False, dense=False):
    poses = json.loads(src.read_text())
    meta = allowed(ROOT)
    if not set(ids) <= poses.keys() <= meta.keys():
        raise ValueError('unapproved image')
    drive = fixed()
    surface = surfaces(*returns())
    folder.mkdir(exist_ok=True)
    out = {}
    for i, pose in poses.items():
        if ids and i not in ids:
            continue
        data = correspondence(i, pose, surface, drive, by_angle, dense)
        result = check(pose, data, dense)
        if result and accepted(result):
            result['date'] = datetime.datetime.fromtimestamp(meta[i]['captured_at']/1000, datetime.UTC).date().isoformat()
            limit = limit_r2(result)
            if np.isfinite(limit):
                result['max_r2'] = float(limit)
            out[i] = result
        print(i, len(data), 'kept' if i in out else 'dropped', flush=True)
    dest = folder / 'poses.json'
    temp = dest.with_suffix('.part')
    temp.write_text(json.dumps(out, allow_nan=False))
    temp.replace(dest)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('src', type=Path)
    parser.add_argument('folder', type=Path)
    parser.add_argument('ids', nargs='*')
    parser.add_argument('--by-angle', action='store_true', help='match panoramas by local viewing direction')
    parser.add_argument('--dense', action='store_true', help='sample more by angle and require three witnesses')
    main(**vars(parser.parse_intermixed_args()))
