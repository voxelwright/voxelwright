# Wheel wells of a car body measured on its own mesh (x long, y up, z across; mm at CAR_MM length).
#   python -I wells.py <tag> <body.glb>   -> wells/<tag>.json, wells/<tag>-*.png
# Side view: orthographic rays from outside along -z (or +z) at 2 mm pitch over the lower body; first-hit outboard
# position o (mm) and hit normal per pixel. Arch: per x column the lowest "outer" pixel (o within 50 mm of the side's
# 95th-percentile o) traces the arch lip; a Kasa circle fit on the raised part gives centre and radius. Lip plane:
# median o on the ring r in [R+5, R+40] mm above the centre. Usable depth: lip - o inside the arch (miss = open).
# Tyre (225 wide, R 363.6): outer face 15 mm inside the lip plane, top 70 mm under the arch top. Per pixel in the tyre's
# disc, everything beyond the first hit counts as body: intrusion = 240 - max(depth, 15) mm when depth < 240.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from scipy import ndimage as ndi
from PIL import Image, ImageDraw
import glbio
HERE = os.getcwd()  # classes/, envelope/ and wells/ go in the working folder (the assembler runs each node there)
TR, TW, INSET, GAP, PITCH = 363.6, 225.0, 15.0, 70.0, 2.0

def arch_run(yb, sill, rise=40.0, tol=20.0):
    """Indices of one arch's lip in a per-column trace yb (mm, lowest outer skin per column, NaN where none): the longest contiguous run
    raised more than `rise` over the sill, then cut to the single hump about its top. The lip falls from the arch top to both sides; a
    column where the trace rises again (by more than `tol` over the lowest point so far; a flare's own ripple stays under it) walking outward is past the arch. Without the cut, a bumper or valance corner
    standing higher than sill + rise next to the arch joined the run and pulled the circle fit (the Rove SUV's rear: R 469 not ~420, centre
    69 mm low, 37 mm rearward; the four tyre bottoms then could not share one plane, #1002)."""
    sel = yb > sill + rise
    idx = np.where(sel)[0]
    if not len(idx): return None  # no column stands `rise` over the sill: no arch on this end (the caller says so)
    runs = np.split(idx, np.where(np.diff(idx) > 3)[0] + 1); run = max(runs, key=len)
    y = yb[run]; top = np.where(y >= np.nanmax(y) - 4.0)[0]; a = b = int(round((top[0] + top[-1]) / 2))  # middle of the top plateau
    lo = hi = y[a]
    while a > 0 and y[a - 1] <= lo + tol: a -= 1; lo = min(lo, y[a])
    while b < len(y) - 1 and y[b + 1] <= hi + tol: b += 1; hi = min(hi, y[b])
    # A lower bumper or valance shelf that sits above sill + rise without rising back up
    # stays nearly flat for tens of millimetres once the arch leg has fallen below mid-height.
    # Trim that flat tail so it cannot pull the circle fit wide and low (cf. #1002, #1970).
    top_y = float(np.nanmax(y[a:b + 1]))
    mid = int(round((top[0] + top[-1]) / 2))
    half_y = sill + 0.45 * (top_y - sill)
    win = int(round(60.0 / PITCH))  # 60 mm window along x
    for i in range(mid - 1, a - 1, -1):
        if y[i] < half_y and i - win >= a:
            sl = y[i - win:i]
            if np.isfinite(sl).any() and (y[i] - float(np.nanmin(sl))) < 15.0:
                a = i
                break
    for i in range(mid + 1, b + 1):
        if y[i] < half_y and i + win <= b:
            sl = y[i + 1:i + win + 1]
            if np.isfinite(sl).any() and (y[i] - float(np.nanmin(sl))) < 15.0:
                b = i
                break
    return run[a:b + 1]


STEP_MM = 25.0  # a jump in outboard position between neighbouring pixels (2 mm apart) beyond this is a depth step, not a surface
MIN_ARCH_MM = 450.0  # a lip run narrower than this is a fender corner or a mirror underside, not an arch (the smallest real arch, R 265 mm, spans 500 mm at 40 mm of rise)


