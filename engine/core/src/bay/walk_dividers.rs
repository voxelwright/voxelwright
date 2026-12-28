//! Two carriageways can share a narrow raised median while running at
//! quite different elevations. A single metre-grid interpolant makes a
//! steep ramp through both curb tops. Keep the two profiles independent
//! across the support of the spline, meeting at a vertical retaining face.
use super::{PAVEMENT, Pack, ROAD, STEPS};

#[derive(Clone, Copy)]
pub(super) struct Pair {
    pub(super) knot: u16,
    pub(super) side: i16,  // 1/64 cell, positive towards the upper lane
    pub(super) upper: i16, // delta, same units as walk_grade
}

#[derive(Default)]
pub(super) struct Dividers {
    pub(super) samples: Vec<Pair>,
    mask: Vec<u64>,
}

impl Dividers {
    pub(super) fn clear(&mut self) {
        self.samples.clear();
        self.mask.clear();
    }

    pub(super) fn bytes(&self) -> usize {
        self.samples.capacity() * std::mem::size_of::<Pair>() + self.mask.capacity() * 8
    }

    pub(super) fn push(&mut self, sample: Pair) {
        let i = usize::from(sample.knot);
        if self.mask.len() <= i / 64 {
            self.mask.resize(i / 64 + 1, 0);
        }
        self.mask[i / 64] |= 1u64 << (i & 63);
        self.samples.push(sample);
    }

    #[inline]
    pub(super) fn get(&self, i: usize) -> Option<Pair> {
        if self.mask.get(i / 64)? & (1 << (i & 63)) == 0 {
            return None;
        }
        self.samples
            .binary_search_by_key(&(i as u16), |r| r.knot)
            .ok()
            .map(|j| self.samples[j])
    }
}

impl Pack {
    // Interpolate signed distance in integer decimetres, with no global
    // floats. The shader takes this same decision at the live column's
    // centre, including when a ray meets its exposed vertical side.
    #[inline]
    pub(super) fn upper_side(&self, x: i32, z: i32) -> i32 {
        let table = &self.walk_back.dividers;
        if table.samples.is_empty() {
            return 0;
        }
        let (x, z) = (
            (x - self.gx0).clamp(0, (self.gw - 1) * 10),
            (z - self.gz0).clamp(0, (self.gw - 1) * 10),
        );
        let w = self.gw as usize;
        let k = (z / 10) as usize * w + (x / 10) as usize;
        let (fx, fz) = (x % 10, z % 10);
        let d = |i| table.get(i).map_or(0, |s| i32::from(s.side));
        let row = |j| (10 - fx) * d(j) + fx * d(j + 1);
        (10 - fz) * row(k) + fz * row(k + w)
    }

    // The high flank finishes in a single course of retaining
    // concrete. Leave the face solid and out of the slab and ramp
    // solver. Check the actual split at the column centre. Both
    // profiles extend beyond the end of a tapering wall.
    pub(super) fn coping(&self, x: i32, z: i32, d: i32) -> bool {
        if !(1..=9280).contains(&d)
            || !self
                .cell(x, z)
                .is_some_and(|k| matches!(self.class[k] & (7 | STEPS), PAVEMENT | ROAD))
            // A verge can have temporary pavement under its edges.
            // Preserve the soil at the actual cut, even when both
            // gutter profiles continue through this section.
            || self.bench(x, z).is_some_and(|(d, back)| {
                d > 0. && back == super::walk_banks::Back::Verge
            })
        {
            return false;
        }
        let (i, j) = ((x - self.gx0) / 10, (z - self.gz0) / 10);
        if !(0..self.gw - 1).contains(&i) || !(0..self.gw - 1).contains(&j) {
            return false;
        }
        let k = (i + j * self.gw) as usize;
        let w = self.gw as usize;
        let (u, v) = ((x - self.gx0) % 10, (z - self.gz0) % 10);
        let split = |i: usize| {
            self.walk_back
                .dividers
                .get(i)
                .map_or(0, |q| i32::from(q.upper) - i32::from(self.walk_grade[i]))
        };
        let row = |i| (10 - u) * split(i) + u * split(i + 1);
        // A taper still needs a finished edge while its two planes
        // differ by over one 25 mm contour. Otherwise the last metre
        // presents two adjacent paving slabs at different heights.
        (10 - v) * row(k) + v * row(k + w) > 100 * (32 / 4)
    }

