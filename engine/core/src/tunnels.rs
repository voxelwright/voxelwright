//! Place-agnostic streamed twin-bore architectural road tunnels (`TUN1`, #1505).
//!
//! Replaces hardcoded Broadway Tunnel coordinates in `core.wasm` with a generic `TUN1` binary
//! pack streamed from each Place's manifest (`place.json`). Supports arbitrary origin, orientation,
//! length, piecewise C1 Hermite roadbed elevation profiles, bore taper, portals, walkways,
//! 2.5 cm fine grading, and 1.25 cm galvanized handrails.

use crate::kinds::*;
use crate::scratch::Run;
use crate::tree::{Kind, SIDE};

/// Wire magic `'TUN1'` (`0x314E_5554`).
pub const MAGIC_TUN1: u32 = 0x314E_5554;
pub const TUN1_VERSION: u32 = 1;

const MAX_TUNNELS: usize = 64;
const MAX_PROFILE_KNOTS: usize = 64;

/// One knot along a piecewise C1 Hermite roadbed elevation profile `(d, y, slope)` in 10 cm cells.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ProfileKnot {
    pub d: f32,
    pub y: f32,
    pub slope: f32,
}

/// A streamed twin-bore architectural tunnel specification (100% data-driven, zero hardcoded coordinates).
#[derive(Clone, Debug)]
pub struct TunnelSpec {
    /// Entry portal center in Place-local integer 10 cm cells.
    pub px_i: i32,
    pub pz_i: i32,
    /// Sub-cell fractional offset of entry portal center.
    pub px_f: f32,
    pub pz_f: f32,
    /// Unit longitudinal axis `(ux, uz)` from entry (`d = 0`) to exit (`d = len`).
    pub ux: f32,
    pub uz: f32,
    /// Unit lateral axis `(vx, vz)` perpendicular to `(ux, uz)`.
    pub vx: f32,
    pub vz: f32,
    /// Total bore length in 10 cm cells.
    pub len: f32,
    /// Clear ceiling height above roadbed in 10 cm cells.
    pub crown: i32,
    /// Entry & exit portal facade heights above roadbed in 10 cm cells.
    pub entry_portal_h: i32,
    pub exit_portal_h: i32,
    /// Bore center lateral offset & half-width at entry (`d = 0`) and exit (`d = len`), in 10 cm cells.
    pub entry_bore_off: f32,
    pub exit_bore_off: f32,
    pub entry_bore_half: f32,
    pub exit_bore_half: f32,
    /// Exterior approach extents before entry (`approach_entry >= 0`) and after exit (`approach_exit >= 0`), in cells.
    pub approach_entry: f32,
    pub approach_exit: f32,
    /// Piecewise C1 Hermite roadbed height knots (at least 2 knots, strictly increasing `d`).
    pub knots: Vec<ProfileKnot>,
    /// Precomputed conservative world-space AABB for O(1) rejection.
    pub x0: i32,
    pub x1: i32,
    pub z0: i32,
    pub z1: i32,
}

#[inline]
fn hermite(t: f32, y0: f32, y1: f32, m0: f32, m1: f32, span: f32) -> f32 {
    let t2 = t * t;
    let t3 = t2 * t;
    (2.0 * t3 - 3.0 * t2 + 1.0) * y0
        + (t3 - 2.0 * t2 + t) * (m0 * span)
        + (-2.0 * t3 + 3.0 * t2) * y1
        + (t3 - t2) * (m1 * span)
}

#[inline]
fn median_half(dist_out: f32, base_half: f32) -> f32 {
    if dist_out < 0.0 || dist_out > 135.0 {
        return -1.0;
    }
    if dist_out <= 110.0 {
        base_half
    } else {
        base_half * ((135.0 - dist_out) / 25.0).sqrt()
    }
}

impl TunnelSpec {
    /// Computes conservative world-space AABB from origin, axes, length, and approach extents.
    pub fn recompute_bounds(&mut self) {
        let d_lo = -(self.approach_entry + 10.0);
        let d_hi = self.len + self.approach_exit + 10.0;
        let w_lo = -130.0f32;
        let w_hi = 146.0f32;
        let (mut min_x, mut max_x) = (f32::INFINITY, f32::NEG_INFINITY);
        let (mut min_z, mut max_z) = (f32::INFINITY, f32::NEG_INFINITY);
        for d in [d_lo, d_hi] {
            for w in [w_lo, w_hi] {
                let x = self.px_i as f32 + self.px_f + d * self.ux + w * self.vx;
                let z = self.pz_i as f32 + self.pz_f + d * self.uz + w * self.vz;
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                min_z = min_z.min(z);
                max_z = max_z.max(z);
            }
        }
        self.x0 = min_x.floor() as i32 - 2;
        self.x1 = max_x.ceil() as i32 + 2;
        self.z0 = min_z.floor() as i32 - 2;
        self.z1 = max_z.ceil() as i32 + 2;
    }

    /// Translates this tunnel into a Place-local `(0, 0, 0)` origin frame.
    pub fn apply_origin(&mut self, ox: i32, oy: i32, oz: i32) {
        if ox == 0 && oy == 0 && oz == 0 {
            return;
        }
        self.px_i = self.px_i.saturating_sub(ox);
        self.pz_i = self.pz_i.saturating_sub(oz);
        if oy != 0 {
            for k in &mut self.knots {
                k.y -= oy as f32;
            }
        }
        self.recompute_bounds();
    }

    #[inline]
    pub fn local_f(&self, xf: f32, zf: f32) -> (f32, f32) {
        let dx = xf - self.px_f;
        let dz = zf - self.pz_f;
        (dx * self.ux + dz * self.uz, dx * self.vx + dz * self.vz)
    }

    #[inline]
    pub fn local(&self, x: i32, z: i32) -> (f32, f32) {
        self.local_f((x - self.px_i) as f32 + 0.5, (z - self.pz_i) as f32 + 0.5)
    }

    #[inline]
    pub fn floor_y(&self, d: f32) -> f32 {
        if self.knots.is_empty() {
            return 0.0;
        }
        if d <= self.knots[0].d {
            return self.knots[0].y;
        }
        let last = self.knots.len() - 1;
        if d >= self.knots[last].d {
            return self.knots[last].y;
        }
        for i in 0..last {
            let a = self.knots[i];
            let b = self.knots[i + 1];
            if d < b.d {
                let span = (b.d - a.d).max(1e-6);
                let t = (d - a.d) / span;
                return hermite(t, a.y, b.y, a.slope, b.slope, span);
            }
        }
        self.knots[last].y
    }

    #[inline]
    pub fn bore_dims(&self, d: f32) -> (f32, f32) {
        let t = (d / self.len.max(1.0)).clamp(0.0, 1.0);
        (
            self.entry_bore_off + (self.exit_bore_off - self.entry_bore_off) * t,
            self.entry_bore_half + (self.exit_bore_half - self.entry_bore_half) * t,
        )
    }

    #[inline]
    pub fn near(&self, x: i32, z: i32) -> bool {
        if x < self.x0 || x > self.x1 || z < self.z0 || z > self.z1 {
            return false;
        }
        let (d, w) = self.local(x, z);
        (-self.approach_entry - 5.0..=self.len + self.approach_exit + 10.0).contains(&d)
            && (-122.0..=138.0).contains(&w)
    }

