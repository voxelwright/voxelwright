//! Nearby joinery is drawn on the actual wall planes. A row of surveyed bays can
//! have a dozen short returns at the parapet but just one shop at street level.
use super::{Building, PACKS, Pack, is_style_c, pick};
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
    pub edited: f32, // 1 removes the face, 2 only the blade and its brackets
    pub form: f32,
    pub height: f32,
    pub glass: f32,
}

impl StreetFace {
    pub(super) fn edit_bounds(&self, x: i32, z: i32) -> ([i32; 3], [i32; 3]) {
        // Include the 13.8-cell valance and both canvas returns.
        let reach = if self.form == 0.0 && self.canopy > 0.0 { 14.0 } else { 12.0 };
        let apron = if self.form == 11.0 { (self.canopy as i32).max(9) } else { 1 };
        // The portal cap projects 3.65 cells past each jamb and 2.55
        // above the transom. edited_box includes the last touched cell.
        let mut face = *self;
        let cap = if self.form == 17.0 {
            face.width += 2.0 * 3.65;
            2.55
        } else {
            1.0
        };
        let top = (self.ground + self.height + cap).floor() as i32;
        face.bounds(x, z, reach, self.ground as i32 - apron, top)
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

thread_local! {
    static RUNS: RefCell<Vec<StreetFace>> = const { RefCell::new(Vec::new()) };
}

const RADIUS: i32 = 830;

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
        let vertex = pack.verts[i];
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
            let a = ring[j];
            if lens[j] < 12.0 || a[2] & 3 != 3 || a[2] >> 24 & 12 != 0 {
                j += 1;
                continue;
            }
            let start = j;
            j = end_edge(&ring, lens, j) + 1;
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
            let covered = faces[..faces.len() - 1]
                .iter()
                .any(|v| v[2] >> 24 & 16 != 0);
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
                let t = (k as f32 + 0.5) / count;
                let x = (a[0] - eye[0]) as f32 + dx * t;
                let z = (a[1] - eye[1]) as f32 + dz * t;
                let local_grade = grade(t);
                let g = if (high - low).abs() <= 4 {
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
                if b.eave_med > b.base && b.eave_med < g + 40 {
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
        if is_style_c() {
            PACKS.with_borrow(|packs| {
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
                        if b.special != 0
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
                        }
                        if b.home || b.ground_floor == 1 {
                            joinery(p, b, [x, z], out);
                        }
                        let mut i = n;
                        while i < out.len() {
                            let r = out[i];
                            if pick(packs, x + r.x.floor() as i32, z + r.z.floor() as i32, 1)
                                .is_some_and(|owner| std::ptr::eq(p, owner))
                            {
                                i += 1;
                            } else {
                                out.swap_remove(i);
                            }
                        }
                    }
                }
            });
        }
        crate::INSTANCE.with_borrow(|i| {
            if let Some(bodies) = &i.bodies {
                for row in out.iter_mut() {
                    let (low, high) = row.edit_bounds(x, z);
                    row.edited = bodies.ground.edited_box(low, high) as u8 as f32;
                    if row.edited == 0.0 && row.form == 0.0 && row.canopy > 0.0 {
                        // The page chooses a free pier across this run. The blade
                        // projects 14.5 cells and its fixings reach 9 cells inside.
                        let grade = row.ground as i32;
                        let (low, high) = row.bounds(x, z, 14.5, grade + 39, grade + 58);
                        if bodies.ground.edited_box(low, high) {
                            row.edited = 2.0;
                        }
                    }
                }
            }
        });
        out.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_street_face_count() -> usize {
    RUNS.with_borrow(Vec::len)
}

// The same bays and window openings as the voxels, in the wall's own plane.
// The page adds the small mouldings without inventing another window grid.
fn joinery(pack: &Pack, b: &Building, eye: [i32; 2], out: &mut Vec<StreetFace>) {
    use super::{Probe, bay_window_layout, frontage, projected_module, stoop_spec, window_glass};
    const RANGE: f32 = 720.0;
    let mut first = b.first;
    for edge in b.first..b.first + b.count {
        let ring_start = first;
        let a = pack.verts[edge];
        let last = a[2] & 4 != 0 || edge + 1 == b.first + b.count;
        let c = pack.verts[if last { first } else { edge + 1 }];
        if last {
            first = edge + 1;
        }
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
        if mx.abs().max(mz.abs()) > RANGE + long * 0.5 {
            continue;
        }
        let sign = if pack.point_inside(b, eye[0] + (mx + dz * 3.0).floor() as i32, eye[1] + (mz - dx * 3.0).floor() as i32) {
            -1.0
        } else {
            1.0
        };
        let (nx, nz) = (dz * sign, -dx * sign);
        let facing = -mx * nx - mz * nz;
        if facing < -35.0 || facing > RANGE {
            continue;
        }
        let eave = if a[2] & 128 != 0 {
            (a[2] >> 8) as i16 as i32
        } else {
            b.eave_med
        };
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
            if top < 190
                || long < 80.0
                || edge > ring_start
                    && pack.verts[edge - 1][2] & 131 == 128
                    && pack.edge_len[edge - 1] > 70.0
                    && {
                        let v = pack.verts[edge - 1];
                        ((a[0] - v[0]) as f32 * dx + (a[1] - v[1]) as f32 * dz)
                            > 0.995 * pack.edge_len[edge - 1]
                    }
            {
                continue;
            }
            let mut end = c;
            let mut span = long;
            let mut prev = edge;
            while prev + 1 < b.first + b.count
                && pack.verts[prev][2] & 4 == 0
                && end[2] & 131 == 128
            {
                let j = prev + 1;
                let next = if end[2] & 4 != 0 || j + 1 == b.first + b.count {
                    pack.verts[ring_start]
                } else {
                    pack.verts[j + 1]
                };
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
            p.shop = frontage::Shop::layout(pack, b, &p);
            p.house = frontage::house(pack, b, &p);
            p
        };
        let mid = sample(long * 0.5);
        // At depth d two parallel offsets of meeting walls intersect at
        // d * tan(turn / 2) beyond the original corner. Carry both mitres
        // with the rail. Ignore recesses and very sharp, unbounded spikes.
        let mitre = |start: bool| -> f32 {
            let next = if start {
                if edge > ring_start {
                    edge - 1
                } else {
                    let Some(offset) = pack.verts[edge..b.first + b.count]
                        .iter()
                        .position(|v| v[2] & 4 != 0)
                    else {
                        return 0.0;
                    };
                    edge + offset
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
        if long <= 480.0 {
            let uphill = [a, c]
                .into_iter()
                .map(|v| pack.ground(v[0], v[1]))
                .max()
                .unwrap();
            let clearance = if b.ground_floor == 1 { 42 } else { 24 };
            for floor in 1..=top / b.storey {
                let y = b.base + floor * b.storey;
                if y >= uphill + clearance && y < eave - 6 {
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
                if let Some(spec) = stoop_spec(b, &mid, eave - high) {
                    gaps.push((spec.center - spec.half_w, spec.center + spec.half_w));
                }
                if a[2] >> 24 & 4 != 0 {
                    let half = (long * 0.23).min(19.0);
                    gaps.push((long * 0.66 - half, long * 0.66 + half));
                }
                // A secondary street wall may have doors generated by the
                // ground-floor window layout even without a surveyed entry.
                for idx in 0..count {
                    let u = centre(idx);
                    let p = sample(u);
                    if p.house.garage.is_some() {
                        gaps.push((u - 15.7, u + 15.7));
                    } else if let Some(wb) = bay_window_layout(b, &p, 0, top, 0) {
                        let (x, z) = at(u);
                        if wb.door != 0
                            && wb.has_opening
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
        // The belt wraps the returns even when they are too short for glazing.
        if long < 10.0 || a[2] & 3 != 3 {
            continue;
        }
        if a[2] & 128 != 0 && long <= 480.0
            && super::cornice_at(b, &mid, top, top, pack.stepped_eave(b, mid.on, [-nx, -nz], eave), 1).is_some()
        {
            out.push(StreetFace {
                form: 13.0,
                ground: (eave - 5) as f32,
                height: 7.0,
                ..rail
            });
        }
        if let Some(spec) = stoop_spec(b, &mid, top) {
            let p = sample(spec.center);
            let (x, z) = at(spec.center);
            let grade = p
                .house
                .steps
                .map_or_else(|| pack.ground(eye[0] + x.floor() as i32, eye[1] + z.floor() as i32), |g| g + b.base);
            let spec = stoop_spec(b, &p, eave - grade).unwrap_or(spec);
            if eave - grade >= 34 {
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
            let entry = stoop_spec(b, &p, top - grade);
            let base = p
                .shop
                .map_or(b.storey.max(p.house.bay_base), |s| s.bay_base);
            let mut clad = false;
            for floor in 0..=top / b.storey {
                let bottom = floor * b.storey;
                let up = bottom + b.storey - 6;
                if bottom + b.storey <= grade || bottom >= top - 9 {
                    continue;
                }
                let Some(wb) = bay_window_layout(b, &p, up, top, up - grade) else {
                    continue;
                };
                let glass =
                    (window_glass(b.seed, wb.window_side, floor, wb.bay, false) >> 8) as f32;
                let sash = StreetFace {
                    x,
                    z,
                    glass,
                    form: 10.0,
                    seed: (b.seed + idx as u32 * 3 + floor as u32 * 7) as f32,
                    ..face
                };
                if let Some((_, centre, half, canted, _)) =
                    projected_module(b, &p, up.min(top - 4), top, up - grade)
                {
                    if !canted || (centre - along).abs() > 0.15 {
                        continue;
                    }
                    let sill = (bottom + 8).max(base + 3);
                    let head = (bottom + b.storey).min(top) - 5;
                    if head - sill < 10 {
                        continue;
                    }
                    let (span, flat, projection) = frontage::profile(half);
                    // The three painted faces run uninterrupted from the
                    // support to the eaves. Keep each sash as a separate
                    // opening so that it retains its own light and damage.
                    let mut facet = |plane: StreetFace, side: f32| {
                        if !clad {
                            out.push(StreetFace {
                                form: 26.0,
                                ground: (b.base + base) as f32,
                                height: (top - base) as f32,
                                canopy: side,
                                glass: (frontage::paint(b, &p) >> 8) as f32,
                                ..plane
                            });
                        }
                        // Leave room for the return of the roof soffit.
                        let inset = if head >= top - 7 && head - sill >= 13 {
                            2
                        } else {
                            0
                        };
                        // Only the first sash can have a tall blind apron
                        // above a shop. Later aprons end at their own floor.
                        let apron = sill - if clad { bottom } else { base };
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
                let sill = bottom + wb.eff_foot;
                if p.house.garage.is_some_and(|g| sill < g + 28)
                    || wb.door != 0
                    || !wb.has_opening
                    || sill < grade + 3
                    || wb.half < 3.0
                    || (sill - grade < b.storey
                        && (a[2] >> 24 & 4 != 0
                            || entry.is_some_and(|s| {
                                (along - s.center).abs() < s.half_w + wb.half + 3.5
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
}
