//! Marked crossings and driveways change the curb itself. A page-local
//! paint index cannot own these heights: movers, remote peers and sector
//! makers need identical geometry even when the paint window is absent.
use super::{Kerbs, PATCH, PAVEMENT, Pack, PatchIndex, ROAD};

#[derive(Default)]
pub(super) struct Openings {
    // Both ends, sorted by x so a tile only projects nearby rays.
    ends: Vec<[i32; 4]>,
    drives: Vec<[i32; 4]>,
}

impl Openings {
    pub(super) fn read(bytes: &[u8], off: &mut usize) -> Option<Self> {
        if !bytes[*off..].starts_with(b"CW01") {
            return Some(Self::default());
        }
        let (head, data) = bytes[*off..].split_at_checked(12)?;
        let a = u32::from_le_bytes(head[4..8].try_into().ok()?) as usize;
        let b = u32::from_le_bytes(head[8..12].try_into().ok()?) as usize;
        if a > 100_000 || b > 100_000 {
            return None;
        }
        let records = data.get(..(a + b) * 16)?;
        let mut ends = Vec::with_capacity(a * 2);
        let mut drives = Vec::with_capacity(b);
        for (i, record) in records.as_chunks::<16>().0.iter().enumerate() {
            let read = |j| i32::from_le_bytes(record.as_chunks::<4>().0[j]);
            let [x, z, u, v] = [read(0), read(1), read(2), read(3)];
            if [x, z, u, v].iter().any(|q| q.unsigned_abs() > 40_000_000) {
                return None;
            }
            if i < a {
                ends.push([x, z, u, v]);
                ends.push([u, v, x, z]);
            } else {
                drives.push([x, z, u, v]);
            }
        }
        ends.sort_unstable();
        *off += 12 + (a + b) * 16;
        Some(Self { ends, drives })
    }

    pub(super) fn is_empty(&self) -> bool {
        self.ends.is_empty() && self.drives.is_empty()
    }

    pub(super) fn bytes(&self) -> usize {
        (self.ends.capacity() + self.drives.capacity()) * 16
    }
}

#[derive(Clone, Copy)]
pub(super) struct Landing {
    pub(super) x: f32,
    pub(super) z: f32,
    pub(super) u: f32,
    pub(super) v: f32,
    // Zero denotes a full warning panel. Positive is the half width
    // of a driveway. -1 drops a shared wing or small island without
    // stamping a second panel through the first, or into a wall.
    pub(super) drive: f32,
}

impl Landing {
    #[inline]
    fn distance_squared(self, dx: f32, dz: f32) -> f32 {
        let end = ((dx * self.u + dz * self.v).abs() - self.drive.max(8.)).max(0.);
        let depth = ((dz * self.u - dx * self.v).abs() - 3.).max(0.);
        end * end + depth * depth
    }
}

#[derive(Default)]
pub(super) struct Landings {
    pub(super) cuts: Vec<Landing>,
    pub(super) aprons: Vec<(u32, u32)>,
    near: PatchIndex,
}

impl Landings {
    pub(super) fn bytes(&self) -> usize {
        self.cuts.capacity() * std::mem::size_of::<Landing>()
            + self.near.heap_bytes()
            + self.aprons.capacity() * 8
    }

    // Test the settled mouth. An uninterrupted line in the graph can
    // pass through a wall, a crossing island, a stair or a moved return.
    fn fits(p: &Pack, k: &Kerbs, cut: Landing) -> bool {
        let Landing { x, z, u, v, .. } = cut;
        for (s, d, kind) in [
            (0., -1.5, ROAD),
            (0., 1.5, PAVEMENT),
            (0., -3., ROAD),
            (0., 3., PAVEMENT),
            (0., 8., PAVEMENT),
            (-5., 6., PAVEMENT),
            (5., 6., PAVEMENT),
        ] {
            let px = (x + s * u - d * v).floor() as i32;
            let pz = (z + s * v + d * u).floor() as i32;
            let sdf = p.resolve_kerb_global(k, px, pz);
            if p.surface_with_kerbs(px, pz, sdf).0 & 7 != kind
                || p.cell(px, pz).is_none_or(|i| p.tread(i))
                || p.building_inside(px, pz).is_some()
            {
                return false;
            }
        }
        true
    }