    // Reuse the editable eight-by-eight cut that trims an ordinary
    // curb. Here each of the two grades already carries its own lip.
    pub(super) fn divider_cut(&self, x: i32, z: i32, pack_idx: u16) -> Option<super::CurbCarve> {
        let d = self.upper_side(x, z);
        if d < -5000 || !self.coping(x, z, d.max(1)) {
            return None;
        }
        let w = self.gw as usize;
        let (dx, dz) = (x - self.gx0, z - self.gz0);
        let k = (dz / 10) as usize * w + (dx / 10) as usize;
        let (u, v) = ((dx % 10) as f32 * 0.1, (dz % 10) as f32 * 0.1);
        let top = |upper| {
            let line =
                |i| self.course_sample(i, upper) * (1. - u) + self.course_sample(i + 1, upper) * u;
            ((line(k) * (1. - v) + line(k + w) * v + 2.) * 4.).round() as i32
        };
        Some(super::CurbCarve {
            base_top4: top(false),
            pave_top4: top(true),
            road_kind: super::road::PAVING,
            pave_kind: super::road::COPING,
            pack_idx,
            edge: super::CurbLine::Divider,
        })
    }

    // The centre and two derivatives are in the same signed units.
    // All 64 mask bits use one tangent so the line is straight within
    // this column, including when the centre sits on a metre knot.
    pub(super) fn divider_tangent(&self, x: i32, z: i32) -> [i32; 3] {
        let side = |dx, dz| self.upper_side(x + dx, z + dz);
        [
            32 * side(0, 0),
            side(1, 0) - side(-1, 0),
            side(0, 1) - side(0, -1),
        ]
    }