    #[inline]
    pub fn sector_near(&self, x_min: i32, z_min: i32, x_max: i32, z_max: i32) -> bool {
        if x_max < self.x0 || x_min > self.x1 || z_max < self.z0 || z_min > self.z1 {
            return false;
        }
        let (mut d_lo, mut d_hi) = (f32::INFINITY, f32::NEG_INFINITY);
        let (mut w_lo, mut w_hi) = (f32::INFINITY, f32::NEG_INFINITY);
        for (cx, cz) in [(x_min, z_min), (x_max, z_min), (x_min, z_max), (x_max, z_max)] {
            let (d, w) = self.local(cx, cz);
            d_lo = d_lo.min(d);
            d_hi = d_hi.max(d);
            w_lo = w_lo.min(w);
            w_hi = w_hi.max(w);
        }
        d_hi >= -(self.approach_entry + 5.0)
            && d_lo <= self.len + self.approach_exit + 10.0
            && w_hi >= -122.0
            && w_lo <= 138.0
    }

    #[inline]
    pub fn on_surface(&self, x: i32, z: i32) -> bool {
        if x < self.x0 || x > self.x1 || z < self.z0 || z > self.z1 {
            return false;
        }
        let (d, w) = self.local(x, z);
        (-self.approach_entry..=self.len + self.approach_exit).contains(&d) && w.abs() <= 112.0
    }

    #[inline]
    pub fn surface_y(&self, x: i32, z: i32) -> i32 {
        if x < self.x0 || x > self.x1 || z < self.z0 || z > self.z1 {
            return i32::MIN;
        }
        let (d, w) = self.local(x, z);
        if !(-2.0..=self.len + 2.0).contains(&d) {
            return i32::MIN;
        }
        let (bore_off, bore_half) = self.bore_dims(d);
        let lw = (w.abs() - bore_off).abs();
        if lw >= bore_half {
            return i32::MIN;
        }
        (self.floor_y(d) + 0.5).floor() as i32 + 1
    }

