//! Nearby joinery is drawn on the actual wall planes. A row of surveyed bays can
//! have a dozen short returns at the parapet but just one shop at street level.
use super::frontage::Doorway;
use super::segments::{Family, Use};
use super::{Building, Pack, RoofEdge, STATE, WindowStyle, landmark_near, landmark_on_wall, pick};
use std::cell::RefCell;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct StreetFace {
    pub x: f32,
    pub ground: f32,
    pub z: f32,
    pub width: f32,
    pub nx: f32,
    pub nz: f32,
    pub seed: f32,
    pub canopy: f32,
    pub edited: f32, // flags: 1 edited face, 2 edited blade, 4 voxel door and glazing
    pub form: f32,
    pub height: f32,
    pub glass: f32,
}

impl StreetFace {
    /// How far the drawn piece goes past its width, left and right, below its foot and above it.
    fn margins(&self) -> (f32, f32, f32, f32) {
        // Project the two ends separately. The rail's mitres extend along
        // the street, whereas its projection extends perpendicular to it.
        // Dimensions are in cells, matching the outer panels in shop-joinery.
        match self.form as i32 {
            // The downhill return reaches -4. The cap ends at +38.01.
            // The enamel blade starts in its own band at +39.
            0 => (0.0, 0.0, 4.0, 38.01),
            10 => (1.0, 1.0, 1.45, self.height + 1.54),
            11 => (1.4, 1.4, self.canopy.max(8.3), self.height + 0.96),
            13 | 19 => {
                let depth = if self.form == 13.0 { 8.2 } else { 3.1 };
                (self.canopy * depth + 0.16, self.glass * depth + 0.16, 0.7, self.height + 0.3)
            }
            17 => (3.65, 3.65, 0.0, self.height + 2.55),
            24 => (self.canopy + 0.18, self.glass + 0.18, 0.0, self.height),
            25 => (0.55, 0.55, 2.5, self.height + 1.2),
            26 => {
                let lip = 5.55 * (std::f32::consts::SQRT_2 - 1.0) + 0.1;
                (if self.canopy < 0.0 { 4.25 } else { lip },
                 if self.canopy > 0.0 { 4.25 } else { lip }, 0.0, self.height + 2.3)
            }
            _ => (0.0, 0.0, 0.0, self.height),
        }
    }

    pub(super) fn edit_bounds(&self, x: i32, z: i32) -> ([i32; 3], [i32; 3]) {
        let (left, right, below, above) = self.margins();
        let mut face = *self;
        let shift = (right - left) * 0.5;
        face.x += self.nz * shift;
        face.z -= self.nx * shift;
        face.width += left + right;
        let reach = if self.form == 0.0 && self.canopy > 0.0 { 14.0 } else { 12.0 };
        face.bounds(x, z, reach, (self.ground - below).floor() as i32,
                    (self.ground + above).floor() as i32)
    }

    // Walk the columns crossed by the plane. Even a short diagonal strip's
    // bounding box includes cells that miss the paint or bracket.
    fn panel_hit(&self, ground: &crate::bodies::Ground, x: i32, z: i32,
        a: (f32, f32), b: (f32, f32), low: f32, high: f32) -> bool {
        let bottom = (self.ground + low).floor() as i32;
        let top = (self.ground + high).floor() as i32;
        let (u, v) = (a.0.floor() as i32, a.1.floor() as i32);
        let (end_u, end_v) = (b.0.floor() as i32, b.1.floor() as i32);
        if u == end_u || v == end_v {
            return ground.edited_box(
                [x + u.min(end_u), bottom, z + v.min(end_v)],
                [x + u.max(end_u), top, z + v.max(end_v)]);
        }
        crosses::<false>(a, b, |u, v| {
            ground.edited_box([x + u, bottom, z + v], [x + u, top, z + v])
        })
    }

    /// Whether a landmark stands where this row would be drawn, seen from the query at (x, z).
    pub(super) fn on_landmark(&self, p: &Pack, x: i32, z: i32) -> bool {
        let mid = [self.x + x as f32, self.z + z as f32];
        landmark_on_wall(p, mid, [self.nx, self.nz], self.width, (self.ground + self.height * 0.5) as i32)
    }

    fn point(&self, along: f32, out: f32) -> (f32, f32) {
        (self.x + self.nz * along + self.nx * out, self.z - self.nx * along + self.nz * out)
    }

    fn bounds(&self, x: i32, z: i32, reach: f32, bottom: i32, top: i32) -> ([i32; 3], [i32; 3]) {
        let dx = self.nz.abs() * self.width * 0.5 + self.nx.abs() * reach;
        let dz = self.nx.abs() * self.width * 0.5 + self.nz.abs() * reach;
        let low = [
            x + (self.x - dx).floor() as i32,
            bottom,
            z + (self.z - dz).floor() as i32,
        ];
        let high = [
            x + (self.x + dx).floor() as i32,
            top,
            z + (self.z + dz).floor() as i32,
        ];
        (low, high)
    }
}

// Walk every 10 cm column crossed by a directed wall segment, including
// both endpoints. Keep coordinates local until after the grid traversal.
pub(super) fn crosses<const SAMPLE_KNOTS: bool>(a: (f32, f32), b: (f32, f32), mut hit: impl FnMut(i32, i32) -> bool) -> bool {
    let (mut u, mut v) = (a.0.floor() as i32, a.1.floor() as i32);
    let (end_u, end_v) = (b.0.floor() as i32, b.1.floor() as i32);
    let du = (end_u - u).signum();
    let dv = (end_v - v).signum();
    let dx = (b.0 as f64 - a.0 as f64).abs();
    let dz = (b.1 as f64 - a.1 as f64).abs();
    loop {
        if hit(u, v) { return true; }
        if u == end_u && v == end_v { return false; }
        // Compare the two next boundary times without division. Advance
        // both axes on a corner, including when walking backwards.
        let tx = ((u + du.max(0)) as f64 - a.0 as f64).abs() * dz;
        let tz = ((v + dv.max(0)) as f64 - a.1 as f64).abs() * dx;
        let step_u = u != end_u && (v == end_v || tx <= tz);
        let step_v = v != end_v && (u == end_u || tz <= tx);
        // A descending diagonal crosses a grid knot whose floor-owned
        // column is neither neighbour. Paint ignores point-only contact.
        if SAMPLE_KNOTS && step_u && step_v && du != dv && hit(u + du.max(0), v + dv.max(0)) {
            return true;
        }
        if step_u { u += du; }
        if step_v { v += dv; }
    }
}

