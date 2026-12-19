# The front door's own outline, read off the car's paint (#1849): the dark shut lines down both edges and along the
# sill, and the window frame round the side glass. interior.py writes it as `entry.profile`, and the packer
# (husk-bindings.mjs `doorPlanes`) then cuts paint, frame and glass along it in place of a plain rectangle.
#
# Cabin frame: mm, x forward, y up. Both sides of the car are read, and they have to agree.
import numpy as np

STEP = 4.0               # mm between samples
SHOULDER = 20.0          # a shut line is darker than the paint this far to either side of it
DIP = 7.0                # by at least this many levels of 255
FRAME = 24.0             # the window frame round the glass
AGREE_MM = 14.0          # how far apart the two sides' lines may be


def light_of(scene, tri, uv, colour, x, y):
    """(2, len(y), len(x)) brightness of the paint seen square to each side, NaN where there is no car."""
    import open3d as o3d
    out = []
    for side in (-1, 1):
        X, Y = np.meshgrid(x, y); zero = X * 0
        hit = scene.cast_rays(o3d.core.Tensor(np.stack([X, Y, zero + side * 1800, zero, zero, zero - side], -1).astype(np.float32)))
        ids = hit['primitive_ids'].numpy(); w = hit['primitive_uvs'].numpy(); face = uv[tri[np.minimum(ids, len(tri) - 1)]]
        st = face[..., 0, :] + ((face[..., 1:, :] - face[..., :1, :]) * w[..., None]).sum(-2)
        px = ((st % 1) * [colour.shape[1], colour.shape[0]]).astype(int)
        v = colour[px[..., 1], px[..., 0], :3].mean(-1).astype(float); v[ids >= len(tri)] = np.nan
        out.append(v)
    return np.stack(out)


def dips(light, axis):
    """How much darker each sample is than the paint to both sides of it along `axis`."""
    k = int(SHOULDER / STEP); v = np.moveaxis(light, axis, -1); d = np.zeros_like(v)
    d[..., k:-k] = np.minimum(v[..., :-2 * k], v[..., 2 * k:]) - v[..., k:-k]
    return np.moveaxis(np.nan_to_num(d, nan=0.0), -1, axis)


def follow(score, start, reach):
    """The best connected line through `score` (rows, columns): one column a row, moving at most 2 a row, near `start`."""
    n, m = score.shape; col = np.arange(m)
    gain = np.minimum(score, 40.0) - .02 * np.maximum(0, np.abs(col - start) - reach) ** 2
    best = gain[0].copy(); back = np.zeros((n, m), int)
    for i in range(1, n):
        shifted = np.stack([np.r_[np.full(max(s, 0), -1e9), best[max(-s, 0):m - max(s, 0)], np.full(max(-s, 0), -1e9)] - 1.5 * abs(s) for s in (-2, -1, 0, 1, 2)])
        pick = shifted.argmax(0); back[i] = col - (pick - 2); best = shifted.max(0) + gain[i]
    line = np.empty(n, int); line[-1] = best.argmax()
    for i in range(n - 1, 0, -1): line[i - 1] = back[i, line[i]]
    return line


def edge(light, x, seam):
    """One vertical shut line on both sides: (x by row, the share of rows where both sides show it), or None."""
    lo = np.searchsorted(x, seam - 110); hi = np.searchsorted(x, seam + 110); d = dips(light, 2)[:, :, lo:hi]
    lines = [follow(one, (seam - x[lo]) / STEP, 12) for one in d]
    seen = np.stack([np.take_along_axis(one, line[:, None], 1)[:, 0] >= DIP for one, line in zip(d, lines)])
    xs = np.stack([x[lo:hi][line] for line in lines]); close = np.abs(xs[0] - xs[1]) <= AGREE_MM
    good = seen.all(0) & close
    return (xs.mean(0), good, float(good.mean())) if good.sum() >= 8 else (None, good, float(good.mean()))


