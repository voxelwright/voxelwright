//! SF's wearing surface. Voxel rays decide *whether* a road is present and which
//! deck it belongs to. Only refine a hit on the original asphalt top. Coordinates
//! stay split into integer cells and small offsets all the way to a tyre patch.
use super::{MARKS, PACKS, Pack, pick};
use std::collections::HashMap;

const SIDE: usize = 128;
const STEP: i32 = 10; // one metre, the spacing of the bare-earth survey
const MISSING: f32 = -32768.0;

fn knot(packs: &[Pack], x: i32, z: i32) -> f32 {
    pick(packs, x, z, 1)
        .filter(|p| p.gstep == STEP)
        .map_or(MISSING, |p| p.ground_height(x, z) + 1.0)
}

// The survey rounds elevations to 10 cm. A constant 5% hill therefore
// alternates flat and 10% even with continuous interpolation. Filter that
// two-sample ripple before fitting, preserving planes and leaving sharp
// transitions and incomplete neighbourhoods alone. Both consumers use this.
#[inline]
fn filtered(raw: &[f32], k: usize, stride: usize) -> f32 {
    let row = |i: usize| raw[i - 1] + 2.0 * raw[i] + raw[i + 1];
    let h = (row(k - stride) + 2.0 * row(k) + row(k + stride)) * (1.0 / 16.0);
    if (h - raw[k]).abs() <= 0.5 { h } else { raw[k] }
}

