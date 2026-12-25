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
const WALL_DEEP: f32 = 4.0;
/// The grid's own way out of a wall (`way_back`) is kept while it is within 45 degrees of the face read round it
/// (cosine): an axis-drawn wall's, a post's, a block's face near its end (whose read leans up to 35 degrees towards the
/// end). A riser of a wall drawn 10 degrees off the grid is 80 degrees off its face, and is replaced.
/// On a diagonal barrier/wall whose face steps in a staircase (both treads and risers), the true face normal is used
/// whenever it differs from the grid axis by more than ~10 degrees (`ANGLED_WALL_COS`), so cars moving parallel to a
/// grid axis cannot slide 3-5 cells into a 25-45 degree barrier with zero normal impulse.
const RISER_COS: f32 = 0.707;
const ANGLED_WALL_COS: f32 = 0.985;

/// True when the wall face whose grid-axis exit is `axis` (unit ±X or ±Z) has a diagonal staircase step within
/// `WALL_READ` cells along its tangent (solid protruding into the open side on one end, open recessed on the other).
/// False on axis-aligned walls and box corners (where open cells lie strictly on one side of the plane).
fn is_staircase_face(ground: &mut Ground, at: [i32; 3], axis: V) -> bool {
    let (ax, az) = (axis[0].round() as i32, axis[2].round() as i32);
    if (ax == 0) == (az == 0) {
        return false;
    }
    // Find the surface boundary cell along `axis` (first open cell in 1..=3).
    let mut step = 0i32;
    for k in 1..=3 {
        if !ground.stops(at[0] + ax * k, at[1], at[2] + az * k) {
            step = k;
            break;
        }
    }
    if step == 0 {
        return false;
    }
    let bx = at[0] + ax * (step - 1);
    let bz = at[2] + az * (step - 1);
    let (tx, tz) = (-az, ax);
    let mut protrudes = false;
    let mut recesses = false;
    for s in -WALL_READ..=WALL_READ {
        if s == 0 {
            continue;
        }
        if ground.stops(bx + ax + tx * s, at[1], bz + az + tz * s) {
            protrudes = true;
        }
        if !ground.stops(bx + tx * s, at[1], bz + tz * s) {
            recesses = true;
        }
    }
    protrudes && recesses
}

