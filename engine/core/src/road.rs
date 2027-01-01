//! SF's wearing surface. Voxel rays decide *whether* a street is present and which
//! deck it belongs to. Refine only the intact asphalt or pavement course. Coordinates
//! stay split into integer cells and small offsets all the way to a tyre patch.
#[cfg(test)]
use super::state_with_mut;
use super::{MarkError, Pack, STATE, landmarks, pick, state_with_ref};
use crate::{kinds, tree::Kind, world_source};
use std::collections::HashMap;

const SIDE: usize = 128;
// A quarter-metre sample of the local wearing course, 40 m either way.
// A single additional word advertises an empty area outside detailed blocks.
const DETAIL: usize = 320;
const AREA: usize = SIDE * SIDE;
const START: usize = 3 + 2 * AREA;
// Bound work on the drawing thread separately from the full worker graph.
// References include every bin a long segment reaches. Raster work counts
// both repeated strip clipping and the samples inside the clipped spans.
const FINISH_REFS: usize = 4096;
const FINISH_WORK: usize = 65536;
const STEP: i32 = 10; // one metre, the spacing of the bare-earth survey
const MISSING: f32 = -32768.0;
// How far off a tie between two cells a landmark's roadway may be and still be either's, in cells: what its cells' own
// rounding (`landmark_shapes::row`) leaves open. A column missed for it would be a kerb under a wheel.
const SLACK: f32 = 0.002;

fn knot(packs: &[Pack], x: i32, z: i32, upper: bool) -> f32 {
    pick(packs, x, z, 1)
        .filter(|p| p.gstep == STEP)
        .map_or(MISSING, |p| {
            if (x - p.gx0) % STEP != 0 || (z - p.gz0) % STEP != 0 {
                return p.ground_height(x, z) + 1.0;
            }
            let index = (z - p.gz0) / STEP * p.gw + (x - p.gx0) / STEP;
            p.course_sample(index as usize, upper) + 1.
        })
}

/// The knot nearest a point of column `v`, and how far past it the point is (knots). A column represents its centre, not the
/// north-west corner.
fn nearest_knot(v: i32, f: f32) -> (i32, f32) {
    let base = (v + 5).div_euclid(STEP) * STEP;
    let t = ((v - base) as f32 + f - 0.5) * 0.1;
    let shift = (t + 0.5).floor();
    (base + shift as i32 * STEP, t - shift)
}

/// The knots the fit round (cx, cz) is made from, row by row. Whoever asks whether it can be made asks for these (#3167).
fn fitted(cx: i32, cz: i32) -> impl Iterator<Item = [i32; 2]> {
    (-2..=2).flat_map(move |j| (-2..=2).map(move |i| [cx + i * STEP, cz + j * STEP]))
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
        out.resize(START + 1, MISSING);
        out[0] = x0 as f32;
        out[1] = z0 as f32;
        let (raw, grade) = out[2..START - 1].split_at_mut(AREA);
        STATE.with(|s| {
            state_with_ref(&s.packs, |packs| {
                for (j, row) in raw.as_chunks_mut::<SIDE>().0.iter_mut().enumerate() {
                    for (i, val) in row.iter_mut().enumerate() {
                        *val = knot(packs, x0 + i as i32 * STEP, z0 + j as i32 * STEP, false);
                    }
                }
            })
        });
        filter_plane(raw, grade);
        out[START - 1] = 0.;
        out[START] = 0.0;
        STATE.with(|s| state_with_ref(&s.marks, |m| m.lines.field_detail(x0 + 240, z0 + 240, out)));
        // Narrow split-level medians need the upper street and the
        // line separating it from the lower one. Most windows have no
        // such street. The offset stays zero and no extra data moves.
        STATE.with(|s| {
            state_with_ref(&s.packs, |packs| {
                let start = out.len();
                for p in packs {
                    for q in &p.walk_back.dividers.samples {
                        let k = i32::from(q.knot);
                        let dx = p.gx0 + (k % p.gw) * STEP - x0;
                        let dz = p.gz0 + (k / p.gw) * STEP - z0;
                        if (dx as u32) >= SIDE as u32 * STEP as u32
                            || (dz as u32) >= SIDE as u32 * STEP as u32
                        {
                            continue;
                        }
                        if out.len() == start {
                            out[START - 1] = (start - 2) as f32;
                            out.extend_from_within(2..2 + AREA);
                            out.resize(start + 3 * AREA, 0.);
                        }
                        let i = start + (dz / STEP) as usize * SIDE + (dx / STEP) as usize;
                        out[i] = p.ground[k as usize] as f32 + f32::from(q.upper) / 32. + 1.;
                        out[i + 2 * AREA] = f32::from(q.side);
                    }
                }
                if out.len() > start {
                    let (raw, rest) = out[start..].split_at_mut(AREA);
                    filter_plane(raw, &mut rest[..AREA]);
                }
            })
        });
        out.as_ptr()
    })
}

