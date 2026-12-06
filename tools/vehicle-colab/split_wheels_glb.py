"""Headless Blender 4.2 wheel-arch carve and 5-component split for hero GLBs (#584).

Preserves any input car GLB's native coordinate frame, scale, UVs, Class-A
surface normals, and packed 4K PBR textures verbatim while:
  1. Auto-detecting the longitudinal axis, 4 ground-contact wheel lobes, axle
     centers, track width, tire radius, and stepped arch carve radii directly
     from the mesh and Base Color texture (with optional JSON cfg overrides).
  2. Carving stepped D-shaped wheel-well openings at the 4 detected axles so no
     fused tire geometry remains and the painted outer fender lips stay intact.
  3. Pruning disconnected micro-islands and Boolean slivers so the body hull
     is a single strictly watertight manifold component (0 non-manifold edges,
     0 degenerate triangles, 0 collapsed edges under 1/1000-cell welding).
  4. Emitting 4 independent watertight wheel components (`wheel_RL`, `wheel_RR`,
     `wheel_FL`, `wheel_FR`) mapped to dark charcoal matte UVs.
"""

import json
import math
import os
import struct
import sys
from collections import defaultdict

import bmesh
import bpy
from mathutils import Vector

try:
    import numpy as np
except ImportError:
    np = None


def extract_base_color_image(car_obj):
    """Return the primary Base Color Blender Image node, if any."""
    mat = car_obj.data.materials[0] if car_obj.data.materials else None
    if not mat or not mat.use_nodes:
        return None
    bsdf = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
    if bsdf:
        inp = bsdf.inputs.get('Base Color')
        if inp and inp.is_linked:
            src = inp.links[0].from_node
            if src.type == 'TEX_IMAGE' and src.image:
                return src.image
    return next((n.image for n in mat.node_tree.nodes if n.type == 'TEX_IMAGE' and n.image), None)


def load_image_arrays(tex_img):
    """Read RGBA pixels once as a fast (H, W, 4) float32 array and (H, W) luminance [0..255]."""
    if tex_img is None or tex_img.size[0] == 0 or tex_img.size[1] == 0:
        return None, None, 0, 0
    w, h = tex_img.size[0], tex_img.size[1]
    if np is not None:
        buf = np.empty(w * h * 4, dtype=np.float32)
        tex_img.pixels.foreach_get(buf)
        rgba = buf.reshape(h, w, 4)
        lum = (0.299 * rgba[:, :, 0] + 0.587 * rgba[:, :, 1] + 0.114 * rgba[:, :, 2]) * 255.0
        return rgba, lum, w, h
    pixels = list(tex_img.pixels)
    return pixels, None, w, h


