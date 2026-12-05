//! The crash displacement field (#584, proposal 3A, tuned in 3B and 3C): one vehicle's crushed shape as a 3D grid of
//! displacements at 10 cm body-cell spacing, built from its impact list and its wheel envelopes alone.
//!
//! Players share only the impacts (`point`, `inward`, `closing_speed`, `impulse` in the vehicle's own fine cells) and
//! the wheels come from the look every page has, never the grid: every page rebuilds the same grid from the same
//! lists with this one binary. Each impact, in order, acts on the shape the earlier ones left:
//!
//! * **Contact crush.** Everything in front of a plane `plane` fine cells behind the struck point, along `inward`, is
//!   pushed back onto that plane (keeping `RESIDUAL` of its thickness), so a face flattens the way a wall leaves it
//!   instead of rounding into a pillow. A second blow on the same spot sets its plane behind where the first left the
//!   skin, and raises the push along its direction to its own rather than adding to it, so impacts accumulate with no
//!   cap on how many and the crushed slab never folds through itself.
//! * **Contact core.** Round the blow's line the skin goes back at least `CORE_PUSH` of the crush depth, out to
//!   `CORE_LEN` of it behind the plane, so a struck corner goes in past the fascia beside it even when the page's point
//!   stands off a rounded corner (the workbench's corner blows land about 30 cm off the skin). Slab and core are
//!   narrow inboard of the struck point and feather wide outboard, round the corner and back along the side.
//! * **Pleats.** Behind the core the sheet folds out from the car's long axis and upward (never down): a crest and an
//!   inward valley, raised cosines 1.75 texels a half, so creases read across a fender and the hood without aliasing
//!   into spikes. Blows raise the pleats to their own height rather than stacking, and a soft cap keeps the rise under
//!   `RISE_CAP` body cells, well below the cowl.
//! * **Wheel and cabin clamps.** A last pass limits every texel's displacement to 0.8 of its distance from the
//!   survival box, less one texel diagonal; a tyre limits only the part towards it that way, and the rest to half
//!   again as much (soft limits, so they bend no crease of their own). The envelopes are convex and a point between
//!   texels takes a mix of texels at most that far beyond it, so no interpolated vertex reaches a tyre or the box
//!   either, and texels in them do not move at all.
//!
//! Then each texel gets a strain from the bending the field makes: the length of the vector Laplacian of the
//! displacement (how sharply the sheet turns over one body cell), plus a little of the volume squeeze, or the contact
//! patch's scrape where a hard blow struck, faded out where the texel itself barely moved, clamped to `0..1`. A
//! uniformly crushed face or a slab of air pushed back whole bends nowhere, so it reads near zero; skin a clamp holds
//! still and the still foot of a fold read nothing; fold crests, valleys, the crush rim and the struck patch carry it.
//! The page reads `(dx, dy, dz, strain)` as `rgba16float`, x fastest, then y, then z (`writeTexture`'s order),
//! displacement in the vehicle's fine cells.

use crate::bodies::{crush_cells, impact_severity};
use std::cell::RefCell;

/// Floats in one impact record: point xyz, inward xyz (any length but zero), closing speed, impulse.
pub const IMPACT_FLOATS: usize = 8;
/// Most impacts one build reads. A car hit more often than this has long been a wreck.
pub const MAX_IMPACTS: usize = 1024;
/// Most texels one grid holds (16 MB packed); a car is about 20 000.
pub const MAX_TEXELS: usize = 1 << 21;
/// Share of the crushed slab's thickness that survives the crush. Above zero so the map stays invertible.
pub const RESIDUAL: f32 = 0.3;
/// Floats in one wheel record: centre xyz, radius, half width, lateral axis (0, 1 or 2).
pub const WHEEL_FLOATS: usize = 6;
/// Most wheel envelopes one build reads.
pub const MAX_WHEELS: usize = 16;
/// Highest the buckle lifts the sheet, in body cells (12 cm): a popped hood corner, not a tent up to the windscreen.
pub const RISE_CAP: f32 = 1.2;
/// The crushed slab's full and zero widths, as shares of the footprint's reach: narrow inboard of the struck point, so a
/// wall half a metre in from a struck corner leaves the fascia there nearly whole; 3B's wide feather outboard of it.
const SLAB_IN: (f32, f32) = (0.1, 0.45);
const SLAB_OUT: (f32, f32) = (0.5, 1.0);
/// The contact core the same way: flat out to the first share, gone by the second. In it the skin goes back `CORE_PUSH`
/// of the crush depth more than the slab round it, letting go over `CORE_LEN` of the crush depth (and a bit) behind the
/// plane.
const CORE_IN: (f32, f32) = (0.12, 0.4);
const CORE_OUT: (f32, f32) = (0.2, 0.7);
/// Across-car distance, as a share of the reach, over which those profiles turn from outboard to inboard.
const INBOARD_BLEND: f32 = 0.5;
const CORE_PUSH: f32 = 0.6;
const CORE_LEN: f32 = 1.0;
/// The pleats behind the core, nearest first: a crest out, a valley in. Two fit between a nose and its wheel arch on a
/// 10 cm grid; a third would alias into a row of spikes.
const FOLD_TRAIN: [f32; 2] = [1.0, -0.6];
/// The pleats' height, as a share of the crush depth (their slope, not their height, is what reads in the paint).
const FOLD_AMP: f32 = 0.32;
/// Strain the contact patch reads at full scrape: over the bare-steel threshold, so the struck face shows its scrape.
const CONTACT_STRAIN: f32 = 0.85;
/// Body cells over which the sheet's turn is read as strain: a fold crest reads as bare steel, the crush rim as a
/// crease, a flat crushed face as nothing.
const BEND_LENGTH: f32 = 0.8;
/// How much of the volume squeeze still reads as strain (a flat crushed face stays under the wrinkle threshold).
const SQUEEZE_WEIGHT: f32 = 0.05;
/// Fine cells a texel must move before it shows strain, and by when it shows all of it.
const MOVED_FROM: f32 = 0.4;
const MOVED_FULL: f32 = 1.6;
const SQRT3: f32 = 1.732_050_8;
const PI: f32 = std::f32::consts::PI;

/// One recorded blow, in the vehicle's fine cells.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Impact {
    pub point: [f32; 3],
    /// Into the body, not necessarily unit length.
    pub inward: [f32; 3],
    /// Cells a second.
    pub closing_speed: f32,
    pub impulse: f32,
}

impl Impact {
    /// One record as the page writes it (`deform.ts` `CRASH_IMPACT_LANES`); `abi_check.rs` measures these lanes.
    pub fn read(r: &[f32; IMPACT_FLOATS]) -> Impact {
        Impact { point: [r[0], r[1], r[2]], inward: [r[3], r[4], r[5]], closing_speed: r[6], impulse: r[7] }
    }
}

/// One wheel's envelope, a cylinder round its lateral axis in the vehicle's fine cells, tyre and clearance included.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Wheel {
    pub centre: [f32; 3],
    pub radius: f32,
    pub half_width: f32,
    /// The axle's axis, 0 (x), 1 (y) or 2 (z).
    pub axis: usize,
}

impl Wheel {
    /// One record as the page writes it (`deform.ts` `CRASH_WHEEL_LANES`); `abi_check.rs` measures these lanes. None
    /// when it is not a wheel.
    pub fn read(r: &[f32; WHEEL_FLOATS]) -> Option<Wheel> {
        let axis = r[5];
        let ok = r.iter().all(|v| v.is_finite()) && r[3] > 0.0 && r[4] > 0.0 && r[3] < 4096.0 && r[4] < 4096.0
            && (axis == 0.0 || axis == 1.0 || axis == 2.0);
        ok.then(|| Wheel { centre: [r[0], r[1], r[2]], radius: r[3], half_width: r[4], axis: axis as usize })
    }
    /// Distance from `p` to the envelope (0 inside) and the unit direction away from it (zero inside).
    fn away(&self, p: [f32; 3]) -> (f32, [f32; 3]) {
        let a = self.axis;
        let along = p[a] - self.centre[a];
        let mut radial = [p[0] - self.centre[0], p[1] - self.centre[1], p[2] - self.centre[2]];
        radial[a] = 0.0;
        let rho = dot(radial, radial).sqrt();
        let out_r = (rho - self.radius).max(0.0);
        let out_a = (along.abs() - self.half_width).max(0.0);
        let g = (out_r * out_r + out_a * out_a).sqrt();
        if g <= 0.0 {
            return (0.0, [0.0; 3]);
        }
        let mut dir = if rho > 1e-6 { radial.map(|v| v * out_r / (rho * g)) } else { [0.0; 3] };
        dir[a] = along.signum() * out_a / g;
        (g, dir)
    }
}

