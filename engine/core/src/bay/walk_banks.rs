//! The unbuilt side of a street. A low retaining course against a cut,
//! two walks either side of a planted island, or a flush shoulder on turf.
//! Collect against the original land cover before changing any column.
use super::{BUILT, CANOPY, GRASS_HERE, Kerbs, PAVEMENT, Pack, ROAD, STEPS, YARD};

// An open bank has no parcel wall at which to terminate the back slab.
// Save the local tangent plane for each 50 cm sample the bench crosses.
// Its signed distance is shared by land cover and the soil tie-in.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub(super) enum Back {
    Soil,
    Cut,
    Planting,
    Verge,
    Retained,
}

pub(super) struct Bench {
    pub(super) back: Back,
    pub(super) cell: u32,
    pub(super) distance: i16,
    pub(super) nx: i8,
    pub(super) nz: i8,
}

// Most cells of even a densely developed tile do not touch a bank.
// Keep one bit per 16 half-metre samples so looking up the common case
// does not require a binary search for every column of every sector.
#[derive(Default)]
pub(super) struct Benches {
    pub(super) dividers: super::walk_dividers::Dividers,
    pub(super) cells: Vec<Bench>,
    blocks: Vec<u64>,
    pub(super) retained: bool,
}

impl Benches {
    pub(super) fn clear(&mut self) {
        self.retained = false;
        self.dividers.clear();
        self.cells.clear();
        self.blocks.clear();
    }

    pub(super) fn bytes(&self) -> usize {
        self.dividers.bytes()
            + self.cells.capacity() * std::mem::size_of::<Bench>()
            + self.blocks.capacity() * 8
    }

    pub(super) fn push(&mut self, b: Bench) {
        // Entries are always installed in increasing cell order.
        let i = (b.cell >> 10) as usize;
        if i >= self.blocks.len() {
            self.blocks.resize(i + 1, 0);
        }
        self.blocks[i] |= 1u64 << ((b.cell >> 4) & 63);
        self.retained |= b.back == Back::Retained;
        self.cells.push(b);
    }
}

impl Pack {
    #[inline]
    pub(super) fn bench(&self, x: i32, z: i32) -> Option<(f32, Back)> {
        self.bench_plane(x, z)
            .map(|(d, b)| (d as f32 / 127., b.back))
    }

    // One plane for the centre test and all 64 subcells. Reconstruct
    // the normal from the survey, without differentiating across a gap.
    pub(super) fn bench_tangent(&self, x: i32, z: i32) -> Option<[i32; 3]> {
        let (d, b) = self.bench_plane(x, z)?;
        if b.back != Back::Retained || d.abs() > 100 {
            return None;
        }
        Some([16 * d, i32::from(b.nx), i32::from(b.nz)])
    }

    pub(super) fn bench_plane(&self, x: i32, z: i32) -> Option<(i32, &Bench)> {
        if self.walk_back.cells.is_empty() {
            return None;
        }
        let col = x.wrapping_sub(self.tx0) as u32 / 5;
        let row = z.wrapping_sub(self.tz0) as u32 / 5;
        let tw = self.tw as u32;
        if row >= tw || col >= tw {
            return None;
        }
        let i = row * tw + col;
        if self.walk_back.blocks.get((i >> 10) as usize)? & (1_u64 << ((i >> 4) & 63)) == 0 {
            return None;
        }
        let j = self
            .walk_back
            .cells
            .binary_search_by_key(&i, |a| a.cell)
            .ok()?;
        // A formerly open bank can now terminate at a built apron.
        // Never lay the soil tie-in across its actual finished surface.
        if self.apron_at(x, z) || super::on_lot_paving(x, z) {
            return None;
        }
        let b = &self.walk_back.cells[j];
        let dx = (x - self.tx0) % 5 - 2;
        let dz = (z - self.tz0) % 5 - 2;
        Some((
            i32::from(b.distance) + dx * i32::from(b.nx) + dz * i32::from(b.nz),
            b,
        ))
    }
}

#[derive(Default)]
pub(super) struct Banks {
    marks: Vec<(u32, Back)>,
    direct: Vec<Bench>,
    roads: Vec<u32>,
    pub(super) paved: Vec<(u32, u8)>,
}