    #[inline]
    pub(super) fn course_sample(&self, k: usize, upper: bool) -> f32 {
        if upper && let Some(q) = self.walk_back.dividers.get(k) {
            self.ground[k] as f32 + f32::from(q.upper) / 32.
        } else {
            self.grade_sample(k)
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Face {
    pub(super) knot: u16,
    pub(super) paving: Option<u8>,
    pub(super) nx: f32,
    pub(super) nz: f32,
    pub(super) d: f32,
    pub(super) grade: f32,
    pub(super) weight: f32,
}

// Each side contributes the plane established from its own lane. Use
// the same span weights as the main fit through changes of tangent.
fn section(faces: &[Face]) -> Option<(Face, Face)> {
    let mut a = *faces.iter().max_by(|a, b| a.weight.total_cmp(&b.weight))?;
    let dot = |a: Face, b: Face| a.nx * b.nx + a.nz * b.nz;
    let mut b = *faces
        .iter()
        .filter(|&&q| dot(a, q) < -0.87)
        .max_by(|f, g| f.weight.total_cmp(&g.weight))?;
    let combine = |q: &mut Face| {
        let mut sum = 0.;
        let mut dist = 0.;
        let mut weight = 0.;
        for &r in faces {
            if dot(*q, r) > 0.9 && (q.d - r.d).abs() < 5. {
                weight += r.weight;
                sum += r.grade * r.weight;
                dist += r.d * r.weight;
            }
        }
        q.grade = sum / weight;
        q.d = dist / weight;
        q.weight = weight;
    };
    combine(&mut a);
    combine(&mut b);
    let width = a.d + b.d;
    // Opposite *sides of one street* have a negative sum. Also leave
    // islands at a single level and open land between blocks alone.
    // The opposing asphalt probe can see two walks up to 2 m each.
    // On wider islands require at least three half-metre concrete
    // samples. A planting hole can interrupt the strip without ending
    // the wall. Neither stairs nor a narrow lip on a bank qualify.
    if !(3.5..=40.).contains(&width)
        || (width > 32. && a.paving? + b.paving? < 3)
        || a.weight.min(b.weight) < 0.005
        || (a.grade - b.grade).abs() < 1.75
    {
        return None;
    }
    Some(if a.grade < b.grade { (a, b) } else { (b, a) })
}

// Carry a terminating profile into the interpolation support of its
// last knot. At a short missing stretch the two streets keep their own
// elevations. At an actual end they converge over the next metre.
#[derive(Clone, Copy)]
struct Projection {
    knot: u16,
    weight: f32,
    here: bool,
    d: f32,
    lower: f32,
    upper: f32,
    strength: f32,
}

fn fade(t: f32) -> f32 {
    let t = t.clamp(0., 1.);
    t * t * (3. - 2. * t)
}

pub(super) fn finish(p: &mut Pack, mut faces: Vec<Face>) {
    faces.sort_unstable_by_key(|r| r.knot);
    let mut fits = Vec::new();
    for group in faces.chunk_by(|a, b| a.knot == b.knot) {
        if group.len() < 2 {
            continue;
        }
        let Some((lo, hi)) = section(group) else {
            continue;
        };
        let (i, j) = (i32::from(lo.knot) % p.gw, i32::from(lo.knot) / p.gw);
        let d = (lo.d - hi.d) * 0.5;
        let strength = fade((hi.grade - lo.grade - 1.75) / 1.7)
            * fade((lo.d.min(hi.d) + 29.) / 14.)
            * fade((31. - d.abs()) / 9.);
        let (nx, nz) = ((lo.nx - hi.nx) * 0.5, (lo.nz - hi.nz) * 0.5);
        for dz in -1..=1 {
            for dx in -1..=1 {
                let (x, z) = (i + dx, j + dz);
                // The outer row is shared. Only rows available to both
                // neighbours may change it, irrespective of load order.
                if dx != 0 && !(1..p.gw - 1).contains(&x) || dz != 0 && !(1..p.gw - 1).contains(&z)
                {
                    continue;
                }
                let d = d + 10. * (nx * dx as f32 + nz * dz as f32);
                if d.abs() > 35. {
                    continue;
                }
                fits.push(Projection {
                    knot: (z * p.gw + x) as u16,
                    weight: (if dx == 0 { 2. } else { 1. }) * (if dz == 0 { 2. } else { 1. }),
                    here: dx == 0 && dz == 0,
                    d,
                    lower: lo.grade,
                    upper: hi.grade,
                    strength,
                });
            }
        }
    }

    fits.sort_unstable_by_key(|q| q.knot);
    for group in fits.chunk_by(|a, b| a.knot == b.knot) {
        let knot = group[0].knot;
        let i = usize::from(knot);
        let y = p.ground[i] as f32;
        let base = p.grade_sample(i);
        let mut weight = 0.;
        let mut sum = [0.; 4];
        for q in group {
            weight += q.weight;
            for (v, a) in sum.iter_mut().zip([q.d, q.lower, q.upper, q.strength]) {
                *v += q.weight * a;
            }
        }
        let [d, lo, hi, support] = sum.map(|v| v / weight);
        let (d, lo, hi, strength) = if let Some(q) = group.iter().find(|q| q.here) {
            (q.d, q.lower, q.upper, q.strength * fade(weight / 13.))
        } else {
            (d, lo, hi, support * fade(weight / 10.))
        };
        if y <= super::BED as f32 {
            continue;
        }
        let delta = |target: f32| ((base + strength * (target - base) - y) * 32.).round() as i16;
        let (lower, upper) = (delta(lo), delta(hi));
        if lower.unsigned_abs().max(upper.unsigned_abs()) > 2048 {
            continue;
        }
        p.walk_grade[i] = lower;
        p.walk_back.dividers.push(Pair {
            knot,
            side: (d * 64.).round() as i16,
            upper,
        });
        super::walk_grade::extend_bounds(p, i, lo, hi);
    }
}