/// What the grid covers.
#[derive(Clone, Debug, PartialEq)]
pub struct Spec {
    /// The vehicle's extent in 10 cm body cells.
    pub body: [u32; 3],
    /// Fine cells to one body cell (4 for a 2.5 cm exterior).
    pub per: f32,
    /// The survival box, fine cells.
    pub cabin_min: [f32; 3],
    pub cabin_max: [f32; 3],
    /// The tyres the crushed skin must keep clear of.
    pub wheels: Vec<Wheel>,
    /// Half the texels on each axis (a phone).
    pub half_res: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reject {
    Size,
    Per,
    Cabin,
    TooMany,
    BadImpact,
    BadWheel,
}

/// A built field. Reused between builds: its buffers only grow.
#[derive(Default)]
pub struct Field {
    pub dims: [usize; 3],
    /// Fine cells between texel centres.
    pub step: f32,
    pub disp: Vec<[f32; 3]>,
    pub strain: Vec<f32>,
    /// How hard each texel was scraped by a contact patch, 0..1.
    pub contact: Vec<f32>,
    /// `(dx, dy, dz, strain)` as IEEE half floats, four per texel.
    pub packed: Vec<u16>,
}

fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn finite3(a: [f32; 3]) -> bool {
    a.iter().all(|v| v.is_finite())
}
/// Smoothstep of an already normalised `t`.
fn smooth(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}
/// A raised-cosine bump: 1 at `centre`, 0 with zero slope `half` either side. A rounded crest the trilinear grid
/// holds without aliasing into a row of peaks, and no kink where it ends.
fn bump(x: f32, centre: f32, half: f32) -> f32 {
    let t = (x - centre) / half;
    if t.abs() >= 1.0 { 0.0 } else { 0.5 + 0.5 * (PI * t).cos() }
}
/// `x` limited softly to `0..cap`: unchanged while small, never past `cap`, with no corner to crease the sheet.
fn soft_cap(x: f32, cap: f32) -> f32 {
    if x <= 0.0 || cap <= 0.0 { 0.0 } else { cap * (x / cap).tanh() }
}

/// `len` limited softly to `room`: untouched up to half of it, then eased onto it (C1, never past it), so no hard
/// knee reads as a crease ringing the tyre or the cabin.
fn ease(len: f32, room: f32) -> f32 {
    if len <= 0.5 * room { len } else if room > 0.0 { room * (0.5 + 0.5 * ((len / room - 0.5) * 2.0).tanh()) } else { 0.0 }
}

impl Field {
    pub fn index(&self, x: usize, y: usize, z: usize) -> usize {
        (z * self.dims[1] + y) * self.dims[0] + x
    }
    /// Texel `i`'s centre on one axis, fine cells.
    fn centre(&self, i: usize) -> f32 {
        (i as f32 + 0.5) * self.step
    }

    /// Trilinear displacement at a fine-cell point, clamped to the grid as the page's sampler does.
    pub fn sample(&self, p: [f32; 3]) -> [f32; 3] {
        let mut i0 = [0usize; 3];
        let mut i1 = [0usize; 3];
        let mut f = [0f32; 3];
        for a in 0..3 {
            let top = (self.dims[a] - 1) as f32;
            let q = (p[a] / self.step - 0.5).clamp(0.0, top);
            let fl = q.floor();
            i0[a] = fl as usize;
            i1[a] = (i0[a] + 1).min(self.dims[a] - 1);
            f[a] = q - fl;
        }
        let mut out = [0f32; 3];
        for corner in 0..8 {
            let (cx, cy, cz) = (corner & 1, (corner >> 1) & 1, (corner >> 2) & 1);
            let w = (if cx == 1 { f[0] } else { 1.0 - f[0] })
                * (if cy == 1 { f[1] } else { 1.0 - f[1] })
                * (if cz == 1 { f[2] } else { 1.0 - f[2] });
            if w == 0.0 {
                continue;
            }
            let u = self.disp[self.index(
                if cx == 1 { i1[0] } else { i0[0] },
                if cy == 1 { i1[1] } else { i0[1] },
                if cz == 1 { i1[2] } else { i0[2] },
            )];
            for a in 0..3 {
                out[a] += w * u[a];
            }
        }
        out
    }

    /// Builds the field. Rejected input leaves the previous field as it was.
    pub fn build(&mut self, spec: &Spec, impacts: &[Impact]) -> Result<usize, Reject> {
        if spec.body.iter().any(|&n| n == 0 || n > 4096) {
            return Err(Reject::Size);
        }
        if !spec.per.is_finite() || spec.per <= 0.0 || spec.per > 64.0 {
            return Err(Reject::Per);
        }
        if !finite3(spec.cabin_min) || !finite3(spec.cabin_max) || (0..3).any(|a| spec.cabin_min[a] > spec.cabin_max[a]) {
            return Err(Reject::Cabin);
        }
        if impacts.len() > MAX_IMPACTS || spec.wheels.len() > MAX_WHEELS {
            return Err(Reject::TooMany);
        }
        for w in &spec.wheels {
            if !finite3(w.centre) || !(w.radius > 0.0) || !(w.half_width > 0.0) || w.axis > 2 {
                return Err(Reject::BadWheel);
            }
        }
        for hit in impacts {
            let len2 = dot(hit.inward, hit.inward);
            if !finite3(hit.point) || !finite3(hit.inward) || !len2.is_finite() || len2 < 1e-12
                || !hit.closing_speed.is_finite() || !hit.impulse.is_finite() || hit.impulse < 0.0
            {
                return Err(Reject::BadImpact);
            }
        }
        let shrink = if spec.half_res { 2 } else { 1 };
        let dims = spec.body.map(|n| (n as usize).div_ceil(shrink));
        let n = dims[0] * dims[1] * dims[2];
        if n > MAX_TEXELS {
            return Err(Reject::Size);
        }
        self.dims = dims;
        self.step = spec.per * shrink as f32;
        self.disp.clear();
        self.disp.resize(n, [0.0; 3]);
        self.contact.clear();
        self.contact.resize(n, 0.0);
        let size = spec.body.map(|b| b as f32 * spec.per);
        for hit in impacts {
            self.apply(hit, size, spec.per);
        }
        self.cap_rise(RISE_CAP * spec.per);
        self.clamp_clear(spec);
        self.measure_strain(spec.per);
        self.pack();
        Ok(n)
    }