def sill(light, y, x, rear, front, min_y=0.0):
    """The height of the shut line along the sill, or None: it has to run across most of the door on both sides."""
    a, b = np.searchsorted(x, rear + .15 * (front - rear)), np.searchsorted(x, rear + .8 * (front - rear))
    d = dips(light, 1)[:, :, a:b]; k = 2
    # The line may climb a little along the door, so a column counts within 8 mm of the row.
    wide = np.stack([d[:, max(0, i - k):i + k + 1].max(1) for i in range(d.shape[1])], 1)
    share = (wide >= DIP).mean(2).min(0)
    valid = y >= min_y
    on = np.flatnonzero(valid & (share >= .6))
    if not len(on): return None, float(share[valid].max()) if valid.any() else 0.0
    # The door's foot is the highest such line. The ones under it are the sill's own edges.
    run = on[on > on[-1] - 6]; i = int(run[share[run].argmax()])
    return float(y[i]), float(share[i])


def underbody_ceiling(P, tri, rear, front, half_w, belt_y):
    """Height (mm) above any inboard downward-facing underbody floor inside the door span, or 0.0."""
    v = P[tri]
    mid = v.mean(1)
    fn = np.cross(v[:, 1] - v[:, 0], v[:, 2] - v[:, 0])
    area = np.linalg.norm(fn, axis=1) * 0.5
    ny = fn[:, 1] / np.maximum(np.linalg.norm(fn, axis=1), 1e-9)
    inb = (
        (ny < -0.6)
        & (mid[:, 0] >= rear) & (mid[:, 0] <= front)
        & (np.abs(mid[:, 2]) >= 0.60 * half_w) & (np.abs(mid[:, 2]) < 0.90 * half_w)
        & (mid[:, 1] < 0.5 * belt_y)
    )
    if float(area[inb].sum()) < 2500.0:
        return 0.0
    ys = mid[inb, 1]; ws = area[inb]
    order = np.argsort(ys); c = np.cumsum(ws[order])
    return float(ys[order[min(np.searchsorted(c, 0.95 * c[-1]), len(order) - 1)]]) + 10.0


def skirt_ceiling(scene, P, tri, rear, front, body_floor):
    """Top height (mm) of a protruding lower rocker skirt that steps inward across an upward shelf, or 0.0."""
    import open3d as o3d
    ys = np.arange(0.0, max(body_floor + 80.0, 140.0), 8.0)
    if len(ys) < 6:
        return 0.0
    xs = np.linspace(rear + 0.15 * (front - rear), rear + 0.80 * (front - rear), 16)
    X, Y = np.meshgrid(xs, ys)
    fn = np.cross(P[tri[:, 1]] - P[tri[:, 0]], P[tri[:, 2]] - P[tri[:, 0]])
    fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-9)
    top = 0.0
    for side in (-1, 1):
        hit = scene.cast_rays(o3d.core.Tensor(np.stack([X, Y, X * 0 + side * 1800, X * 0, X * 0, X * 0 - side], -1).astype(np.float32)))
        ids = hit['primitive_ids'].numpy(); t = hit['t_hit'].numpy()
        valid = (ids < len(tri)) & np.isfinite(t)
        z = np.where(valid, 1800.0 - t, np.nan)
        ny = np.where(valid, fn[np.minimum(ids, len(tri) - 1), 1], np.nan)
        z_med = np.array([np.nanmedian(r) if np.isfinite(r).any() else np.nan for r in z])
        ny_med = np.array([np.nanmedian(r) if np.isfinite(r).any() else np.nan for r in ny])
        for i in range(len(ys) - 2):
            if not (np.isfinite(ny_med[i]) and ny_med[i] > 0.35 and np.isfinite(z_med[i])):
                continue
            below = z_med[:i + 1]; below = below[np.isfinite(below)]
            above = z_med[i + 1:min(len(ys), i + 9)]; above = above[np.isfinite(above)]
            if len(below) and len(above) and float(below.max()) >= float(above.min()) + 12.0:
                top = max(top, float(ys[i]))
    return top


