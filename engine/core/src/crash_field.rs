//! The crash displacement field (#584, proposal 3A): one vehicle's crushed shape as a 3D grid of displacements at
//! 10 cm body-cell spacing, built from its impact list alone.
//!
//! Players share only the impacts (`point`, `inward`, `closing_speed`, `impulse` in the vehicle's own fine cells),
//! never the grid: every page rebuilds the same grid from the same list with this one binary. Each impact, in order,
//! acts on the shape the earlier ones left:
//!
//! * **Contact crush.** Everything in front of a plane `plane` fine cells behind the struck point, along `inward`, is
//!   pushed back onto that plane (keeping `RESIDUAL` of its thickness), so a corner flattens and intrudes the way a
//!   wall leaves it instead of rounding into a pillow. A second blow on the same spot sets its plane behind where the
//!   first left the skin, and raises the push along its direction to its own rather than adding to it, so impacts
//!   accumulate with no cap on how many and the crushed slab never folds through itself.
//! * **Accordion buckle.** Just behind the plane the sheet folds out from the car's long axis and upward: a sharp
//!   crest (a tent profile, which the trilinear grid holds as a crease) and a shallower valley behind it.
//! * **Cabin clamp.** A last pass limits every texel's displacement to 0.8 of its distance from the survival box less
//!   one texel diagonal. A point between texels takes a mix of texels at most that far beyond it, so no interpolated
//!   vertex reaches the box either, and texels in the box do not move at all.
//!
//! Then each texel gets a compressive strain from finite differences: `max(0, -div u)` plus the rotational part of
//! the gradient (the shear a fold makes as the sheet turns), clamped to `0..1`. It peaks along folds and the crease
//! rims, not across the whole flat face. The page reads `(dx, dy, dz, strain)` as `rgba16float`, x fastest, then y,
//! then z (`writeTexture`'s order), displacement in the vehicle's fine cells.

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
const SQRT3: f32 = 1.732_050_8;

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

/// What the grid covers.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Spec {
    /// The vehicle's extent in 10 cm body cells.
    pub body: [u32; 3],
    /// Fine cells to one body cell (4 for a 2.5 cm exterior).
    pub per: f32,
    /// The survival box, fine cells.
    pub cabin_min: [f32; 3],
    pub cabin_max: [f32; 3],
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
}

