//! Curb-relative paving for the SF renderer. A moving 128 m square reuses
//! the survey already in the core. Distances along a polyline always start
//! at its first vertex, even when the visible window cuts it in two.
use super::{Kerbs, STATE};
use std::cell::RefCell;

const SIDE: i32 = 16;
const BIN: i32 = 80; // 8 m
const RADIUS: i32 = SIDE * BIN / 2;
const LIMIT: usize = 16384; // words reserved at the end of the marks buffer
const HEADER: usize = 4 + (SIDE * SIDE) as usize + 1;

thread_local! {
    static WALK: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
}

pub(super) fn bytes() -> usize {
    WALK.with_borrow(|v| v.capacity() * 4)
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_sidewalk_words() -> usize {
    WALK.with_borrow(|v| v.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_sidewalks(x: i32, z: i32) -> *const f32 {
    WALK.with_borrow_mut(|out| {
        out.clear();
        let ok = STATE.with(|s| {
            write(
                out,
                &s.kerbs.borrow(),
                &s.marks.borrow().lines.crossings,
                x,
                z,
            )
        });
        if !ok {
            out.clear();
        }
        out.as_ptr()
    })
}

// Each record holds a start point, unit tangent, length, chainage and width, all
// in 10 cm cells. Zero length denotes a pad, pointing along the curb.
// Its last word distinguishes a landing (>= -1) from an inset lid or grate.
const WORDS: usize = 7;
type Edge = [f32; WORDS];

fn bins([x, z, u, v, len, _, width]: Edge, mut visit: impl FnMut(usize)) {
    let reach = if len == 0. && width < -1. {
        7.0
    } else if len <= 0.0 {
        62.0
    } else {
        // Keep the last fitted row, then a metre of blend. The survey
        // tops out at 40 ft. Unknown frontages use a five-metre course.
        width.clamp(50., 122.) + 12.
    };
    let len = len.abs();
    let bin = |a: f32| (a / BIN as f32).floor() as i32;
    let end_x = x + u * len;
    let end_z = z + v * len;
    let half = BIN as f32 * 0.5;
    let limit = (reach + half * std::f32::consts::SQRT_2).powi(2);
    for j in bin(z.min(end_z) - reach).max(0)..=bin(z.max(end_z) + reach).min(SIDE - 1) {
        for i in bin(x.min(end_x) - reach).max(0)..=bin(x.max(end_x) + reach).min(SIDE - 1) {
            let dx = (i * BIN) as f32 + half - x;
            let dz = (j * BIN) as f32 + half - z;
            let t = (dx * u + dz * v).clamp(0.0, len);
            if (dx - u * t).powi(2) + (dz - v * t).powi(2) <= limit {
                visit((j * SIDE + i) as usize);
            }
        }
    }
}

// One possible fitting in nine flags. Pick a whole flag on a straight
// reach, away from the mitres. Both its seed and its centre are absolute:
// clipping the edge to a moving index must never shift or replace it.
fn services(out: &mut Vec<f32>, end: usize, k: &Kerbs, cursor: &mut [usize]) {
    let mut available = LIMIT.saturating_sub(out.len() + cursor.iter().sum::<usize>());
    let (x0, z0) = (out[0], out[1]);
    let r = RADIUS as f32;
    STATE.with(|st| {
        let packs = st.packs.borrow();
        for at in (HEADER..end).step_by(WORDS) {
            let [a, b, u, v, len, start, width]: Edge = out[at..at + WORDS].try_into().unwrap();
            if width < 17. || len < 48. {
                continue;
            }
            let (ax, az) = (x0 + a, z0 + b);
            let projected = (r - a) * u + (r - b) * v;
            let bay = |s: f32| ((start + s) / 135.).floor() as i32;
            for i in bay((projected - 940.).max(24.))..=bay((projected + 940.).min(len - 24.)) {
                let pick = super::hash(ax as i32, az as i32, i as u32);
                let s = 135. * i as f32 + 22.5 + 15. * (pick % 7) as f32 - start;
                if s < 24. || s > len - 24. {
                    continue;
                }
                let (x, z) = (ax + u * s, az + v * s);
                let (cx, cz) = (x - 6.3 * v - x0, z + 6.3 * u - z0);
                if (cx - r).abs().max((cz - r).abs()) > r + 7. {
                    continue;
                }
                let Some(p) = super::pick(&packs, x.floor() as i32, z.floor() as i32, 1) else { continue };
                if !super::landings::Landings::service(p, k, x, z, u, v) {
                    continue;
                }
                let record = [cx, cz, u, v, 0., 0., if pick & 128 == 0 { -2. } else { -3. }];
                // Optional metalwork must never cost the player a curb.
                let mut cost = WORDS;
                bins(record, |_| cost += 1);
                if cost > available {
                    return;
                }
                available -= cost;
                bins(record, |i| cursor[i] += 1);
                out.extend(record);
            }
        }
    });
}

// Follow the crossing's outward ray to the surveyed edge. The graph often
// stops a metre early or runs a little onto the sidewalk. Do not tag a
// parallel curb, the opposite bank, or a split in the middle of the road.
pub(super) fn landing(
    edges: impl Iterator<Item = Edge>,
    x: f32,
    z: f32,
    dx: f32,
    dz: f32,
) -> Option<Edge> {
    let length = (dx * dx + dz * dz).sqrt();
    if length < 10.0 {
        return None;
    }
    let (dx, dz) = (dx / length, dz / length);
    let mut best = 36.0;
    let mut hit = None;
    for edge in edges {
        let [ax, az, u, v, len, _, _] = edge;
        let across = u * dz - v * dx;
        if across < 0.50 {
            continue;
        }
        let t = ((ax - x) * dz - (az - z) * dx) / -across;
        if t < -0.01 || t > len + 0.01 {
            continue;
        }
        let d = ((az - z) * u - (ax - x) * v) / across;
        if d.abs() < best && d > -0.48 * length {
            best = d.abs();
            hit = Some([x + dx * d, z + dz * d, u, v, 0.0, 0.0, 0.0]);
        }
    }
    hit
}

fn write(out: &mut Vec<f32>, k: &Kerbs, crossings: &[[i32; 4]], x: i32, z: i32) -> bool {
    if (k.verts.is_empty() && k.openings.is_empty())
        || x.unsigned_abs().max(z.unsigned_abs()) > 1 << 24
        || out.try_reserve_exact(LIMIT).is_err()
    {
        return false;
    }
    let x0 = x - RADIUS;
    let z0 = z - RADIUS;
    let ids = k.nearby_ids(x0, z0, x + RADIUS, z + RADIUS);
    if ids.is_empty() && k.openings.is_empty() {
        return false;
    }
    out.resize(HEADER, 0.0);
    out[..4].copy_from_slice(&[x0 as f32, z0 as f32, SIDE as f32, BIN as f32]);
    let mut poly = usize::MAX;
    let mut prev = 0;
    let mut run = 0.0;
    for id in ids {
        let pi = (id >> 15) as usize;
        let si = (id & 0x7fff) as usize;
        if pi != poly {
            poly = pi;
            prev = 0;
            run = 0.0;
        }
        let start = k.polys[pi].0 as usize;
        for pair in k.verts[start + prev..=start + si].windows(2) {
            let dx = (pair[1][0] - pair[0][0]) as f32;
            let dz = (pair[1][1] - pair[0][1]) as f32;
            run += (dx * dx + dz * dz).sqrt() * 0.25;
        }
        prev = si;
        let Some(e) = k.eval_of(pi, si) else { continue };
        let edge = [
            e.ax - x0 as f32,
            e.az - z0 as f32,
            e.nz,
            -e.nx,
            e.len2.sqrt(),
            run,
            f32::from(super::walk_widths::paving_width(k, pi, si)),
        ];
        let mut inside = false;
        bins(edge, |_| inside = true);
        if !inside {
            continue;
        }
        // Use the same settlement as the ground at the centre of the
        // segment. A curb through a lot must not leave a cap or a landing
        // after the terrain restores the underlying walk.
        let mx = e.ax + e.dx * 0.5;
        let mz = e.az + e.dz * 0.5;
        let borders_road = STATE.with(|s| {
            let packs = s.packs.borrow();
            let mut by = 0.;
            if let Some(p) = super::pick(&packs, mx.floor() as i32, mz.floor() as i32, 1) {
                by = p.return_offset(mx, mz, 0.);
                // A fillet owns its own position and azimuth. Do not
                // also send the displaced arc through the middle of it.
                if by > 0.
                    && p.returns
                        .runs
                        .iter()
                        .any(|r| r.blend == 0. && r.offset(mx, mz, 0.) > 0.)
                {
                    return false;
                }
            }
            for (d, expected) in [(-3.0 - by, super::ROAD), (3.0 - by, super::PAVEMENT)] {
                let px = (mx + d * e.nx).floor() as i32;
                let pz = (mz + d * e.nz).floor() as i32;
                if let Some(p) = super::pick(&packs, px, pz, 1) {
                    let sdf = p.resolve_kerb_global(k, px, pz);
                    let surface = p.surface_with_kerbs(px, pz, sdf).0 & 7;
                    if surface != expected
                        && !(expected == super::PAVEMENT
                            && surface == super::YARD
                            && p.coping(px, pz, p.upper_side(px, pz)))
                    {
                        return false;
                    }
                }
            }
            true
        });
        if !borders_road {
            continue;
        }
        if out.len() + WORDS > LIMIT {
            return false;
        }
        out.extend(edge);
    }
    let end = out.len();
    // Negative lengths describe the flared returns. Keep their original
    // longitudinal station and displace the transverse coordinate only.
    let full = STATE.with(|s| {
        let packs = s.packs.borrow();
        for p in packs.iter().filter(|p| p.gstep == 10) {
            for r in &p.returns.runs {
                let edge = [
                    r.x - x0 as f32,
                    r.z - z0 as f32,
                    r.u,
                    r.v,
                    -r.len,
                    r.blend,
                    r.shift,
                ];
                let mut inside = false;
                bins(edge, |_| inside = true);
                if !inside || out[end..].as_chunks::<WORDS>().0.contains(&edge) {
                    continue;
                }
                if out.len() + WORDS > LIMIT {
                    return true;
                }
                out.extend(edge);
            }
        }
        false
    });
    if full {
        return false;
    }

    // Current releases settle these in every core during tile load.
    // With the older KERB payload only the painter knows the crossings.
    {
        let ok = STATE.with(|s| {
            let packs = s.packs.borrow();
            for p in packs.iter().filter(|p| p.gstep == 10) {
                for cut in &p.landings.cuts {
                    if !p.holds(cut.x.floor() as i32, cut.z.floor() as i32) {
                        continue;
                    }
                    let edge = [
                        cut.x - x0 as f32,
                        cut.z - z0 as f32,
                        cut.u,
                        cut.v,
                        0.,
                        0.,
                        cut.drive,
                    ];
                    if (edge[0] - RADIUS as f32)
                        .abs()
                        .max((edge[1] - RADIUS as f32).abs())
                        > RADIUS as f32 + 62.
                    {
                        continue;
                    }
                    if out.len() + WORDS > LIMIT {
                        return false;
                    }
                    out.extend(edge);
                }
            }
            true
        });
        if !ok {
            return false;
        }
    }
    let legacy = if k.openings.is_empty() {
        crossings
    } else {
        &[]
    };
    for &[ax, az, bx, bz] in legacy {
        for (a, b, c, d) in [(ax, az, bx, bz), (bx, bz, ax, az)] {
            let px = a as f32 - x0 as f32;
            let pz = b as f32 - z0 as f32;
            if (px - RADIUS as f32).abs().max((pz - RADIUS as f32).abs()) > RADIUS as f32 + 40.0 {
                continue;
            }
            let Some(pad) = landing(
                out[HEADER..end].as_chunks::<WORDS>().0.iter().copied(),
                px,
                pz,
                a as f32 - c as f32,
                b as f32 - d as f32,
            ) else {
                continue;
            };
            if out[end..]
                .as_chunks::<WORDS>()
                .0
                .iter()
                .any(|p| (p[0] - pad[0]).powi(2) + (p[1] - pad[1]).powi(2) < 16.0 * 16.0)
            {
                continue;
            }
            if out.len() + WORDS > LIMIT {
                return false;
            }
            out.extend(pad);
        }
    }
    if out.len() == HEADER {
        return false;
    }
    // CSR offsets are absolute within this packet. A bin stores one index
    // for each record reaching it, even for a diagonal spanning the city.
    let mut cursor = [0usize; (SIDE * SIDE) as usize];
    for &edge in out[HEADER..].as_chunks::<WORDS>().0 {
        bins(edge, |i| cursor[i] += 1);
    }
    if !k.openings.is_empty() {
        services(out, end, k, &mut cursor);
    }
    let records = out.len();
    let mut total = records;
    for (i, n) in cursor.iter_mut().enumerate() {
        out[4 + i] = total as f32;
        let count = *n;
        *n = total;
        total += count;
    }
    if total > LIMIT {
        return false;
    }
    out[HEADER - 1] = total as f32;
    out.resize(total, 0.0);
    for at in (HEADER..records).step_by(WORDS) {
        bins(out[at..at + WORDS].try_into().unwrap(), |i| {
            out[cursor[i]] = at as f32;
            cursor[i] += 1;
        });
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crossing_snaps_only_to_the_bank_it_approaches() {
        let edge = [0.0, 10.0, 0.8, 0.6, 100.0, 0.0, 46.0];
        let pad = landing(std::iter::once(edge), 46.0, 32.0, -60.0, 80.0).unwrap();
        assert_eq!(pad, [40.0, 40.0, 0.8, 0.6, 0.0, 0.0, 0.0]);
        assert!(landing(std::iter::once(edge), 46.0, 32.0, 60.0, -80.0).is_none());
        assert!(landing(std::iter::once(edge), 46.0, 32.0, 80.0, 60.0).is_none());
        assert!(landing(std::iter::once(edge), 70.0, 0.0, -60.0, 80.0).is_none());
    }
}