    #[inline]
    pub fn span_y_range(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> Option<(i32, i32)> {
        if !self.sector_near(x0, z0, x1 - 1, z1 - 1) {
            return None;
        }
        let (mut d0, mut d1) = (f32::INFINITY, f32::NEG_INFINITY);
        for (cx, cz) in [(x0, z0), (x1 - 1, z0), (x0, z1 - 1), (x1 - 1, z1 - 1)] {
            let (d, _) = self.local(cx, cz);
            d0 = d0.min(d);
            d1 = d1.max(d);
        }
        let mut y_lo = self.floor_y(d0).min(self.floor_y(d1));
        let mut y_hi = self.floor_y(d0).max(self.floor_y(d1));
        for k in &self.knots {
            if k.d >= d0 && k.d <= d1 {
                y_lo = y_lo.min(k.y);
                y_hi = y_hi.max(k.y);
            }
        }
        let pad_hi = self.entry_portal_h.max(self.exit_portal_h).max(self.crown + 4);
        Some(((y_lo.floor() as i32) - 4, (y_hi.ceil() as i32) + pad_hi))
    }

    #[inline]
    fn road_kind(&self, d: f32, u_bore: f32, bore_half: f32, size: i32) -> Kind {
        if size == 1
            && (4.0..=self.len - 4.0).contains(&d)
            && u_bore >= bore_half - 8.0
            && u_bore < bore_half - 6.8
            && (d as i32).rem_euclid(120) < 6
        {
            return kind(STEEL, grey(11));
        }
        kind(CONCRETE, grey(10))
    }

    #[inline]
    fn approach_y(&self, d: f32, w: f32, ground_f: Option<f32>) -> f32 {
        let entry_y = self.floor_y(0.0);
        let exit_y = self.floor_y(self.len);
        if d < 0.0 {
            if let Some(g) = ground_f {
                let t = ((-d - 30.0) / 170.0).clamp(0.0, 1.0);
                let s = t * t * (3.0 - 2.0 * t);
                return entry_y * (1.0 - s) + g * s;
            }
            return entry_y;
        }
        if d > self.len {
            if w.abs() < 79.0 {
                if let Some(g) = ground_f {
                    let t = (((d - self.len) - 170.0) / 75.0).clamp(0.0, 1.0);
                    let s = t * t * (3.0 - 2.0 * t);
                    return exit_y * (1.0 - s) + g * s;
                }
            }
            return exit_y;
        }
        self.floor_y(d)
    }

    pub fn fine_rows(&self, x: i32, z: i32, low_y: i32, ground_f: f32, rows: &mut Vec<Run>) {
        if x < self.x0 || x > self.x1 || z < self.z0 || z > self.z1 {
            return;
        }
        let (d, w) = self.local(x, z);
        if !(-self.approach_entry..=self.len + self.approach_exit).contains(&d)
            || !(-116.0..=132.0).contains(&w)
        {
            return;
        }
        let y_hi = low_y + SIDE as i32;
        let fy = self.approach_y(d, w, Some(ground_f));
        let floor_g = (fy + 0.5).floor() as i32;
        if floor_g - 2 >= y_hi || floor_g + 112 < low_y {
            return;
        }
        let (bore_off, bore_half) = self.bore_dims(d);
        let u_bore = w.abs() - bore_off;
        let lw = u_bore.abs();
        let bx = (x - self.px_i) as f32;
        let bz = (z - self.pz_i) as f32;

        let emit_ramp = |rows: &mut Vec<Run>, top_f: f32, coarse_top: i32, surf_kind: Kind| {
            let top4 = ((top_f + 1.0) * 4.0).round() as i32;
            let y = top4.div_euclid(4);
            let fill = top4.rem_euclid(4);
            if fill != 0 && y >= low_y && y < y_hi {
                let (lo, hi, k) = if y <= coarse_top { (fill, 4, 0) } else { (0, fill, surf_kind) };
                for sy in lo..hi {
                    for sz in 0..4 {
                        rows.push(Run {
                            x0: x * 4,
                            x1: x * 4 + 4,
                            y: y * 4 + sy,
                            z: z * 4 + sz,
                            kind: k,
                        });
                    }
                }
            }
        };

        let in_bore_road = (0.0..=self.len).contains(&d)
            && u_bore > -bore_half + 3.0
            && u_bore < bore_half - 7.0;
        let in_entry_road = (-self.approach_entry..-3.0).contains(&d)
            && w.abs() < 88.0
            && w.abs() > median_half(-d, 8.0) + 0.5;
        let in_exit_road = (self.len + 3.0..=self.len + self.approach_exit).contains(&d)
            && w.abs() < 79.0
            && w.abs() > median_half(d - self.len, 8.0) + 0.5;
        if in_bore_road {
            emit_ramp(rows, fy, floor_g, self.road_kind(d, u_bore, bore_half, 1));
        } else if in_entry_road || in_exit_road {
            emit_ramp(rows, fy, floor_g, kind(ASPHALT, OWN));
        } else if (14.5..=self.len - 14.5).contains(&d) {
            if u_bore > -bore_half + 0.8 && u_bore <= -bore_half + 2.2 {
                let k = if u_bore >= -bore_half + 1.8 {
                    kind(CONCRETE, colour(4, 3))
                } else {
                    kind(CONCRETE, grey(4))
                };
                emit_ramp(rows, fy + 3.0, floor_g + 3, k);
            } else if u_bore >= bore_half - 6.2 && u_bore < bore_half - 0.8 {
                let k = if u_bore <= bore_half - 5.6 {
                    kind(CONCRETE, colour(4, 3))
                } else {
                    kind(CONCRETE, grey(3))
                };
                emit_ramp(rows, fy + 5.0, floor_g + 5, k);
            }
        }

        let emit_xz_mask = |rows: &mut Vec<Run>,
                            mask: [u8; 4],
                            y_a: i32,
                            y_b: i32,
                            kind_at_y: &dyn Fn(i32) -> (Kind, Kind, Kind)| {
            let ya = y_a.max(low_y);
            let yb = y_b.min(y_hi - 1);
            if ya > yb {
                return;
            }
            if mask.iter().all(|&m| m == 0) || mask.iter().all(|&m| m == 0x0f) {
                return;
            }
            for y in ya..=yb {
                let (k_in, k_out, coarse) = kind_at_y(y);
                if k_in == k_out {
                    continue;
                }
                for (sz, &bits) in mask.iter().enumerate() {
                    let mut sx = 0usize;
                    while sx < 4 {
                        let inside = (bits >> sx) & 1 != 0;
                        let want = if inside { k_in } else { k_out };
                        let start = sx;
                        sx += 1;
                        while sx < 4 && (((bits >> sx) & 1 != 0) == inside) {
                            sx += 1;
                        }
                        if want == coarse {
                            continue;
                        }
                        for sy in 0..4 {
                            rows.push(Run {
                                x0: x * 4 + start as i32,
                                x1: x * 4 + sx as i32,
                                y: y * 4 + sy,
                                z: z * 4 + sz as i32,
                                kind: want,
                            });
                        }
                    }
                }
            }
        };

        if (14.5..=self.len - 14.5).contains(&d) {
            let on_inner_curb = (u_bore - (-bore_half + 3.0)).abs() < 0.78;
            let on_outer_walk = (u_bore - (bore_half - 7.0)).abs() < 0.78;
            let on_wall = (lw - bore_half).abs() < 0.78;
            let on_cornice = (lw - (bore_half - 4.0)).abs() < 0.78;
            let dm60 = d.rem_euclid(60.0);
            let on_beam = (24.0..=self.len - 24.0).contains(&d)
                && lw < bore_half - 4.5
                && (dm60 < 1.2 || (dm60 - 4.0).abs() < 1.0 || dm60 > 59.0);
            let threshold = d <= 360.0 || d >= self.len - 360.0;
            let (l_per, l_a, l_b) = if threshold { (36.0f32, 0.0f32, 24.0f32) } else { (60.0f32, 18.0f32, 42.0f32) };
            let ldm = d.rem_euclid(l_per);
            let on_lamp_d = (ldm >= l_a - 0.9 && ldm <= l_b + 0.9) || (l_a == 0.0 && ldm >= l_per - 0.9);
            let on_lamp = on_lamp_d
                && lw <= 4.3
                && ((lw - 2.2).abs() < 0.78
                    || (lw - 3.4).abs() < 0.78
                    || (ldm - l_a).abs() < 0.9
                    || (ldm - l_b).abs() < 0.9
                    || (l_a == 0.0 && ldm >= l_per - 0.9));

            if on_inner_curb || on_outer_walk || on_wall || on_cornice {
                let mut m_ic = [0u8; 4];
                let mut m_ow = [0u8; 4];
                let mut m_wl = [0u8; 4];
                let mut m_cn = [0u8; 4];
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (ds, ws) = self.local_f(xf, zf);
                        let (bo, bh) = self.bore_dims(ds);
                        let ub = ws.abs() - bo;
                        if ub <= -bh + 3.0 { m_ic[sz] |= 1 << sx; }
                        if ub >= bh - 7.0 { m_ow[sz] |= 1 << sx; }
                        if ub.abs() >= bh { m_wl[sz] |= 1 << sx; }
                        if ub.abs() >= bh - 4.0 { m_cn[sz] |= 1 << sx; }
                    }
                }
                if on_inner_curb {
                    let top4 = ((fy + 4.0) * 4.0).round() as i32;
                    let y_top = (top4 - 1).div_euclid(4);
                    let ya = (floor_g + 1).max(low_y);
                    let yb = y_top.max(floor_g + 3).min(y_hi - 1);
                    for y in ya..=yb {
                        let coarse = self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
                        let top_sub = (top4 - y * 4).clamp(0, 4);
                        for sy in 0..4i32 {
                            let k_in = if sy >= top_sub {
                                0
                            } else if y * 4 + sy >= top4 - 4 {
                                kind(CONCRETE, colour(4, 3))
                            } else {
                                kind(CONCRETE, grey(6))
                            };
                            for (sz, &bits) in m_ic.iter().enumerate() {
                                let mut sx = 0usize;
                                while sx < 4 {
                                    let inside = (bits >> sx) & 1 != 0;
                                    let want = if inside { k_in } else { 0 };
                                    let start = sx;
                                    sx += 1;
                                    while sx < 4 && (((bits >> sx) & 1 != 0) == inside) { sx += 1; }
                                    if want == coarse { continue; }
                                    rows.push(Run {
                                        x0: x * 4 + start as i32,
                                        x1: x * 4 + sx as i32,
                                        y: y * 4 + sy,
                                        z: z * 4 + sz as i32,
                                        kind: want,
                                    });
                                }
                            }
                        }
                    }
                }
                if on_outer_walk {
                    let top4 = ((fy + 6.0) * 4.0).round() as i32;
                    let y_top = (top4 - 1).div_euclid(4);
                    let ya = (floor_g + 1).max(low_y);
                    let yb = y_top.max(floor_g + 5).min(y_hi - 1);
                    for y in ya..=yb {
                        let coarse = self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
                        let top_sub = (top4 - y * 4).clamp(0, 4);
                        for sy in 0..4i32 {
                            let k_in = if sy >= top_sub {
                                0
                            } else if y * 4 + sy >= top4 - 4 {
                                kind(CONCRETE, colour(4, 3))
                            } else {
                                kind(CONCRETE, grey(6))
                            };
                            for (sz, &bits) in m_ow.iter().enumerate() {
                                let mut sx = 0usize;
                                while sx < 4 {
                                    let inside = (bits >> sx) & 1 != 0;
                                    let want = if inside { k_in } else { 0 };
                                    let start = sx;
                                    sx += 1;
                                    while sx < 4 && (((bits >> sx) & 1 != 0) == inside) { sx += 1; }
                                    if want == coarse { continue; }
                                    rows.push(Run {
                                        x0: x * 4 + start as i32,
                                        x1: x * 4 + sx as i32,
                                        y: y * 4 + sy,
                                        z: z * 4 + sz as i32,
                                        kind: want,
                                    });
                                }
                            }
                        }
                    }
                }
                if on_wall {
                    let cd = ((d + 450.0) / 900.0).floor() * 900.0;
                    let near_door = (600.0..=self.len - 600.0).contains(&d) && u_bore < 0.0 && (d - cd).abs() <= 13.5;
                    if !near_door {
                        let seam = (d as i32).rem_euclid(60) == 0;
                        let dy_lo = if u_bore > 0.0 { 5 } else { 3 };
                        emit_xz_mask(rows, m_wl, floor_g + dy_lo, floor_g + 43, &|y| {
                            let dy = y - floor_g;
                            let k_in = if dy <= 36 {
                                if seam && dy >= 5 { kind(CONCRETE, grey(6)) }
                                else if dy == 35 || dy == 36 { kind(CONCRETE, grey(7)) }
                                else if (u_bore > 0.0 && dy <= 6) || (u_bore <= 0.0 && dy <= 4) { kind(CONCRETE, grey(9)) }
                                else { kind(PLASTER, colour(3, 0)) }
                            } else {
                                kind(CONCRETE, grey(3))
                            };
                            (k_in, 0, self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                        });
                    }
                }
                if on_cornice {
                    let beam = (24.0..=self.len - 24.0).contains(&d) && (d as i32).rem_euclid(60) < 4;
                    let dy_top = if beam { 45 } else { 47 };
                    emit_xz_mask(rows, m_cn, floor_g + 44, floor_g + dy_top, &|y| {
                        (kind(CONCRETE, grey(5)), 0, self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                    });
                }
            }

            if on_beam {
                let mut m_bm = [0u8; 4];
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (ds, _) = self.local_f(xf, zf);
                        if ds.rem_euclid(60.0) < 4.0 { m_bm[sz] |= 1 << sx; }
                    }
                }
                emit_xz_mask(rows, m_bm, floor_g + self.crown - 2, floor_g + self.crown - 1, &|y| {
                    (kind(CONCRETE, grey(5)), 0, self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                });
            }

            let y_lamp = floor_g + self.crown - 1;
            if on_lamp && y_lamp >= low_y && y_lamp < y_hi {
                let coarse = self.kind_at(x, y_lamp, z, 1, Some(ground_f)).unwrap_or(0);
                let mut any_diff = false;
                let mut grid = [[0u16; 4]; 4];
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (ds, ws) = self.local_f(xf, zf);
                        let (bo, _) = self.bore_dims(ds);
                        let lws = (ws.abs() - bo).abs();
                        let dms = ds.rem_euclid(l_per);
                        let in_f = dms >= l_a && dms < l_b;
                        let k = if in_f && lws <= 2.2 {
                            kind(LAMP, 46)
                        } else if in_f && lws <= 3.4 {
                            kind(STEEL, grey(11))
                        } else {
                            0
                        };
                        grid[sz][sx] = k;
                        if k != coarse { any_diff = true; }
                    }
                }
                if any_diff {
                    for (sz, row) in grid.iter().enumerate() {
                        let mut sx = 0usize;
                        while sx < 4 {
                            let k = row[sx];
                            let start = sx;
                            sx += 1;
                            while sx < 4 && row[sx] == k { sx += 1; }
                            if k == coarse { continue; }
                            for sy in 0..4 {
                                rows.push(Run {
                                    x0: x * 4 + start as i32,
                                    x1: x * 4 + sx as i32,
                                    y: y_lamp * 4 + sy,
                                    z: z * 4 + sz as i32,
                                    kind: k,
                                });
                            }
                        }
                    }
                }
            }
        }

        let in_entry_arch = (-2.4..=14.0).contains(&d);
        let in_exit_arch = (self.len - 14.0..=self.len + 2.4).contains(&d);
        if in_entry_arch || in_exit_arch {
            for y in (floor_g + 26).max(low_y)..=(floor_g + 54).min(y_hi - 1) {
                let dy = y - floor_g;
                let rx = lw / bore_half;
                let ry = ((dy - 28).max(0)) as f32 / 20.0;
                let r2 = rx * rx + ry * ry;
                if !(0.76..=1.36).contains(&r2) {
                    continue;
                }
                let coarse = self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
                for sy in 0..4i32 {
                    let dyf = (dy as f32) + (sy as f32 + 0.5) * 0.25 - 0.5;
                    let rys = (dyf - 28.0).max(0.0) / 20.0;
                    let rys2 = rys * rys;
                    for sz in 0..4usize {
                        let zf = bz + (sz as f32 + 0.5) * 0.25;
                        let mut row_k = [0u16; 4];
                        let mut diff = false;
                        for sx in 0..4usize {
                            let xf = bx + (sx as f32 + 0.5) * 0.25;
                            let (ds, ws) = self.local_f(xf, zf);
                            let df_s = if in_entry_arch { ds } else { self.len - ds };
                            let (bo, bh) = self.bore_dims(ds);
                            let rxs = ((ws.abs() - bo).abs()) / bh;
                            let r2s = rxs * rxs + rys2;
                            let k = if r2s < 1.0 {
                                0
                            } else if r2s <= 1.24 && dyf < 54.0 && df_s >= -2.0 {
                                if df_s <= 4.0 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) }
                            } else if df_s >= -1.2 {
                                kind(CONCRETE, grey(4))
                            } else {
                                0
                            };
                            row_k[sx] = k;
                            if k != coarse { diff = true; }
                        }
                        if !diff { continue; }
                        let mut sx = 0usize;
                        while sx < 4 {
                            let k = row_k[sx];
                            let start = sx;
                            sx += 1;
                            while sx < 4 && row_k[sx] == k { sx += 1; }
                            if k == coarse { continue; }
                            rows.push(Run {
                                x0: x * 4 + start as i32,
                                x1: x * 4 + sx as i32,
                                y: y * 4 + sy,
                                z: z * 4 + sz as i32,
                                kind: k,
                            });
                        }
                    }
                }
            }
        }

        if d < 0.0 || d > self.len {
            let dist_out = if d < 0.0 { -d } else { d - self.len };
            let med_base = 8.0;
            let med_h = median_half(dist_out, med_base);
            if med_h > 0.0 && (w.abs() - med_h).abs() < 0.9 {
                let mut m = [0u8; 4];
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (ds, ws) = self.local_f(xf, zf);
                        let do_s = if ds < 0.0 { -ds } else { ds - self.len };
                        let mh = median_half(do_s, med_base);
                        if mh > 0.0 && ws.abs() <= mh { m[sz] |= 1 << sx; }
                    }
                }
                emit_xz_mask(rows, m, floor_g + 1, floor_g + 3, &|y| {
                    let dy = y - floor_g;
                    let k_in = if dy == 3 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(6)) };
                    (k_in, 0, self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                });
            }
            if d < -3.0 && dist_out <= 116.0 && (87.0..=107.0).contains(&w.abs()) {
                let wall_h_f = 5.0 + (1.0 - dist_out / 115.0).clamp(0.0, 1.0) * 13.0;
                let on_curb_edge = (w.abs() - 88.0).abs() < 0.8;
                let on_wall_in = (w.abs() - 96.0).abs() < 0.8;
                let on_wall_out = (w.abs() - 106.0).abs() < 0.8;
                if on_curb_edge || on_wall_in || on_wall_out {
                    let mut m_c = [0u8; 4];
                    let mut m_w = [0u8; 4];
                    for sz in 0..4usize {
                        let zf = bz + (sz as f32 + 0.5) * 0.25;
                        for sx in 0..4usize {
                            let xf = bx + (sx as f32 + 0.5) * 0.25;
                            let (ds, ws) = self.local_f(xf, zf);
                            if -ds <= 115.0 {
                                if ws.abs() >= 88.0 && ws.abs() < 96.0 { m_c[sz] |= 1 << sx; }
                                if ws.abs() >= 96.0 && ws.abs() <= 106.0 { m_w[sz] |= 1 << sx; }
                            }
                        }
                    }
                    if on_curb_edge {
                        emit_xz_mask(rows, m_c, floor_g + 1, floor_g + 5, &|y| {
                            let dy = y - floor_g;
                            let k_in = if dy == 5 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(6)) };
                            (k_in, 0, self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                        });
                    }
                    if on_wall_in || on_wall_out {
                        let wh = wall_h_f.floor() as i32;
                        emit_xz_mask(rows, m_w, floor_g + 6, floor_g + wh, &|y| {
                            let dy = y - floor_g;
                            let k_in = if dy >= wh - 1 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) };
                            (k_in, 0, self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                        });
                    }
                }
                if (96.0..=106.0).contains(&w.abs()) && dist_out <= 115.0 {
                    let wh = wall_h_f.floor() as i32;
                    emit_ramp(rows, fy + wall_h_f, floor_g + wh, kind(CONCRETE, grey(2)));
                }
            }
            if d > self.len + 3.0 && d <= self.len + 245.0 && (w.abs() - 86.0).abs() < 0.8 {
                let dw = d - self.len;
                let pilaster = dw <= 210.0 && (dw as i32).rem_euclid(60) < 5;
                if !pilaster {
                    let wall_top = if dw <= 190.0 { 108 } else { 108 - (((dw - 190.0) / 55.0) * 60.0) as i32 };
                    let mut m = [0u8; 4];
                    for sz in 0..4usize {
                        let zf = bz + (sz as f32 + 0.5) * 0.25;
                        for sx in 0..4usize {
                            let xf = bx + (sx as f32 + 0.5) * 0.25;
                            let (_, ws) = self.local_f(xf, zf);
                            if ws.abs() >= 86.0 { m[sz] |= 1 << sx; }
                        }
                    }
                    emit_xz_mask(rows, m, floor_g + 6, floor_g + wall_top, &|y| {
                        let dy = y - floor_g;
                        let k_in = if dy >= wall_top - 4 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) };
                        (k_in, 0, self.kind_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                    });
                }
            }
        }
    }

    pub fn rail_rows(&self, x: i32, z: i32, low_y: i32, rows: &mut Vec<Run>) {
        if x < self.x0 || x > self.x1 || z < self.z0 || z > self.z1 {
            return;
        }
        let (d, w) = self.local(x, z);
        if !(6.0..=self.len - 6.0).contains(&d) {
            return;
        }
        let (bore_off, bore_half) = self.bore_dims(d);
        let u_bore = w.abs() - bore_off;
        let target = bore_half - 6.45;
        if (u_bore - target).abs() > 0.85 {
            return;
        }
        let fy = self.floor_y(d);
        let fy8 = ((fy + 1.0) * 8.0).round() as i32;
        let y8_lo = low_y * 8;
        let y8_hi = (low_y + SIDE as i32) * 8;
        let post_lo = (fy8 + 40).max(y8_lo);
        let top_hi = (fy8 + 112).min(y8_hi);
        if post_lo >= top_hi {
            return;
        }
        let bx = (x - self.px_i) as f32;
        let bz = (z - self.pz_i) as f32;
        let rail_k = kind(STEEL, grey(3));
        let mut rail_mask = [0u8; 8];
        let mut post_mask = [0u8; 8];
        let mut any_rail = false;
        let mut any_post = false;
        for sz in 0..8usize {
            let zf = bz + (sz as f32 + 0.5) * 0.125;
            for sx in 0..8usize {
                let xf = bx + (sx as f32 + 0.5) * 0.125;
                let (ds, ws) = self.local_f(xf, zf);
                let (bo, bh) = self.bore_dims(ds);
                let ub = ws.abs() - bo;
                if (ub - (bh - 6.45)).abs() <= 0.26 {
                    rail_mask[sz] |= 1 << sx;
                    any_rail = true;
                    if ds.rem_euclid(24.0) <= 0.65 {
                        post_mask[sz] |= 1 << sx;
                        any_post = true;
                    }
                }
            }
        }
        if !any_rail && !any_post {
            return;
        }
        let emit_span = |rows: &mut Vec<Run>, mask: [u8; 8], a8: i32, b8: i32| {
            let lo = a8.max(y8_lo);
            let hi = b8.min(y8_hi);
            if lo >= hi { return; }
            for (sz, &bits) in mask.iter().enumerate() {
                if bits == 0 { continue; }
                let mut sx = 0usize;
                while sx < 8 {
                    if (bits >> sx) & 1 == 0 { sx += 1; continue; }
                    let start = sx;
                    sx += 1;
                    while sx < 8 && (bits >> sx) & 1 != 0 { sx += 1; }
                    for y8 in lo..hi {
                        rows.push(Run {
                            x0: x * 8 + start as i32,
                            x1: x * 8 + sx as i32,
                            y: y8,
                            z: z * 8 + sz as i32,
                            kind: rail_k,
                        });
                    }
                }
            }
        };
        if any_rail {
            emit_span(rows, rail_mask, fy8 + 107, fy8 + 111);
            emit_span(rows, rail_mask, fy8 + 75, fy8 + 79);
        }
        if any_post {
            emit_span(rows, post_mask, fy8 + 40, fy8 + 111);
        }
    }

    pub fn kind_at(&self, x: i32, mid: i32, z: i32, size: i32, ground_f: Option<f32>) -> Option<Kind> {
        if x < self.x0 || x > self.x1 || z < self.z0 || z > self.z1 {
            return None;
        }
        let (d, w) = self.local(x, z);
        if !(-self.approach_entry..=self.len + self.approach_exit).contains(&d)
            || !(-116.0..=132.0).contains(&w)
        {
            return None;
        }
        let fy = self.approach_y(d, w, ground_f);
        let floor_g = (fy + 0.5).floor() as i32;
        let dy = mid - floor_g;

        if d < -3.0 {
            let dist_out = -d;
            if dy < -3 || dy > 22 {
                return None;
            }
            let med_h = median_half(dist_out, 8.0);
            if med_h > 0.0 && w.abs() <= med_h {
                if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
                if dy <= 3 {
                    if dy == 3 && w.abs() >= med_h - 1.3 { return Some(kind(CONCRETE, colour(4, 3))); }
                    return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
                }
                if dist_out >= 122.0 && dist_out <= 134.0 && w.abs() <= (med_h - 1.0).max(1.2) && dy <= 8 {
                    return Some(if dy == 6 { kind(STEEL, grey(12)) } else { kind(CONCRETE, colour(4, 4)) });
                }
                if dist_out >= 117.0 && dist_out <= 121.0 && w.abs() <= 1.2 && dy <= 14 {
                    return Some(if dy >= 11 { kind(CONCRETE, colour(4, 4)) } else { kind(STEEL, grey(3)) });
                }
                return None;
            }
            if dist_out <= 115.0 && (88.0..=106.0).contains(&w.abs()) {
                let wall_h = 5 + ((1.0 - dist_out / 115.0).clamp(0.0, 1.0) * 13.0) as i32;
                if w.abs() < 96.0 {
                    if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
                    if dy <= 5 {
                        if dy == 5 && w.abs() <= 89.4 { return Some(kind(CONCRETE, colour(4, 3))); }
                        return Some(if dy == 5 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
                    }
                    return Some(0);
                }
                if dy <= 0 { return Some(kind(CONCRETE, grey(6))); }
                if dy <= wall_h {
                    return Some(if dy >= wall_h - 1 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) });
                }
                return None;
            }
            if w.abs() < 88.0 {
                if (-1..=0).contains(&dy) { return Some(kind(ASPHALT, OWN)); }
                if (-3..-1).contains(&dy) { return Some(kind(CONCRETE, grey(8))); }
                if (1..=4).contains(&dy) { return Some(0); }
            }
            return None;
        }

        if d > self.len + 3.0 {
            let dw = d - self.len;
            if dy < -3 || dy > 112 {
                return None;
            }
            let med_h = median_half(dw, 8.0);
            if med_h > 0.0 && w.abs() <= med_h {
                if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
                if dy <= 3 {
                    if dy == 3 && w.abs() >= med_h - 1.3 { return Some(kind(CONCRETE, colour(4, 3))); }
                    return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
                }
                if dw >= 122.0 && dw <= 134.0 && w.abs() <= (med_h - 1.0).max(1.2) && dy <= 8 {
                    return Some(if dy == 6 { kind(STEEL, grey(12)) } else { kind(CONCRETE, colour(4, 4)) });
                }
                if dw >= 117.0 && dw <= 121.0 && w.abs() <= 1.2 && dy <= 14 {
                    return Some(if dy >= 11 { kind(CONCRETE, colour(4, 4)) } else { kind(STEEL, grey(3)) });
                }
                return None;
            }
            if w.abs() < 79.0 {
                if (-1..=0).contains(&dy) { return Some(kind(ASPHALT, OWN)); }
                if (-3..-1).contains(&dy) { return Some(kind(CONCRETE, grey(8))); }
                if (1..=14).contains(&dy) { return Some(0); }
                return None;
            }
            if (79.0..=108.0).contains(&w.abs()) {
                let wall_top = if dw <= 190.0 { 108 } else { 108 - (((dw - 190.0) / 55.0) * 60.0) as i32 };
                let pilaster = dw <= 210.0 && (dw as i32).rem_euclid(60) < 5;
                let wall_inner = if pilaster { 83.5 } else { 86.0 };
                if w.abs() < wall_inner {
                    if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
                    if dy <= 5 {
                        if dy == 5 && w.abs() <= 80.4 { return Some(kind(CONCRETE, colour(4, 3))); }
                        return Some(if dy == 5 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
                    }
                    if dy <= wall_top { return Some(0); }
                    return None;
                }
                if dy <= 0 { return Some(kind(CONCRETE, grey(6))); }
                if dy <= wall_top {
                    if dy >= wall_top - 4 { return Some(kind(CONCRETE, grey(2))); }
                    if pilaster { return Some(kind(CONCRETE, grey(3))); }
                    return Some(kind(CONCRETE, grey(4)));
                }
            }
            return None;
        }

        let in_entry_portal = d <= 14.0;
        let in_exit_portal = d >= self.len - 14.0;
        let in_portal = in_entry_portal || in_exit_portal;
        if in_exit_portal && !(-108.0..=108.0).contains(&w) {
            return None;
        }

        let (bore_off, bore_half) = self.bore_dims(d);
        let outer_limit = bore_off + bore_half + 10.0;
        if !in_portal && w.abs() > outer_limit {
            return None;
        }

        let p_h = if in_entry_portal { self.entry_portal_h } else { self.exit_portal_h };
        let max_dy = if in_portal { p_h } else { self.crown + 3 };
        if dy < -4 || dy > max_dy {
            return None;
        }

        let u_bore = w.abs() - bore_off;
        let lw = u_bore.abs();
        let d_face = if in_entry_portal { d } else { self.len - d };

        let arch_r2 = if dy <= 28 {
            let rx = lw / bore_half;
            rx * rx
        } else {
            let rx = lw / bore_half;
            let ry = (dy - 28) as f32 / 20.0;
            rx * rx + ry * ry
        };
        let in_bore = if d_face <= 14.0 {
            dy >= 1 && dy <= self.crown && arch_r2 < 1.0
        } else {
            let clear_half = if dy <= 43 { bore_half } else { bore_half - 4.0 };
            dy >= 1 && dy < self.crown && lw < clear_half
        };

        if in_portal && d_face < 0.0 {
            if dy <= 0 {
                if u_bore > -bore_half + 3.0 && u_bore < bore_half - 7.0 && dy == 0 {
                    return Some(kind(ASPHALT, OWN));
                }
                if (-3..0).contains(&dy) && w.abs() <= outer_limit {
                    return Some(kind(CONCRETE, grey(8)));
                }
                return None;
            }
            let med_base = 8.0;
            if w.abs() <= med_base && dy <= 3 && d_face < -1.2 {
                if dy == 3 && w.abs() >= med_base - 1.3 { return Some(kind(CONCRETE, colour(4, 3))); }
                return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
            }
            if in_bore { return Some(0); }
            if dy >= p_h - 6 && d_face >= -2.5 { return Some(kind(CONCRETE, grey(2))); }
            if dy < 54 && arch_r2 >= 1.0 && arch_r2 <= 1.24 && d_face >= -2.0 {
                return Some(kind(CONCRETE, grey(2)));
            }
            if w.abs() <= 26.0 && (53..=60).contains(&dy) && d_face >= -1.8 {
                return Some(kind(STEEL, colour(9, 5)));
            }
            if in_entry_portal && (31.0..=90.0).contains(&w.abs()) && (55..=60).contains(&dy) && d_face >= -1.6 {
                return Some(kind(CONCRETE, colour(3, 6)));
            }
            if in_exit_portal && w.abs() <= 86.0 && (64..=77).contains(&dy) && d_face >= -1.4
                && !(26.0..=30.0).contains(&w.abs())
            {
                return Some(if dy % 3 == 0 { kind(STEEL, grey(12)) } else { kind(CONCRETE, grey(3)) });
            }
            if d_face >= -1.2 {
                if size == 1 && dy % 8 == 0 { return Some(kind(CONCRETE, grey(6))); }
                return Some(kind(CONCRETE, grey(4)));
            }
            if w.abs() <= 88.0 && dy > 3 && dy < p_h - 6 { return Some(0); }
            return None;
        }

        if dy <= 0 {
            if lw < bore_half {
                return Some(if dy == 0 {
                    self.road_kind(d, u_bore, bore_half, size)
                } else {
                    kind(CONCRETE, grey(8))
                });
            }
            if w.abs() <= outer_limit || in_portal {
                return Some(kind(CONCRETE, grey(6)));
            }
            return None;
        }

        if in_bore {
            if u_bore >= bore_half - 7.0 && dy <= 5 {
                if dy == 5 {
                    return Some(if u_bore <= bore_half - 5.6 {
                        kind(CONCRETE, colour(4, 3))
                    } else {
                        kind(CONCRETE, grey(3))
                    });
                }
                return Some(kind(CONCRETE, grey(6)));
            }
            if u_bore <= -bore_half + 3.0 && dy <= 3 {
                if dy == 3 {
                    return Some(if u_bore >= -bore_half + 1.8 {
                        kind(CONCRETE, colour(4, 3))
                    } else {
                        kind(CONCRETE, grey(4))
                    });
                }
                return Some(kind(CONCRETE, grey(6)));
            }
            if (10.0..=self.len - 10.0).contains(&d) && lw <= 3.6 && dy >= self.crown - 2 {
                let di = d as i32;
                let threshold = d <= 360.0 || d >= self.len - 360.0;
                let in_fixture = if threshold {
                    di.rem_euclid(36) < 24
                } else {
                    let dm = di.rem_euclid(60);
                    (18..42).contains(&dm)
                };
                if in_fixture {
                    if lw <= 2.2 && dy == self.crown - 1 { return Some(kind(LAMP, 46)); }
                    if dy == self.crown - 1 { return Some(kind(STEEL, grey(11))); }
                }
            }
            if (24.0..=self.len - 24.0).contains(&d) && dy >= self.crown - 2 && (d as i32).rem_euclid(60) < 4 {
                return Some(kind(CONCRETE, grey(6)));
            }
            return Some(0);
        }

        if in_portal && d_face <= 8.0 {
            if dy >= p_h - 6 { return Some(kind(CONCRETE, grey(2))); }
            if dy < 54 && arch_r2 >= 1.0 && arch_r2 <= 1.24 && d_face <= 4.0 {
                return Some(kind(CONCRETE, grey(2)));
            }
            if in_exit_portal && d_face <= 3.0 && w.abs() <= 78.0 && (64..=77).contains(&dy)
                && !(26.0..=30.0).contains(&w.abs())
            {
                return Some(if dy % 3 == 0 { kind(STEEL, grey(12)) } else { kind(CONCRETE, grey(3)) });
            }
            if size == 1 && d_face < 1.2 && dy % 8 == 0 { return Some(kind(CONCRETE, grey(6))); }
            return Some(kind(CONCRETE, grey(4)));
        }

        let in_central_pier = w.abs() <= bore_off - bore_half + 1.0;
        let in_vault_shell = in_central_pier
            || (d_face <= 14.0 && arch_r2 <= 1.35)
            || (d_face > 14.0 && dy <= self.crown + 3 && w.abs() <= outer_limit);
        if !in_vault_shell {
            return None;
        }

        if (600.0..=self.len - 600.0).contains(&d) && in_central_pier && u_bore >= -bore_half - 3.0 {
            let cd = ((d + 450.0) / 900.0).floor() * 900.0;
            let ds = d - cd;
            let dd = ds.abs();
            if dd <= 13.0 {
                if dd <= 5.2 && (4..=24).contains(&dy) {
                    if u_bore >= -bore_half - 1.2 { return Some(0); }
                    if dy == 13 && dd <= 4.2 { return Some(kind(STEEL, colour(4, 3))); }
                    return Some(kind(STEEL, colour(10, 8)));
                }
                if ((dd > 5.2 && dd <= 6.8 && (4..=25).contains(&dy)) || (dd <= 6.8 && dy == 25))
                    && u_bore >= -bore_half - 1.5
                {
                    return Some(kind(STEEL, grey(11)));
                }
                if dd <= 3.2 && (dy == 26 || dy == 27) && u_bore >= -bore_half - 1.2 {
                    return Some(kind(LAMP, colour(8, 3)));
                }
                if (8.0..=12.2).contains(&ds) && (8..=18).contains(&dy) && u_bore >= -bore_half - 1.2 {
                    return Some(kind(STEEL, colour(0, 4)));
                }
            }
        }

        let near_wall_face = lw <= bore_half + 3.0 || (in_central_pier && u_bore >= -bore_half - 2.5);
        if dy <= 36 && near_wall_face {
            if size == 1 && (d as i32).rem_euclid(60) == 0 && dy >= 5 { return Some(kind(CONCRETE, grey(6))); }
            if dy == 35 || dy == 36 { return Some(kind(CONCRETE, grey(7))); }
            if (u_bore > 0.0 && dy == 6) || (u_bore <= 0.0 && dy == 4) { return Some(kind(CONCRETE, grey(9))); }
            if dy >= 4 { return Some(kind(PLASTER, colour(3, 0))); }
            return Some(kind(CONCRETE, grey(5)));
        }

        if dy >= self.crown {
            if lw <= 2.2 && (10.0..=self.len - 10.0).contains(&d) {
                let di = d as i32;
                let threshold = d <= 360.0 || d >= self.len - 360.0;
                let in_fixture = if threshold { di.rem_euclid(36) < 24 } else { (18..42).contains(&di.rem_euclid(60)) };
                if in_fixture && dy == self.crown { return Some(kind(STEEL, grey(11))); }
            }
            if lw < 12.0 && dy == self.crown { return Some(kind(CONCRETE, grey(5))); }
            return Some(kind(CONCRETE, grey(4)));
        }
        if dy >= 44 { return Some(kind(CONCRETE, grey(5))); }
        Some(kind(CONCRETE, grey(3)))
    }
}

