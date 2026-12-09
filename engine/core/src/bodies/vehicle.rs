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

/// How far round a rolling vehicle's point a wall's face is read (`ride_wall_contact`, cells): 0.4 m, a riser and a
/// half of a wall drawn 10 degrees off the grid (one every 0.6 m), and less than a lane, so a kerb across the road
/// and the wall beside it are not read as one.
const WALL_READ: i32 = 4;
/// How far behind a wall's face a point may be and still be pushed out across it (cells): what a step at 200 km/h
/// puts a corner into a wall it meets at 25 degrees. Deeper, it is the riser's business (`way_back`).
const WALL_DEEP: f32 = 3.0;
/// The grid's own way out of a wall (`way_back`) is kept while it is within 45 degrees of the face read round it
/// (cosine): an axis-drawn wall's, a post's, a block's face near its end (whose read leans up to 35 degrees towards the
/// end). A riser of a wall drawn 10 degrees off the grid is 80 degrees off its face, and is replaced.
const RISER_COS: f32 = 0.707;

/// For a rolling vehicle's point `p` in solid cell `cell` of a wall it does not ride up (a kerb's face, a tunnel's
/// walkway, a building): the wall's own face, read from the cells round it at the point's height, and how far the
/// point is behind it. A wall drawn at an angle to the grid is a staircase of cells whose risers face the way a car
/// runs beside it. Pushed out through a riser (`way_back`), a car that met the Broadway Tunnel's walkway at 10 degrees
/// and 60 km/h was stopped dead, at nearly its whole speed, and wrecked (#704). Pushed out through the face, it
/// scrapes along it: the touch closes at only the part of its speed that goes into the wall.
/// None where the grid's own way out will do (`RISER_COS`), or the cells round it make no one face (a slab's inside, a
/// post, a ledge over air, a corner of three): the point is then `way_back`'s, as any other.
pub(super) fn ride_wall_contact(p: V, cell: [i32; 3], r: V, origin: Origin, ground: &mut Ground) -> Option<(V, f32)> {
    let at = origin.out(cell);
    // A wall stands on what is under it: the underside of a ledge is not a face to slide along.
    if !ground.solid(at[0], at[1] - 1, at[2]) {
        return None;
    }
    // The face is read at the point's height or, for a point skimming the road at a wall's foot (its own cell the
    // road's top, all solid round it), one cell up, where the road ends and the wall begins.
    for up in 0..2 {
        let y = at[1] + up;
        if let Some(n) = wall_face(ground, [at[0], y, at[2]]) {
            // Never out through a face that looks the way the point itself sticks out (as `way_back`): a nose half
            // through a wall is held by its tail's side of it, not pushed on through.
            let reach = dot(r, r).sqrt();
            if reach > 0.0 && dot(n, r) > reach * 0.35 {
                return None;
            }
            // The grid's own way out, kept unless it is a riser's (`RISER_COS`), or the point is buried past it.
            let mut solid = |c: [i32; 3]| { let c = origin.out(c); ground.solid(c[0], c[1], c[2]) };
            match way_back(p, cell, r, &mut solid).or_else(|| way_deep(p, cell, r, &mut solid)) {
                Some((axis, _)) if dot(axis, n) >= RISER_COS => return None,
                None => return None,
                Some(_) => {}
            }
            // How far behind the face: walked out along it in quarter cells, at the height it was read at, to the
            // first open cell.
            let mut k = 1;
            while (k as f32) * 0.25 <= WALL_DEEP {
                let q = add(p, scale(n, k as f32 * 0.25));
                let c = origin.out([q[0].floor() as i32, 0, q[2].floor() as i32]);
                if !ground.solid(c[0], y, c[2]) {
                    return Some((n, (k as f32 - 0.5) * 0.25));
                }
                k += 1;
            }
            return None;
        }
    }
    None
}

/// The way out of a wall's face through the solid cell `at` (world cells), level: towards the open cells of the
/// window round it at its height. None where they make no one face.
fn wall_face(ground: &mut Ground, at: [i32; 3]) -> Option<V> {
    let (mut gx, mut gz, mut open) = (0i32, 0i32, 0u32);
    for dz in -WALL_READ..=WALL_READ {
        for dx in -WALL_READ..=WALL_READ {
            if dx * dx + dz * dz > WALL_READ * WALL_READ || (dx == 0 && dz == 0) {
                continue;
            }
            if !ground.solid(at[0] + dx, at[1], at[2] + dz) {
                gx += dx;
                gz += dz;
                open += 1;
            }
        }
    }
    // Half of the 48-cell window open sums to about 42 across a straight face; a quarter of that is still one face (a
    // building's outer corner), less is a post, a slot or a wall open on both sides.
    let g = ((gx * gx + gz * gz) as f32).sqrt();
    (open >= 4 && g >= 10.0).then(|| [gx as f32 / g, 0.0, gz as f32 / g])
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