impl Banks {
    pub(super) fn endpoint(
        &mut self,
        p: &Pack,
        k: &Kerbs,
        (pi, mut si): (usize, usize),
        e: &super::KerbEval,
        width: i32,
        end: bool,
    ) {
        let before = self.direct.len();
        self.hillside(p, e, width, if end { e.len2.sqrt() } else { 0. });
        if before == self.direct.len() {
            return;
        }
        // On a surveyed bend the intermediate chords are often well
        // under a metre. Stop as soon as evidence of the bank stops.
        let packed = k.polys[pi].1;
        let count = (packed & !super::KERB_POLY_CLOSED) as usize
            - usize::from(packed & super::KERB_POLY_CLOSED == 0);
        for _ in 0..count.min(24) {
            if end && si + 1 == count || !end && si == 0 {
                if packed & super::KERB_POLY_CLOSED == 0 {
                    break;
                }
                si = if end { 0 } else { count - 1 };
            } else {
                si = if end { si + 1 } else { si - 1 };
            }
            let Some(next) = k.eval_of(pi, si) else {
                break;
            };
            if next.len2 >= 20. * 20. || super::walk_widths::paving_width(k, pi, si) < 18 {
                break;
            }
            let before = self.direct.len();
            let len = next.len2.sqrt();
            for i in 0..=(len * 0.25).ceil() as i32 {
                self.retained(p, &next, (i as f32 * 4.).min(len));
            }
            if before == self.direct.len() {
                break;
            }
        }
    }

    // A bank alongside a measured walk can carry several small returns
    // of asphalt on the uphill side. Before accepting a second road, look
    // for a usable lane behind it. Where the asphalt dies in the bank,
    // keep the tangent of the actual street under the entire public walk.
    fn retained(&mut self, p: &Pack, e: &super::KerbEval, s: f32) {
        let (u, v) = (e.nz, -e.nx);
        let (x, z) = (e.ax + s * u, e.az + s * v);
        let at = |a: f32, d: f32| {
            (
                (x + a * u - d * v).floor() as i32,
                (z + a * v + d * u).floor() as i32,
            )
        };
        let class = |a, d| {
            let (cx, cz) = at(a, d);
            p.cell(cx, cz)
                .map_or(255, |i| p.class[i] & (7 | STEPS | BUILT))
        };
        let soil = |d| matches!(class(0., d), GRASS_HERE | YARD);
        if class(0., -24.) != ROAD
            || class(0., -12.) != ROAD
            || class(0., -33.) != ROAD
            || ![21., 26., 31., 36., 41.].into_iter().any(soil)
        {
            return;
        }
        let height = |d| {
            let (cx, cz) = at(0., d);
            p.ground(cx, cz)
        };
        let h = height(-24.);
        if !(5..=55).contains(&(height(28.) - h))
            || (height(-36.) - h).abs() > 4
            || height(38.) - h < 9
        {
            return;
        }
        // Find the uphill soil line. The lane test applies even if
        // the asphalt band continues beyond the edge of the search.
        let Some(depth) = (36..=69)
            .rev()
            .step_by(4)
            .find(|&d| soil(d as f32) && soil(d as f32 + 5.))
        else {
            return;
        };
        let mut lane = 0;
        for d in (2..=depth).step_by(2) {
            match class(0., d as f32) {
                PAVEMENT | GRASS_HERE | YARD => lane = 0,
                ROAD => {
                    lane += 2;
                    if lane >= 16 {
                        return;
                    }
                }
                _ => return,
            }
        }
        let has_walk = |a| {
            [4., 9., 14., -1.]
                .into_iter()
                .any(|d| class(a, d) == PAVEMENT)
        };
        if ![0., 4., -4., 8., -8., 12., -12., 18., -18., 24., -24.]
            .into_iter()
            .any(|a| (-4.0..=e.len2.sqrt() + 4.).contains(&(a + s)) && has_walk(a))
        {
            return;
        }
        for d in (2..=depth).step_by(10) {
            let (cx, cz) = at(0., d as f32);
            if p.in_building(cx, cz, 4.) {
                return;
            }
        }
        let mut previous = None;
        for d in (-5..=depth).step_by(2) {
            let (px, pz) = at(0., d as f32);
            let Some(i) = p.cell(px, pz) else {
                continue;
            };
            if previous == Some(i) {
                continue;
            }
            previous = Some(i);
            let c = p.class[i];
            if !matches!(c & (7 | BUILT | STEPS), ROAD | PAVEMENT | YARD | GRASS_HERE) {
                continue;
            }
            let (a, b) = (
                p.tx0 + i as i32 % p.tw * 5 + 2,
                p.tz0 + i as i32 / p.tw * 5 + 2,
            );
            if c & CANOPY != 0 && p.pw > 0 && p.trunk(a, b).is_some_and(|(d, _)| d < 5.) {
                continue;
            }
            let distance = (b as f32 + 0.5 - e.az) * u - (a as f32 + 0.5 - e.ax) * v;
            if !(-3.5..=depth as f32).contains(&distance) {
                continue;
            }
            self.direct.push(Bench {
                back: Back::Retained,
                cell: i as u32,
                distance: ((distance - 18.) * 127.).round() as i16,
                nx: (-v * 127.).round() as i8,
                nz: (u * 127.).round() as i8,
            });
        }
    }