def mirror_front(scene, heights, xs, belt, rear, front):
    """The forward end of whatever stands 30 mm outside the door's skin at each height (NaN where nothing does)."""
    import open3d as o3d
    def out(y):
        X, Y = np.meshgrid(xs, y); z = []
        for side in (-1, 1):
            hit = scene.cast_rays(o3d.core.Tensor(np.stack([X, Y, X * 0 + side * 1800, X * 0, X * 0, X * 0 - side], -1).astype(np.float32)))
            z.append(1800 - hit['t_hit'].numpy())
        return np.stack(z)
    door = (xs > rear + 100) & (xs < front - 100); skin = np.median(out(np.array([belt - 70.0]))[:, 0, door])
    proud = (out(heights) > skin + 30) & (xs > rear) & (xs < front + 60); ends = []
    for row in proud.any(0): ends.append(xs[np.flatnonzero(row)[-1]] + 14 if row.any() else np.nan)
    # A height between two samples can hold the housing's corner.
    e = np.array(ends); pad = np.pad(e, 1, constant_values=np.nan)
    return np.fmax(np.fmax(pad[:-2], pad[1:-1]), pad[2:])


def simplify(rows, tol):
    """Fewest rows that keep every [height, rear, front] within `tol` mm of the straight runs between them."""
    rows = np.asarray(rows, float); keep = [0, len(rows) - 1]
    while True:
        keep.sort(); fit = np.stack([np.interp(rows[:, 0], rows[keep, 0], rows[keep, k]) for k in (1, 2)], 1)
        off = np.abs(fit - rows[:, 1:]).max(1); i = int(off.argmax())
        if off[i] <= tol or len(keep) >= 9: return rows[keep]
        keep.append(i)