def continuous_skin(o, step=STEP_MM):
    """Boolean mask of the largest connected piece of the side view's hit pixels that no depth step cuts (`o`: outboard mm per pixel, -inf where the ray missed)."""
    hit = np.isfinite(o); f = np.where(hit, o, 0.0)
    cut = np.zeros(o.shape, bool)
    for ax in (0, 1):
        d = np.abs(np.diff(f, axis=ax)) > step
        a = [slice(None)] * 2; b = [slice(None)] * 2; a[ax] = slice(0, -1); b[ax] = slice(1, None)
        cut[tuple(a)] |= d; cut[tuple(b)] |= d
    lab, n = ndi.label(hit & ~cut)
    if not n: return np.zeros(o.shape, bool)
    return lab == (np.argmax(np.bincount(lab.ravel())[1:]) + 1)


def find_arch(outer, cols, xg, yg):
    """(trace, sill, run) of the arch of one end of one side, or None when this reading of the outer skin shows no arch: the trace `yb` is the
    lowest outer pixel of each column, `run` is `arch_run`'s hump and must span `MIN_ARCH_MM` of x."""
    yb = np.array([yg[np.argmax(outer[:, c])] if outer[:, c].any() else np.nan for c in cols])
    if np.isnan(yb).all(): return None
    sill = np.nanpercentile(yb, 10)
    run = arch_run(yb, sill)
    if run is None or np.ptp(xg[cols][run]) < MIN_ARCH_MM: return None
    return yb, sill, run


