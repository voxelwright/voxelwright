//! San Francisco load-time LiDAR/DEM/roof/canopy/skybridge repair passes (#60, #868, #1115, #1499).
//!
//! Isolated on the SF-specific side of the `bay/` seam for Wave 3C (#1505) extraction.

use super::*;
use std::cell::RefCell;

/// Select the changed fine pack and any neighbouring fine pack whose top-grid
/// bounds sit within 20 m of it, so skybridges straddling a tile seam (e.g. Embarcadero Center over Drumm St
/// or Davis St, Moscone over Howard St) see road classes from both tiles regardless of load order.
pub(super) fn adjacent_skybridge_tiles(packs: &[Pack], added_idx: usize, has_lots: bool) -> Vec<usize> {
    let bounds = |q: &Pack| -> (i32, i32, i32, i32) {
        let span = q.tw.saturating_mul(q.tstep);
        (q.tx0, q.tz0, q.tx0 + span, q.tz0 + span)
    };
    let (ax0, az0, ax1, az1) = bounds(&packs[added_idx]);
    let mut touch: Vec<usize> = Vec::new();
    for (i, q) in packs.iter().enumerate() {
        if i == added_idx || q.tstep <= 0 || q.tstep > 10 || q.class.is_empty() {
            continue;
        }
        let (bx0, bz0, bx1, bz1) = bounds(q);
        if ax0 <= bx1 + 200 && ax1 + 200 >= bx0 && az0 <= bz1 + 200 && az1 + 200 >= bz0 {
            touch.push(i);
        }
    }
    // A moved or hidden wall also invalidates the isolated tile's baked spans.
    if !touch.is_empty() || (has_lots && packs[added_idx].lot_edits.changed_outline()) {
        touch.push(added_idx);
    }
    touch
}

/// Cross-tile repairs run after walk widths, so undo them before changing
/// the width survey, lot geometry or an adjacent tile's crossing evidence.
pub(super) fn undo_bridge_repairs(p: &mut Pack) {
    if let Some(survey) = p.lot_edits.survey_bridges.take() {
        p.skybridges = survey;
    }
    for (k, class) in p.lot_edits.bridge_walks.drain(..) {
        let k = k as usize;
        p.class[k] = class;
        p.restored_sidewalk[k >> 6] |= 1 << (k & 63);
    }
}

pub(super) fn refresh_skybridges(packs: &mut [Pack], touch: Vec<usize>) {
    for &i in &touch {
        undo_bridge_repairs(&mut packs[i]);
    }
    let updated: Vec<(usize, Vec<Skybridge>)> = touch
        .into_iter()
        .map(|i| (i, detect_skybridges(&packs[i], packs)))
        .collect();
    for (i, sbs) in updated {
        if !sbs.is_empty() && !packs[i].restored_sidewalk.is_empty() {
            let p = &mut packs[i];
            let tw = p.tw;
            let tstep = p.tstep;
            let half = tstep / 2;
            for s in &sbs {
                let i0 = ((s.low[0] - 28 - p.tx0) / tstep).clamp(0, tw - 1);
                let i1 = ((s.high[0] + 28 - p.tx0) / tstep).clamp(0, tw - 1);
                let j0 = ((s.low[1] - 28 - p.tz0) / tstep).clamp(0, tw - 1);
                let j1 = ((s.high[1] + 28 - p.tz0) / tstep).clamp(0, tw - 1);
                for j in j0..=j1 {
                    let sz = (p.tz0 + j * tstep + half) as f32;
                    for ci in i0..=i1 {
                        let k = (j * tw + ci) as usize;
                        if p.is_restored_sidewalk(k) {
                            let sx = (p.tx0 + ci * tstep + half) as f32;
                            if s.contains(s.bldg, sx, sz, 28.0) {
                                p.lot_edits.bridge_walks.push((k as u32, p.class[k]));
                                p.class[k] = (p.class[k] & CANOPY) | ROAD;
                                p.restored_sidewalk[k >> 6] &= !(1u64 << (k & 63));
                            }
                        }
                    }
                }
            }
        }
        let p = &mut packs[i];
        if p.skybridges != sbs {
            p.lot_edits.survey_bridges = Some(std::mem::replace(&mut p.skybridges, sbs));
        }
    }
}