def read(scene, P, tri, uv, colour, panes, m, rear, front, floor, body_floor=None):
    """(profile rows [height, rear, front] rising, report). Profile None, with the reason, when the paint does not say."""
    import open3d as o3d
    belt, top = m['belt_y'], m['side_top_y']; x = np.arange(rear - 400, front + 400, STEP)
    low = np.arange(max(8.0, floor - 190), belt - 40, STEP); light = light_of(scene, tri, uv, colour, x, low)
    rep = {}
    ends = []
    # Under this the sill's own lines cross the door's, and over it the mirror's foot and the window trim do.
    body = (low > floor + 60) & (low < belt - 75)
    for name, seam in (('rear', rear), ('front', front)):
        line, good, share = edge(light[:, body], x, seam); rep[name + '_seen'] = round(share, 2)
        if line is None or share < .55: return None, dict(rep, why=f'the {name} shut line shows on {share:.0%} of its height on both sides')
        h = low[body]; smooth = np.interp(h, h[good], line[good])
        k = 5; pad = np.pad(smooth, k, mode='edge'); ends.append(np.array([np.median(pad[i:i + 2 * k + 1]) for i in range(len(h))]))
    h = low[body]
    floor_min = float(body_floor) if body_floor is not None else 0.0
    min_sill = max(
        floor_min,
        underbody_ceiling(P, tri, rear, front, m['half_w_belt'], belt),
        skirt_ceiling(scene, P, tri, rear, front, floor_min),
    )
    rep['sill_floor_mm'] = round(min_sill, 1)
    foot, share = sill(light[:, low < floor + 110], low[low < floor + 110], x, rear, front, min_y=min_sill); rep['sill_seen'] = round(share, 2)
    rows = [[float(v), float(a), float(b)] for v, a, b in zip(h, *ends)]
    bottom = foot if foot is not None else max(floor + 73, min_sill)
    if bottom < h[0]:
        a, b = np.polyfit(h[:30], ends[0][:30], 1), np.polyfit(h[:30], ends[1][:30], 1)
        rows.insert(0, [bottom, float(np.polyval(a, bottom)), float(np.polyval(b, bottom))])
    elif bottom > h[0]:
        rows = [[bottom, float(np.interp(bottom, h, ends[0])), float(np.interp(bottom, h, ends[1]))]] + [r for r in rows if r[0] > bottom + 1e-6]
    rows = [r for r in rows if r[0] >= bottom]
    # Over the belt: the frame round the front window. Where the next window is known the line runs up mid pillar.
    # The windscreen shows past the pillar from the side, so only glass that faces across the car counts.
    nrm = np.cross(P[tri[:, 1]] - P[tri[:, 0]], P[tri[:, 2]] - P[tri[:, 0]]); nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)
    panes = panes & (np.abs(nrm[:, 2]) > .7)
    hs = np.arange(belt + 30, top - 4, 12.0); seen = []
    for side in (-1, 1):
        X, Y = np.meshgrid(np.arange(rear - 400, front + 250, 8.0), hs)
        hit = scene.cast_rays(o3d.core.Tensor(np.stack([X, Y, X * 0 + side * 1800, X * 0, X * 0, X * 0 - side], -1).astype(np.float32)))
        ids = hit['primitive_ids'].numpy(); seen.append(panes[np.minimum(ids, len(panes) - 1)] & (ids < len(panes)))
    xs = np.arange(rear - 400, front + 250, 8.0); upper = []
    for i, v in enumerate(hs):
        got = []
        for glass in seen:
            e = np.flatnonzero(np.diff(np.r_[0, glass[i].astype(int), 0])); runs = [(xs[a], xs[b - 1]) for a, b in zip(e[::2], e[1::2]) if b - a >= 4]
            ours = [r for r in runs if r[1] > rear + 60 and r[0] < front]
            if not ours: continue
            behind = [r for r in runs if r[1] < ours[0][0] - 20]
            back = (behind[-1][1] + ours[0][0]) / 2 if behind and ours[0][0] - behind[-1][1] < 260 else ours[0][0] - FRAME
            got.append((back, ours[-1][1] + FRAME))
        if len(got) == 2 and all(abs(a - b) < 40 for a, b in zip(*got)): upper.append([float(v), *np.mean(got, 0)])
    if len(upper) < 4: return None, dict(rep, why='the front window frame is not the same on both sides')
    # The frame runs straight from the shut line at the belt over the glass's front corners, so a mirror's foot or a
    # blanked corner ahead of the glass stays part of the door.
    u = np.array(upper); corner = np.vstack([[h[-1], 0, ends[1][-1]], u])
    for i in range(1, len(corner)):
        slope = (corner[i:, 2] - corner[i - 1, 2]) / (corner[i:, 0] - corner[i - 1, 0])
        u[i - 1, 2] = corner[i, 2] = max(corner[i, 2], corner[i - 1, 2] + slope.max() * (corner[i, 0] - corner[i - 1, 0]))
    u[:, 2] = np.minimum(np.minimum.accumulate(u[:, 2]), ends[1][-1] + 10)
    # The mirror stands outside the skin and hangs on the door. Where its housing reaches past the frame, the line goes
    # round it, or its front edge would stay behind in the air as the door opens.
    reach = mirror_front(scene, u[:, 0], xs, belt, rear, front); over = np.nan_to_num(reach - u[:, 2], nan=0.0).max()
    rep['mirror_past_frame_mm'] = round(float(max(over, 0)), 1)
    if over > 110: return None, dict(rep, why=f'the mirror reaches {over:.0f} mm past the window frame')
    u[:, 2] = np.fmax(u[:, 2], reach)
    u[:, 1] = np.clip(u[:, 1], ends[0][-1] - 130, None)
    u = np.vstack([u, [top + FRAME * .75, u[-1, 1], u[-1, 2]]])
    rows = [r for r in rows if r[0] < u[0, 0] - 10] + u.tolist()
    out = simplify(rows, 7.0)
    if over > 0:                            # keep clear of the housing between the kept rows too
        held = np.interp(out[:, 0], u[:len(reach), 0], np.nan_to_num(reach, nan=-1e9), left=-1e9, right=-1e9); out[:, 2] = np.maximum(out[:, 2], held)
    if (out[:, 2] - out[:, 1]).min() < 120 or (np.diff(out[:, 0]) < 4).any(): return None, dict(rep, why='the outline folds over itself')
    return [[round(float(v), 1) for v in r] for r in out], dict(rep, why='read off the paint', sill_mm=None if foot is None else round(foot, 1), rows=len(out))