/// Collection of streamed architectural tunnels for the active Place (empty until `TUN1` is loaded).
#[derive(Default, Clone, Debug)]
pub struct Tunnels {
    pub specs: Vec<TunnelSpec>,
}

impl Tunnels {
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.specs.is_empty()
    }

    pub fn heap_bytes(&self) -> usize {
        self.specs.capacity() * std::mem::size_of::<TunnelSpec>()
            + self.specs.iter().map(|s| s.knots.capacity() * std::mem::size_of::<ProfileKnot>()).sum::<usize>()
    }

    pub fn apply_origin(&mut self, ox: i32, oy: i32, oz: i32) {
        for t in &mut self.specs {
            t.apply_origin(ox, oy, oz);
        }
    }

    #[inline]
    pub fn near(&self, x: i32, z: i32) -> bool {
        !self.specs.is_empty() && self.specs.iter().any(|t| t.near(x, z))
    }

    #[inline]
    pub fn sector_near(&self, x_min: i32, z_min: i32, x_max: i32, z_max: i32) -> bool {
        !self.specs.is_empty() && self.specs.iter().any(|t| t.sector_near(x_min, z_min, x_max, z_max))
    }

    #[inline]
    pub fn on_surface(&self, x: i32, z: i32) -> bool {
        !self.specs.is_empty() && self.specs.iter().any(|t| t.on_surface(x, z))
    }

    #[inline]
    pub fn surface_y(&self, x: i32, z: i32) -> i32 {
        for t in &self.specs {
            let y = t.surface_y(x, z);
            if y != i32::MIN {
                return y;
            }
        }
        i32::MIN
    }

    #[inline]
    pub fn kind_at(&self, x: i32, mid: i32, z: i32, size: i32, ground_f: Option<f32>) -> Option<Kind> {
        for t in &self.specs {
            if let Some(k) = t.kind_at(x, mid, z, size, ground_f) {
                return Some(k);
            }
        }
        None
    }

    #[inline]
    pub fn fine_rows(&self, x: i32, z: i32, low_y: i32, ground_f: f32, rows: &mut Vec<Run>) {
        for t in &self.specs {
            t.fine_rows(x, z, low_y, ground_f, rows);
        }
    }

    #[inline]
    pub fn rail_rows(&self, x: i32, z: i32, low_y: i32, rows: &mut Vec<Run>) {
        for t in &self.specs {
            t.rail_rows(x, z, low_y, rows);
        }
    }

    pub fn span_y_range(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> Option<(i32, i32)> {
        let mut out: Option<(i32, i32)> = None;
        for t in &self.specs {
            if let Some((lo, hi)) = t.span_y_range(x0, z0, x1, z1) {
                out = Some(match out {
                    Some((a, b)) => (a.min(lo), b.max(hi)),
                    None => (lo, hi),
                });
            }
        }
        out
    }

    /// Encodes tunnels in compact little-endian `TUN1` binary wire format.
    pub fn encode_tun1(&self) -> Vec<u8> {
        let count = self.specs.len().min(MAX_TUNNELS);
        let mut out = Vec::with_capacity(16 + count * 128);
        for w in [MAGIC_TUN1, TUN1_VERSION, count as u32, 0u32] {
            out.extend_from_slice(&w.to_le_bytes());
        }
        for t in &self.specs[..count] {
            let kn = t.knots.len().min(MAX_PROFILE_KNOTS);
            out.extend_from_slice(&t.px_i.to_le_bytes());
            out.extend_from_slice(&t.pz_i.to_le_bytes());
            out.extend_from_slice(&t.px_f.to_le_bytes());
            out.extend_from_slice(&t.pz_f.to_le_bytes());
            out.extend_from_slice(&t.ux.to_le_bytes());
            out.extend_from_slice(&t.uz.to_le_bytes());
            out.extend_from_slice(&t.vx.to_le_bytes());
            out.extend_from_slice(&t.vz.to_le_bytes());
            out.extend_from_slice(&t.len.to_le_bytes());
            out.extend_from_slice(&t.crown.to_le_bytes());
            out.extend_from_slice(&t.entry_portal_h.to_le_bytes());
            out.extend_from_slice(&t.exit_portal_h.to_le_bytes());
            out.extend_from_slice(&t.entry_bore_off.to_le_bytes());
            out.extend_from_slice(&t.exit_bore_off.to_le_bytes());
            out.extend_from_slice(&t.entry_bore_half.to_le_bytes());
            out.extend_from_slice(&t.exit_bore_half.to_le_bytes());
            out.extend_from_slice(&t.approach_entry.to_le_bytes());
            out.extend_from_slice(&t.approach_exit.to_le_bytes());
            out.extend_from_slice(&(kn as u32).to_le_bytes());
            for k in &t.knots[..kn] {
                out.extend_from_slice(&k.d.to_le_bytes());
                out.extend_from_slice(&k.y.to_le_bytes());
                out.extend_from_slice(&k.slope.to_le_bytes());
            }
        }
        out
    }

    /// Decodes a `TUN1` binary tunnel pack with strict validation (never panics).
    pub fn decode_tun1(bytes: &[u8]) -> Option<Self> {
        if bytes.len() < 16 || bytes.len() % 4 != 0 {
            return None;
        }
        let rd_u32 = |off: usize| -> Option<u32> {
            let s = bytes.get(off..off + 4)?;
            Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        };
        let rd_i32 = |off: usize| -> Option<i32> { rd_u32(off).map(|v| v as i32) };
        let rd_f32 = |off: usize| -> Option<f32> {
            let v = f32::from_bits(rd_u32(off)?);
            v.is_finite().then_some(v)
        };

        if rd_u32(0)? != MAGIC_TUN1 || rd_u32(4)? != TUN1_VERSION {
            return None;
        }
        let count = rd_u32(8)? as usize;
        if count > MAX_TUNNELS {
            return None;
        }
        let mut cursor = 16usize;
        let mut specs = Vec::with_capacity(count);
        for _ in 0..count {
            if cursor.checked_add(19 * 4)? > bytes.len() {
                return None;
            }
            let px_i = rd_i32(cursor)?;
            let pz_i = rd_i32(cursor + 4)?;
            let px_f = rd_f32(cursor + 8)?;
            let pz_f = rd_f32(cursor + 12)?;
            let ux = rd_f32(cursor + 16)?;
            let uz = rd_f32(cursor + 20)?;
            let vx = rd_f32(cursor + 24)?;
            let vz = rd_f32(cursor + 28)?;
            let len = rd_f32(cursor + 32)?;
            let crown = rd_i32(cursor + 36)?;
            let entry_portal_h = rd_i32(cursor + 40)?;
            let exit_portal_h = rd_i32(cursor + 44)?;
            let entry_bore_off = rd_f32(cursor + 48)?;
            let exit_bore_off = rd_f32(cursor + 52)?;
            let entry_bore_half = rd_f32(cursor + 56)?;
            let exit_bore_half = rd_f32(cursor + 60)?;
            let approach_entry = rd_f32(cursor + 64)?;
            let approach_exit = rd_f32(cursor + 68)?;
            let kn = rd_u32(cursor + 72)? as usize;
            cursor += 76;

            if !(len > 10.0 && crown >= 24 && crown <= 160 && kn >= 2 && kn <= MAX_PROFILE_KNOTS) {
                return None;
            }
            if entry_bore_half <= 5.0 || exit_bore_half <= 5.0 || approach_entry < 0.0 || approach_exit < 0.0 {
                return None;
            }
            if cursor.checked_add(kn.checked_mul(12)?)? > bytes.len() {
                return None;
            }
            let mut knots: Vec<ProfileKnot> = Vec::with_capacity(kn);
            for i in 0..kn {
                let d = rd_f32(cursor)?;
                let y = rd_f32(cursor + 4)?;
                let slope = rd_f32(cursor + 8)?;
                cursor += 12;
                if i > 0 && d <= knots[i - 1].d {
                    return None;
                }
                knots.push(ProfileKnot { d, y, slope });
            }
            let mut spec = TunnelSpec {
                px_i,
                pz_i,
                px_f,
                pz_f,
                ux,
                uz,
                vx,
                vz,
                len,
                crown,
                entry_portal_h,
                exit_portal_h,
                entry_bore_off,
                exit_bore_off,
                entry_bore_half,
                exit_bore_half,
                approach_entry,
                approach_exit,
                knots,
                x0: 0,
                x1: 0,
                z0: 0,
                z1: 0,
            };
            spec.recompute_bounds();
            specs.push(spec);
        }
        if cursor != bytes.len() {
            return None;
        }
        Some(Self { specs })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tun1_roundtrip_and_origin_translation() {
        let mut spec = TunnelSpec {
            px_i: 2000,
            pz_i: 3000,
            px_f: 0.0,
            pz_f: 0.5,
            ux: -1.0,
            uz: 0.0,
            vx: 0.0,
            vz: 1.0,
            len: 1000.0,
            crown: 48,
            entry_portal_h: 69,
            exit_portal_h: 87,
            entry_bore_off: 48.0,
            exit_bore_off: 47.0,
            entry_bore_half: 40.0,
            exit_bore_half: 39.0,
            approach_entry: 205.0,
            approach_exit: 250.0,
            knots: vec![
                ProfileKnot { d: 0.0, y: 100.0, slope: 0.0 },
                ProfileKnot { d: 1000.0, y: 120.0, slope: 0.0 },
            ],
            x0: 0,
            x1: 0,
            z0: 0,
            z1: 0,
        };
        spec.recompute_bounds();
        let pack = Tunnels { specs: vec![spec] };
        let wire = pack.encode_tun1();
        let mut decoded = Tunnels::decode_tun1(&wire).expect("TUN1 decodes");
        assert_eq!(decoded.specs.len(), 1);
        let mid_y = decoded.surface_y(1500, 3048);
        assert!(mid_y >= 110 && mid_y <= 112, "bore surface mid_y={mid_y}");
        assert_eq!(decoded.kind_at(1500, mid_y + 10, 3048, 1, None), Some(0));

        decoded.apply_origin(2000, 100, 3000);
        let local_y = decoded.surface_y(-500, 48);
        assert_eq!(local_y, mid_y - 100);
        assert!(Tunnels::decode_tun1(&wire[..wire.len() - 4]).is_none());
    }
}