    fn apply(&mut self, hit: &Impact, size: [f32; 3], per: f32) {
        let inv = 1.0 / dot(hit.inward, hit.inward).sqrt();
        let d = hit.inward.map(|v| v * inv);
        let severity = impact_severity(hit.closing_speed, hit.impulse);
        // deform.ts `crushDepthForImpact`, in fine cells, and its dent radius as the contact footprint.
        let depth = crush_cells(hit.closing_speed, hit.impulse) * per;
        let reach = ((2.5 + 10.5 * severity.sqrt()) * per).min(0.45 * size[0].max(size[2]));
        // Start from where earlier blows left the skin here; never crush past half the car's least extent.
        let base = dot(self.sample(hit.point), d).max(0.0);
        let plane = (base + depth).min(0.55 * size[0].min(size[1]).min(size[2]));
        // The crush ramps in over half a body cell either side of the plane (C1), so the slab meets the fold without a
        // kink of its own.
        let ramp = 0.5 * per;
        // The contact core: flat out to `core_flat`, gone by `core_edge`. Whatever lies in it, up to `core_len` behind
        // the plane, goes back `core_push` more than the slab round it, so the struck corner intrudes past the fascia
        // beside it, even where the page's point stands off a rounded corner and the plane alone misses the skin.
        let core_push = CORE_PUSH * depth;
        let core_len = CORE_LEN * depth;
        let core_fade = (2.0 * per).max(2.5 * core_push);
        // Short pleats behind the core, three texels a pleat on any grid: an outward crest, then an inward valley, each a
        // raised cosine meeting the next with zero slope.
        let crest_half = (1.75 * self.step).max(0.4 * depth);
        let fold_end = 2.0 * crest_half * FOLD_TRAIN.len() as f32;
        let amp = FOLD_AMP * depth;
        let up = [0.0, 1.0, 0.0];
        let up_d = dot(up, d);
        let mut up_perp = [up[0] - up_d * d[0], up[1] - up_d * d[1], up[2] - up_d * d[2]];
        let up_len = dot(up_perp, up_perp).sqrt();
        up_perp = if up_len > 1e-3 { up_perp.map(|v| v / up_len) } else { [0.0; 3] };
        let middle = size.map(|s| 0.5 * s);
        // How hard the contact scraped the paint: none for a knock, all of it for a real crash.
        let scrape = smooth((severity - 0.2) / 0.5);

        // The slab's push peaks on the struck axis and falls off smoothly to nothing at the footprint's edge (the fascia
        // half a metre away keeps most of its shape); the fold fades over a wider band, so the crumple's edge along a
        // fender is a slope, not a wall.
        // Inboard of the struck point (towards the car's middle, across it) the slab and the core are narrow, so the
        // fascia beside a struck corner keeps its shape; outboard (round the corner and back along the side) they
        // feather wide, so the fender eases into the intact panel. A blow near the middle is the same both ways.
        let across = if size[0] < size[2] { 0 } else { 2 };
        let towards_middle = (middle[across] - hit.point[across]).signum();
        let off_centre = smooth(((hit.point[across] - middle[across]).abs() / (0.5 * size[across]) - 0.15) / 0.35);
        let (fold_in, fold_out) = (0.35 * reach, 1.1 * reach);
        // Only texels this blow can move: a box round the struck point holding its footprint, the crushed slab, the
        // core and the fold behind them (whatever sits in front of the plane lies outside the car).
        let extent = fold_out.max(SLAB_OUT.1 * reach).max(SLAB_IN.0 * reach + 1.5 * (1.0 - RESIDUAL) * (plane + ramp)) + plane + core_len + core_fade.max(fold_end) + ramp + self.step;
        let mut lo = [0usize; 3];
        let mut hi = [0usize; 3];
        for a in 0..3 {
            let from = ((hit.point[a] - extent) / self.step - 0.5).floor().max(0.0);
            let to = ((hit.point[a] + extent) / self.step + 0.5).ceil();
            lo[a] = (from as usize).min(self.dims[a]);
            hi[a] = if to < 0.0 { 0 } else { (to as usize).min(self.dims[a]) };
        }
        for z in lo[2]..hi[2] {
            let cz = self.centre(z);
            for y in lo[1]..hi[1] {
                let cy = self.centre(y);
                for x in lo[0]..hi[0] {
                    let idx = self.index(x, y, z);
                    let u = self.disp[idx];
                    let at = [self.centre(x), cy, cz];
                    let q = [at[0] - hit.point[0], at[1] - hit.point[1], at[2] - hit.point[2]];
                    let h = dot(q, d);
                    let r2 = dot(q, q) - h * h;
                    if r2 >= fold_out * fold_out {
                        continue;
                    }
                    let r = r2.max(0.0).sqrt();
                    let side = q[across] - h * d[across];
                    // Blended on how far inboard the texel sits, not on its bearing, so the profile turns no corner
                    // close to the axis.
                    let inboard = off_centre * smooth(0.5 + side * towards_middle / (INBOARD_BLEND * reach));
                    let mix = |o: (f32, f32), i: (f32, f32)| (reach * (o.0 + (i.0 - o.0) * inboard), reach * (o.1 + (i.1 - o.1) * inboard));
                    let (lat_in, lat_out) = mix(SLAB_OUT, SLAB_IN);
                    let (core_flat, core_edge) = mix(CORE_OUT, CORE_IN);
                    let core_flat = core_flat.max(per);
                    let core_edge = core_edge.max(core_flat + 2.0 * self.step);
                    let core = 1.0 - smooth((r - core_flat) / (core_edge - core_flat));
                    let mut moved = u;
                    let x_in = plane - h;
                    let mut push = 0.0;
                    if x_in > -ramp {
                        let reach_in = if x_in >= ramp { x_in } else { (x_in + ramp) * (x_in + ramp) / (4.0 * ramp) };
                        // The deeper in front of the plane, the further the slab moves, so the wider it feathers out
                        // sideways: never more than half a cell of push across a cell, or the grid folds over.
                        let band = (lat_out - lat_in).max(1.5 * (1.0 - RESIDUAL) * reach_in);
                        let lat = 1.0 - smooth((r - lat_in) / band);
                        push = reach_in * (1.0 - RESIDUAL) * lat;
                    }
                    // Full on the plane and in front of it, letting go smoothly behind it.
                    let gate = 1.0 - smooth((h - plane) / (core_len + core_fade));
                    if core > 0.0 && gate > 0.0 {
                        push = push.max(core_push * core * gate);
                        // The contact patch: the struck face and the skin just behind it, not the sheet the fold bends.
                        let patch = 1.0 - smooth((r - core_flat) / (core_flat + per));
                        let touch = scrape * patch * (1.0 - smooth((h - plane - 0.5 * core_len) / (0.5 * core_len)));
                        self.contact[idx] = self.contact[idx].max(touch);
                    }
                    if push > 0.0 {
                        // Raise the push along this blow to at least its own, never add to it: a spot crushed twice
                        // keeps RESIDUAL of its slab, not RESIDUAL squared, and the map stays one-to-one.
                        let more = (push - dot(u, d)).max(0.0);
                        for a in 0..3 {
                            moved[a] += more * d[a];
                        }
                    }
                    // The pleats start where the core's push begins to let go, on one plane across the footprint: a
                    // start that followed the core's edge, or one inside its fade, shears the grid until it folds over.
                    let behind = h - (plane + core_len);
                    if behind > 0.0 && behind < fold_end {
                        let mut profile = 0.0;
                        for (k, &w) in FOLD_TRAIN.iter().enumerate() {
                            profile += w * bump(behind, (2 * k + 1) as f32 * crest_half, crest_half);
                        }
                        let lat = 1.0 - smooth((r - fold_in) / (fold_out - fold_in));
                        // Out from the long axis through the middle of the car, leaning up, never down: a hood corner
                        // pops up and a fender bulges out, but a low bumper corner does not sag into a bib.
                        let o = [at[0] + u[0] - middle[0], at[1] + u[1] - middle[1], at[2] + u[2] - middle[2]];
                        let od = dot(o, d);
                        let mut out = [o[0] - od * d[0], (o[1] - od * d[1]).max(0.0), o[2] - od * d[2]];
                        let olen = dot(out, out).sqrt();
                        if olen > 1e-3 {
                            out = out.map(|v| v / olen);
                        }
                        let mut dir = [out[0] + 0.6 * up_perp[0], out[1] + 0.6 * up_perp[1], out[2] + 0.6 * up_perp[2]];
                        let dlen = dot(dir, dir).sqrt();
                        if dlen > 1e-3 {
                            dir = dir.map(|v| v / dlen);
                            let lift = amp * lat * profile;
                            let now = dot(moved, dir);
                            // A crest raises the sheet to its own height rather than stacking on an earlier one's, so
                            // three blows on a corner make one ridge, not a spike; a valley deepens only what is not
                            // already that low.
                            let more = if lift >= 0.0 { (lift - now).max(0.0) } else { (lift - now.min(0.0)).min(0.0) };
                            for a in 0..3 {
                                moved[a] += more * dir[a];
                            }
                        }
                    }
                    self.disp[idx] = moved;
                }
            }
        }
    }

    /// Softly limits every upward displacement to `cap` fine cells.
    fn cap_rise(&mut self, cap: f32) {
        for u in &mut self.disp {
            if u[1] > 0.0 {
                u[1] = soft_cap(u[1], cap);
            }
        }
    }

    /// Room a texel centred at `c` has to move: 0.8 of its distance from the survival box, less one texel diagonal.
    fn cabin_room(&self, spec: &Spec, c: [f32; 3]) -> f32 {
        let g = |a: usize| (spec.cabin_min[a] - c[a]).max(c[a] - spec.cabin_max[a]).max(0.0);
        let (gx, gy, gz) = (g(0), g(1), g(2));
        0.8 * ((gx * gx + gy * gy + gz * gz).sqrt() - SQRT3 * self.step).max(0.0)
    }

    fn clamp_clear(&mut self, spec: &Spec) {
        let margin = SQRT3 * self.step;
        for z in 0..self.dims[2] {
            let cz = self.centre(z);
            for y in 0..self.dims[1] {
                let cy = self.centre(y);
                for x in 0..self.dims[0] {
                    let idx = self.index(x, y, z);
                    let mut u = self.disp[idx];
                    if dot(u, u) == 0.0 {
                        continue;
                    }
                    let c = [self.centre(x), cy, cz];
                    // The survival box holds the whole move, whichever way it goes.
                    let len = dot(u, u).sqrt();
                    let kept = ease(len, self.cabin_room(spec, c));
                    if kept < len {
                        u = u.map(|v| v * kept / len);
                    }
                    // A tyre holds the part of the move towards it to the same room, and the rest (along it, or away)
                    // to a half again as much: the crush folds and bulges round the arch instead of shrinking whole, but
                    // the arch's lip does not lift off the tyre. The envelope is convex, so a texel that keeps any of
                    // its gap along the way out stays clear of it.
                    for w in &spec.wheels {
                        let (g, n) = w.away(c);
                        let room = 0.8 * (g - margin).max(0.0);
                        if room <= 0.0 {
                            u = [0.0; 3];
                            break;
                        }
                        let t = dot(u, n);
                        let towards = ease((-t).max(0.0), room);
                        let side = [u[0] - t * n[0], u[1] - t * n[1], u[2] - t * n[2]];
                        let free = [side[0] + t.max(0.0) * n[0], side[1] + t.max(0.0) * n[1], side[2] + t.max(0.0) * n[2]];
                        let free_len = dot(free, free).sqrt();
                        let free_kept = ease(free_len, 1.5 * room);
                        let k = if free_len > 0.0 { free_kept / free_len } else { 0.0 };
                        u = [free[0] * k - towards * n[0], free[1] * k - towards * n[1], free[2] * k - towards * n[2]];
                    }
                    self.disp[idx] = u;
                }
            }
        }
    }

    /// The deformation gradient `J = du/dp` at a texel, by central differences (one-sided at the grid's edge).
    pub fn gradient(&self, x: usize, y: usize, z: usize) -> [[f32; 3]; 3] {
        let at = [x, y, z];
        let mut j = [[0f32; 3]; 3];
        for a in 0..3 {
            let mut lo = at;
            let mut hi = at;
            if at[a] > 0 {
                lo[a] -= 1;
            }
            if at[a] + 1 < self.dims[a] {
                hi[a] += 1;
            }
            let span = (hi[a] - lo[a]) as f32 * self.step;
            if span == 0.0 {
                continue;
            }
            let (ua, ub) = (self.disp[self.index(lo[0], lo[1], lo[2])], self.disp[self.index(hi[0], hi[1], hi[2])]);
            for r in 0..3 {
                j[r][a] = (ub[r] - ua[r]) / span;
            }
        }
        j
    }