    // Fit the actual 1.47 m by 65 cm panel between the returns. Keep
    // space for the pole and tree solids even if a mesh draws them.
    fn panel(p: &Pack, k: &Kerbs, cut: Landing) -> bool {
        if !Self::fits(p, k, cut) {
            return false;
        }
        let Landing { x, z, u, v, .. } = cut;
        for s in [-7., -5., 0., 5., 7.] {
            for d in [3., 6., 8., 9.5] {
                let px = (x + s * u - d * v).floor() as i32;
                let pz = (z + s * v + d * u).floor() as i32;
                let sdf = p.resolve_kerb_global(k, px, pz);
                if p.surface_with_kerbs(px, pz, sdf).0 & 7 != PAVEMENT
                    || p.cell(px, pz).is_none_or(|i| {
                        if p.class[i] & super::CANOPY != 0 {
                            let h = i32::from(p.top[i]) - p.ground(px, pz);
                            if (4..=28).contains(&h) {
                                return true;
                            }
                        }
                        p.tread(i)
                    })
                    || p.building_inside(px, pz).is_some()
                {
                    return false;
                }
            }
        }
        // Check the whole footprint against the continuous centreline
        // of every upright, independent of which worker fits this tile.
        let clear = |a: i32, b: i32, radius: f32| {
            let (dx, dz) = (a as f32 + 0.5 - x, b as f32 + 0.5 - z);
            let s = (dx * u + dz * v).abs();
            let d = dz * u - dx * v;
            s > 7.5 + radius || d < -2. - radius || d > 10. + radius
        };
        let patch = p.patch_at(x.floor() as i32, z.floor() as i32);
        p.fixtures_near.get(patch).iter().all(|&a| {
            let [x, y, z, tx, top, tz, r, ..] = p.fixtures[a as usize];
            x != tx || z != tz || top - y < 6 || clear(x, z, r as f32 * 0.1 + 0.8)
        }) && p.stems.get(patch).iter().all(|&i| {
            let tr = p.trunks[i as usize];
            clear(tr[0], tr[1], super::vegetation::stem_radius(tr, 1) + 1.)
        })
    }

    // An inspection lid needs an unbroken flag. Reserve the same clear
    // space as a warning panel plus the whole tree well and apron wings.
    pub(super) fn service(p: &Pack, k: &Kerbs, x: f32, z: f32, u: f32, v: f32) -> bool {
        let (ix, iz) = (x.floor() as i32, z.floor() as i32);
        if p.gstep != 10 || p.pw <= 0 || p.return_offset(x, z, 0.) > 0. {
            return false;
        }
        let (cx, cz) = (x - 6.3 * v, z + 6.3 * u);
        if p.landings.cuts.iter().any(|cut| cut.distance_squared(cx - cut.x, cz - cut.z) < 25. * 25.) {
            return false;
        }
        let patch = p.patch_at(ix, iz);
        if p.stems.get(patch).iter().any(|&i| {
            let [a, b, ..] = p.trunks[i as usize];
            (a as f32 + 0.5 - cx).powi(2) + (b as f32 + 0.5 - cz).powi(2) < 16. * 16.
        }) {
            return false;
        }
        Self::panel(p, k, Landing { x, z, u, v, drive: 0. })
    }

    // A pole or a curb return can claim the nominal centre. Look along
    // the same bank within the painted crossing. Keep the original toe
    // where an offset panel no longer spans the axis.
    fn slide(p: &Pack, k: &Kerbs, cut: Landing) -> Option<Landing> {
        for a in [2., -2., 4., -4., 6., -6., 8., -8., 10., -10.] {
            for d in [0., 1., -1., 2., -2., 3., -3.] {
                let shifted = Landing {
                    x: cut.x + a * cut.u - d * cut.v,
                    z: cut.z + a * cut.v + d * cut.u,
                    ..cut
                };
                if Self::panel(p, k, shifted) {
                    return Some(shifted);
                }
            }
        }
        None
    }

    pub(super) fn add(&mut self, mut cut: Landing) {
        for c in &self.cuts {
            let (dx, dz) = (cut.x - c.x, cut.z - c.z);
            if dx * dx + dz * dz >= 16. * 16. {
                continue;
            }
            if cut.drive > 0. {
                return;
            }
            // Deduplicate paint, not access. Two crossings can fan out
            // onto a single corner, with a level opening on each face.
            if c.drive == 0. {
                cut.drive = -1.;
            }
            if cut.drive < 0.
                && (dx * c.u + dz * c.v).abs() <= 7.
                && (dz * c.u - dx * c.v).abs() <= 2.
            {
                return;
            }
        }
        self.cuts.push(cut);
    }