fn filter_plane(raw: &[f32], grade: &mut [f32]) {
    grade.copy_from_slice(raw);
    for j in 1..SIDE - 1 {
        for i in 1..SIDE - 1 {
            let k = j * SIDE + i;
            grade[k] = filtered(raw, k, SIDE);
        }
    }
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

/// Height and loss of standing water down a grade, off the survey or, where the cell is a landmark's roadway, off that.
/// `cell` is the actual live hit cell. A cut exposing even the next layer of blacktop, a different deck or an unloaded
/// tile gets no correction.
pub fn profile(cell: [i32; 3], fx: f32, fz: f32) -> Option<(f32, f32)> {
    profile_on(kinds::kind(kinds::ASPHALT, kinds::OWN), cell, fx, fz)
}

pub const PAVING: Kind = kinds::kind(kinds::CONCRETE, kinds::grey(5));

// The top of a retaining course is concrete too, but only where
// the survey confirms both sides and the live tile still owns its top.
pub const COPING: Kind = kinds::kind(kinds::CONCRETE, kinds::grey(7));

/// The height of a surface, what water it sheds, and its slope along x and z.
type Graded = (f32, f32, [f32; 2]);

/// Keep the full kind. A sidewalk, a yard, a wall and loose concrete share
/// a material. The live ray has to meet the original course at the right
/// height. Feet and tyres use Place coordinates, the survey uses pack cells.
pub fn profile_on(laid: Kind, cell: [i32; 3], fx: f32, fz: f32) -> Option<(f32, f32)> {
    graded_on(laid, cell, fx, fz).map(|(h, runoff, _)| (h, runoff))
}

/// `profile_on`, and how steep the surface is there: cells up for each cell along x and along z. A kerb is a step on it
/// and no slope, and so is one lowered to the road, though that one is a short ramp: its few centimetres are left out. What
/// is level to one in ten thousand is level, whatever its weights round to, and so is what has no slope that makes sense.
pub fn graded_on(laid: Kind, [x, y, z]: [i32; 3], fx: f32, fz: f32) -> Option<Graded> {
    if kinds::rubble(laid) || laid & (kinds::CHARGED | kinds::POLISHED) != 0 {
        return None;
    }
    let origin = world_source::origin();
    let cell = origin.local_to_pack(x, y, z);
    let (h, runoff, slope) = match kinds::material(laid) {
        kinds::ASPHALT => surveyed(cell, fx, fz, laid).or_else(|| on_deck(cell, fx, fz)),
        kinds::CONCRETE => on_deck(cell, fx, fz).or_else(|| surveyed(cell, fx, fz, laid)),
        kinds::EARTH | kinds::ROCK | kinds::SAND => surveyed(cell, fx, fz, laid),
        kinds::PLASTER => on_deck(cell, fx, fz),
        _ => None,
    }?;
    let level = slope[0].abs().max(slope[1].abs()) < 1e-3;
    let sane = slope.iter().all(|s| s.abs() < 1e3); // (Neither is NaN.)
    let grade = if level || !sane { [0.0; 2] } else { slope.map(|s| s * 0.1) };
    Some((h - origin.origin_cells[1] as f32, runoff, grade))
}

/// How steep the ground is at (x, z) where the finest survey does not say: near the edge of what has come of it, and on the
/// coarse tile a player runs on while the fine one is late or has failed.
pub fn coarse_grade(x: i32, z: i32, fx: f32, fz: f32) -> Option<[f32; 2]> {
    let [px, _, pz] = world_source::origin().local_to_pack(x, 0, z);
    let known = STATE.with(|s| state_with_ref(&s.packs, |packs| {
        fitted(nearest_knot(px, fx).0, nearest_knot(pz, fz).0).all(|[x, z]| knot(packs, x, z, false) != MISSING)
    }));
    if known { None } else { hill_grade(x, z) }
}

/// How steep the ground is at (x, z), whatever lies on it: from the heights that are held a metre to each side. Where one is
/// not, nothing is known.
pub fn hill_grade(x: i32, z: i32) -> Option<[f32; 2]> {
    let [x, _, z] = world_source::origin().local_to_pack(x, 0, z);
    STATE.with(|s| state_with_ref(&s.packs, |packs| {
        let high = |x, z| pick(packs, x, z, 1).map(|p| p.ground_height(x, z));
        let by = |dx, dz| Some((high(x + dx, z + dz)? - high(x - dx, z - dz)?) / (2 * STEP) as f32);
        Some([by(STEP, 0)?, by(0, STEP)?])
    }))
}

/// How steep the hill is `by` cells from the corner of column (x, z), whatever lies on it: as the fit under a road has it, or
/// from the heights that are held (`hill_grade`) where the finest survey is not there for a fit.
pub fn hill_from(x: i32, z: i32, by: [f32; 2]) -> Option<[f32; 2]> {
    let [(x, fx), (z, fz)] = [(x, by[0]), (z, by[1])].map(|(v, by)| (v + by.floor() as i32, by - by.floor()));
    let [px, _, pz] = world_source::origin().local_to_pack(x, 0, z);
    let fine = STATE.with(|s| state_with_ref(&s.packs, |packs| {
        let p = pick(packs, px, pz, 1).filter(|p| p.gstep == STEP)?;
        let ((cx, tx), (cz, tz)) = (nearest_knot(px, fx), nearest_knot(pz, fz));
        let raw = knots_round(packs, p, cx, cz, p.upper_side(px, pz) > 0);
        fit(&raw, weights(tx), weights(tz), raw[12]).map(|(_, slope)| slope.map(|s| s * 0.1))
    }));
    fine.or_else(|| hill_grade(x, z))
}

/// Whether the map has a stair in the column at (x, z): level treads, whatever the survey's fit makes of them.
pub fn treads(x: i32, z: i32) -> bool {
    let [x, _, z] = world_source::origin().local_to_pack(x, 0, z);
    let marked = STATE.with(|s| state_with_ref(&s.packs, |packs| pick(packs, x, z, 1).is_some_and(|p| p.cell(x, z).is_some_and(|k| p.tread(k)))));
    marked || {
        let (heroes, n) = super::query::heroes_at(x, z, 1);
        super::query::tread_ground(&heroes[..n as usize]).is_some()
    }
}

/// How fast water runs off a grade, by its square (a cell a metre is 1).
fn runoff(grade2: f32) -> f32 {
    -0.24 * grade2 / (0.36 + grade2)
}

/// A bridge that is told by its shapes (`landmarks::deck_top_m`) has its cells a step high at a time and its roadway
/// as smooth as it was built: the page draws that, and a wheel rolls on it. Only the top cell of a column stands for it,
/// the one whose upper side is nearest its height at the column's middle: where that one is gone, the next is a hole's floor.
fn on_deck([x, y, z]: [i32; 3], fx: f32, fz: f32) -> Option<Graded> {
    let (heroes, n) = super::query::heroes_at(x, z, 1);
    heroes.iter().take(n as usize).flatten().find_map(|(h, u, w)| {
        let [c, s] = h.along;
        let top = |u: f32, w: f32| landmarks::deck_top_m(h.sort, u, w).map(|m| h.at[1] as f32 + m * 10.0);
        top(*u, *w).filter(|mid| (mid - (y + 1) as f32).abs() <= 0.5 + SLACK)?;
        let (dx, dz) = ((fx - 0.5) * 0.1, (fz - 0.5) * 0.1);
        let (u, w) = (u + dx * c + dz * s, w + dz * c - dx * s);
        let here = top(u, w)?;
        let ahead = top(u + 1.0, w).map(|ahead| ahead - here);
        let rise = ahead.unwrap_or(0.0);
        // By the metre, along it and across. At its end or its edge, off what is behind.
        let along = ahead.or_else(|| top(u - 1.0, w).map(|behind| here - behind)).unwrap_or(0.0);
        let side = |by: f32| top(u, w + by).map(|beside| (beside - here) / by);
        let across = side(0.5).or_else(|| side(-0.5)).unwrap_or(0.0);
        Some((here, runoff(rise * rise), [along * c - across * s, along * s + across * c]))
    })
}

/// The source height and tangents of the 1 m quad around a
/// point in the contact stencil. The centre is knot (2, 2).
#[inline]
fn walk_quad(raw: &[f32; 25], x: f32, z: f32) -> (f32, [f32; 2]) {
    let i = usize::from(x < 0.);
    let j = usize::from(z < 0.);
    let k = 12 - i - 5 * j;
    let (a, b, c, d) = (raw[k], raw[k + 1], raw[k + 5], raw[k + 6]);
    let (u, v) = (x + i as f32, z + j as f32);
    let mix = |a: f32, b: f32, t| a + (b - a) * t;
    let base = mix(mix(a, b, u), mix(c, d, u), v);
    (base, [mix(b - a, d - c, v), mix(c - a, d - b, u)])
}

// Bound spline overshoot relative to the *continuous* bilinear survey.
// A cutoff against a rounded voxel height changes by a whole cell when
// one column rounds differently. The live course has already been checked.
// Leave ordinary grades untouched and ease from 65 mm to a 95 mm limit.
// Keep the derivative for runoff in the same units as the metre knots.
fn limit_walk(raw: &[f32; 25], x: f32, z: f32, h: &mut f32, slope: &mut [f32; 2]) {
    let (base, tangent) = walk_quad(raw, x, z);
    let error = *h - base;
    if error.abs() > 0.65 {
        let t = ((error.abs() - 0.65) / 0.6).min(1.);
        *h = base + error.signum() * (0.65 + t * (0.6 - 0.3 * t));
        for i in 0..2 {
            slope[i] += (tangent[i] - slope[i]) * t;
        }
    }
}

/// The heights the fit round (cx, cz) is made from, `MISSING` where none is held.
#[inline]
fn knots_round(packs: &[Pack], p: &Pack, cx: i32, cz: i32, upper: bool) -> [f32; 25] {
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
        for (j, row) in raw.as_chunks_mut::<5>().0.iter_mut().enumerate() {
            let start = base + j * p.gw as usize;
            for (i, v) in row.iter_mut().enumerate() {
                *v = p.course_sample(start + i, upper) + 1.0;
            }
        }
    } else {
        for (v, [x, z]) in raw.iter_mut().zip(fitted(cx, cz)) {
            *v = knot(packs, x, z, upper);
        }
    }
    raw
}