/// A built field. Reused between builds: its buffers only grow.
#[derive(Default)]
pub struct Field {
    pub dims: [usize; 3],
    /// Fine cells between texel centres.
    pub step: f32,
    pub disp: Vec<[f32; 3]>,
    pub strain: Vec<f32>,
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
fn tent(x: f32, centre: f32, half: f32) -> f32 {
    (1.0 - (x - centre).abs() / half).max(0.0)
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
        if impacts.len() > MAX_IMPACTS {
            return Err(Reject::TooMany);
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
        let size = spec.body.map(|b| b as f32 * spec.per);
        for hit in impacts {
            self.apply(hit, size, spec.per);
        }
        self.clamp_cabin(spec);
        self.measure_strain();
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
        // One fold needs at least a texel each side of its crest to stay a crease.
        let crest_half = self.step.max(0.55 * depth);
        let valley_half = 0.8 * crest_half;
        let valley_at = 2.0 * crest_half + valley_half;
        let fold_end = valley_at + valley_half;
        let amp = 0.45 * depth;
        let up = [0.0, 1.0, 0.0];
        let up_d = dot(up, d);
        let mut up_perp = [up[0] - up_d * d[0], up[1] - up_d * d[1], up[2] - up_d * d[2]];
        let up_len = dot(up_perp, up_perp).sqrt();
        up_perp = if up_len > 1e-3 { up_perp.map(|v| v / up_len) } else { [0.0; 3] };
        let middle = size.map(|s| 0.5 * s);

        let (lat_in, lat_out) = (0.8 * reach, reach);
        let (fold_in, fold_out) = (0.6 * reach, 1.15 * reach);
        let (lat_in2, lat_span2) = (lat_in * lat_in, lat_out * lat_out - lat_in * lat_in);
        let (fold_in2, fold_span2) = (fold_in * fold_in, fold_out * fold_out - fold_in * fold_in);
        // Only texels this blow can move: a box round the struck point holding its footprint, the crushed slab and
        // the fold behind it (whatever sits in front of the plane lies outside the car).
        let extent = fold_out + plane + fold_end + self.step;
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
                    let mut moved = u;
                    if h < plane {
                        // Raise the push along this blow to at least its own, never add to it: a spot crushed twice
                        // keeps RESIDUAL of its slab, not RESIDUAL squared, and the map stays one-to-one.
                        let lat = 1.0 - smooth((r2 - lat_in2) / lat_span2);
                        let push = (plane - h) * (1.0 - RESIDUAL) * lat;
                        let more = (push - dot(u, d)).max(0.0);
                        for a in 0..3 {
                            moved[a] += more * d[a];
                        }
                    }
                    let behind = h - plane;
                    if behind > 0.0 && behind < fold_end {
                        let profile = tent(behind, crest_half, crest_half) - 0.45 * tent(behind, valley_at, valley_half);
                        let lat = 1.0 - smooth((r2 - fold_in2) / fold_span2);
                        // Out from the long axis through the middle of the car, leaning up: a hood corner pops up and
                        // a fender bulges out.
                        let o = [at[0] + u[0] - middle[0], at[1] + u[1] - middle[1], at[2] + u[2] - middle[2]];
                        let od = dot(o, d);
                        let mut out = [o[0] - od * d[0], o[1] - od * d[1], o[2] - od * d[2]];
                        let olen = dot(out, out).sqrt();
                        if olen > 1e-3 {
                            out = out.map(|v| v / olen);
                        }
                        let mut dir = [out[0] + 0.6 * up_perp[0], out[1] + 0.6 * up_perp[1], out[2] + 0.6 * up_perp[2]];
                        let dlen = dot(dir, dir).sqrt();
                        if dlen > 1e-3 {
                            dir = dir.map(|v| v / dlen);
                            let lift = amp * lat * profile;
                            for a in 0..3 {
                                moved[a] += lift * dir[a];
                            }
                        }
                    }
                    self.disp[idx] = moved;
                }
            }
        }
    }

    fn clamp_cabin(&mut self, spec: &Spec) {
        let margin = SQRT3 * self.step;
        for z in 0..self.dims[2] {
            let cz = self.centre(z);
            let gz = (spec.cabin_min[2] - cz).max(cz - spec.cabin_max[2]).max(0.0);
            for y in 0..self.dims[1] {
                let cy = self.centre(y);
                let gy = (spec.cabin_min[1] - cy).max(cy - spec.cabin_max[1]).max(0.0);
                for x in 0..self.dims[0] {
                    let cx = self.centre(x);
                    let gx = (spec.cabin_min[0] - cx).max(cx - spec.cabin_max[0]).max(0.0);
                    let idx = self.index(x, y, z);
                    let u = self.disp[idx];
                    let len2 = dot(u, u);
                    if len2 == 0.0 {
                        continue;
                    }
                    let room = 0.8 * ((gx * gx + gy * gy + gz * gz).sqrt() - margin).max(0.0);
                    if len2 > room * room {
                        let k = room / len2.sqrt();
                        self.disp[idx] = u.map(|v| v * k);
                    }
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

    fn measure_strain(&mut self) {
        let n = self.disp.len();
        self.strain.clear();
        self.strain.resize(n, 0.0);
        for z in 0..self.dims[2] {
            for y in 0..self.dims[1] {
                for x in 0..self.dims[0] {
                    let j = self.gradient(x, y, z);
                    let squeeze = (-(j[0][0] + j[1][1] + j[2][2])).max(0.0);
                    let (w01, w02, w12) = (0.5 * (j[0][1] - j[1][0]), 0.5 * (j[0][2] - j[2][0]), 0.5 * (j[1][2] - j[2][1]));
                    let turn = (2.0 * (w01 * w01 + w02 * w02 + w12 * w12)).sqrt();
                    let idx = self.index(x, y, z);
                    self.strain[idx] = (0.5 * squeeze + 2.0 * turn).clamp(0.0, 1.0);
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

/// Builds the field from the `count` records last written into `crash_field_impacts_room`. Returns its texel count,
/// or 0 when the input was refused (the previous field stays).
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn crash_field_build(
    bx: u32, by: u32, bz: u32, per: f32,
    min_x: f32, min_y: f32, min_z: f32, max_x: f32, max_y: f32, max_z: f32,
    half_res: u32, count: u32,
) -> u32 {
    DOOR.with_borrow_mut(|door| {
        let count = count as usize;
        if count > MAX_IMPACTS || count * IMPACT_FLOATS > door.input.len() {
            return 0;
        }
        let mut impacts = Vec::with_capacity(count);
        for record in door.input[..count * IMPACT_FLOATS].as_chunks::<IMPACT_FLOATS>().0 {
            impacts.push(Impact::read(record));
        }
        let spec = Spec { body: [bx, by, bz], per, cabin_min: [min_x, min_y, min_z], cabin_max: [max_x, max_y, max_z], half_res: half_res != 0 };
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
        Spec { body: [47, 18, 23], per: 4.0, cabin_min: [60.0, 18.0, 16.0], cabin_max: [128.0, 72.0, 76.0], half_res }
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
        let hit = front_hit(120.0);
        f.build(&car(false), &[hit]).unwrap();
        let severity = impact_severity(hit.closing_speed, hit.impulse);
        let plane = crush_cells(hit.closing_speed, hit.impulse) * 4.0;
        let reach = (2.5 + 10.5 * severity.sqrt()) * 4.0;
        // A rounded nose: before the blow the skin near the struck point spans `plane` fine cells along the blow.
        // After it, every texel of that cap within the footprint sits within RESIDUAL of the plane: flat, not round.
        let (mut before_lo, mut before_hi, mut after_lo, mut after_hi) = (f32::MAX, f32::MIN, f32::MAX, f32::MIN);
        let mut crest_lift = 0f32;
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    let c = [f.centre(x), f.centre(y), f.centre(z)];
                    let lateral = ((c[1] - hit.point[1]).powi(2) + (c[2] - hit.point[2]).powi(2)).sqrt();
                    let h = hit.point[0] - c[0];
                    let u = f.disp[f.index(x, y, z)];
                    if lateral < 0.4 * reach && h < plane {
                        let moved = h - u[0];
                        before_lo = before_lo.min(h);
                        before_hi = before_hi.max(h);
                        after_lo = after_lo.min(moved);
                        after_hi = after_hi.max(moved);
                    }
                    // The first fold's crest: just behind the plane, near the struck point's height, pushed outward.
                    let crest = h - plane;
                    if lateral < 0.3 * reach && crest > 0.0 && crest < 2.0 * f.step.max(0.55 * plane) {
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
        assert!(crest_lift > 0.3 * 0.45 * plane, "the sheet behind the crush lifts only {crest_lift}");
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
    fn strain_peaks_on_the_fold_not_across_the_face() {
        let mut f = Field::default();
        let hit = front_hit(120.0);
        f.build(&car(false), &[hit]).unwrap();
        let severity = impact_severity(hit.closing_speed, hit.impulse);
        let plane = crush_cells(hit.closing_speed, hit.impulse) * 4.0;
        let reach = (2.5 + 10.5 * severity.sqrt()) * 4.0;
        let crest_half = f.step.max(0.55 * plane);
        let fold_end = 2.0 * crest_half + 2.0 * 0.8 * crest_half;
        let (mut face, mut faces, mut fold, mut folds) = (0f32, 0, 0f32, 0);
        let (mut best, mut best_h) = (0f32, 0f32);
        for z in 0..f.dims[2] {
            for y in 0..f.dims[1] {
                for x in 0..f.dims[0] {
                    let c = [f.centre(x), f.centre(y), f.centre(z)];
                    let lateral = ((c[1] - hit.point[1]).powi(2) + (c[2] - hit.point[2]).powi(2)).sqrt();
                    if lateral > 0.4 * reach {
                        continue;
                    }
                    let h = hit.point[0] - c[0];
                    let s = f.strain[f.index(x, y, z)];
                    if h < plane - f.step {
                        face += s;
                        faces += 1;
                    } else if h < plane + fold_end {
                        fold += s;
                        folds += 1;
                    }
                    if s > best {
                        best = s;
                        best_h = h;
                    }
                }
            }
        }
        let (face, fold) = (face / faces as f32, fold / folds as f32);
        assert!(fold > 1.3 * face, "fold strain {fold} against face {face}");
        // The wrinkle detail starts at 0.12 and bare steel at 0.54: the flat face wrinkles, the fold shows steel.
        assert!(face > 0.12 && face < 0.54, "face strain {face}");
        assert!(best > 0.54, "peak strain {best}");
        assert!(best_h > plane - f.step && best_h < plane + fold_end + f.step, "peak strain at {best_h}, plane {plane}");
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
}