    /// The vector Laplacian of the displacement at a texel, fine cells⁻¹. At the grid's edge it takes the second
    /// difference one texel in, so the body's outer faces (where the skin lies) read no false bend.
    pub fn bend(&self, x: usize, y: usize, z: usize) -> [f32; 3] {
        let at = [x, y, z];
        let mut out = [0f32; 3];
        let inv = 1.0 / (self.step * self.step);
        for a in 0..3 {
            if self.dims[a] < 3 {
                continue;
            }
            let mid = at[a].clamp(1, self.dims[a] - 2);
            let (mut lo, mut c, mut hi) = (at, at, at);
            lo[a] = mid - 1;
            c[a] = mid;
            hi[a] = mid + 1;
            let (ul, uc, uh) =
                (self.disp[self.index(lo[0], lo[1], lo[2])], self.disp[self.index(c[0], c[1], c[2])], self.disp[self.index(hi[0], hi[1], hi[2])]);
            for r in 0..3 {
                out[r] += (ul[r] + uh[r] - 2.0 * uc[r]) * inv;
            }
        }
        out
    }

    fn measure_strain(&mut self, per: f32) {
        let n = self.disp.len();
        self.strain.clear();
        self.strain.resize(n, 0.0);
        // How far the sheet turns over this length reads as full strain's worth of bend.
        let length = BEND_LENGTH * per;
        for z in 0..self.dims[2] {
            for y in 0..self.dims[1] {
                for x in 0..self.dims[0] {
                    let j = self.gradient(x, y, z);
                    let squeeze = (-(j[0][0] + j[1][1] + j[2][2])).max(0.0);
                    let b = self.bend(x, y, z);
                    let bend = dot(b, b).sqrt() * length;
                    let idx = self.index(x, y, z);
                    // Only sheet that moved: the still foot of a fold and skin a clamp holds back read no strain.
                    let u = self.disp[idx];
                    let moved = smooth((dot(u, u).sqrt() - MOVED_FROM) / (MOVED_FULL - MOVED_FROM));
                    let bent = bend + SQUEEZE_WEIGHT * squeeze;
                    self.strain[idx] = (bent.max(CONTACT_STRAIN * self.contact[idx]) * moved).clamp(0.0, 1.0);
                }
            }
        }
    }