/// The height and the slope (cells for each knot) of the spline through `raw`, whose slope is taken from heights over `y`.
#[inline]
fn fit(raw: &[f32; 25], wx: [f32; 3], wz: [f32; 3], y: f32) -> Option<(f32, [f32; 2])> {
    let mut h = 0.0;
    let mut slope = [0.0; 2];
    let derivative = |w: [f32; 3]| {
        let t = w[2] - w[0];
        [t - 0.5, -2.0 * t, t + 0.5]
    };
    let (dx, dz) = (derivative(wx), derivative(wz));
    for (j, b) in wz.into_iter().enumerate() {
        for (i, a) in wx.into_iter().enumerate() {
            let y0 = filtered(raw, 6 + j * 5 + i, 5);
            if y0 == MISSING {
                return None;
            }
            h += a * b * y0;
            let dy = y0 - y;
            slope[0] += dx[i] * b * dy;
            slope[1] += a * dz[j] * dy;
        }
    }
    Some((h, slope))
}

/// Differentiate the same continuous spline used for contact, including between metre knots.
pub(super) fn surveyed([x, y, z]: [i32; 3], fx: f32, fz: f32, laid: Kind) -> Option<Graded> {
    STATE.with(|s| state_with_ref(&s.packs, |packs| {
        let p = pick(packs, x, z, 1)?;
        if p.gstep != STEP { return None; }
        let plain = laid & !kinds::FINE;
        let side = p.upper_side(x, z);
        let coping = plain == COPING && p.coping(x, z, side);
        let walk = plain == PAVING || coping;
        let ground = !walk && kinds::material(plain) != kinds::ASPHALT;
        let gh = p.ground_height(x, z);
        let g = (gh + 0.5).floor() as i32;
        let kerb = if plain == PAVING { p.curb(x, z, gh, g).0 } else { 0 };
        if g + kerb != y {
            return None;
        }
        if (walk || ground) && (p.cell(x, z).is_some_and(|i| p.tread(i)) || super::query::top(x, z) != plain) {
            return None;
        }
        if ground {
            let (heroes, hero_n) = super::query::heroes_at(x, z, 1);
            if super::query::tread_ground(&heroes[..hero_n as usize]).is_some() {
                return None;
            }
        }
        let ((cx, tx), (cz, tz)) = (nearest_knot(x, fx), nearest_knot(z, fz));
        let (wx, wz) = (weights(tx), weights(tz));
        let raw = knots_round(packs, p, cx, cz, side > 0);
        if walk || ground {
            // The fitted plane continues *under* a steep bank. A step,
            // apron or terrace may sit on uncut ground above it. Check
            // the centre of the actual column, just as roadHit does.
            // Never clamp the continuous result at a rounding boundary.
            let (u, v) = ((x - cx) as f32 * 0.1, (z - cz) as f32 * 0.1);
            let (center, _) = walk_quad(&raw, u, v);
            let course = if coping { gh } else { gh + 1. };
            if (center - course).abs() > 0.501 {
                return None;
            }
        }
        let (mut h, mut slope) = fit(&raw, wx, wz, y as f32)?;
        if walk || ground {
            limit_walk(&raw, wx[2] - wx[0], wz[2] - wz[0], &mut h, &mut slope);
            if walk {
                h += if coping { 1. } else { p.curb_rise(x, z, fx, fz) };
            }
        }
        let grade2 = slope[0] * slope[0] + slope[1] * slope[1];
        if ground && grade2 >= 26.0 {
            return None;
        }
        (walk || (h - (y + 1) as f32).abs() <= 1.0).then_some((h, runoff(grade2), slope))
    }))
}