thread_local! {
    static FIELD: std::cell::RefCell<Vec<f32>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// The visibility pass only needs survey knots, never a second copy of the
/// voxel world. The SW origin in cells is followed by two planes. Raw
/// knots identify the original voxel even at a cut. Filtered knots give
/// the same surface a driver or runner stands on.
pub fn field(x: i32, z: i32) -> *const f32 {
    let (x0, z0) = (
        x.div_euclid(STEP) * STEP - 640,
        z.div_euclid(STEP) * STEP - 640,
    );
    FIELD.with_borrow_mut(|out| {
        out.resize(2 + 2 * SIDE * SIDE, MISSING);
        out[0] = x0 as f32;
        out[1] = z0 as f32;
        let (raw, grade) = out[2..].split_at_mut(SIDE * SIDE);
        PACKS.with_borrow(|packs| {
            for (j, row) in raw.chunks_exact_mut(SIDE).enumerate() {
                for (i, val) in row.iter_mut().enumerate() {
                    *val = knot(packs, x0 + i as i32 * STEP, z0 + j as i32 * STEP);
                }
            }
        });
        grade.copy_from_slice(raw);
        for j in 1..SIDE - 1 {
            for i in 1..SIDE - 1 {
                let k = j * SIDE + i;
                grade[k] = filtered(raw, k, SIDE);
            }
        }
        out.as_ptr()
    })
}

// Centred quadratic B-spline. Its nonnegative weights reproduce a plane,
// round survey quantisation and keep both height and slope continuous.
fn weights(t: f32) -> [f32; 3] {
    [
        0.5 * (0.5 - t) * (0.5 - t),
        0.75 - t * t,
        0.5 * (0.5 + t) * (0.5 + t),
    ]
}

/// 'y' is the actual live hit cell. A cut exposing even the next layer
/// of blacktop, a different deck or an unloaded tile gets no correction.
pub fn height([x, y, z]: [i32; 3], fx: f32, fz: f32) -> Option<f32> {
    PACKS.with_borrow(|packs| {
        let p = pick(packs, x, z, 1)?;
        if p.gstep != STEP || p.ground(x, z) != y {
            return None;
        }
        // A column represents its centre, not the north-west corner.
        let axis = |v: i32, f: f32| {
            let base = (v + 5).div_euclid(STEP) * STEP;
            let t = ((v - base) as f32 + f - 0.5) * 0.1;
            let shift = (t + 0.5).floor();
            (base + shift as i32 * STEP, weights(t - shift))
        };
        let (cx, wx) = axis(x, fx);
        let (cz, wz) = axis(z, fz);
        // One extra knot on each side filters the 3x3 fit. Interior
        // patches read five short runs directly out of the metre grid.
        let (x0, z0) = (cx - 2 * STEP, cz - 2 * STEP);
        let mut raw = [0.0; 25];
        if p.holds(x0, z0)
            && p.holds(cx + 2 * STEP, cz + 2 * STEP)
            && (x0 - p.gx0) % STEP == 0
            && (z0 - p.gz0) % STEP == 0
        {
            let base = ((z0 - p.gz0) / STEP * p.gw + (x0 - p.gx0) / STEP) as usize;
            for (j, row) in raw.chunks_exact_mut(5).enumerate() {
                let start = base + j * p.gw as usize;
                for (v, &y) in row.iter_mut().zip(&p.ground[start..start + 5]) {
                    *v = y as f32 + 1.0;
                }
            }
        } else {
            for (j, row) in raw.chunks_exact_mut(5).enumerate() {
                for (i, v) in row.iter_mut().enumerate() {
                    *v = knot(packs, x0 + i as i32 * STEP, z0 + j as i32 * STEP);
                }
            }
        }
        let mut h = 0.0;
        for (j, b) in wz.into_iter().enumerate() {
            for (i, a) in wx.into_iter().enumerate() {
                let y0 = filtered(&raw, 6 + j * 5 + i, 5);
                if y0 == MISSING {
                    return None;
                }
                h += a * b * y0;
            }
        }
        ((h - (y + 1) as f32).abs() <= 1.0).then_some(h)
    })
}

#[derive(Default)]
pub(super) struct Lines {
    segments: Vec<Segment>,
    bins: HashMap<[i32; 2], Vec<u32>>,
}

struct Segment {
    x: i32,
    z: i32,
    ux: f32,
    uz: f32,
    len: f32,
    style: u32,
}

pub(super) fn field_bytes() -> usize {
    FIELD.with_borrow(|v| v.capacity() * 4)
}

impl Lines {
    pub(super) fn bytes(&self) -> usize {
        self.segments.capacity() * std::mem::size_of::<Segment>()
            + self.bins.capacity() * std::mem::size_of::<([i32; 2], Vec<u32>)>()
            + self.bins.values().map(|v| v.capacity() * 4).sum::<usize>()
    }

    /// File the original MARK segments in 25.6 m squares. Cap the expansion
    /// before allocating, including malformed files with enormous diagonals.
    pub(super) fn read(words: &[i32]) -> Option<Self> {
        let mut lines = Self::default();
        let mut budget = 2_000_000usize;
        for s in words.chunks_exact(5) {
            let (x, z, ex, ez) = (s[0], s[1], s[2], s[3]);
            let (dx, dz) = (ex.checked_sub(x)? as f32, ez.checked_sub(z)? as f32);
            let len = (dx * dx + dz * dz).sqrt();
            if len < 0.5 {
                continue;
            }
            let (x0, x1) = (
                x.min(ex).checked_sub(24)? >> 8,
                x.max(ex).checked_add(24)? >> 8,
            );
            let (z0, z1) = (
                z.min(ez).checked_sub(24)? >> 8,
                z.max(ez).checked_add(24)? >> 8,
            );
            budget = budget
                .checked_sub(((x1 - x0 + 1) as usize).checked_mul((z1 - z0 + 1) as usize)?)?;
            let id = lines.segments.len() as u32;
            lines.segments.try_reserve(1).ok()?;
            lines.segments.push(Segment {
                x,
                z,
                ux: dx / len,
                uz: dz / len,
                len,
                style: s[4] as u32,
            });
            for j in z0..=z1 {
                for i in x0..=x1 {
                    lines.bins.try_reserve(1).ok()?;
                    let bin = lines.bins.entry([i, j]).or_default();
                    bin.try_reserve(1).ok()?;
                    bin.push(id);
                }
            }
        }
        Some(lines)
    }
}

#[derive(Default, Clone, Copy)]
pub struct Contact {
    pub paint: f32,
    pub steel: f32,
    pub stud: f32,
}

impl Contact {
    /// Compliant tyre deflection in cells, after averaging over the patch.
    pub fn lift(self) -> f32 {
        self.paint * 0.035 + self.steel * 0.055 + self.stud * 0.15
    }

    pub fn grip(self, wet: f32) -> f32 {
        1.0 - (self.paint * (0.12 + 0.36 * wet))
            .max(self.steel * (0.32 + 0.44 * wet))
            .max(self.stud * 0.24)
    }
}

// Fraction of a 16 cm patch across a band with given half-width.
fn band(d: f32, radius: f32) -> f32 {
    ((radius + 0.8 - d.abs()).clamp(0.0, 1.6).min(2.0 * radius)) / 1.6
}

/// Surveyed top cell before edits, for the support check between wheel hits.
pub fn original(x: i32, z: i32) -> Option<i32> {
    PACKS.with_borrow(|packs| {
        pick(packs, x, z, 1)
            .filter(|p| p.gstep == STEP)
            .map(|p| p.ground(x, z))
    })
}

impl Segment {
    // Same widths, dash phase and deck ceiling as page/marks.ts.
    fn sample(&self, dx: f32, dz: f32, y: i32, line: &mut Contact) {
        let ceiling = (self.style >> 8) & 0xffff;
        if ceiling != 0 && y + 1 >= ceiling as i32 - 6 {
            return;
        }
        let t = dx * self.ux + dz * self.uz;
        let d = (dx * self.uz - dz * self.ux).abs();
        if d > 15.8 || t < -0.8 || t > self.len + 0.8 {
            return;
        }
        let ends = band(t - self.len * 0.5, self.len * 0.5);
        let kind = self.style & 15;
        let paint = match kind {
            1 => ends * band(d, 0.5),
            2 => ends * band(d, 0.5) * band((t + 30.0).rem_euclid(90.0) - 45.0, 15.0),
            3 => ends * (band(d - 1.0, 0.5) + band(d + 1.0, 0.5)),
            4 if self.len > 4.0 => {
                band(d, 15.0)
                    * band(t - self.len * 0.5, self.len * 0.5 - 2.0)
                    * band((t + 1.0).rem_euclid(12.0) - 6.0, 3.0)
            }
            5 => ends * band(d - 14.0, 1.0),
            6 | 7 => {
                let rail = if kind == 6 {
                    band(d, 0.4) + band(d - 5.485, 0.45)
                } else {
                    band(d - 7.325, 0.45)
                };
                line.steel = line.steel.max(ends * rail);
                0.0
            }
            _ => 0.0,
        };
        line.paint = line.paint.max(paint);
        if kind == 2 || kind == 3 {
            let along = if kind == 2 {
                t.rem_euclid(90.0) - 60.0
            } else {
                t.rem_euclid(60.0) - 30.0
            };
            line.stud = line
                .stud
                .max(ends * (1.0 - (d * d + along * along) / 2.25).max(0.0));
        }
    }
}

/// Bin and clip each swept sample at its own position. Only check live
/// support where there is a marking, once per column. A cut contributes
/// zero but still counts towards the distance covered this step.
pub fn contact(
    [x, y, z]: [i32; 3],
    fx: f32,
    fz: f32,
    travel: [f32; 2],
    mut supported: impl FnMut(i32, i32) -> bool,
) -> Contact {
    let mut c = Contact::default();
    MARKS.with_borrow(|m| {
        let count = (travel[0].abs().max(travel[1].abs()) * 1.5)
            .ceil()
            .clamp(1.0, 10.0) as i32;
        let scale = 1.0 / count as f32;
        let mut checked = (x, z, true); // already verified by the suspension ray
        for i in 0..count {
            let k = (i as f32 + 0.5) * scale;
            let (u, v) = (fx - travel[0] * k, fz - travel[1] * k);
            let (cx, cz) = (x + u.floor() as i32, z + v.floor() as i32);
            let Some(ids) = m.lines.bins.get(&[cx >> 8, cz >> 8]) else {
                continue;
            };
            let mut sample = Contact::default();
            for &id in ids {
                let s = &m.lines.segments[id as usize];
                s.sample((x - s.x) as f32 + u, (z - s.z) as f32 + v, y, &mut sample);
            }
            if sample.lift() == 0.0 {
                continue;
            }
            if (checked.0, checked.1) != (cx, cz) {
                checked = (cx, cz, supported(cx, cz));
            }
            if checked.2 {
                c.paint += sample.paint * scale;
                c.steel += sample.steel * scale;
                c.stud += sample.stud * scale;
            }
        }
    });
    c
}

// The same world-locked puddle field as march-trace.ts, sampled at each tyre.
// Reduce coordinates before converting them to float, as the GPU does.
pub fn puddle([x, _, z]: [i32; 3], fx: f32, fz: f32, wet: f32) -> f32 {
    if wet <= 0.04 {
        return 0.0;
    }
    fn hash(x: i32, z: i32) -> f32 {
        let h =
            ((x & 2047) as u32).wrapping_mul(73856093) ^ ((z & 2047) as u32).wrapping_mul(83492791);
        let h = (h ^ (h >> 13)).wrapping_mul(0x5bd1e995);
        ((h ^ (h >> 15)) >> 8) as f32 / 16777216.0
    }
    let smooth = |u: f32| {
        let u = u.clamp(0.0, 1.0);
        u * u * (3.0 - 2.0 * u)
    };
    let noise = |rate: i32| {
        let axis = |v: i32, f: f32| {
            let u = (v as f64 + f as f64) * rate as f64 * 0.001;
            (u.floor() as i32, smooth((u - u.floor()) as f32))
        };
        let (i, u) = axis(x, fx);
        let (j, v) = axis(z, fz);
        let row = |j| hash(i, j) * (1.0 - u) + hash(i + 1, j) * u;
        row(j) * (1.0 - v) + row(j + 1) * v
    };
    let f = noise(23) * 0.68 + noise(71) * 0.32;
    smooth((f - (0.52 - 0.16 * wet)) / (0.12 + 0.04 * wet)) * smooth((wet - 0.04) / 0.22)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn contact(cell: [i32; 3], fx: f32, fz: f32, travel: [f32; 2]) -> Contact {
        super::contact(cell, fx, fz, travel, |_, _| true)
    }

    #[test]
    fn patch_sweeps_marks_across_bins_and_respects_decks() {
        let lines = Lines::read(&[196, 0, 600, 0, 2 | (70 << 8), 0, 100, 600, 100, 7]).unwrap();
        MARKS.with_borrow_mut(|marks| marks.lines = lines);
        // A 72 m/s wheel covers 6 cells per step. Both ends miss the stud at x=256.
        let at = |x, y, travel| contact([x, y, 0], 0.0, 0.0, [travel, 0.0]);
        assert_eq!(at(253, 20, 0.0).stud + at(259, 20, 0.0).stud, 0.0);
        assert!(at(259, 20, 6.0).stud > 0.2);
        assert_eq!(at(256, 70, 0.0).lift(), 0.0);
        let paint = at(210, 20, 0.0);
        let rail = contact([210, 20, 107], 0.0, 0.325, [0.0; 2]);
        assert!(
            rail.steel > 0.5
                && rail.grip(1.0) < paint.grip(1.0)
                && paint.grip(1.0) < paint.grip(0.0)
        );
        super::super::clear();
    }

    #[test]
    fn sweep_includes_the_far_end_and_the_previous_bin() {
        let lines = Lines::read(&[0, 0, 100, 0, 1, 100, 231, 200, 231, 4]).unwrap();
        MARKS.with_borrow_mut(|marks| marks.lines = lines);
        let end = contact([109, 20, 0], 0.1, 0.0, [10.0, 0.0]);
        let across = contact([153, 20, 256], 0.0, 0.0, [0.0, 10.0]);
        super::super::clear();
        assert!(end.paint > 0.0 && end.grip(1.0) < 1.0);
        assert!(across.paint > 0.0);
    }

    #[test]
    fn giant_mark_rejected_before_bin_expansion() {
        assert!(Lines::read(&[0, 0, 2000000, 2000000, 1]).is_none());
        assert!(Lines::read(&[i32::MIN, 1, 0, 1, 2]).is_none());
    }
}