/// Detect elevated pedestrian skybridges and street-spanning plaza bridges merged into 2D building footprints
/// (such as Embarcadero Center over Battery/Front/Davis/Drumm St, Portsmouth Square over Kearny St, Moscone
/// over Howard St, Pier 39 over The Embarcadero, and Japan Center over Webster St).
/// Consecutive collinear outer-ring edges are merged first so split footprint walls match their full span.
/// A span is a pair of antiparallel edges >= 8 m long separated by 1.5..15.0 m with open street/plaza/grass on
/// both sides. A pair of ROAD samples gives crossing evidence only if the ground between them has a
/// plausible road grade. Spans with that evidence and a deck above `SKYBRIDGE_CLEAR` become skybridges,
/// and narrow connected spans (<= 5.5 m, e.g. Pier 39's L-shaped legs) propagate at elbows.
/// A span that joins no building at either end while the road beside it runs on past an end is a house standing
/// between two roads, not a bridge (the Presidio's houses on Sherman Road and Simonds Loop, #425).
pub(super) fn detect_skybridges(p: &Pack, others: &[Pack]) -> Vec<Skybridge> {
    if p.tstep <= 0 || p.tstep > 10 || p.buildings.is_empty() || p.class.is_empty() {
        return Vec::new();
    }
    let sample_pack_cls = |q: &Pack, x: f32, z: f32| -> u8 {
        let c = (x.floor() as i32 - q.tx0).div_euclid(q.tstep);
        let r = (z.floor() as i32 - q.tz0).div_euclid(q.tstep);
        if c >= 0 && c < q.tw && r >= 0 && r < q.tw {
            let k = (r * q.tw + c) as usize;
            if q.is_restored_sidewalk(k) { ROAD } else { q.class[k] & 7 }
        } else {
            255
        }
    };
    let cls_at = |x: f32, z: f32| -> u8 {
        let c = sample_pack_cls(p, x, z);
        if c != 255 {
            return c;
        }
        for q in others {
            if q.tstep > 0 && q.tstep <= 10 && !q.class.is_empty() {
                let c2 = sample_pack_cls(q, x, z);
                if c2 != 255 {
                    return c2;
                }
            }
        }
        255
    };
    let ground_at = |x: f32, z: f32| -> f32 {
        let (xi, zi) = (x.floor() as i32, z.floor() as i32);
        // The class grid extends past the tile's DEM. Use the tile holding the ground at the probe. Until it is
        // loaded, this tile's edge stands in, so a flat span at a seam still opens.
        std::iter::once(p).chain(others)
            .find(|q| (1..=10).contains(&q.tstep) && q.holds(xi, zi))
            .unwrap_or(p)
            .ground_height(xi, zi)
    };
    let sample_pack_h = |q: &Pack, x: f32, z: f32| -> Option<i32> {
        let xi = x.floor() as i32;
        let zi = z.floor() as i32;
        let c = (xi - q.tx0).div_euclid(q.tstep);
        let r = (zi - q.tz0).div_euclid(q.tstep);
        if c < 0 || c >= q.tw || r < 0 || r >= q.tw {
            return None;
        }
        let tp = q.top[(r * q.tw + c) as usize] as i32;
        if tp <= -30000 {
            return None;
        }
        Some(tp - q.ground(xi, zi))
    };
    let height_at = |x: f32, z: f32| -> Option<i32> {
        if let Some(h) = sample_pack_h(p, x, z) {
            return Some(h);
        }
        for q in others {
            if q.tstep > 0 && q.tstep <= 10 && !q.top.is_empty() {
                if let Some(h) = sample_pack_h(q, x, z) {
                    return Some(h);
                }
            }
        }
        None
    };
    let in_building = |x: f32, z: f32| -> bool {
        let (xi, zi) = (x.floor() as i32, z.floor() as i32);
        let inside = |q: &Pack| q.cell(xi, zi).is_some() && q.building_idx(xi, zi).is_some_and(|(_, pr)| pr.inside);
        if p.cell(xi, zi).is_some() {
            return inside(p);
        }
        others.iter().any(|q| q.tstep > 0 && q.tstep <= 10 && inside(q))
    };
    struct Span {
        bldg: usize,
        ax: f32,
        az: f32,
        ux: f32,
        uz: f32,
        len: f32,
        perp: f32,
        p0: [f32; 2],
        p1: [f32; 2],
        cross: bool,
        alone: bool,
    }
    let mut out = Vec::new();
    let mut merged: Vec<(f32, f32, f32, f32, f32, f32, f32)> = Vec::new();
    let mut edges: Vec<(f32, f32, f32, f32, f32, f32, f32)> = Vec::new();
    for (bi, b) in p.buildings.iter().enumerate() {
        if !b.stands() { continue; }
        let own = &p.verts[b.first..b.first + b.count];
        // Outer ring: up to and including the first vertex with bit 4 set.
        let ring_end = own.iter().position(|v| v[2] & 4 != 0).map_or(own.len(), |i| i + 1);
        if ring_end < 4 {
            continue;
        }
        let ring = &own[..ring_end];
        // Merge consecutive collinear edges (ignoring degenerate < 1 cell edges) so split skybridge edges
        // such as Two Embarcadero's 26.4 m + 3.0 m north face over Davis St match their full length.
        merged.clear();
        for i in 0..ring.len() {
            let a = ring[i];
            let c = ring[(i + 1) % ring.len()];
            let (dx, dz) = ((c[0] - a[0]) as f32, (c[1] - a[1]) as f32);
            let len = (dx * dx + dz * dz).sqrt();
            if len < 1.0 {
                continue;
            }
            let (ux, uz) = (dx / len, dz / len);
            if let Some(last) = merged.last_mut()
                && last.4 * ux + last.5 * uz > 0.995
            {
                let (dx2, dz2) = (c[0] as f32 - last.0, c[1] as f32 - last.1);
                let len2 = (dx2 * dx2 + dz2 * dz2).sqrt();
                if len2 >= 1.0 {
                    *last = (last.0, last.1, c[0] as f32, c[1] as f32, dx2 / len2, dz2 / len2, len2);
                }
                continue;
            }
            merged.push((a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32, ux, uz, len));
        }
        if merged.len() > 1 {
            let first = merged[0];
            let last = *merged.last().unwrap();
            if first.4 * last.4 + first.5 * last.5 > 0.995 {
                let (dx2, dz2) = (first.2 - last.0, first.3 - last.1);
                let len2 = (dx2 * dx2 + dz2 * dz2).sqrt();
                if len2 >= 1.0 {
                    merged[0] = (last.0, last.1, first.2, first.3, dx2 / len2, dz2 / len2, len2);
                    merged.pop();
                }
            }
        }
        edges.clear();
        edges.extend(merged.iter().copied().filter(|e| e.6 >= 80.0));
        if edges.len() < 2 {
            continue;
        }
        let mut spans: Vec<Span> = Vec::new();
        for ia in 0..edges.len() {
            let (ax, az, _, _, uax, uaz, la) = edges[ia];
            for ib in (ia + 1)..edges.len() {
                let (cx, cz, dx_, dz_, ubx, ubz, _) = edges[ib];
                if uax * ubx + uaz * ubz > -0.95 {
                    continue;
                }
                let nx = -uaz;
                let nz = uax;
                let signed_perp = (cx - ax) * nx + (cz - az) * nz;
                let perp = signed_perp.abs();
                if !(15.0..=150.0).contains(&perp) {
                    continue;
                }
                let t_c = (cx - ax) * uax + (cz - az) * uaz;
                let t_d = (dx_ - ax) * uax + (dz_ - az) * uaz;
                let lo = t_c.min(t_d).max(0.0);
                let hi = t_c.max(t_d).min(la);
                let ov = hi - lo;
                if ov < 80.0 {
                    continue;
                }
                let sign = if signed_perp >= 0.0 { 1.0 } else { -1.0 };
                let (snx, snz) = (sign * nx, sign * nz);
                let samples = ((ov / 20.0) as i32).max(4);
                let mut inb = 0i32;
                let mut road_pairs = 0i32;
                let mut crossings = 0i32;
                let mut street_crossings = 0i32;
                let mut both_open = 0i32;
                let mut max_clear_h = i32::MIN;
                let out_d = perp * 0.5 + 25.0;
                for s in 0..=samples {
                    let t = lo + ov * (s as f32 / samples as f32);
                    let mx = ax + uax * t + snx * (perp * 0.5);
                    let mz = az + uaz * t + snz * (perp * 0.5);
                    let (x1, z1) = (mx - snx * out_d, mz - snz * out_d);
                    let (x2, z2) = (mx + snx * out_d, mz + snz * out_d);
                    let (c1, c2) = (cls_at(x1, z1), cls_at(x2, z2));
                    if c1 == 255 || c2 == 255 {
                        continue;
                    }
                    inb += 1;
                    if matches!(c1, ROAD | PAVEMENT | GRASS_HERE) && matches!(c2, ROAD | PAVEMENT | GRASS_HERE) {
                        both_open += 1;
                    }
                    if c1 != ROAD || c2 != ROAD {
                        continue;
                    }
                    road_pairs += 1;
                    // A switchback can put road on both sides of a building, several metres apart in height.
                    if (ground_at(x2, z2) - ground_at(x1, z1)).abs() > 2.0 * out_d * SKYBRIDGE_MAX_ROAD_GRADE {
                        continue;
                    }
                    crossings += 1;
                    if matches!(cls_at(mx, mz), ROAD | PAVEMENT) {
                        street_crossings += 1;
                    }
                    if let Some(h) = height_at(mx, mz) {
                        max_clear_h = max_clear_h.max(h);
                    }
                }
                if inb >= 3 && both_open * 10 >= inb * 6 {
                    // A genuine elevated skybridge must have a deck above SKYBRIDGE_CLEAR, cross >= 2 road samples
                    // (filtering out single-point corner touches), and for wider spans (> 5.5 m) either sit over public
                    // street right-of-way (PAVEMENT/ROAD) or span a wide arterial (>= 5 road samples).
                    let has_deck = max_clear_h >= SKYBRIDGE_CLEAR + 8;
                    let wide_ok = if perp <= 55.0 {
                        crossings >= 2
                    } else if perp <= 100.0 {
                        crossings >= 2 && (street_crossings >= 2 || crossings >= 5)
                    } else {
                        ring.len() > 4 && road_pairs < inb && (street_crossings >= 2 || crossings >= 5)
                    };
                    // A skybridge joins something: at least one end of the span runs into a building (the rest of its own
                    // footprint, or the next one). A house standing on its own between two roads (the Presidio's, whose
                    // ground is PAVEMENT for want of parcels, #425) joins nothing, and the road beside it runs on past its
                    // ends instead of stopping at them as a street crossing under a bridge does.
                    let beyond = [lo - 25.0, lo - 50.0, hi + 25.0, hi + 50.0];
                    let joined = beyond.iter().any(|&t| in_building(ax + uax * t + snx * perp * 0.5, az + uaz * t + snz * perp * 0.5));
                    let road_past = |side: f32, t: f32| {
                        let d = perp * 0.5 + side * out_d;
                        cls_at(ax + uax * t + snx * d, az + uaz * t + snz * d) == ROAD
                    };
                    let alone = !joined && [-1.0f32, 1.0].iter().any(|&side| beyond.iter().any(|&t| road_past(side, t)));
                    let cross = has_deck && wide_ok && !alone;
                    let p0 = [ax + uax * lo + snx * (perp * 0.5), az + uaz * lo + snz * (perp * 0.5)];
                    let p1 = [ax + uax * hi + snx * (perp * 0.5), az + uaz * hi + snz * (perp * 0.5)];
                    spans.push(Span { bldg: bi, ax: p0[0], az: p0[1], ux: uax, uz: uaz, len: ov, perp, p0, p1, cross, alone });
                }
            }
        }
        // Propagate to connected narrow spans of the same building (e.g. Pier 39's L-shaped skybridge legs
        // meeting at a corner), without spilling into wide main building wings.
        loop {
            let mut changed = false;
            for i in 0..spans.len() {
                if spans[i].cross || spans[i].alone || spans[i].perp > 55.0 {
                    continue;
                }
                let (p0, p1) = (spans[i].p0, spans[i].p1);
                let hits = spans.iter().any(|s| {
                    s.cross && s.perp <= 55.0 && [p0, p1].iter().any(|a| [s.p0, s.p1].iter().any(|b| {
                        let (dx, dz) = (a[0] - b[0], a[1] - b[1]);
                        dx * dx + dz * dz < 65.0 * 65.0
                    }))
                });
                if hits {
                    spans[i].cross = true;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        for i in 0..spans.len() {
            if !spans[i].cross {
                continue;
            }
            let s = &spans[i];
            // Extend any endpoint that meets another narrow skybridge span so L-shaped elbows are seamlessly covered.
            let end_conn = |pt: [f32; 2]| {
                s.perp <= 55.0
                    && spans.iter().enumerate().any(|(j, o)| {
                        j != i && o.cross && o.perp <= 55.0 && [o.p0, o.p1].iter().any(|b| {
                            let (dx, dz) = (pt[0] - b[0], pt[1] - b[1]);
                            dx * dx + dz * dz < 65.0 * 65.0
                        })
                    })
            };
            let ext0 = if end_conn(s.p0) { s.perp } else { 0.0 };
            let ext1 = if end_conn(s.p1) { s.perp } else { 0.0 };
            let ax = s.ax - s.ux * ext0;
            let az = s.az - s.uz * ext0;
            let len = s.len + ext0 + ext1;
            let half_w = s.perp * 0.5 + 3.0;
            let bx = ax + s.ux * len;
            let bz = az + s.uz * len;
            let pad = half_w.ceil() as i32 + 2;
            out.push(Skybridge {
                bldg: s.bldg,
                ax,
                az,
                ux: s.ux,
                uz: s.uz,
                len,
                half_w,
                low: [ax.min(bx).floor() as i32 - pad, az.min(bz).floor() as i32 - pad],
                high: [ax.max(bx).ceil() as i32 + pad, az.max(bz).ceil() as i32 + pad],
            });
        }
    }
    out
}

#[derive(Default)]
pub(super) struct CleanGroundScratch {
    cls_grid: Vec<u8>,
    src: Vec<i16>,
    h_pad: Vec<i16>,
    h_pref: Vec<i16>,
    h_suff: Vec<i16>,
    v_prev_suff: Vec<i16>,
    v_cur_raw: Vec<i16>,
    v_cur_pref: Vec<i16>,
    v_cur_suff: Vec<i16>,
    v_next_raw: Vec<i16>,
    v_next_pref: Vec<i16>,
    v_next_suff: Vec<i16>,
    changed: Vec<(usize, i32, i32, i16)>,
}

thread_local! {
    static CLEAN_GROUND_SCRATCH: std::cell::RefCell<CleanGroundScratch> = std::cell::RefCell::new(CleanGroundScratch::default());
    static SIDEWALK_SCRATCH: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Heal enclosed DEM sinkholes, BART/subway stairwell pits, and narrow sidewalk/road trenches on `Pack::ground`
/// without flattening real hills, cliffs, highway underpasses/tunnels, or outdoor stairways connecting two grades.
pub(super) fn clean_ground(p: &mut Pack) {
    let gw = p.gw as usize;
    if p.gstep <= 0 || p.tstep <= 0 || gw < 5 || p.tw < 5 || p.ground.len() != gw * gw {
        return;
    }
    let gwi = gw as i32;
    let gn = gw * gw;
    let is_street = |c: u8| c & BUILT == 0 && matches!(c & 7, ROAD | PAVEMENT);
    let is_pit_fill = |c: u8| c & BUILT == 0 && matches!(c & 7, ROAD | PAVEMENT | GRASS_HERE | YARD);

    const AXES: [(i32, i32); 4] = [(1, 0), (0, 1), (1, 1), (1, -1)];
    const R: usize = 14;
    CLEAN_GROUND_SCRATCH.with(|cell| {
    let mut guard = cell.borrow_mut();
    let CleanGroundScratch {
        cls_grid: cls_grid_vec,
        src: src_vec,
        h_pad,
        h_pref,
        h_suff,
        v_prev_suff,
        v_cur_raw,
        v_cur_pref,
        v_cur_suff,
        v_next_raw,
        v_next_pref,
        v_next_suff,
        changed: changed_list,
    } = &mut *guard;
    if cls_grid_vec.len() < gn { cls_grid_vec.resize(gn, 0); }
    if src_vec.len() < gn { src_vec.resize(gn, 0); }
    let cls_grid = &mut cls_grid_vec[..gn];
    let src = &mut src_vec[..gn];
    if p.gstep % p.tstep == 0 {
        let ratio = p.gstep / p.tstep;
        let ti0 = (p.gx0 - p.tx0).div_euclid(p.tstep);
        let tj0 = (p.gz0 - p.tz0).div_euclid(p.tstep);
        let tw = p.tw;
        let twu = tw as usize;
        for gj in 0..gwi {
            let tj = tj0 + gj * ratio;
            let row = gj as usize * gw;
            if tj < 0 || tj >= tw {
                cls_grid[row..row + gw].fill(GRASS_HERE);
                continue;
            }
            let trow = tj as usize * twu;
            for gi in 0..gwi {
                let ti = ti0 + gi * ratio;
                cls_grid[row + gi as usize] = if ti >= 0 && ti < tw { p.class[trow + ti as usize] } else { GRASS_HERE };
            }
        }
    } else {
        for gj in 0..gwi {
            let z = p.gz0 + gj * p.gstep;
            let row = gj as usize * gw;
            for gi in 0..gwi {
                let x = p.gx0 + gi * p.gstep;
                cls_grid[row + gi as usize] = p.cell(x, z).map_or(GRASS_HERE, |k| p.class[k]);
            }
        }
    }

    // Pass A: Narrow road/sidewalk potholes and slit trenches (radius <= 2 m), skipping stairways (`STEPS`).
    // Border cells (`gi == 0 | gw-1` or `gj == 0 | gw-1`) can bridge at most 1 axis, never >= 2.
    src.copy_from_slice(&p.ground);
    for gj in 1..gwi - 1 {
        let row = gj as usize * gw;
        for gi in 1..gwi - 1 {
            let k = row + gi as usize;
            let c = cls_grid[k];
            let cur = src[k];
            if cur <= 5 || !is_street(c) || c & STEPS != 0 {
                continue;
            }
            let min_need = cur.saturating_add(5);
            let mut bridges = [(cur, 0i32); 4];
            let mut bn = 0usize;
            for (ai, &(dx, dy)) in AXES.iter().enumerate() {
                if bn + (4 - ai) < 2 {
                    break;
                }
                let scan_side = |sx: i32, sy: i32| -> Option<(i16, i32, i32)> {
                    let mut best = i16::MIN;
                    let mut best_d = 1i32;
                    let mut rim = 0i32;
                    let mut prev = cur;
                    for d in 1..=2 {
                        let nx = gi + sx * d;
                        let ny = gj + sy * d;
                        if nx < 0 || nx >= gwi || ny < 0 || ny >= gwi {
                            return None;
                        }
                        let nk = ny as usize * gw + nx as usize;
                        let nc = cls_grid[nk];
                        if nc & 7 == WATER_HERE || src[nk] <= 5 {
                            return None;
                        }
                        if !is_pit_fill(nc) || nc & STEPS != 0 {
                            continue;
                        }
                        let nv = src[nk];
                        rim = rim.max(nv as i32 - prev as i32);
                        prev = nv;
                        if nv > best {
                            best = nv;
                            best_d = d;
                        }
                    }
                    (best >= min_need).then_some((best, best_d, rim))
                };
                if let (Some((ph, pd, pr)), Some((nh, nd, nr))) = (scan_side(dx, dy), scan_side(-dx, -dy)) {
                    let interp = ((ph as i32 * nd + nh as i32 * pd) / (pd + nd)) as i16;
                    bridges[bn] = (interp.min(ph.min(nh)), pr.max(nr));
                    bn += 1;
                }
            }
            if bn >= 2 {
                bridges[..bn].sort_unstable_by_key(|b| std::cmp::Reverse(b.0));
                let (b2, r2) = bridges[1];
                if b2 as i32 - cur as i32 >= 5 && r2 >= 4 {
                    p.ground[k] = b2;
                }
            }
        }
    }

    // Pass B: Enclosed road craters & BART/subway stairwell pits (up to 14 m radius), requiring all 4 axes
    // to bridge onto surrounding street/sidewalk rims (`street_axes >= 3`). Because road tunnels, highway cuts,
    // and outdoor hill stairways stay open along at least one axis, they never satisfy `bn == 4`.
    // Exact Van Herk / Gil-Werman 14-sample horizontal + 14-row-blocked vertical max filters reject >98% of
    // non-pit cells in O(1) before any ray scan, and iterations 1..3 only re-scan the ±14 halo of changed cells.
    let eval_cell = |gi: i32, gj: i32, src: &[i16], cls_grid: &[u8]| -> Option<i16> {
        let k = gj as usize * gw + gi as usize;
        let cur = src[k];
        let mut targets = [0i16; 4];
        let mut bn = 0usize;
        let mut street_axes = 0usize;
        let mut max_rim = 0i32;
        for &(dx, dy) in &AXES {
            let scan_ray = |sx: i32, sy: i32| -> Option<(i16, i32, i32, bool)> {
                let mut best_h = i16::MIN;
                let mut best_d = 1i32;
                let mut best_street = false;
                let mut rim = 0i32;
                let mut prev = cur;
                for d in 1..=14 {
                    let nx = gi + sx * d;
                    let ny = gj + sy * d;
                    if nx < 0 || nx >= gwi || ny < 0 || ny >= gwi {
                        break;
                    }
                    let nk = ny as usize * gw + nx as usize;
                    let nc = cls_grid[nk];
                    let nv = src[nk];
                    if nc & 7 == WATER_HERE || nv <= 5 {
                        break;
                    }
                    if !is_pit_fill(nc) {
                        continue;
                    }
                    if nc & STEPS == 0 {
                        let step_jump = nv as i32 - prev as i32;
                        let rise = nv as i32 - cur as i32;
                        // Exact equivalence for rise >= 0, d > 0: floor(rise * 10 / d) >= 25 <=> rise * 2 >= 5 * d.
                        let eff_rim = if rise >= 8 && rise * 2 >= 5 * d {
                            step_jump.max(7)
                        } else {
                            step_jump
                        };
                        rim = rim.max(eff_rim);
                        prev = nv;
                        let st = is_street(nc);
                        if st && nv > cur + 5 {
                            best_street = true;
                        }
                        if nv > best_h {
                            best_h = nv;
                            best_d = d;
                        }
                    }
                }
                (best_h > cur + 5).then_some((best_h, best_d, rim, best_street))
            };
            let Some((ph, pd, pr, ps)) = scan_ray(dx, dy) else {
                break;
            };
            let Some((nh, nd, nr, ns)) = scan_ray(-dx, -dy) else {
                break;
            };
            let interp = ((ph as i32 * nd + nh as i32 * pd) / (pd + nd)) as i16;
            targets[bn] = interp;
            bn += 1;
            if ps || ns {
                street_axes += 1;
            }
            max_rim = max_rim.max(pr.min(nr));
        }
        if bn == 4 && street_axes >= 3 && max_rim >= 7 {
            targets.sort_unstable();
            let fill = ((targets[1] as i32 + targets[2] as i32) / 2) as i16;
            if fill as i32 - cur as i32 >= 6 {
                return Some(fill);
            }
        }
        None
    };

    let build_vblock = |block_idx: usize, raw: &mut [i16], pref: &mut [i16], suff: &mut [i16], src: &[i16], cls_grid: &[u8]| {
        let j_start = block_idx * R;
        for o in 0..R {
            let dst = &mut raw[o * gw..(o + 1) * gw];
            let j = j_start + o;
            if j >= gw {
                dst.fill(i16::MIN);
            } else {
                let row = j * gw;
                let s_row = &src[row..row + gw];
                let c_row = &cls_grid[row..row + gw];
                for i in 0..gw {
                    let nc = c_row[i];
                    let nv = s_row[i];
                    dst[i] = if nv > 5 && nc & 7 != WATER_HERE && is_pit_fill(nc) && nc & STEPS == 0 { nv } else { i16::MIN };
                }
            }
        }
        pref[..gw].copy_from_slice(&raw[..gw]);
        for o in 1..R {
            let (prev_part, cur_part) = pref.split_at_mut(o * gw);
            let p_prev = &prev_part[(o - 1) * gw..o * gw];
            let r_cur = &raw[o * gw..(o + 1) * gw];
            let p_cur = &mut cur_part[..gw];
            for i in 0..gw {
                p_cur[i] = p_prev[i].max(r_cur[i]);
            }
        }
        suff[(R - 1) * gw..R * gw].copy_from_slice(&raw[(R - 1) * gw..R * gw]);
        for o in (0..R - 1).rev() {
            let (cur_part, next_part) = suff.split_at_mut((o + 1) * gw);
            let s_cur = &mut cur_part[o * gw..(o + 1) * gw];
            let s_next = &next_part[..gw];
            let r_cur = &raw[o * gw..(o + 1) * gw];
            for i in 0..gw {
                s_cur[i] = s_next[i].max(r_cur[i]);
            }
        }
    };

    let build_h_van_herk = |row_raw: &[i16], pad: &mut [i16], pref: &mut [i16], suff: &mut [i16]| {
        let len = gw + 2 * R;
        pad[..R].fill(i16::MIN);
        pad[R..R + gw].copy_from_slice(row_raw);
        pad[R + gw..len].fill(i16::MIN);
        let mut b = 0usize;
        while b < len {
            let end = (b + R).min(len);
            let mut m = pad[b];
            pref[b] = m;
            for idx in (b + 1)..end {
                m = m.max(pad[idx]);
                pref[idx] = m;
            }
            let mut m = pad[end - 1];
            suff[end - 1] = m;
            for idx in (b..end - 1).rev() {
                m = m.max(pad[idx]);
                suff[idx] = m;
            }
            b = end;
        }
    };

    src.copy_from_slice(&p.ground);
    let pad_len = gw + 2 * R;
    if h_pad.len() < pad_len { h_pad.resize(pad_len, i16::MIN); }
    if h_pref.len() < pad_len { h_pref.resize(pad_len, i16::MIN); }
    if h_suff.len() < pad_len { h_suff.resize(pad_len, i16::MIN); }
    let v_len = R * gw;
    for v in [&mut *v_prev_suff, &mut *v_cur_raw, &mut *v_cur_pref, &mut *v_cur_suff, &mut *v_next_raw, &mut *v_next_pref, &mut *v_next_suff] {
        if v.len() < v_len { v.resize(v_len, i16::MIN); }
    }
    let (mut y_lo, mut y_hi, mut x_lo, mut x_hi) = (1usize, gw - 2, 1usize, gw - 2);
    for iter in 0..4 {
        changed_list.clear();
        let box_cells = (y_hi + 1 - y_lo) * (x_hi + 1 - x_lo);
        if iter > 0 && box_cells * 4 < gn {
            // Small ±14 halo around previous iteration's changes: horizontal Van Herk over full row or direct scan.
            for gj in y_lo..=y_hi {
                let row = gj * gw;
                for gi in x_lo..=x_hi {
                    let k = row + gi;
                    let cur = src[k];
                    if cur <= 5 || !is_pit_fill(cls_grid[k]) {
                        continue;
                    }
                    if let Some(fill) = eval_cell(gi as i32, gj as i32, src, cls_grid) {
                        changed_list.push((k, gi as i32, gj as i32, fill));
                    }
                }
            }
        } else {
            let b_first = y_lo / R;
            let b_last = y_hi / R;
            let n_blocks = gw.div_ceil(R);
            if b_first == 0 {
                v_prev_suff[..v_len].fill(i16::MIN);
            } else {
                build_vblock(b_first - 1, &mut v_cur_raw[..v_len], &mut v_cur_pref[..v_len], &mut v_prev_suff[..v_len], src, cls_grid);
            }
            build_vblock(b_first, &mut v_cur_raw[..v_len], &mut v_cur_pref[..v_len], &mut v_cur_suff[..v_len], src, cls_grid);
            for blk in b_first..=b_last {
                if blk + 1 < n_blocks {
                    build_vblock(blk + 1, &mut v_next_raw[..v_len], &mut v_next_pref[..v_len], &mut v_next_suff[..v_len], src, cls_grid);
                } else {
                    v_next_pref[..v_len].fill(i16::MIN);
                    v_next_suff[..v_len].fill(i16::MIN);
                }
                let j_base = blk * R;
                let o_lo = y_lo.saturating_sub(j_base);
                let o_hi = (y_hi - j_base).min(R - 1);
                for o in o_lo..=o_hi {
                    let gj = j_base + o;
                    let row = gj * gw;
                    build_h_van_herk(&v_cur_raw[o * gw..(o + 1) * gw], &mut h_pad[..pad_len], &mut h_pref[..pad_len], &mut h_suff[..pad_len]);
                    let up_a = &v_prev_suff[o * gw..(o + 1) * gw];
                    let up_b = if o > 0 { &v_cur_pref[(o - 1) * gw..o * gw] } else { up_a };
                    let dn_b = &v_next_pref[o * gw..(o + 1) * gw];
                    let dn_a = if o + 1 < R { &v_cur_suff[(o + 1) * gw..(o + 2) * gw] } else { dn_b };
                    for gi in x_lo..=x_hi {
                        let k = row + gi;
                        let cur = src[k];
                        if cur <= 5 || !is_pit_fill(cls_grid[k]) {
                            continue;
                        }
                        let need = cur.saturating_add(5);
                        if h_suff[gi].max(h_pref[gi + R - 1]) <= need { continue; }
                        if h_suff[gi + R + 1].max(h_pref[gi + 2 * R]) <= need { continue; }
                        if up_a[gi].max(up_b[gi]) <= need { continue; }
                        if dn_a[gi].max(dn_b[gi]) <= need { continue; }
                        if let Some(fill) = eval_cell(gi as i32, gj as i32, src, cls_grid) {
                            changed_list.push((k, gi as i32, gj as i32, fill));
                        }
                    }
                }
                if blk < b_last {
                    std::mem::swap(v_prev_suff, v_cur_suff);
                    std::mem::swap(v_cur_raw, v_next_raw);
                    std::mem::swap(v_cur_pref, v_next_pref);
                    std::mem::swap(v_cur_suff, v_next_suff);
                }
            }
        }
        if changed_list.is_empty() {
            break;
        }
        let (mut ny_lo, mut ny_hi, mut nx_lo, mut nx_hi) = (gw, 0usize, gw, 0usize);
        for &(k, gi, gj, fill) in changed_list.iter() {
            p.ground[k] = fill;
            src[k] = fill;
            let (giu, gju) = (gi as usize, gj as usize);
            if gju < ny_lo { ny_lo = gju; }
            if gju > ny_hi { ny_hi = gju; }
            if giu < nx_lo { nx_lo = giu; }
            if giu > nx_hi { nx_hi = giu; }
        }
        y_lo = ny_lo.saturating_sub(R).max(1);
        y_hi = (ny_hi + R).min(gw - 2);
        x_lo = nx_lo.saturating_sub(R).max(1);
        x_hi = (nx_hi + R).min(gw - 2);
    }
    });
}

#[derive(Default)]
pub(super) struct MoundScratch {
    flags: Vec<u8>,
    src: Vec<i16>,
    core: Vec<u8>,
    seen: Vec<u8>,
    in_comp: Vec<u8>,
    u_buf: Vec<f32>,
    queue: Vec<usize>,
    comp: Vec<usize>,
    ring: Vec<usize>,
}

thread_local! {
    static MOUND_SCRATCH: RefCell<MoundScratch> = RefCell::new(MoundScratch::default());
}

/// Safe, bounded load-time stopgap for compact lidar mounds left on streets and sidewalks in existing `BAY1` packs (#1115).
///
/// Unlike an unconstrained plane fit or hard skirt cutoff, every accepted mound is lowered solely by discrete harmonic
/// (Laplacian) interpolation from its surrounding lower street boundary (`ground[c] = min(ground[c], round(u[c]))`).
/// By the discrete maximum principle, `u[c]` is strictly bounded between the minimum and maximum of its open street
/// boundary, making it mathematically impossible to dig potholes or overshoot into cliffs.
///
/// Safety gates ensure split-level hillside roads (`196_286`, `212_296`), convex hill crests (`216_283`, `206_290`),
/// one-sided banks (`192_274`, `212_272`), surveyed `STEPS`, buildings, and waterfronts are preserved untouched:
///   - Compact footprint (`<= 64 m²`), never crossing water or `STEPS`.
///   - Opposite-side lower street enclosure along at least one axis + steep drop (`>= 40%/m`), rejecting smooth crests
///     and one-sided retaining walls.
///   - Skirt expanded smoothly down to 0 cm residual before solving the harmonic PDE so no hard rim step remains.
pub(super) fn level_street_mounds(p: &mut Pack) {
    let gw = p.gw as usize;
    if p.gstep != 10 || p.tstep != 5 || gw < 16 || p.tw < 16 || p.ground.len() != gw * gw {
        return;
    }
    let gwi = gw as i32;
    let gn = gw * gw;
    const FLAG_STREET: u8 = 1;
    const FLAG_LEAFY_SW: u8 = 2;
    const FLAG_BLDG: u8 = 4;
    const FLAG_GUARD: u8 = 8; // water, shallow shore, or surveyed STEPS
    const AXES: [(i32, i32); 4] = [(1, 0), (0, 1), (1, 1), (1, -1)];
    const R_SCAN: i32 = 8;
    const MAX_COMP_CELLS: usize = 96;

    MOUND_SCRATCH.with(|cell| {
        let mut s = cell.borrow_mut();
        let MoundScratch { flags, src, core, seen, in_comp, u_buf, queue, comp, ring } = &mut *s;
        if flags.len() < gn { flags.resize(gn, 0); }
        if src.len() < gn { src.resize(gn, 0); }
        if core.len() < gn { core.resize(gn, 0); }
        if seen.len() < gn { seen.resize(gn, 0); }
        if in_comp.len() < gn { in_comp.resize(gn, 0); }
        if u_buf.len() < gn { u_buf.resize(gn, 0.0); }
        let flags = &mut flags[..gn];
        let src = &mut src[..gn];
        let core = &mut core[..gn];
        let seen = &mut seen[..gn];
        let in_comp = &mut in_comp[..gn];
        let u_buf = &mut u_buf[..gn];
        src.copy_from_slice(&p.ground);
        flags.fill(0);
        core.fill(0);
        seen.fill(0);
        in_comp.fill(0);

        let tw = p.tw;
        let twu = tw as usize;
        let ti0 = (p.gx0 - p.tx0).div_euclid(p.tstep);
        let tj0 = (p.gz0 - p.tz0).div_euclid(p.tstep);
        for gj in 0..gwi {
            let tj = tj0 + gj * 2;
            let row = gj as usize * gw;
            if tj < 0 || tj >= tw {
                continue;
            }
            let trow = tj as usize * twu;
            for gi in 0..gwi {
                let ti = ti0 + gi * 2;
                if ti < 0 || ti >= tw {
                    continue;
                }
                let k = row + gi as usize;
                let tk = trow + ti as usize;
                let c = p.class[tk];
                let gv = src[k];
                let top_v = p.top[tk];
                let sort = c & 7;
                if sort == WATER_HERE || gv <= 5 || (sort == PAVEMENT && c & STEPS != 0) {
                    flags[k] = FLAG_GUARD;
                } else if c & BUILT != 0 || (top_v != NONE && top_v as i32 > gv as i32 + 18 && c & CANOPY == 0) {
                    flags[k] = FLAG_BLDG;
                } else if matches!(sort, ROAD | PAVEMENT) {
                    flags[k] = FLAG_STREET;
                } else if sort == GRASS_HERE && c & CANOPY != 0 {
                    flags[k] = FLAG_LEAFY_SW;
                }
            }
        }
        // Protect surveyed elevated bridges and their 12 m approach abutments (e.g. Williams Ave 212_296).
        let (bsegs, bpiers) = STATE.with(|st| state_with_ref(&st.bridges, |b| {
            b.for_box(p.gx0 - 120, p.gz0 - 120, p.gx0 + (gwi - 1) * 10 + 120, p.gz0 + (gwi - 1) * 10 + 120)
        }));
        if !bsegs.is_empty() {
            queue.clear();
            for gj in 0..gwi {
                let wz = (p.gz0 + gj * 10) as f32;
                let row = gj as usize * gw;
                for gi in 0..gwi {
                    let wx = (p.gx0 + gi * 10) as f32;
                    let cb = bridges::eval_slice(&bsegs, &bpiers, wx, wz, 1);
                    if cb.has_deck() {
                        let k = row + gi as usize;
                        flags[k] = FLAG_GUARD;
                        queue.push(k);
                    }
                }
            }
            // Dilate bridge guard by 12 m (12 samples) so grounded abutments stay untouched.
            for &bk in queue.iter() {
                let bi = (bk % gw) as i32;
                let bj = (bk / gw) as i32;
                let j_lo = (bj - 12).max(0);
                let j_hi = (bj + 12).min(gwi - 1);
                let i_lo = (bi - 12).max(0);
                let i_hi = (bi + 12).min(gwi - 1);
                for nj in j_lo..=j_hi {
                    let nrow = nj as usize * gw;
                    let dj = nj - bj;
                    for ni in i_lo..=i_hi {
                        let di = ni - bi;
                        if di * di + dj * dj <= 144 {
                            flags[nrow + ni as usize] = FLAG_GUARD;
                        }
                    }
                }
            }
        }
        // Keep FLAG_LEAFY_SW only within 2 m of FLAG_STREET (sidewalk tree crowns baked into DEM, not park interiors).
        for gj in 0..gwi {
            let row = gj as usize * gw;
            for gi in 0..gwi {
                let k = row + gi as usize;
                if flags[k] != FLAG_LEAFY_SW {
                    continue;
                }
                let mut near_street = false;
                'search: for dj in -2..=2i32 {
                    let nj = gj + dj;
                    if nj < 0 || nj >= gwi { continue; }
                    let nrow = nj as usize * gw;
                    for di in -2..=2i32 {
                        let ni = gi + di;
                        if ni >= 0 && ni < gwi && flags[nrow + ni as usize] == FLAG_STREET {
                            near_street = true;
                            break 'search;
                        }
                    }
                }
                if !near_street {
                    flags[k] = 0;
                }
            }
        }

        // Step 1: Identify mound core cells enclosed by lower street anchors along opposite directions with steep drops.
        for gj in 2..gwi - 2 {
            let row = gj as usize * gw;
            for gi in 2..gwi - 2 {
                let k = row + gi as usize;
                let fl = flags[k];
                if fl != FLAG_STREET && fl != FLAG_LEAFY_SW {
                    continue;
                }
                let cur = src[k] as i32;
                let mut chords = [0i32; 4];
                let mut bn = 0usize;
                let mut steep_dirs = 0usize;
                let mut two_sided_steep = false;
                let mut bldg_blocked = 0usize;
                for &(dx, dy) in &AXES {
                    let diag = dx != 0 && dy != 0;
                    let steep_thresh = if diag { 5 } else { 4 };
                    let scan = |sx: i32, sy: i32| -> (Option<(i32, i32)>, bool, bool) {
                        let mut best_h = i32::MAX;
                        let mut best_d = 1i32;
                        let mut prev = cur;
                        let mut prev_street = false;
                        let mut had_steep = false;
                        let mut hit_bldg = false;
                        for d in 1..=R_SCAN {
                            let nx = gi + sx * d;
                            let ny = gj + sy * d;
                            if nx < 0 || nx >= gwi || ny < 0 || ny >= gwi {
                                break;
                            }
                            let nk = ny as usize * gw + nx as usize;
                            let nf = flags[nk];
                            let nv = src[nk] as i32;
                            if nf == FLAG_GUARD {
                                return (None, false, false);
                            }
                            if nf == FLAG_BLDG {
                                hit_bldg = true;
                                // A single lower sidewalk sample right before a building wall whose ground is at or
                                // below that sidewalk (e.g. 48th Ave) is a valid street anchor, not a 1-cell pothole.
                                if prev_street && d >= 2 && nv <= prev + 1 && prev < best_h {
                                    best_h = prev;
                                    best_d = d - 1;
                                }
                                break;
                            }
                            if nf == 0 {
                                // Stop at off-street terrain (both rising banks and downhill cliffs) so rays stay on street.
                                break;
                            }
                            if nv > cur + 1 {
                                // Uphill slope (e.g. convex hill shoulder): stop scanning this direction.
                                break;
                            }
                            let drop = prev - nv;
                            if drop >= steep_thresh {
                                had_steep = true;
                            }
                            // Require two consecutive lower FLAG_STREET samples (anchored at their max) so a single-cell
                            // lidar pothole next to normal asphalt (e.g. 186_292) can never anchor a false mound cut.
                            if nf == FLAG_STREET && prev_street && d >= 2 {
                                let sustained = prev.max(nv);
                                if sustained < best_h {
                                    best_h = sustained;
                                    best_d = d;
                                }
                            }
                            prev = nv;
                            prev_street = nf == FLAG_STREET;
                        }
                        // Require >= 30 cm prominence on each enclosing side so convex hill knees (187_265, 206_290)
                        // that only sit 0-20 cm above the flat side are never flagged.
                        let anchor = (best_h <= cur - 3).then_some((best_h, best_d));
                        (anchor, had_steep, hit_bldg)
                    };
                    let (a_pos, steep_pos, bldg_pos) = scan(dx, dy);
                    let (a_neg, steep_neg, bldg_neg) = scan(-dx, -dy);
                    if steep_pos { steep_dirs += 1; }
                    if steep_neg { steep_dirs += 1; }
                    if bldg_pos || bldg_neg { bldg_blocked += 1; }
                    if let (Some((ph, pd)), Some((nh, nd))) = (a_pos, a_neg) {
                        let interp = (ph * nd + nh * pd) / (pd + nd);
                        if cur - interp >= 3 {
                            chords[bn] = interp;
                            bn += 1;
                            if steep_pos && steep_neg {
                                two_sided_steep = true;
                            }
                        }
                    }
                }
                if steep_dirs < 1 {
                    continue;
                }
                if bn >= 2 || (bn == 1 && bldg_blocked >= 1 && steep_dirs >= 2) {
                    chords[..bn].sort_unstable();
                    let est = chords[bn / 2];
                    if cur - est >= 3 {
                        let prom = (cur - est).min(127) as u8;
                        core[k] = prom | if two_sided_steep { 128 } else { 0 };
                    }
                }
            }
        }

        // Step 2: Connected components + smooth skirt expansion + strict safety gates + discrete harmonic solve.
        let dirs: [(i32, i32); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];
        for gj0 in 2..gwi - 2 {
            for gi0 in 2..gwi - 2 {
                let k0 = gj0 as usize * gw + gi0 as usize;
                if core[k0] == 0 || seen[k0] != 0 {
                    continue;
                }
                comp.clear();
                queue.clear();
                seen[k0] = 1;
                queue.push(k0);
                while let Some(c) = queue.pop() {
                    comp.push(c);
                    let ci = (c % gw) as i32;
                    let cj = (c / gw) as i32;
                    for &(dx, dy) in &dirs {
                        let (ni, nj) = (ci + dx, cj + dy);
                        if ni < 1 || ni >= gwi - 1 || nj < 1 || nj >= gwi - 1 { continue; }
                        let nk = nj as usize * gw + ni as usize;
                        if core[nk] != 0 && seen[nk] == 0 {
                            seen[nk] = 1;
                            queue.push(nk);
                        }
                    }
                }
                if comp.len() > MAX_COMP_CELLS {
                    continue;
                }
                for &c in comp.iter() {
                    in_comp[c] = 1;
                }

                // Expand strictly descending skirt up to 2 rings down to 0 cm residual so no hard rim step remains.
                let mut oversized = false;
                for _ in 0..2 {
                    ring.clear();
                    for &c in comp.iter() {
                        let ci = (c % gw) as i32;
                        let cj = (c / gw) as i32;
                        let gc = src[c] as i32;
                        for &(dx, dy) in &dirs {
                            let (ni, nj) = (ci + dx, cj + dy);
                            if ni < 1 || ni >= gwi - 1 || nj < 1 || nj >= gwi - 1 { continue; }
                            let nk = nj as usize * gw + ni as usize;
                            if in_comp[nk] != 0 { continue; }
                            let nf = flags[nk];
                            if nf != FLAG_STREET && nf != FLAG_LEAFY_SW { continue; }
                            let gn_val = src[nk] as i32;
                            if gn_val >= gc { continue; }
                            let (mut out_sum, mut out_n) = (0i32, 0i32);
                            for &(ox, oy) in &dirs {
                                let (oi, oj) = (ni + ox, nj + oy);
                                if oi < 0 || oi >= gwi || oj < 0 || oj >= gwi { continue; }
                                let ok = oj as usize * gw + oi as usize;
                                if in_comp[ok] == 0
                                    && (flags[ok] == FLAG_STREET
                                        || (flags[ok] == FLAG_BLDG && (src[ok] as i32) <= gn_val - 2))
                                {
                                    out_sum += src[ok] as i32;
                                    out_n += 1;
                                }
                            }
                            if out_n > 0 && gn_val * out_n >= out_sum + out_n {
                                ring.push(nk);
                            }
                        }
                    }
                    if ring.is_empty() {
                        break;
                    }
                    ring.sort_unstable();
                    ring.dedup();
                    if comp.len() + ring.len() > MAX_COMP_CELLS + 24 {
                        oversized = true;
                        break;
                    }
                    for &nk in ring.iter() {
                        in_comp[nk] = 1;
                        comp.push(nk);
                    }
                }

                // Pick the mound peak by maximum local prominence (core[c] & 127), not raw elevation, so on a steep
                // SF hill street (e.g. 48th Ave at 30%) we evaluate enclosure at the actual lump instead of its
                // uphill tail. Require at least one cell with two-sided steep drops so one-sided hill knees
                // (e.g. 187_265) are never shaved.
                let mut peak_prom = 0u8;
                let mut has_two_sided_steep = false;
                let mut peak_h = src[k0] as i32;
                let mut peak_i = gi0;
                let mut peak_j = gj0;
                for &c in comp.iter() {
                    if core[c] & 128 != 0 {
                        has_two_sided_steep = true;
                    }
                    let pr = core[c] & 127;
                    let h = src[c] as i32;
                    if pr > peak_prom || (pr == peak_prom && h > peak_h) {
                        peak_prom = pr;
                        peak_h = h;
                        peak_i = (c % gw) as i32;
                        peak_j = (c / gw) as i32;
                    }
                }
                let mut b_total = 0usize;
                let mut b_street = 0usize;
                let mut b_bldg = 0usize;
                let mut b_bank_high = 0usize;
                let mut touches_guard = false;
                let (mut low_min_x, mut low_max_x) = (i32::MAX, i32::MIN);
                let (mut low_min_z, mut low_max_z) = (i32::MAX, i32::MIN);
                let (mut b_min_x, mut b_max_x) = (i32::MAX, i32::MIN);
                let (mut b_min_z, mut b_max_z) = (i32::MAX, i32::MIN);
                let mut b_min_street = i32::MAX;
                let mut b_max_street = i32::MIN;
                for &c in comp.iter() {
                    let ci = (c % gw) as i32;
                    let cj = (c / gw) as i32;
                    let hc = src[c] as i32;
                    for &(dx, dy) in &dirs {
                        let (ni, nj) = (ci + dx, cj + dy);
                        if ni < 0 || ni >= gwi || nj < 0 || nj >= gwi {
                            touches_guard = true;
                            continue;
                        }
                        let nk = nj as usize * gw + ni as usize;
                        if in_comp[nk] != 0 { continue; }
                        b_total += 1;
                        let nf = flags[nk];
                        let nv = src[nk] as i32;
                        if nf == FLAG_GUARD {
                            touches_guard = true;
                        } else if nf == FLAG_STREET {
                            b_street += 1;
                            b_min_street = b_min_street.min(nv);
                            b_max_street = b_max_street.max(nv);
                            b_min_x = b_min_x.min(ni);
                            b_max_x = b_max_x.max(ni);
                            b_min_z = b_min_z.min(nj);
                            b_max_z = b_max_z.max(nj);
                            // Reject components bordering a plunging embankment / retaining wall (>= 140%/m step
                            // between two untouched FLAG_STREET cells, e.g. 216_283 highway ramp).
                            for &(ox, oy) in &dirs {
                                let (oi, oj) = (ni + ox, nj + oy);
                                if oi < 0 || oi >= gwi || oj < 0 || oj >= gwi { continue; }
                                let ok = oj as usize * gw + oi as usize;
                                if in_comp[ok] == 0 && flags[ok] == FLAG_STREET && (src[ok] as i32 - nv).abs() >= 14 {
                                    touches_guard = true;
                                }
                            }
                            if nv <= peak_h - 3 {
                                low_min_x = low_min_x.min(ni);
                                low_max_x = low_max_x.max(ni);
                                low_min_z = low_min_z.min(nj);
                                low_max_z = low_max_z.max(nj);
                            }
                        } else if nf == FLAG_BLDG {
                            b_bldg += 1;
                            if nv <= peak_h - 4 {
                                low_min_x = low_min_x.min(ni);
                                low_max_x = low_max_x.max(ni);
                                low_min_z = low_min_z.min(nj);
                                low_max_z = low_max_z.max(nj);
                            }
                        } else if nf != FLAG_LEAFY_SW && nv >= hc {
                            b_bank_high += 1;
                        }
                    }
                }

                // San Francisco's steepest paved street is 31.5%: if the surrounding FLAG_STREET boundary spans
                // > 35%/m + 60 cm, this component bridges a split-level retaining wall or cliff (e.g. 202_253, 213_293).
                // A diagonal scan can find a peak with no street on its four-connected
                // boundary. Require the street samples before subtracting their extrema.
                let boundary_is_street_grade = b_street >= 3 && {
                    let b_span = (b_max_x - b_min_x).max(b_max_z - b_min_z).max(1);
                    (b_max_street - b_min_street) * 2 <= b_span * 7 + 12
                };
                let b_non_bldg = b_total.saturating_sub(b_bldg);
                let enclosed_opposite = (low_min_x < peak_i && low_max_x > peak_i)
                    || (low_min_z < peak_j && low_max_z > peak_j);
                let safe = !oversized
                    && !touches_guard
                    && has_two_sided_steep
                    && b_total >= 4
                    && boundary_is_street_grade
                    && b_non_bldg > 0
                    && b_street * 100 >= b_non_bldg * 80
                    && b_bank_high * 100 <= b_total * 10
                    && enclosed_opposite;

                if safe {
                    // Dirichlet ONLY on FLAG_STREET boundary cells; Neumann on FLAG_BLDG and off-street terrain
                    // (flags == 0) so a downhill hillside drop beside a road can never drag the road into a pothole.
                    for &c in comp.iter() {
                        u_buf[c] = src[c] as f32;
                        let ci = (c % gw) as i32;
                        let cj = (c / gw) as i32;
                        for &(dx, dy) in &dirs {
                            let nk = (cj + dy) as usize * gw + (ci + dx) as usize;
                            if in_comp[nk] == 0 && flags[nk] == FLAG_STREET {
                                u_buf[nk] = src[nk] as f32;
                            }
                        }
                    }
                    // 64 Gauss-Seidel iterations of discrete Laplace equation with a Lipschitz non-cliff obstacle
                    // against both untouched FLAG_STREET boundaries and interior neighbors so steep SF slopes
                    // (e.g. 48th Ave at 30%) feather smoothly without interior or boundary rim steps.
                    for _ in 0..64 {
                        for &c in comp.iter() {
                            let ci = (c % gw) as i32;
                            let cj = (c / gw) as i32;
                            let hc = src[c] as i32;
                            let (mut sum, mut w_sum) = (0.0f32, 0.0f32);
                            let mut floor = b_min_street as f32;
                            for &(dx, dy) in &dirs {
                                let nk = (cj + dy) as usize * gw + (ci + dx) as usize;
                                if in_comp[nk] == 0 && flags[nk] != FLAG_STREET {
                                    continue; // Neumann on buildings & off-street slopes
                                }
                                let old_step = (src[nk] as i32 - hc).max(0);
                                let max_step = (old_step + 1).max(3) as f32;
                                floor = floor.max(u_buf[nk] - max_step);
                                sum += u_buf[nk];
                                w_sum += 1.0;
                            }
                            if w_sum > 0.0 {
                                u_buf[c] = (sum / w_sum).max(floor).min(hc as f32);
                            }
                        }
                    }
                    // Pre-commit non-regression guard: abort if no cell dropped meaningfully or if any boundary
                    // step to an untouched adjacent FLAG_STREET cell would become a new >= 40% cliff/pothole
                    // (allowing 30% -> 40% on natural steep SF slopes, while blocking flat-road steps and dips).
                    let mut max_drop = 0i32;
                    for &c in comp.iter() {
                        let hc = src[c] as i32;
                        let new_c = (u_buf[c].round() as i32).max(b_min_street).min(hc);
                        max_drop = max_drop.max(hc - new_c);
                    }
                    let mut skip_repair = max_drop < 3;
                    if !skip_repair {
                        'check_cliff: for &c in comp.iter() {
                            let hc = src[c] as i32;
                            let new_c = (u_buf[c].round() as i32).max(b_min_street).min(hc);
                            let ci = (c % gw) as i32;
                            let cj = (c / gw) as i32;
                            for &(dx, dy) in &dirs {
                                let nk = (cj + dy) as usize * gw + (ci + dx) as usize;
                                if in_comp[nk] == 0 && flags[nk] != FLAG_STREET {
                                    continue;
                                }
                                let nb_old = src[nk] as i32;
                                let nb_new = if in_comp[nk] != 0 {
                                    (u_buf[nk].round() as i32).max(b_min_street).min(nb_old)
                                } else {
                                    nb_old
                                };
                                let old_step = nb_old - hc;
                                let new_step = nb_new - new_c;
                                if new_step >= 4 && new_step >= old_step + 2 {
                                    skip_repair = true;
                                    break 'check_cliff;
                                }
                            }
                        }
                    }
                    if !skip_repair {
                        for &c in comp.iter() {
                            let solved = (u_buf[c].round() as i32).max(b_min_street).min(src[c] as i32);
                            let new_g = solved.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
                            if new_g < p.ground[c] {
                                let lowered = p.ground[c] as i32 - new_g as i32;
                                p.ground[c] = new_g;
                                if lowered >= 2 && flags[c] == FLAG_LEAFY_SW {
                                    let ci = (c % gw) as i32;
                                    let cj = (c / gw) as i32;
                                    let tj_base = tj0 + cj * 2;
                                    let ti_base = ti0 + ci * 2;
                                    for dj in 0..2 {
                                        let tj = tj_base + dj;
                                        if tj < 0 || tj >= tw { continue; }
                                        for di in 0..2 {
                                            let ti = ti_base + di;
                                            if ti < 0 || ti >= tw { continue; }
                                            let tk = tj as usize * twu + ti as usize;
                                            if p.class[tk] & 7 == GRASS_HERE {
                                                p.class[tk] = (p.class[tk] & 248) | PAVEMENT;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                for &c in comp.iter() {
                    in_comp[c] = 0;
                }
            }
        }
    });
}

/// How far from a wall `clean_sidewalks` paves along wide streets (>= 11.5 m road span): 2.5 m.
pub(super) const SIDEWALK_WIDE: f32 = 25.0;

/// How far one sample of a yard's grey is evened out with the others round it, samples, twice over.
const YARD_REACH: usize = 7;
/// A yard is one of two greys, both under the walk's own: weathered concrete, or the grey of the lots by a motorway
/// where it was darker than this from above. (Not the step between them, which is a retaining wall's coping.)
const YARD_DARK: f32 = 6.5;
pub(super) const YARD_GREYS: [u8; 2] = [grey(6), grey(8)];

/// A yard's grey is one aerial picture's, a sample at a time: the shade that lay there that morning, the parked cars
/// and the noise of the picture between them. Drawn as they were they made a plaza a patchwork of 50 cm blocks (#2580).
/// Every sample is told by the yard within some 7 m of it.
pub(super) fn settle_yards(p: &mut Pack) {
    let tw = p.tw as usize;
    let paved = |class: u8, tint: u8| class & 7 == YARD && class & BUILT == 0 && (1..16).contains(&tint);
    if p.tstep != 5 || tw < 4 * YARD_REACH || !p.class.iter().zip(&p.tint).any(|(&c, &t)| paved(c, t)) {
        return;
    }
    // The greys and how many samples they are of: 15 * 15^4 is well inside 32 bits.
    let mut told: Vec<[u32; 2]> = p.class.iter().zip(&p.tint)
        .map(|(&c, &t)| if paved(c, t) { [u32::from(t), 1] } else { [0; 2] })
        .collect();
    let mut line = vec![[0u32; 2]; tw];
    for pass in 0..4 {
        // Rows, then columns, twice.
        let (along, across) = if pass % 2 == 0 { (1, tw) } else { (tw, 1) };
        for row in 0..tw {
            let from = row * across;
            let mut sum = [0u32; 2];
            for k in 0..YARD_REACH {
                for a in 0..2 { sum[a] += told[from + k * along][a]; }
            }
            for (k, out) in line.iter_mut().enumerate() {
                if k + YARD_REACH < tw {
                    for a in 0..2 { sum[a] += told[from + (k + YARD_REACH) * along][a]; }
                }
                *out = sum;
                if k >= YARD_REACH {
                    for a in 0..2 { sum[a] -= told[from + (k - YARD_REACH) * along][a]; }
                }
            }
            for (k, v) in line.iter().enumerate() { told[from + k * along] = *v; }
        }
    }
    for ((class, tint), [sum, n]) in p.class.iter().zip(&mut p.tint).zip(told) {
        if paved(*class, *tint) {
            *tint = YARD_GREYS[usize::from(sum as f32 > YARD_DARK * n as f32)];
        }
    }
}

/// Restore sidewalks (`PAVEMENT`) along street-facing building fronts where `bake.py` flood-filled `ROAD`
/// up to the building wall for lack of a surveyed curb on a wide street (e.g. west side of 7th St at 30 7th St).
/// Preserves narrow alleys (< 9 m across) and lets surveyed `kerbs.bin` boundaries win via `restored_sidewalk`.
pub(super) fn clean_sidewalks(p: &mut Pack) {
    if p.tstep <= 0 || p.tstep > 10 || p.tw < 5 || p.buildings.is_empty() || p.class.is_empty() {
        return;
    }
    const SIDEWALK_MED: f32 = 20.0;  // 2.0 m along medium streets (9.0..11.5 m road span)
    const PAD: i32 = 28;
    let tw = p.tw;
    let tstep = p.tstep;
    let half = tstep / 2;
    let mut mark = Vec::new();
    SIDEWALK_SCRATCH.with(|cell| {
    let mut orig_vec = cell.borrow_mut();
    orig_vec.clear();
    orig_vec.extend_from_slice(&p.class);
    let orig_class = orig_vec.as_slice();

    for bi in 0..p.buildings.len() {
        let b = &p.buildings[bi];
        if !b.stands() { continue; }
        let mut start = 0usize;
        let first = b.first;
        let count = b.count;
        for idx in 0..count {
            let a = p.verts[first + idx];
            let last = a[2] & 4 != 0 || idx + 1 == count;
            let c = if last { p.verts[first + start] } else { p.verts[first + idx + 1] };
            if last {
                start = idx + 1;
            }
            if a[2] & 2 == 0 {
                continue;
            }
            let len = p.edge_len[first + idx];
            if len < 10.0 {
                continue;
            }
            let (ax, az, cx, cz) = (a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32);
            let (dx, dz) = (cx - ax, cz - az);
            let (mx, mz) = ((ax + cx) * 0.5, (az + cz) * 0.5);
            if p.in_skybridge(bi, mx, mz, 4.0) {
                continue;
            }
            let (n1x, n1z) = (-dz / len, dx / len);
            let out1 = !p.point_inside(b, (mx + n1x * 3.0).floor() as i32, (mz + n1z * 3.0).floor() as i32);
            let out2 = !p.point_inside(b, (mx - n1x * 3.0).floor() as i32, (mz - n1z * 3.0).floor() as i32);
            if out1 == out2 {
                continue;
            }
            let (nx, nz) = if out1 { (n1x, n1z) } else { (-n1x, -n1z) };

            let min_x = ax.min(cx).floor() as i32 - PAD;
            let max_x = ax.max(cx).ceil() as i32 + PAD;
            let min_z = az.min(cz).floor() as i32 - PAD;
            let max_z = az.max(cz).ceil() as i32 + PAD;
            let i0 = ((min_x - p.tx0) / tstep).clamp(0, tw - 1);
            let i1 = ((max_x - p.tx0) / tstep).clamp(0, tw - 1);
            let j0 = ((min_z - p.tz0) / tstep).clamp(0, tw - 1);
            let j1 = ((max_z - p.tz0) / tstep).clamp(0, tw - 1);
            let len2 = len * len;

            for j in j0..=j1 {
                let sz = p.tz0 + j * tstep + half;
                let row = (j * tw) as usize;
                for i in i0..=i1 {
                    let k = row + i as usize;
                    let cls = orig_class[k];
                    if cls & 7 != ROAD || cls & 64 != 0 {
                        continue;
                    }
                    if !mark.is_empty() && (mark[k >> 6] & (1u64 << (k & 63))) != 0 {
                        continue;
                    }
                    let sx = p.tx0 + i * tstep + half;
                    let (vx0, vz0) = (sx as f32 - ax, sz as f32 - az);
                    let t = ((vx0 * dx + vz0 * dz) / len2).clamp(0.0, 1.0);
                    let (qx, qz) = (ax + dx * t, az + dz * t);
                    let (vx, vz) = (sx as f32 - qx, sz as f32 - qz);
                    if vx * nx + vz * nz < -3.0 {
                        continue;
                    }
                    let d2 = vx * vx + vz * vz;
                    if d2 > SIDEWALK_WIDE * SIDEWALK_WIDE {
                        continue;
                    }
                    if p.in_skybridge(bi, qx, qz, 4.0) {
                        continue;
                    }
                    let d = d2.sqrt();
                    let (ux, uz) = if d >= 1.0 { (vx / d, vz / d) } else { (nx, nz) };

                    // Walk outward across the street to verify this is a wide street rather than a narrow alley.
                    // Early-exit once road_end proves `d <= target` (`>= 115`, or `>= 90` when `d <= SIDEWALK_MED`).
                    let mut road_end = d.round() as i32;
                    let mut hit_edge = false;
                    let mut r = (d.ceil() as i32).max(5);
                    let stop_at = if d <= SIDEWALK_MED { 90 } else { 115 };
                    while r <= 250 {
                        let rx = (qx + ux * r as f32).floor() as i32 - p.tx0;
                        let rz = (qz + uz * r as f32).floor() as i32 - p.tz0;
                        if rx < 0 || rz < 0 {
                            hit_edge = true;
                            break;
                        }
                        let ci = rx / tstep;
                        let cj = rz / tstep;
                        if ci >= tw || cj >= tw {
                            hit_edge = true;
                            break;
                        }
                        if orig_class[(cj * tw + ci) as usize] & 7 == ROAD {
                            road_end = r;
                            if road_end >= stop_at {
                                break;
                            }
                        } else {
                            break;
                        }
                        r += 5;
                    }
                    let effective_end = if hit_edge && road_end >= 60 { road_end.max(120) } else { road_end };
                    let target = if effective_end >= 115 {
                        SIDEWALK_WIDE
                    } else if effective_end >= 90 {
                        SIDEWALK_MED
                    } else {
                        continue;
                    };
                    if d > target {
                        continue;
                    }
                    if mark.is_empty() {
                        mark.resize((tw * tw) as usize / 64 + 1, 0u64);
                    }
                    p.class[k] = (cls & CANOPY) | PAVEMENT;
                    mark[k >> 6] |= 1u64 << (k & 63);
                }
            }
        }
    }
    });
    p.restored_sidewalk = mark;
}

thread_local! {
    static DESPIKE_SCRATCH: std::cell::RefCell<(Vec<i16>, Vec<i16>, Vec<i16>)> = const {
        std::cell::RefCell::new((Vec::new(), Vec::new(), Vec::new()))
    };
}

/// Remove narrow vertical lidar spikes (rooftop light poles, masts, vents, antennas) from building roofs.
/// At L0 (`tstep == 5`, 0.5 m samples), a separable 5x5 (2.5 m) morphological opening over non-canopy roof
/// samples removes isolated pillars narrower than 2.5 m that rise more than 2.5 m above the surrounding roof,
/// while preserving flat/pitched roofs, parapets <= 2.5 m, step edges between wide buildings, standalone
/// narrow buildings, and tree canopies. At L1 (`tstep == 20`, 2 m samples), a bounded 3-cell connected
/// component filter removes 1- to 3-cell spikes (poles straddling a 2 m grid line) without flattening
/// narrow rowhouses.
pub(super) fn despike_roofs(top: &mut [i16], class: &[u8], tw: usize, tstep: i32) {
    const THRESH: i32 = 25; // 2.5 m in 10 cm cells
    if tstep == 5 && tw >= 5 {
        let n = tw * tw;
        // Pre-mask roof values once so horizontal and row-major vertical 5-tap filters are branchless and cache-friendly.
        // Reuse thread-local buffers so streaming L0 tiles do not allocate ~1.1 MB per load.
        DESPIKE_SCRATCH.with(|cell| {
        let mut guard = cell.borrow_mut();
        let (buf_a, buf_b, opened_row) = &mut *guard;
        if buf_a.len() < n { buf_a.resize(n, i16::MAX); }
        if buf_b.len() < n { buf_b.resize(n, i16::MAX); }
        if opened_row.len() < tw { opened_row.resize(tw, i16::MIN); }
        let buf_a = &mut buf_a[..n];
        let buf_b = &mut buf_b[..n];
        let opened_row = &mut opened_row[..tw];
        for j in 0..tw {
            let row = j * tw;
            // Masked row values in-place into buf_b, then 5-tap horizontal min into buf_a.
            let src_top = &top[row..row + tw];
            let src_cls = &class[row..row + tw];
            let masked = &mut buf_b[row..row + tw];
            for i in 0..tw {
                let t = src_top[i];
                masked[i] = if t != NONE && src_cls[i] & CANOPY == 0 { t } else { i16::MAX };
            }
            let dst = &mut buf_a[row..row + tw];
            dst[0] = masked[0].min(masked[1]).min(masked[2]);
            dst[1] = dst[0].min(masked[3]);
            for i in 2..tw - 2 {
                dst[i] = masked[i - 2].min(masked[i - 1]).min(masked[i]).min(masked[i + 1]).min(masked[i + 2]);
            }
            dst[tw - 2] = masked[tw - 4].min(masked[tw - 3]).min(masked[tw - 2]).min(masked[tw - 1]);
            dst[tw - 1] = masked[tw - 3].min(masked[tw - 2]).min(masked[tw - 1]);
        }
        // Vertical 5-tap min (row-major for L1 cache locality) into buf_b, masking non-roof cells to i16::MIN for dilation.
        for j in 0..tw {
            let row = j * tw;
            let y0 = j.saturating_sub(2);
            let y1 = (j + 2).min(tw - 1);
            buf_b[row..row + tw].copy_from_slice(&buf_a[y0 * tw..y0 * tw + tw]);
            for y in (y0 + 1)..=y1 {
                let src = &buf_a[y * tw..y * tw + tw];
                let dst = &mut buf_b[row..row + tw];
                for i in 0..tw {
                    dst[i] = dst[i].min(src[i]);
                }
            }
            let src_top = &top[row..row + tw];
            let src_cls = &class[row..row + tw];
            let dst = &mut buf_b[row..row + tw];
            for i in 0..tw {
                if src_top[i] == NONE || src_cls[i] & CANOPY != 0 || dst[i] == i16::MAX {
                    dst[i] = i16::MIN;
                }
            }
        }
        // Horizontal 5-tap max from buf_b into buf_a.
        for j in 0..tw {
            let row = j * tw;
            let src = &buf_b[row..row + tw];
            let dst = &mut buf_a[row..row + tw];
            dst[0] = src[0].max(src[1]).max(src[2]);
            dst[1] = dst[0].max(src[3]);
            for i in 2..tw - 2 {
                dst[i] = src[i - 2].max(src[i - 1]).max(src[i]).max(src[i + 1]).max(src[i + 2]);
            }
            dst[tw - 2] = src[tw - 4].max(src[tw - 3]).max(src[tw - 2]).max(src[tw - 1]);
            dst[tw - 1] = src[tw - 3].max(src[tw - 2]).max(src[tw - 1]);
        }
        // Vertical 5-tap max (row-major) into a single row scratch, then clamp spikes in `top`.
        for j in 0..tw {
            let row = j * tw;
            let y0 = j.saturating_sub(2);
            let y1 = (j + 2).min(tw - 1);
            opened_row.copy_from_slice(&buf_a[y0 * tw..y0 * tw + tw]);
            for y in (y0 + 1)..=y1 {
                let src = &buf_a[y * tw..y * tw + tw];
                for i in 0..tw {
                    opened_row[i] = opened_row[i].max(src[i]);
                }
            }
            let dst_top = &mut top[row..row + tw];
            let src_cls = &class[row..row + tw];
            for i in 0..tw {
                let t = dst_top[i];
                let opened = opened_row[i];
                if t != NONE && src_cls[i] & CANOPY == 0 && opened != i16::MIN && t as i32 - opened as i32 > THRESH {
                    dst_top[i] = opened;
                }
            }
        }
        });
    } else if tstep == 20 && tw >= 3 {
        let is_built = |t: &[i16], i: usize| t[i] != NONE && class[i] & BUILT != 0;
        let tw_i = tw as isize;
        let mut comp = [(0isize, 0isize); 4];
        for j in 0..tw_i {
            for i in 0..tw_i {
                let idx = (j * tw_i + i) as usize;
                if !is_built(top, idx) { continue; }
                let t0 = top[idx] as i32;
                let mut lo = t0;
                for (dy, dx) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
                    let (ny, nx) = (j + dy, i + dx);
                    if ny >= 0 && ny < tw_i && nx >= 0 && nx < tw_i {
                        let nk = (ny * tw_i + nx) as usize;
                        if is_built(top, nk) { lo = lo.min(top[nk] as i32); }
                    }
                }
                if t0 - lo <= THRESH { continue; }
                comp[0] = (j, i);
                let (mut len, mut head, mut too_big) = (1usize, 0usize, false);
                while head < len && !too_big {
                    let (y, x) = comp[head];
                    head += 1;
                    for dy in -1..=1 {
                        for dx in -1..=1 {
                            if dy == 0 && dx == 0 { continue; }
                            let (ny, nx) = (y + dy, x + dx);
                            if ny < 0 || ny >= tw_i || nx < 0 || nx >= tw_i { continue; }
                            let nk = (ny * tw_i + nx) as usize;
                            if !is_built(top, nk) || top[nk] as i32 <= t0 - THRESH { continue; }
                            if comp[..len].contains(&(ny, nx)) { continue; }
                            if len == 3 { too_big = true; break; }
                            comp[len] = (ny, nx);
                            len += 1;
                        }
                        if too_big { break; }
                    }
                }
                if too_big { continue; }
                let mut comp_min = i32::MAX;
                let mut ring_max = i32::MIN;
                let mut ring = [(0isize, 0isize); 24];
                let mut ring_cnt = 0usize;
                for &(y, x) in &comp[..len] {
                    comp_min = comp_min.min(top[(y * tw_i + x) as usize] as i32);
                    for dy in -1..=1 {
                        for dx in -1..=1 {
                            let (ny, nx) = (y + dy, x + dx);
                            if ny < 0 || ny >= tw_i || nx < 0 || nx >= tw_i { continue; }
                            if comp[..len].contains(&(ny, nx)) || ring[..ring_cnt].contains(&(ny, nx)) { continue; }
                            let nk = (ny * tw_i + nx) as usize;
                            if is_built(top, nk) {
                                ring_max = ring_max.max(top[nk] as i32);
                                if ring_cnt < ring.len() {
                                    ring[ring_cnt] = (ny, nx);
                                    ring_cnt += 1;
                                }
                            }
                        }
                    }
                }
                if ring_cnt >= 3 && comp_min > ring_max + THRESH {
                    for &(y, x) in &comp[..len] {
                        top[(y * tw_i + x) as usize] = ring_max as i16;
                    }
                }
            }
        }
    }
}

#[derive(Default)]
pub(super) struct CanopyScratch {
    visited: Vec<u8>,
    queue: Vec<u32>,
    canopy_cells: Vec<u32>,
    large_data: Vec<u32>,
    large_ranges: Vec<(usize, usize)>,
    updates: Vec<(usize, Option<i16>)>,
}

thread_local! {
    static CANOPY_SCRATCH: std::cell::RefCell<CanopyScratch> = std::cell::RefCell::new(CanopyScratch::default());
}

#[inline(always)]
pub(super) fn sort_small_i16(s: &mut [i16]) {
    for i in 1..s.len() {
        let x = s[i];
        let mut j = i;
        while j > 0 && s[j - 1] > x {
            s[j] = s[j - 1];
            j -= 1;
        }
        s[j] = x;
    }
}

/// Optimal 19-comparator branchless median-of-9 network (Paeth), exact for all `[i16; 9]`.
#[inline(always)]
pub(super) fn median9(mut v: [i16; 9]) -> i16 {
    macro_rules! sw {
        ($a:expr, $b:expr) => {
            let x = v[$a];
            let y = v[$b];
            v[$a] = x.min(y);
            v[$b] = x.max(y);
        };
    }
    sw!(1, 2); sw!(4, 5); sw!(7, 8);
    sw!(0, 1); sw!(3, 4); sw!(6, 7);
    sw!(1, 2); sw!(4, 5); sw!(7, 8);
    sw!(0, 3); sw!(5, 8); sw!(4, 7);
    sw!(3, 6); sw!(1, 4); sw!(2, 5);
    sw!(4, 7); sw!(2, 4); sw!(4, 6);
    sw!(2, 4);
    v[4]
}

/// Clean L0 (`tstep == 5`, 0.5 m) sidewalk canopy stubs, building-wall lidar spillover spikes,
/// and phantom trunks that stole a street tree's real trunk.
/// - Drops tiny isolated canopy stubs (`<= 6` 4-connected cells, `<= 1.5 m^2`) that rise `>= 1.8 m`
///   above ground or sit on street/pavement/road, while keeping low yard bushes (`< 1.8 m`).
/// - Despikes narrow canopy cells jumping `> 4.5 m` above their 5x5 canopy neighborhood.
/// - Drops phantom trunks whose recorded height no longer matches the cleaned canopy, and restores
///   a grounded trunk at the crown peak of any large tree (`>= 9` cells, `>= 2.8 m` tall) left trunkless.
pub(super) fn clean_canopy(p: &mut Pack, raw_class: &[u8]) {
    if p.tstep != 5 || p.tw < 5 {
        return;
    }
    let tw = p.tw as usize;
    let n = tw * tw;
    let palms: Vec<(i32, i32)> = p.trunks.iter().filter(|t| t[3] & (TRUNK_PALM | TRUNK_PLANTED) == TRUNK_PALM).map(|t| (t[0], t[1])).collect();
    let near_tagged_palm = |p: &Pack, i: usize, j: usize| -> bool {
        if palms.is_empty() {
            return false;
        }
        let x = p.tx0 + i as i32 * p.tstep + 2;
        let z = p.tz0 + j as i32 * p.tstep + 2;
        palms.iter().any(|&(px, pz)| (x - px).abs() <= 25 && (z - pz).abs() <= 25)
    };
    // Keep planted crowns out of the survey flood, despiking, and measured
    // trunk support. They cannot connect or rescue neighbouring lidar noise.
    let is_survey = |p: &Pack, k: usize| {
        p.top[k] != NONE && p.class[k] & CANOPY != 0 && matches!(p.class[k] & 7, ROAD | PAVEMENT | GRASS_HERE)
            && raw_class[k] & PLANTED_CROWN != PLANTED_CROWN
    };
    let cell_ground = |p: &Pack, i: usize, j: usize| -> i32 {
        let x = p.tx0 + i as i32 * p.tstep + 2;
        let z = p.tz0 + j as i32 * p.tstep + 2;
        p.ground(x, z)
    };
    let pack_xy = |x: usize, y: usize| ((y as u32) << 16) | (x as u32);
    let unpack_xy = |pk: u32| ((pk & 0xffff) as usize, (pk >> 16) as usize);

    // Pass 1: connected components of canopy cells; drop tiny tall/street stubs and record real crowns.
    // Pack (cx, cy) into u32 (tw <= 8192) to avoid wasm32 integer division/modulo inside BFS and Pass 2.
    CANOPY_SCRATCH.with(|cell| {
    let mut sc = cell.borrow_mut();
    if sc.visited.len() < n { sc.visited.resize(n, 0); }
    sc.visited[..n].fill(0);
    sc.queue.clear();
    sc.canopy_cells.clear();
    sc.large_data.clear();
    sc.large_ranges.clear();
    sc.updates.clear();
    let CanopyScratch { visited, queue, canopy_cells, large_data, large_ranges, updates } = &mut *sc;
    let visited = &mut visited[..n];
    for j in 0..tw {
        let row = j * tw;
        for i in 0..tw {
            let start = row + i;
            if visited[start] != 0 || !is_survey(p, start) {
                continue;
            }
            visited[start] = 1;
            queue.clear();
            queue.push(pack_xy(i, j));
            let mut head = 0usize;
            while head < queue.len() {
                let (cx, cy) = unpack_xy(queue[head]);
                let k = cy * tw + cx;
                head += 1;
                if cx > 0 {
                    let nk = k - 1;
                    if visited[nk] == 0 && is_survey(p, nk) {
                        visited[nk] = 1;
                        queue.push(pack_xy(cx - 1, cy));
                    }
                }
                if cx + 1 < tw {
                    let nk = k + 1;
                    if visited[nk] == 0 && is_survey(p, nk) {
                        visited[nk] = 1;
                        queue.push(pack_xy(cx + 1, cy));
                    }
                }
                if cy > 0 {
                    let nk = k - tw;
                    if visited[nk] == 0 && is_survey(p, nk) {
                        visited[nk] = 1;
                        queue.push(pack_xy(cx, cy - 1));
                    }
                }
                if cy + 1 < tw {
                    let nk = k + tw;
                    if visited[nk] == 0 && is_survey(p, nk) {
                        visited[nk] = 1;
                        queue.push(pack_xy(cx, cy + 1));
                    }
                }
            }
            if queue.len() <= 6 {
                let mut max_tall = i32::MIN;
                let mut on_street = false;
                let mut by_palm = false;
                for &pk in queue.iter() {
                    let (cx, cy) = unpack_xy(pk);
                    let k = cy * tw + cx;
                    let tall = p.top[k] as i32 - cell_ground(p, cx, cy);
                    max_tall = max_tall.max(tall);
                    if matches!(p.class[k] & 7, ROAD | PAVEMENT) {
                        on_street = true;
                    }
                    if near_tagged_palm(p, cx, cy) {
                        by_palm = true;
                    }
                }
                if !by_palm && (max_tall >= 18 || on_street) {
                    for &pk in queue.iter() {
                        let (cx, cy) = unpack_xy(pk);
                        let k = cy * tw + cx;
                        p.class[k] &= !CANOPY;
                        p.top[k] = NONE;
                    }
                } else {
                    canopy_cells.extend_from_slice(queue);
                }
            } else {
                canopy_cells.extend_from_slice(queue);
                if queue.len() >= 9 {
                    let off = large_data.len();
                    large_data.extend_from_slice(queue);
                    large_ranges.push((off, queue.len()));
                }
            }
        }
    }

    // Pass 2: despike narrow canopy height spikes (> 4.5 m above 5x5 canopy neighbors with < 6 peers).
    // Scans only surviving real-canopy cells and defers writes so neighbors always read the Pass-1 snapshot without cloning 850 KB.
    // Stop scanning a cell's 5x5 window as soon as peers reaches 6 (the cell is never modified once peers >= 6).
    for &pk in canopy_cells.iter() {
        let (i, j) = unpack_xy(pk);
        if near_tagged_palm(p, i, j) {
            continue;
        }
        let k = j * tw + i;
        let t0 = p.top[k] as i32;
        let peer_min = t0 - 45;
        let mut peers = 0usize;
        let mut lower = [0i16; 25];
        let mut lower_n = 0usize;
        let x0 = i.saturating_sub(2);
        let x1 = (i + 2).min(tw - 1);
        'win: for ny in j.saturating_sub(2)..=(j + 2).min(tw - 1) {
            let row = ny * tw;
            for nx in x0..=x1 {
                let nk = row + nx;
                let tv = p.top[nk];
                if !is_survey(p, nk) {
                    continue;
                }
                if (tv as i32) >= peer_min {
                    peers += 1;
                    if peers >= 6 {
                        break 'win;
                    }
                } else if lower_n < lower.len() {
                    lower[lower_n] = tv;
                    lower_n += 1;
                }
            }
        }
        if peers < 6 {
            if lower_n >= 3 {
                sort_small_i16(&mut lower[..lower_n]);
                updates.push((k, Some(lower[lower_n / 2])));
            } else if t0 - cell_ground(p, i, j) > 60 {
                updates.push((k, None));
            }
        }
    }
    for &(k, next) in updates.iter() {
        match next {
            Some(v) => p.top[k] = v,
            None => {
                p.class[k] &= !CANOPY;
                p.top[k] = NONE;
            }
        }
    }

    // Pass 3: drop phantom trunks disconnected from cleaned canopy, and restore trunks for large crowns.
    let mut kept_trunks: Vec<[i32; 4]> = Vec::with_capacity(p.trunks.len());
    for &tr in &p.trunks {
        let ci = (tr[0] - p.tx0).div_euclid(p.tstep);
        let cj = (tr[1] - p.tz0).div_euclid(p.tstep);
        if ci < 0 || ci >= p.tw || cj < 0 || cj >= p.tw {
            kept_trunks.push(tr);
            continue;
        }
        let (ci, cj) = (ci as usize, cj as usize);
        // Yard returns by themselves may be parts of roofs. Count them only as
        // support for an explicit planting. A nearby species match is insufficient.
        let supports = |k: usize| {
            if tr[3] & TRUNK_PLANTED == 0 {
                return is_survey(p, k);
            }
            p.top[k] != NONE && p.class[k] & CANOPY != 0
                && matches!(p.class[k] & 7, ROAD | PAVEMENT | GRASS_HERE | YARD)
        };
        let need_canopy = if tr[3] & TRUNK_PALM != 0 { 1 } else { 4 };
        let mut near_canopy = 0usize;
        'near: for ny in cj.saturating_sub(3)..=(cj + 3).min(tw - 1) {
            let row = ny * tw;
            for nx in ci.saturating_sub(3)..=(ci + 3).min(tw - 1) {
                let nk = row + nx;
                if supports(nk) {
                    near_canopy += 1;
                    if near_canopy >= need_canopy {
                        break 'near;
                    }
                }
            }
        }
        if near_canopy < need_canopy {
            continue;
        }
        let mut max_top = i32::MIN;
        for ny in cj.saturating_sub(5)..=(cj + 5).min(tw - 1) {
            let row = ny * tw;
            for nx in ci.saturating_sub(5)..=(ci + 5).min(tw - 1) {
                let nk = row + nx;
                if supports(nk) {
                    max_top = max_top.max(p.top[nk] as i32);
                }
            }
        }
        if tr[2] > max_top + if tr[3] & TRUNK_PALM != 0 { 45 } else { 30 } {
            continue;
        }
        kept_trunks.push(tr);
    }

    for &(off, len) in large_ranges.iter() {
        let comp = &large_data[off..off + len];
        let mut live = 0usize;
        let mut best_pk = u32::MAX;
        let mut best_tall = i32::MIN;
        for &pk in comp {
            let (cx, cy) = unpack_xy(pk);
            let k = cy * tw + cx;
            if !is_survey(p, k) {
                continue;
            }
            live += 1;
            if p.class[k] & 7 == ROAD {
                continue;
            }
            let tall = p.top[k] as i32 - cell_ground(p, cx, cy);
            if tall > best_tall {
                best_tall = tall;
                best_pk = pk;
            }
        }
        if live < 9 || best_pk == u32::MAX || best_tall < 28 {
            continue;
        }
        let (bx, by) = unpack_xy(best_pk);
        let px = p.tx0 + bx as i32 * p.tstep + 2;
        let pz = p.tz0 + by as i32 * p.tstep + 2;
        let has_trunk = kept_trunks.iter().any(|tr| {
            let dx = tr[0] - px;
            let dz = tr[1] - pz;
            dx * dx + dz * dz <= 45 * 45
        });
        if !has_trunk {
            kept_trunks.push([px, pz, p.top[by * tw + bx] as i32, 1 + i32::from(best_tall > 90)]);
        }
    }
    p.trunks = kept_trunks;
    });
}

#[derive(Default)]
pub(super) struct RoofRepairScratch {
    inside: Vec<bool>,
    min_roof: Vec<i16>,
    repaired: Vec<i16>,
    filled: Vec<i16>,
    valid_pad: Vec<i16>,
    med_buf: Vec<i16>,
    closed_buf: Vec<i16>,
    b2_pad: Vec<i16>,
    b2_writes: Vec<(usize, usize, i16)>,
    b3_writes: Vec<(usize, i16)>,
    ring1: Vec<(u16, u16)>,
    ring2: Vec<(u16, u16)>,
    edge_dist: Vec<u8>,
    valid_heights: Vec<i16>,
    xs: Vec<f32>,
    edges: Vec<(f32, f32, f32, f32)>,
    fit: RoofFitScratch,
    decks: decks::DeckScratch,
}

thread_local! {
    static ROOF_SCRATCH: std::cell::RefCell<RoofRepairScratch> = std::cell::RefCell::new(RoofRepairScratch::default());
}

/// An old footprint can outlive the building (#1826). Only reconsider a row
/// without any usable roof heights in the baked half-metre grid. A clipped
/// outline, sparse returns or a measured eave still need the usual fallback.
fn surveyed_open_lot(p: &Pack, b: &Building, i0: i32, j0: i32, w: usize, inside: &[bool], heights: &[i16]) -> bool {
    if p.tstep != 5 || p.gstep != 10
        || !p.holds(b.low[0] - OUT, b.low[1] - OUT)
        || !p.holds(b.high[0] + OUT, b.high[1] + OUT)
        || p.cell(b.low[0], b.low[1]).is_none() || p.cell(b.high[0], b.high[1]).is_none()
        || p.verts[b.first..b.first + b.count].iter().any(|v| v[2] & 128 != 0)
    {
        return false;
    }
    let mut area = 0;
    let mut bare = 0;
    for (j, row) in inside.chunks_exact(w).enumerate() {
        let z = p.tz0 + (j0 + j as i32) * 5 + 2;
        for (i, &in_ring) in row.iter().enumerate() {
            if !in_ring { continue; }
            area += 1;
            let top = heights[j * w + i];
            if top == NONE { continue; }
            let x = p.tx0 + (i0 + i as i32) * 5 + 2;
            let rise = i32::from(top) - p.ground(x, z);
            if rise >= 22 { return false; }
            if rise.abs() <= 5 { bare += 1; }
        }
    }
    // Require at least 4 m² and ground within half a metre across 80% of
    // the footprint. The bake fills narrow gaps from neighbours. Any samples
    // still missing in the tile remain in the denominator.
    area >= 16 && bare * 5 >= area * 4
}

/// Repairs collapsed perimeter/interior ground-level lidar dropouts (relative to local terrain elevation), denoises
/// single-cell rooftop spikes/potholes with a 3x3 building-interior median, runs a ray-bounded 4-axis morphological
/// closing pass to heal narrow downward craters and V-bites without bridging polygon holes or open porches,
/// regularizes razor-thin perimeter wall-hit cliffs and parapet sawtooth teeth, and fills/promotes missing or
/// collapsed street eaves so buildings never render as ruined/crumbled stubs (#60, #868).
pub(super) fn repair_building_roofs(p: &mut Pack) {
    if p.tstep <= 0 || p.tstep > 10 || p.buildings.is_empty() {
        return;
    }
    let (tw, tstep, tx0, tz0) = (p.tw, p.tstep, p.tx0, p.tz0);
    let nb = p.buildings.len();
    let fit_enabled = is_fit_roofs();
    if fit_enabled {
        p.roofs = vec![FittedRoof::SCAN; nb];
        p.roof_boxes.clear();
    } else {
        p.roofs.clear();
        p.roof_boxes.clear();
    }
    let mut levelled: Vec<(u32, i16, i16)> = Vec::new(); // where, as scanned, as levelled
    ROOF_SCRATCH.with(|cell| {
    let mut sc = cell.borrow_mut();
    let RoofRepairScratch {
        inside, min_roof, repaired, filled, valid_pad, med_buf, closed_buf, b2_pad, b2_writes,
        b3_writes, ring1, ring2, edge_dist, valid_heights, xs, edges, fit, decks,
    } = &mut *sc;
    for bi in 0..nb {
        if p.buildings[bi].special != 0 {
            continue;
        }
        let b_low = p.buildings[bi].low;
        let b_high = p.buildings[bi].high;
        let b_base = p.buildings[bi].base;
        let b_first = p.buildings[bi].first;
        let b_count = p.buildings[bi].count;
        let i0 = ((b_low[0] - tx0).div_euclid(tstep)).clamp(0, tw - 1);
        let i1 = ((b_high[0] - tx0).div_euclid(tstep)).clamp(0, tw - 1);
        let j0 = ((b_low[1] - tz0).div_euclid(tstep)).clamp(0, tw - 1);
        let j1 = ((b_high[1] - tz0).div_euclid(tstep)).clamp(0, tw - 1);
        let (w, h) = ((i1 - i0 + 1) as usize, (j1 - j0 + 1) as usize);
        if w == 0 || h == 0 || w * h > 163840 {
            continue;
        }
        inside.clear();
        inside.resize(w * h, false);
        min_roof.clear();
        min_roof.resize(w * h, (b_base + 22).clamp(-32767, 32767) as i16);
        repaired.clear();
        repaired.resize(w * h, NONE);
        valid_heights.clear();
        // Pre-extract non-horizontal ring edges once for O(h * edges) exact scanline fill (matches Pack::probe().inside bit-for-bit).
        edges.clear();
        {
            let own = &p.verts[b_first..b_first + b_count];
            let mut start = 0usize;
            for i in 0..own.len() {
                let a = own[i];
                let last = a[2] & 4 != 0 || i == own.len() - 1;
                let c = if last { own[start] } else { own[i + 1] };
                if last { start = i + 1; }
                if a[1] != c[1] {
                    edges.push((a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32));
                }
            }
        }
        let half = tstep / 2;
        let px0 = (tx0 + i0 * tstep + half) as f32 + 0.5;
        let step_f = tstep as f32;
        let base_floor = (b_base + 22).clamp(-32767, 32767) as i16;
        // If every DEM sample covering the footprint bbox is <= b_base + 6, then `p.ground(cx, cz) + 16 <= b_base + 22`
        // everywhere inside this building, skipping per-cell bilinear terrain lookups on flat lots.
        let mut flat_ground = false;
        if p.gstep > 0 && p.gw >= 2 {
            let gstep_f = p.gstep as f32;
            let gx_lo = (((tx0 + i0 * tstep + half - p.gx0) as f32 / gstep_f) as i32).clamp(0, p.gw - 2) as usize;
            let gx_hi = (((tx0 + i1 * tstep + half - p.gx0) as f32 / gstep_f) as i32).clamp(0, p.gw - 2) as usize + 1;
            let gz_lo = (((tz0 + j0 * tstep + half - p.gz0) as f32 / gstep_f) as i32).clamp(0, p.gw - 2) as usize;
            let gz_hi = (((tz0 + j1 * tstep + half - p.gz0) as f32 / gstep_f) as i32).clamp(0, p.gw - 2) as usize + 1;
            let cap_g = b_base + 6;
            let mut g_max = i16::MIN;
            let gwu = p.gw as usize;
            'gchk: for gj in gz_lo..=gz_hi {
                let row = &p.ground[gj * gwu + gx_lo..=gj * gwu + gx_hi];
                for &gv in row {
                    if (gv as i32) > cap_g { g_max = gv; break 'gchk; }
                }
            }
            flat_ground = (g_max as i32) <= cap_g;
        }
        let mut has_dropout = false;
        for lj in 0..h {
            let j = j0 + lj as i32;
            let cz = tz0 + j * tstep + half;
            let pz = cz as f32 + 0.5;
            xs.clear();
            for &(ax, az, cx_v, cz_v) in edges.iter() {
                if (az > pz) != (cz_v > pz) {
                    xs.push(ax + (pz - az) / (cz_v - az) * (cx_v - ax));
                }
            }
            if xs.len() < 2 {
                continue;
            }
            xs.sort_unstable_by(f32::total_cmp);
            let row_top = (j * tw) as usize;
            let row_k = lj * w;
            let mut idx = 0usize;
            while idx + 1 < xs.len() {
                let x_lo = xs[idx];
                let x_hi = xs[idx + 1];
                idx += 2;
                let mut li_start = ((x_lo - px0) / step_f).ceil().max(0.0).min(w as f32) as usize;
                while li_start > 0 && ((tx0 + (i0 + li_start as i32 - 1) * tstep + half) as f32 + 0.5) >= x_lo {
                    li_start -= 1;
                }
                while li_start < w && ((tx0 + (i0 + li_start as i32) * tstep + half) as f32 + 0.5) < x_lo {
                    li_start += 1;
                }
                let mut li_end = ((x_hi - px0) / step_f).ceil().max(0.0).min(w as f32) as usize;
                while li_end > li_start && ((tx0 + (i0 + li_end as i32 - 1) * tstep + half) as f32 + 0.5) >= x_hi {
                    li_end -= 1;
                }
                while li_end < w && ((tx0 + (i0 + li_end as i32) * tstep + half) as f32 + 0.5) < x_hi {
                    li_end += 1;
                }
                if flat_ground {
                    for li in li_start..li_end {
                        let k = row_k + li;
                        inside[k] = true;
                        let v = p.top[row_top + (i0 + li as i32) as usize];
                        repaired[k] = v;
                        if v != NONE && v >= base_floor {
                            valid_heights.push(v);
                        } else {
                            has_dropout = true;
                        }
                    }
                } else {
                    for li in li_start..li_end {
                        let k = row_k + li;
                        let cx = tx0 + (i0 + li as i32) * tstep + half;
                        let floor_y = (b_base + 22).max(p.ground(cx, cz) + 16).clamp(-32767, 32767) as i16;
                        inside[k] = true;
                        min_roof[k] = floor_y;
                        let v = p.top[row_top + (i0 + li as i32) as usize];
                        repaired[k] = v;
                        if v != NONE && v >= floor_y {
                            valid_heights.push(v);
                        } else {
                            has_dropout = true;
                        }
                    }
                }
            }
        }
        if valid_heights.is_empty() {
            if surveyed_open_lot(p, &p.buildings[bi], i0, j0, w, inside, repaired) {
                p.buildings[bi].eave_med = i32::from(NONE);
            }
            continue;
        }
        if fit_enabled {
            // `min_roof` is `ground + 16` held over `b_base + 22`, so it hides ground up to 0.6 m over the base,
            // where rendering's `ground + 22` still lifts a deck under `b_base + 28`. Read such a lot cell by cell.
            let mut ground_clear = i32::MIN;
            if valid_heights.iter().any(|&v| i32::from(v) < b_base + 28) {
                for lj in 0..h {
                    for li in 0..w {
                        if inside[lj * w + li] {
                            let x = tx0 + (i0 + li as i32) * tstep + half;
                            let z = tz0 + (j0 + lj as i32) * tstep + half;
                            ground_clear = ground_clear.max(p.ground(x, z) + 22);
                        }
                    }
                }
            }
            let fitted = roofs::fit_building(
                &FitInput {
                    verts: &p.verts[b_first..b_first + b_count],
                    b_base,
                    w,
                    h,
                    i0,
                    j0,
                    tx0,
                    tz0,
                    tw: tw as usize,
                    tstep,
                    inside,
                    repaired,
                    min_roof,
                    ground_clear,
                    pack_tint: &p.tint,
                    is_living_foliage: living_roof_foliage,
                },
                fit,
                &mut p.roof_boxes,
            );
            if fitted.is_fitted() {
                p.roofs[bi] = fitted;
                // Commit fitted surface heights (base plane + clean rooftop boxes) and uniform median tint to `p.top`/`p.tint`.
                match (fitted.kind, fitted.box_count) {
                    (RoofKind::Flat { height, .. }, 0) => {
                        for lj in 0..h {
                            let row_top = ((j0 + lj as i32) * tw) as usize;
                            let row_k = lj * w;
                            for li in 0..w {
                                if inside[row_k + li] {
                                    let idx = row_top + (i0 + li as i32) as usize;
                                    p.top[idx] = height;
                                    p.tint[idx] = fitted.tint;
                                }
                            }
                        }
                    }
                    _ => {
                        let du_di = step_f * fitted.ux;
                        let dv_di = -step_f * fitted.uz;
                        let du_dj = step_f * fitted.uz;
                        let dv_dj = step_f * fitted.ux;
                        let x_base = px0 - fitted.cx;
                        let z_base = (tz0 + j0 * tstep + half) as f32 + 0.5 - fitted.cz;
                        let u0_g = x_base * fitted.ux + z_base * fitted.uz;
                        let v0_g = -x_base * fitted.uz + z_base * fitted.ux;
                        let b0 = fitted.box_first as usize;
                        let b1 = (b0 + fitted.box_count as usize).min(p.roof_boxes.len());
                        let boxes = &p.roof_boxes[b0..b1];
                        for lj in 0..h {
                            let row_top = ((j0 + lj as i32) * tw) as usize;
                            let row_k = lj * w;
                            let u_row = u0_g + lj as f32 * du_dj;
                            let v_row = v0_g + lj as f32 * dv_dj;
                            for li in 0..w {
                                if !inside[row_k + li] {
                                    continue;
                                }
                                let u = u_row + li as f32 * du_di;
                                let v = v_row + li as f32 * dv_di;
                                if let Some(mut sh) = fitted.eval_base_uv(u, v) {
                                    for bx in boxes {
                                        if u >= bx.u0 && u <= bx.u1 && v >= bx.v0 && v <= bx.v1 {
                                            sh = sh.max(bx.top as i32);
                                        }
                                    }
                                    let idx = row_top + (i0 + li as i32) as usize;
                                    p.top[idx] = sh.clamp(-32767, 32767) as i16;
                                    p.tint[idx] = fitted.tint;
                                }
                            }
                        }
                    }
                }
                // Sync outer-ring eaves and `eave_med` cleanly to the fitted roof so cornices and facades align exactly.
                let ring_end = p.verts[b_first..b_first + b_count]
                    .iter()
                    .position(|v| v[2] & 4 != 0)
                    .map_or(b_count, |idx| idx + 1);
                match fitted.kind {
                    RoofKind::Flat { height, .. } => {
                        let eave = height as i32;
                        for ei in 0..ring_end {
                            let f = p.verts[b_first + ei][2];
                            if f & 2 != 0 || f & 128 != 0 {
                                p.verts[b_first + ei][2] = (f & !0xff_ff00) | 128 | ((eave & 0xffff) << 8);
                            }
                        }
                        p.buildings[bi].eave_med = eave;
                    }
                    RoofKind::Shed { eave_min, .. } => {
                        for ei in 0..ring_end {
                            let a = p.verts[b_first + ei];
                            if a[2] & 2 == 0 && a[2] & 128 == 0 {
                                continue;
                            }
                            let c = p.verts[b_first + (ei + 1) % ring_end];
                            if let (Some(ha), Some(hc)) = (
                                fitted.eval_base_world(a[0] as f32, a[1] as f32),
                                fitted.eval_base_world(c[0] as f32, c[1] as f32),
                            ) {
                                if (ha - hc).abs() <= 4 {
                                    let ev = (ha + hc) / 2;
                                    p.verts[b_first + ei][2] = (a[2] & !0xff_ff00) | 128 | ((ev & 0xffff) << 8);
                                } else {
                                    p.verts[b_first + ei][2] = a[2] & !(128 | 0xff_ff00);
                                }
                            }
                        }
                        p.buildings[bi].eave_med = eave_min as i32;
                    }
                    RoofKind::Gable { eave_h, .. } | RoofKind::Hip { eave_h, .. } => {
                        for ei in 0..ring_end {
                            let a = p.verts[b_first + ei];
                            if a[2] & 2 == 0 && a[2] & 128 == 0 {
                                continue;
                            }
                            let c = p.verts[b_first + (ei + 1) % ring_end];
                            if let (Some(ha), Some(hc)) = (
                                fitted.eval_base_world(a[0] as f32, a[1] as f32),
                                fitted.eval_base_world(c[0] as f32, c[1] as f32),
                            ) {
                                if (ha - hc).abs() <= 4 {
                                    let ev = (ha + hc) / 2;
                                    p.verts[b_first + ei][2] = (a[2] & !0xff_ff00) | 128 | ((ev & 0xffff) << 8);
                                } else {
                                    p.verts[b_first + ei][2] = a[2] & !(128 | 0xff_ff00);
                                }
                            }
                        }
                        p.buildings[bi].eave_med = eave_h.round() as i32;
                    }
                    RoofKind::Scan => {}
                }
                continue;
            }
        }
        // Populate `valid_pad` only for fallback buildings that proceed through legacy Passes A..D.
        let stride = w + 2;
        valid_pad.clear();
        valid_pad.resize(stride * (h + 2), NONE);
        for lj in 0..h {
            let row_k = lj * w;
            let dst_row = (lj + 1) * stride + 1;
            for li in 0..w {
                let k = row_k + li;
                if inside[k] {
                    let v = repaired[k];
                    if v != NONE && v >= min_roof[k] {
                        valid_pad[dst_row + li] = v;
                    }
                }
            }
        }
        let q = valid_heights.len() / 4;
        let (_, &mut roof_lo, _) = valid_heights.select_nth_unstable(q);
        // Pass A: Fill collapsed dropouts (< max(base, local_ground) + 22, i.e. ground/car/missing lidar inside
        // the footprint, including uphill hillside facades and narrow interior dark-roof holes).
        // `valid_pad` was already populated above with a 1-cell border of NONE (`i16::MIN`) so Pass B1
        // has zero bounds checks, zero `inside[]` reads, and a single-branch 9-neighbor fast path while `filled` keeps
        // the exact unpadded `w * h` layout expected by Pass B2 (#868).
        filled.clear();
        filled.extend_from_slice(repaired);
        if has_dropout {
            for lj in 0..h {
                let j = j0 + lj as i32;
                let cz = tz0 + j * tstep + half;
                let row_k = lj * w;
                let dst_row = (lj + 1) * stride + 1;
                for li in 0..w {
                    let k = row_k + li;
                    if !inside[k] {
                        continue;
                    }
                    let v = repaired[k];
                    let floor_k = min_roof[k];
                    if v != NONE && v >= floor_k {
                        continue;
                    }
                    let i = i0 + li as i32;
                    let cx = tx0 + i * tstep + half;
                    let mut found = None;
                    // Prefer the nearest valid inside roof sample (radius 1..=5) so a corner dropout next to a lower
                    // front eave inherits that front roof instead of jumping up to a taller rear roof (`roof_lo`).
                    let mut near_vals = [0i16; 40];
                    let (wi, hi) = (w as i32, h as i32);
                    let (lii, lji) = (li as i32, lj as i32);
                    for rad in 1i32..=5 {
                        let mut m = 0usize;
                        let mut check_cell = |ni: i32, nj: i32| {
                            if ni >= 0 && ni < wi && nj >= 0 && nj < hi {
                                let nk = nj as usize * w + ni as usize;
                                if inside[nk] && repaired[nk] != NONE && repaired[nk] >= min_roof[nk].saturating_add(2) {
                                    near_vals[m] = repaired[nk];
                                    m += 1;
                                }
                            }
                        };
                        let y_top = lji - rad;
                        if y_top >= 0 && y_top < hi {
                            for di in -rad..=rad { check_cell(lii + di, y_top); }
                        }
                        let y_bot = lji + rad;
                        if y_bot >= 0 && y_bot < hi {
                            for di in -rad..=rad { check_cell(lii + di, y_bot); }
                        }
                        for dj in (-rad + 1)..=(rad - 1) {
                            let nj = lji + dj;
                            if nj < 0 || nj >= hi { continue; }
                            check_cell(lii - rad, nj);
                            check_cell(lii + rad, nj);
                        }
                        if m > 0 {
                            sort_small_i16(&mut near_vals[..m]);
                            found = Some(near_vals[m / 4]);
                            break;
                        }
                    }
                    if found.is_none() {
                        let pr = p.probe(&p.buildings[bi], cx, cz);
                        if pr.far < 24.0 {
                            let far = pr.far.max(0.01);
                            let (ix, iz) = ((cx as f32 + 0.5 - pr.on[0]) / far, (cz as f32 + 0.5 - pr.on[1]) / far);
                            for &d in &[8.0f32, 14.0, 20.0, 26.0] {
                                let sx = ((cx as f32 + 0.5 + ix * d).floor() as i32 - tx0).div_euclid(tstep) - i0;
                                let sz = ((cz as f32 + 0.5 + iz * d).floor() as i32 - tz0).div_euclid(tstep) - j0;
                                if sx >= 0 && sz >= 0 && (sx as usize) < w && (sz as usize) < h {
                                    let sk = sz as usize * w + sx as usize;
                                    if inside[sk] && repaired[sk] != NONE && repaired[sk] >= min_roof[sk].saturating_add(2) {
                                        found = Some(repaired[sk]);
                                        break;
                                    }
                                }
                            }
                            if found.is_none() && pr.looks & 128 != 0 {
                                let eave = (pr.looks >> 8) as i16;
                                if eave >= floor_k.saturating_add(2) {
                                    found = Some(eave);
                                }
                            }
                            if found.is_none() && roof_lo >= floor_k.saturating_add(4) {
                                found = Some(roof_lo);
                            }
                        }
                    }
                    if let Some(fv) = found {
                        filled[k] = fv;
                        if fv != NONE && fv >= floor_k {
                            valid_pad[dst_row + li] = fv;
                        }
                    }
                }
            }
        }
        // Compute 4-connected 3-ring boundary distance (`1` = 0-0.5 m, `2` = 0.5-1.0 m, `3` = 1.0-1.5 m parapet band, `4` = interior)
        // via sparse perimeter rings (`ring1`, `ring2`) so rings 2-3 and Pass B3 touch only boundary cells, never all w*h cells (#868).
        edge_dist.clear();
        edge_dist.resize(w * h, 0);
        ring1.clear();
        ring2.clear();
        for lj in 0..h {
            let row = lj * w;
            let edge_y = lj == 0 || lj + 1 == h;
            for li in 0..w {
                let k = row + li;
                if !inside[k] { continue; }
                let on_edge = edge_y || li == 0 || li + 1 == w
                    || !inside[k - 1] || !inside[k + 1] || !inside[k - w] || !inside[k + w];
                if on_edge {
                    edge_dist[k] = 1;
                    ring1.push((li as u16, lj as u16));
                } else {
                    edge_dist[k] = 4;
                }
            }
        }
        if w >= 3 && h >= 3 {
            for &(xi, yi) in ring1.iter() {
                let (li, lj) = (xi as usize, yi as usize);
                let k = lj * w + li;
                if li > 1 && lj > 0 && lj + 1 < h && edge_dist[k - 1] == 4 { edge_dist[k - 1] = 2; ring2.push(((li - 1) as u16, yi)); }
                if li + 2 < w && lj > 0 && lj + 1 < h && edge_dist[k + 1] == 4 { edge_dist[k + 1] = 2; ring2.push(((li + 1) as u16, yi)); }
                if lj > 1 && li > 0 && li + 1 < w && edge_dist[k - w] == 4 { edge_dist[k - w] = 2; ring2.push((xi, (lj - 1) as u16)); }
                if lj + 2 < h && li > 0 && li + 1 < w && edge_dist[k + w] == 4 { edge_dist[k + w] = 2; ring2.push((xi, (lj + 1) as u16)); }
            }
            for &(xi, yi) in ring2.iter() {
                let (li, lj) = (xi as usize, yi as usize);
                let k = lj * w + li;
                if li > 1 && edge_dist[k - 1] == 4 { edge_dist[k - 1] = 3; }
                if li + 2 < w && edge_dist[k + 1] == 4 { edge_dist[k + 1] = 3; }
                if lj > 1 && edge_dist[k - w] == 4 { edge_dist[k - w] = 3; }
                if lj + 2 < h && edge_dist[k + w] == 4 { edge_dist[k + w] = 3; }
            }
        }
        // Pass B1: 3x3 edge-preserving building-interior median to strip lidar vents, poles, potholes and jagged teeth,
        // plus a perimeter-sliver clamp on residential roofs so 0.5-1.0 m corner fins never protrude above the eave (#60).
        let is_home = p.buildings[bi].home;
        med_buf.clear();
        med_buf.extend_from_slice(filled);
        let mut nbrs = [0i16; 9];
        let mut wide_nbrs = [0i16; 25];
        let (mut b1_min, mut b1_max) = (i16::MAX, i16::MIN);
        let mut b1_has_drop = false;
        for lj in 0..h {
            let row_k = lj * w;
            let r0 = lj * stride;
            let r1 = r0 + stride;
            let r2 = r1 + stride;
            for li in 0..w {
                let cur = valid_pad[r1 + li + 1];
                if cur == NONE {
                    if inside[row_k + li] {
                        b1_has_drop = true;
                    }
                    continue;
                }
                let k = row_k + li;
                let a0 = valid_pad[r0 + li];
                let a1 = valid_pad[r0 + li + 1];
                let a2 = valid_pad[r0 + li + 2];
                let b0 = valid_pad[r1 + li];
                let b2 = valid_pad[r1 + li + 2];
                let c0 = valid_pad[r2 + li];
                let c1 = valid_pad[r2 + li + 1];
                let c2 = valid_pad[r2 + li + 2];
                let min9 = a0.min(a1).min(a2).min(b0).min(b2).min(c0).min(c1).min(c2);
                let mut out = cur;
                if min9 != NONE {
                    let max9 = a0.max(a1).max(a2).max(b0).max(b2).max(c0).max(c1).max(c2);
                    if min9 != cur || max9 != cur {
                    let med = median9([a0, a1, a2, b0, cur, b2, c0, c1, c2]);
                    if cur != med {
                        let cur_i = cur as i32;
                        let med_i = med as i32;
                        // On perimeter parapet rings (`edge_dist <= 3`, <= 1.5 m), smooth jagged sawtooth teeth; on interior roof
                        // cells (`edge_dist >= 4`), only lower isolated 1-cell lidar spikes (`self_peers == 1`) while still
                        // filling downward potholes (`cur < med`), preserving multi-cell rooftop penthouses/HVAC boxes (#868).
                        let allow = cur < med
                            || edge_dist[k] <= 3
                            || ((a0 as i32 - cur_i).abs() > 6
                                && (a1 as i32 - cur_i).abs() > 6
                                && (a2 as i32 - cur_i).abs() > 6
                                && (b0 as i32 - cur_i).abs() > 6
                                && (b2 as i32 - cur_i).abs() > 6
                                && (c0 as i32 - cur_i).abs() > 6
                                && (c1 as i32 - cur_i).abs() > 6
                                && (c2 as i32 - cur_i).abs() > 6);
                        if allow {
                            if (cur_i - med_i).abs() <= 18 {
                                out = med;
                            } else {
                                let flat = usize::from((a0 as i32 - med_i).abs() <= 8)
                                    + usize::from((a1 as i32 - med_i).abs() <= 8)
                                    + usize::from((a2 as i32 - med_i).abs() <= 8)
                                    + usize::from((b0 as i32 - med_i).abs() <= 8)
                                    + usize::from((cur_i - med_i).abs() <= 8)
                                    + usize::from((b2 as i32 - med_i).abs() <= 8)
                                    + usize::from((c0 as i32 - med_i).abs() <= 8)
                                    + usize::from((c1 as i32 - med_i).abs() <= 8)
                                    + usize::from((c2 as i32 - med_i).abs() <= 8);
                                if flat >= 5 {
                                    out = med;
                                }
                            }
                        }
                    }
                    }
                } else {
                    let mut n = 0usize;
                    for v in [a0, a1, a2, b0, cur, b2, c0, c1, c2] {
                        if v != NONE {
                            nbrs[n] = v;
                            n += 1;
                        }
                    }
                    if n >= 4 {
                        sort_small_i16(&mut nbrs[..n]);
                        let med = nbrs[n / 2];
                        let cur_i = cur as i32;
                        let med_i = med as i32;
                        let self_peers = nbrs[..n].iter().filter(|&&nv| (nv as i32 - cur_i).abs() <= 6).count();
                        let flat_nbrs = nbrs[..n].iter().filter(|&&nv| (nv as i32 - med_i).abs() <= 8).count();
                        let allow_lower = edge_dist[k] <= 3
                            || self_peers == 1
                            || (self_peers <= 2 && flat_nbrs >= 5 && (cur_i - med_i).abs() >= 10);
                        if (cur < med || allow_lower) && ((cur_i - med_i).abs() <= 18 || flat_nbrs >= 5) {
                            out = med;
                        }
                    }
                    if is_home && n <= 4 {
                        let mut wn = 0usize;
                        let ny0 = lj.saturating_sub(2);
                        let ny1 = (lj + 2).min(h - 1);
                        let nx0 = li.saturating_sub(2);
                        let nx1 = (li + 2).min(w - 1);
                        for nj in ny0..=ny1 {
                            let row_p = (nj + 1) * stride + 1;
                            for ni in nx0..=nx1 {
                                let v = valid_pad[row_p + ni];
                                if v != NONE {
                                    wide_nbrs[wn] = v;
                                    wn += 1;
                                }
                            }
                        }
                        if wn >= 6 {
                            sort_small_i16(&mut wide_nbrs[..wn]);
                            let wmed = wide_nbrs[wn / 2];
                            if out > wmed + 6 {
                                out = wmed;
                            }
                        }
                    }
                }
                med_buf[k] = out;
                if out >= min_roof[k] {
                    if out < b1_min { b1_min = out; }
                    if out > b1_max { b1_max = out; }
                } else {
                    b1_has_drop = true;
                }
            }
        }
        // Pass B2 (L0): Ray-bounded 4-axis morphological closing / pit-fill (#868).
        // Uses the 2nd-largest bridge across the 4 axes so 2D craters, potholes, and narrow 1D V-bites/trenches
        // (which bridge on 3–4 axes) are healed up to 3.5 m wide, while L-shaped architectural setbacks (1 diagonal
        // axis only), polygon lightwells, wide courtyards, pitched gable ridges, smooth valleys, and porches stay untouched.
        closed_buf.clear();
        closed_buf.extend_from_slice(med_buf);
        let b2_needed = b1_has_drop || (b1_max as i32 - b1_min as i32) > 14;
        if tstep == 5 && w >= 3 && h >= 3 && b2_needed {
            const CLOSE_R: usize = 3;
            let (wi, hi) = (w as i32, h as i32);
            // 3-cell sentinel-padded copy (`B2_OUT` outside footprint, `B2_DROP` invalid inside dropout) removes all
            // bounds/inside/min_roof checks from the 4-axis 3-step rays. On flat roofs (the ~99% case), `pmax <= thresh`
            // skips the negative ray and avoids sorting `bridges`, and iteration 2 scans only the +/-3 halo around cells
            // changed in iteration 1.
            const B2_OUT: i16 = i16::MIN;
            const B2_DROP: i16 = i16::MIN + 1;
            let s3 = w + CLOSE_R * 2;
            let s3_i = s3 as isize;
            let axes_d: [isize; 4] = [1, s3_i, s3_i + 1, 1 - s3_i];
            if b_base > -32000 {
                b2_pad.clear();
                b2_pad.resize(s3 * (h + CLOSE_R * 2), B2_OUT);
                for lj in 0..h {
                    let src_row = lj * w;
                    let dst_row = (lj + CLOSE_R) * s3 + CLOSE_R;
                    for li in 0..w {
                        let k = src_row + li;
                        if inside[k] {
                            let v = med_buf[k];
                            b2_pad[dst_row + li] = if v != NONE && v >= min_roof[k] { v } else { B2_DROP };
                        }
                    }
                }
                let (mut y_lo, mut y_hi, mut x_lo, mut x_hi) = (0usize, h - 1, 0usize, w - 1);
                let rim_of = |cur_i: i32, a: i16, b: i16, c: i16| -> i32 {
                    let mut rim = 0i32;
                    let mut prev = cur_i;
                    for nv in [a, b, c] {
                        if nv == B2_OUT { break; }
                        if nv == B2_DROP { continue; }
                        let nvi = nv as i32;
                        let d = nvi - prev;
                        if d > rim { rim = d; }
                        prev = nvi;
                    }
                    rim
                };
                let b1_max_i = b1_max as i32;
                for iter in 0..2 {
                    b2_writes.clear();
                    let (mut ny_lo, mut ny_hi, mut nx_lo, mut nx_hi) = (h, 0usize, w, 0usize);
                    for lj in y_lo..=y_hi {
                        let row_k = lj * w;
                        let row_p = (lj + CLOSE_R) * s3 + CLOSE_R;
                        for li in x_lo..=x_hi {
                            let pk_u = row_p + li;
                            let pv = b2_pad[pk_u];
                            if pv == B2_OUT { continue; }
                            let k = row_k + li;
                            let cur_valid = pv != B2_DROP;
                            let cur_eff = if cur_valid { pv } else { min_roof[k] };
                            let cur_i = cur_eff as i32;
                            let thresh = if cur_valid { cur_i + 14 } else { cur_i };
                            if b1_max_i <= thresh { continue; }
                            let pk = pk_u as isize;
                            let mut bridges = [(cur_eff, 0i32); 4];
                            let mut bn = 0usize;
                            for (ai, &d) in axes_d.iter().enumerate() {
                                if ai == 3 && bn == 0 { break; }
                                let v1 = b2_pad[(pk + d) as usize];
                                if v1 == B2_OUT { continue; }
                                let v2 = b2_pad[(pk + d * 2) as usize];
                                let v3 = if v2 == B2_OUT { B2_OUT } else { b2_pad[(pk + d * 3) as usize] };
                                let pmax = v1.max(v2).max(v3);
                                if (pmax as i32) <= thresh { continue; }
                                let n1 = b2_pad[(pk - d) as usize];
                                if n1 == B2_OUT { continue; }
                                let n2 = b2_pad[(pk - d * 2) as usize];
                                let n3 = if n2 == B2_OUT { B2_OUT } else { b2_pad[(pk - d * 3) as usize] };
                                let nmax = n1.max(n2).max(n3);
                                if (nmax as i32) <= thresh { continue; }
                                let pos_rim = rim_of(cur_i, v1, v2, v3);
                                let neg_rim = rim_of(cur_i, n1, n2, n3);
                                bridges[bn] = (pmax.min(nmax), pos_rim.max(neg_rim));
                                bn += 1;
                            }
                            if bn >= 2 {
                                bridges[..bn].sort_unstable_by_key(|b| std::cmp::Reverse(b.0));
                                let (bridge2, rim2) = bridges[1];
                                let depth = bridge2 as i32 - cur_i;
                                if (!cur_valid && bridge2 > cur_eff) || (depth > 14 && (rim2 >= 9 || depth >= 20)) {
                                    b2_writes.push((k, pk_u, bridge2));
                                    if iter == 0 {
                                        if lj < ny_lo { ny_lo = lj; }
                                        if lj > ny_hi { ny_hi = lj; }
                                        if li < nx_lo { nx_lo = li; }
                                        if li > nx_hi { nx_hi = li; }
                                    }
                                }
                            }
                        }
                    }
                    if b2_writes.is_empty() {
                        break;
                    }
                    for &(k, pk_u, val) in b2_writes.iter() {
                        closed_buf[k] = val;
                        b2_pad[pk_u] = if val != NONE && val >= min_roof[k] { val } else { B2_DROP };
                    }
                    if iter == 0 {
                        y_lo = ny_lo.saturating_sub(CLOSE_R);
                        y_hi = (ny_hi + CLOSE_R).min(h - 1);
                        x_lo = nx_lo.saturating_sub(CLOSE_R);
                        x_hi = (nx_hi + CLOSE_R).min(w - 1);
                    }
                }
            } else {
                const AXES: [(i32, i32); 4] = [(1, 0), (0, 1), (1, 1), (1, -1)];
                for _iter in 0..2 {
                    med_buf.copy_from_slice(closed_buf);
                    let mut changed = false;
                    for lj in 0..h {
                        for li in 0..w {
                            let k = lj * w + li;
                            if !inside[k] { continue; }
                            let cur = med_buf[k];
                            let cur_valid = cur != NONE && cur >= min_roof[k];
                            let cur_eff = if cur_valid { cur } else { min_roof[k] };
                            let mut bridges = [(cur_eff, 0i32); 4];
                            let mut bn = 0usize;
                            for &(dx, dy) in &AXES {
                                let mut pos_max = i16::MIN;
                                let mut pos_rim = 0i32;
                                let mut prev = cur_eff;
                                for step in 1..=(CLOSE_R as i32) {
                                    let (nx, ny) = (li as i32 + dx * step, lj as i32 + dy * step);
                                    if nx < 0 || nx >= wi || ny < 0 || ny >= hi { break; }
                                    let nk = ny as usize * w + nx as usize;
                                    if !inside[nk] { break; }
                                    let nv = med_buf[nk];
                                    if nv == NONE || nv < min_roof[nk] { continue; }
                                    pos_rim = pos_rim.max(nv as i32 - prev as i32);
                                    prev = nv;
                                    if nv > pos_max { pos_max = nv; }
                                }
                                if pos_max == i16::MIN { continue; }
                                let mut neg_max = i16::MIN;
                                let mut neg_rim = 0i32;
                                let mut prev = cur_eff;
                                for step in 1..=(CLOSE_R as i32) {
                                    let (nx, ny) = (li as i32 - dx * step, lj as i32 - dy * step);
                                    if nx < 0 || nx >= wi || ny < 0 || ny >= hi { break; }
                                    let nk = ny as usize * w + nx as usize;
                                    if !inside[nk] { break; }
                                    let nv = med_buf[nk];
                                    if nv == NONE || nv < min_roof[nk] { continue; }
                                    neg_rim = neg_rim.max(nv as i32 - prev as i32);
                                    prev = nv;
                                    if nv > neg_max { neg_max = nv; }
                                }
                                if neg_max == i16::MIN { continue; }
                                bridges[bn] = (pos_max.min(neg_max), pos_rim.max(neg_rim));
                                bn += 1;
                            }
                            if bn >= 2 {
                                bridges[..bn].sort_unstable_by_key(|b| std::cmp::Reverse(b.0));
                                let (bridge2, rim2) = bridges[1];
                                let depth = bridge2 as i32 - cur_eff as i32;
                                if (!cur_valid && bridge2 > cur_eff) || (depth > 14 && (rim2 >= 9 || depth >= 20)) {
                                    closed_buf[k] = bridge2;
                                    changed = true;
                                }
                            }
                        }
                    }
                    if !changed { break; }
                }
            }
            // Pass B3 (L0): Perimeter wall-hit cliff healing + 1D 5-tap perimeter sawtooth regularization (#868).
            // B3a: Regularize razor-thin <= 1.0 m (`edge_dist <= 2`) perimeter wall-hit dropouts (pulling up
            // > 1.5 m drops) AND upward taller-neighbor lidar spillover blades (clamping > 1.8 m fins) where an
            // abrupt >= 1.2 m vertical step meets a sustained >= 1.0 m interior roof plateau.
            // Diagonal scans require both tangential neighbors inside so convex 90-degree corner porches stay untouched.
            b3_writes.clear();
            const DIRS8: [(i32, i32); 8] = [
                (1, 0), (-1, 0), (0, 1), (0, -1),
                (1, 1), (-1, -1), (1, -1), (-1, 1),
            ];
            for (ed, ring) in [(1u8, ring1.as_slice()), (2u8, ring2.as_slice())] {
                for &(xi, yi) in ring {
                    let (li, lj) = (xi as usize, yi as usize);
                    let k = lj * w + li;
                    let cur = closed_buf[k];
                    if cur == NONE || cur < min_roof[k] { continue; }
                    let mut pull_up: Option<i16> = None;
                    let mut clamp_dn: Option<i16> = None;
                    for &(di, dj) in &DIRS8 {
                        let diag = di != 0 && dj != 0;
                        if diag {
                            // Only scan diagonally inward on a straight 45-degree wall (both tangential neighbors
                            // along the diagonal wall are inside; convex 90-degree porch corners fail this check).
                            let t1x = li as i32 + di;
                            let t1y = lj as i32 - dj;
                            let t2x = li as i32 - di;
                            let t2y = lj as i32 + dj;
                            let ok_t1 = t1x >= 0 && t1x < wi && t1y >= 0 && t1y < hi && inside[t1y as usize * w + t1x as usize];
                            let ok_t2 = t2x >= 0 && t2x < wi && t2y >= 0 && t2y < hi && inside[t2y as usize * w + t2x as usize];
                            if !ok_t1 || !ok_t2 { continue; }
                        }
                        let mut near_out = false;
                        for back in 1..=(ed as i32) {
                            let bx = li as i32 - di * back;
                            let by = lj as i32 - dj * back;
                            if bx < 0 || bx >= wi || by < 0 || by >= hi || !inside[by as usize * w + bx as usize] {
                                near_out = true;
                                break;
                            }
                        }
                        if !near_out { continue; }
                        let mut vals = [NONE; 5];
                        vals[0] = cur;
                        let mut valid_steps = 0usize;
                        for step in 1..=4 {
                            let nx = li as i32 + di * step;
                            let ny = lj as i32 + dj * step;
                            if nx < 0 || nx >= wi || ny < 0 || ny >= hi { break; }
                            let nk = ny as usize * w + nx as usize;
                            if !inside[nk] { break; }
                            let nv = closed_buf[nk];
                            if nv == NONE || nv < min_roof[nk] { break; }
                            vals[step as usize] = nv;
                            valid_steps = step as usize;
                        }
                        let max_cliff_step = if ed == 1 { 3 } else { 2 };
                        for s1 in 1..=max_cliff_step {
                            if s1 + 2 > valid_steps { break; }
                            let h_cliff = vals[s1];
                            let step_up = h_cliff as i32 - vals[s1 - 1] as i32;
                            let total_drop = h_cliff as i32 - cur as i32;
                            if step_up >= 12
                                && total_drop > 15
                                && vals[s1 + 1] as i32 >= h_cliff as i32 - 6
                                && vals[s1 + 2] as i32 >= h_cliff as i32 - 6
                            {
                                pull_up = Some(pull_up.map_or(h_cliff, |prev| prev.max(h_cliff)));
                                break;
                            }
                            let step_dn = vals[s1 - 1] as i32 - h_cliff as i32;
                            let total_rise = cur as i32 - h_cliff as i32;
                            if step_dn >= 12
                                && total_rise > 18
                                && vals[s1 + 1] as i32 <= h_cliff as i32 + 6
                                && vals[s1 + 2] as i32 <= h_cliff as i32 + 6
                            {
                                clamp_dn = Some(clamp_dn.map_or(h_cliff, |prev| prev.min(h_cliff)));
                                break;
                            }
                        }
                    }
                    if let Some(h_up) = pull_up {
                        b3_writes.push((k, h_up));
                    } else if let Some(h_dn) = clamp_dn {
                        b3_writes.push((k, h_dn));
                    }
                }
            }
            for &(k, v) in b3_writes.iter() {
                closed_buf[k] = v;
            }
            // B3b: 1D 5-tap perimeter median along `edge_dist == 1` and `2` cells (identity on monotonic gable slopes,
            // clean architectural stoops <= 1.1 m, and >= 1.5 m flat steps; removes >= 1.2 m parapet sawtooth & pull_up spikes).
            for (ring, target_ed) in [(&ring1, 1u8), (&ring2, 2u8)] {
                b3_writes.clear();
                let mut perim_vals = [0i16; 25];
                for &(xi, yi) in ring.iter() {
                    let (li, lj) = (xi as usize, yi as usize);
                    let k = lj * w + li;
                    let cur = closed_buf[k];
                    if cur == NONE || cur < min_roof[k] { continue; }
                    let mut cnt = 0usize;
                    let ny0 = lj.saturating_sub(2);
                    let ny1 = (lj + 2).min(h - 1);
                    let nx0 = li.saturating_sub(2);
                    let nx1 = (li + 2).min(w - 1);
                    for nj in ny0..=ny1 {
                        let nrow = nj * w;
                        for ni in nx0..=nx1 {
                            let nk = nrow + ni;
                            if edge_dist[nk] == target_ed && closed_buf[nk] != NONE && closed_buf[nk] >= min_roof[nk] {
                                perim_vals[cnt] = closed_buf[nk];
                                cnt += 1;
                            }
                        }
                    }
                    if cnt >= 4 {
                        sort_small_i16(&mut perim_vals[..cnt]);
                        let pmed = perim_vals[cnt / 2];
                        if (cur as i32 - pmed as i32).abs() >= 12 {
                            b3_writes.push((k, pmed));
                        }
                    }
                }
                for &(k, v) in b3_writes.iter() {
                    closed_buf[k] = v;
                }
            }
        }
        // Commit repaired roof heights back to `p.top`.
        for lj in 0..h {
            let j = j0 + lj as i32;
            let row_top = (j * tw) as usize;
            let row_k = lj * w;
            for li in 0..w {
                let k = row_k + li;
                if !inside[k] { continue; }
                let out = closed_buf[k];
                if out != NONE && out >= min_roof[k] {
                    p.top[row_top + (i0 + li as i32) as usize] = out;
                }
            }
        }
        // Pass C: Fill missing eaves on street-facing edges, and repair collapsed or taller-neighbor spillover
        // baked eaves (`a[2] & 128 != 0`) on ALL edges so stale side-wall eaves never undo B3a/B2 roof repairs (#868).
        let mut best_street: Option<(f32, i32)> = None;
        let mut ring_start = 0usize;
        for ei in 0..b_count {
            let a = p.verts[b_first + ei];
            let last = a[2] & 4 != 0 || ei == b_count - 1;
            let c = p.verts[b_first + if last { ring_start } else { ei + 1 }];
            if last {
                ring_start = ei + 1;
            }
            let is_street = a[2] & 2 != 0;
            let has_baked = a[2] & 128 != 0;
            if !is_street && !has_baked {
                continue;
            }
            let (dx, dz) = ((c[0] - a[0]) as f32, (c[1] - a[1]) as f32);
            let long = (dx * dx + dz * dz).sqrt();
            if long < 7.0 {
                continue;
            }
            let (mx, mz) = ((a[0] + c[0]) as f32 * 0.5, (a[1] + c[1]) as f32 * 0.5);
            let edge_floor = b_base.max(p.ground(mx as i32, mz as i32)) + 24;
            let has_valid = has_baked && ((a[2] >> 8) as i16 as i32) >= edge_floor;
            let (tx, tz) = (dx / long, dz / long);
            let n1 = (-tz, tx);
            let inward = if p.point_inside(&p.buildings[bi], (mx + n1.0 * 5.0) as i32, (mz + n1.1 * 5.0) as i32) {
                n1
            } else {
                (tz, -tx)
            };
            let mut shallow = [0i32; 5];
            let mut shallow_n = 0usize;
            let mut deep = [0i32; 5];
            let mut deep_n = 0usize;
            let mut max_both = [0i32; 5];
            let mut max_both_n = 0usize;
            for t in [0.15f32, 0.32, 0.50, 0.68, 0.85] {
                let sample = |depth, within_footprint| {
                    let x = (a[0] as f32 + dx * t + inward.0 * depth) as i32;
                    let z = (a[1] as f32 + dz * t + inward.1 * depth) as i32;
                    if within_footprint && !p.point_inside(&p.buildings[bi], x, z) { return None; }
                    let floor_here = b_base.max(p.ground(x, z)) + 24;
                    p.top(x, z).filter(|&height| height >= floor_here)
                };
                let lip = sample(6.0, false);
                let inner = sample(12.0, !has_valid);
                if let Some(v) = lip { shallow[shallow_n] = v; shallow_n += 1; }
                if let Some(v) = inner { deep[deep_n] = v; deep_n += 1; }
                if has_valid {
                    // An existing eave is lowered only if both depths support the lower roof.
                    if let Some(v) = lip.max(inner) { max_both[max_both_n] = v; max_both_n += 1; }
                }
            }
            let median = |samples: &mut [i32]| {
                for i in 1..samples.len() {
                    let x = samples[i];
                    let mut j = i;
                    while j > 0 && samples[j - 1] > x { samples[j] = samples[j - 1]; j -= 1; }
                    samples[j] = x;
                }
                (samples.len() >= 3).then(|| samples[samples.len() / 2])
            };
            let lip_med = median(&mut shallow[..shallow_n]);
            let inner_med = median(&mut deep[..deep_n]);
            let both_med = median(&mut max_both[..max_both_n]);
            let eave = if has_valid {
                let baked = (a[2] >> 8) as i16 as i32;
                if let (Some(lip), Some(roof)) = (lip_med, inner_med)
                    && lip >= baked + 15
                    && roof >= baked + 15
                {
                    // Collapsed baked eave sitting >= 1.5 m below the repaired roof right behind the edge (#868).
                    lip
                } else if let (Some(lip), Some(roof)) = (lip_med, inner_med)
                    && baked >= lip + 18
                    && baked >= roof + 18
                {
                    // Stale taller-neighbor spillover eave sitting >= 1.8 m above the repaired roof (#868).
                    lip
                } else if is_home && is_street {
                    both_med.filter(|height| baked > height + 6).unwrap_or(baked)
                } else {
                    baked
                }
            } else if is_street || has_baked {
                // Missing street eave, or collapsed baked eave below local ground floor.
                match (lip_med, inner_med) {
                    (Some(lip), Some(roof)) if roof >= lip + 18 => roof,
                    (Some(lip), _) => lip,
                    (None, Some(roof)) => roof,
                    (None, None) => continue,
                }
            } else {
                continue;
            };
            p.verts[b_first + ei][2] = (a[2] & !0xff_ff00) | 128 | ((eave & 0xffff) << 8);
            if is_street && best_street.is_none_or(|(bl, _)| long > bl) {
                best_street = Some((long, eave));
            }
        }
        // Pass C2: Smooth isolated collapsed eaves on short collinear segments between matching street-edge neighbors (#868).
        {
            let ring_end = p.verts[b_first..b_first + b_count]
                .iter()
                .position(|v| v[2] & 4 != 0)
                .map_or(b_count, |i| i + 1);
            if ring_end >= 3 {
                let mut fixes: Vec<(usize, i32)> = Vec::new();
                for ei in 0..ring_end {
                    let a = p.verts[b_first + ei];
                    if a[2] & (2 | 128) != (2 | 128) { continue; }
                    let c = p.verts[b_first + (ei + 1) % ring_end];
                    let (dx, dz) = ((c[0] - a[0]) as f32, (c[1] - a[1]) as f32);
                    let len = (dx * dx + dz * dz).sqrt();
                    if !(1.0..=40.0).contains(&len) { continue; }
                    let (ux, uz) = (dx / len, dz / len);
                    let prev_i = if ei == 0 { ring_end - 1 } else { ei - 1 };
                    let next_i = (ei + 1) % ring_end;
                    let pa = p.verts[b_first + prev_i];
                    let na = p.verts[b_first + next_i];
                    let nc = p.verts[b_first + (next_i + 1) % ring_end];
                    if pa[2] & (2 | 128) != (2 | 128) || na[2] & (2 | 128) != (2 | 128) { continue; }
                    let (pdx, pdz) = ((a[0] - pa[0]) as f32, (a[1] - pa[1]) as f32);
                    let plen = (pdx * pdx + pdz * pdz).sqrt();
                    let (ndx, ndz) = ((nc[0] - na[0]) as f32, (nc[1] - na[1]) as f32);
                    let nlen = (ndx * ndx + ndz * ndz).sqrt();
                    if plen < 1.0 || nlen < 1.0 { continue; }
                    if (pdx * ux + pdz * uz) / plen > 0.985 && (ndx * ux + ndz * uz) / nlen > 0.985 {
                        let ev = (a[2] >> 8) as i16 as i32;
                        let pev = (pa[2] >> 8) as i16 as i32;
                        let nev = (na[2] >> 8) as i16 as i32;
                        let target = (pev + nev) / 2;
                        if (pev - nev).abs() <= 6 && (target - ev).abs() >= 15 {
                            fixes.push((ei, target));
                        }
                    }
                }
                for (ei, ev) in fixes {
                    let f = p.verts[b_first + ei][2];
                    p.verts[b_first + ei][2] = (f & !0xff_ff00) | 128 | ((ev & 0xffff) << 8);
                }
                // Clear stale lower eaves on tiny (< 0.5 m) micro-jogs adjoining a much taller street wing
                // so a 10-40 cm step vertex at a party-wall boundary cannot drag the taller corner down (#868).
                for ei in 0..ring_end {
                    let a = p.verts[b_first + ei];
                    if a[2] & 128 == 0 { continue; }
                    let c = p.verts[b_first + (ei + 1) % ring_end];
                    let len = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
                    if len >= 5.0 { continue; }
                    let ev = (a[2] >> 8) as i16 as i32;
                    let prev = p.verts[b_first + if ei == 0 { ring_end - 1 } else { ei - 1 }][2];
                    let next = p.verts[b_first + (ei + 1) % ring_end][2];
                    let taller_street = [prev, next].iter().any(|&nf| {
                        nf & (2 | 128) == (2 | 128) && ((nf >> 8) as i16 as i32) >= ev + 15
                    });
                    if taller_street {
                        p.verts[b_first + ei][2] = a[2] & !(128 | 0xff_ff00);
                    }
                }
            }
            // Pass D (L0): Post-eave street-corner bite healing (#868).
            // Behind a verified flat street cornice, lidar smearing beside an adjacent lower building wing can chew
            // a 1.5–2.5 m triangular corner bite below the street edge's own eave (`cur <= eave - 6`), while both the
            // roof directly behind (inward) and beside (along the street wall) sit on the flat plateau `>= eave - 3`.
            // Real pitched/hipped roofs rise above their eave (`cur >= eave`), and sunken parapet roofs never hit a
            // flat `>= eave - 3` plateau inward, so both remain untouched.
            if tstep == 5 && ring_end >= 3 {
                let (wi, hi) = (w as i32, h as i32);
                let hits_plateau = |cx_f: f32, cz_f: f32, dx_f: f32, dz_f: f32, max_steps: i32, cur: i16, eave: i16| -> bool {
                    let mut high_hits = 0u32;
                    let mut last_k = usize::MAX;
                    for step in 1..=max_steps {
                        let px = cx_f + dx_f * (step as f32 * 5.0);
                        let pz = cz_f + dz_f * (step as f32 * 5.0);
                        let li = (px.floor() as i32 - tx0).div_euclid(5) - i0;
                        let lj = (pz.floor() as i32 - tz0).div_euclid(5) - j0;
                        if li < 0 || li >= wi || lj < 0 || lj >= hi { break; }
                        let nk = lj as usize * w + li as usize;
                        if nk == last_k { continue; }
                        last_k = nk;
                        if !inside[nk] { break; }
                        let nv = closed_buf[nk];
                        if nv == NONE || nv < min_roof[nk] { continue; }
                        if (nv as i32) < (cur as i32) - 25 { break; }
                        if (nv as i32) >= (eave as i32) - 3 {
                            high_hits += 1;
                            if high_hits >= 2 { return true; }
                        }
                    }
                    false
                };
                for ei in 0..ring_end {
                    let a = p.verts[b_first + ei];
                    if a[2] & (2 | 128) != (2 | 128) { continue; }
                    let c = p.verts[b_first + (ei + 1) % ring_end];
                    let (dx, dz) = ((c[0] - a[0]) as f32, (c[1] - a[1]) as f32);
                    let len = (dx * dx + dz * dz).sqrt();
                    if len < 15.0 { continue; }
                    let eave = (a[2] >> 8) as i16;
                    let (tx, tz) = (dx / len, dz / len);
                    let (mx, mz) = ((a[0] + c[0]) as f32 * 0.5, (a[1] + c[1]) as f32 * 0.5);
                    let n1 = (-tz, tx);
                    let (ix, iz) = if p.point_inside(&p.buildings[bi], (mx + n1.0 * 5.0) as i32, (mz + n1.1 * 5.0) as i32) {
                        n1
                    } else {
                        (tz, -tx)
                    };
                    let s_max = (len / 2.5).ceil() as i32;
                    for s in -2..=(s_max + 2) {
                        let along = s as f32 * 2.5;
                        for d in 1..=7 {
                            let dist = d as f32 * 5.0 - 2.5;
                            let px = a[0] as f32 + tx * along + ix * dist;
                            let pz = a[1] as f32 + tz * along + iz * dist;
                            let li = (px.floor() as i32 - tx0).div_euclid(5) - i0;
                            let lj = (pz.floor() as i32 - tz0).div_euclid(5) - j0;
                            if li < 0 || li >= wi || lj < 0 || lj >= hi { continue; }
                            let k = lj as usize * w + li as usize;
                            if !inside[k] { continue; }
                            let cur = closed_buf[k];
                            if cur == NONE || cur < min_roof[k] { continue; }
                            let drop = eave as i32 - cur as i32;
                            if !(4..=40).contains(&drop) { continue; }
                            let cx_f = (tx0 + (i0 + li) * tstep + half) as f32 + 0.5;
                            let cz_f = (tz0 + (j0 + lj) * tstep + half) as f32 + 0.5;
                            if hits_plateau(cx_f, cz_f, ix, iz, 8, cur, eave)
                                && (hits_plateau(cx_f, cz_f, tx, tz, 7, cur, eave)
                                    || hits_plateau(cx_f, cz_f, -tx, -tz, 7, cur, eave))
                            {
                                let gx = (i0 + li) as usize;
                                let gz = (j0 + lj) as usize;
                                p.top[gz * tw as usize + gx] = eave;
                            }
                        }
                    }
                }
            }
        }
        p.buildings[bi].eave_med = best_street.map_or(roof_lo as i32, |(_, ev)| ev);
        // A roof of several levels takes one height a deck (#1825). Other buildings' repairs read this roof as scanned,
        // so the decks go in when all of them are done.
        if fit_enabled && tstep == 5 {
            let place = |k: usize| (j0 as usize + k / w) * tw as usize + i0 as usize + k % w;
            for k in 0..w * h {
                let scanned = p.top[place(k)];
                closed_buf[k] = if inside[k] && scanned >= min_roof[k] { scanned } else { NONE };
            }
            if decks::level_decks(closed_buf, w, tstep, decks) {
                // A court this near the least height a roof may have stays as scanned: a column under that height is
                // drawn at the building's eave, storeys up.
                let roof = (0..w * h).filter(|&k| closed_buf[k] != NONE);
                let clear = |k: usize| {
                    let low = i32::from(closed_buf[k].min(p.top[place(k)]));
                    if low < i32::from(min_roof[k]) + 10 { return false; }
                    // roof_raster can use this sample from any of eight neighbouring
                    // cells. On a slope, changing it past a neighbour's floor can
                    // swap a low terrace for the eave of a tower or vice versa.
                    if flat_ground { return true; }
                    let (i, j) = (k % w, k / w);
                    (j.saturating_sub(1)..(j + 2).min(h)).all(|z| {
                        (i.saturating_sub(1)..(i + 2).min(w)).all(|x| low >= i32::from(min_roof[z * w + x]) + 10)
                    })
                };
                // A tile's samples reach `over` past its edge. Unless that takes in the whole of a building for the tiles
                // on both sides of an edge, they may find other levels in it. Such a roof is as scanned at the edge,
                // where both have the same samples, and level 8 m in.
                let (wide, over) = ((p.gw - 1) * p.gstep, p.gx0 - tx0);
                let cut = [(b_low[0], b_high[0], p.gx0), (b_low[1], b_high[1], p.gz0)].iter().any(|&(low, high, edge)| {
                    [edge, edge + wide].iter().any(|&e| low < e && high >= e && (low < e - over || high >= e + over))
                });
                let eased = |k: usize| {
                    let (x, z) = (tx0 + (i0 + (k % w) as i32) * tstep + 2, tz0 + (j0 + (k / w) as i32) * tstep + 2);
                    let from_edge = (x - p.gx0).min(z - p.gz0).min(p.gx0 + wide - 1 - x).min(p.gz0 + wide - 1 - z);
                    let part = if cut { (from_edge - 5).clamp(0, 80) } else { 80 };
                    let scanned = i32::from(p.top[place(k)]);
                    (scanned + (i32::from(closed_buf[k]) - scanned) * part / 80) as i16
                };
                levelled.extend(roof.filter(|&k| clear(k)).map(|k| (place(k) as u32, p.top[place(k)], eased(k))));
            }
        }
    }
    });
    // Outlines overlap at some party walls. A sample that a later building has since written is that building's.
    for (at, scanned, height) in levelled {
        if p.top[at as usize] == scanned { p.top[at as usize] = height; }
    }
}