/// For a rolling vehicle's point `p` in solid cell `cell` of a wall it does not ride up (a kerb's face, a tunnel's
/// walkway, a building): the wall's own face, read from the cells round it at the point's height, and how far the
/// point is behind it. A wall drawn at an angle to the grid is a staircase of cells whose risers face the way a car
/// runs beside it. Pushed out through a riser (`way_back`), a car that met the Broadway Tunnel's walkway at 10 degrees
/// and 60 km/h was stopped dead, at nearly its whole speed, and wrecked (#704). Pushed out through the face, it
/// scrapes along it: the touch closes at only the part of its speed that goes into the wall.
/// None where the grid's own way out will do (`RISER_COS`), or the cells round it make no one face (a slab's inside, a
/// post, a ledge over air, a corner of three): the point is then `way_back`'s, as any other.
pub(super) fn ride_wall_contact(p: V, cell: [i32; 3], r: V, flat_guard: bool, origin: Origin, ground: &mut Ground) -> Option<(V, f32)> {
    let at = origin.out(cell);
    // A wall stands on what is under it: the underside of a ledge is not a face to slide along.
    if !ground.stops(at[0], at[1] - 1, at[2]) {
        return None;
    }
    // The face is read at the point's height or, for a point skimming the road at a wall's foot (its own cell the
    // road's top, all solid round it), one cell up, where the road ends and the wall begins.
    let mut solid = |c: [i32; 3]| { let c = origin.out(c); ground.stops(c[0], c[1], c[2]) };
    let (axis, _) = way_back(p, cell, r, &mut solid).or_else(|| way_deep(p, cell, r, &mut solid))?;
    for up in 0..2 {
        let y = at[1] + up;
        let face_at = [at[0], y, at[2]];
        let staircase = is_staircase_face(ground, face_at, axis);
        let n_opt = wall_face(ground, face_at).or_else(|| staircase.then(|| wall_face_near(ground, face_at, axis)).flatten());
        if let Some(n) = n_opt {
            // Never out through a face that looks the way the point itself sticks out (as `way_back`): a nose half
            // through a wall is held by its tail's side of it, not pushed on through.
            // Tall figures have mostly vertical contact offsets, so compare against horizontal `r` for them.
            let reach = if flat_guard { (r[0] * r[0] + r[2] * r[2]).sqrt() } else { dot(r, r).sqrt() };
            if reach > 0.0 && dot(n, r) > reach * 0.35 {
                return None;
            }
            // The grid's own way out, kept unless it is a riser's (`RISER_COS`) or a diagonal staircase face whose
            // grid-aligned normal omits the cross-axis component (`ANGLED_WALL_COS`), or the point is buried past it.
            if dot(axis, n) >= RISER_COS && (dot(axis, n) >= ANGLED_WALL_COS || !staircase) {
                return None;
            }
            // How far behind the face: walked out along it in quarter cells, at the height it was read at, to the
            // first open cell.
            let mut k = 1;
            while (k as f32) * 0.25 <= WALL_DEEP {
                let q = add(p, scale(n, k as f32 * 0.25));
                let c = origin.out([q[0].floor() as i32, 0, q[2].floor() as i32]);
                if !ground.stops(c[0], y, c[2]) {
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
            if !ground.stops(at[0] + dx, at[1], at[2] + dz) {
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

/// Fallback for thin diagonal barriers (4-6 cells wide, e.g. concrete Jersey barriers) where open air on the far side
/// lies within `WALL_READ` and cancels `wall_face`. Keeps only open cells on the `axis` entry half-space (symmetric
/// about `axis`, so axis-aligned faces stay unbiased).
fn wall_face_near(ground: &mut Ground, at: [i32; 3], axis: V) -> Option<V> {
    let (ax, az) = (axis[0].round() as i32, axis[2].round() as i32);
    if (ax == 0) == (az == 0) {
        return None;
    }
    // Leave 1-cell-thick fences and panes to `way_back` / `breach.rs`; this fallback is for solid multi-cell barriers.
    if !ground.stops(at[0] - ax, at[1], at[2] - az) {
        return None;
    }
    let (mut gx, mut gz, mut open) = (0i32, 0i32, 0u32);
    for dz in -WALL_READ..=WALL_READ {
        for dx in -WALL_READ..=WALL_READ {
            let d2 = dx * dx + dz * dz;
            if d2 > WALL_READ * WALL_READ || d2 == 0 || dx * ax + dz * az < 0 {
                continue;
            }
            if !ground.stops(at[0] + dx, at[1], at[2] + dz) {
                gx += dx;
                gz += dz;
                open += 1;
            }
        }
    }
    let g = ((gx * gx + gz * gz) as f32).sqrt();
    (open >= 4 && g >= 10.0).then(|| [gx as f32 / g, 0.0, gz as f32 / g])
}

/// How many ways a `Front` looks, how far (cells), and how far from a touch what it saw still says how the wall runs there.
const LOOKS_ROUND: usize = 48;
const LOOKS_FAR: f32 = 48.0;
const LOOKS_NEAR: f32 = 26.0;
/// How unevenly a front may stand round the line through it and still be one front (cells, root mean square). Houses that
/// stand 0.7 m further out than the next make 3.5 of it; two walls that meet in a corner make 5 and more.
const FRONT_UNEVEN: f32 = 4.0;
/// How far out of its front a pilaster, a door's jamb, a stoop or the next house may stand and be slid past (cells). What
/// stands out further is a wall across the way.
const FRONT_RELIEF: f32 = 7.0;
/// How near to the way out of its front a touch may face and be left as it is (cosines). 10 degrees along uneven houses: the
/// line through them is that far off by itself. 2 along an even wall, whose line is true. Clay St runs 9.4 degrees off the
/// grid of cells, and its walls all read as if they ran along it: at 45 degrees, on one side of the street, that pushed a
/// car straight back through its middle, and it stood there nose in with the driver's foot down (#2590).
const FRONT_TRUE: f32 = 0.985;
const FRONT_TRUE_EVEN: f32 = 0.9995;
/// How unevenly an even wall stands round the line through it (cells, root mean square). Drawn askew over the grid it makes
/// under half a cell of it, and one house 0.5 m out of the next's line makes 2.
const FRONT_EVEN: f32 = 1.0;
/// How deep a touch on such an edge is told (cells): the car is put out past it at 5 m/s, not thrown out in one step.
const FRONT_DEEP: f32 = 2.0;

/// The fronts round a rolling vehicle, as seen level from its middle. Read cell by cell (`wall_face`, 0.4 m round a point) a
/// street's front is all edges: each pilaster, door jamb and house that stands a little further out than the last faces
/// the way a car comes along it. On Clay St a car that met the front at 30 degrees and 60 km/h was stopped by the first
/// of them in four frames, nose in (#2590). A car is 4 m long and is turned by the wall as a whole.
pub(super) struct Front {
    /// What was seen, across the ground from the vehicle's middle.
    seen: [[f32; 2]; LOOKS_ROUND],
    count: usize,
}

impl Front {
    /// Looks out from `from`, at its height, wherever a wall there would be near one of the touches `found`.
    pub fn round(from: V, found: &[(V, V, V, f32)], origin: Origin, ground: &mut Ground) -> Front {
        let mut front = Front { seen: [[0.0; 2]; LOOKS_ROUND], count: 0 };
        let start = origin.cell(from);
        if ground.stops(start[0], start[1], start[2]) {
            return front;
        }
        // (A turn of 7.5 degrees at a time: 48 of them go round.)
        let (sin, cos) = (0.130_526_19f32, 0.991_444_86f32);
        let mut way = [1.0f32, 0.0f32];
        for _ in 0..LOOKS_ROUND {
            // Along each look, from where it first comes near a touch to where it last does.
            let (mut far, mut end) = (LOOKS_FAR, 0.0f32);
            for (r, ..) in found.iter().filter(|f| f.2[1].abs() <= 0.3) {
                let (on, off) = (way[0] * r[0] + way[1] * r[2], way[0] * r[2] - way[1] * r[0]);
                let half = LOOKS_NEAR * LOOKS_NEAR - off * off;
                if half > 0.0 {
                    let half = half.sqrt();
                    (far, end) = (far.min((on - half).max(1.0)), end.max((on + half).min(LOOKS_FAR)));
                }
            }
            while far < end {
                let at = [way[0] * far, way[1] * far];
                let c = origin.cell([from[0] + at[0], from[1], from[2] + at[1]]);
                if ground.stops(c[0], c[1], c[2]) {
                    front.seen[front.count] = at;
                    front.count += 1;
                    break;
                }
                far += 1.0;
            }
            way = [way[0] * cos - way[1] * sin, way[0] * sin + way[1] * cos];
        }
        front
    }

    /// The way out of the front round a touch at `r` from the vehicle's middle, level, and how unevenly it stands (cells), or
    /// none where it makes no one front.
    fn face(&self, r: V) -> Option<(V, f32)> {
        let (mut all, mut mid, mut many) = (0.0f32, [0.0f32; 2], 0);
        // (Further off, the looks are further apart, and each stands for as much more of the wall.)
        let near = || self.seen[..self.count].iter().filter(|s| {
            let d = [s[0] - r[0], s[1] - r[2]];
            d[0] * d[0] + d[1] * d[1] < LOOKS_NEAR * LOOKS_NEAR
        }).map(|s| (*s, (s[0] * s[0] + s[1] * s[1]).sqrt()));
        for (s, w) in near() {
            (all, mid, many) = (all + w, [mid[0] + s[0] * w, mid[1] + s[1] * w], many + 1);
        }
        if many < 6 {
            return None;
        }
        let mid = [mid[0] / all, mid[1] / all];
        let (mut xx, mut xz, mut zz) = (0.0f32, 0.0f32, 0.0f32);
        for (s, w) in near() {
            let d = [s[0] - mid[0], s[1] - mid[1]];
            (xx, xz, zz) = (xx + d[0] * d[0] * w, xz + d[0] * d[1] * w, zz + d[1] * d[1] * w);
        }
        // The line the least way off all of them: its spread along and across.
        let (half, turn) = ((xx + zz) * 0.5, (((xx - zz) * 0.5) * ((xx - zz) * 0.5) + xz * xz).sqrt());
        let (long, thick) = (half + turn, (half - turn).max(0.0));
        let uneven = (thick / all).sqrt();
        if uneven > FRONT_UNEVEN || long < 4.0 * thick {
            return None;
        }
        let along = if xx >= zz { [long - zz, xz] } else { [xz, long - xx] };
        let size = (along[0] * along[0] + along[1] * along[1]).sqrt();
        if size < 1e-3 {
            return None;
        }
        let n = [-along[1] / size, 0.0, along[0] / size];
        // Towards the vehicle, which is at the middle of it all.
        Some((if n[0] * mid[0] + n[2] * mid[1] > 0.0 { [-n[0], 0.0, -n[2]] } else { n }, uneven))
    }

    /// Turns the touches of a vehicle at `pos` with what stands out of a front by less than `FRONT_RELIEF` to the way out
    /// of the front itself. `step` is how far its middle goes in this step and `spin` how it turns in it.
    pub fn slide(&self, found: &mut Vec<(V, V, V, f32)>, pos: V, step: V, spin: V, origin: Origin, ground: &mut Ground) {
        found.retain_mut(|(r, ahead, n, deep)| {
            if n[1].abs() > 0.3 {
                return true;
            }
            let Some((face, uneven)) = self.face(*r) else { return true };
            // Never out through a face that looks the way the point itself sticks out (as `way_back`), nor back into the wall.
            let reach = dot(*r, *r).sqrt();
            let right = if uneven < FRONT_EVEN { FRONT_TRUE_EVEN } else { FRONT_TRUE };
            if dot(*n, face) >= right || dot(*n, face) < -0.1 || dot(face, *r) > reach * 0.35 {
                return true;
            }
            // Out along the front, at the height of the touch, to the first open cell.
            let from = if *ahead == [0.0; 3] { add(pos, *r) } else { add(pos, *ahead) };
            let mut out = 0.25;
            loop {
                let c = origin.cell(add(from, scale(face, out)));
                if !ground.stops(c[0], c[1], c[2]) {
                    break;
                }
                out += 0.25;
                if out > FRONT_RELIEF {
                    return true;
                }
            }
            if *deep >= 0.0 {
                *deep = (out - 0.125).min(FRONT_DEEP);
            } else {
                // Not there yet (a swept touch): as long until it is, at its speed into the front.
                let goes = add(step, cross(spin, *r));
                let (was, now) = (-dot(goes, *n), -dot(goes, face));
                if now <= 1e-4 {
                    return false;
                }
                *deep *= if was > 1e-4 { (now / was).min(1.0) } else { 1.0 };
            }
            *n = face;
            true
        });
    }
}

/// Maximum lateral overlap (cells) of a vehicle's outer corner into a solid building end beside an alley that
/// still counts as a glancing corner clip (`0.80 m`, absorbing ~1.5 cells of 90 km/h arrival travel on a 55 cm
/// fender overlap); center-nose hits are also gated by `CORNER_CENTER_CLEAR`.
const CORNER_OVERLAP_MAX: f32 = 8.0;
/// Minimum clearance (cells) the vehicle's own center must retain on the open-street side of the corner plane.
const CORNER_CENTER_CLEAR: f32 = 1.5;
/// Maximum sine of the car's approach angle into the continuing street frontage (`~38 deg`) for corner slide-off.
const CORNER_APPROACH_SIN_MAX: f32 = 0.62;
/// Minimum cosine of the car's velocity along the continuing street frontage (`~41 deg`) for corner slide-off.
const CORNER_ALONG_COS_MIN: f32 = 0.75;

/// Detects glancing impacts against a solid outer building corner (e.g. the first house past an alley or deep
/// setback) where `Front::face` sees two perpendicular walls and returns `None`, and redirects the frontal end-wall
/// contacts onto the continuing street frontage so the car slides cleanly around the corner over several steps (#2590).
///
/// Tracks the continuing street frontage in the vehicle's own velocity frame so off-grid streets (e.g. Clay St ±9.4°)
/// and 45° corner-averaged normals from `ride_wall_contact` resolve identically to grid-aligned walls.
/// Rejects thin walls/fences/panes/roadblocks (requires >= 1.5 m continuous solid building depth and >= 1.2 m height
/// past the corner plus an open street corridor outside it) and rejects square/deep center-nose hits so cars never
/// pass through fences or bounce out of head-on crashes.
pub(super) fn slide_alley_corner(
    found: &mut Vec<(V, V, V, f32)>,
    pos: V,
    vel: V,
    step: V,
    spin: V,
    origin: Origin,
    ground: &mut Ground,
) {
    let speed_h = (vel[0] * vel[0] + vel[2] * vel[2]).sqrt();
    if speed_h < 15.0 {
        return;
    }
    let vel_u = [vel[0] / speed_h, 0.0, vel[2] / speed_h];
    // Left horizontal perpendicular to velocity.
    let perp = [-vel_u[2], 0.0, vel_u[0]];

    // Pick a representative frontal horizontal contact opposing travel (not already a glancing street-front hit).
    let mut seed: Option<(V, V, V, f32)> = None;
    for &(r, ahead, n, deep) in found.iter() {
        if n[1].abs() > 0.3 {
            continue;
        }
        let nh_len = (n[0] * n[0] + n[2] * n[2]).sqrt();
        if nh_len < 0.5 {
            continue;
        }
        let nh = [n[0] / nh_len, 0.0, n[2] / nh_len];
        let oppose = -(vel_u[0] * nh[0] + vel_u[2] * nh[2]);
        if oppose <= 0.52 {
            continue;
        }
        if seed.is_none_or(|s| dot(r, vel_u) > dot(s.0, vel_u)) {
            seed = Some((r, ahead, nh, deep));
        }
    }
    let Some((seed_r, seed_ahead, seed_nh, seed_deep)) = seed else { return };

    // Choose `side_u` pointing from the struck outer corner back toward the car's centerline (open-street side).
    let r_side = seed_r[0] * perp[0] + seed_r[2] * perp[2];
    if r_side.abs() < 1.0 {
        return;
    }
    let side_u = if r_side > 0.0 { [-perp[0], 0.0, -perp[2]] } else { perp };

    // Probe at body-mid height so kerb/road cells beneath the bumper never disguise the building wall.
    let probe_y = pos[1] + 2.0;
    let seed_p = if seed_ahead != [0.0; 3] { add(pos, seed_ahead) } else { add(pos, seed_r) };
    let wall_p = [
        seed_p[0] - seed_nh[0] * if seed_deep < 0.0 { 0.0 } else { 0.35 },
        probe_y,
        seed_p[2] - seed_nh[2] * if seed_deep < 0.0 { 0.0 } else { 0.35 },
    ];
    let stops_at = |ground: &mut Ground, p: V| -> bool {
        let c = origin.cell(p);
        ground.stops(c[0], c[1], c[2])
    };
    if !stops_at(ground, wall_p) {
        return;
    }

    // Walk from `wall_p` toward the open-street side (`side_u`) to locate the corner edge.
    let mut edge_dist = 0.5f32;
    let mut found_edge = false;
    while edge_dist <= CORNER_OVERLAP_MAX + 3.0 {
        if !stops_at(ground, add(wall_p, scale(side_u, edge_dist))) {
            found_edge = true;
            break;
        }
        edge_dist += 0.5;
    }
    if !found_edge {
        return;
    }
    let edge_p = add(wall_p, scale(side_u, edge_dist));

    // Track the continuing street-front boundary along `vel_u` at 5 stations past the corner (`0.3..1.5 m`).
    // Tracking each station relative to the previous station's boundary handles any street angle (0°, ±9.4°, up to 37°).
    const STATIONS: [f32; 5] = [3.0, 6.0, 9.0, 12.0, 15.0];
    let mut boundary_e = [0.0f32; 5];
    let mut prev_e = 0.0f32;
    for (idx, &s) in STATIONS.iter().enumerate() {
        let base = add(edge_p, scale(vel_u, s));
        let start_e = prev_e + 6.0;
        if stops_at(ground, add(base, scale(side_u, start_e))) {
            return;
        }
        let mut e = start_e;
        let min_e = prev_e - 6.0;
        let mut hit_e = None;
        while e >= min_e {
            if stops_at(ground, add(base, scale(side_u, e))) {
                hit_e = Some(e);
                break;
            }
            e -= 0.5;
        }
        let Some(face_e) = hit_e else { return };
        boundary_e[idx] = face_e;
        prev_e = face_e;
    }

    // Fit exact street-front slope `m = de/ds` via 5-point least squares across `STATIONS = [3, 6, 9, 12, 15]`
    // (mean 9, sum((s - 9)^2) = 90) so staircase voxel steps on off-grid streets (e.g. Clay St ±9.4°) do not alias.
    let mean_e = (boundary_e[0] + boundary_e[1] + boundary_e[2] + boundary_e[3] + boundary_e[4]) * 0.2;
    let slope = (-6.0 * boundary_e[0] - 3.0 * boundary_e[1] + 3.0 * boundary_e[3] + 6.0 * boundary_e[4]) / 90.0;
    if !(-0.35..=0.80).contains(&slope) {
        return;
    }
    let e0 = mean_e - slope * 9.0;
    for (idx, &s) in STATIONS.iter().enumerate() {
        let pred = e0 + slope * s;
        if (boundary_e[idx] - pred).abs() > 1.75 {
            return;
        }
    }
    let corner_ref = add(edge_p, scale(side_u, e0));
    let front_n = unit(sub(side_u, scale(vel_u, slope)));
    let street_fwd = unit(add(vel_u, scale(side_u, slope)));

    // Verify all 5 stations are a tall, thick solid building wall (>= 2 cells solid backing, >= 1.2 m tall above mid)
    // with an open street corridor immediately outside along `front_n`. Rejects fences, panes, posts, and roadblocks.
    for (idx, &s) in STATIONS.iter().enumerate() {
        let face_pt = add(add(edge_p, scale(vel_u, s)), scale(side_u, boundary_e[idx]));
        let into_wall = sub(face_pt, scale(front_n, 2.0));
        if !stops_at(ground, into_wall) || !stops_at(ground, [into_wall[0], probe_y + 12.0, into_wall[2]]) {
            return;
        }
        if stops_at(ground, add(face_pt, scale(front_n, 1.5)))
            || stops_at(ground, add(face_pt, scale(front_n, 3.5)))
        {
            return;
        }
    }

    // Confirm glancing approach along the street frontage (not head-on or steep >= 45 deg into the street wall).
    let approach_sin = -(vel_u[0] * front_n[0] + vel_u[2] * front_n[2]);
    let along_cos = vel_u[0] * street_fwd[0] + vel_u[2] * street_fwd[2];
    if approach_sin > CORNER_APPROACH_SIN_MAX || approach_sin < -0.25 || along_cos < CORNER_ALONG_COS_MIN {
        return;
    }
    // The car's own center must stay on the open-street side of the building frontage plane.
    let center_clear = (pos[0] - corner_ref[0]) * front_n[0] + (pos[2] - corner_ref[2]) * front_n[2];
    if center_clear < CORNER_CENTER_CLEAR {
        return;
    }

    // Check ALL frontal contacts: if any part of the car overlaps deeper than `CORNER_OVERLAP_MAX` behind the street
    // frontage plane, treat the impact as a square wall crash and leave all contacts untouched.
    for &(r, ahead, n, _) in found.iter() {
        if n[1].abs() > 0.3 {
            continue;
        }
        let oppose = -(vel_u[0] * n[0] + vel_u[2] * n[2]);
        if oppose <= 0.52 {
            continue;
        }
        let p = if ahead != [0.0; 3] { add(pos, ahead) } else { add(pos, r) };
        let into_front = (corner_ref[0] - p[0]) * front_n[0] + (corner_ref[2] - p[2]) * front_n[2];
        if into_front > CORNER_OVERLAP_MAX {
            return;
        }
    }

    // Add a slight bevel for shallow clips (`approach_sin < 0.22`, < 13 deg) so swept touches deflect cleanly even as
    // the car begins turning parallel to the street frontage.
    let bevel = (0.22 - approach_sin).max(0.0) * 0.45;
    let deflect_n = if bevel > 0.0 { unit(sub(front_n, scale(vel_u, bevel))) } else { front_n };
    found.retain_mut(|(r, ahead, n, deep)| {
        if n[1].abs() > 0.3 {
            return true;
        }
        let oppose = -(vel_u[0] * n[0] + vel_u[2] * n[2]);
        if oppose <= 0.52 || dot(*n, deflect_n) >= FRONT_TRUE {
            return true;
        }
        let reach = dot(*r, *r).sqrt();
        if dot(deflect_n, *r) > reach * 0.35 {
            return true;
        }
        let from = if *ahead == [0.0; 3] { add(pos, *r) } else { add(pos, *ahead) };
        let mut out = 0.25f32;
        loop {
            let c = origin.cell(add(from, scale(front_n, out)));
            if !ground.stops(c[0], c[1], c[2]) {
                break;
            }
            out += 0.25;
            if out > CORNER_OVERLAP_MAX + 2.5 {
                return true;
            }
        }
        if *deep >= 0.0 {
            *deep = (out - 0.125).min(FRONT_DEEP);
        } else {
            let goes = add(step, cross(spin, *r));
            let (was, now) = (-dot(goes, *n), -dot(goes, deflect_n));
            if now <= 1e-4 {
                return false;
            }
            *deep *= if was > 1e-4 { (now / was).min(1.0) } else { 1.0 };
        }
        *n = deflect_n;
        true
    });
}

/// Whether what stands between two places on the face of a wall (`n` out of it, `deep` in its first layer) is wall too, so
/// that a car that meets it at both meets one thing. Between two posts, or across a doorway, it is not.
pub(super) fn one_wall(from: V, to: V, n: V, deep: f32, origin: Origin, ground: &mut Ground) -> bool {
    let way = sub(to, from);
    let many = way.iter().fold(1.0f32, |m, v| m.max(v.abs())).ceil();
    (0..=many as i32).all(|k| {
        let p = add(from, scale(way, k as f32 / many));
        met_cell(add(p, scale(n, deep.max(0.0))), n, origin, ground).or_else(|| met_cell(p, n, origin, ground)).is_some()
    })
}

/// The solid cell that a place on a body's side has met, going in against `n`.
pub(super) fn met_cell(p: V, n: V, origin: Origin, ground: &mut Ground) -> Option<[i32; 3]> {
    [0.3, 0.0, 0.6, 1.0].into_iter().map(|deep| origin.cell(sub(p, scale(n, deep)))).find(|c| ground.stops(c[0], c[1], c[2]))
}

/// How much the ground climbs over a cell along x or z round its top cell `at`, where it is a hill: read `EACH` cells apart
/// and `LOOKS` times each way. A hill climbs on both sides of a place, and no part of the way is much steeper than the
/// steeper side of it, which is all there is to see at a ramp's foot. What climbs in one part is a kerb, a step or a wall,
/// and is read as level: one tread and the next made a hill of 45 degrees of a kerb in two steps (#2017). Two such steps
/// that cannot be told from a hill of 4 in 100 are read as one.
fn grade(at: [i32; 3], dx: i32, dz: i32, ground: &mut Ground) -> f32 {
    const EACH: i32 = 8;
    const LOOKS: i32 = 3;
    const MOST: i32 = 4;
    // How far it can be read that way, how much higher it is there, and the most it climbs or falls between two looks.
    let mut side = |way: i32| {
        let (mut y, mut looks, mut most) = (at[1], 0, 0);
        for k in 1..=LOOKS {
            let (x, z) = (at[0] + dx * way * EACH * k, at[2] + dz * way * EACH * k);
            let step = if ground.stops(x, y + 1, z) {
                (1..=MOST).find(|&up| !ground.stops(x, y + up + 1, z))
            } else {
                (0..=MOST).find(|&down| ground.stops(x, y - down, z)).map(|down| -down)
            };
            let Some(step) = step else { break };
            (y, looks, most) = (y + step, k, most.max(step.abs()));
        }
        (looks, y - at[1], most)
    };
    let ((back, was, one), (on, next, two)) = (side(-1), side(1));
    let level = back > 0 && on > 0 && was.signum() * next.signum() >= 0;
    let steep = (was.abs() as f32 / back.max(1) as f32).max(next.abs() as f32 / on.max(1) as f32);
    // (Between walls there is too little of it to tell a hill by.)
    if back + on < LOOKS || level || one.max(two) as f32 > steep + 1.0 { 0.0 } else { (next - was) as f32 / ((back + on) * EACH) as f32 }
}

/// Which way the ground faces whose top cell is `at`. A hill is a staircase of cells, and each tread of it is level: taken
/// for a floor, it stopped all of a car's way down that touched it with its belly, and not only what went into the hill,
/// which threw the car off the street (#2017).
pub(super) fn hill_under(at: [i32; 3], ground: &mut Ground) -> V {
    unit([-grade(at, 1, 0, ground), 1.0, -grade(at, 0, 1, ground)])
}

/// For a rolling vehicle point `p` inside solid cell `cell`, recovers the smooth outward normal and
/// perpendicular depth of sloped voxel terrain (hills and ramps up to ~2 cells/cell) instead of snapping to
/// an axis-aligned 90° riser or falling back to an inward-pinching `unit(-r)` wedge (#364).
/// Returns `None` for vertical walls, sheer cliffs/barriers (>= 3 cells in 1 cell), ceilings hit from below,
/// or points buried deeper than 8 cells below the surface.
pub(super) fn ride_slope_contact(p: V, cell: [i32; 3], r: V, rides: bool, origin: Origin, ground: &mut Ground) -> Option<(V, f32)> {
    let at = origin.out(cell);
    // Do not pull an upper-body point upward through a ceiling or bridge underside hit from below.
    if r[1] >= 0.0 && (1..=4).any(|d| !ground.stops(at[0], at[1] - d, at[2])) {
        return None;
    }
    // Find the surface top (first air cell) within 8 cells (0.8 m) above `at`. Tall building walls return None.
    let mut k_top = 0i32;
    for k in 1..=8 {
        if !ground.stops(at[0], at[1] + k, at[2]) {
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
        if ground.stops(x, y_ref, z) {
            for d in 1..=2 {
                if !ground.stops(x, y_ref + d, z) {
                    return Some(y_ref + d);
                }
            }
            None
        } else {
            for d in 1..=3 {
                if ground.stops(x, y_ref - d, z) {
                    return Some(y_ref - d + 1);
                }
            }
            None
        }
    };
    // Walk up to 3 cells along each horizontal direction while the surface stays continuous (<= 2 cells/step),
    // extending up to `k_top` (capped at 6) to detect sheer barrier drop-offs on narrow concrete barriers.
    // If a sheer drop-off (entering a vertical barrier/retaining wall from the side) lies at least as close
    // horizontally as the top surface (or within 3 cells for an upper-body point), bail out so `ride_wall_contact` /
    // `way_back` returns the vertical wall normal instead of lifting the vehicle over the barrier.
    let max_walk = k_top.clamp(3, 6);
    let mut walk = |dx: i32, dz: i32| -> Option<(i32, i32)> {
        let (mut y, mut span) = (y0, 0i32);
        let mut slope_y = y0;
        for s in 1..=max_walk {
            let (nx, nz) = (at[0] + dx * s, at[2] + dz * s);
            match col_near(ground, nx, y, nz) {
                Some(ny) => {
                    y = ny;
                    if s <= 3 {
                        slope_y = ny;
                        span = s;
                    }
                }
                None => {
                    if !ground.stops(nx, at[1], nz) && (s <= k_top || (r[1] >= 0.0 && s <= 3)) {
                        return None;
                    }
                    break;
                }
            }
        }
        Some((slope_y, span))
    };
    let (hx_neg, sx_neg) = walk(-1, 0)?;
    let (hx_pos, sx_pos) = walk(1, 0)?;
    let (hz_neg, sz_neg) = walk(0, -1)?;
    let (hz_pos, sz_pos) = walk(0, 1)?;
    let (sx, sz) = (sx_neg + sx_pos, sz_neg + sz_pos);
    if sx == 0 && sz == 0 {
        return None;
    }
    // Three cells each way are too few for a street, whose treads are longer: it was read level, or twice as steep.
    let mut street = |dx, dz| if rides { grade([at[0], y0 - 1, at[2]], dx, dz, ground) } else { 0.0 };
    // (Where it is level, one step of 10 cm is no slope: it is a tread's edge, or a kerb's.)
    let near = |up: i32, span: i32| if span > 0 && !(rides && up.abs() < 2) { up as f32 / span as f32 } else { 0.0 };
    let gx = Some(street(1, 0)).filter(|&g| g != 0.0).unwrap_or(near(hx_pos - hx_neg, sx));
    let gz = Some(street(0, 1)).filter(|&g| g != 0.0).unwrap_or(near(hz_pos - hz_neg, sz));
    let n = unit([-gx, 1.0, -gz]);
    let top_local_y = (cell[1] + k_top) as f32;
    let dy = top_local_y + (p[0] - (cell[0] as f32 + 0.5)) * gx + (p[2] - (cell[2] as f32 + 0.5)) * gz - p[1];
    let deep = (dy * n[1]).clamp(0.05, 8.0);
    Some((n, deep))
}

/// Sweeps a body collision point `p` (in `Origin`-relative cells, starting inside open `start_cell`)
/// along predicted substep displacement `disp` using 3D Amanatides-Woo DDA (#1496).
///
/// Returns `Some((normal, sep, middle))` for the first stopping solid cell crossed in `t in (0, 1]`,
/// where `normal` is the outward face normal (smooth `wall_face` for angled walls hit by vehicles),
/// `sep >= 0.0` is the perpendicular distance from `p` to the struck face plane, and `middle` is the
/// middle of the struck cell: `sep` along `normal` does not lead there when `p` goes past at a slant.
/// Leaves (`gives_way`) and ploughable rubble are skipped.
#[allow(clippy::too_many_arguments)]
pub(super) fn sweep_world_point(
    p: V,
    start_cell: [i32; 3],
    disp: V,
    r: V,
    rides: bool,
    veh_fwd: V,
    felled: bool,
    ploughs_rubble: bool,
    origin: Origin,
    ground: &mut Ground,
) -> Option<(V, f32, V)> {
    let end_p = add(p, disp);
    let end_cell = [
        end_p[0].floor() as i32,
        end_p[1].floor() as i32,
        end_p[2].floor() as i32,
    ];
    if end_cell == start_cell {
        return None;
    }
    let mut cell = start_cell;
    let mut step = [0i32; 3];
    let mut t_max = [f32::INFINITY; 3];
    let mut t_delta = [f32::INFINITY; 3];
    for a in 0..3 {
        if disp[a] > 1e-6 {
            let inv = 1.0 / disp[a];
            step[a] = 1;
            t_max[a] = ((start_cell[a] as f32 + 1.0) - p[a]) * inv;
            t_delta[a] = inv;
        } else if disp[a] < -1e-6 {
            let inv = 1.0 / disp[a];
            step[a] = -1;
            t_max[a] = (start_cell[a] as f32 - p[a]) * inv;
            t_delta[a] = -inv;
        }
    }
    let max_steps = ((end_cell[0] - start_cell[0]).abs()
        + (end_cell[1] - start_cell[1]).abs()
        + (end_cell[2] - start_cell[2]).abs()
        + 2)
    .clamp(1, 64);
    for _ in 0..max_steps {
        let a = if t_max[0] <= t_max[1] && t_max[0] <= t_max[2] {
            0
        } else if t_max[1] <= t_max[2] {
            1
        } else {
            2
        };
        let t_hit = t_max[a];
        if !t_hit.is_finite() || t_hit > 1.0 {
            return None;
        }
        cell[a] += step[a];
        t_max[a] += t_delta[a];
        let at = origin.out(cell);
        if !ground.solid(at[0], at[1], at[2]) {
            continue;
        }
        if ground.yields(at[0], at[1], at[2]) > 0.0 {
            continue;
        }
        if ploughs_rubble && rubble(ground.kind(at[0], at[1], at[2])) {
            continue;
        }
        // Only emit a swept speculative contact when the trajectory risks tunneling through a thin obstacle
        // (1..=4 cell wall, fence, glass pane, 20-40 cm support leg, or thin floor — open air within 4 cells
        // behind the struck cell AND at `end_cell`, or a standalone non-breachable pillar open at ±2 cells
        // laterally), when a rolling vehicle approaches a thick non-breachable flat wall head-on/tail-on
        // (`|veh_fwd[a]| >= 0.85`, preventing broadside sweep rollovers) at >= 1.45 cells/step (~63 km/h
        // normal speed at 120 Hz, closing the 63-108 km/h thick-wall discrete-pop blind spot while keeping
        // 45-60 km/h alley glances on discrete frontage), or on very high-speed impacts (`>= 2.5 cells/step`
        // = `300+ cells/s` = `108+ km/h`) on any body/axis.
        let thin_wall = (1..=4).any(|k| {
            let mut behind = at;
            behind[a] += step[a] * k;
            !ground.stops(behind[0], behind[1], behind[2])
        });
        let end_at = origin.out(end_cell);
        let disp_sq = dot(disp, disp);
        let (tunnels_through, vehicle_thick_sweep) = if rides && a != 1 {
            let nose_thick_cand = disp_sq < 2.5 * 2.5 && disp[a].abs() >= 1.45 && veh_fwd[a].abs() >= 0.85;
            let need_breachable = thin_wall || nose_thick_cand;
            let breachable = need_breachable && {
                let mat = material(ground.kind(at[0], at[1], at[2]));
                matches!(mat, crate::kinds::GLASS | crate::kinds::WOOD)
                    || crate::bay::light_built(at[0], at[1], at[2]) != 0
            };
            let thin_pillar = thin_wall && !breachable && {
                let tan_axis = 2 - a;
                [-2i32, 2].into_iter().all(|s| {
                    let mut side = at;
                    side[tan_axis] += s;
                    !ground.stops(side[0], side[1], side[2])
                })
            };
            let tunnels = thin_wall && (!ground.stops(end_at[0], end_at[1], end_at[2]) || thin_pillar);
            // Continuous solid non-breachable wall face sampled at ±4 cells laterally (wider than Clay St's
            // 6-cell 9.4 deg staircase tread) with open air in front, gated to nose/tail hits (`|veh_fwd[a]| >= 0.85`)
            // so broadside hits stay on balanced discrete `meet_whole`, off-grid risers/alley corners stay on
            // `Front::slide` / `slide_alley_corner`, and shopfronts stay on `breach.rs`.
            let thick = nose_thick_cand && !breachable && {
                let tan_axis = 2 - a;
                [-4i32, 4].into_iter().all(|s| {
                    let mut side = at;
                    side[tan_axis] += s;
                    let mut in_front = side;
                    in_front[a] -= step[a];
                    ground.stops(side[0], side[1], side[2]) && !ground.stops(in_front[0], in_front[1], in_front[2])
                })
            };
            (tunnels, thick)
        } else {
            (thin_wall && !ground.stops(end_at[0], end_at[1], end_at[2]), false)
        };
        let fast_impact = disp_sq >= 2.5 * 2.5 || vehicle_thick_sweep;
        if !tunnels_through && !fast_impact {
            return None;
        }
        // Only emit a swept speculative contact along an axis where displacement exceeds half a cell;
        // grazing crossings with tiny normal displacement are left to discrete contact detection.
        if disp[a].abs() < 0.5 {
            return None;
        }
        // A 1-cell-high ground curb/stair riser (`at - y` solid, `at + y` open air) is handled by discrete
        // contacts / `ride_slope_contact` rather than swept thin-wall CCD; continue the DDA so a tall wall
        // behind the curb in the same step is still caught.
        if a != 1 && !ground.stops(at[0], at[1] + 1, at[2]) && (rides || ground.stops(at[0], at[1] - 1, at[2])) {
            continue;
        }
        // Rolling vehicles ride on wheel suspension and traverse steep SF hills (-32% grade = ~-0.9 cells/step
        // vertical motion at 60 km/h); only sweep downward into the floor when plunging vertically.
        if rides && a == 1 && disp[1] > -1.5 {
            return None;
        }
        let middle = cell.map(|c| c as f32 + 0.5);
        let mut n = [0.0f32; 3];
        n[a] = -(step[a] as f32);
        let mut sep = if step[a] > 0 {
            (cell[a] as f32 - p[a]).max(0.0)
        } else {
            (p[a] - (cell[a] as f32 + 1.0)).max(0.0)
        };
        // Sloped ramps/hills for rolling vehicles & felled posts: match `ride_slope_contact` so steep ramps
        // (e.g. 52° ramps at 130 km/h) receive the true continuous slope normal instead of a vertical wall normal.
        if rides || felled {
            let hit_p = add(p, scale(disp, t_hit.max(0.0)));
            if let Some((sn, _)) = ride_slope_contact(hit_p, cell, r, rides, origin, ground) {
                let closing_s = -dot(disp, sn);
                if closing_s <= 1e-4 {
                    return None;
                }
                return Some((sn, (t_hit.max(0.0) * closing_s).max(0.0), middle));
            }
        }
        // Smooth angled walls (e.g. tunnel walkways / kerbs drawn off-grid) for rolling vehicles (#704, #1496):
        // match `ride_wall_contact` by checking both `at[1]` and `at[1] + 1` so grazing a staircase riser never
        // produces a head-on axis-aligned stop.
        if rides && a != 1 && ground.stops(at[0], at[1] - 1, at[2]) {
            let mut smooth = None;
            for up in 0..2 {
                let y = at[1] + up;
                let face_at = [at[0], y, at[2]];
                let staircase = is_staircase_face(ground, face_at, n);
                if let Some(wn) = wall_face(ground, face_at).or_else(|| staircase.then(|| wall_face_near(ground, face_at, n)).flatten()) {
                    smooth = Some((wn, staircase));
                    break;
                }
            }
            if let Some((wn, staircase)) = smooth {
                let reach = dot(r, r).sqrt();
                let closing_w = -dot(disp, wn);
                let use_smooth = dot(wn, n) < RISER_COS
                    || (dot(wn, n) < ANGLED_WALL_COS && staircase);
                if use_smooth {
                    if closing_w <= 1e-4 || (reach > 0.0 && dot(wn, r) > reach * 0.35) {
                        return None;
                    }
                    n = wn;
                    sep = (t_hit.max(0.0) * closing_w).max(0.0);
                }
            }
        }
        return Some((n, sep, middle));
    }
    None
}

/// Where a wall that is as high pushes a vehicle on oblique/broadside contacts, from its middle up (cells).
pub(super) const WALL_PUSHES: f32 = -1.0;
/// Lower push height allowed on balanced moderate-speed square frontal wall hits so nose impacts visibly load
/// the front springs without restoring roll-axis flip torque on oblique strikes or endo flips at high speed (cells).
pub(super) const WALL_PUSHES_FRONT: f32 = -1.9;
/// Push height on swept-only speculative arrival steps (before the raked hood/fender has reached the wall to
/// counter-balance lower bumper contacts), preventing protruding-nose sports cars from endo-pitching (cells).
const WALL_PUSHES_SWEPT_ONLY: f32 = -0.35;

/// Has a wall that stands at the height of a vehicle's middle too push it there, and not where it came first. The bumper of
/// a drawn car is half a metre under its middle and ahead of all else, so the side of a house took 54 km/h off it down there
/// in one step and threw it on its side (Clay St at 740 m, 45 degrees and 90 km/h: 372 degrees/s of roll, #2590). A car's
/// front gives until the whole height of it is on the wall, while balanced moderate-speed square frontal hits preserve
/// enough vertical lever arm (`WALL_PUSHES_FRONT`, fading out as closing speed rises over 72-119 km/h) to pitch the nose
/// into its springs. Returns `(low, push_y)`: how far under the single per-step `push_y` the lowest raised touch came,
/// and that exact `push_y` so `struck_at` only un-shifts raised contacts.
pub(super) fn meet_whole(b: &Body, found: &mut [(V, V, V, f32)], origin: Origin, ground: &mut Ground) -> (f32, f32) {
    let mut low = 0.0f32;
    if turn(b.rot, [0.0, 1.0, 0.0])[1] < 0.8 {
        return (low, WALL_PUSHES);
    }
    let fwd_local = match b.live.as_ref().map_or(0, |l| l.front) & 3 {
        0 => [1.0f32, 0.0, 0.0],
        1 => [-1.0, 0.0, 0.0],
        2 => [0.0, 0.0, 1.0],
        _ => [0.0, 0.0, -1.0],
    };
    let fwd_w = turn(b.rot, fwd_local);
    let fwd_len = (fwd_w[0] * fwd_w[0] + fwd_w[2] * fwd_w[2]).sqrt();
    let fwd_h = if fwd_len > 1e-4 { [fwd_w[0] / fwd_len, fwd_w[2] / fwd_len] } else { [1.0, 0.0] };
    let right_h = [-fwd_h[1], fwd_h[0]];
    // Compute one per-step push height from the aggregate wall-contact geometry so `came_low` / `came_push_y`
    // match every raised touch identically and unraised touches are never mis-shifted in `struck_at`.
    let (mut lat_sum, mut n_sum, mut cnt, mut any_discrete, mut any_upper) = (0.0f32, [0.0f32; 3], 0u32, false, false);
    for &(r, ahead, n, _) in found.iter().filter(|f| f.2[1].abs() <= 0.3) {
        if ahead == [0.0; 3] {
            any_discrete = true;
        }
        if r[1] >= 0.0 {
            any_upper = true;
        }
        if r[1] < WALL_PUSHES {
            lat_sum += r[0] * right_h[0] + r[2] * right_h[1];
            n_sum = add(n_sum, n);
            cnt += 1;
        }
    }
    if cnt == 0 {
        return (0.0, WALL_PUSHES);
    }
    let avg_lat = (lat_sum / cnt as f32).abs();
    let lat_half = if fwd_local[0] != 0.0 { b.size[2] as f32 * 0.5 } else { b.size[0] as f32 * 0.5 };
    let balanced = (1.0 - ((avg_lat - lat_half * 0.20) / (lat_half * 0.30).max(1.0)).clamp(0.0, 1.0)).clamp(0.0, 1.0);
    let n_len = (n_sum[0] * n_sum[0] + n_sum[2] * n_sum[2]).sqrt();
    let avg_n = if n_len > 1e-4 { [n_sum[0] / n_len, 0.0, n_sum[2] / n_len] } else { [0.0; 3] };
    let frontal = (avg_n[0] * fwd_h[0] + avg_n[2] * fwd_h[1]).abs();
    let into = (-dot(b.vel, avg_n)).max(0.0);
    let speed_fade = 1.0 - ((into - 200.0) / 130.0).clamp(0.0, 1.0);
    let front_t = ((frontal - 0.88) / 0.10).clamp(0.0, 1.0) * balanced * speed_fade;
    let push_y = if !any_discrete && !any_upper && frontal >= 0.85 {
        // Pure speculative arrival on protruding lower bumper before upper hood reaches wall: push near CoM
        // so raked-nose cars don't endo-pitch on the arrival step.
        WALL_PUSHES_SWEPT_ONLY
    } else {
        WALL_PUSHES + (WALL_PUSHES_FRONT - WALL_PUSHES) * front_t
    };
    let wall_check_y = push_y.max(WALL_PUSHES);
    for (r, ahead, n, _) in found.iter_mut().filter(|f| f.2[1].abs() <= 0.3 && f.0[1] < push_y) {
        let swept = *ahead != [0.0; 3];
        // (A swept touch says by itself where the wall will be met.)
        let p = sub(if swept { *ahead } else { *r }, scale(*n, 0.6));
        let c = origin.cell(add(b.pos, [p[0], wall_check_y, p[2]]));
        if !ground.stops(c[0], c[1], c[2]) {
            continue;
        }
        if swept {
            ahead[1] += push_y - r[1];
        }
        low = low.max(push_y - r[1]);
        r[1] = push_y;
    }
    (low, push_y)
}