    // Where a return replaced the original kerb, or where only the
    // raster is present, follow the crossing back to a real change of
    // material. Two parallel rays give the tangent rather than the
    // staircase normal of one cell. Never reach the opposite bank.
    pub(super) fn approach(p: &Pack, k: &Kerbs, end: [i32; 4]) -> Option<Landing> {
        Self::trace(p, k, end, true)
    }

    fn trace(p: &Pack, k: &Kerbs, [x, z, a, b]: [i32; 4], driveway: bool) -> Option<Landing> {
        let (dx, dz) = ((x - a) as f32, (z - b) as f32);
        let len = (dx * dx + dz * dz).sqrt();
        if len < 10. {
            return None;
        }
        let (u, v) = (dx / len, dz / len);
        let at =
            |s: f32, offset: f32| (x as f32 + s * u + offset * v, z as f32 + s * v - offset * u);
        let sample = |s: f32, offset: f32| {
            let (px, pz) = at(s, offset);
            let (px, pz) = (px.floor() as i32, pz.floor() as i32);
            let sdf = p.resolve_kerb_global(k, px, pz);
            p.surface_with_kerbs(px, pz, sdf).0 & 7
        };
        let first = -(0.48 * len).min(62.) as i32;
        let cast = |aim: f32, offset: f32, radius: i32| {
            let mut nearest = None;
            let mut error = radius as f32 + 1.;
            let lo = first.max(aim as i32 - radius);
            let hi = 52.min(aim as i32 + radius);
            let mut last = sample(lo as f32 - 1., offset);
            for i in lo..=hi {
                let s = i as f32;
                let now = sample(s, offset);
                if last == ROAD
                    && now == PAVEMENT
                    && (s - aim).abs() < error
                    && sample(s - 4., offset) == ROAD
                    && sample(s + 5., offset) == PAVEMENT
                {
                    let mut left = s - 1.;
                    for step in [0.5, 0.25, 0.125] {
                        if sample(left + step, offset) == ROAD {
                            left += step;
                        }
                    }
                    nearest = Some(left + 0.0625);
                    error = (s - aim).abs();
                }
                last = now;
            }
            nearest
        };
        let s = cast(0., 0., if driveway { 9 } else { 62 })?;
        let l = cast(s, -5., 10);
        let r = cast(s, 5., 10);
        let rate = match (l, r) {
            (Some(l), Some(r)) => (r - l) / 10.,
            (Some(l), None) => (s - l) / 5.,
            (None, Some(r)) => (r - s) / 5.,
            (None, None) if driveway => return None,
            (None, None) => 0.,
        };
        let (x, z) = at(s, 0.);
        let turn = |slope: f32| {
            let inv = (1. + slope * slope).sqrt().recip();
            Landing {
                x,
                z,
                u: (v + slope * u) * inv,
                v: (-u + slope * v) * inv,
                drive: 0.,
            }
        };
        let cut = turn(rate);
        if driveway {
            return (rate.abs() < 1.74 && Self::fits(p, k, cut)).then_some(cut);
        }
        // On a return the local tangent is often too oblique to carry
        // a flat rectangle. Rotate toward the crossing within the same
        // toe. Stop if the *whole* warning panel cannot be supported.
        for slope in [rate, rate * 0.5, 0., -0.5, 0.5, -1., 1.] {
            if slope.abs() <= 1.73 && Self::panel(p, k, turn(slope)) {
                return Some(turn(slope));
            }
        }
        for slope in [rate, 0., -0.5, 0.5] {
            if slope.abs() <= 1.73
                && let Some(moved) = Self::slide(p, k, turn(slope))
            {
                return Some(moved);
            }
        }
        // Even a refuge too small to carry a full pad needs a flush toe
        // on the crossing axis. Never carve one through stairs or a wall.
        let mut cut = turn(0.);
        for d in [-3., 0., 3., 5.] {
            let (px, pz) = ((x + d * u).floor() as i32, (z + d * v).floor() as i32);
            if p.cell(px, pz)
                .is_none_or(|i| p.tread(i) || p.class[i] & super::STEPS != 0)
                || p.building_inside(px, pz).is_some()
            {
                return None;
            }
        }
        cut.drive = -1.;
        Some(cut)
    }