#[derive(Default)]
pub(super) struct Lines {
    // Only the page requests the nearby crosswalk ends. They never enter
    // the tyre contact bins or the work budget for asphalt relief.
    pub(super) crossings: Vec<[i32; 4]>,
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

pub fn field_words() -> usize {
    FIELD.with_borrow(|v| v.len())
}

impl Lines {
    pub(super) fn bytes(&self) -> usize {
        self.crossings.capacity() * 16 + self.segments.capacity() * std::mem::size_of::<Segment>()
            + self.bins.capacity() * std::mem::size_of::<([i32; 2], Vec<u32>)>()
            + self.bins.values().map(|v| v.capacity() * 4).sum::<usize>()
    }

    /// File the original MARK segments in 25.6 m squares. Cap the expansion
    /// before allocating, including malformed files with enormous diagonals.
    #[cfg(test)]
    fn read(words: &[i32]) -> Option<Self> {
        Self::index(words, false).ok()
    }

    pub(super) fn index(words: &[i32], surface_only: bool) -> Result<Self, MarkError> {
        use MarkError::Invalid;
        let mut lines = Self::default();
        let mut budget = if surface_only { FINISH_REFS } else { 2_000_000usize };
        for s in words.as_chunks::<5>().0 {
            // The page needs crossing ends, profiles, drainage and shoe sounds.
            // Sector workers keep coverage alone. Movers take every style.
            if surface_only && (s[4] & 15) < 13 {
                if matches!(s[4] & 15, 4 | 5) {
                    if lines.crossings.len() >= FINISH_REFS { return Err(MarkError::Budget); }
                    lines.crossings.try_reserve(1)?;
                    lines.crossings.push([s[0], s[1], s[2], s[3]]);
                }
                continue;
            }
            let (x, z, ex, ez) = (s[0], s[1], s[2], s[3]);
            let (dx, dz) = (ex.checked_sub(x).ok_or(Invalid)? as f32, ez.checked_sub(z).ok_or(Invalid)? as f32);
            let len = (dx * dx + dz * dz).sqrt();
            if len < 0.5 {
                continue;
            }
            let (x0, x1) = (
                x.min(ex).checked_sub(24).ok_or(Invalid)? >> 8,
                x.max(ex).checked_add(24).ok_or(Invalid)? >> 8,
            );
            let (z0, z1) = (
                z.min(ez).checked_sub(24).ok_or(Invalid)? >> 8,
                z.max(ez).checked_add(24).ok_or(Invalid)? >> 8,
            );
            let bins = ((x1 - x0 + 1) as usize)
                .checked_mul((z1 - z0 + 1) as usize)
                .ok_or(Invalid)?;
            budget = budget.checked_sub(bins).ok_or(if surface_only {
                MarkError::Budget
            } else {
                Invalid
            })?;
            let id = lines.segments.len() as u32;
            lines.segments.try_reserve(1)?;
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
                    lines.bins.try_reserve(1)?;
                    let bin = lines.bins.entry([i, j]).or_default();
                    bin.try_reserve(1)?;
                    bin.push(id);
                }
            }
        }
        // A shared corner keeps the same landing when scrolling changes
        // the order in which the profile window visits its bins.
        lines.crossings.sort_unstable();
        Ok(lines)
    }

    /// Sample only non-empty bins, and only when the survey moves or
    /// changes. Shared with tyres, so a seam or rut has one physical profile.
    fn field_detail(&self, x0: i32, z0: i32, out: &mut Vec<f32>) {
        if self.bins.is_empty() {
            return;
        }
        // A budget miss is final for this survey. Discard every partial
        // row so moving the camera can never reveal a half-painted patch.
        let mut remaining = FINISH_WORK;
        let mut charge = |work: usize, out: &mut Vec<f32>| {
            if work > remaining {
                out.truncate(START + 1);
                out[START] = 0.0;
                return false;
            }
            remaining -= work;
            true
        };
        for bz in (z0 >> 8)..=((z0 + 799) >> 8) {
            for bx in (x0 >> 8)..=((x0 + 799) >> 8) {
                let Some(ids) = self.bins.get(&[bx, bz]) else {
                    continue;
                };
                if !charge(ids.len(), out) {
                    return;
                }
                if !ids
                    .iter()
                    .any(|&id| self.segments[id as usize].style & 15 >= 13)
                {
                    continue;
                }
                if out.len() == START + 1 {
                    if out.try_reserve_exact(DETAIL * DETAIL).is_err() {
                        // 0 is a complete field with no detail in this area.
                        // A negative flag leaves the base survey usable and
                        // asks the frame loop to try the detail again.
                        out[START] = -1.0;
                        return;
                    }
                    out.resize(START + 1 + DETAIL * DETAIL, 0.0);
                    out[START] = DETAIL as f32;
                }
                let range = |b: i32, origin: i32| {
                    let at = |bin: i32| {
                        (((bin * 256 - origin) * 2 + 4) / 5).clamp(0, DETAIL as i32) as usize
                    };
                    at(b)..at(b + 1)
                };
                // Rasterise only the span of each feature on this row.
                // A 25.6 m bin contains at most 103 quarter-metre samples.
                let columns = range(bx, x0);
                let rows = range(bz, z0);
                if !charge(ids.len() * rows.len(), out) {
                    return;
                }
                for j in rows {
                    let mut row = [Finish::default(); 103];
                    let (mut first, mut end) = (columns.end, columns.start);
                    for &id in ids {
                        let s = &self.segments[id as usize];
                        let kind = s.style & 15;
                        if kind < 13 {
                            continue;
                        }
                        let payload = s.style >> 24;
                        let ceiling = (s.style >> 8) & 0xffff;
                        let dx = (x0 - s.x) as f32;
                        let dz = (z0 - s.z) as f32 + j as f32 * 2.5;
                        let (radius, margin) = match kind {
                            13 => (11.3, 0.0),
                            14 => (payload.min(20) as f32 + 1.7, 1.7),
                            _ => (12.0, 12.0),
                        };
                        // Intersect the two oriented strips with the scan line.
                        let mut lo = columns.start as f32 * 2.5;
                        let mut hi = columns.end as f32 * 2.5;
                        let mut clip = |u: f32, offset: f32, a: f32, b: f32| {
                            if u == 0.0 {
                                if offset < a || offset > b {
                                    hi = -1.0;
                                }
                            } else {
                                let l = (a - offset) / u - dx;
                                let r = (b - offset) / u - dx;
                                lo = lo.max(l.min(r));
                                hi = hi.min(l.max(r));
                            }
                        };
                        clip(s.ux, dz * s.uz, -margin, s.len + margin);
                        clip(s.uz, -dz * s.ux, -radius, radius);
                        if lo > hi {
                            continue;
                        }
                        let start = columns.start.max((lo * 0.4).floor() as usize);
                        let stop = columns.end.min((hi * 0.4).ceil() as usize + 1);
                        if !charge(stop.saturating_sub(start), out) {
                            return;
                        }
                        first = first.min(start);
                        end = end.max(stop);
                        for i in start..stop {
                            if ceiling != 0 {
                                let top = out[2 + (24 + (j + 2) / 4) * SIDE + 24 + (i + 2) / 4];
                                if top >= ceiling as f32 - 6.0 {
                                    continue;
                                }
                            }
                            let x = dx + i as f32 * 2.5;
                            row[i - columns.start].sample(
                                kind,
                                payload,
                                x * s.ux + dz * s.uz,
                                (x * s.uz - dz * s.ux).abs(),
                                s.len,
                            );
                        }
                    }
                    for i in first..end {
                        let f = row[i - columns.start];
                        let lift = (f.lift() * 1000.0).round() as i32;
                        let water = (f.retention() * 1000.0).round() as i32;
                        out[START + 1 + j * DETAIL + i] =
                            ((lift & 255) | ((water & 1023) << 8)) as f32;
                    }
                }
            }
        }
    }
}

