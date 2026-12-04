use super::*;

/// The shortest way out of the solid for a point in a solid cell, and how far that is: straight through one face,
/// to the nearest empty cell within three. A point just under a floor is pushed up, however near a step's edge it is;
/// one that went in through a wall is pushed back out of the wall. Nothing if it is shut in deeper than that.
#[inline]
pub(super) fn way_out(p: V, cell: [i32; 3], solid: impl FnMut([i32; 3]) -> bool) -> Option<(V, f32)> {
    way_back(p, cell, [0.0; 3], solid)
}

/// As `way_out`, for a point of a living thing that is `r` from its body's middle: never out through a face that
/// looks the way the point itself sticks out. A car's nose went half through what it hit, the short way out of it
/// was onward, and so the car was held by its nose and could not back away.
#[inline]
pub(super) fn way_back(p: V, cell: [i32; 3], r: V, mut solid: impl FnMut([i32; 3]) -> bool) -> Option<(V, f32)> {
    let mut best: Option<(V, f32)> = None;
    let long = dot(r, r).sqrt() * 0.35;
    for (a, d) in [(1, 1), (0, 1), (0, -1), (2, 1), (2, -1), (1, -1)] {
        if long > 0.0 && r[a] * d as f32 > long {
            continue;
        }
        let inside = p[a] - cell[a] as f32;
        let first = if d > 0 { 1.0 - inside } else { inside };
        for k in 1..=3 {
            let far = first + (k - 1) as f32;
            if best.is_some_and(|(_, d)| d <= far) {
                break;
            }
            let mut c = cell;
            c[a] += d * k;
            if !solid(c) {
                let mut n = [0.0f32; 3];
                n[a] = d as f32;
                best = Some((n, far));
                break;
            }
        }
    }
    best
}

/// Extends `way_back`'s 3-cell search to 4..=8 cells for points that penetrated deeper in one fast step
/// (at 120–150 km/h a car moves 2.8–3.5 cells/step). Called only when `way_back` returns `None`.
#[inline]
pub(super) fn way_deep(p: V, cell: [i32; 3], r: V, mut solid: impl FnMut([i32; 3]) -> bool) -> Option<(V, f32)> {
    let mut best: Option<(V, f32)> = None;
    let long = dot(r, r).sqrt() * 0.35;
    for (a, d) in [(1, 1), (0, 1), (0, -1), (2, 1), (2, -1), (1, -1)] {
        if long > 0.0 && r[a] * d as f32 > long {
            continue;
        }
        let inside = p[a] - cell[a] as f32;
        let first = if d > 0 { 1.0 - inside } else { inside };
        for k in 4..=8 {
            let far = first + (k - 1) as f32;
            if best.is_some_and(|(_, d)| d <= far + 1e-4) {
                break;
            }
            let mut c = cell;
            c[a] += d * k;
            if !solid(c) {
                let mut n = [0.0f32; 3];
                n[a] = d as f32;
                best = Some((n, far));
                break;
            }
        }
    }
    best
}

/// For a rolling vehicle point `p` inside solid cell `cell`, recovers the smooth outward normal and
/// perpendicular depth of sloped voxel terrain (hills and ramps up to ~2 cells/cell) instead of snapping to
/// an axis-aligned 90° riser or falling back to an inward-pinching `unit(-r)` wedge (#364).
/// Returns `None` for vertical walls, sheer cliffs/barriers (>= 3 cells in 1 cell), ceilings hit from below,
/// or points buried deeper than 8 cells below the surface.
pub(super) fn ride_slope_contact(p: V, cell: [i32; 3], r: V, origin: Origin, ground: &mut Ground) -> Option<(V, f32)> {
    let at = origin.out(cell);
    // Do not pull an upper-body point upward through a ceiling or bridge underside hit from below.
    if r[1] >= 0.0 && (1..=4).any(|d| !ground.solid(at[0], at[1] - d, at[2])) {
        return None;
    }
    // Find the surface top (first air cell) within 8 cells (0.8 m) above `at`. Tall building walls return None.
    let mut k_top = 0i32;
    for k in 1..=8 {
        if !ground.solid(at[0], at[1] + k, at[2]) {
            k_top = k;
            break;
        }
    }
    if k_top == 0 {
        return None;
    }
    let y0 = at[1] + k_top;
    // Surface top at neighbour column `(x, z)` when continuous within ±2 cells vertically.
    let col_near = |ground: &mut Ground, x: i32, y_ref: i32, z: i32| -> Option<i32> {
        if ground.solid(x, y_ref, z) {
            for d in 1..=2 {
                if !ground.solid(x, y_ref + d, z) {
                    return Some(y_ref + d);
                }
            }
            None
        } else {
            for d in 1..=3 {
                if ground.solid(x, y_ref - d, z) {
                    return Some(y_ref - d + 1);
                }
            }
            None
        }
    };
    // Walk up to 3 cells along each horizontal direction while the surface stays continuous (<= 2 cells/step).
    // If a sheer drop-off (entering a vertical barrier/retaining wall from the side) lies closer horizontally
    // than the top surface, bail out so `way_back` returns the vertical wall normal.
    let mut walk = |dx: i32, dz: i32| -> Option<(i32, i32)> {
        let (mut y, mut span) = (y0, 0i32);
        for s in 1..=3 {
            let (nx, nz) = (at[0] + dx * s, at[2] + dz * s);
            match col_near(ground, nx, y, nz) {
                Some(ny) => {
                    y = ny;
                    span = s;
                }
                None => {
                    if s < k_top && !ground.solid(nx, at[1], nz) {
                        return None;
                    }
                    break;
                }
            }
        }
        Some((y, span))
    };
    let (hx_neg, sx_neg) = walk(-1, 0)?;
    let (hx_pos, sx_pos) = walk(1, 0)?;
    let (hz_neg, sz_neg) = walk(0, -1)?;
    let (hz_pos, sz_pos) = walk(0, 1)?;
    let (sx, sz) = (sx_neg + sx_pos, sz_neg + sz_pos);
    if sx == 0 && sz == 0 {
        return None;
    }
    let gx = if sx > 0 { (hx_pos - hx_neg) as f32 / sx as f32 } else { 0.0 };
    let gz = if sz > 0 { (hz_pos - hz_neg) as f32 / sz as f32 } else { 0.0 };
    let n = unit([-gx, 1.0, -gz]);
    let top_local_y = (cell[1] + k_top) as f32;
    let dy = top_local_y + (p[0] - (cell[0] as f32 + 0.5)) * gx + (p[2] - (cell[2] as f32 + 0.5)) * gz - p[1];
    let deep = (dy * n[1]).clamp(0.05, 8.0);
    Some((n, deep))
}