/// Takes what the real door of an open building took, and what would hang in its way, out of the faces from `first` on.
/// A course along the wall stops at both jambs. Every other piece is one opening or one front, and goes whole.
pub(super) fn clear_way(door: &Doorway, eye: [i32; 2], faces: &mut Vec<StreetFace>, first: usize) {
    for f in faces.split_off(first) {
        let at = [f64::from(eye[0]) + f64::from(f.x), f64::from(eye[1]) + f64::from(f.z)];
        let Some((u, turn)) = door.place(at, [f.nx, f.nz]) else {
            faces.push(f);
            continue;
        };
        let half = f.width * 0.5 * turn.abs();
        let opening = match f.form as i32 {
            10 => Some(half - 1.35),
            11 | 17 | 25 => Some(half),
            _ => None,
        };
        if opening.is_some_and(|half| door.took([u - half, u + half], f.ground as i32 + 1)) {
            continue;
        }
        let (left, right, mut below, above) = f.margins();
        if f.form == 11.0 {
            // The page hangs a moulding under the sill only where the apron has room for it.
            below = if f.canopy >= 7.0 { 8.3 } else { 1.45 };
        }
        let (before, after) = if turn > 0.0 { (left, right) } else { (right, left) };
        let lane = [u - half - before * turn.abs(), u + half + after * turn.abs()];
        if !door.blocked(lane, [f.ground - below, f.ground + above]) {
            faces.push(f);
        } else if matches!(f.form as i32, 13 | 19 | 24) {
            let [lo, hi] = door.gap();
            for (from, to) in [(u - half, lo.min(u + half)), (hi.max(u - half), u + half)] {
                if to - from < 0.8 {
                    continue;
                }
                let shift = ((from + to) * 0.5 - u) * turn;
                // The mitre stays at the corner of the building. The cut end is square.
                let page_left = (from == u - half) == (turn > 0.0);
                faces.push(StreetFace {
                    x: f.x + f.nz * shift,
                    z: f.z - f.nx * shift,
                    width: to - from,
                    canopy: if page_left { f.canopy } else { 0.0 },
                    glass: if page_left { 0.0 } else { f.glass },
                    ..f
                });
            }
        }
    }
}

thread_local! {
    static RUNS: RefCell<Vec<StreetFace>> = const { RefCell::new(Vec::new()) };
}

const RADIUS: i32 = 830;

pub(super) fn edge_eave(flags: i32, fallback: i32) -> i32 {
    if flags & 128 != 0 { (flags >> 8) as i16 as i32 } else { fallback }
}

// Start at a substantial street edge, then look through the small returns
// between bays for the next face on the same bearing. Never turn a corner.
fn end_edge(v: &[[i32; 3]], lens: &[f32], start: usize) -> usize {
    let a = v[start];
    let dx = (v[start + 1][0] - a[0]) as f32 / lens[start];
    let dz = (v[start + 1][1] - a[1]) as f32 / lens[start];
    let mut end = start;
    if lens[start] >= 75.0 {
        return start;
    }
    for i in start + 1..lens.len() {
        if v[i][2] & 3 != 3 || v[i][2] >> 24 & 12 != 0 {
            break;
        }
        let along = |p: [i32; 3]| (p[0] - a[0]) as f32 * dx + (p[1] - a[1]) as f32 * dz;
        let side = |p: [i32; 3]| (p[0] - a[0]) as f32 * dz - (p[1] - a[1]) as f32 * dx;
        if side(v[i + 1]).abs() > 10.0 || along(v[i]) - along(v[end + 1]) > 36.0 {
            break;
        }
        if lens[i] < 12.0 {
            continue;
        }
        if lens[i] >= 75.0 || along(v[i + 1]) - along(v[i]) < 0.975 * lens[i] {
            break;
        }
        end = i;
    }
    end
}