def find_dark_uv(rgba, lum, w, h):
    """Find a UV coordinate on dark charcoal matte (< 25 lum) in Base Color."""
    if rgba is None or w == 0 or h == 0:
        return (0.01, 0.01)

    best_lum = 1e9
    best_uv = (0.01, 0.01)
    step_y = max(1, h // 128)
    step_x = max(1, w // 128)
    for py in range(4, max(5, h - 4), step_y):
        for px in range(4, max(5, w - 4), step_x):
            if lum is not None:
                if float(rgba[py, px, 3]) < 0.9:
                    continue
                lv = float(lum[py, px])
            else:
                i = (py * w + px) * 4
                if rgba[i + 3] < 0.9:
                    continue
                lv = (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) * 255.0
            if lv < best_lum:
                best_lum = lv
                best_uv = ((px + 0.5) / w, (py + 0.5) / h)
                if lv <= 12.0:
                    return best_uv
    return best_uv


def make_lum_sampler(rgba, lum, w, h):
    """Build a fast lookup function(u, v) -> sRGB-scale luminance [0..255]."""
    if rgba is None or w == 0 or h == 0:
        return lambda _u, _v: 255.0

    if lum is not None:
        def sample_np(u, v):
            px = min(w - 1, max(0, int((u % 1.0) * (w - 1) + 0.5)))
            py = min(h - 1, max(0, int((v % 1.0) * (h - 1) + 0.5)))
            return float(lum[py, px])
        return sample_np

    def sample_py(u, v):
        px = min(w - 1, max(0, int((u % 1.0) * (w - 1) + 0.5)))
        py = min(h - 1, max(0, int((v % 1.0) * (h - 1) + 0.5)))
        i = (py * w + px) * 4
        return (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) * 255.0
    return sample_py


def percentile(sorted_vals, q):
    """Linear-interpolated percentile on a non-empty pre-sorted list."""
    idx = (len(sorted_vals) - 1) * q
    lo = int(math.floor(idx))
    hi = min(len(sorted_vals) - 1, lo + 1)
    frac = idx - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def to_local_coords(co, lat_axis, lon_axis, lat_mid, lon_mid):
    """Map Blender world vertex to (lat, lon, z) centered on the car's horizontal midpoint."""
    return (co[lat_axis] - lat_mid, co[lon_axis] - lon_mid, co.z)


def from_local_coords(lat, lon, z, lat_axis, lon_axis, lat_mid, lon_mid):
    """Map (lat, lon, z) back into the car's native Blender (x, y, z) coordinate frame."""
    if lon_axis == 1:
        return (lat + lat_mid, lon + lon_mid, z)
    return (lon + lon_mid, lat + lat_mid, z)


def detect_12oclock_arch_gap(coords, side_sign, lon_c, z_bot, lat_inner, lat_outer, tire_w, H, L, lat_axis, lon_axis, lat_mid, lon_mid):
    """Scan straight up at 12 o'clock above lon_c to find the tire top and fender lip gap."""
    z_lo_scan = z_bot + 0.26 * H
    z_hi_scan = z_bot + 0.64 * H
    dz = max(1e-4, 0.005 * H)
    n_bins = int((z_hi_scan - z_lo_scan) / dz) + 1
    lat_floor = max(0.0, lat_inner - 0.02 * tire_w)
    lon_band = 0.025 * L

    max_lats = [0.0] * n_bins
    for co in coords:
        z = co.z
        if z < z_lo_scan or z >= z_hi_scan:
            continue
        lon = co[lon_axis] - lon_mid
        if abs(lon - lon_c) > lon_band:
            continue
        lat = (co[lat_axis] - lat_mid) * side_sign
        if lat < lat_floor:
            continue
        b = int((z - z_lo_scan) / dz)
        if 0 <= b < n_bins and lat > max_lats[b]:
            max_lats[b] = lat

    # Tire outer sidewall sits near lat_outer; gap drops sharply inward, then fender lip rebounds.
    gap_thresh = lat_outer - max(0.12 * tire_w, 0.008 * H)
    rebound_thresh = lat_outer - max(0.06 * tire_w, 0.004 * H)

    best_gap = None
    in_tire = False
    gap_start = None
    for b in range(n_bins):
        ml = max_lats[b]
        if not in_tire:
            if ml >= rebound_thresh:
                in_tire = True
            continue
        if gap_start is None:
            if ml < gap_thresh:
                gap_start = b
        else:
            if ml >= rebound_thresh:
                z_tire_top = z_lo_scan + gap_start * dz
                z_fender_lip = z_lo_scan + b * dz
                r_cand = 0.5 * (z_tire_top - z_bot)
                if 0.14 * H <= r_cand <= 0.30 * H:
                    best_gap = (z_tire_top, z_fender_lip)
                    break
                gap_start = None
    return best_gap


def estimate_tire_radius_from_lobe(coords, side_sign, lon_c, z_bot, lat_inner, lat_outer, H, L, lat_axis, lon_axis, lat_mid, lon_mid):
    """Estimate wheel outer radius from pure-tire horizontal chord half-widths below the sill."""
    lat_lo = max(0.0, lat_inner - 0.015 * L)
    lat_hi = lat_outer + 0.015 * L
    candidates = []
    for z_frac in (0.045, 0.065, 0.085, 0.105, 0.125, 0.145):
        z_s = z_bot + z_frac * H
        band_half = 0.012 * H
        lons = []
        for co in coords:
            if abs(co.z - z_s) > band_half:
                continue
            lat = (co[lat_axis] - lat_mid) * side_sign
            if lat < lat_lo or lat > lat_hi:
                continue
            lon = co[lon_axis] - lon_mid
            if abs(lon - lon_c) <= 0.16 * L:
                lons.append(lon)
        if len(lons) < 12:
            continue
        lons.sort()
        # Take the tighter side around lon_c so a low splitter or mudflap on one side does not pollute R.
        half_lo = lon_c - percentile(lons, 0.01)
        half_hi = percentile(lons, 0.99) - lon_c
        half_w = min(half_lo, half_hi)
        if half_w <= 0.0 or half_w > 0.11 * L:
            break
        h = z_s - z_bot
        r_est = (half_w * half_w + h * h) / (2.0 * h)
        if 0.14 * H <= r_est <= 0.30 * H:
            candidates.append(r_est)
    if candidates:
        candidates.sort()
        return max(0.16 * H, min(0.28 * H, percentile(candidates, 0.25)))
    return None


def pick_tire_radius(own, others, H):
    """An axle's tire radius estimate: its own reading (12-o'clock gap, else lobe chords), else the mean of the
    other axles' 12-o'clock readings, else 0.218 H. A haunch that covers the tire at 12 o'clock leaves no gap, and
    on a low car every chord near the ground reads over 0.30 H (the contact patch widens it), so adler's rear axle
    fell to 0.218 H: 0.0603 against 0.0726 measured at the front (#584). Front and rear tires differ far less."""
    if own is not None:
        return own, 'own'
    if others:
        return sum(others) / len(others), 'other axle'
    return 0.218 * H, 'default'


def refine_arch_radii_from_faces(
    face_samples, side_sign, lon_c, z_bot, r_est, lat_inner, lat_outer, tire_w, H,
    has_texture, body_lum,
):
    """Scan upper wheel-arch radial shells to locate the tire shoulder, recess trough, and fender lip."""
    z_hub = z_bot + r_est
    bin_step = max(1e-4, 0.0085 * H)
    r_min_scan = 0.62 * r_est
    r_max_scan = 1.45 * r_est
    lat_gate = lat_inner + 0.45 * tire_w

    bins = defaultdict(list)
    for lat, lon, z, lum in face_samples:
        if lat * side_sign < lat_gate:
            continue
        dz = z - z_hub
        if dz < -0.05 * r_est:
            continue
        dlon = lon - lon_c
        r = math.hypot(dlon, dz)
        if r < r_min_scan or r > r_max_scan:
            continue
        # Restrict to upper arch cone (above ~18 deg from horizontal) to avoid bumper/rocker walls.
        if dz < 0.30 * r:
            continue
        b = int((r - r_min_scan) / bin_step)
        bins[b].append((lat * side_sign, lum))

    if not bins:
        r_wheel = r_est
        r_outer = r_wheel * 1.055
        r_inner = r_wheel * 1.110
        return z_hub, r_wheel, r_outer, r_inner

    n_bins = int((r_max_scan - r_min_scan) / bin_step) + 1
    stats = []
    for b in range(n_bins):
        r_mid = r_min_scan + (b + 0.5) * bin_step
        vals = bins.get(b, [])
        if len(vals) < 6:
            stats.append({
                'b': b, 'r': r_mid, 'n': len(vals),
                'avg_lat': 0.0, 'p90_lat': 0.0, 'med_lum': 0.0, 'p75_lum': 0.0, 'sparse': True,
            })
            continue
        lats = sorted(v[0] for v in vals)
        lums = sorted(v[1] for v in vals)
        stats.append({
            'b': b, 'r': r_mid, 'n': len(vals),
            'avg_lat': sum(lats) / len(lats),
            'p90_lat': percentile(lats, 0.90),
            'med_lum': percentile(lums, 0.50),
            'p75_lum': percentile(lums, 0.75),
            'sparse': False,
        })

    # 1. Locate tire sidewall peak (near lat_outer, r in [0.70, 0.98] * r_est).
    tire_bins = [s for s in stats if not s['sparse'] and 0.68 * r_est <= s['r'] <= 0.98 * r_est]
    if tire_bins:
        tire_peak = max(tire_bins, key=lambda s: s['p90_lat'])
        tire_lat_ref = tire_peak['p90_lat']
        tire_lum_ref = min(s['med_lum'] for s in tire_bins)
        search_start_r = tire_peak['r']
    else:
        tire_lat_ref = lat_outer
        tire_lum_ref = 28.0
        search_start_r = 0.80 * r_est

    # 2. Walk radially outward past the tire shoulder to find the dark recess trough
    #    (lat drops inward or sparse gap) and the fender lip rebound (lat returns outward
    #    and/or painted luminance jumps sharply above dark tire/shadow).
    use_lum_jump = has_texture and (body_lum - tire_lum_ref >= 35.0)
    lum_thresh = tire_lum_ref + max(30.0, 0.35 * (body_lum - tire_lum_ref))
    trough_lat_thresh = tire_lat_ref - max(0.06 * tire_w, 0.004 * H)

    trough_start_r = None
    trough_end_r = None
    fender_lip_r = None
    in_trough = False

    for s in stats:
        if s['r'] <= search_start_r:
            continue
        is_recessed = s['sparse'] or (s['avg_lat'] < trough_lat_thresh)
        is_bright_paint = use_lum_jump and (not s['sparse']) and (s['p75_lum'] >= lum_thresh)
        if not in_trough:
            if is_recessed and not is_bright_paint:
                in_trough = True
                trough_start_r = s['r']
                trough_end_r = s['r']
            elif is_bright_paint and s['r'] >= 0.90 * r_est:
                # Direct jump to painted fender without a wide geometric trough.
                fender_lip_r = s['r']
                break
        else:
            if is_bright_paint:
                fender_lip_r = s['r']
                break
            if not s['sparse'] and s['p90_lat'] >= tire_lat_ref - 0.02 * tire_w and s['avg_lat'] >= trough_lat_thresh + 0.03 * tire_w:
                fender_lip_r = s['r']
                break
            trough_end_r = s['r']

    # Derive tire outer radius, outer arch cut radius, and inner well radius with safe margins.
    if trough_start_r is not None:
        r_wheel = max(0.86 * r_est, min(1.04 * r_est, trough_start_r + 0.025 * r_est))
    else:
        r_wheel = r_est

    if fender_lip_r is not None:
        # Place outer carve inside the recess just short of the painted fender flare.
        if trough_end_r is not None:
            r_outer_raw = 0.5 * (trough_end_r + fender_lip_r)
        else:
            r_outer_raw = fender_lip_r - 0.025 * r_est
        r_outer = max(r_wheel * 1.035, min(r_wheel * 1.12, r_outer_raw))
    elif trough_end_r is not None:
        r_outer = max(r_wheel * 1.035, min(r_wheel * 1.11, trough_end_r + 0.015 * r_est))
    else:
        r_outer = r_wheel * 1.055

    r_inner = max(r_outer + 0.035 * r_wheel, r_wheel * 1.105)
    bz_c = z_bot + max(r_wheel, r_est * 0.98)
    return bz_c, r_wheel, r_outer, r_inner


def trim_lobe_to_contact(low, L, H, tag):
    """Drops a low bumper lip or splitter from one wheel's ground-band vertices.

    A lip that hangs into the band beside the tyre (steiner's front lip, lon 0.35-0.47 at 5-8% of
    the height, beside a tyre at 0.22-0.33) drags the 5-95 percentile centre of the band forward:
    the wheel component and the arch carve landed 5% of the length off the arch and left the
    source wheel inside it. The tyre is what touches the ground, so the centre of the vertices
    within 2% of the height of the lowest one is the wheel's. When the band's centre sits more
    than 1% of the length from it, keep the band symmetric about the contact centre, as wide as
    its side away from the lip. Otherwise the band is returned as it was.
    """
    zs = sorted(p[2] for p in low)
    z_bot = percentile(zs, 0.01)
    contact = sorted(p[1] for p in low if p[2] <= z_bot + 0.02 * H)
    if len(contact) < 20:
        return low
    lons = sorted(p[1] for p in low)
    c0 = percentile(contact, 0.50)
    lo, hi = percentile(lons, 0.05), percentile(lons, 0.95)
    if abs(0.5 * (lo + hi) - c0) <= 0.01 * L:
        return low
    half = 1.05 * min(c0 - lo, hi - c0)
    kept = [p for p in low if abs(p[1] - c0) <= half]
    if len(kept) < 40:
        return low
    print(f'split_wheels: {tag} lobe trimmed to the ground contact (centre {0.5 * (lo + hi):.4f} -> {c0:.4f}, '
          f'{len(low)} -> {len(kept)} vertices)', file=sys.stderr, flush=True)
    return kept


def auto_detect_wheels(car_obj, lum_fn, has_texture, cfg):
    """Auto-detect longitudinal axis, 4 wheel axles, track, width, and stepped arch radii."""
    coords = [v.co for v in car_obj.data.vertices]
    bb_min = Vector((min(c.x for c in coords), min(c.y for c in coords), min(c.z for c in coords)))
    bb_max = Vector((max(c.x for c in coords), max(c.y for c in coords), max(c.z for c in coords)))
    span_x = bb_max.x - bb_min.x
    span_y = bb_max.y - bb_min.y
    H = bb_max.z - bb_min.z
    assert H > 1e-6 and max(span_x, span_y) > 1e-6, f'Degenerate car bbox {bb_min}..{bb_max}'

    lon_axis = cfg.get('lon_axis')
    if lon_axis is None:
        lon_axis = 1 if span_y >= span_x else 0
    lat_axis = 1 - lon_axis

    L = bb_max[lon_axis] - bb_min[lon_axis]
    W = bb_max[lat_axis] - bb_min[lat_axis]
    lat_mid = 0.5 * (bb_min[lat_axis] + bb_max[lat_axis])
    lon_mid = 0.5 * (bb_min[lon_axis] + bb_max[lon_axis])
    z_min = bb_min.z

    # Sample body paint luminance from mid-height side panels (z in [0.35H, 0.55H]) for contrast calibration.
    bm = bmesh.new()
    bm.from_mesh(car_obj.data)
    uv_layer = bm.loops.layers.uv.active
    face_samples = []
    body_lums = []
    for f in bm.faces:
        c = f.calc_center_median()
        lat, lon, z = to_local_coords(c, lat_axis, lon_axis, lat_mid, lon_mid)
        if uv_layer is not None:
            uvs = [loop[uv_layer].uv for loop in f.loops]
            u = sum(p.x for p in uvs) / len(uvs)
            v = sum(p.y for p in uvs) / len(uvs)
            lv = lum_fn(u, v)
        else:
            lv = 200.0
        if z <= z_min + 0.45 * H and abs(lat) >= 0.25 * W:
            face_samples.append((lat, lon, z, lv))
        elif z_min + 0.35 * H <= z <= z_min + 0.55 * H and abs(lat) >= 0.38 * W and abs(lon) <= 0.35 * L:
            body_lums.append(lv)
    bm.free()

    body_lum = percentile(sorted(body_lums), 0.70) if body_lums else 180.0

    # Locate the 4 ground-contact wheel lobes near z_min split by side and lon half.
    quad_specs = (
        ('RL', -1.0, 1.0),
        ('RR', 1.0, 1.0),
        ('FL', -1.0, -1.0),
        ('FR', 1.0, -1.0),
    )
    raw_quads = {}
    for tag, s_lat, s_lon in quad_specs:
        low = []
        for z_cap in (0.08, 0.12, 0.18, 0.24):
            low = [
                to_local_coords(co, lat_axis, lon_axis, lat_mid, lon_mid)
                for co in coords
                if (co[lat_axis] - lat_mid) * s_lat > 0.15 * W
                and (co[lon_axis] - lon_mid) * s_lon > 0.0
                and co.z <= z_min + z_cap * H
            ]
            if len(low) >= 40:
                break
        assert low, f'Could not detect ground-contact wheel lobe for {tag} in bbox {bb_min}..{bb_max}'
        low = trim_lobe_to_contact(low, L, H, tag)
        lons = sorted(p[1] for p in low)
        lats = sorted(abs(p[0]) for p in low)
        zs = sorted(p[2] for p in low)
        lon_c = 0.5 * (percentile(lons, 0.05) + percentile(lons, 0.95))
        z_bot = percentile(zs, 0.01)
        lat_inner = percentile(lats, 0.02)
        lat_outer = percentile(lats, 0.98)
        raw_quads[tag] = {
            'side': s_lat,
            'lon_c': lon_c,
            'z_bot': z_bot,
            'lat_inner': lat_inner,
            'lat_outer': lat_outer,
            'tire_w': max(0.05 * W, lat_outer - lat_inner),
        }

    # Symmetrize left/right axle longitudinal centers and lateral track within each axle.
    for pair in (('RL', 'RR'), ('FL', 'FR')):
        a, b = raw_quads[pair[0]], raw_quads[pair[1]]
        if abs(a['lon_c'] - b['lon_c']) <= 0.04 * L:
            avg_lon = 0.5 * (a['lon_c'] + b['lon_c'])
            a['lon_c'] = b['lon_c'] = avg_lon

    all_lat_in = sorted(q['lat_inner'] for q in raw_quads.values())
    all_lat_out = sorted(q['lat_outer'] for q in raw_quads.values())
    lat_inner_med = percentile(all_lat_in, 0.50)
    lat_outer_med = percentile(all_lat_out, 0.50)
    wheel_track = float(cfg.get('wheel_track', cfg.get('wheel_track_x', 0.5 * (lat_inner_med + lat_outer_med))))
    wheel_width = float(cfg.get('wheel_width', max(0.08 * W, lat_outer_med - lat_inner_med)))

    # Refine per-wheel hub height, wheel radius, and stepped arch carve radii.
    gaps = {}
    for tag, s_lat, _s_lon in quad_specs:
        q = raw_quads[tag]
        gaps[tag] = detect_12oclock_arch_gap(
            coords, s_lat, q['lon_c'], q['z_bot'],
            q['lat_inner'], q['lat_outer'], q['tire_w'], H, L,
            lat_axis, lon_axis, lat_mid, lon_mid,
        )
    measured = {tag: 0.5 * (g[0] - raw_quads[tag]['z_bot']) for tag, g in gaps.items() if g is not None}
    detected = {}
    for tag, s_lat, _s_lon in quad_specs:
        q = raw_quads[tag]
        gap = gaps[tag]
        if gap is not None:
            z_tire_top, z_fender_lip = gap
            r_est = measured[tag]
            bz_c, r_wheel_rad, r_outer_rad, _r_in_rad = refine_arch_radii_from_faces(
                face_samples, s_lat, q['lon_c'], q['z_bot'], r_est,
                q['lat_inner'], q['lat_outer'], q['tire_w'], H, has_texture, body_lum,
            )
            r_wheel = max(0.96 * r_est, min(1.04 * r_est, r_wheel_rad))
            bz_c = q['z_bot'] + r_wheel
            # Place outer carve inside the measured 12-o'clock gap without biting the painted lip.
            gap_outer = (z_fender_lip - 0.004 * H) - bz_c
            r_outer = max(r_wheel * 1.03, min(r_wheel * 1.11, min(r_outer_rad, max(gap_outer, r_wheel * 1.045))))
            r_inner = max(r_outer + 0.045 * r_wheel, r_wheel * 1.105)
        else:
            chord = estimate_tire_radius_from_lobe(
                coords, s_lat, q['lon_c'], q['z_bot'],
                q['lat_inner'], q['lat_outer'], H, L, lat_axis, lon_axis, lat_mid, lon_mid,
            )
            r_est, source = pick_tire_radius(chord, [r for t, r in measured.items() if t[0] != tag[0]], H)
            if source != 'own':
                print(f'split_wheels: {tag} tire radius from the {source} ({r_est:.4f}): no 12-o\'clock gap and no lobe chord', file=sys.stderr)
            bz_c, r_wheel, r_outer, r_inner = refine_arch_radii_from_faces(
                face_samples, s_lat, q['lon_c'], q['z_bot'], r_est,
                q['lat_inner'], q['lat_outer'], q['tire_w'], H, has_texture, body_lum,
            )
        detected[tag] = {
            'tag': tag,
            'side': s_lat,
            'lon_c': q['lon_c'],
            'bz_c': bz_c,
            'z_bot': q['z_bot'],
            'r_outer': r_outer,
            'r_inner': r_inner,
            'r_wheel': r_wheel,
            'lat_inner': q['lat_inner'],
            'lat_outer': q['lat_outer'],
        }

    # Symmetrize L/R radii per axle so left and right wheel arches match cleanly.
    for pair in (('RL', 'RR'), ('FL', 'FR')):
        a, b = detected[pair[0]], detected[pair[1]]
        for key in ('bz_c', 'r_outer', 'r_inner', 'r_wheel'):
            avg = 0.5 * (a[key] + b[key])
            a[key] = b[key] = avg

    # Optional explicit cfg['axles'] overrides for edge cases.
    if cfg.get('axles'):
        axles = []
        for entry in cfg['axles']:
            if isinstance(entry, dict):
                base = detected.get(entry['tag'], {})
                axles.append({
                    'tag': entry['tag'],
                    'side': float(entry.get('side', base.get('side', 1.0))),
                    'lon_c': float(entry.get('lon_c', entry.get('by_c', base.get('lon_c', 0.0)))),
                    'bz_c': float(entry.get('bz_c', base.get('bz_c', z_min + 0.22 * H))),
                    'r_outer': float(entry.get('r_outer', base.get('r_outer', 0.23 * H))),
                    'r_inner': float(entry.get('r_inner', base.get('r_inner', 0.24 * H))),
                    'r_wheel': float(entry.get('r_wheel', base.get('r_wheel', 0.215 * H))),
                    'z_bot': float(entry.get('z_bot', base.get('z_bot', z_min))),
                })
            else:
                tag, side, lon_c, bz_c, r_out, r_in, r_wheel = entry
                axles.append({
                    'tag': tag, 'side': float(side), 'lon_c': float(lon_c), 'bz_c': float(bz_c),
                    'r_outer': float(r_out), 'r_inner': float(r_in), 'r_wheel': float(r_wheel),
                    'z_bot': z_min,
                })
    else:
        axles = [detected[tag] for tag, _, _ in quad_specs]

    # Stepped lateral cut spans derived from tire inner/outer faces so inner well clears
    # deeply while outer cut trims the fused tire without biting painted fender lips.
    lat_in_inner = max(0.22 * W, lat_inner_med - 0.34 * wheel_width)
    lat_in_outer = lat_outer_med - 0.21 * wheel_width
    lat_out_inner = lat_in_outer - 0.06 * wheel_width
    lat_out_outer = max(lat_outer_med + 0.45 * wheel_width, 0.50 * W + 0.02 * W)

    return {
        'bb_min': bb_min,
        'bb_max': bb_max,
        'W': W,
        'L': L,
        'H': H,
        'lat_axis': lat_axis,
        'lon_axis': lon_axis,
        'lat_mid': lat_mid,
        'lon_mid': lon_mid,
        'z_min': z_min,
        'z_floor': z_min - 0.07 * H,
        'wheel_track': wheel_track,
        'wheel_width': wheel_width,
        'lat_inner': lat_inner_med,
        'lat_outer': lat_outer_med,
        'lat_in_span': (lat_in_inner, lat_in_outer),
        'lat_out_span': (lat_out_inner, lat_out_outer),
        'body_lum': body_lum,
        'axles': axles,
    }


def find_islands(bm):
    """Return vertex connected components sorted largest-first."""
    seen = set()
    islands = []
    for v in bm.verts:
        if v.index in seen:
            continue
        stack = [v]
        comp = []
        seen.add(v.index)
        while stack:
            cur = stack.pop()
            comp.append(cur)
            for e in cur.link_edges:
                other = e.other_vert(cur)
                if other.index not in seen:
                    seen.add(other.index)
                    stack.append(other)
        islands.append(comp)
    islands.sort(key=len, reverse=True)
    return islands


def make_d_arch_prism(name, lat0, lat1, lon_c, bz_c, radius, frame, mat, dark_uv, segs=44):
    """Build a closed watertight extruded D-profile prism along the vehicle's lateral axle axis."""
    assert lat1 > lat0, f'Invalid lateral span {[lat0, lat1]}'
    z_floor = frame['z_floor']
    lat_axis = frame['lat_axis']
    lon_axis = frame['lon_axis']
    lat_mid = frame['lat_mid']
    lon_mid = frame['lon_mid']

    profile = [(lon_c + radius, z_floor), (lon_c - radius, z_floor)]
    for k in range(segs + 1):
        ang = math.pi * (1.0 - k / segs)
        profile.append((lon_c + radius * math.cos(ang), bz_c + radius * math.sin(ang)))

    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new('UVMap')
    v_lo = [bm.verts.new(from_local_coords(lat0, plon, pz, lat_axis, lon_axis, lat_mid, lon_mid)) for (plon, pz) in profile]
    v_hi = [bm.verts.new(from_local_coords(lat1, plon, pz, lat_axis, lon_axis, lat_mid, lon_mid)) for (plon, pz) in profile]

    # Cap faces (triangles fan around center for clean triangulated manifold)
    c_lo = bm.verts.new(from_local_coords(lat0, lon_c, (z_floor + bz_c + radius) * 0.5, lat_axis, lon_axis, lat_mid, lon_mid))
    c_hi = bm.verts.new(from_local_coords(lat1, lon_c, (z_floor + bz_c + radius) * 0.5, lat_axis, lon_axis, lat_mid, lon_mid))
    n = len(profile)
    for i in range(n):
        j = (i + 1) % n
        f_lo = bm.faces.new((c_lo, v_lo[j], v_lo[i]))
        f_hi = bm.faces.new((c_hi, v_hi[i], v_hi[j]))
        f_side = bm.faces.new((v_lo[i], v_lo[j], v_hi[j], v_hi[i]))
        for f in (f_lo, f_hi, f_side):
            for loop in f.loops:
                loop[uv_layer].uv = dark_uv

    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.edges.ensure_lookup_table()
    bad = [e for e in bm.edges if not e.is_manifold]
    assert not bad, f'Cutter {name} has {len(bad)} non-manifold edges'

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    if mat:
        mesh.materials.append(mat)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def clean_body_manifold(car_obj, weld_dist=1.2e-5, fill_sides=64):
    """Reduce post-Boolean body mesh to a strictly watertight single manifold."""
    bm = bmesh.new()
    bm.from_mesh(car_obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces)

    # First keep only the dominant connected body component before welding.
    islands = find_islands(bm)
    if len(islands) > 1:
        drop = [v for comp in islands[1:] for v in comp]
        bmesh.ops.delete(bm, geom=drop, context='VERTS')

    min_area = max(1e-13, weld_dist * weld_dist * 0.05)

    for _pass in range(8):
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=weld_dist)
        bmesh.ops.dissolve_degenerate(bm, dist=weld_dist, edges=bm.edges)

        # Explicitly collapse any short edges remaining below hero_topology weld floor.
        short_edges = [e for e in bm.edges if e.calc_length() < weld_dist]
        if short_edges:
            bmesh.ops.collapse(bm, edges=short_edges, uvs=True)

        # Delete zero-area / invalid faces.
        tiny_faces = [f for f in bm.faces if len(f.verts) < 3 or f.calc_area() < min_area]
        if tiny_faces:
            bmesh.ops.delete(bm, geom=tiny_faces, context='FACES')

        # Remove thin fin/flap faces attached to >2-face non-manifold pinch edges.
        bm.edges.ensure_lookup_table()
        pinch_faces = set()
        for e in bm.edges:
            if len(e.link_faces) > 2:
                smallest = min(e.link_faces, key=lambda f: f.calc_area())
                pinch_faces.add(smallest)
        if pinch_faces:
            bmesh.ops.delete(bm, geom=list(pinch_faces), context='FACES')

        bmesh.ops.triangulate(bm, faces=bm.faces)

        boundary = [e for e in bm.edges if e.is_boundary]
        if boundary:
            bmesh.ops.holes_fill(bm, edges=boundary, sides=fill_sides)
            bmesh.ops.triangulate(bm, faces=bm.faces)

        # Fix consistent winding before checking e.is_contiguous.
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.edges.ensure_lookup_table()
        bm.faces.ensure_lookup_table()
        flipped = [
            f for f in bm.faces
            if sum(1 for e in f.edges if e.is_manifold and not e.is_contiguous) >= 2
        ]
        if flipped:
            bmesh.ops.reverse_faces(bm, faces=flipped)

        # Re-prune isolated vertices or tiny islands created by cleanup.
        orphan_verts = [v for v in bm.verts if not v.link_faces]
        if orphan_verts:
            bmesh.ops.delete(bm, geom=orphan_verts, context='VERTS')
        islands = find_islands(bm)
        if len(islands) > 1:
            drop = [v for comp in islands[1:] for v in comp]
            bmesh.ops.delete(bm, geom=drop, context='VERTS')

        bm.edges.ensure_lookup_table()
        bm.faces.ensure_lookup_table()
        non_manifold = [e for e in bm.edges if not e.is_manifold or not e.is_contiguous]
        tiny = [f for f in bm.faces if f.calc_area() < min_area]
        if not non_manifold and not tiny:
            break

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(car_obj.data)
    bm.free()
    car_obj.data.update()


def paint_wheel_well_walls_dark(car_obj, frame, dark_uv, lum_fn):
    """Ensure carved wheel-well interior walls map onto dark matte charcoal UVs."""
    bm = bmesh.new()
    bm.from_mesh(car_obj.data)
    uv_layer = bm.loops.layers.uv.active or bm.loops.layers.uv.new('UVMap')
    lat_axis = frame['lat_axis']
    lon_axis = frame['lon_axis']
    lat_mid = frame['lat_mid']
    lon_mid = frame['lon_mid']
    lat_outer_limit = frame['lat_outer'] - 0.08 * frame['wheel_width']
    max_arch_z = max(a['bz_c'] + a['r_inner'] for a in frame['axles']) + 0.015 * frame['H']

    updated = 0
    for f in bm.faces:
        c = f.calc_center_median()
        lat, lon, z = to_local_coords(c, lat_axis, lon_axis, lat_mid, lon_mid)
        if abs(lat) >= lat_outer_limit or z >= max_arch_z:
            continue
        in_well = False
        for ax in frame['axles']:
            if math.hypot(z - ax['bz_c'], lon - ax['lon_c']) < ax['r_inner'] * 1.03:
                in_well = True
                break
        if not in_well:
            continue
        uvs = [loop[uv_layer].uv for loop in f.loops]
        avg_u = sum(p.x for p in uvs) / len(uvs)
        avg_v = sum(p.y for p in uvs) / len(uvs)
        near_origin = (abs(avg_u) < 1e-4 and abs(avg_v) < 1e-4)
        bright_uv = lum_fn(avg_u, avg_v) > 90.0
        if near_origin or bright_uv:
            for loop in f.loops:
                loop[uv_layer].uv = dark_uv
            updated += 1
    bm.to_mesh(car_obj.data)
    bm.free()
    car_obj.data.update()
    return updated


def create_wheel_object(name, lat_c, lon_c, z_c, radius, width, frame, mat, dark_uv):
    """Create a closed watertight wheel cylinder oriented along the car's lateral axle axis."""
    loc = from_local_coords(
        lat_c, lon_c, z_c,
        frame['lat_axis'], frame['lon_axis'], frame['lat_mid'], frame['lon_mid'],
    )
    rot = (0.0, math.pi * 0.5, 0.0) if frame['lat_axis'] == 0 else (math.pi * 0.5, 0.0, 0.0)
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=36,
        radius=radius,
        depth=width,
        location=loc,
        rotation=rot,
    )
    w_obj = bpy.context.active_object
    w_obj.name = name
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    bm = bmesh.new()
    bm.from_mesh(w_obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    uv_layer = bm.loops.layers.uv.active or bm.loops.layers.uv.new('UVMap')
    for f in bm.faces:
        for loop in f.loops:
            loop[uv_layer].uv = dark_uv
    bm.to_mesh(w_obj.data)
    bm.free()
    w_obj.data.update()
    if mat:
        w_obj.data.materials.clear()
        w_obj.data.materials.append(mat)
    return w_obj


def check_posed_topology(mesh_obj, pose_scale=160.14):
    """Mirror Rust `hero_topology::inspect` check at posed 1/1000-cell weld resolution."""
    bm = bmesh.new()
    bm.from_mesh(mesh_obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()

    weld = {}
    welded = []
    for v in bm.verts:
        # glTF coords: (gx = bx, gy = bz, gz = -by)
        g = (v.co.x, v.co.z, -v.co.y)
        key = tuple(math.floor(c * pose_scale * 1000.0 + 0.5) for c in g)
        if key not in weld:
            weld[key] = len(weld)
        welded.append(weld[key])

    incidences = defaultdict(list)
    collapsed_edges = 0
    degenerate_tris = 0
    area_eps = 1e-12 / max(1.0, (pose_scale / 160.0) ** 4)
    for face_idx, f in enumerate(bm.faces):
        verts = f.verts
        p0, p1, p2 = verts[0].co, verts[1].co, verts[2].co
        if (p1 - p0).cross(p2 - p0).length <= area_eps:
            degenerate_tris += 1
        w_ids = [welded[v.index] for v in verts]
        for ia, ib in ((0, 1), (1, 2), (2, 0)):
            lo, hi = w_ids[ia], w_ids[ib]
            if lo == hi:
                collapsed_edges += 1
            fwd = lo < hi
            key = (lo, hi) if fwd else (hi, lo)
            incidences[key].append((face_idx, fwd))

    bad_edges = 0
    bad_samples = []
    for key, inc in incidences.items():
        if len(inc) != 2 or inc[0][1] == inc[1][1]:
            bad_edges += 1
            if len(bad_samples) < 6:
                f = bm.faces[inc[0][0]]
                c = f.calc_center_median()
                bad_samples.append({
                    'inc_len': len(inc),
                    'same_dir': len(inc) == 2 and inc[0][1] == inc[1][1],
                    'pos': [round(c.x, 4), round(c.y, 4), round(c.z, 4)],
                })

    islands = find_islands(bm)
    bm.free()
    return {
        'tris': len(mesh_obj.data.polygons),
        'verts': len(mesh_obj.data.vertices),
        'islands': len(islands),
        'bad_edges': bad_edges,
        'collapsed_edges': collapsed_edges,
        'degenerate_tris': degenerate_tris,
        'bad_samples': bad_samples,
    }


def posed_defect_verts(bm, pose_scale):
    """BMesh verts on faces `check_posed_topology` rejects (bad welded edges, collapsed edges, zero-area tris)."""
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    weld = {}
    welded = []
    for v in bm.verts:
        g = (v.co.x, v.co.z, -v.co.y)
        key = tuple(math.floor(c * pose_scale * 1000.0 + 0.5) for c in g)
        welded.append(weld.setdefault(key, len(weld)))
    area_eps = 1e-12 / max(1.0, (pose_scale / 160.0) ** 4)
    incidences = defaultdict(list)
    seeds = set()
    for f in bm.faces:
        vs = f.verts
        if (vs[1].co - vs[0].co).cross(vs[2].co - vs[0].co).length <= area_eps:
            seeds.update(vs)
        w_ids = [welded[v.index] for v in vs]
        for ia, ib in ((0, 1), (1, 2), (2, 0)):
            lo, hi = w_ids[ia], w_ids[ib]
            if lo == hi:
                seeds.update(vs)
                continue
            incidences[(min(lo, hi), max(lo, hi))].append((f, lo < hi))
    for inc in incidences.values():
        if len(inc) != 2 or inc[0][1] == inc[1][1]:
            for f, _fwd in inc:
                seeds.update(f.verts)
    return seeds


def orient_new_faces(new_faces):
    """Wind each new fill face opposite to the face across a shared edge, spreading inward."""
    new_set = set(new_faces)
    done = set()
    frontier = []
    for f in new_faces:
        for loop in f.loops:
            other = next((l for l in loop.edge.link_loops if l.face is not f and l.face not in new_set), None)
            if other is not None:
                if other.vert is loop.vert:
                    f.normal_flip()
                done.add(f)
                frontier.append(f)
                break
    while frontier:
        f = frontier.pop()
        for loop in f.loops:
            for other in loop.edge.link_loops:
                g = other.face
                if g in new_set and g not in done:
                    if other.vert is loop.vert:
                        g.normal_flip()
                    done.add(g)
                    frontier.append(g)
    return len(new_set) - len(done)


def fill_uvs_from_neighbours(new_faces, uv_layer, max_span=0.01):
    """Give fill faces the UVs of the kept faces around them instead of holes_fill's (0, 0).

    Each fill face takes a reference UV from a kept face across one of its edges
    (or, failing that, from a fill face that already has one). Each corner then
    takes the kept UV on its vertex closest to that reference. A face whose
    corners would still span more than `max_span` (a seam between texture
    islands, such as a cutter wall's dark UV beside paint) takes the reference
    alone, so it never smears the atlas across islands.
    """
    new_set = set(new_faces)
    refs = {}
    for f in new_faces:
        for corner in f.loops:
            across = next((l for l in corner.edge.link_loops if l.face not in new_set), None)
            if across is not None:
                uv = across[uv_layer].uv
                refs[f] = (uv.x, uv.y)
                break
    frontier = list(refs)
    while frontier:
        f = frontier.pop()
        for corner in f.loops:
            for l in corner.edge.link_loops:
                g = l.face
                if g in new_set and g not in refs:
                    refs[g] = refs[f]
                    frontier.append(g)
    set_count = 0
    for f in new_faces:
        ref = refs.get(f)
        if ref is None:
            continue
        picked = []
        for corner in f.loops:
            kept = [l[uv_layer].uv for l in corner.vert.link_loops if l.face not in new_set]
            if kept:
                best = min(kept, key=lambda uv: (uv.x - ref[0]) ** 2 + (uv.y - ref[1]) ** 2)
                picked.append((best.x, best.y))
            else:
                picked.append(ref)
        span = max(max(p[0] for p in picked) - min(p[0] for p in picked), max(p[1] for p in picked) - min(p[1] for p in picked))
        for corner, uv in zip(f.loops, picked):
            corner[uv_layer].uv = uv if span <= max_span else ref
        set_count += 1
    return set_count


def repair_posed_defects(car_obj, pose_scale, max_rounds=4, max_faces=400):
    """Cut out and refill only the faces around defects the posed check rejects.

    Runs only after `clean_body_manifold` leaves a defect, so a clean car keeps its
    exact output. Each round deletes the faces within `round` edge rings of every
    defect vertex, drops the now-loose verts, refills each hole, winds the fill
    to match its neighbours and gives it their UVs.
    """
    log = []
    for rnd in range(1, max_rounds + 1):
        bm = bmesh.new()
        bm.from_mesh(car_obj.data)
        seeds = posed_defect_verts(bm, pose_scale)
        if not seeds:
            bm.free()
            break
        region = {f for v in seeds for f in v.link_faces}
        for _ in range(rnd - 1):
            region |= {g for f in list(region) for v in f.verts for g in v.link_faces}
        assert len(region) <= max_faces, f'Defect repair would replace {len(region)} faces (> {max_faces})'
        uv_layer = bm.loops.layers.uv.active
        centre = sum((v.co for v in seeds), Vector()) / len(seeds)
        bmesh.ops.delete(bm, geom=list(region), context='FACES_ONLY')
        loose_edges = [e for e in bm.edges if not e.link_faces]
        if loose_edges:
            bmesh.ops.delete(bm, geom=loose_edges, context='EDGES')
        loose = [v for v in bm.verts if not v.link_faces]
        if loose:
            bmesh.ops.delete(bm, geom=loose, context='VERTS')
        boundary = [e for e in bm.edges if e.is_boundary]
        filled = bmesh.ops.holes_fill(bm, edges=boundary, sides=0)['faces']
        tri = bmesh.ops.triangulate(bm, faces=filled)['faces'] if filled else []
        new_faces = list({f for f in tri} | {f for f in filled if f.is_valid})
        unoriented = orient_new_faces(new_faces)
        if uv_layer is not None:
            fill_uvs_from_neighbours(new_faces, uv_layer)
        log.append({
            'round': rnd,
            'seed_verts': len(seeds),
            'removed_faces': len(region),
            'boundary_edges': len(boundary),
            'new_faces': len(new_faces),
            'unoriented': unoriented,
            'pos': [round(c, 4) for c in centre],
        })
        bm.to_mesh(car_obj.data)
        bm.free()
        car_obj.data.update()
    return log


def read_glb_chunks(path):
    """Parse GLB v2 JSON dict and raw BIN bytes."""
    with open(path, 'rb') as fp:
        data = fp.read()
    magic, version, _total = struct.unpack_from('<III', data, 0)
    assert magic == 0x46546C67 and version == 2, f'{path} is not a valid GLB v2'
    off = 12
    doc = None
    bin_bytes = b''
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from('<II', data, off)
        chunk = data[off + 8:off + 8 + clen]
        if ctype == 0x4E4F534A:
            doc = json.loads(chunk.decode('utf-8'))
        elif ctype == 0x004E4942:
            bin_bytes = chunk
        off += 8 + clen
    assert doc is not None, f'{path} missing JSON chunk'
    return doc, bytearray(bin_bytes)


def write_glb_chunks(path, doc, bin_bytes):
    """Write a compliant 4-byte-aligned GLB v2 file."""
    while len(bin_bytes) % 4:
        bin_bytes.append(0)
    if doc.get('buffers'):
        doc['buffers'][0]['byteLength'] = len(bin_bytes)
    json_raw = json.dumps(doc, separators=(',', ':')).encode('utf-8')
    pad_j = (-len(json_raw)) % 4
    json_padded = json_raw + b' ' * pad_j
    total_len = 12 + 8 + len(json_padded) + 8 + len(bin_bytes)
    with open(path, 'wb') as fp:
        fp.write(struct.pack('<III', 0x46546C67, 2, total_len))
        fp.write(struct.pack('<II', len(json_padded), 0x4E4F534A))
        fp.write(json_padded)
        fp.write(struct.pack('<II', len(bin_bytes), 0x004E4942))
        fp.write(bin_bytes)


def attach_source_materials(src_glb_path, dst_glb_path):
    """Copy exact original PNG textures and PBR material from src_glb onto dst_glb."""
    src_doc, src_bin = read_glb_chunks(src_glb_path)
    dst_doc, dst_bin = read_glb_chunks(dst_glb_path)

    src_bvs = src_doc.get('bufferViews', [])
    dst_bvs = dst_doc.setdefault('bufferViews', [])
    src_imgs = src_doc.get('images', [])
    src_texs = src_doc.get('textures', [])
    src_samplers = src_doc.get('samplers', [])
    src_mats = src_doc.get('materials', [])

    if not src_imgs or not src_mats:
        return

    # Copy images & PNG bufferViews verbatim without re-encoding.
    dst_imgs = []
    for img in src_imgs:
        bv_idx = img.get('bufferView')
        assert bv_idx is not None, f'Source image missing bufferView: {img}'
        bv = src_bvs[bv_idx]
        start = bv.get('byteOffset', 0)
        length = bv['byteLength']
        while len(dst_bin) % 4:
            dst_bin.append(0)
        new_off = len(dst_bin)
        dst_bin.extend(src_bin[start:start + length])
        new_bv_idx = len(dst_bvs)
        dst_bvs.append({'buffer': 0, 'byteOffset': new_off, 'byteLength': length})
        new_img = {'bufferView': new_bv_idx, 'mimeType': img.get('mimeType', 'image/png')}
        if 'name' in img:
            new_img['name'] = img['name']
        dst_imgs.append(new_img)

    dst_doc['images'] = dst_imgs
    dst_doc['samplers'] = list(src_samplers) if src_samplers else [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497}]
    dst_doc['textures'] = list(src_texs)
    dst_doc['materials'] = list(src_mats)
    for ext in src_doc.get('extensionsUsed', []):
        used = dst_doc.setdefault('extensionsUsed', [])
        if ext not in used:
            used.append(ext)

    for mesh in dst_doc.get('meshes', []):
        for prim in mesh.get('primitives', []):
            prim['material'] = 0

    write_glb_chunks(dst_glb_path, dst_doc, dst_bin)


def inspect_glb_header(path):
    """Read GLB JSON chunk directly to verify textures and materials survived export."""
    doc, bin_bytes = read_glb_chunks(path)
    return {
        'meshes': len(doc.get('meshes', [])),
        'nodes': len(doc.get('nodes', [])),
        'materials': doc.get('materials', []),
        'images': doc.get('images', []),
        'bytes': os.path.getsize(path),
        'bin_bytes': len(bin_bytes),
    }


def main():
    argv = sys.argv[sys.argv.index('--') + 1:]
    cfg = json.loads(argv[0])

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=cfg['input_glb'])

    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    assert meshes, 'No mesh objects found in input GLB'

    bpy.ops.object.select_all(action='DESELECT')
    for o in meshes:
        o.select_set(True)
        bpy.context.view_layer.objects.active = o
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    if len(meshes) > 1:
        bpy.ops.object.select_all(action='DESELECT')
        for o in meshes:
            o.select_set(True)
        bpy.context.view_layer.objects.active = meshes[0]
        bpy.ops.object.join()

    car = bpy.context.view_layer.objects.active
    car.name = 'vehicle_body'
    if len(car.material_slots) > 1:
        for poly in car.data.polygons:
            poly.material_index = 0
        while len(car.data.materials) > 1:
            car.data.materials.pop()
    primary_mat = car.data.materials[0] if car.data.materials else None

    base_img = extract_base_color_image(car)
    rgba, lum, img_w, img_h = load_image_arrays(base_img)
    dark_uv = find_dark_uv(rgba, lum, img_w, img_h)
    lum_fn = make_lum_sampler(rgba, lum, img_w, img_h)

    frame = auto_detect_wheels(car, lum_fn, rgba is not None, cfg)
    long_cells = float(cfg.get('long_cells', 184.0))
    pose_scale = float(cfg.get('pose_scale', long_cells / frame['L']))
    weld_dist = float(cfg.get('weld_dist', max(1e-6, 1.9 / (1000.0 * pose_scale))))

    # Apply 2 stepped Exact Boolean cuts per wheel arch (inner well + outer tire/lip).
    in0, in1 = frame['lat_in_span']
    out0, out1 = frame['lat_out_span']
    for ax in frame['axles']:
        tag = ax['tag']
        side = ax['side']
        x_in_0, x_in_1 = sorted((side * in0, side * in1))
        x_out_0, x_out_1 = sorted((side * out0, side * out1))
        for step_name, lat0, lat1, radius in (
            (f'{tag}_inner', x_in_0, x_in_1, ax['r_inner']),
            (f'{tag}_outer', x_out_0, x_out_1, ax['r_outer']),
        ):
            cutter = make_d_arch_prism(
                f'ArchCut_{step_name}', lat0, lat1, ax['lon_c'], ax['bz_c'], radius,
                frame=frame, mat=primary_mat, dark_uv=dark_uv,
            )
            mod = car.modifiers.new(name=f'Bool_{step_name}', type='BOOLEAN')
            mod.operation = 'DIFFERENCE'
            mod.solver = 'EXACT'
            mod.use_self = False
            mod.use_hole_tolerant = True
            mod.object = cutter
            bpy.context.view_layer.objects.active = car
            bpy.ops.object.modifier_apply(modifier=mod.name)
            bpy.data.objects.remove(cutter, do_unlink=True)

    clean_body_manifold(car, weld_dist=weld_dist)
    dark_uv_faces = paint_wheel_well_walls_dark(car, frame, dark_uv, lum_fn)

    body_check = check_posed_topology(car, pose_scale=pose_scale)
    repairs = []
    if body_check['bad_edges'] or body_check['collapsed_edges'] or body_check['degenerate_tris']:
        # The source or the Boolean carve can leave a pinhole, a doubled sliver on
        # one edge, two sheets crossing on one edge or a zero-area cap that the
        # global passes above cycle on; mend just that spot.
        first = body_check
        repairs = repair_posed_defects(car, pose_scale)
        body_check = check_posed_topology(car, pose_scale=pose_scale)
        print(f'split_wheels: repaired {json.dumps(repairs)} from {json.dumps(first)}', file=sys.stderr, flush=True)
    assert body_check['islands'] == 1, f'Expected 1 body island, got {body_check}'
    assert body_check['bad_edges'] == 0, f'Body has non-manifold/bad edges: {body_check}'
    assert body_check['collapsed_edges'] == 0, f'Body has collapsed edges under 1/1000-cell weld: {body_check}'
    assert body_check['degenerate_tris'] == 0, f'Body has degenerate tris: {body_check}'

    # Emit 4 watertight independent wheel components.
    wheel_checks = {}
    for ax in frame['axles']:
        tag = ax['tag']
        w_obj = create_wheel_object(
            f'wheel_{tag}',
            ax['side'] * frame['wheel_track'],
            ax['lon_c'],
            ax['z_bot'] + ax['r_wheel'],
            ax['r_wheel'],
            frame['wheel_width'],
            frame,
            primary_mat,
            dark_uv,
        )
        w_check = check_posed_topology(w_obj, pose_scale=pose_scale)
        assert (
            w_check['islands'] == 1
            and w_check['bad_edges'] == 0
            and w_check['collapsed_edges'] == 0
            and w_check['degenerate_tris'] == 0
        ), f'Wheel {tag} failed check: {w_check}'
        wheel_checks[w_obj.name] = w_check

    # Replace material with a textureless stub before Blender export so
    # TEXCOORD_0 + NORMAL export cleanly without triggering Blender's
    # packed-image re-encoding bug, then splice original 4K PNGs verbatim.
    stub_mat = bpy.data.materials.new(name='MaterialStub')
    stub_mat.use_nodes = True
    for o in [car, *bpy.data.objects]:
        if o.type == 'MESH':
            o.data.materials.clear()
            o.data.materials.append(stub_mat)
    for img in list(bpy.data.images):
        bpy.data.images.remove(img)

    os.makedirs(os.path.dirname(os.path.abspath(cfg['output_glb'])), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=cfg['output_glb'],
        export_format='GLB',
        export_texcoords=True,
        export_normals=True,
        export_materials='EXPORT',
        export_image_format='AUTO',
        export_draco_mesh_compression_enable=False,
        export_yup=True,
    )

    attach_source_materials(cfg['input_glb'], cfg['output_glb'])
    glb_info = inspect_glb_header(cfg['output_glb'])
    doc_check, _ = read_glb_chunks(cfg['output_glb'])
    for m_idx, mesh in enumerate(doc_check.get('meshes', [])):
        for p_idx, prim in enumerate(mesh.get('primitives', [])):
            attrs = prim.get('attributes', {})
            assert 'POSITION' in attrs and 'NORMAL' in attrs and 'TEXCOORD_0' in attrs, (
                f'Mesh {m_idx} prim {p_idx} missing required attributes: {list(attrs.keys())}'
            )
    summary = {
        'bbox_min': [round(v, 4) for v in frame['bb_min']],
        'bbox_max': [round(v, 4) for v in frame['bb_max']],
        'lon_axis': 'Y' if frame['lon_axis'] == 1 else 'X',
        'lat_axis': 'X' if frame['lat_axis'] == 0 else 'Y',
        'pose_scale': round(pose_scale, 3),
        'weld_dist': weld_dist,
        'wheel_track': round(frame['wheel_track'], 4),
        'wheel_width': round(frame['wheel_width'], 4),
        'lat_in_span': [round(v, 4) for v in frame['lat_in_span']],
        'lat_out_span': [round(v, 4) for v in frame['lat_out_span']],
        'axles': [
            {
                'tag': ax['tag'],
                'side': ax['side'],
                'lon_c': round(ax['lon_c'], 4),
                'bz_c': round(ax['bz_c'], 4),
                'r_outer': round(ax['r_outer'], 4),
                'r_inner': round(ax['r_inner'], 4),
                'r_wheel': round(ax['r_wheel'], 4),
            }
            for ax in frame['axles']
        ],
        'dark_uv': [round(v, 5) for v in dark_uv],
        'dark_uv_faces_fixed': dark_uv_faces,
        'defect_repairs': repairs,
        'body': body_check,
        'wheels': wheel_checks,
        'exported_glb': glb_info,
    }
    print('BLENDER_SUMMARY:' + json.dumps(summary))


if __name__ == '__main__':
    main()