#[derive(Default, Clone, Copy)]
pub struct Contact {
    pub paint: f32,
    pub steel: f32,
    pub stud: f32,
    coating: f32,
    finish: Finish,
}

/// Permanent changes to the wearing course, in 10 cm cells. Keep channels
/// separate so overlapping records give the same result in either order.
#[derive(Default, Clone, Copy)]
struct Finish {
    rut: f32,
    patch: f32,
    seam: f32,
    iron: f32,
    drain: f32,
}

impl Finish {
    fn lift(self) -> f32 {
        let asphalt =
            -0.064 * self.rut * (1.0 - self.patch) + 0.018 * self.patch + 0.060 * self.seam;
        asphalt * (1.0 - self.iron) - 0.11 * self.iron
    }

    fn retention(self) -> f32 {
        0.14 * self.rut * (1.0 - self.patch) - 0.045 * self.patch + 0.08 * self.iron
            - 0.48 * self.drain
    }

    fn sample(&mut self, kind: u32, data: u32, along: f32, across: f32, length: f32) {
        let edge = along.min(length - along);
        match kind {
            13 => {
                // Shallow wheel paths, deepest on the poorest blocks. Run
                // out gradually at a stop line instead of a vertical step.
                let wear = 1.0 - data.min(100) as f32 * 0.01;
                let q = (across - 8.0) / 3.2;
                let track = (1.0 - q * q).max(0.0);
                self.rut = self
                    .rut
                    .max(wear * track * track * (edge / 10.0).clamp(0.0, 1.0));
            }
            14 => {
                let inside = edge.min(data.min(20) as f32 - across);
                self.patch = self.patch.max((0.5 + inside / 1.6).clamp(0.0, 1.0));
                self.seam = self.seam.max((1.0 - inside.abs() * 0.62).max(0.0));
            }
            15 => {
                let center = along - 0.5 * length;
                let radius = (across * across + center * center).sqrt();
                let inside = if data == 1 {
                    self.drain = self.drain.max((1.0 - radius / 12.0).clamp(0.0, 1.0));
                    edge.min(2.5 - across)
                } else {
                    3.5 - radius
                };
                self.iron = self.iron.max((0.5 + inside / 1.6).clamp(0.0, 1.0));
            }
            _ => {}
        }
    }
}