fn runs(pack: &Pack, b: &Building, eye: [i32; 2], out: &mut Vec<StreetFace>) {
    let mut ring = Vec::with_capacity(b.count + 1);
    let mut lengths = Vec::with_capacity(b.count);
    for i in b.first..b.first + b.count {
        let mut vertex = pack.verts[i];
        // Cut legacy runs before rotating the ring. A short tenant edge must
        // never be mistaken for a cheek connecting two neighbouring shops.
        // At 75 cells and up end_edge already isolates this wall. Filter
        // its individual sections below, keeping the rest of the run.
        if pack.edge_len[i] < 75.0 && pack.segments_for(i, 1).first().is_some_and(|s| s.clipped) {
            vertex[2] &= !2;
        }
        ring.push(vertex);
        if vertex[2] & 4 == 0 && i + 1 < b.first + b.count {
            continue;
        }
        lengths.clear();
        lengths.extend_from_slice(&pack.edge_len[i + 1 - ring.len()..=i]);
        // Cut the circular list at a real break, never halfway along a shop.
        // A fully commercial ring starts at its sharpest turn between long
        // faces. Ignore tiny returns that end_edge can step over.
        let mut cut = 0;
        let mut least = 1.0;
        let mut prev = lengths.iter().rposition(|&d| d >= 12.0);
        for (j, v) in ring.iter().enumerate() {
            if v[2] & 3 != 3 || v[2] >> 24 & 12 != 0 || lengths[j] >= 75.0 {
                cut = j;
                break;
            }
            if lengths[j] < 12.0 { continue; }
            if let Some(k) = prev {
                let tangent = |i: usize, axis: usize| {
                    (ring[(i + 1) % ring.len()][axis] - ring[i][axis]) as f32 / lengths[i]
                };
                let dot = tangent(j, 0) * tangent(k, 0) + tangent(j, 1) * tangent(k, 1);
                if dot < least {
                    least = dot;
                    cut = j;
                }
            }
            prev = Some(j);
        }
        ring.rotate_left(cut);
        lengths.rotate_left(cut);
        let lens = &lengths[..];
        ring.push(ring[0]);
        let mut j = 0;
        while j < lens.len() {
            let original = i + 1 - lens.len() + (cut + j) % lens.len();
            let a = pack.verts[original];
            if lens[j] < 12.0 || a[2] & 3 != 3 || a[2] >> 24 & 12 != 0 {
                j += 1;
                continue;
            }
            let start = j;
            // A clipped short wall is a break in the ring, yet its own
            // unclaimed section can still fit a complete display.
            j = if ring[j][2] & 2 == 0 { j + 1 } else { end_edge(&ring, lens, j) + 1 };
            let c = ring[j];
            let dx = (c[0] - a[0]) as f32;
            let dz = (c[1] - a[1]) as f32;
            let len = (dx * dx + dz * dz).sqrt();
            if len < 22.0 {
                continue;
            }
            let mut nx = dz / len;
            let mut nz = -dx / len;
            // Take the side on the first wall, before bridging any bay cheek.
            let mx = (a[0] + ring[start + 1][0]) as f32 * 0.5;
            let mz = (a[1] + ring[start + 1][1]) as f32 * 0.5;
            if pack.point_inside(b, (mx + nx * 3.0) as i32, (mz + nz * 3.0) as i32) {
                nx = -nx;
                nz = -nz;
            }
            let faces = &ring[start..=j];
            let offset = faces
                .iter()
                .map(|v| (v[0] - a[0]) as f32 * nx + (v[1] - a[1]) as f32 * nz)
                .fold(0.0, f32::max);
            let covered = !b.traits.forbids_awning()
                && faces[..faces.len() - 1]
                    .iter()
                    .any(|v| v[2] >> 24 & 16 != 0);
            let segments = pack.segments_for(original, 1);
            let clipped = segments.first().is_some_and(|s| s.clipped);
            let count = super::frontage::sections(len);
            let width = len / count;
            // A shared head and level hems across neighbouring tenants on a mild
            // slope. Taller steps still follow the individual shop grade.
            let grade = |t: f32| {
                pack.ground(
                    a[0] + (dx * t).round() as i32,
                    a[1] + (dz * t).round() as i32,
                )
            };
            let low = grade(0.5 / count);
            let high = grade(1.0 - 0.5 / count);
            // Keep a common canvas across a continuous head. Only a step
            // down the hill can start a different fabric on the same edge.
            let mut canvas = b.seed + 11 * (count as u32 / 2);
            let mut previous = None;
            for k in 0..count as i32 {
                let left = k as f32 * width;
                let section_mid = (k as f32 + 0.5) / count;
                let (left, width, t) = if clipped {
                    let Some((lo, hi)) = super::segments::remaining(segments, left, left + width) else {
                        continue;
                    };
                    (lo, hi - lo, (lo + hi) * 0.5 / len)
                } else {
                    (left, width, section_mid)
                };
                let x = (a[0] - eye[0]) as f32 + dx * t;
                let z = (a[1] - eye[1]) as f32 + dz * t;
                // Shop::layout keeps the original section datum when its
                // surviving glass moves sideways. Keep the fascia on it.
                let local_grade = grade(section_mid);
                let g = if !clipped && (high - low).abs() <= 4 {
                    ((high + low + 1) / 2).clamp(local_grade - 1, local_grade + 2)
                } else {
                    local_grade
                };
                if previous.is_some_and(|y: i32| (g - y).abs() >= 2) {
                    canvas = b.seed + 11 * k as u32;
                }
                previous = Some(g);
                if x * x + z * z
                    > (RADIUS * RADIUS) as f32
                {
                    continue;
                }
                // A section can span several surveyed edges. The lowest
                // overlapping eave limits its head, even on a corner lot.
                let along = |v: [i32; 3]| ((v[0] - a[0]) as f32 * dx + (v[1] - a[1]) as f32 * dz) / len;
                if faces.windows(2).any(|pair| {
                    let (u, v) = (along(pair[0]), along(pair[1]));
                    let eave = edge_eave(pair[0][2], b.eave_med);
                    u.min(v) < left + width && u.max(v) > left
                        && eave > b.base && eave < g + 40
                }) {
                    continue;
                }
                let mut clear = covered;
                for f in [-0.5, 0.0, 0.5] {
                    let px = eye[0] + (x + nx * (offset + 12.0) + nz * f * width).floor() as i32;
                    let pz = eye[1] + (z + nz * (offset + 12.0) - nx * f * width).floor() as i32;
                    if pack.ground(px, pz) > g + 3
                        || pack
                            .cell(px, pz)
                            .is_none_or(|ix| pack.class[ix] & 7 == super::ROAD)
                    {
                        clear = false;
                    }
                }
                out.push(StreetFace {
                    x: x + nx * offset,
                    z: z + nz * offset,
                    ground: g as f32,
                    width,
                    nx,
                    nz,
                    seed: (b.seed + 11 * k as u32) as f32,
                    canopy: clear as u8 as f32,
                    edited: 0.0,
                    form: 0.0,
                    height: 39.0,
                    glass: canvas as f32,
                });
            }
        }
        ring.clear();
    }
}