    // On a steep cut the raster can put a strip of the slope *between*
    // surveyed curb and road, or break the footway into several islands.
    // Require real pavement nearby on this face and clear asphalt on the
    // inside of the cut. Stop short of a foundation, rail, flight or stem.
    pub(super) fn hillside(&mut self, p: &Pack, e: &super::KerbEval, width: i32, s: f32) {
        if width >= 18 && e.len2 > 40. * 40. {
            self.retained(p, e, s);
        }
        let (u, v) = (e.nz, -e.nx);
        let (x, z) = (e.ax + s * u, e.az + s * v);
        let at = |a: f32, d: f32| {
            (
                (x + a * u - v * d).floor() as i32,
                (z + a * v + u * d).floor() as i32,
            )
        };
        let class = |a, d| {
            let (x, z) = at(a, d);
            p.cell(x, z).map_or(255, |i| p.class[i])
        };
        let open = |c: u8| matches!(c & (7 | BUILT | STEPS), GRASS_HERE | YARD);
        if !open(class(0., 26.))
            || !open(class(0., 34.))
            || !open(class(0., 18.)) && !open(class(0., 21.))
        {
            return;
        }
        let lane = |d| class(0., d) & (7 | STEPS) == ROAD;
        let narrow = !lane(-36.) || !lane(-26.);
        if narrow && (!lane(-8.) || !lane(-16.) || !lane(-22.)) {
            return;
        }
        let height = |d| {
            let (x, z) = at(0., d);
            p.ground(x, z)
        };
        let edge = height(if narrow { -14. } else { -26. });
        if !(6..=60).contains(&(height(26.) - edge))
            || (!narrow && (height(-36.) - edge).abs() > 4)
            || width == 0 && height(21.) - edge <= 3
        {
            return;
        }
        let concrete = |a| {
            [4., 9., 14., -1.]
                .into_iter()
                .any(|d| class(a, d) & (7 | STEPS) == PAVEMENT)
        };
        if !concrete(0.)
            && (width < 16
                || ![-4., 4., -8., 8., -12., 12., -18., 18., -24., 24.]
                    .into_iter()
                    .any(|a| (0.0..=e.len2.sqrt()).contains(&(a + s)) && concrete(a)))
        {
            return;
        }
        if (-20..=23).step_by(3).any(|d| {
            !matches!(
                class(0., d as f32) & (7 | STEPS | BUILT),
                ROAD | PAVEMENT | GRASS_HERE | YARD
            )
        }) {
            return;
        }
        for d in [0., 11.] {
            let (x, z) = at(0., d);
            if p.in_building(x, z, 2.) {
                return;
            }
        }
        for d in ((if narrow { -2 } else { -24 })..=32).step_by(2) {
            let (x, z) = at(0., d as f32);
            let Some(k) = p.cell(x, z) else { continue };
            let c = p.class[k];
            if c & (STEPS | BUILT) != 0 || !matches!(c & 7, GRASS_HERE | PAVEMENT | YARD) {
                continue;
            }
            let (cx, cz) = (
                p.tx0 + (k as i32 % p.tw) * 5 + 2,
                p.tz0 + (k as i32 / p.tw) * 5 + 2,
            );
            let across = (cz as f32 + 0.5 - e.az) * u - (cx as f32 + 0.5 - e.ax) * v;
            if c & CANOPY != 0 && p.pw > 0 && p.trunk(cx, cz).is_some_and(|(r, _)| r < 5.) {
                if across > 4. && across < 18. {
                    self.marks.push((k as u32, Back::Planting));
                }
                continue;
            }
            if across < -3.5 {
                if matches!(c & 7, GRASS_HERE | YARD) {
                    self.roads.push(k as u32);
                }
            } else if across < 18. && c != PAVEMENT {
                self.paved.push((k as u32, c));
            }
            if across > 11. {
                self.marks.push((k as u32, Back::Cut));
            }
        }
    }

