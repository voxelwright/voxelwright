"""Score the same unseen tracks and the same surveyed planes in all three solutions."""

import argparse
import json

import cv2
import numpy as np

import cameras as cam
import world
from cameras import IDS, ROOT, WORK, W, dot, mul, outer


def heldout():
    t = cam.Tracks('sidetest')
    _, flow = cam.separate_flow()
    t.point = np.r_[t.point, flow.point + len(t.first)]
    t.cam = np.r_[t.cam, flow.cam]
    t.ray = np.vstack((t.ray, flow.ray))
    t.index()
    # Reject gross descriptor mismatches with the published geometry only.
    # Repair steps at the boundaries between independent Mapillary clusters.
    c, r = cam.published()
    for n in cam.BREAKS:
        c[n:] += c[n - 1] + np.median(np.diff(c[n - 4 : n], axis=0), axis=0) - c[n]
    d = t.directions(r)
    parallax = np.linalg.norm(d[t.first] - d[t.last], axis=1)
    e = t.residual(c, r, t.triangulate(c, r))
    t.keep((np.maximum.reduceat(e, t.first) < 40) & (parallax > 0.25))
    return t


def reprojection(t, c, r):
    # Intersect just the first and last ray, then measure in native pixels.
    a, b = t.first, t.last
    d = t.directions(r)
    j = np.eye(3) - outer(d)
    p = mul(np.linalg.inv(j[a] + j[b]), mul(j[a], c[t.cam[a]]) + mul(j[b], c[t.cam[b]]))
    ix = np.r_[a, b]
    v = mul(r[t.cam[ix]], p[t.point[ix]] - c[t.cam[ix]])

    def uv(d):
        return np.stack(world.pano_pixel(d, W // 2, W), axis=1)

    diff = uv(v) - uv(t.ray[ix])
    diff[:, 0] = (diff[:, 0] + W / 2) % W - W / 2
    return np.linalg.norm(diff, axis=1)


def planes(t, c, r):
    p = t.triangulate(c, r)
    s = cam.Survey()
    d, n, e, sigma, width = s.surfaces(p)
    m = (d < 0.75) & (abs(n[:, 1]) < 0.2) & (width > 0.08) & (sigma < 0.04)
    m &= p[:, 1] > np.interp(p[:, 2], c[:, 2], c[:, 1]) + 1
    return m, n[m], dot(n[m], p[m]) - e[m], p[m, 2]


def stats(t, c, r, reference):
    m, n, h, _ = reference
    e = reprojection(t, c, r)
    p = t.triangulate(c, r)
    wall = abs(dot(n, p[m]) - h) * 100
    return e, wall


def pair(a):
    return np.percentile(a, [50, 90]).round(2).tolist()


def overlays(c, r):
    """Native panorama pixels, cropped to each facade. No reprojection or resizing of the photo."""
    dest = ROOT / 'overlays'
    dest.mkdir(exist_ok=True)
    survey = cam.Survey()
    for frame, side in [(51, 1), (60, -1), (67, 1), (100, -1), (97, 1), (104, -1)]:
        centre = c[frame]
        p = survey.points[survey.tree.query_ball_point(centre, 33)]
        d = p - centre
        radial = d @ cam.side_axes(side)[2]
        lo, hi = (13, 24) if side == 1 else (7, 16)
        d = d[(radial > lo) & (radial < hi) & (d[:, 1] > -2.3)]
        u, v = world.pano_pixel(d @ r[frame].T, W // 2, W)
        x0 = (1920 if side == 1 else 5760) - 640
        y0 = 660 if side == 1 else 350
        im = cv2.imread(str(ROOT / f'orig/{IDS[frame]}.jpg'))[y0 : y0 + 1600, x0 : x0 + 1280].copy()
        for x, y in np.rint(np.column_stack((u - x0, v - y0))).astype(int):
            if 0 <= x < 1280 and 0 <= y < 1600:
                cv2.circle(im, (x, y), 1, (0, 0, 255), -1)
        name = 'east' if side == 1 else 'west'
        path = dest / f'{name}-{frame}.png'
        if not cv2.imwrite(str(path), im):
            raise OSError(path)


def passes(a, limits):
    return bool(np.all(np.percentile(a, [50, 90]) <= limits))


def crosswalks(c, r):
    """Check longitudinal drift against road paint at the two marked intersections.

    Lidar intensity never enters the fit. Compare bright paint to ground reflectance
    on a grid of horizontal offsets. A broad maximum can also indicate shadows or
    changed markings, so these peaks are diagnostics, not pose corrections.
    """
    points, cls = world.lidar()
    with np.load(ROOT / 'lidar/wide.npz') as a:
        intensity = a['i']
    keep = (cls == 2) & (abs(points[:, 0] - np.interp(points[:, 2], c[:, 2], c[:, 0])) < 10)
    points, intensity = points[keep], intensity[keep]
    grid = np.arange(-10, 11) * 0.06
    for frame in [*range(62, 69), *range(111, 117)]:
        mask = abs(points[:, 2] - c[frame, 2]) < 10
        d = points[mask] - c[frame]
        u, v = world.pano_pixel(d @ r[frame].T, W // 2, W)
        # Exclude the roof and the vehicle ahead. Ignore dark asphalt.
        good = (v < 2750) & (abs(u - W / 2) > 700) & (abs(d[:, 0] - 0.084 * d[:, 2]) < 6.5)
        reflectance = intensity[mask][good].clip(24000, 41000)
        im = cv2.imread(str(ROOT / f'orig/{IDS[frame]}.jpg'), 0)
        score = np.empty((len(grid), len(grid)))
        for j, dx in enumerate(grid):
            for k, dz in enumerate(grid):
                u, v = world.pano_pixel((d[good] - [dx, 0, dz]) @ r[frame].T, W // 2, W)
                shade = cv2.remap(im, u.astype('f'), v.astype('f'), cv2.INTER_LINEAR).ravel()
                score[j, k] = np.corrcoef(shade.clip(110, 220), reflectance)[0, 1]
        dx, dz = grid[np.array(np.unravel_index(np.argmax(score), score.shape))]
        print(
            f'crosswalk {frame} correlation {score[10, 10]:.3f} to {score.max():.3f} at east {dx:+.2f} m south {dz:+.2f} m'
        )


def check_perspective():
    poses = json.loads((ROOT / 'cameras_heldout.json').read_text())
    expected = set(cam.targets())
    required = {i for i in expected if cam.META[i]['make'] == 'SONY'}
    if not required <= poses.keys() <= expected:
        raise ValueError('The perspective set must include all October SONY frames and only selected frames')
    ground = cam.road()
    for i, pose in poses.items():
        c = np.asarray(pose['centre'])
        r = np.asarray(pose['R'])
        k = np.asarray(pose['K'])
        distortion = np.asarray(pose['distortion'])
        if (
            pose['kind'] != 'perspective'
            or c.shape != (3,)
            or not np.isfinite(c).all()
            or not cam.plausible_height(c, ground)
            or r.shape != (3, 3)
            or not np.allclose(r @ r.T, np.eye(3), atol=1e-7)
            or not np.isclose(np.linalg.det(r), 1)
            or k.shape != (3, 3)
            or not np.isfinite(k).all()
            or min(k[0, 0], k[1, 1]) <= 0
            or distortion.shape != (5,)
            or not np.isfinite(distortion).all()
        ):
            raise ValueError(f'Invalid held-out camera {i}')
    for name, ids in [('SONY', required), ('iPhone', expected - required)]:
        errors = [poses[i]['median_px'] for i in ids if i in poses]
        if errors:
            print(
                name,
                len(errors),
                'of',
                len(ids),
                'registered, median inlier error',
                round(float(np.median(errors)), 2),
                'px',
            )


def check():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate', choices=['published', 'skyline', 'final'], default='final')
    parser.add_argument('--strict', action='store_true', help='Require both limits in every surveyed section')
    parser.add_argument('--crosswalks', action='store_true')
    parser.add_argument('--perspective', action='store_true')
    parser.add_argument('--overlays', action='store_true')
    args = parser.parse_args()
    t = heldout()
    with np.load(WORK / 'association.npz') as a:
        reference = planes(t, a['c'], a['r'])
    z = reference[-1]
    print(len(t.first), 'held-out tracks,', len(z), 'wall points. Each pair is median and p90.')
    report = {}
    for name, (c, r) in [('published', cam.published()), ('skyline', cam.initial()), ('final', cam.solved())]:
        if (
            c.shape != (136, 3)
            or r.shape != (136, 3, 3)
            or not np.isfinite(c).all()
            or not np.allclose(r @ r.transpose(0, 2, 1), np.eye(3), atol=1e-7)
            or not np.allclose(np.linalg.det(r), 1)
        ):
            raise ValueError(f'Invalid poses in {name}')
        e, w = stats(t, c, r, reference)
        overall = passes(e, [1.5, 4]) and passes(w, [5, 15])
        print(name, 'pixels', pair(e), 'wall cm', pair(w), 'overall', overall)
        sections = {}
        for start in range(70580, 71100, 20):
            m = (z >= start) & (z < start + 20)
            passed = bool(m.any()) and passes(w[m], [5, 15])
            sections[start] = {'count': int(m.sum()), 'cm': pair(w[m]) if m.any() else None, 'pass': passed}
        report[name] = {
            'tracks': len(t.first),
            'pixels': pair(e),
            'wall_cm': pair(w),
            'overall': overall,
            'sections': sections,
        }
    print('z start | count | published | skyline | final (cm) | pass')
    for z0, res in report['final']['sections'].items():
        print(z0, res['count'], *(m['sections'][z0]['cm'] for m in report.values()), res['pass'])
    (ROOT / 'camera-check.json').write_text(json.dumps(report, indent=2, allow_nan=False))
    if args.crosswalks:
        crosswalks(*cam.solved())
    if args.perspective:
        check_perspective()
    if args.overlays:
        overlays(*cam.solved())
    candidate = report[args.candidate]
    failed = [z for z, row in candidate['sections'].items() if not row['pass']]
    print(args.candidate, 'sections outside limits or empty', failed)
    return candidate['overall'] and (not args.strict or not failed)


if __name__ == '__main__':
    raise SystemExit(0 if check() else 1)