/// Exact generation pair for the page cache. Querying this does not walk the packs.
#[unsafe(no_mangle)]
pub extern "C" fn bay_street_revision() -> u64 {
    let edits = crate::INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.edit_gen));
    (u64::from(super::pack_gen()) << 32) | (edits & 0xffff_ffff)
}

/// Borrowed through the next call. X/Z are relative to the integer query
/// origin. A distinct export keeps old absolute-coordinate pages safe at reload.
#[unsafe(no_mangle)]
pub extern "C" fn bay_street_faces_local(x: i32, z: i32) -> *const StreetFace {
    RUNS.with_borrow_mut(|out| {
        out.clear();
        STATE.with(|s| {
            let packs = s.packs.borrow();
            for p in packs.iter().filter(|p| p.gstep <= 10) {
                let wide = (p.gw - 1) * p.gstep;
                if x + RADIUS < p.gx0
                    || z + RADIUS < p.gz0
                    || x - RADIUS > p.gx0 + wide
                    || z - RADIUS > p.gz0 + wide
                {
                    continue;
                }
                for b in &p.buildings {
                    if !b.stands() || b.special != 0
                        || b.storey > 60
                        || x + RADIUS < b.low[0]
                        || z + RADIUS < b.low[1]
                        || x - RADIUS > b.high[0]
                        || z - RADIUS > b.high[1]
                    {
                        continue;
                    }
                    let n = out.len();
                    if b.ground_floor == 1 {
                        runs(p, b, [x, z], out);
                        if let Some(door) = Doorway::of(p, b) {
                            clear_way(&door, [x, z], out, n);
                        }
                    }
                    if b.home || b.ground_floor == 1 || b.traits.has_any() || !p.segments_for(b.first, b.count).is_empty() {
                        joinery(p, b, [x, z], out);
                    }
                    let landmark = landmark_near(b);
                    let mut i = n;
                    while i < out.len() {
                        let r = out[i];
                        if pick(&packs, x + r.x.floor() as i32, z + r.z.floor() as i32, 1)
                            .is_some_and(|owner| std::ptr::eq(p, owner))
                            && !(landmark && r.on_landmark(p, x, z))
                        {
                            i += 1;
                        } else {
                            out.swap_remove(i);
                        }
                    }
                }
            }
        });
        crate::INSTANCE.with_borrow(|i| {
            if let Some(bodies) = &i.bodies {
                for row in out.iter_mut() {
                    let (low, high) = row.edit_bounds(x, z);
                    let mut edits = bodies.ground.edited_box(low, high) as u8;
                    if edits != 0 && row.form == 20.0 {
                        let end = row.width * 0.5;
                        edits = row.panel_hit(&bodies.ground, x, z, row.point(-end, 1.45),
                            row.point(end, 1.45), 0.0, row.height) as u8;
                    }
                    if edits == 0 && row.form == 0.0 && row.canopy > 0.0 {
                        // The page chooses a free pier across this run. The blade
                        // projects 14.5 cells and its fixings reach 9 cells inside.
                        let grade = row.ground as i32;
                        let (low, high) = row.bounds(x, z, 14.5, grade + 39, grade + 58);
                        if bodies.ground.edited_box(low, high) {
                            edits = 2;
                        }
                    }
                    row.edited = (row.edited as u8 | edits) as f32;
                }
            }
        });
        out.as_ptr()
    })
}