impl Contact {
    pub fn on_iron(self) -> bool {
        self.finish.iron > 0.45
    }

    /// Compliant tyre deflection in cells, after averaging over the patch.
    pub fn lift(self) -> f32 {
        self.paint * 0.035
            + self.steel * 0.055
            + self.stud * 0.15
            + self.coating * 0.012
            + self.finish.lift()
    }

    pub fn grip(self, wet: f32) -> f32 {
        let f = self.finish;
        1.0 - (self.paint * (0.12 + 0.36 * wet))
            .max(self.steel * (0.32 + 0.44 * wet))
            .max(self.stud * 0.24)
            .max(self.coating * (0.025 + 0.105 * wet))
            .max(f.iron * (0.24 + 0.49 * wet))
            .max(f.seam * (0.06 + 0.21 * wet))
            .max(f.rut * (1.0 - f.patch) * (0.025 + 0.15 * wet))
    }

    pub fn pooling(self, cell: [i32; 3], fx: f32, fz: f32, wet: f32, runoff: f32) -> f32 {
        let [x, y, z] = cell;
        puddle(world_source::origin().local_to_pack(x, y, z), fx, fz, wet, self.finish.retention() + runoff)
    }
}

// Fraction of a 16 cm patch across a band with given half-width.
fn band(d: f32, radius: f32) -> f32 {
    ((radius + 0.8 - d.abs()).clamp(0.0, 1.6).min(2.0 * radius)) / 1.6
}

/// Surveyed top cell before edits, for the support check between wheel hits.
pub fn original(x: i32, z: i32) -> Option<i32> {
    let origin = world_source::origin();
    let [x, _, z] = origin.local_to_pack(x, 0, z);
    STATE.with(|s| state_with_ref(&s.packs, |packs| {
        pick(packs, x, z, 1)
            .filter(|p| p.gstep == STEP)
            .map(|p| p.ground(x, z) - origin.origin_cells[1])
    }))
}

// From markStencil in the actual drawing shader. The 48x48 masks cover
// a 2.4 m width and the symbol's full length, averaging a 16 cm tyre.
// Regenerate with node engine/test/wgsl-dawn-check.mjs --bake-road-stencils.
fn stencil(code: u32, side: f32, t: f32, length: f32) -> f32 {
    const INK: &[u8; 7 * 48 * 48] = include_bytes!("road-stencils.bin");
    if !(1..=7).contains(&code) || side.abs() >= 12.0 || t < 0.0 || t >= length {
        return 0.0;
    }
    let x = (side * 2.0 + 23.5).clamp(0.0, 47.0);
    let y = (t * (48.0 / length) - 0.5).clamp(0.0, 47.0);
    let j = y as usize;
    let i = x as usize;
    let row = |v: usize| {
        let at = ((code - 1) as usize * 48 + v) * 48;
        let a = INK[at + i] as f32;
        a + (x - i as f32) * (INK[at + (i + 1).min(47)] as f32 - a)
    };
    let a = row(j);
    (a + (y - j as f32) * (row((j + 1).min(47)) - a)) / 255.0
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
        let kind = self.style & 15;
        if kind >= 13 {
            if d <= 22.0 && t >= -12.0 && t <= self.len + 12.0 {
                line.finish.sample(kind, self.style >> 24, t, d, self.len);
            }
            return;
        }
        if d > 16.8 || t < -0.8 || t > self.len + 0.8 {
            return;
        }
        let ends = band(t - self.len * 0.5, self.len * 0.5);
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
            // Textured transit and cycle surfacing retains more wet grip
            // than thermoplastic white stop bars. Gaps are bare asphalt.
            8..=10 => {
                let duty = if kind == 10 {
                    band((t + 7.5).rem_euclid(30.0) - 15.0, 7.5)
                } else {
                    1.0
                };
                line.coating = line
                    .coating
                    .max(ends * duty * band(d, if kind == 8 { 16.0 } else { 8.5 }));
                0.0
            }
            11 => ends * band(d, 2.5),
            12 => stencil(self.style >> 24, dz * self.ux - dx * self.uz, t, self.len),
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
    // What is laid in a street is not on a bridge over it.
    if original(x, z).is_some_and(|street| y > street + 1) {
        return c;
    }
    let origin = world_source::origin();
    let [x, y, z] = origin.local_to_pack(x, y, z);
    STATE.with(|s| state_with_ref(&s.marks, |m| {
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
            if sample.lift() == 0.0 && sample.finish.drain == 0.0 && sample.finish.patch == 0.0 {
                continue;
            }
            if (checked.0, checked.1) != (cx, cz) {
                let [lx, _, lz] = origin.pack_to_local(cx, y, cz);
                checked = (cx, cz, supported(lx, lz));
            }
            if checked.2 {
                c.paint += sample.paint * scale;
                c.steel += sample.steel * scale;
                c.stud += sample.stud * scale;
                c.coating += sample.coating * scale;
                c.finish.rut += sample.finish.rut * scale;
                c.finish.patch += sample.finish.patch * scale;
                c.finish.seam += sample.finish.seam * scale;
                c.finish.iron += sample.finish.iron * scale;
                c.finish.drain += sample.finish.drain * scale;
            }
        }
    }));
    c
}