    // A steep grassy median has a curb at each road, but the two
    // gutters can be several metres apart in height. Don't excavate
    // half the bank for every isolated wedge of concrete in the raster.
    // Require a real lane on each side, an opposed surveyed lip and
    // unbuilt soil. A measured walk or continuous slab takes precedence.
    pub(super) fn divider(
        &mut self,
        p: &Pack,
        k: &Kerbs,
        e: &super::KerbEval,
        at: impl Fn(i32) -> (i32, i32),
    ) {
        let c = |d| {
            let (x, z) = at(d);
            p.cell(x, z)
                .map_or(255, |i| p.class[i] & (7 | BUILT | STEPS))
        };
        let soil = |q| matches!(q, GRASS_HERE | YARD);
        if !soil(c(14)) || !soil(c(19)) || c(9) == PAVEMENT || c(-8) != ROAD || c(-20) != ROAD {
            return;
        }
        let height = |d| {
            let (x, z) = at(d);
            p.ground(x, z)
        };
        if (height(18) - height(-18)).abs() < 4 {
            return;
        }
        let Some(far) = (26..=71).step_by(3).find(|&d| c(d) == ROAD) else {
            return;
        };
        if c(far + 12) != ROAD
            || c(far + 5) != ROAD
            || (height(far + 15) - height(-18)).abs() < 7
            || !(4..far - 4)
                .step_by(3)
                .all(|d| soil(c(d)) || c(d) == PAVEMENT)
        {
            return;
        }
        let (u, v) = at(far + 8);
        let Some(h) = k.signed_distance_within(u as f32 + 0.5, v as f32 + 0.5, 16.) else {
            return;
        };
        if h.signed >= -1.
            || (u as f32 + 0.5 - h.cx) * e.nx + (v as f32 + 0.5 - h.cz) * e.nz < -0.85 * h.signed
        {
            return;
        }
        for d in (0..=far / 2 + 6).step_by(2) {
            let (x, z) = at(d);
            if let Some(i) = p.cell(x, z) {
                self.marks.push((i as u32, Back::Verge));
            }
        }
    }