    fn pack(&mut self) {
        let n = self.disp.len();
        self.packed.clear();
        self.packed.resize(n * 4, 0);
        for i in 0..n {
            let u = self.disp[i];
            for a in 0..3 {
                self.packed[i * 4 + a] = f16_bits(u[a].clamp(-4096.0, 4096.0));
            }
            self.packed[i * 4 + 3] = f16_bits(self.strain[i]);
        }
    }
}

/// An f32 as an IEEE 754 half, rounded to nearest even (no `f16` type on stable Rust).
pub fn f16_bits(v: f32) -> u16 {
    let b = v.to_bits();
    let sign = ((b >> 16) & 0x8000) as u16;
    let exp = ((b >> 23) & 0xff) as i32;
    let mant = b & 0x7f_ffff;
    if exp == 0xff {
        return sign | 0x7c00 | if mant != 0 { 0x200 } else { 0 };
    }
    let e = exp - 112;
    if e >= 0x1f {
        return sign | 0x7c00;
    }
    if e <= 0 {
        if e < -10 {
            return sign;
        }
        let m = mant | 0x80_0000;
        let shift = (14 - e) as u32;
        let half = m >> shift;
        let rem = m & ((1 << shift) - 1);
        let halfway = 1 << (shift - 1);
        let rounded = if rem > halfway || (rem == halfway && half & 1 == 1) { half + 1 } else { half };
        return sign | rounded as u16;
    }
    let half = ((e as u32) << 10) | (mant >> 13);
    let rem = mant & 0x1fff;
    let rounded = if rem > 0x1000 || (rem == 0x1000 && half & 1 == 1) { half + 1 } else { half };
    sign | rounded as u16
}

/// An IEEE 754 half back to f32.
pub fn f16_value(h: u16) -> f32 {
    let sign = if h & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exp = ((h >> 10) & 0x1f) as i32;
    let mant = (h & 0x3ff) as f32;
    match exp {
        0 => sign * mant * (1.0 / 16_777_216.0),
        0x1f => if mant == 0.0 { sign * f32::INFINITY } else { f32::NAN },
        _ => sign * (1.0 + mant / 1024.0) * f32::from_bits(((exp - 15 + 127) as u32) << 23),
    }
}

// ── The page's door (one instance on the main thread; see `page/crash-field.ts`) ──

#[derive(Default)]
struct Door {
    input: Vec<f32>,
    wheels: Vec<f32>,
    field: Field,
}

thread_local! {
    static DOOR: RefCell<Door> = RefCell::new(Door::default());
}

/// Room for `count` impact records (`IMPACT_FLOATS` floats each). Null when `count` is over `MAX_IMPACTS`: the page
/// must not write then.
#[unsafe(no_mangle)]
pub extern "C" fn crash_field_impacts_room(count: u32) -> *mut f32 {
    let count = count as usize;
    if count > MAX_IMPACTS {
        return core::ptr::null_mut();
    }
    DOOR.with_borrow_mut(|door| {
        door.input.clear();
        door.input.resize(count.max(1) * IMPACT_FLOATS, 0.0);
        door.input.as_mut_ptr()
    })
}

/// Room for `count` wheel records (`WHEEL_FLOATS` floats each). Null when `count` is over `MAX_WHEELS`.
#[unsafe(no_mangle)]
pub extern "C" fn crash_field_wheels_room(count: u32) -> *mut f32 {
    let count = count as usize;
    if count > MAX_WHEELS {
        return core::ptr::null_mut();
    }
    DOOR.with_borrow_mut(|door| {
        door.wheels.clear();
        door.wheels.resize(count.max(1) * WHEEL_FLOATS, 0.0);
        door.wheels.as_mut_ptr()
    })
}

/// Builds the field from the `count` records last written into `crash_field_impacts_room` and the `wheel_count`
/// last written into `crash_field_wheels_room` (0 reads none). Returns its texel count, or 0 when the input was
/// refused (the previous field stays).
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn crash_field_build(
    bx: u32, by: u32, bz: u32, per: f32,
    min_x: f32, min_y: f32, min_z: f32, max_x: f32, max_y: f32, max_z: f32,
    half_res: u32, count: u32, wheel_count: u32,
) -> u32 {
    DOOR.with_borrow_mut(|door| {
        let count = count as usize;
        let wheel_count = wheel_count as usize;
        if count > MAX_IMPACTS || count * IMPACT_FLOATS > door.input.len() {
            return 0;
        }
        if wheel_count > MAX_WHEELS || wheel_count * WHEEL_FLOATS > door.wheels.len() {
            return 0;
        }
        let mut impacts = Vec::with_capacity(count);
        for record in door.input[..count * IMPACT_FLOATS].as_chunks::<IMPACT_FLOATS>().0 {
            impacts.push(Impact::read(record));
        }
        let mut wheels = Vec::with_capacity(wheel_count);
        for record in door.wheels[..wheel_count * WHEEL_FLOATS].as_chunks::<WHEEL_FLOATS>().0 {
            match Wheel::read(record) {
                Some(w) => wheels.push(w),
                None => return 0,
            }
        }
        let spec = Spec {
            body: [bx, by, bz], per, cabin_min: [min_x, min_y, min_z], cabin_max: [max_x, max_y, max_z], wheels,
            half_res: half_res != 0,
        };
        match door.field.build(&spec, &impacts) {
            Ok(n) => n as u32,
            Err(_) => 0,
        }
    })
}

/// The last built field, four half floats a texel, x fastest then y then z.
#[unsafe(no_mangle)]
pub extern "C" fn crash_field_out_ptr() -> *const u16 {
    DOOR.with_borrow(|door| door.field.packed.as_ptr())
}

/// The last built field's texels along `axis` (0, 1, 2); 0 for any other axis.
#[unsafe(no_mangle)]
pub extern "C" fn crash_field_dim(axis: u32) -> u32 {
    DOOR.with_borrow(|door| door.field.dims.get(axis as usize).map_or(0, |&n| n as u32))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Richter-sized body: 47 × 18 × 23 body cells, 4 fine cells each, front along +x, cabin in the middle.
    fn car(half_res: bool) -> Spec {
        Spec { body: [47, 18, 23], per: 4.0, cabin_min: [60.0, 18.0, 16.0], cabin_max: [128.0, 72.0, 76.0], wheels: vec![], half_res }
    }
    /// The front-left tyre of that body: 3.4 body cells in radius, 2.6 wide, its axle across the car (z).
    fn front_left_wheel() -> Wheel {
        Wheel { centre: [150.0, 14.0, 10.0], radius: 14.5, half_width: 5.8, axis: 2 }
    }
    fn car_on_wheels() -> Spec {
        let mut spec = car(false);
        spec.wheels = vec![front_left_wheel(), Wheel { centre: [150.0, 14.0, 82.0], ..front_left_wheel() }];
        spec
    }
    /// A square blow on the front face (x = 188 fine cells), pushing -x.
    fn front_hit(speed: f32) -> Impact {
        Impact { point: [188.0, 36.0, 30.0], inward: [-1.0, 0.0, 0.0], closing_speed: speed, impulse: 9000.0 }
    }
    /// The workbench `crashed-fl` sequence, roughly: a corner hit, a hood-lip hit, a low corner hit.
    fn three_hits() -> Vec<Impact> {
        vec![
            Impact { point: [182.0, 32.0, 12.0], inward: [-0.8, 0.0, 0.6], closing_speed: 116.0, impulse: 10200.0 },
            Impact { point: [176.0, 46.0, 18.0], inward: [-0.85, 0.0, 0.5], closing_speed: 98.0, impulse: 7400.0 },
            Impact { point: [182.0, 20.0, 12.0], inward: [-0.8, 0.0, 0.6], closing_speed: 104.0, impulse: 8400.0 },
        ]
    }
    fn det(j: [[f32; 3]; 3]) -> f32 {
        let f = |r: usize, c: usize| j[r][c] + if r == c { 1.0 } else { 0.0 };
        f(0, 0) * (f(1, 1) * f(2, 2) - f(1, 2) * f(2, 1)) - f(0, 1) * (f(1, 0) * f(2, 2) - f(1, 2) * f(2, 0))
            + f(0, 2) * (f(1, 0) * f(2, 1) - f(1, 1) * f(2, 0))
    }

    #[test]
    fn the_same_impacts_build_the_same_bits() {
        let mut a = Field::default();
        let mut b = Field::default();
        a.build(&car(false), &three_hits()).unwrap();
        // A reused field gives the same answer as a fresh one.
        b.build(&car(false), &[front_hit(60.0)]).unwrap();
        b.build(&car(false), &three_hits()).unwrap();
        assert_eq!(a.packed, b.packed);
        assert!(a.packed.iter().any(|&h| h != 0));
    }

    #[test]
    fn nothing_moves_in_the_cabin_and_nothing_reaches_it() {
        let spec = car(false);
        let mut f = Field::default();
        // Ten hard blows straight at the cabin's side and front.
        let mut hits = three_hits();
        for k in 0..10 {
            hits.push(Impact { point: [90.0 + 4.0 * k as f32, 40.0, 0.0], inward: [0.0, 0.0, 1.0], closing_speed: 128.0, impulse: 20000.0 });
        }
        f.build(&spec, &hits).unwrap();
        let mut moved = 0;
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    let c = [f.centre(x), f.centre(y), f.centre(z)];
                    let u = f.disp[f.index(x, y, z)];
                    if (0..3).all(|a| c[a] >= spec.cabin_min[a] && c[a] <= spec.cabin_max[a]) {
                        assert_eq!(u, [0.0; 3], "texel {x},{y},{z} in the cabin moved");
                    } else if dot(u, u) > 0.0 {
                        moved += 1;
                    }
                }
            }
        }
        assert!(moved > 100, "the blows moved only {moved} texels");
        // Any point between texels, outside the box, stays outside it once moved.
        let mut p = [0f32; 3];
        for iz in 0..92 {
            for iy in 0..36 {
                for ix in 0..96 {
                    p[0] = ix as f32 * 1.96 + 0.3;
                    p[1] = iy as f32 * 1.96 + 0.3;
                    p[2] = iz as f32 * 0.98 + 0.3;
                    let inside = |q: [f32; 3]| (0..3).all(|a| q[a] > spec.cabin_min[a] && q[a] < spec.cabin_max[a]);
                    if inside(p) {
                        continue;
                    }
                    let u = f.sample(p);
                    assert!(!inside([p[0] + u[0], p[1] + u[1], p[2] + u[2]]), "{p:?} moved by {u:?} into the cabin");
                }
            }
        }
    }

    #[test]
    fn a_wall_flattens_the_face_and_buckles_the_sheet_behind_it() {
        let mut f = Field::default();
        // Struck three texels in from the front face, so a cap of skin lies far enough in front of the plane for the
        // slab, not the core, to drive it.
        let hit = Impact { point: [176.0, 36.0, 30.0], ..front_hit(120.0) };
        f.build(&car(false), &[hit]).unwrap();
        let severity = impact_severity(hit.closing_speed, hit.impulse);
        let plane = crush_cells(hit.closing_speed, hit.impulse) * 4.0;
        let reach = (2.5 + 10.5 * severity.sqrt()) * 4.0;
        // A rounded nose: before the blow the skin near the struck point spans `plane` fine cells along the blow.
        // After it, every texel of that cap the slab drives (on the struck axis, far enough in front of the plane that
        // the core's push is the lesser) sits within RESIDUAL of the plane: flat, not round.
        let slab_only = plane - CORE_PUSH * plane / (1.0 - RESIDUAL);
        let crest_half = (1.75 * 4.0f32).max(0.4 * plane);
        let (mut before_lo, mut before_hi, mut after_lo, mut after_hi) = (f32::MAX, f32::MIN, f32::MAX, f32::MIN);
        let (mut crest_lift, mut core_least, mut cores) = (0f32, f32::MAX, 0);
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    let c = [f.centre(x), f.centre(y), f.centre(z)];
                    let lateral = ((c[1] - hit.point[1]).powi(2) + (c[2] - hit.point[2]).powi(2)).sqrt();
                    let h = hit.point[0] - c[0];
                    let u = f.disp[f.index(x, y, z)];
                    // The crush eases in over the body cell before the plane (`ramp`); the face proper lies in front.
                    if lateral < SLAB_IN.0 * reach && h < slab_only - 2.0 {
                        let moved = h - u[0];
                        before_lo = before_lo.min(h);
                        before_hi = before_hi.max(h);
                        after_lo = after_lo.min(moved);
                        after_hi = after_hi.max(moved);
                    }
                    // Nearer the plane, on the struck axis, the core takes the skin back further than the slab would.
                    if lateral < CORE_IN.0 * reach && h > slab_only + 2.0 && h < plane {
                        core_least = core_least.min(-u[0]);
                        cores += 1;
                    }
                    // The first pleat's crest: behind the core, near the struck point's height, pushed outward.
                    let crest = h - plane - CORE_LEN * plane;
                    if lateral < 0.3 * reach && crest > 0.0 && crest < 2.0 * crest_half {
                        let out = [0.0, c[1] - 36.0, c[2] - 46.0];
                        let len = dot(out, out).sqrt().max(1e-3);
                        crest_lift = crest_lift.max((u[1] * (out[1] / len + 0.6) + u[2] * out[2] / len) / 1.17);
                    }
                }
            }
        }
        assert!(before_hi - before_lo >= f.step, "the test cap spans {before_lo}..{before_hi}");
        assert!(after_hi - after_lo <= RESIDUAL * (before_hi - before_lo) + 0.01, "the face spans {after_lo}..{after_hi} after the crush");
        assert!(after_hi <= plane + 0.01 && after_lo >= plane - RESIDUAL * (plane - before_lo) - 0.01,
            "the face spans {after_lo}..{after_hi}, not at the plane {plane}");
        assert!(cores > 0 && core_least >= 0.99 * CORE_PUSH * plane, "the struck patch goes back only {core_least} ({cores} texels)");
        assert!(crest_lift > 0.3 * FOLD_AMP * plane, "the sheet behind the crush lifts only {crest_lift}");
    }

    #[test]
    fn skin_in_front_of_an_inset_hit_lands_on_the_plane_too() {
        // The page's hit points sit inside the car's box (the workbench's corner blows are 6% in from the ends), so
        // real skin lies in front of the struck point. It must end on the plane, not move as a block short of it.
        let mut f = Field::default();
        let hit = Impact { point: [170.0, 36.0, 46.0], inward: [-1.0, 0.0, 0.0], closing_speed: 120.0, impulse: 9000.0 };
        f.build(&car(false), &[hit]).unwrap();
        let severity = impact_severity(hit.closing_speed, hit.impulse);
        let plane = crush_cells(hit.closing_speed, hit.impulse) * 4.0;
        let reach = (2.5 + 10.5 * severity.sqrt()) * 4.0;
        let mut checked = 0;
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    let c = [f.centre(x), f.centre(y), f.centre(z)];
                    let lateral = ((c[1] - hit.point[1]).powi(2) + (c[2] - hit.point[2]).powi(2)).sqrt();
                    let h = hit.point[0] - c[0];
                    if lateral < 0.5 * reach && h < 0.0 {
                        let after = h - f.disp[f.index(x, y, z)][0];
                        assert!(after >= plane - RESIDUAL * (plane - h) - 0.01 && after <= plane + 0.01,
                            "skin {h} in front of the hit ends at {after}, plane {plane}");
                        checked += 1;
                    }
                }
            }
        }
        assert!(checked > 10, "only {checked} texels in front of the hit");
    }

    #[test]
    fn strain_peaks_on_the_fold_and_the_contact_not_across_the_face() {
        // An inset blow, so a slab of skin and air lies in front of its plane: crushed flat and pushed back whole.
        let mut f = Field::default();
        let hit = Impact { point: [166.0, 36.0, 46.0], inward: [-1.0, 0.0, 0.0], closing_speed: 120.0, impulse: 9000.0 };
        f.build(&car(false), &[hit]).unwrap();
        let severity = impact_severity(hit.closing_speed, hit.impulse);
        let plane = crush_cells(hit.closing_speed, hit.impulse) * 4.0;
        let reach = (2.5 + 10.5 * severity.sqrt()) * 4.0;
        let crest_half = (1.75 * 4.0f32).max(0.4 * plane);
        let fold_from = plane + CORE_LEN * plane;
        let fold_end = fold_from + 4.0 * crest_half;
        let (mut face, mut faces, mut face_most, mut fold, mut folds, mut contact, mut fold_best) = (0f32, 0, 0f32, 0f32, 0, 0f32, 0f32);
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    let c = [f.centre(x), f.centre(y), f.centre(z)];
                    let lateral = ((c[1] - hit.point[1]).powi(2) + (c[2] - hit.point[2]).powi(2)).sqrt();
                    let h = hit.point[0] - c[0];
                    let s = f.strain[f.index(x, y, z)];
                    if h < plane - 2.0 * f.step {
                        // The contact patch on the axis; the crushed face round it, clear of the patch and inside where
                        // the slab starts to feather out (its outer edge is the crush rim, which may crease).
                        if lateral < CORE_OUT.0 * reach {
                            contact = contact.max(s);
                        } else if lateral > 2.0 * CORE_OUT.0 * reach && lateral < SLAB_OUT.0 * reach {
                            face += s;
                            faces += 1;
                            face_most = face_most.max(s);
                        }
                    } else if h > fold_from && h < fold_end && lateral < 0.4 * reach {
                        fold += s;
                        folds += 1;
                        fold_best = fold_best.max(s);
                    }
                }
            }
        }
        let (face, fold) = (face / faces as f32, fold / folds as f32);
        assert!(faces > 50 && folds > 50, "only {faces} face and {folds} fold texels");
        // The wrinkle detail starts at 0.30 and bare steel at 0.54 (`hero-mesh.ts`): the flat crushed face (the old
        // field gave it a 0.35 plateau) stays clean, the fold carries the strain and its crest shows steel, and so
        // does the patch the wall struck.
        assert!(face < 0.15 && face_most < 0.30, "face strain {face}, at most {face_most}");
        assert!(fold > face, "fold strain {fold} against face {face}");
        assert!(fold_best > 0.54, "the fold's crest reads strain {fold_best}");
        assert!(contact > 0.54, "the contact patch reads strain {contact}");
    }

    #[test]
    fn three_hard_hits_never_fold_the_grid_over() {
        let mut f = Field::default();
        let mut hits = three_hits();
        hits.extend(three_hits());
        f.build(&car(false), &hits).unwrap();
        let mut least = f32::MAX;
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    least = least.min(det(f.gradient(x, y, z)));
                }
            }
        }
        assert!(least > 0.05, "det(I + J) falls to {least}");
    }

    #[test]
    fn texels_run_x_fastest_then_y_then_z() {
        let mut f = Field::default();
        // A blow on the top rear corner of the grid: high x is the front, so hit low x, high y, high z.
        let hit = Impact { point: [2.0, 70.0, 88.0], inward: [1.0, -1.0, -1.0], closing_speed: 110.0, impulse: 9000.0 };
        f.build(&car(false), &[hit]).unwrap();
        let (mut best, mut at) = (0f32, 0usize);
        for (i, u) in f.disp.iter().enumerate() {
            if dot(*u, *u) > best {
                best = dot(*u, *u);
                at = i;
            }
        }
        let [dx, dy, _] = f.dims;
        let (x, y, z) = (at % dx, (at / dx) % dy, at / (dx * dy));
        assert!(x < 4 && y + 4 >= dy && z + 4 >= f.dims[2], "the deepest texel is at {x},{y},{z}");
        // The packed form holds the same texel in the same place.
        assert!((f16_value(f.packed[at * 4]) - f.disp[at][0]).abs() < 0.05);
        assert!(f16_value(f.packed[at * 4]) > 0.0 && f16_value(f.packed[at * 4 + 1]) < 0.0);
    }

    #[test]
    fn a_phone_grid_is_half_on_each_axis_and_a_sixth_of_the_bytes() {
        let mut full = Field::default();
        let mut half = Field::default();
        assert_eq!(full.build(&car(false), &three_hits()), Ok(47 * 18 * 23));
        assert_eq!(half.build(&car(true), &three_hits()), Ok(24 * 9 * 12));
        assert_eq!(half.dims, [24, 9, 12]);
        assert_eq!(half.step, 8.0);
        assert_eq!(full.packed.len() * 2, 155_664);
        assert!(half.packed.len() * 2 <= 25_600, "{} bytes", half.packed.len() * 2);
        // The coarse grid still crushes the same corner, by about as much.
        let p = [180.0, 32.0, 14.0];
        let (a, b) = (full.sample(p), half.sample(p));
        assert!(dot(a, a).sqrt() > 2.0 && dot(b, b).sqrt() > 0.5 * dot(a, a).sqrt(), "{a:?} against {b:?}");
    }

    #[test]
    fn bad_input_is_refused_and_keeps_the_last_field() {
        let mut f = Field::default();
        f.build(&car(false), &three_hits()).unwrap();
        let kept = f.packed.clone();
        let mut zero = front_hit(80.0);
        zero.inward = [0.0; 3];
        let mut nan = front_hit(80.0);
        nan.point[1] = f32::NAN;
        let mut inverted = car(false);
        inverted.cabin_min[0] = 200.0;
        let mut empty = car(false);
        empty.body[1] = 0;
        let mut huge = car(false);
        huge.body = [4096, 4096, 4];
        assert_eq!(f.build(&car(false), &[zero]), Err(Reject::BadImpact));
        assert_eq!(f.build(&car(false), &[nan]), Err(Reject::BadImpact));
        assert_eq!(f.build(&inverted, &[]), Err(Reject::Cabin));
        assert_eq!(f.build(&empty, &[]), Err(Reject::Size));
        assert_eq!(f.build(&huge, &[]), Err(Reject::Size));
        assert_eq!(f.build(&car(false), &vec![front_hit(80.0); MAX_IMPACTS + 1]), Err(Reject::TooMany));
        assert_eq!(f.packed, kept);
        // No impacts at all is a valid, still field.
        assert_eq!(f.build(&car(false), &[]), Ok(47 * 18 * 23));
        assert!(f.packed.iter().all(|&h| h == 0));
    }

    #[test]
    fn halves_round_trip() {
        for v in [0.0f32, 1.0, -1.0, 0.5, 3.25, -17.75, 1e-5, 65504.0, 0.333_333_34] {
            let back = f16_value(f16_bits(v));
            assert!((back - v).abs() <= v.abs() * 1e-3 + 1e-7, "{v} -> {back}");
        }
        assert_eq!(f16_bits(1.0), 0x3c00);
        assert_eq!(f16_bits(-2.0), 0xc000);
        assert_eq!(f16_bits(f32::INFINITY), 0x7c00);
    }

    /// The six-blow `crashed-fl` corner: the workbench sequence twice.
    fn six_hits() -> Vec<Impact> {
        let mut hits = three_hits();
        hits.extend(three_hits());
        hits
    }

    /// The highest rise and the sharpest spike on the hood: how far any texel stands above the mean of its four
    /// horizontal neighbours (a smooth ridge stands little above them; a tent pole stands well above).
    fn hood_rise_and_spike(f: &Field) -> (f32, f32) {
        let (mut rise, mut spike) = (0f32, 0f32);
        for z in 1..f.dims[2] - 1 {
            for y in 0..f.dims[1] {
                for x in 1..f.dims[0] - 1 {
                    let up = f.disp[f.index(x, y, z)][1];
                    rise = rise.max(up);
                    let around = 0.25 * (f.disp[f.index(x - 1, y, z)][1] + f.disp[f.index(x + 1, y, z)][1]
                        + f.disp[f.index(x, y, z - 1)][1] + f.disp[f.index(x, y, z + 1)][1]);
                    spike = spike.max(up - around);
                }
            }
        }
        (rise, spike)
    }

    /// Along the struck side's skin (z's first texel) at one height, from the deepest crush back towards the tail:
    /// the largest drop of displacement from one texel to the next, and the largest change of that drop (a kink).
    fn side_steps(f: &Field, y: usize) -> (f32, f32) {
        let len: Vec<f32> = (0..f.dims[0]).rev().map(|x| {
            let u = f.disp[f.index(x, y, 0)];
            dot(u, u).sqrt()
        }).collect();
        let deepest = (0..len.len()).fold(0, |b, i| if len[i] > len[b] { i } else { b });
        let (mut step, mut kink) = (0f32, 0f32);
        for i in deepest + 1..len.len() {
            step = step.max((len[i] - len[i - 1]).abs());
            if i + 1 < len.len() {
                kink = kink.max((len[i + 1] - 2.0 * len[i] + len[i - 1]).abs());
            }
        }
        (step, kink)
    }

    #[test]
    fn the_hood_buckles_in_one_smooth_ridge_below_the_cowl() {
        let mut f = Field::default();
        f.build(&car(false), &six_hits()).unwrap();
        let (rise, spike) = hood_rise_and_spike(&f);
        // The old tent stacked to 7.3 fine cells (18 cm, towards the windscreen) with texels 4.0 above their
        // neighbours; the ridge now tops out under 12 cm and stands smooth.
        assert!(rise <= RISE_CAP * 4.0 + 1e-3, "the hood rises {rise} fine cells");
        assert!(rise > 0.4 * RISE_CAP * 4.0, "the hood barely buckles: {rise}");
        assert!(spike < 2.0, "a texel stands {spike} fine cells above its neighbours");
        // A phone's coarse grid keeps the same cap.
        let mut half = Field::default();
        half.build(&car(true), &six_hits()).unwrap();
        assert!(hood_rise_and_spike(&half).0 <= RISE_CAP * 4.0 + 1e-3);
    }

    #[test]
    fn the_fender_crumple_feathers_into_the_intact_panel() {
        let mut f = Field::default();
        f.build(&car(false), &six_hits()).unwrap();
        let mut worst = (0f32, 0f32);
        for y in 3..f.dims[1] - 3 {
            let (step, kink) = side_steps(&f, y);
            worst = (worst.0.max(step), worst.1.max(kink));
        }
        // The old narrow band dropped 4.2 fine cells between neighbouring texels with an 8.2 kink: a wall.
        assert!(worst.0 < 3.0, "the crumple drops {} fine cells from one texel to the next", worst.0);
        assert!(worst.1 < 2.5, "the crumple kinks by {} between texels", worst.1);
    }

    /// The tyre test's blows: the corner sequence, a low bumper blow just ahead of the tyre, a side blow on the arch.
    fn wheel_hits() -> Vec<Impact> {
        let mut hits = six_hits();
        hits.push(Impact { point: [176.0, 10.0, 6.0], inward: [-0.9, 0.0, 0.45], closing_speed: 128.0, impulse: 16000.0 });
        hits.push(Impact { point: [150.0, 30.0, 0.0], inward: [0.0, 0.0, 1.0], closing_speed: 110.0, impulse: 12000.0 });
        hits
    }

    #[test]
    fn clamps_and_feathers_neither_fold_the_grid_nor_read_as_strain() {
        // The corner sequence on wheels keeps the grid one-to-one, as it does without them.
        let mut f = Field::default();
        f.build(&car_on_wheels(), &six_hits()).unwrap();
        let mut least = f32::MAX;
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    least = least.min(det(f.gradient(x, y, z)));
                }
            }
        }
        assert!(least > 0.05, "det(I + J) falls to {least}");
        // With blows that drive skin at the tyre, skin the clamp holds back (and the still foot of a fold) shows no
        // wrinkle: field wrinkles start at 0.30. Without the movement weight this read 1.0 at 292 texels.
        f.build(&car_on_wheels(), &wheel_hits()).unwrap();
        let mut still = 0f32;
        for (u, s) in f.disp.iter().zip(&f.strain) {
            if dot(*u, *u).sqrt() < 0.5 {
                still = still.max(*s);
            }
        }
        assert!(still < 0.30, "skin that barely moved reads strain {still}");
    }

    #[test]
    fn nothing_moves_in_a_tyre_and_nothing_reaches_one() {
        let spec = car_on_wheels();
        let mut f = Field::default();
        let hits = wheel_hits();
        f.build(&spec, &hits).unwrap();
        let inside = |q: [f32; 3]| spec.wheels.iter().any(|w| w.away(q).0 <= 0.0);
        let mut moved = 0;
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    let c = [f.centre(x), f.centre(y), f.centre(z)];
                    let u = f.disp[f.index(x, y, z)];
                    if inside(c) {
                        assert_eq!(u, [0.0; 3], "texel {x},{y},{z} in a tyre moved");
                    } else if dot(u, u) > 0.0 {
                        moved += 1;
                    }
                }
            }
        }
        assert!(moved > 100, "the blows moved only {moved} texels");
        let mut p = [0f32; 3];
        let mut near = 0;
        for iz in 0..92 {
            for iy in 0..36 {
                for ix in 0..96 {
                    p[0] = ix as f32 * 1.96 + 0.3;
                    p[1] = iy as f32 * 1.96 + 0.3;
                    p[2] = iz as f32 * 0.98 + 0.3;
                    if inside(p) {
                        continue;
                    }
                    let u = f.sample(p);
                    if dot(u, u) > 0.01 && spec.wheels.iter().any(|w| w.away(p).0 < 12.0) {
                        near += 1;
                    }
                    assert!(!inside([p[0] + u[0], p[1] + u[1], p[2] + u[2]]), "{p:?} moved by {u:?} into a tyre");
                }
            }
        }
        assert!(near > 50, "only {near} moved points near a tyre: the test does not reach one");
        // Without wheels the same blows do drive skin into the tyre: the clamp is what keeps it out.
        let mut bare = Field::default();
        bare.build(&car(false), &hits).unwrap();
        let mut entered = 0;
        for z in 0..bare.dims[2] {
            for y in 0..bare.dims[1] {
                for x in 0..bare.dims[0] {
                    let c = [bare.centre(x), bare.centre(y), bare.centre(z)];
                    let u = bare.disp[bare.index(x, y, z)];
                    if !inside(c) && inside([c[0] + u[0], c[1] + u[1], c[2] + u[2]]) {
                        entered += 1;
                    }
                }
            }
        }
        assert!(entered > 0, "the blows never reach the tyre envelope");
    }

    #[test]
    fn a_bad_wheel_is_refused() {
        let mut f = Field::default();
        let mut spec = car(false);
        spec.wheels = vec![Wheel { radius: 0.0, ..front_left_wheel() }];
        assert_eq!(f.build(&spec, &three_hits()), Err(Reject::BadWheel));
        spec.wheels = vec![Wheel { centre: [f32::NAN, 0.0, 0.0], ..front_left_wheel() }];
        assert_eq!(f.build(&spec, &three_hits()), Err(Reject::BadWheel));
        assert_eq!(Wheel::read(&[1.0, 2.0, 3.0, 4.0, 5.0, 1.5]), None);
        assert_eq!(Wheel::read(&[1.0, 2.0, 3.0, 4.0, 5.0, 2.0]).map(|w| w.axis), Some(2));
    }

    /// The workbench SUV (`crashed-fl`): its body, survival box and four tyres as the page passes them.
    fn suv() -> Spec {
        let w = |x: f32, z: f32| Wheel { centre: [x, 14.207, z], radius: 15.407, half_width: 6.599, axis: 2 };
        Spec { body: [47, 18, 23], per: 4.0, cabin_min: [91.92, 23.0, 24.92], cabin_max: [109.52, 79.0, 65.08],
            wheels: vec![w(151.48, 14.229), w(151.48, 75.45), w(40.08, 14.184), w(40.08, 75.405)], half_res: false }
    }
    /// Its `crashed-fl` blows as the page records them: the corner, the hood lip, the low corner. The corner points
    /// sit on the box's rounded corner, about 30 cm off the skin.
    fn suv_hits() -> Vec<Impact> {
        let corner = [-0.90587, 0.04758, 0.42088];
        vec![
            Impact { point: [186.528, 21.623, 7.649], inward: corner, closing_speed: 116.0, impulse: 10200.0 },
            Impact { point: [173.564, 37.215, 20.075], inward: [-0.94029, 0.04213, 0.33777], closing_speed: 98.0, impulse: 7400.0 },
            Impact { point: [186.364, 12.849, 8.287], inward: corner, closing_speed: 104.0, impulse: 8400.0 },
        ]
    }
    /// Points on its skin, picked from the workbench render (`workbench.mjs pick`, rest fine cells): the struck
    /// corner's bumper within 5 fine cells of the corner blow's line, the fascia beside the left grille and at the
    /// grille's middle, and the hood from the windscreen's foot (x 130) to the nose.
    const SUV_CORNER: [[f32; 3]; 11] = [[170.7, 21.4, 9.9], [172.3, 23.8, 10.6], [172.4, 19.2, 10.8], [173.9, 18.2, 11.7],
        [174.1, 19.2, 14.3], [174.1, 22.7, 11.3], [175.4, 26.2, 12.3], [175.4, 23.9, 15.2], [175.6, 20.5, 12.4],
        [175.7, 20.4, 15.1], [176.6, 25.1, 13.7]];
    const SUV_FASCIA_LEFT: [[f32; 3]; 12] = [[182.1, 32.4, 30.6], [182.9, 32.6, 40.1], [183.0, 34.9, 32.4], [183.1, 17.6, 40.8],
        [183.2, 15.5, 33.5], [183.2, 35.0, 35.6], [183.4, 25.2, 32.5], [183.9, 23.9, 42.7], [184.1, 28.9, 42.0],
        [184.3, 25.2, 38.2], [184.6, 21.7, 30.8], [184.8, 19.4, 30.6]];
    const SUV_FASCIA_MIDDLE: [[f32; 3]; 12] = [[182.1, 35.7, 57.5], [183.1, 14.6, 48.9], [183.2, 16.8, 57.0], [183.2, 15.9, 48.5],
        [183.3, 29.0, 51.4], [183.5, 23.6, 55.8], [183.6, 27.7, 55.2], [183.7, 25.0, 55.2], [184.3, 25.1, 46.0],
        [184.3, 18.2, 59.1], [184.4, 26.4, 49.6], [184.6, 22.3, 58.3]];
    const SUV_HOOD: [[f32; 3]; 41] = [[125.0, 41.6, 12.3], [127.8, 43.0, 12.7], [127.1, 44.4, 13.2], [128.5, 41.6, 12.2],
        [131.7, 41.5, 12.2], [130.9, 42.9, 12.8], [134.8, 41.5, 12.3], [133.9, 42.9, 13.0], [132.2, 44.4, 14.4],
        [137.8, 41.5, 12.3], [136.4, 42.9, 13.5], [138.5, 42.9, 14.4], [140.7, 41.4, 12.5], [143.5, 41.4, 12.6],
        [140.8, 42.9, 15.0], [144.1, 40.0, 12.1], [146.8, 40.0, 12.2], [146.2, 41.3, 12.8], [149.6, 40.0, 12.3],
        [151.0, 41.3, 13.6], [151.1, 42.8, 16.2], [155.3, 38.7, 12.1], [154.7, 40.0, 12.6], [155.2, 41.3, 14.9],
        [157.8, 38.7, 12.3], [157.2, 40.0, 12.8], [159.5, 40.0, 13.2], [163.1, 37.5, 12.1], [161.5, 40.0, 13.8],
        [162.3, 41.5, 18.5], [165.2, 37.5, 12.6], [166.5, 38.7, 13.8], [166.0, 40.1, 17.2], [169.1, 37.5, 13.7],
        [169.1, 38.9, 16.5], [168.3, 40.3, 20.3], [172.6, 36.5, 15.2], [173.3, 37.9, 20.2], [172.7, 39.3, 23.9],
        [176.8, 36.9, 24.8], [177.8, 37.0, 26.6]];
    /// The windscreen's foot on the SUV's hood, fine cells along x (picked as the lowest glass).
    const SUV_COWL: f32 = 130.0;

    /// How far points went back along the corner blow, on average.
    fn back_along_corner(f: &Field, points: &[[f32; 3]]) -> f32 {
        let d = suv_hits()[0].inward;
        points.iter().map(|&p| dot(f.sample(p), d)).sum::<f32>() / points.len() as f32
    }
    /// The strain of the texel nearest a point.
    fn strain_near(f: &Field, p: [f32; 3]) -> f32 {
        let i = |a: usize| ((p[a] / f.step - 0.5).round().clamp(0.0, (f.dims[a] - 1) as f32)) as usize;
        f.strain[f.index(i(0), i(1), i(2))]
    }

    #[test]
    fn no_point_between_the_suv_texels_reaches_a_tyre() {
        // The tyre clamp lets a texel's move along a tyre run to half again its room, so check what the page draws: a
        // point every fine cell through the SUV, displaced by the trilinear mix of its texels, stays out of every tyre.
        // Its real blows, then a harder low one driven at the front-left tyre.
        let spec = suv();
        let mut hits = suv_hits();
        hits.push(Impact { point: [182.0, 12.0, 8.0], inward: [-0.9, 0.0, 0.45], closing_speed: 128.0, impulse: 16000.0 });
        let mut f = Field::default();
        f.build(&spec, &hits).unwrap();
        let inside = |q: [f32; 3]| spec.wheels.iter().any(|w| w.away(q).0 <= 0.0);
        let (mut near, mut closest) = (0, f32::MAX);
        for iz in 0..92 {
            for iy in 0..72 {
                for ix in 0..188 {
                    let p = [ix as f32 + 0.5, iy as f32 + 0.5, iz as f32 + 0.5];
                    if inside(p) {
                        continue;
                    }
                    let u = f.sample(p);
                    let q = [p[0] + u[0], p[1] + u[1], p[2] + u[2]];
                    if dot(u, u) > 0.25 && spec.wheels.iter().any(|w| w.away(p).0 < 8.0) {
                        near += 1;
                        closest = spec.wheels.iter().map(|w| w.away(q).0).fold(closest, f32::min);
                    }
                    assert!(!inside(q), "{p:?} moved by {u:?} into a tyre");
                }
            }
        }
        assert!(near > 200, "only {near} moved points within 20 cm of a tyre: the test does not reach one");
        // Without wheels the same blows drive skin into the tyre: the clamp is what keeps it out.
        let mut bare = Field::default();
        bare.build(&Spec { wheels: vec![], ..suv() }, &hits).unwrap();
        let mut entered = 0;
        for iz in 0..92 {
            for iy in 0..72 {
                for ix in 0..188 {
                    let p = [ix as f32 + 0.5, iy as f32 + 0.5, iz as f32 + 0.5];
                    let u = bare.sample(p);
                    if !inside(p) && inside([p[0] + u[0], p[1] + u[1], p[2] + u[2]]) {
                        entered += 1;
                    }
                }
            }
        }
        assert!(entered > 0, "the blows never reach the tyre envelope");
    }

    #[test]
    fn the_struck_corner_goes_in_past_the_fascia_beside_it() {
        let mut f = Field::default();
        f.build(&suv(), &suv_hits()).unwrap();
        let corner = back_along_corner(&f, &SUV_CORNER);
        let left = back_along_corner(&f, &SUV_FASCIA_LEFT);
        let middle = back_along_corner(&f, &SUV_FASCIA_MIDDLE);
        // 3B moved the corner's skin 1.9 fine cells, the fascia beside the left grille 7.3 (the hood-lip blow pushed
        // the whole face back as a slab) and the grille's middle 1.8: no corner to see. The corner now goes in at
        // least 6 cm, and 5 cm past both (the tyre a few centimetres behind the bumper bounds how far it can go).
        assert!(corner >= 2.4, "the corner's skin goes back {corner} fine cells");
        assert!(corner - left >= 2.0 && corner - middle >= 2.0,
            "the corner goes back {corner}, the fascia beside the grille {left}, the grille's middle {middle}");
    }

    #[test]
    fn the_hood_folds_across_its_middle_not_at_the_cowl() {
        let mut f = Field::default();
        f.build(&suv(), &suv_hits()).unwrap();
        // The highest rise in each 4-cell band of the hood, from the cowl to the nose.
        let mut bands = [0f32; 14];
        for p in SUV_HOOD {
            let b = (((p[0] - 126.0) / 4.0).floor() as usize).min(13);
            bands[b] = bands[b].max(f.sample(p)[1]);
        }
        let x = |b: usize| 126.0 + 4.0 * b as f32;
        let peak = (0..14).fold(0, |m, b| if bands[b] > bands[m] { b } else { m });
        let top = bands[peak];
        assert!(top <= RISE_CAP * 4.0 + 1e-3 && top > 1.5, "the hood rises {top} fine cells");
        assert!(x(peak) >= SUV_COWL + 12.0 && x(peak) <= 172.0, "the hood peaks at x {}", x(peak));
        // Clean at the windscreen's foot.
        let cowl = (0..14).filter(|&b| x(b) < SUV_COWL + 8.0).map(|b| bands[b]).fold(0f32, f32::max);
        assert!(cowl <= 0.25 * top, "{cowl} fine cells of rise at the cowl against {top}");
        // A fold, not a pillow: on both sides of its crest the sheet drops to half the peak within 12 fine cells (30
        // cm). 3B's swell stayed above 0.86 of its peak from x 150 to x 178.
        let near = |b: usize| (0..14).filter(move |&c| c != b && (x(c) - x(b)).abs() <= 12.0);
        let folded = near(peak).any(|c| c < peak && bands[c] <= 0.5 * top) && near(peak).any(|c| c > peak && bands[c] <= 0.5 * top);
        assert!(folded, "no fold across the hood: {bands:?}");
    }

    #[test]
    fn the_contact_and_the_crests_scrape_and_the_face_stays_clean() {
        let mut f = Field::default();
        f.build(&suv(), &suv_hits()).unwrap();
        let corner = SUV_CORNER.iter().map(|&p| strain_near(&f, p)).fold(0f32, f32::max);
        let hood = SUV_HOOD.iter().map(|&p| strain_near(&f, p)).fold(0f32, f32::max);
        let middle = SUV_FASCIA_MIDDLE.iter().map(|&p| strain_near(&f, p)).sum::<f32>() / SUV_FASCIA_MIDDLE.len() as f32;
        // Bare steel starts at 0.54 (`hero-mesh.ts`). 3B read 0.41 at most on the struck corner: no scrape anywhere.
        assert!(corner > 0.54, "the struck corner reads strain {corner}");
        assert!(hood > 0.54, "the hood's crests read strain {hood}");
        assert!(middle < 0.2, "the grille's middle reads strain {middle}");
    }
}