// The same world-locked puddle field as march-trace.ts, sampled at each tyre.
// Reduce coordinates before converting them to float, as the GPU does.
fn puddle([x, _, z]: [i32; 3], fx: f32, fz: f32, wet: f32, bias: f32) -> f32 {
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
    let f = noise(23) * 0.68 + noise(71) * 0.32 + bias;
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
        STATE.with(|s| state_with_mut(&s.marks, |marks| marks.lines = lines));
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
        STATE.with(|s| state_with_mut(&s.marks, |marks| marks.lines = lines));
        let end = contact([109, 20, 0], 0.1, 0.0, [10.0, 0.0]);
        let across = contact([153, 20, 256], 0.0, 0.0, [0.0, 10.0]);
        super::super::clear();
        assert!(end.paint > 0.0 && end.grip(1.0) < 1.0);
        assert!(across.paint > 0.0);
    }

    #[test]
    fn page_limits_bin_expansion_independently_of_the_full_worker_graph() {
        // A single diagonal, small on the wire, occupies over 4,096 bins.
        let records = [32, 32, 17000, 17000, 13];
        assert!(matches!(Lines::index(&records, true), Err(MarkError::Budget)));
        assert_eq!(Lines::read(&records).unwrap().segments.len(), 1);
    }

    #[test]
    fn dense_finish_uses_the_base_survey_and_recovers_away_from_the_overlap() {
        // Repeated repairs fit the index but would sample the same pixels
        // hundreds of times. Include a normal area in the same release.
        let mut records = [-300, 50, 300, 50, 14 | (20 << 24)].repeat(500);
        records.extend([2900, 50, 3100, 50, 13 | (31 << 24)]);
        let lines = Lines::index(&records, true).unwrap();
        STATE.with(|s| state_with_mut(&s.marks, |m| m.lines = lines));
        field(0, 0);
        FIELD.with_borrow(|out| {
            assert_eq!(out.len(), START + 1);
            assert_eq!(out[START], 0.0);
            assert_eq!(out[0], -640.0);
        });
        field(3000, 0);
        FIELD.with_borrow(|out| {
            assert_eq!(out[START], DETAIL as f32);
            assert!(out[START + 1..].iter().any(|&v| v != 0.0));
        });
        super::super::clear();
    }

    #[test]
    fn finish_field_matches_contact_across_bins_and_clears_on_departure() {
        // Near-axis, oblique, overlapping, negative and across bin boundaries.
        let records = [
            -500,
            -200,
            500,
            100,
            13 | (20 << 24),
            -11,
            -300,
            -11,
            320,
            14 | (7 << 24),
            -13,
            -50,
            -7,
            -50,
            15,
            -259,
            13,
            -249,
            13,
            15 | (1 << 24),
            88,
            120,
            288,
            120,
            8,
        ];
        let lines = Lines::index(&records, true).unwrap();
        assert_eq!(lines.segments.len(), 4);
        STATE.with(|s| state_with_mut(&s.marks, |m| m.lines = lines));
        field(0, 0);
        FIELD.with_borrow(|out| {
            assert_eq!(out[START], DETAIL as f32);
            let mut count = 0;
            for (i, &word) in out[START + 1..].iter().enumerate() {
                let axis = |j: usize| ((j * 5 / 2) as i32 - 400, (j % 2) as f32 * 0.5);
                let (x, fx) = axis(i % DETAIL);
                let (z, fz) = axis(i / DETAIL);
                let f = contact([x, 20, z], fx, fz, [0.0; 2]).finish;
                let h = word as i32 as i8 as f32 * 0.001;
                let retention = ((word as i32) << 14 >> 22) as f32 * 0.001;
                assert!((h - f.lift()).abs() <= 0.00051, "height at {x},{z}");
                assert!(
                    (retention - f.retention()).abs() <= 0.00051,
                    "wetness at {x},{z}"
                );
                count += (word != 0.0) as usize;
            }
            assert!(count > 1000);
        });
        field(3000, 3000);
        FIELD.with_borrow(|out| {
            assert_eq!(out.len(), START + 1);
            assert_eq!(out[START], 0.0);
        });
        super::super::clear();
    }

    #[test]
    fn ruts_collect_more_water_and_drains_and_slopes_disperse_it() {
        let mut rut = Contact::default();
        rut.finish.sample(13, 10, 30.0, 8.0, 120.0);
        let mut grate = Contact::default();
        grate.finish.sample(15, 1, 5.0, 0.0, 10.0);
        let total = |contact: Contact, rain, runoff| {
            (0..500)
                .map(|x| contact.pooling([x, 20, 90], 0.5, 0.5, rain, runoff))
                .sum::<f32>()
        };
        let plain = Contact::default();
        let wet = total(plain, 0.9, 0.0);
        assert!(total(rut, 0.9, 0.0) > wet);
        assert!(total(plain, 0.9, -0.18) < wet);
        assert!(total(grate, 0.9, 0.0) < wet);
        assert_eq!(total(rut, 0.0, 0.0), 0.0);
    }

    #[test]
    fn tread_follows_stencil_ink_in_travel_direction() {
        let lines =
            Lines::read(&[0, 100, 28, 100, 12 | 5 << 24, 100, 0, 100, 28, 12 | 5 << 24]).unwrap();
        STATE.with(|s| state_with_mut(&s.marks, |m| m.lines = lines));
        let at = |x, z| contact([x, 20, z], 0.0, 0.0, [0.0; 2]);
        assert!(at(10, 100).paint > 0.8);
        assert_eq!(at(10, 103).paint, 0.0);
        assert!(at(18, 103).paint > 0.8);
        assert_eq!(at(18, 103).grip(1.0), at(97, 18).grip(1.0));
        assert_eq!(stencil(8, 0.0, 12.0, 24.0), 0.0);
        super::super::clear();
    }

    #[test]
    fn giant_mark_rejected_before_bin_expansion() {
        assert!(Lines::read(&[0, 0, 2000000, 2000000, 1]).is_none());
        assert!(Lines::read(&[i32::MIN, 1, 0, 1, 2]).is_none());
    }

    #[test]
    fn lot_standing_height_follows_drawn_surface_and_rejects_cuts_and_steps() {
        use super::super::{GRASS_HERE, NONE, PAVEMENT, ROAD, STEPS, YARD, ground, load};
        super::super::clear();
        let (gw, tw) = (65i32, 128i32);
        let mut raw: Vec<u8> = Vec::new();
        for v in [0x3159_4142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0] {
            raw.extend(v.to_le_bytes());
        }
        // Diagonal 10% x + 10% z slope (14.1% grade, under apply_steep_slope's 19% turf cutoff).
        for j in 0..gw {
            for i in 0..gw {
                raw.extend(((100 + i + j) as i16).to_le_bytes());
            }
        }
        for _ in 0..tw * tw {
            raw.extend(NONE.to_le_bytes());
        }
        // Bands along z (5 cells/sample): road, pavement, yard concrete, earth, grass, steps.
        for j in 0..tw {
            let cls = match j {
                0..20 => ROAD,
                20..30 => PAVEMENT,
                30..55 => YARD,
                55..80 => 3,
                80..95 => GRASS_HERE,
                _ => PAVEMENT | STEPS,
            };
            raw.extend(std::iter::repeat_n(cls, tw as usize));
        }
        raw.extend(std::iter::repeat_n(kinds::grey(8), (tw * tw) as usize));
        STATE.with(|s| state_with_mut(&s.room, |b| *b = raw));
        assert_eq!(load(), 1);

        // GPU field knots must agree with standing height on a sloping concrete lot.
        field(200, 200);
        let gpu_fit = |x: i32, z: i32, fx: f32, fz: f32| -> f32 {
            FIELD.with_borrow(|out| {
                let (x0, z0) = (out[0], out[1]);
                let p = [(x as f32 + fx - 0.5 - x0) * 0.1, (z as f32 + fz - 0.5 - z0) * 0.1];
                let i0 = (p[0] + 0.5).floor() as i32;
                let j0 = (p[1] + 0.5).floor() as i32;
                let wx = weights(p[0] - i0 as f32);
                let wz = weights(p[1] - j0 as f32);
                let mut h = 0.0;
                for (dj, b) in wz.into_iter().enumerate() {
                    for (di, a) in wx.into_iter().enumerate() {
                        let k = 2 + AREA + ((j0 + dj as i32 - 1) as usize * SIDE + (i0 + di as i32 - 1) as usize);
                        h += a * b * out[k];
                    }
                }
                h
            })
        };

        let yard_kind = kinds::kind(kinds::CONCRETE, kinds::grey(8));
        for x in 120..220 {
            let z = 190; // j = 38: YARD band, well behind pavement
            let y = ground(x, z);
            let (fx, fz) = (0.7, 0.25);
            let (h, runoff) = profile_on(yard_kind, [x, y, z], fx, fz).expect("yard lot smoothed");
            let drawn = gpu_fit(x, z, fx, fz);
            let plane = 101.0 + (x as f32 + fx - 0.5) * 0.1 + (z as f32 + fz - 0.5) * 0.1;
            assert!((h - drawn).abs() < 0.001, "x={x}: stand={h} drawn={drawn}");
            assert!((h - plane).abs() < 0.001, "x={x}: stand={h} plane={plane}");
            assert!(runoff < 0.0, "sloped yard should have runoff");

            // Dug hole and raised block are untouched.
            assert!(profile_on(yard_kind, [x, y - 1, z], fx, fz).is_none(), "dug hole");
            assert!(profile_on(yard_kind, [x, y + 1, z], fx, fz).is_none(), "built block");
            // Edited or non-surveyed materials on the same cell are untouched.
            for wrong in [
                yard_kind | kinds::RUBBLE,
                yard_kind | kinds::POLISHED,
                yard_kind | kinds::CHARGED,
                PAVING,
                kinds::kind(kinds::WOOD, kinds::OWN),
            ] {
                assert!(profile_on(wrong, [x, y, z], fx, fz).is_none(), "wrong kind {wrong}");
            }
        }

        // Earth lots follow the same surveyed fit; grass and steps stay raw.
        for (z, laid, expect) in [
            (320, kinds::kind(kinds::EARTH, kinds::OWN), true),
            (430, kinds::kind(kinds::GRASS, kinds::OWN), false),
            (510, PAVING, false),
        ] {
            let x = 180;
            let y = ground(x, z);
            let res = profile_on(laid, [x, y, z], 0.5, 0.5);
            assert_eq!(res.is_some(), expect, "z={z} laid={laid}");
            if let Some((h, _)) = res {
                assert!((h - gpu_fit(x, z, 0.5, 0.5)).abs() < 0.001);
            }
        }

        // Origin shift keeps standing height aligned in local coordinates.
        let (x, z) = (180, 190);
        let y = ground(x, z);
        let base = profile_on(yard_kind, [x, y, z], 0.3, 0.8).unwrap().0;
        world_source::set_origin(64, 32, 128);
        let moved = profile_on(yard_kind, [x - 64, y - 32, z - 128], 0.3, 0.8);
        world_source::set_origin(0, 0, 0);
        assert_eq!(moved.unwrap().0 + 32.0, base);

        super::super::clear();
    }
}