    pub(super) fn unmeasured(
        &mut self,
        p: &Pack,
        k: &Kerbs,
        e: &super::KerbEval,
        at: impl Fn(i32) -> (i32, i32),
    ) {
        let cell = |x, z| p.cell(x, z);
        let along = |d| {
            let (x, z) = at(d);
            p.cell(x, z).map_or(255, |i| p.class[i])
        };
        let (rx, rz) = at(-8);
        if e.len2 >= 96. * 96.
            && [14, 18, 22, 26, 30]
                .into_iter()
                .any(|d| matches!(along(d) & (7 | BUILT | STEPS), GRASS_HERE | YARD))
        {
            // A planted island can carry two independent curb surveys.
            // Check for a second paved lip and a real lane behind it.
            if let Some(d) = (26..=82)
                .step_by(4)
                .find(|&d| along(d) & (7 | STEPS) == ROAD)
            {
                let (sx, sz) = at(d + 5);
                let (gx, gz) = at(-15);
                if [4, 7, 11]
                    .into_iter()
                    .any(|a| along(d - a) & (7 | STEPS) == PAVEMENT)
                    && along(d + 9) & (7 | STEPS) == ROAD
                    && (p.ground(sx, sz) - p.ground(gx, gz)).abs() <= 4
                    && (8..d - 5).step_by(4).all(|q| {
                        matches!(along(q) & (7 | BUILT | STEPS), PAVEMENT | GRASS_HERE | YARD)
                    })
                    && (6..d - 5).step_by(4).any(|q| {
                        let (x, z) = at(q);
                        let Some(i) = cell(x, z) else {
                            return false;
                        };
                        if !matches!(p.class[i] & 7, GRASS_HERE | YARD) {
                            return false;
                        }
                        [0, -8, 8, -16, 16].into_iter().any(|t| {
                            let px = x + (e.nz * t as f32).round() as i32;
                            let pz = z - (e.nx * t as f32).round() as i32;
                            cell(px, pz).is_some_and(|j| p.class[j] & 7 == GRASS_HERE)
                        })
                    })
                    && k.signed_distance_within(sx as f32 + 0.5, sz as f32 + 0.5, 14.)
                        .is_some_and(|h| {
                            h.signed < 0.
                                && (h.cx - sx as f32) * e.nx + (h.cz - sz as f32) * e.nz
                                    < 0.8 * h.signed
                        })
                {
                    for dist in (6..d - 5).step_by(2) {
                        let (px, pz) = at(dist);
                        if let Some(i) = cell(px, pz) {
                            self.marks.push((i as u32, Back::Planting));
                        }
                    }
                }
            }
        }
        // An unmeasured bench cut into turf often alternates
        // pavement and default yard on the half-metre grid.
        // Only straighten a narrow walk against an actual bank,
        // never a flight, a tree pit, a median or a built lot.
        if along(8) == PAVEMENT
            && matches!(along(24), GRASS_HERE | YARD)
            && matches!(along(31), GRASS_HERE | YARD)
        {
            let (bx, bz) = at(31);
            let (cx, cz) = at(21);
            let (dx, dz) = at(42);
            let (fx, fz) = at(12);
            if matches!(along(42), GRASS_HERE | YARD)
                && (p.ground(dx, dz) - p.ground(fx, fz)).abs() >= 4
                && !p.in_building(dx, dz, 14.)
                && (p.ground(cx, cz) - p.ground(rx, rz)).abs() <= 4
                && !p.in_building(bx, bz, 14.)
                && !p.in_building(cx, cz, 14.)
            {
                for d in (12..=31).step_by(3) {
                    let (x, z) = at(d);
                    if let Some(i) = cell(x, z) {
                        self.marks.push((i as u32, Back::Soil));
                    }
                }
            }
        }
    }
    pub(super) fn restore_lane(&mut self, p: &mut Pack) {
        for k in self.roads.drain(..) {
            let c = &mut p.class[k as usize];
            if matches!(*c & 7, GRASS_HERE | YARD) {
                p.walk_edits.push((k, *c));
                *c = ROAD | (*c & CANOPY);
            }
        }
    }
    pub(super) fn finish(self, p: &mut Pack, k: &Kerbs) {
        let mut bank = self.marks;
        bank.sort_unstable();
        bank.reverse();
        bank.dedup_by_key(|v| v.0);
        for (i, back) in bank.into_iter().rev() {
            let c = p.class[i as usize];
            if !matches!(c & (7 | BUILT | STEPS), GRASS_HERE | YARD | PAVEMENT)
                && !(back == Back::Verge && c & (7 | STEPS | BUILT) == ROAD)
            {
                continue;
            }
            let x = p.tx0 + i as i32 % p.tw * 5;
            let z = p.tz0 + i as i32 / p.tw * 5;
            let (a, b) = (x as f32 + 2.5, z as f32 + 2.5);
            let Some(hit) =
                k.signed_distance_within(a, b, if back == Back::Planting { 46. } else { 32. })
            else {
                continue;
            };
            let width = match back {
                Back::Planting => 14.,
                Back::Verge => 4.,
                _ => 18.,
            };
            if hit.signed <= 0.
                || hit.signed < width - 8.
                || back != Back::Planting && hit.signed > 31.
            {
                continue;
            }
            let (nx, nz) = ((a - hit.cx) / hit.signed, (b - hit.cz) / hit.signed);
            p.walk_back.push(Bench {
                cell: i,
                back,
                distance: ((hit.signed - width) * 127.).round() as i16,
                nx: (nx * 127.).round() as i8,
                nz: (nz * 127.).round() as i8,
            });
        }
        if !self.direct.is_empty() {
            let mut entries = self.direct;
            entries.append(&mut p.walk_back.cells);
            entries.sort_unstable_by_key(|b| {
                (
                    b.cell,
                    b.back != Back::Planting,
                    b.back != Back::Retained,
                    b.distance,
                    b.nx,
                    b.nz,
                )
            });
            entries.dedup_by_key(|b| b.cell);
            for b in entries {
                p.walk_back.push(b);
            }
        }
    }
}