    pub(super) fn new(p: &Pack, k: &Kerbs) -> Self {
        let mut result = Self::default();
        if p.pw == 0 || k.openings.is_empty() {
            return result;
        }
        let side = (p.gw - 1) * p.gstep;
        let ends = &k.openings.ends;
        let first = ends.partition_point(|q| q[0] < p.gx0 - 100);
        let end = ends.partition_point(|q| q[0] <= p.gx0 + side + 100);
        for &[x, z, a, b] in &ends[first..end] {
            if z < p.gz0 - 100 || z > p.gz0 + side + 100 {
                continue;
            }
            let edges = k.nearby_ids(x, z, x, z).into_iter().filter_map(|id| {
                let e = k.eval_of((id >> 15) as usize, (id & 0x7fff) as usize)?;
                Some([
                    e.ax - x as f32,
                    e.az - z as f32,
                    e.nz,
                    -e.nx,
                    e.len2.sqrt(),
                    0.,
                    0.,
                ])
            });
            let cut = super::sidewalks::landing(edges, 0., 0., (x - a) as f32, (z - b) as f32)
                .map(|[dx, dz, u, v, ..]| Landing {
                    x: x as f32 + dx,
                    z: z as f32 + dz,
                    u,
                    v,
                    drive: 0.,
                })
                .filter(|cut| Self::panel(p, k, *cut))
                .or_else(|| Self::trace(p, k, [x, z, a, b], false));
            if let Some(cut) = cut {
                result.add(cut);
            }
        }
        for &[x, z, a, b] in &k.openings.drives {
            let (dx, dz) = ((a - x) as f32, (b - z) as f32);
            let len = (dx * dx + dz * dz).sqrt();
            let (x, z) = ((x + a) as f32 * 0.125, (z + b) as f32 * 0.125);
            if !(88.0..=224.).contains(&len)
                || !(p.gx0 - 60..=p.gx0 + side + 60).contains(&(x as i32))
                || !(p.gz0 - 60..=p.gz0 + side + 60).contains(&(z as i32))
            {
                continue;
            }
            let drive = Landing {
                x,
                z,
                u: dx / len,
                v: dz / len,
                drive: len * 0.125,
            };
            if Self::fits(p, k, drive) {
                result.add(drive);
            }
        }
        result.index(p);
        result
    }

    pub(super) fn index(&mut self, p: &Pack) {
        if !self.cuts.is_empty() {
            let patch = |v: i32, o: i32| ((v - o) >> PATCH).clamp(0, p.pw - 1);
            self.near = PatchIndex::build((p.pw * p.pw) as usize, |push| {
                for (i, cut) in self.cuts.iter().enumerate() {
                    let r = if cut.drive > 0. { 48 } else { 32 };
                    let (x, z) = (cut.x.floor() as i32, cut.z.floor() as i32);
                    for j in patch(z - r, p.gz0)..=patch(z + r, p.gz0) {
                        for k in patch(x - r, p.gx0)..=patch(x + r, p.gx0) {
                            push((j * p.pw + k) as usize, i as u32);
                        }
                    }
                }
            });
        }
    }
}

impl Pack {
    // One cell at full reveal. The first 30 cm are a flush toe. Rise
    // over 1.6 m with round wings at the same slope as the centreline.
    // The closest of two cuts wins around a shared corner.
    #[inline]
    pub(super) fn curb_rise(&self, x: i32, z: i32, fx: f32, fz: f32) -> f32 {
        if self.landings.near.is_empty() {
            return 1.;
        }
        let patch = self.patch_at(x, z);
        let mut best = 256.0_f32;
        for &i in self.landings.near.get(patch) {
            let c = self.landings.cuts[i as usize];
            let (dx, dz) = (x as f32 - c.x + fx, z as f32 - c.z + fz);
            best = best.min(c.distance_squared(dx, dz));
        }
        best.sqrt() * 0.0625
    }

    #[inline]
    pub(super) fn curb(&self, x: i32, z: i32, h: f32, g: i32) -> (i32, f32) {
        let rise = self.curb_rise(x, z, 0.5, 0.5);
        let kerb = if rise == 1. {
            1
        } else {
            ((h + rise + 0.5).floor() as i32 - g).clamp(0, 1)
        };
        (kerb, rise)
    }
}