def main(tag, path, body=None):
    if body is None:
        m = glbio.read(path, want_image=False)
        scale = float(os.environ['CAR_MM']) / np.ptp(m['pos'][:, 0])
        P = (m['pos'] - (m['pos'].min(0) + m['pos'].max(0)) / 2) * scale
        faces = m['idx']
        s = o3d.t.geometry.RaycastingScene()
        s.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(faces.astype(np.uint32)))
    else:
        P, faces, s = body.P.copy(), body.I, body.scn
    # Keep the acceleration structure in the registered photograph frame.
    # Arch measurements are relative to the lowest point of the car.
    bottom = P[:, 1].min()
    P[:, 1] -= bottom
    # front: the end whose last 12% of length stands lower (bonnet) than the other's (roof/hatch)
    xs = P[:, 0]; top = lambda sel: P[sel, 1].max()
    neg, pos = top(xs < xs.min() + 0.12 * float(os.environ['CAR_MM'])), top(xs > xs.max() - 0.12 * float(os.environ['CAR_MM']))
    front_sign = -1 if neg < pos else 1
    H = P[:, 1].max(); xg = np.arange(-2300, 2300, PITCH); yg = np.arange(0, 0.62 * H, PITCH)
    X, Y = np.meshgrid(xg, yg)
    res = {'front_is': 'x<0' if front_sign < 0 else 'x>0', 'end_heights_mm': {'x<0': round(float(neg)), 'x>0': round(float(pos))}, 'wheels': {}}
    os.makedirs(f'{HERE}/wells', exist_ok=True)
    bounds = None
    for side, sname in ((1, 'left' if front_sign < 0 else 'right'), (-1, 'right' if front_sign < 0 else 'left')):
        # z>0 is the car's left when front is x<0 and y is up (right-handed: x back, y up, z left)
        org = np.stack([X.ravel(), Y.ravel() + bottom, np.full(X.size, side * 2000.0)], 1)
        dirs = np.tile([0, 0, -side], (X.size, 1))
        r = s.cast_rays(o3d.core.Tensor(np.concatenate([org, dirs], 1).astype(np.float32)))
        t = r['t_hit'].numpy().reshape(X.shape); n = r['primitive_normals'].numpy().reshape(*X.shape, 3)
        o = np.where(np.isfinite(t), 2000.0 - t, -np.inf)  # outboard position, mm
        oref = np.percentile(o[np.isfinite(o)], 95)
        # Two readings of "outer skin" (which pixels may trace the arch lip). First the whole side's: within 50 mm of its 95th percentile, which
        # every slab-sided car (the Rove, car2nb) reads right. A wide-fendered car's sill and skirt tuck in far more than 50 mm under its flares,
        # so there nothing outer is left under the arch top: the lip trace was flat at 640 mm and nanmax of an empty run crashed (the Furia,
        # #1002). Where that reading finds no arch (see `find_arch`), the second reading takes the skin as what is CONTINUOUS: the largest
        # connected piece of the side view where neighbouring pixels differ by under STEP_MM of outboard position. The arch's lip is a depth
        # step of 100 mm or more into the liner, a mirror's rim and a splitter's lip are steps too, so the liner and a mirror fall out of the
        # piece and the skin, however far it tucks in, stays. The first reading stays first so no car that already worked moves (on the second
        # the Rove's tyres would sit 26 mm lower).
        outer_side = o > oref - 50
        outer_cont = continuous_skin(o)
        for end, ename in ((front_sign, 'front'), (-front_sign, 'rear')):
            cols = np.where((np.sign(xg) == end) & (np.abs(xg) > 600) & (np.abs(xg) < 2150))[0]
            found = find_arch(outer_side, cols, xg, yg) or find_arch(outer_cont, cols, xg, yg)
            if found is None:
                sys.exit(f'wells: no wheel arch found at the {ename} {sname} side: no run of the lower body\'s outer skin stands 40 mm over its own sill '
                         f'for {MIN_ARCH_MM:.0f} mm or more, on either reading of the skin. A body whose arches are filled solid down to the ground has no lip to trace: generate it again with open wells.')
            yb, sill, run = found
            px, py = xg[cols][run], yb[run]
            A = np.stack([px, py, np.ones_like(px)], 1); bvec = px ** 2 + py ** 2
            c = np.linalg.lstsq(A, bvec, rcond=None)[0]; cx, cy = c[0] / 2, c[1] / 2; R = np.sqrt(c[2] + cx ** 2 + cy ** 2)
            # the lip itself over the hub (median trace within 0.25 R of the centre): a squared-off flare's edge stands well under the circle top
            edge = float(np.median(py[np.abs(px - cx) < 0.25 * R]))
            rr = np.hypot(X - cx, Y - cy)
            ring = (rr > R + 5) & (rr < R + 40) & (Y > cy) & np.isfinite(o)
            lip = float(np.median(o[ring]))
            inside = (rr < R) & (Y > sill - 30)
            depth = np.where(np.isfinite(o), lip - o, np.inf)
            # tyre
            ty = cy + R - GAP - TR; disc = np.hypot(X - cx, Y - ty) < TR
            d = depth[disc]; intr = np.where(d < INSET + TW, INSET + TW - np.maximum(d, INSET), 0.0)
            share = float(intr.sum() / (disc.sum() * TW))
            nn = n[disc]; cat = np.full(len(d), 'other', object)
            cat[np.abs(nn[:, 2]) > 0.7] = 'liner back'; cat[nn[:, 1] < -0.5] = 'arch top'; cat[nn[:, 1] > 0.5] = 'floor/upward'
            where = {k: round(float(intr[cat == k].sum() / max(intr.sum(), 1e-9)), 3) for k in ('liner back', 'arch top', 'floor/upward', 'other')}
            dd = depth[disc & (Y > ty)]; dd = dd[np.isfinite(dd)]
            # occupancy of cylinder volume samples (the earlier "share inside the body" measure)
            rng = np.random.default_rng(1); k = 20000; a = rng.uniform(0, 2 * np.pi, k); rad = TR * np.sqrt(rng.random(k))
            zz = side * (lip - INSET - rng.random(k) * TW)
            pts = np.stack([cx + rad * np.cos(a), ty + rad * np.sin(a), zz], 1).astype(np.float32)
            pts[:, 1] += bottom
            occ = float(s.compute_occupancy(o3d.core.Tensor(pts)).numpy().mean())
            key = f'{ename}_{sname}'
            res['wheels'][key] = {
                'arch_centre_x_mm': round(cx, 1), 'arch_centre_y_mm': round(cy, 1), 'arch_radius_mm': round(R, 1),
                'arch_top_y_mm': round(cy + R, 1), 'arch_edge_y_mm': round(edge, 1), 'tyre_centre_y_mm': round(ty, 1), 'sill_y_mm': round(float(sill), 1),
                'lip_plane_outboard_mm': round(lip, 1), 'side_ref_outboard_mm': round(float(oref), 1),
                'usable_depth_upper_disc_mm': {'p10': round(float(np.percentile(dd, 10)), 1), 'median': round(float(np.median(dd)), 1), 'p90': round(float(np.percentile(dd, 90)), 1)} if len(dd) else None,
                'disc_pixels_open_below_body': round(float((~np.isfinite(d)).mean()), 3),
                'cylinder_volume_share_blocked_by_body': round(share, 3),
                'blocked_by_surface_kind': where,
                'needed_depth_mm': INSET + TW,
                'cylinder_volume_share_inside_closed_mesh': round(occ, 3),
            }
            np.savez_compressed(f'{HERE}/wells/{tag}-{key}.npz', depth=np.where(inside | disc, depth, np.nan)[::2, ::2], cx=cx, cy=cy, R=R, ty=ty, lip=lip, x0=xg[0], y0=yg[0], pitch=PITCH * 2, side=side)
            # section across the car at x = cx: triangle/plane intersection segments in (z, y)
            if bounds is None:
                a, b, c = (P[faces[:, i], 0] for i in range(3))
                bounds = np.minimum(np.minimum(a, b), c), np.maximum(np.maximum(a, b), c)
                del a, b, c
            tri = P[faces[(bounds[0] < cx) & (bounds[1] > cx)]]
            dx = tri[:, :, 0] - cx
            segs = []
            for (i, j) in ((0, 1), (1, 2), (2, 0)):
                e = (dx[:, i] * dx[:, j]) < 0; tt = dx[e, i] / (dx[e, i] - dx[e, j]); q = tri[e, i] + (tri[e, j] - tri[e, i]) * tt[:, None]
                segs.append((np.where(e)[0], q))
            pts_by = {}
            for ids, q in segs:
                for i_, qq in zip(ids, q): pts_by.setdefault(i_, []).append(qq)
            S = 0.5; img = Image.new("RGB", (int(1300 * S) + 40, int(1400 * S) + 40), (250, 250, 250)); dr = ImageDraw.Draw(img)
            zc = side * (lip - 400)
            def to(zv, yv): return (20 + (zv * side - (lip - 1100)) * S, 20 + (1100 - yv) * S)
            for pl in pts_by.values():
                if len(pl) == 2: dr.line([to(pl[0][2], pl[0][1]), to(pl[1][2], pl[1][1])], fill=(20, 20, 20), width=1)
            zo, zi = lip - INSET, lip - INSET - TW
            dr.rectangle([to(side * zi, ty + TR)[0], to(0, ty + TR)[1], to(side * zo, 0)[0], to(0, ty - TR)[1]], outline=(220, 30, 30), width=2)
            dr.line([to(side * lip, 0)[0], 0, to(side * lip, 0)[0], img.size[1]], fill=(30, 120, 220), width=1)
            dr.line([0, to(0, cy + R)[1], img.size[0], to(0, cy + R)[1]], fill=(30, 160, 60), width=1)
            dr.text((8, 4), f'{tag} {key} section at arch centre x={cx:.0f} mm; blue lip plane, green arch top, red tyre (outboard right)', fill=(0, 0, 0))
            img.save(f'{HERE}/wells/{tag}-{key}-section.png')
    json.dump(res, open(f'{HERE}/wells/{tag}.json', 'w'), indent=1)
    print(json.dumps(res, indent=1))

def register_and_measure(tag, path, args):
    from concurrent.futures import ThreadPoolExecutor
    import lampmask
    import cutlamps as CL
    if args[0] != path:
        raise ValueError('registration and arch measurements require the same source')
    body = CL.Body(CL.read_glb(path)[0], float(os.environ['CAR_MM']), geometry_only=True)
    # Open3D commits the scene lazily. Never race the first query.
    CL.cast(body.scn, np.zeros((1, 3)), [0, 1, 0])
    with ThreadPoolExecutor(1) as pool:
        registered = pool.submit(lampmask.register, body, args[2], args[3])
        main(tag, path, body)
        os.write(3, b'R')
        # The mask may only read this run's published colour layout.
        if sys.stdin.buffer.read(1) != b'R':
            raise RuntimeError('reduction was cancelled')
        lampmask.main(args, body, registered.result())


if __name__ == '__main__':
    if sys.argv[3:4] == ['--register']:
        register_and_measure(sys.argv[1], sys.argv[2], sys.argv[4:])
    else:
        main(sys.argv[1], sys.argv[2])