/// Only the page knows which pier was free. Refine a sign-band hit
/// against that blade and both brackets on the current borrowed face.
#[unsafe(no_mangle)]
pub extern "C" fn bay_street_blade_edited(index: usize, pier: f32, x: i32, z: i32) -> u32 {
    RUNS.with_borrow(|rows| {
        let Some(row) = rows.get(index) else { return 1 };
        let at = |d| row.point(pier, d);
        crate::INSTANCE.with_borrow(|i| i.bodies.as_ref().is_some_and(|b| {
            row.panel_hit(&b.ground, x, z, at(5.5), at(14.5), 39.0, 58.0)
                || [42.0, 55.0].into_iter().any(|y|
                    row.panel_hit(&b.ground, x, z, at(-9.0), at(5.7), y - 0.45, y + 0.45))
        }) as u32)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_street_face_count() -> usize {
    RUNS.with_borrow(Vec::len)
}

// The same bays and window openings as the voxels, in the wall's own plane.
// The page adds the small mouldings without inventing another window grid.
pub(super) fn joinery(pack: &Pack, b: &Building, eye: [i32; 2], out: &mut Vec<StreetFace>) {
    use super::{Probe, bay_window_layout, frontage, opening_layout, projected_module, stoop_spec, window_glass};
    const RANGE: f32 = 720.0;
    let doorway = Doorway::of(pack, b);
    let first_face = out.len();
    let mut ring_start = b.first;
    let mut ring_end = b.first;
    let mut cut = b.first;
    let mut painted_until = b.first;
    for step in b.first..b.first + b.count {
        if step == ring_end {
            ring_start = step;
            let rest = &pack.verts[step..b.first + b.count];
            ring_end = step + rest.iter().position(|v| v[2] & 4 != 0).map_or(rest.len(), |k| k + 1);
            let ring = &pack.verts[step..ring_end];
            // Start at a change of use, or an extreme corner on an all-party
            // ring. Keep physical edge indices for sash seeds and mitres.
            cut = step + ring.iter().position(|v| v[2] & 131 != 128).unwrap_or_else(|| {
                (0..ring.len()).min_by_key(|&k| (ring[k][0], ring[k][1])).unwrap()
            });
        }
        let edge_at = |s: usize| {
            let index = cut + (s - ring_start);
            if index < ring_end { index } else { index - (ring_end - ring_start) }
        };
        let edge = edge_at(step);
        let a = pack.verts[edge];
        let last = edge + 1 == ring_end;
        let c = pack.verts[edge_at(step + 1)];
        let long = pack.edge_len[edge];
        // Windowless party walls above the neighbouring roofs can carry
        // painted masonry, but never substitute another row of fake openings.
        let party = a[2] & 131 == 128
            && b.home
            && matches!(b.ground_floor, 1 | 2)
            && matches!(super::material(b.wall), super::PLASTER | super::CONCRETE);
        if long < 1.0 || (!party && a[2] & 2 == 0) {
            continue;
        }
        let dx = (c[0] - a[0]) as f32 / long;
        let dz = (c[1] - a[1]) as f32 / long;
        let at = |u: f32| ((a[0] - eye[0]) as f32 + dx * u, (a[1] - eye[1]) as f32 + dz * u);
        let (mx, mz) = at(long * 0.5);
        let edge_rows = pack.segments_for(edge, 1);
        let range = if edge_rows.is_empty() { RANGE } else { RADIUS as f32 };
        if mx.abs().max(mz.abs()) > range + long * 0.5 {
            continue;
        }
        let sign = if pack.point_inside(b, eye[0] + (mx + dz * 3.0).floor() as i32, eye[1] + (mz - dx * 3.0).floor() as i32) {
            -1.0
        } else {
            1.0
        };
        let (nx, nz) = (dz * sign, -dx * sign);
        let facing = -mx * nx - mz * nz;
        // Match the existing visibility radius of shop runs. The shorter
        // sash range would drop distant awnings while crossing a street.
        for s in edge_rows {
            let Some(display) = s.display else { continue };
            let (x, z) = at((display.lo + display.hi) * 0.5);
            if x * x + z * z > (RADIUS * RADIUS) as f32 { continue; }
            let seed = b.seed + s.lo as u32;
            out.push(StreetFace {
                x, z, nx, nz, width: display.hi - display.lo, ground: s.grade as f32,
                seed: seed as f32, canopy: (display.canopy && !b.traits.forbids_awning()) as u8 as f32,
                edited: if display.entrance.is_some() { 4.0 } else { 0.0 },
                form: 0.0, height: 39.0, glass: seed as f32,
            });
        }
        if facing < -35.0 || facing > RANGE || mx.abs().max(mz.abs()) > RANGE + long * 0.5 {
            continue;
        }
        let eave = b.facade_top(edge, edge_eave(a[2], b.eave_med));
        let top = eave - b.base;
        if top < 39 || top > (if party { 450 } else { 260 }) || b.storey < 20 || b.module < 10 {
            continue;
        }
        let face = StreetFace {
            x: mx,
            z: mz,
            ground: eave as f32,
            width: long,
            nx,
            nz,
            seed: b.seed as f32,
            canopy: 0.0,
            edited: 0.0,
            form: 0.0,
            height: 0.0,
            glass: 0.0,
        };
        if party {
            // A measured parapet can split one uninterrupted wall into short
            // chords. Choose one continuous, nearly coplanar run for the paint.
            if top < 190 || long < 80.0 || step < painted_until {
                continue;
            }
            let mut end = c;
            let mut span = long;
            let mut prev = step;
            while prev + 1 < ring_end && end[2] & 131 == 128 {
                let j = prev + 1;
                let next = pack.verts[edge_at(j + 1)];
                let u = (next[0] - a[0]) as f32;
                let v = (next[1] - a[1]) as f32;
                let extent = u * dx + v * dz;
                if ((end[2] >> 8) as i16 as i32 - eave).abs() > 5
                    || (u * nx + v * nz).abs() > 2.0
                    || extent <= span
                    || extent > 400.0
                {
                    break;
                }
                span = extent;
                end = next;
                prev = j;
            }
            if span >= 220.0 || (span >= 132.0 && b.seed % 4 == 0) {
                painted_until = prev + 1;
                let height = (span * 0.45).min(98.0);
                let (x, z) = at(span * 0.5);
                out.push(StreetFace {
                    form: 20.0,
                    x,
                    z,
                    width: span - 10.0,
                    ground: eave as f32 - height - 7.0,
                    height,
                    ..face
                });
                out.push(StreetFace {
                    form: 19.0,
                    x,
                    z,
                    width: span,
                    ground: eave as f32 - 1.0,
                    height: 2.0,
                    ..face
                });
            }
            continue;
        }
        let sample = |u: f32| {
            let (x, z) = at(u);
            let mut p = Probe {
                inside: false,
                far: 1.0,
                along: u,
                round: u,
                long,
                looks: a[2],
                side: edge as u32,
                on: [x + eye[0] as f32, z + eye[1] as f32],
                shop: None,
                house: Default::default(),
                escape_min: 0,
            };
            frontage::fit(pack, b, &mut p);
            if b.has_rooms() {
                // The painted faces have the rows the cells have.
                STATE.with(|st| frontage::clear_street(&st.packs.borrow(), pack, b, &mut p));
            }
            p
        };
        let mid = sample(long * 0.5);
        let door = doorway.as_ref().filter(|d| d.edge == edge);
        // A painted way in that the real door replaced is plain wall again.
        let walled = |u: f32, half: f32| door.is_some_and(|d| d.took([u - half, u + half], b.base + 1));
        // At depth d two parallel offsets of meeting walls intersect at
        // d * tan(turn / 2) beyond the original corner. Carry both mitres
        // with the rail. Ignore recesses and very sharp, unbounded spikes.
        let mitre = |start: bool| -> f32 {
            let next = if start {
                if edge > ring_start {
                    edge - 1
                } else {
                    ring_end - 1
                }
            } else if last {
                ring_start
            } else {
                edge + 1
            };
            let other = pack.verts[next];
            let len = pack.edge_len[next];
            if other[2] & 2 == 0
                || len < 1.0
                || (other[2] & 128 != 0 && ((other[2] >> 8) as i16 as i32 - eave).abs() > 2)
            {
                return 0.0;
            }
            let tip = if other[2] & 4 != 0 || next + 1 == b.first + b.count {
                pack.verts[ring_start]
            } else {
                pack.verts[next + 1]
            };
            let tx = (tip[0] - other[0]) as f32 / len;
            let tz = (tip[1] - other[1]) as f32 / len;
            let cross = (dx * tz - dz * tx) * if start { -sign } else { sign };
            (cross / (1.0 + dx * tx + dz * tz).max(0.1)).clamp(0.0, 1.25)
        };
        let rail = StreetFace {
            canopy: mitre(sign < 0.0),
            glass: mitre(sign > 0.0),
            ..face
        };
        if long <= 480.0 && mid.house.family.belted() {
            let uphill = [a, c]
                .into_iter()
                .map(|v| pack.ground(v[0], v[1]))
                .max()
                .unwrap();
            let clearance = if b.ground_floor == 1 { 42 } else { 24 };
            let head = edge_rows.iter().filter(|s| s.display.is_some())
                .map(|s| s.grade + 42).max().unwrap_or(i32::MIN);
            for floor in 1..=top / b.storey {
                let y = b.base + floor * b.storey;
                if y >= (uphill + clearance).max(head) && y < eave - 6 {
                    out.push(StreetFace {
                        form: 19.0,
                        ground: y as f32,
                        height: 2.0,
                        ..rail
                    });
                }
            }
        }
        let count = (long / b.module as f32).floor().max(1.0) as i32;
        let centre =
            |idx: i32| long * 0.5 + (idx as f32 - (count - 1) as f32 * 0.5) * b.module as f32;
        if b.home && b.ground_floor == 0 && long >= 36.0 && a[2] & 3 == 3 {
            let grades = [pack.ground(a[0], a[1]), pack.ground(c[0], c[1])];
            let g = grades[0].min(grades[1]);
            let high = grades[0].max(grades[1]);
            // The top stays horizontal in world space. The sloping pavement
            // itself clips the lower portion of the stone foundation.
            let y = b.base + (high - b.base + b.storey / 2).div_euclid(b.storey) * b.storey + 5;
            if g + 2 < y && y - g <= b.storey + 5 && y < eave - 30 {
                // Stop the stonework at both jambs. Only the original wall
                // endpoints need a mitre. Interior cuts meet the door casing.
                let mut stone = |left: f32, right: f32| {
                    if right - left < 0.8 {
                        return;
                    }
                    let (x, z) = at((left + right) * 0.5);
                    // Page-right is (nz, -nx), or -sign times the edge tangent.
                    let (l, r) = if sign < 0.0 {
                        (left, long - right)
                    } else {
                        (long - right, left)
                    };
                    out.push(StreetFace {
                        x,
                        z,
                        width: right - left,
                        form: 24.0,
                        ground: (g - 6) as f32,
                        height: (y - g + 6) as f32,
                        canopy: if l == 0.0 { rail.canopy } else { 0.0 },
                        glass: if r == 0.0 { rail.glass } else { 0.0 },
                        ..face
                    });
                };
                let mut gaps = Vec::new();
                for s in edge_rows {
                    if s.display.is_some() || matches!(s.usage, Use::Loading | Use::Lobby) {
                        gaps.push(s.span());
                    }
                }
                if let Some(spec) = stoop_spec(b, &mid, eave - high).filter(|s| !walled(s.center, s.half_w)) {
                    gaps.push((spec.center - spec.half_w, spec.center + spec.half_w));
                }
                if a[2] >> 24 & 4 != 0 {
                    let (u, half) = frontage::garage_span(long);
                    gaps.push((u - half, u + half));
                }
                // A secondary street wall may have doors generated by the
                // ground-floor window layout even without a surveyed entry.
                for idx in 0..count {
                    let u = centre(idx);
                    let p = sample(u);
                    if p.house.garage.is_some() && !walled(u, 15.8) {
                        gaps.push((u - 15.7, u + 15.7));
                    } else if let Some(wb) = bay_window_layout(b, &p, 0, top, 0) {
                        let (x, z) = at(u);
                        if wb.door != 0
                            && wb.has_opening
                            && !walled(u, wb.half)
                            && pack.ground(eye[0] + x.floor() as i32, eye[1] + z.floor() as i32) < b.base + wb.eff_head
                        {
                            gaps.push((u - wb.half, u + wb.half));
                        }
                    }
                }
                gaps.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
                let mut start = 0.0;
                for (left, right) in gaps {
                    stone(start, left);
                    start = start.max(right);
                }
                stone(start, long);
            }
        }
        let plain_coping = match b.traits.roof_edge {
            RoofEdge::Flat | RoofEdge::Gable | RoofEdge::Cornice => false,
            RoofEdge::Parapet | RoofEdge::Mansard => true,
            RoofEdge::Inherit => !mid.house.family.bracketed(),
        };
        let bracketed_cornice = match b.traits.roof_edge {
            RoofEdge::Flat | RoofEdge::Parapet | RoofEdge::Gable | RoofEdge::Mansard => false,
            RoofEdge::Cornice => true,
            RoofEdge::Inherit => mid.house.family.bracketed(),
        };
        // Plain coping uses the same mitred lip as a stringcourse. Keep a
        // clear edge around short facets without adding Victorian brackets.
        if plain_coping
            && a[2] & 131 == 131 && long <= 480.0
            && super::cornice_at(b, &mid, top, top, pack.stepped_eave(b, mid.on, [-nx, -nz], eave), 1).is_some()
        {
            out.push(StreetFace {
                form: 19.0, ground: (eave - 1) as f32, height: 2.0, ..rail
            });
        }
        // The belt wraps the returns even when they are too short for glazing.
        if long < 10.0 || a[2] & 3 != 3 {
            continue;
        }
        if bracketed_cornice
            && a[2] & 128 != 0 && long <= 480.0
            && super::cornice_at(b, &mid, top, top, pack.stepped_eave(b, mid.on, [-nx, -nz], eave), 1).is_some()
        {
            out.push(StreetFace {
                form: 13.0,
                ground: (eave - 5) as f32,
                height: 7.0,
                ..rail
            });
        }
        if a[2] >> 24 & 4 != 0 {
            if let Some(entry) = edge_rows.iter()
                .filter(|s| s.usage == Use::Garage)
                .find_map(|s| s.threshold)
                .filter(|e| eave - e.grade >= frontage::GARAGE_CLEARANCE)
            {
                let (x, z) = at(entry.center);
                out.push(StreetFace {
                    x, z, form: 25.0, width: entry.half * 2.0,
                    ground: entry.grade as f32, height: 23.0, ..face
                });
            }
        }
        if !b.traits.has_central_portal()
            && let Some(spec) = stoop_spec(b, &mid, top)
        {
            let p = sample(spec.center);
            let (x, z) = at(spec.center);
            let grade = p
                .house
                .steps.or(p.house.threshold)
                .map_or_else(|| pack.ground(eye[0] + x.floor() as i32, eye[1] + z.floor() as i32), |g| g + b.base);
            let spec = stoop_spec(b, &p, eave - grade).unwrap_or(spec);
            if eave - grade >= frontage::STOOP_CLEARANCE {
                out.push(StreetFace {
                    x,
                    z,
                    form: 17.0,
                    ground: grade as f32,
                    height: spec.portal_h as f32,
                    width: spec.half_w * 2.0,
                    canopy: spec.landing_y as f32,
                    ..face
                });
            }
        }
        for idx in 0..count {
            let along = centre(idx);
            let (x, z) = at(along);
            if x * x + z * z > RANGE * RANGE {
                continue;
            }
            let p = sample(along);
            if let Some(grade) = p.house.garage {
                out.push(StreetFace {
                    x,
                    z,
                    form: 25.0,
                    ground: (b.base + grade) as f32,
                    height: 24.0,
                    width: 31.6,
                    ..face
                });
            }
            let grade = pack.ground(eye[0] + x.floor() as i32, eye[1] + z.floor() as i32) - b.base;
            // Where the wall is too low for a stoop, the plain doorway bay.rs cuts instead.
            let entry = stoop_spec(b, &p, top - grade)
                .map(|s| (s.center, s.half_w + 3.5))
                .or_else(|| (a[2] >> 24 & 8 != 0).then(|| (frontage::paired_entry(p.long), frontage::ENTRY_HALF)));
            let ends = frontage::bay_ends(b, &p, top);
            let mut clad = false;
            // Anchor upper-storey StreetFace frames (`form 10.0 / 11.0 / 26.0`) to the exact same
            // `upper_storey_band` used by `detail.rs` and `frontage.rs` when `ARC1` `floors` is set (#2580).
            let arc_band = if b.traits.floors > 0 && b.special == 0 && b.storey <= 60 {
                Some(super::upper_storey_band(b, &p, top))
            } else {
                None
            };
            let n_steps = match arc_band {
                Some(Some(band)) => 1 + band.count,
                Some(None) => 1,
                None => top / b.storey + 1,
            };
            for step in 0..n_steps {
                let (floor, bottom, band_storey) = match arc_band {
                    Some(Some(band)) if step > 0 => {
                        (step, band.y0 + (step - 1) * band.storey, band.storey)
                    }
                    Some(_) => (0, 0, b.storey),
                    None => (step, step * b.storey, b.storey),
                };
                let up = bottom + band_storey - 6;
                if bottom + band_storey <= grade || bottom >= top - 9 {
                    continue;
                }
                let bay = ends
                    .filter(|&[_, end]| bottom < end)
                    .and_then(|ends| Some((ends, projected_module(b, &p, up.min(ends[1] - 4), top, up - grade)?)));
                // A sash in a bay can fit where the flat one behind it does not.
                let wb = if bay.is_some() {
                    opening_layout(b, &p, up, top, up - grade, b.has_rooms())
                } else {
                    bay_window_layout(b, &p, up, top, up - grade)
                };
                let Some(wb) = wb else {
                    continue;
                };
                let glass =
                    (window_glass(b.seed, wb.window_side, wb.floor, wb.bay, false) >> 8) as f32;
                let sash = StreetFace {
                    x,
                    z,
                    glass,
                    form: 10.0,
                    // The sash and the canted bay carry the same flag.
                    // Keep their mouldings, leave the glass to the building.
                    edited: if b.has_rooms() { 4.0 } else { 0.0 },
                    seed: (b.seed + idx as u32 * 3 + floor as u32 * 7) as f32,
                    ..face
                };
                if let Some(([base, top], (_, centre, half, canted, _))) = bay {
                    if !canted || (centre - along).abs() > 0.15 {
                        continue;
                    }
                    let sill = (bottom + 8).max(base + 3);
                    let head = (bottom + band_storey).min(top) - 5;
                    if head - sill < 10 {
                        continue;
                    }
                    let (span, flat, projection) = frontage::profile(half);
                    // A bay over the real door starts where the wall is whole again, on all three faces alike.
                    let foot = door.map_or(base, |d| d.above([along - span, along + span], b.base + base) - b.base);
                    if top - foot < 10 {
                        break;
                    }
                    // The three painted faces run uninterrupted from the
                    // support to the eaves. Keep each sash as a separate
                    // opening so that it retains its own light and damage.
                    let mut facet = |plane: StreetFace, side: f32| {
                        if !clad {
                            out.push(StreetFace {
                                form: 26.0,
                                ground: (b.base + foot) as f32,
                                height: (top - foot) as f32,
                                canopy: side,
                                glass: (frontage::paint(b, &p) >> 8) as f32,
                                ..plane
                            });
                        }
                        if foot > base && sill < foot + 3 {
                            return;
                        }
                        // Leave room for the return of the roof soffit.
                        let inset = if head >= top - 7 && head - sill >= 13 {
                            2
                        } else {
                            0
                        };
                        // Only the first sash can have a tall blind apron
                        // above a shop. Later aprons end at their own floor.
                        let apron = sill - if clad { bottom.max(foot) } else { foot };
                        out.push(StreetFace {
                            ground: (b.base + sill) as f32,
                            height: (head - sill - inset) as f32,
                            form: 11.0,
                            canopy: apron as f32,
                            ..plane
                        });
                    };
                    facet(
                        StreetFace {
                            x: x + nx * projection,
                            z: z + nz * projection,
                            width: flat * 2.0,
                            ..sash
                        },
                        0.0,
                    );
                    for s in [-1.0, 1.0] {
                        let u = s * (span + flat) * 0.5;
                        let depth = projection - (span - flat) * 0.5;
                        let k = std::f32::consts::FRAC_1_SQRT_2;
                        facet(
                            StreetFace {
                                x: x + dx * u + nx * depth,
                                z: z + dz * u + nz * depth,
                                nx: (nx + dx * s) * k,
                                nz: (nz + dz * s) * k,
                                width: (span - flat) / k,
                                ..sash
                            },
                            -s * sign,
                        );
                    }
                    clad = true;
                    continue;
                }
                // Keep the actual steel grid, picture windows, and authored non-sash window styles visible.
                // The generic near-plane sash would draw a meeting rail over them.
                if floor > 0
                    && (matches!(p.house.family, Family::Masonry | Family::Modern | Family::Stucco)
                        || !matches!(b.traits.window_style, WindowStyle::Inherit | WindowStyle::Sash))
                {
                    continue;
                }
                let grid_bottom = up.div_euclid(b.storey) * b.storey;
                let sill = grid_bottom + wb.eff_foot;
                let half = wb.half + 2.5;
                let min_sill = if p.shop.is_some_and(|s| up > s.belt) || p.house.lintel.is_some_and(|l| up > l) {
                    b.storey.min(36)
                } else {
                    b.storey
                };
                if super::segments::nearby(edge_rows, long, along - half, along + half)
                    .iter().any(|s| s.display.is_some() && b.base + sill < s.grade + 40
                        && s.overlaps(along - half, along + half))
                    || p.house.garage.is_some_and(|g| sill < g + 28)
                    || wb.door != 0
                    || !wb.has_opening
                    || sill < grade + 3
                    || wb.half < super::SLIMMEST_SASH
                    || (sill - grade < min_sill
                        && (a[2] >> 24 & 4 != 0
                            || b.ground_floor != 0
                            || b.traits.suppresses_ground_sashes()
                            || b.traits.effective_base_kind().is_some()
                            || entry.is_some_and(|(centre, half)| {
                                (along - centre).abs() < half + wb.half
                            })))
                    || (b.ground_floor == 1
                        && (p.shop.is_none() && sill - grade < 39 || floor == 0))
                {
                    continue;
                }
                out.push(StreetFace {
                    ground: (b.base + sill) as f32,
                    width: 2.0 * wb.half + 2.7,
                    height: (wb.eff_head - wb.eff_foot) as f32,
                    ..sash
                });
            }
        }
    }
    if let Some(door) = &doorway {
        clear_way(door, eye, out, first_face);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagonal_paint_checks_only_the_columns_it_crosses() {
        let mut ground = crate::bodies::Ground::new();
        let cell = |x, z| crate::Edit::Boxes(vec![crate::scratch::BoxRun {
            x0: x, x1: x + 1, y0: 101, y1: 102, z0: z, z1: z + 1, kind: 0,
        }]);
        let wall = StreetFace {
            x: 0.0, z: 0.0, nx: 0.0, nz: 1.0, width: 40.0, ground: 100.0,
            height: 39.0, canopy: 0.0, glass: 0.0, form: 20.0, seed: 6.0, edited: 0.0,
        };
        let (a, b) = ((0.25, 0.5), (2.25, 2.5));
        ground.push(cell(1, 0), false, None);
        for (start, end) in [(a, b), (b, a)] {
            assert!(!wall.panel_hit(&ground, 0, 0, start, end, 0.0, 39.0));
        }
        ground.push(cell(0, 1), false, None);
        for (start, end) in [(a, b), (b, a)] {
            assert!(wall.panel_hit(&ground, 0, 0, start, end, 0.0, 39.0));
        }
    }

    #[test]
    fn bounds_cover_both_ends_of_fitted_panels() {
        let face = StreetFace {
            x: 0.0, z: 0.0, nx: 0.0, nz: 1.0, width: 40.0, ground: 100.0,
            height: 39.0, canopy: 1.0, glass: 0.0, form: 0.0, seed: 6.0, edited: 0.0,
        };
        // The end and height of each piece as drawn by shop-joinery.
        for (form, height, u, y, z) in [
            (0, 39, 0, -4, 1), (25, 24, 0, -3, 1), (25, 24, 20, 25, 2),
            (13, 7, -29, 7, 8), (19, 2, -24, 2, 3), (24, 9, -22, 8, 1),
            (11, 18, 21, -9, 3), (10, 18, -21, 19, 2), (17, 30, 23, 32, 6),
            (26, 65, 24, 1, -1), (26, 65, -23, 67, 5),
        ] {
            let panel = StreetFace { form: form as f32, height: height as f32,
                canopy: if form == 11 { 8.0 } else { 1.0 }, ..face };
            let (lo, hi) = panel.edit_bounds(0, 0);
            let cell = [u, y + 100, z];
            assert!((0..3).all(|axis| (lo[axis]..=hi[axis]).contains(&cell[axis])),
                "form {form} misses {cell:?} in {lo:?}..{hi:?}");
        }
        assert_eq!(face.edit_bounds(0, 0).1[1], 138, "the blade starts at +39");
    }
}
