//! Source-agnostic parametric roof fitting for building footprints (#1108).
//!
//! Replaces jagged 0.5 m lidar height scans over buildings with clean analytical surfaces:
//! - `Flat`: single plane height plus a crisp 1-cell-wide perimeter parapet ring and optional
//!   building-aligned rectangular rooftop boxes (`>= 1.0 m` above deck, `>= 1.5 × 1.5 m`).
//! - `Shed`: single tilted plane (monopitch) with axis-aligned slope snapping.
//! - `Gable`: symmetric/offset ridge snapped to the outline's principal axis.
//! - `Hip`: four-sided hipped roof with a level ridge along the outline's long axis.
//! - `Scan`: high-residual fallback (mansards, turrets, domes, multi-wing complexes) that keeps
//!   the cleaned lidar scan untouched.
//!
//! All dense per-building loops reuse `thread_local!` scratch buffers (zero per-building heap
//! allocation) and avoid per-sample transcendental calls (`sin`/`cos`/`atan2`/`powf`).

use crate::kinds::{colour, OWN};

/// No lidar sample sentinel (must match `bay::NONE`).
const NONE: i16 = i16::MIN;

/// Analytical roof surface in a building's principal local frame `(u, v)` (10 cm cells),
/// where `u` runs along the outline's long axis and `v` runs along the short axis.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum RoofKind {
    /// Fallback: complex/irregular/multi-wing roof; use cleaned lidar scan.
    Scan,
    /// Single horizontal deck at `height` (cells) with a 1-cell perimeter parapet rising `parapet_h` cells.
    Flat {
        height: i16,
        parapet_h: u8,
    },
    /// Single tilted plane `z(u, v) = base + slope_u * u + slope_v * v`.
    Shed {
        base: f32,
        slope_u: f32,
        slope_v: f32,
        eave_min: i16,
    },
    /// Two-plane gable roof with ridge along `u` (`along_v = false`) or `v` (`along_v = true`).
    Gable {
        ridge_h: f32,
        eave_h: f32,
        slope: f32,
        ridge_off: f32,
        along_v: bool,
    },
    /// Four-sided hip roof with level ridge along the outline's long axis `u` (`|u| <= ridge_half_u`).
    Hip {
        ridge_h: f32,
        eave_h: f32,
        slope_v: f32,
        slope_u: f32,
        ridge_half_u: f32,
    },
}

/// A clean rectangular rooftop structure (stair housing, penthouse, HVAC enclosure) aligned to
/// the building's principal local frame `(u, v)`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct RoofBox {
    pub u0: f32,
    pub u1: f32,
    pub v0: f32,
    pub v1: f32,
    pub top: i16,
}

/// Source-agnostic fitted roof for one building, stored flat on `Pack` and serialized in `BAYC`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct FittedRoof {
    pub cx: f32,
    pub cz: f32,
    pub ux: f32,
    pub uz: f32,
    pub kind: RoofKind,
    pub tint: u8,
    pub box_first: u32,
    pub box_count: u16,
    pub max_h: i16,
}

/// Per-column analytical evaluation result returned by `FittedRoof::eval`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct RoofEval {
    pub roof: i32,
    pub wall_top: i32,
    pub pitched: bool,
    pub tint: u8,
}

impl FittedRoof {
    pub(crate) const SCAN: Self = Self {
        cx: 0.0,
        cz: 0.0,
        ux: 1.0,
        uz: 0.0,
        kind: RoofKind::Scan,
        tint: OWN,
        box_first: 0,
        box_count: 0,
        max_h: NONE,
    };

    #[inline]
    pub(crate) fn is_fitted(&self) -> bool {
        !matches!(self.kind, RoofKind::Scan)
    }

    #[inline]
    pub(crate) fn kind_code(&self) -> i32 {
        match self.kind {
            RoofKind::Scan => 0,
            RoofKind::Flat { .. } => 1,
            RoofKind::Shed { .. } => 2,
            RoofKind::Gable { .. } => 3,
            RoofKind::Hip { .. } => 4,
        }
    }

    /// Evaluates the base plane height (excluding parapet and rooftop boxes) at local `(u, v)`.
    #[inline]
    pub(crate) fn eval_base_uv(&self, u: f32, v: f32) -> Option<i32> {
        let h = match self.kind {
            RoofKind::Scan => return None,
            RoofKind::Flat { height, .. } => height as i32,
            RoofKind::Shed { base, slope_u, slope_v, .. } => (base + slope_u * u + slope_v * v).round() as i32,
            RoofKind::Gable { ridge_h, eave_h, slope, ridge_off, along_v } => {
                let perp = if along_v { u } else { v };
                (ridge_h - slope * (perp - ridge_off).abs()).max(eave_h).round() as i32
            }
            RoofKind::Hip { ridge_h, eave_h, slope_v, slope_u, ridge_half_u } => {
                let dv = slope_v * v.abs();
                let du = slope_u * (u.abs() - ridge_half_u).max(0.0);
                (ridge_h - dv.max(du)).max(eave_h).round() as i32
            }
        };
        Some(h)
    }

    /// Evaluates the base plane height (excluding parapet and rooftop boxes) at world point `(wx, wz)`.
    #[inline]
    pub(crate) fn eval_base_world(&self, wx: f32, wz: f32) -> Option<i32> {
        let dx = wx - self.cx;
        let dz = wz - self.cz;
        let u = dx * self.ux + dz * self.uz;
        let v = -dx * self.uz + dz * self.ux;
        self.eval_base_uv(u, v)
    }

    /// Evaluates the fitted roof at 10 cm cell `(x, z)` inside the building polygon, with `probe_far`
    /// equal to the Euclidean distance (in 10 cm cells) from `(x + 0.5, z + 0.5)` to the outline.
    #[inline]
    pub(crate) fn eval(&self, x: i32, z: i32, probe_far: f32, size: i32, boxes: &[RoofBox]) -> Option<RoofEval> {
        let dx = (x as f32 + 0.5) - self.cx;
        let dz = (z as f32 + 0.5) - self.cz;
        let u = dx * self.ux + dz * self.uz;
        let v = -dx * self.uz + dz * self.ux;

        let (mut roof, mut wall_top, mut pitched) = match self.kind {
            RoofKind::Scan => return None,
            RoofKind::Flat { height, parapet_h } => {
                let plane_h = height as i32;
                let parapet_w = if size <= 1 { 1.0 } else { size as f32 };
                let top_rim = plane_h + parapet_h as i32;
                let h = if parapet_h > 0 && probe_far <= parapet_w { top_rim } else { plane_h };
                (h, top_rim, false)
            }
            RoofKind::Shed { base, slope_u, slope_v, eave_min } => {
                let h = (base + slope_u * u + slope_v * v).round() as i32;
                (h, eave_min as i32, true)
            }
            RoofKind::Gable { ridge_h, eave_h, slope, ridge_off, along_v } => {
                let perp = if along_v { u } else { v };
                let h = (ridge_h - slope * (perp - ridge_off).abs()).max(eave_h).round() as i32;
                (h, eave_h.round() as i32, true)
            }
            RoofKind::Hip { ridge_h, eave_h, slope_v, slope_u, ridge_half_u } => {
                let dv = slope_v * v.abs();
                let du = slope_u * (u.abs() - ridge_half_u).max(0.0);
                let h = (ridge_h - dv.max(du)).max(eave_h).round() as i32;
                (h, eave_h.round() as i32, true)
            }
        };

        let b0 = self.box_first as usize;
        let b1 = (b0 + self.box_count as usize).min(boxes.len());
        for bx in &boxes[b0..b1] {
            if u >= bx.u0 && u <= bx.u1 && v >= bx.v0 && v <= bx.v1 && (bx.top as i32) > roof {
                roof = bx.top as i32;
                // Rooftop box side walls stay crisp building wall material rather than roof shingles.
                wall_top = roof;
                pitched = false;
            }
        }

        Some(RoofEval { roof, wall_top, pitched, tint: self.tint })
    }
}

/// Lossless `BAYC` serialization sizes (48 bytes per `FittedRoof`, 20 bytes per `RoofBox`).
pub(crate) const FITTED_ROOF_BAYC_BYTES: usize = 48;
pub(crate) const ROOF_BOX_BAYC_BYTES: usize = 20;

pub(crate) fn write_fitted_roof_bayc(r: &FittedRoof, out: &mut Vec<u8>) {
    let mut push_u32 = |v: u32| out.extend_from_slice(&v.to_le_bytes());
    let (tag, flags, p0, p1, p2, p3, p4) = match r.kind {
        RoofKind::Scan => (0u8, 0u8, 0u32, 0, 0, 0, 0),
        RoofKind::Flat { height, parapet_h } => (1u8, parapet_h, (height as i32) as u32, 0, 0, 0, 0),
        RoofKind::Shed { base, slope_u, slope_v, eave_min } => {
            (2u8, 0u8, base.to_bits(), slope_u.to_bits(), slope_v.to_bits(), (eave_min as i32) as u32, 0)
        }
        RoofKind::Gable { ridge_h, eave_h, slope, ridge_off, along_v } => {
            (3u8, u8::from(along_v), ridge_h.to_bits(), eave_h.to_bits(), slope.to_bits(), ridge_off.to_bits(), 0)
        }
        RoofKind::Hip { ridge_h, eave_h, slope_v, slope_u, ridge_half_u } => {
            (4u8, 0u8, ridge_h.to_bits(), eave_h.to_bits(), slope_v.to_bits(), slope_u.to_bits(), ridge_half_u.to_bits())
        }
    };
    push_u32(r.cx.to_bits());
    push_u32(r.cz.to_bits());
    push_u32(r.ux.to_bits());
    push_u32(r.uz.to_bits());
    push_u32(p0);
    push_u32(p1);
    push_u32(p2);
    push_u32(p3);
    push_u32(p4);
    push_u32(r.box_first);
    let packed = (tag as u32) | ((flags as u32) << 8) | ((r.tint as u32) << 16);
    push_u32(packed);
    out.extend_from_slice(&r.box_count.to_le_bytes());
    out.extend_from_slice(&r.max_h.to_le_bytes());
}

pub(crate) fn read_fitted_roof_bayc(c: &[u8], n_boxes: usize) -> Option<FittedRoof> {
    if c.len() != FITTED_ROOF_BAYC_BYTES {
        return None;
    }
    let u32_at = |o: usize| u32::from_le_bytes([c[o], c[o + 1], c[o + 2], c[o + 3]]);
    let cx = f32::from_bits(u32_at(0));
    let cz = f32::from_bits(u32_at(4));
    let ux = f32::from_bits(u32_at(8));
    let uz = f32::from_bits(u32_at(12));
    if !cx.is_finite() || !cz.is_finite() || !ux.is_finite() || !uz.is_finite() {
        return None;
    }
    let p0 = u32_at(16);
    let p1 = u32_at(20);
    let p2 = u32_at(24);
    let p3 = u32_at(28);
    let p4 = u32_at(32);
    let box_first = u32_at(36);
    let packed = u32_at(40);
    let box_count = u16::from_le_bytes([c[44], c[45]]);
    let max_h = i16::from_le_bytes([c[46], c[47]]);
    if (box_first as usize).checked_add(box_count as usize)? > n_boxes {
        return None;
    }
    let tag = (packed & 0xff) as u8;
    let flags = ((packed >> 8) & 0xff) as u8;
    let tint = ((packed >> 16) & 0xff) as u8;
    let kind = match tag {
        0 => RoofKind::Scan,
        1 => RoofKind::Flat {
            height: i16::try_from(p0 as i32).ok()?,
            parapet_h: flags,
        },
        2 => {
            let base = f32::from_bits(p0);
            let slope_u = f32::from_bits(p1);
            let slope_v = f32::from_bits(p2);
            let eave_min = i16::try_from(p3 as i32).ok()?;
            if !base.is_finite() || !slope_u.is_finite() || !slope_v.is_finite() {
                return None;
            }
            RoofKind::Shed { base, slope_u, slope_v, eave_min }
        }
        3 => {
            let ridge_h = f32::from_bits(p0);
            let eave_h = f32::from_bits(p1);
            let slope = f32::from_bits(p2);
            let ridge_off = f32::from_bits(p3);
            if !ridge_h.is_finite() || !eave_h.is_finite() || !slope.is_finite() || !ridge_off.is_finite() {
                return None;
            }
            RoofKind::Gable { ridge_h, eave_h, slope, ridge_off, along_v: flags != 0 }
        }
        4 => {
            let ridge_h = f32::from_bits(p0);
            let eave_h = f32::from_bits(p1);
            let slope_v = f32::from_bits(p2);
            let slope_u = f32::from_bits(p3);
            let ridge_half_u = f32::from_bits(p4);
            if !ridge_h.is_finite() || !eave_h.is_finite() || !slope_v.is_finite() || !slope_u.is_finite() || !ridge_half_u.is_finite() {
                return None;
            }
            RoofKind::Hip { ridge_h, eave_h, slope_v, slope_u, ridge_half_u }
        }
        _ => return None,
    };
    Some(FittedRoof { cx, cz, ux, uz, kind, tint, box_first, box_count, max_h })
}

pub(crate) fn write_roof_box_bayc(b: &RoofBox, out: &mut Vec<u8>) {
    out.extend_from_slice(&b.u0.to_bits().to_le_bytes());
    out.extend_from_slice(&b.u1.to_bits().to_le_bytes());
    out.extend_from_slice(&b.v0.to_bits().to_le_bytes());
    out.extend_from_slice(&b.v1.to_bits().to_le_bytes());
    out.extend_from_slice(&b.top.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
}

pub(crate) fn read_roof_box_bayc(c: &[u8]) -> Option<RoofBox> {
    if c.len() != ROOF_BOX_BAYC_BYTES {
        return None;
    }
    let u32_at = |o: usize| u32::from_le_bytes([c[o], c[o + 1], c[o + 2], c[o + 3]]);
    let u0 = f32::from_bits(u32_at(0));
    let u1 = f32::from_bits(u32_at(4));
    let v0 = f32::from_bits(u32_at(8));
    let v1 = f32::from_bits(u32_at(12));
    if !u0.is_finite() || !u1.is_finite() || !v0.is_finite() || !v1.is_finite() {
        return None;
    }
    let top = i16::from_le_bytes([c[16], c[17]]);
    Some(RoofBox { u0, u1, v0, v1, top })
}

/// One valid roof lidar sample inside a building's footprint in local frame `(u, v)`.
#[derive(Clone, Copy)]
struct Sample {
    u: f32,
    v: f32,
    h: i16,
    tint: u8,
    on_edge: bool,
}

/// Reusable per-thread scratch buffers for roof fitting (zero per-building heap allocation).
#[derive(Default)]
pub(crate) struct RoofFitScratch {
    samples: Vec<Sample>,
    core: Vec<usize>,
    heights: Vec<i16>,
    work_f: Vec<f32>,
    tints_grey: Vec<u8>,
    tints_tone: Vec<u8>,
    elev_mark: Vec<u8>,
    bfs_queue: Vec<u32>,
    cluster_h: Vec<i16>,
    cand_boxes: Vec<RoofBox>,
    edge_vecs: Vec<(f32, f32, f32)>,
}

/// Parameters describing one building's rasterized footprint slice for fitting.
pub(crate) struct FitInput<'a> {
    pub verts: &'a [[i32; 3]],
    pub b_base: i32,
    pub w: usize,
    pub h: usize,
    pub i0: i32,
    pub j0: i32,
    pub tx0: i32,
    pub tz0: i32,
    pub tw: usize,
    pub tstep: i32,
    pub inside: &'a [bool],
    pub repaired: &'a [i16],
    pub min_roof: &'a [i16],
    /// The lowest flat deck rendering would not lift (`ground + 22` at the footprint's highest ground), or
    /// `i32::MIN` where no roof sample is low enough for `min_roof` to have missed it.
    pub ground_clear: i32,
    pub pack_tint: &'a [u8],
    pub is_living_foliage: fn(u8) -> bool,
}

/// Principal local frame of a building polygon (`u` = long axis, `v` = short axis).
struct Frame {
    cx: f32,
    cz: f32,
    ux: f32,
    uz: f32,
    half_u: f32,
    half_v: f32,
}

/// Computes the building outline's canonical principal frame from outer-ring edges (zero trig).
fn principal_frame(verts: &[[i32; 3]], edge_vecs: &mut Vec<(f32, f32, f32)>) -> Option<Frame> {
    if verts.len() < 3 {
        return None;
    }
    let ring_end = verts
        .iter()
        .position(|v| v[2] & 4 != 0)
        .map_or(verts.len(), |i| i + 1);
    if ring_end < 3 {
        return None;
    }
    let ring = &verts[..ring_end];
    edge_vecs.clear();
    for i in 0..ring_end {
        let a = ring[i];
        let c = ring[(i + 1) % ring_end];
        let dx = (c[0] - a[0]) as f32;
        let dz = (c[1] - a[1]) as f32;
        let len = (dx * dx + dz * dz).sqrt();
        if len >= 5.0 {
            edge_vecs.push((dx / len, dz / len, len));
        }
    }
    if edge_vecs.is_empty() {
        return None;
    }
    // Cap candidate edge comparisons at 24 longest edges for O(1) worst-case cost on complex footprints.
    if edge_vecs.len() > 24 {
        edge_vecs.sort_unstable_by(|a, b| b.2.total_cmp(&a.2));
        edge_vecs.truncate(24);
    }
    let mut best_u = (1.0f32, 0.0f32);
    let mut best_score = -1.0f32;
    for &(ex, ez, _) in edge_vecs.iter() {
        let mut score = 0.0f32;
        for &(ox, oz, olen) in edge_vecs.iter() {
            let dot = (ex * ox + ez * oz).abs();
            let cross = (ex * oz - ez * ox).abs();
            if dot >= 0.992 || cross >= 0.992 {
                score += olen;
            }
        }
        if score > best_score {
            best_score = score;
            best_u = (ex, ez);
        }
    }

    let (mut ux, mut uz) = best_u;
    let (mut u_min, mut u_max) = (f32::MAX, f32::MIN);
    let (mut v_min, mut v_max) = (f32::MAX, f32::MIN);
    for v in ring {
        let x = v[0] as f32;
        let z = v[1] as f32;
        let u = x * ux + z * uz;
        let w = -x * uz + z * ux;
        if u < u_min { u_min = u; }
        if u > u_max { u_max = u; }
        if w < v_min { v_min = w; }
        if w > v_max { v_max = w; }
    }
    // Ensure `u` is always the outline's long axis (`half_u >= half_v`).
    if (v_max - v_min) > (u_max - u_min) {
        let (nx, nz) = (-uz, ux);
        ux = nx;
        uz = nz;
        u_min = f32::MAX;
        u_max = f32::MIN;
        v_min = f32::MAX;
        v_max = f32::MIN;
        for v in ring {
            let x = v[0] as f32;
            let z = v[1] as f32;
            let u = x * ux + z * uz;
            let w = -x * uz + z * ux;
            if u < u_min { u_min = u; }
            if u > u_max { u_max = u; }
            if w < v_min { v_min = w; }
            if w > v_max { v_max = w; }
        }
    }
    // Canonicalize axis sign so `(ux, uz)` is deterministic regardless of ring winding.
    if ux < -1e-4 || (ux.abs() <= 1e-4 && uz < 0.0) {
        ux = -ux;
        uz = -uz;
        let (nu0, nu1) = (-u_max, -u_min);
        let (nv0, nv1) = (-v_max, -v_min);
        u_min = nu0;
        u_max = nu1;
        v_min = nv0;
        v_max = nv1;
    }

    let u_mid = 0.5 * (u_min + u_max);
    let v_mid = 0.5 * (v_min + v_max);
    let half_u = 0.5 * (u_max - u_min);
    let half_v = 0.5 * (v_max - v_min);
    if half_u < 12.0 || half_v < 12.0 {
        return None;
    }
    let cx = u_mid * ux - v_mid * uz;
    let cz = u_mid * uz + v_mid * ux;
    Some(Frame { cx, cz, ux, uz, half_u, half_v })
}

#[inline]
fn median_i16(buf: &mut [i16]) -> i16 {
    let mid = buf.len() / 2;
    let (_, &mut m, _) = buf.select_nth_unstable(mid);
    m
}

#[inline]
fn median_f32(buf: &mut [f32]) -> f32 {
    let mid = buf.len() / 2;
    let (_, &mut m, _) = buf.select_nth_unstable_by(mid, f32::total_cmp);
    m
}

/// Computes the uniform median aerial roof colour from valid core samples.
fn median_roof_tint(
    samples: &[Sample],
    core: &[usize],
    is_living_foliage: fn(u8) -> bool,
    tints_grey: &mut Vec<u8>,
    tints_tone: &mut Vec<u8>,
) -> u8 {
    tints_grey.clear();
    tints_tone.clear();
    let mut own_cnt = 0usize;
    let mut foliage_cnt = 0usize;
    let mut hue_counts = [0u32; 24];
    let mut foliage_counts = [0u32; 256];
    let mut non_zero = 0usize;

    for &si in core {
        let t = samples[si].tint;
        if t == OWN {
            own_cnt += 1;
            continue;
        }
        non_zero += 1;
        if is_living_foliage(t) {
            foliage_cnt += 1;
            foliage_counts[t as usize] += 1;
        } else if t < 16 {
            tints_grey.push(t);
        } else {
            let hue = ((t - 16) / 10) as usize;
            if hue < 24 {
                hue_counts[hue] += 1;
            }
        }
    }
    if non_zero == 0 || own_cnt > non_zero {
        return OWN;
    }
    // Preserve living green roofs when foliage makes up at least half of measured roof samples.
    if foliage_cnt * 2 >= non_zero {
        let mut best_t = OWN;
        let mut best_c = 0u32;
        for (idx, &cnt) in foliage_counts.iter().enumerate() {
            if cnt > best_c {
                best_c = cnt;
                best_t = idx as u8;
            }
        }
        if best_c > 0 {
            return best_t;
        }
    }
    if tints_grey.len() * 2 >= non_zero {
        let mid = tints_grey.len() / 2;
        let (_, &mut m, _) = tints_grey.select_nth_unstable(mid);
        return m;
    }
    // Majority hued: find mode hue, then median tone within that hue.
    let mut best_hue = 0usize;
    let mut best_hc = 0u32;
    for (h, &c) in hue_counts.iter().enumerate() {
        if c > best_hc {
            best_hc = c;
            best_hue = h;
        }
    }
    if best_hc == 0 {
        if !tints_grey.is_empty() {
            let mid = tints_grey.len() / 2;
            let (_, &mut m, _) = tints_grey.select_nth_unstable(mid);
            return m;
        }
        return OWN;
    }
    for &si in core {
        let t = samples[si].tint;
        if t >= 16 && !is_living_foliage(t) && ((t - 16) / 10) as usize == best_hue {
            tints_tone.push((t - 16) % 10);
        }
    }
    if tints_tone.is_empty() {
        return OWN;
    }
    let mid = tints_tone.len() / 2;
    let (_, &mut tone, _) = tints_tone.select_nth_unstable(mid);
    colour(best_hue as u8, tone)
}

/// Finds the densest height mode within `±4` cells over sorted `heights`, then refines via median in `±5`.
fn flat_mode_height(heights: &mut [i16]) -> i32 {
    heights.sort_unstable();
    let n = heights.len();
    let mut best_lo = 0usize;
    let mut best_cnt = 0usize;
    let mut best_hi = 0usize;
    let mut right = 0usize;
    for left in 0..n {
        let limit = heights[left].saturating_add(8); // width 8 = ±4 cells around center
        while right < n && heights[right] <= limit {
            right += 1;
        }
        let cnt = right - left;
        if cnt > best_cnt {
            best_cnt = cnt;
            best_lo = left;
            best_hi = right;
        }
    }
    let center = heights[(best_lo + best_hi) / 2] as i32;
    let lo_idx = heights.partition_point(|&v| (v as i32) < center - 5);
    let hi_idx = heights.partition_point(|&v| (v as i32) <= center + 5);
    if hi_idx > lo_idx {
        heights[(lo_idx + hi_idx) / 2] as i32
    } else {
        center
    }
}

/// Extracts clean rectangular rooftop boxes (`>= 1.0 m` above `deck_h` and `>= 1.5 × 1.5 m`) aligned
/// to the building's principal `(u, v)` frame. Returns `(valid_boxes_ok, total_box_samples)`.
fn extract_rooftop_boxes(
    inp: &FitInput<'_>,
    frame: &Frame,
    deck_h: i32,
    total_inside: usize,
    sc: &mut RoofFitScratch,
) -> (bool, usize) {
    let n = inp.w * inp.h;
    sc.elev_mark.clear();
    sc.elev_mark.resize(n, 0);
    sc.cand_boxes.clear();

    let box_thresh = deck_h + 10; // >= 1.0 m above flat deck
    let mut any_elev = false;
    for k in 0..n {
        if inp.inside[k] {
            let v = inp.repaired[k];
            if v != NONE && (v as i32) >= box_thresh {
                sc.elev_mark[k] = 1;
                any_elev = true;
            }
        }
    }
    if !any_elev {
        return (true, 0);
    }

    let step_f = inp.tstep as f32;
    let half_step = step_f * 0.5;
    let half_i = inp.tstep / 2;
    let x_base = (inp.tx0 + inp.i0 * inp.tstep + half_i) as f32 + 0.5 - frame.cx;
    let z_base = (inp.tz0 + inp.j0 * inp.tstep + half_i) as f32 + 0.5 - frame.cz;
    let u0_grid = x_base * frame.ux + z_base * frame.uz;
    let v0_grid = -x_base * frame.uz + z_base * frame.ux;
    let du_di = step_f * frame.ux;
    let dv_di = -step_f * frame.uz;
    let du_dj = step_f * frame.uz;
    let dv_dj = step_f * frame.ux;

    let across = (15 + inp.tstep - 1) / inp.tstep;
    let min_count = (across * across) as usize;
    let mut total_box_samples = 0usize;
    let w = inp.w;
    let h = inp.h;

    for start_k in 0..n {
        if sc.elev_mark[start_k] != 1 {
            continue;
        }
        sc.bfs_queue.clear();
        sc.cluster_h.clear();
        sc.elev_mark[start_k] = 2;
        let start_li = start_k % w;
        let start_lj = start_k / w;
        sc.bfs_queue.push((start_li as u32) | ((start_lj as u32) << 16));
        let mut head = 0usize;
        let (mut u_min, mut u_max) = (f32::MAX, f32::MIN);
        let (mut v_min, mut v_max) = (f32::MAX, f32::MIN);

        while head < sc.bfs_queue.len() {
            let packed = sc.bfs_queue[head];
            head += 1;
            let li = (packed & 0xffff) as usize;
            let lj = (packed >> 16) as usize;
            let k = lj * w + li;
            let u = u0_grid + li as f32 * du_di + lj as f32 * du_dj;
            let v = v0_grid + li as f32 * dv_di + lj as f32 * dv_dj;
            if u < u_min { u_min = u; }
            if u > u_max { u_max = u; }
            if v < v_min { v_min = v; }
            if v > v_max { v_max = v; }
            sc.cluster_h.push(inp.repaired[k]);

            if li > 0 && sc.elev_mark[k - 1] == 1 {
                sc.elev_mark[k - 1] = 2;
                sc.bfs_queue.push(((li - 1) as u32) | ((lj as u32) << 16));
            }
            if li + 1 < w && sc.elev_mark[k + 1] == 1 {
                sc.elev_mark[k + 1] = 2;
                sc.bfs_queue.push(((li + 1) as u32) | ((lj as u32) << 16));
            }
            if lj > 0 && sc.elev_mark[k - w] == 1 {
                sc.elev_mark[k - w] = 2;
                sc.bfs_queue.push((li as u32) | (((lj - 1) as u32) << 16));
            }
            if lj + 1 < h && sc.elev_mark[k + w] == 1 {
                sc.elev_mark[k + w] = 2;
                sc.bfs_queue.push((li as u32) | (((lj + 1) as u32) << 16));
            }
        }

        let count = sc.cluster_h.len();
        let bu0 = u_min - half_step;
        let bu1 = u_max + half_step;
        let bv0 = v_min - half_step;
        let bv1 = v_max + half_step;
        let span_u = bu1 - bu0;
        let span_v = bv1 - bv0;

        // Keep only real rooftop features: >= 1.5 m x 1.5 m and >= 1.0 m above deck. `min_count` is the samples
        // that cover that square at this spacing: 9 at 0.5 m, 4 at 1 m.
        if count < min_count || span_u < 15.0 || span_v < 15.0 {
            continue;
        }
        let sample_area = count as f32 * step_f * step_f;
        let box_area = span_u * span_v;
        // Reject hollow/skinny L-rings or irregular multi-wing steps that don't fill a clean box.
        if sample_area < box_area * 0.45 {
            // If this large irregular cluster is > 15% of the roof, this isn't a simple flat roof with boxes.
            if count * 100 > total_inside * 15 {
                return (false, 0);
            }
            continue;
        }

        sc.cluster_h.sort_unstable();
        let box_top = sc.cluster_h[count / 2] as i32;
        let p15 = sc.cluster_h[count * 15 / 100] as i32;
        let p85 = sc.cluster_h[count * 85 / 100] as i32;
        if box_top < box_thresh {
            continue;
        }
        // Very tall tower setback (> 12 m) or heavily stepped cluster (> 2.0 m internal spread) -> fallback.
        if box_top - deck_h > 120 || p85 - p15 > 20 {
            if count * 100 > total_inside * 12 {
                return (false, 0);
            }
            continue;
        }

        total_box_samples += count;
        sc.cand_boxes.push(RoofBox {
            u0: bu0,
            u1: bu1,
            v0: bv0,
            v1: bv1,
            top: box_top.clamp(-32767, 32767) as i16,
        });
    }

    // If rooftop boxes occupy > 40% of the building footprint, treat as multi-level complex (fallback).
    if total_box_samples * 100 > total_inside * 40 {
        return (false, 0);
    }
    // Keep up to 8 largest boxes by area.
    if sc.cand_boxes.len() > 8 {
        sc.cand_boxes.sort_unstable_by(|a, b| {
            let aa = (a.u1 - a.u0) * (a.v1 - a.v0);
            let ab = (b.u1 - b.u0) * (b.v1 - b.v0);
            ab.total_cmp(&aa)
        });
        sc.cand_boxes.truncate(8);
    }
    (true, total_box_samples)
}

/// Multi-tier architectural roof fallback: replaces raw stepped lidar scans on multi-level, L/U-shaped,
/// setback, or noisy roofs with a clean flat base deck plus up to 8 step-separated axis-aligned rectangular
/// `RoofBox` plateaus (`>= 1.5 m × 1.5 m`, `>= 0.8 m` above deck). Never emits raw lidar stair meshes.
fn fit_multitier_flat(
    inp: &FitInput<'_>,
    frame: &Frame,
    heights: &[i16],
    flat_h: i32,
    max_floor_req: i32,
    sc: &mut RoofFitScratch,
) -> Option<(RoofKind, i32)> {
    // Only fit when measured roof samples actually clear uphill ground (`max_floor_req`).
    let hi_valid = heights.last().copied().map(i32::from)?;
    if hi_valid < max_floor_req {
        return None;
    }

    // Choose the lowest substantial plateau (>= 18% of core samples within ±5 cells, >= max_floor_req)
    // as the clean base deck so higher setback wings / terraces become crisp rectangular `RoofBox`es.
    let n_h = heights.len();
    let mut base_deck = flat_h.max(max_floor_req);
    let min_plateau = (n_h * 18 / 100).max(6);
    let mut right = 0usize;
    for left in 0..n_h {
        let h_lo = heights[left] as i32;
        if h_lo < max_floor_req {
            continue;
        }
        let limit = h_lo.saturating_add(10);
        while right < n_h && (heights[right] as i32) <= limit {
            right += 1;
        }
        if right - left >= min_plateau {
            base_deck = heights[(left + right) / 2] as i32;
            break;
        }
    }

    let n = inp.w * inp.h;
    sc.elev_mark.clear();
    sc.elev_mark.resize(n, 0);
    sc.cand_boxes.clear();

    let box_thresh = base_deck + 8; // >= 0.8 m above base deck
    let mut any_elev = false;
    for k in 0..n {
        if inp.inside[k] {
            let v = inp.repaired[k];
            if v != NONE && (v as i32) >= box_thresh {
                sc.elev_mark[k] = 1;
                any_elev = true;
            }
        }
    }

    if any_elev {
        let step_f = inp.tstep as f32;
        let half_step = step_f * 0.5;
        let half_i = inp.tstep / 2;
        let x_base = (inp.tx0 + inp.i0 * inp.tstep + half_i) as f32 + 0.5 - frame.cx;
        let z_base = (inp.tz0 + inp.j0 * inp.tstep + half_i) as f32 + 0.5 - frame.cz;
        let u0_grid = x_base * frame.ux + z_base * frame.uz;
        let v0_grid = -x_base * frame.uz + z_base * frame.ux;
        let du_di = step_f * frame.ux;
        let dv_di = -step_f * frame.uz;
        let du_dj = step_f * frame.uz;
        let dv_dj = step_f * frame.ux;

        let across = (15 + inp.tstep - 1) / inp.tstep;
        let min_count = (across * across) as usize;
        let w = inp.w;
        let h = inp.h;

        for start_k in 0..n {
            if sc.elev_mark[start_k] != 1 {
                continue;
            }
            sc.bfs_queue.clear();
            sc.cluster_h.clear();
            sc.elev_mark[start_k] = 2;
            let start_li = start_k % w;
            let start_lj = start_k / w;
            sc.bfs_queue.push((start_li as u32) | ((start_lj as u32) << 16));
            let mut head = 0usize;
            let (mut u_min, mut u_max) = (f32::MAX, f32::MIN);
            let (mut v_min, mut v_max) = (f32::MAX, f32::MIN);

            while head < sc.bfs_queue.len() {
                let packed = sc.bfs_queue[head];
                head += 1;
                let li = (packed & 0xffff) as usize;
                let lj = (packed >> 16) as usize;
                let k = lj * w + li;
                let cur_h = inp.repaired[k] as i32;
                let u = u0_grid + li as f32 * du_di + lj as f32 * du_dj;
                let v = v0_grid + li as f32 * dv_di + lj as f32 * dv_dj;
                if u < u_min { u_min = u; }
                if u > u_max { u_max = u; }
                if v < v_min { v_min = v; }
                if v > v_max { v_max = v; }
                sc.cluster_h.push(inp.repaired[k]);

                // Separate distinct roof tiers at >= 0.7 m vertical steps so multi-terrace roofs become clean boxes.
                if li > 0 && sc.elev_mark[k - 1] == 1 && (inp.repaired[k - 1] as i32 - cur_h).abs() <= 6 {
                    sc.elev_mark[k - 1] = 2;
                    sc.bfs_queue.push(((li - 1) as u32) | ((lj as u32) << 16));
                }
                if li + 1 < w && sc.elev_mark[k + 1] == 1 && (inp.repaired[k + 1] as i32 - cur_h).abs() <= 6 {
                    sc.elev_mark[k + 1] = 2;
                    sc.bfs_queue.push(((li + 1) as u32) | ((lj as u32) << 16));
                }
                if lj > 0 && sc.elev_mark[k - w] == 1 && (inp.repaired[k - w] as i32 - cur_h).abs() <= 6 {
                    sc.elev_mark[k - w] = 2;
                    sc.bfs_queue.push((li as u32) | (((lj - 1) as u32) << 16));
                }
                if lj + 1 < h && sc.elev_mark[k + w] == 1 && (inp.repaired[k + w] as i32 - cur_h).abs() <= 6 {
                    sc.elev_mark[k + w] = 2;
                    sc.bfs_queue.push((li as u32) | (((lj + 1) as u32) << 16));
                }
            }

            let count = sc.cluster_h.len();
            let bu0 = u_min - half_step;
            let bu1 = u_max + half_step;
            let bv0 = v_min - half_step;
            let bv1 = v_max + half_step;
            if count < min_count || (bu1 - bu0) < 15.0 || (bv1 - bv0) < 15.0 {
                continue;
            }
            sc.cluster_h.sort_unstable();
            let box_top = sc.cluster_h[count / 2] as i32;
            if box_top < box_thresh {
                continue;
            }
            sc.cand_boxes.push(RoofBox {
                u0: bu0,
                u1: bu1,
                v0: bv0,
                v1: bv1,
                top: box_top.clamp(-32767, 32767) as i16,
            });
        }

        if sc.cand_boxes.len() > 8 {
            sc.cand_boxes.sort_unstable_by(|a, b| {
                let aa = (a.u1 - a.u0) * (a.v1 - a.v0);
                let ab = (b.u1 - b.u0) * (b.v1 - b.v0);
                ab.total_cmp(&aa)
            });
            sc.cand_boxes.truncate(8);
        }
    }

    let parapet_h: u8 = if base_deck - inp.b_base >= 30 { 4 } else { 0 };
    Some((
        RoofKind::Flat {
            height: base_deck.clamp(-32767, 32767) as i16,
            parapet_h,
        },
        base_deck,
    ))
}

/// Evaluates a candidate 1D linear model `z(x) = a + b * x` with 2-pass robust OLS.
/// Returns `Some((a, b, mae, inlier_frac))` if well-conditioned.
fn fit_1d_robust<F: Fn(Sample) -> f32>(
    samples: &[Sample],
    core: &[usize],
    stride: usize,
    x_of: F,
    h_lo: i16,
    h_hi: i16,
) -> Option<(f32, f32, f32, f32)> {
    // Pass 1: OLS over middle height band [h_lo, h_hi].
    let (mut n1, mut sx, mut sz, mut sxx, mut sxz) = (0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0f64);
    for &si in core.iter().step_by(stride) {
        let s = samples[si];
        if s.h < h_lo || s.h > h_hi {
            continue;
        }
        let x = x_of(s) as f64;
        let z = s.h as f64;
        n1 += 1.0;
        sx += x;
        sz += z;
        sxx += x * x;
        sxz += x * z;
    }
    if n1 < 8.0 {
        return None;
    }
    let det1 = n1 * sxx - sx * sx;
    if det1.abs() < 1e-3 {
        return None;
    }
    let b1 = (n1 * sxz - sx * sz) / det1;
    let a1 = (sz - b1 * sx) / n1;

    // Pass 2: OLS over inliers within ±6 cells of Pass 1 line.
    let (mut n2, mut sx2, mut sz2, mut sxx2, mut sxz2) = (0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0f64);
    for &si in core.iter().step_by(stride) {
        let s = samples[si];
        let x = x_of(s) as f64;
        let z = s.h as f64;
        if (z - (a1 + b1 * x)).abs() > 6.0 {
            continue;
        }
        n2 += 1.0;
        sx2 += x;
        sz2 += z;
        sxx2 += x * x;
        sxz2 += x * z;
    }
    let (a, b) = if n2 >= 8.0 {
        let det2 = n2 * sxx2 - sx2 * sx2;
        if det2.abs() >= 1e-3 {
            let b = (n2 * sxz2 - sx2 * sz2) / det2;
            let a = (sz2 - b * sx2) / n2;
            (a as f32, b as f32)
        } else {
            (a1 as f32, b1 as f32)
        }
    } else {
        (a1 as f32, b1 as f32)
    };

    // Score MAE and inlier fraction (±5.5 cells = ±0.55 m) over strided core samples.
    let mut total = 0usize;
    let mut inliers = 0usize;
    let mut abs_err_in = 0.0f32;
    for &si in core.iter().step_by(stride) {
        let s = samples[si];
        total += 1;
        let err = (s.h as f32 - (a + b * x_of(s))).abs();
        if err <= 5.5 {
            inliers += 1;
            abs_err_in += err;
        }
    }
    if inliers == 0 {
        return None;
    }
    let inlier_frac = inliers as f32 / total as f32;
    let mae = abs_err_in / inliers as f32;
    Some((a, b, mae, inlier_frac))
}

/// Fits a tilted plane `z(u, v) = base + su * u + sv * v` (Shed roof).
fn fit_shed(
    samples: &[Sample],
    core: &[usize],
    stride: usize,
    frame: &Frame,
    h_lo: i16,
    h_hi: i16,
) -> Option<(RoofKind, f32, f32)> {
    // 2-pass 3x3 normal equations in f64 for exact conditioning.
    let solve_plane = |filter: &dyn Fn(Sample) -> bool| -> Option<(f32, f32, f32)> {
        let (mut n, mut su, mut sv, mut sz) = (0.0f64, 0.0, 0.0, 0.0);
        let (mut suu, mut suv, mut svv, mut suz, mut svz) = (0.0f64, 0.0, 0.0, 0.0, 0.0);
        for &si in core.iter().step_by(stride) {
            let s = samples[si];
            if !filter(s) {
                continue;
            }
            let (u, v, z) = (s.u as f64, s.v as f64, s.h as f64);
            n += 1.0;
            su += u;
            sv += v;
            sz += z;
            suu += u * u;
            suv += u * v;
            svv += v * v;
            suz += u * z;
            svz += v * z;
        }
        if n < 10.0 {
            return None;
        }
        // Center variables for numerical stability.
        let (mu, mv, mz) = (su / n, sv / n, sz / n);
        let cuu = suu - n * mu * mu;
        let cuv = suv - n * mu * mv;
        let cvv = svv - n * mv * mv;
        let cuz = suz - n * mu * mz;
        let cvz = svz - n * mv * mz;
        let det = cuu * cvv - cuv * cuv;
        if det.abs() < 1e-2 {
            return None;
        }
        let bu = (cvv * cuz - cuv * cvz) / det;
        let bv = (cuu * cvz - cuv * cuz) / det;
        let a = mz - bu * mu - bv * mv;
        Some((a as f32, bu as f32, bv as f32))
    };

    let (a1, bu1, bv1) = solve_plane(&|s| s.h >= h_lo && s.h <= h_hi)?;
    let (a2, mut bu, mut bv) = solve_plane(&|s| (s.h as f32 - (a1 + bu1 * s.u + bv1 * s.v)).abs() <= 5.0)
        .unwrap_or((a1, bu1, bv1));

    // Snap near-axis-aligned slopes to the building's principal frame to prevent diagonal stair-stepping.
    let mut snapped = false;
    if bu.abs() < 0.15 * bv.abs() {
        bu = 0.0;
        snapped = true;
    } else if bv.abs() < 0.15 * bu.abs() {
        bv = 0.0;
        snapped = true;
    }

    let slope_mag = (bu * bu + bv * bv).sqrt();
    if !(0.08..=1.2).contains(&slope_mag) {
        return None;
    }
    let total_rise = bu.abs() * 2.0 * frame.half_u + bv.abs() * 2.0 * frame.half_v;
    if total_rise < 8.0 {
        return None;
    }

    let base = if snapped {
        let (mut sum, mut cnt) = (0.0f64, 0usize);
        for &si in core.iter().step_by(stride) {
            let s = samples[si];
            let pred = a2 + bu * s.u + bv * s.v;
            if (s.h as f32 - pred).abs() <= 5.0 {
                sum += (s.h as f32 - bu * s.u - bv * s.v) as f64;
                cnt += 1;
            }
        }
        if cnt >= 6 { (sum / cnt as f64) as f32 } else { a2 }
    } else {
        a2
    };

    // Guard against piecewise beveled-front + flat-rear roofs: require tight planar inliers (<= 4.0 cells)
    // and check that the profile has no strong 2nd-order bow (middle higher than ends) along the slope direction.
    let mut total = 0usize;
    let mut inliers = 0usize;
    let mut err_sum = 0.0f32;
    let mut mid_bias_sum = 0.0f32;
    let mut mid_cnt = 0usize;
    let mut end_bias_sum = 0.0f32;
    let mut end_cnt = 0usize;
    let half_rise = (total_rise * 0.5).max(1.0);
    for &si in core.iter().step_by(stride) {
        let s = samples[si];
        total += 1;
        let pred = base + bu * s.u + bv * s.v;
        let signed = s.h as f32 - pred;
        let err = signed.abs();
        if err <= 4.0 {
            inliers += 1;
            err_sum += err;
        }
        let norm_t = ((bu * s.u + bv * s.v) / half_rise).abs();
        if norm_t <= 0.45 {
            mid_bias_sum += signed;
            mid_cnt += 1;
        } else if norm_t >= 0.60 {
            end_bias_sum += signed;
            end_cnt += 1;
        }
    }
    if inliers == 0 {
        return None;
    }
    if mid_cnt >= 4 && end_cnt >= 4 {
        let bow = (mid_bias_sum / mid_cnt as f32) - (end_bias_sum / end_cnt as f32);
        if bow.abs() > 2.2 {
            return None;
        }
    }
    let inlier_frac = inliers as f32 / total as f32;
    let mae = err_sum / inliers as f32;
    let eave_min = (base - bu.abs() * frame.half_u - bv.abs() * frame.half_v).round().clamp(-32767.0, 32767.0) as i16;
    Some((RoofKind::Shed { base, slope_u: bu, slope_v: bv, eave_min }, mae, inlier_frac))
}

/// Fits a symmetric/offset Gable roof with ridge snapped to `u` (or `v` for near-square footprints).
fn fit_gable(
    samples: &[Sample],
    core: &[usize],
    stride: usize,
    frame: &Frame,
    h_lo: i16,
    h_hi: i16,
    h_top85: i16,
    work_f: &mut Vec<f32>,
) -> Option<(RoofKind, f32, f32)> {
    let mut best: Option<(RoofKind, f32, f32)> = None;
    let try_cross = frame.half_u <= frame.half_v * 2.2;

    for along_v in [false, true] {
        if along_v && (!try_cross || best.is_some_and(|(_, bm, bi)| bm <= 1.6 && bi >= 0.86)) {
            break;
        }
        let half_span = if along_v { frame.half_u } else { frame.half_v };
        if half_span < 12.0 {
            continue;
        }
        // Candidate ridge offsets: exact centerline (0.0) first, then top-15% median only if needed.
        work_f.clear();
        for &si in core.iter().step_by(stride) {
            let s = samples[si];
            if s.h >= h_top85 {
                work_f.push(if along_v { s.u } else { s.v });
            }
        }
        let max_off = half_span * 0.32;
        let off_cand = if work_f.len() >= 4 {
            median_f32(work_f).clamp(-max_off, max_off)
        } else {
            0.0
        };
        let offsets: [f32; 2] = if off_cand.abs() > 3.0 { [0.0, off_cand] } else { [0.0, 0.0] };
        let n_off = if off_cand.abs() > 3.0 { 2 } else { 1 };

        for (oi, &ridge_off) in offsets[..n_off].iter().enumerate() {
            if oi > 0 && best.is_some_and(|(_, bm, bi)| bm <= 1.8 && bi >= 0.85) {
                break;
            }
            let (mut neg_n, mut pos_n) = (0usize, 0usize);
            for &si in core.iter().step_by(stride) {
                let perp = if along_v { samples[si].u } else { samples[si].v };
                if perp < ridge_off - 3.0 {
                    neg_n += 1;
                } else if perp > ridge_off + 3.0 {
                    pos_n += 1;
                }
            }
            if neg_n < 5 || pos_n < 5 {
                continue;
            }
            let Some((ridge_h, neg_slope, mae, inlier_frac)) = fit_1d_robust(
                samples,
                core,
                stride,
                |s| ((if along_v { s.u } else { s.v }) - ridge_off).abs(),
                h_lo,
                h_hi,
            ) else {
                continue;
            };
            let slope = -neg_slope;
            if !(0.12..=1.3).contains(&slope) {
                continue;
            }
            let rise = slope * half_span;
            if rise < 8.0 {
                continue;
            }
            // Check BOTH sides individually slope downward from the ridge (prevent Shed or beveled-front
            // + flat-rear mansards from masquerading as a two-sided Gable).
            let (mut neg_ok, mut pos_ok) = (0usize, 0usize);
            let (mut neg_in_s, mut neg_in_n, mut neg_out_s, mut neg_out_n) = (0.0f32, 0usize, 0.0f32, 0usize);
            let (mut pos_in_s, mut pos_in_n, mut pos_out_s, mut pos_out_n) = (0.0f32, 0usize, 0.0f32, 0usize);
            let neg_mid = (half_span + ridge_off) * 0.5;
            let pos_mid = (half_span - ridge_off) * 0.5;
            for &si in core.iter().step_by(stride) {
                let s = samples[si];
                let perp = if along_v { s.u } else { s.v };
                let d = (perp - ridge_off).abs();
                let pred = ridge_h - slope * d;
                let err = (s.h as f32 - pred).abs();
                if perp < ridge_off - 3.0 {
                    if err <= 5.5 { neg_ok += 1; }
                    if d < neg_mid { neg_in_s += s.h as f32; neg_in_n += 1; }
                    else { neg_out_s += s.h as f32; neg_out_n += 1; }
                } else if perp > ridge_off + 3.0 {
                    if err <= 5.5 { pos_ok += 1; }
                    if d < pos_mid { pos_in_s += s.h as f32; pos_in_n += 1; }
                    else { pos_out_s += s.h as f32; pos_out_n += 1; }
                }
            }
            if neg_ok * 10 < neg_n * 7 || pos_ok * 10 < pos_n * 7 {
                continue;
            }
            if neg_in_n < 2 || neg_out_n < 2 || pos_in_n < 2 || pos_out_n < 2 {
                continue;
            }
            let neg_drop = (neg_in_s / neg_in_n as f32) - (neg_out_s / neg_out_n as f32);
            let pos_drop = (pos_in_s / pos_in_n as f32) - (pos_out_s / pos_out_n as f32);
            if neg_drop < 2.5 || pos_drop < 2.5 {
                continue;
            }
            let eave_h = ridge_h - slope * (half_span + ridge_off.abs());
            let kind = RoofKind::Gable { ridge_h, eave_h, slope, ridge_off, along_v };
            if best.is_none_or(|(_, bm, _)| mae < bm) {
                best = Some((kind, mae, inlier_frac));
            }
        }
    }
    best
}

/// Fits a four-sided equal-eave Hip roof with a level ridge along the outline's long axis `u`.
fn fit_hip(
    samples: &[Sample],
    core: &[usize],
    stride: usize,
    frame: &Frame,
    h_lo: i16,
    h_hi: i16,
) -> Option<(RoofKind, f32, f32)> {
    let hu = frame.half_u;
    let hv = frame.half_v;
    if hu < 15.0 || hv < 15.0 {
        return None;
    }
    let candidates = [
        (hu - hv).max(0.0),
        hu * 0.45,
    ];
    let mut best: Option<(RoofKind, f32, f32)> = None;
    for &ridge_half_u in &candidates {
        let hip_run_u = (hu - ridge_half_u).max(5.0);
        let Some((ridge_h, neg_rise, mae, inlier_frac)) = fit_1d_robust(
            samples,
            core,
            stride,
            |s| {
                let tv = s.v.abs() / hv;
                let tu = (s.u.abs() - ridge_half_u).max(0.0) / hip_run_u;
                tv.max(tu)
            },
            h_lo,
            h_hi,
        ) else {
            continue;
        };
        let rise = -neg_rise;
        if rise < 8.0 {
            continue;
        }
        let slope_v = rise / hv;
        let slope_u = rise / hip_run_u;
        if !(0.12..=1.3).contains(&slope_v) || !(0.12..=1.5).contains(&slope_u) {
            continue;
        }
        // Verify all 4 quadrants/ends drop down from the ridge (prevent a gable from being misfit as hip).
        let (mut end_lo_n, mut end_hi_n, mut end_lo_drop, mut end_hi_drop) = (0usize, 0usize, 0usize, 0usize);
        for &si in core.iter().step_by(stride) {
            let s = samples[si];
            if s.u < -ridge_half_u - 2.0 {
                end_lo_n += 1;
                if (s.h as f32) < ridge_h - 3.5 { end_lo_drop += 1; }
            } else if s.u > ridge_half_u + 2.0 {
                end_hi_n += 1;
                if (s.h as f32) < ridge_h - 3.5 { end_hi_drop += 1; }
            }
        }
        if end_lo_n < 3 || end_hi_n < 3 || end_lo_drop * 2 < end_lo_n || end_hi_drop * 2 < end_hi_n {
            continue;
        }
        let eave_h = ridge_h - rise;
        let kind = RoofKind::Hip { ridge_h, eave_h, slope_v, slope_u, ridge_half_u };
        if best.is_none_or(|(_, bm, _)| mae < bm) {
            best = Some((kind, mae, inlier_frac));
        }
    }
    best
}

/// Attempts to fit a clean parametric roof (`Flat`, `Shed`, `Gable`, or `Hip`) + optional parapet +
/// clean rooftop boxes to one building's lidar samples.
/// Returns `FittedRoof::SCAN` when the building's residual is too high (fallback to cleaned scan).
pub(crate) fn fit_building(
    inp: &FitInput<'_>,
    sc: &mut RoofFitScratch,
    out_boxes: &mut Vec<RoofBox>,
) -> FittedRoof {
    let Some(frame) = principal_frame(inp.verts, &mut sc.edge_vecs) else {
        return FittedRoof::SCAN;
    };

    // Gather valid inside samples and mark boundary ring (`on_edge`) in one pass.
    sc.samples.clear();
    sc.core.clear();
    sc.heights.clear();

    let step_f = inp.tstep as f32;
    let half_i = inp.tstep / 2;
    let x_base = (inp.tx0 + inp.i0 * inp.tstep + half_i) as f32 + 0.5 - frame.cx;
    let z_base = (inp.tz0 + inp.j0 * inp.tstep + half_i) as f32 + 0.5 - frame.cz;
    let u0_grid = x_base * frame.ux + z_base * frame.uz;
    let v0_grid = -x_base * frame.uz + z_base * frame.ux;
    let du_di = step_f * frame.ux;
    let dv_di = -step_f * frame.uz;
    let du_dj = step_f * frame.uz;
    let dv_dj = step_f * frame.ux;

    let (w, h) = (inp.w, inp.h);
    let mut total_inside = 0usize;
    let mut max_floor_req = (inp.b_base + 22).max(inp.ground_clear);

    for lj in 0..h {
        let row_k = lj * w;
        let row_top = ((inp.j0 + lj as i32) as usize) * inp.tw;
        let edge_y = lj == 0 || lj + 1 == h;
        let u_row = u0_grid + lj as f32 * du_dj;
        let v_row = v0_grid + lj as f32 * dv_dj;
        for li in 0..w {
            let k = row_k + li;
            if !inp.inside[k] {
                continue;
            }
            total_inside += 1;
            // `min_roof[k]` is `(b_base + 22).max(ground + 16)`; `ground + 22` is `min_roof[k] + 6` when ground-limited.
            let mr = inp.min_roof[k] as i32;
            if mr + 6 > max_floor_req && mr > inp.b_base + 22 {
                max_floor_req = mr + 6;
            }
            let val = inp.repaired[k];
            if val == NONE || (val as i32) < mr {
                continue;
            }
            let on_edge = edge_y
                || li == 0
                || li + 1 == w
                || !inp.inside[k - 1]
                || !inp.inside[k + 1]
                || !inp.inside[k - w]
                || !inp.inside[k + w];
            let tint = inp.pack_tint[row_top + (inp.i0 + li as i32) as usize];
            let idx = sc.samples.len();
            sc.samples.push(Sample {
                u: u_row + li as f32 * du_di,
                v: v_row + li as f32 * dv_di,
                h: val,
                tint,
                on_edge,
            });
            if !on_edge {
                sc.core.push(idx);
            }
        }
    }

    // Require sufficient valid lidar coverage (>= 12 samples and >= 50% of footprint).
    if sc.samples.len() < 12 || sc.samples.len() * 10 < total_inside * 5 {
        return FittedRoof::SCAN;
    }
    if sc.core.len() < 8 {
        sc.core.clear();
        for i in 0..sc.samples.len() {
            sc.core.push(i);
        }
    }

    // Sort core heights once for mode finding & robust quantile bounds.
    sc.heights.clear();
    for &si in &sc.core {
        sc.heights.push(sc.samples[si].h);
    }
    let flat_h = flat_mode_height(&mut sc.heights);
    let cn = sc.heights.len();
    let h_p10 = sc.heights[cn / 10];
    let h_p90 = sc.heights[(cn * 9) / 10];
    let h_p85 = sc.heights[(cn * 85) / 100];

    // ── Candidate 1: Flat roof + optional rooftop boxes + straight parapet ──
    let mut flat_ok = false;
    let mut flat_mae = f32::MAX;
    let mut flat_inlier_frac = 0.0f32;
    let mut flat_parapet_h = 0u8;
    sc.cand_boxes.clear();

    // Ensure uphill terrain never pokes through the flat deck via `roof.max(g + 22)`.
    if flat_h >= max_floor_req {
        // Fast pre-check over core: skip box extraction completely when too many low outliers,
        // a genuine lower terrace/courtyard (`>= 1.5 m` below deck), or zero high cells.
        let mut pre_low = 0usize;
        let mut pre_deep_low = 0usize;
        let mut pre_high_box = 0usize;
        let mut pre_in = 0usize;
        let mut pre_err_sum = 0.0f32;
        for &si in &sc.core {
            let diff = sc.samples[si].h as i32 - flat_h;
            if diff.abs() <= 5 {
                pre_in += 1;
                pre_err_sum += diff.abs() as f32;
            } else if diff <= -6 {
                pre_low += 1;
                if diff <= -15 {
                    pre_deep_low += 1;
                }
            } else if diff >= 10 {
                pre_high_box += 1;
            }
        }
        let core_n = sc.core.len();
        let pre_low_ok = pre_low * 100 <= core_n * 10
            && pre_deep_low * 100 <= core_n * 5
            && pre_deep_low < 25;
        let boxes_ok = if !pre_low_ok {
            false
        } else if pre_high_box == 0 {
            true
        } else {
            extract_rooftop_boxes(inp, &frame, flat_h, total_inside, sc).0
        };
        if boxes_ok {
            let (inliers, err_sum, unexp_high, small_clutter) = if sc.cand_boxes.is_empty() {
                let small_c = sc.core.len() - pre_in - pre_low - pre_high_box;
                (pre_in, pre_err_sum, pre_high_box, small_c)
            } else {
                let mut inl = 0usize;
                let mut es = 0.0f32;
                let mut uh = 0usize;
                let mut sc_cnt = 0usize;
                for &si in &sc.core {
                    let s = sc.samples[si];
                    let mut target = flat_h;
                    let mut in_box = false;
                    for bx in &sc.cand_boxes {
                        if s.u >= bx.u0 && s.u <= bx.u1 && s.v >= bx.v0 && s.v <= bx.v1 {
                            target = target.max(bx.top as i32);
                            in_box = true;
                        }
                    }
                    let diff = s.h as i32 - target;
                    let adiff = diff.abs();
                    if adiff <= 5 {
                        inl += 1;
                        es += adiff as f32;
                    } else if !in_box && diff >= 10 {
                        uh += 1;
                    } else if !in_box && diff > 5 {
                        sc_cnt += 1;
                    }
                }
                (inl, es, uh, sc_cnt)
            };
            let core_n = sc.core.len();
            let inlier_frac = inliers as f32 / core_n as f32;
            let mae = if inliers > 0 { err_sum / inliers as f32 } else { f32::MAX };
            // Allow small rooftop clutter (< 1.0 m tall or < 1.5 × 1.5 m dropped clusters) to be cleaned off flat roofs
            // while rejecting lower wings (> 10% below deck) and large unboxed upper storeys (> 12% >= +1.0 m).
            let clutter_ok = unexp_high * 100 <= core_n * 12 && small_clutter * 100 <= core_n * 15;
            if inlier_frac >= 0.76 && clutter_ok && mae <= 2.4 {
                flat_ok = true;
                flat_mae = mae;
                flat_inlier_frac = inlier_frac;

                // Measure perimeter parapet height from valid non-box edge samples.
                sc.cluster_h.clear();
                for s in &sc.samples {
                    if !s.on_edge {
                        continue;
                    }
                    let in_box = sc.cand_boxes.iter().any(|bx| {
                        s.u >= bx.u0 && s.u <= bx.u1 && s.v >= bx.v0 && s.v <= bx.v1
                    });
                    if !in_box && (s.h as i32) >= flat_h - 6 {
                        sc.cluster_h.push(s.h);
                    }
                }
                let measured_excess = if sc.cluster_h.len() >= 4 {
                    median_i16(&mut sc.cluster_h) as i32 - flat_h
                } else {
                    0
                };
                flat_parapet_h = if measured_excess >= 3 {
                    measured_excess.clamp(3, 10) as u8
                } else if flat_h - inp.b_base >= 30 {
                    // Standard 40 cm (4-cell) architectural parapet ring on full-height flat roofs.
                    4
                } else {
                    0
                };
            }
        }
    }

    // ── Candidates 2–4: Shed, Gable, Hip (only when roof has meaningful slope spread and isn't already tightly flat) ──
    let spread = (h_p90 as i32) - (h_p10 as i32);
    let max_pitch_spread = (frame.half_u * 1.4 + 24.0) as i32;
    let mut best_pitched: Option<(RoofKind, f32, f32, f32)> = None; // (kind, mae, penalized_mae, inlier_frac)
    if spread >= 8 && spread <= max_pitch_spread && (!flat_ok || flat_mae > 1.7 || flat_inlier_frac < 0.88) {
        // Strided subsampling (~400 samples on giant footprints) keeps p95 pack decode fast with negligible fit loss.
        let stride = (sc.core.len() / 400).max(1);
        if let Some((k, mae, inf)) = fit_shed(&sc.samples, &sc.core, stride, &frame, h_p10, h_p90) {
            if inf >= 0.86 && mae <= 1.8 {
                best_pitched = Some((k, mae, mae + 0.8, inf));
            }
        }
        let gable = fit_gable(&sc.samples, &sc.core, stride, &frame, h_p10, h_p90, h_p85, &mut sc.work_f);
        if let Some((k, mae, inf)) = gable {
            if inf >= 0.80 && mae <= 2.8 {
                let pen = mae + 1.0;
                if best_pitched.is_none_or(|(_, _, bp, _)| pen < bp) {
                    best_pitched = Some((k, mae, pen, inf));
                }
            }
        }
        if spread >= 12 && (gable.is_some() || spread >= 16) {
            if let Some((k, mae, inf)) = fit_hip(&sc.samples, &sc.core, stride, &frame, h_p10, h_p90) {
                // Hip must strictly beat gable by >= 0.5 cells MAE to justify its extra degrees of freedom.
                let beats_gable = gable.is_none_or(|(_, gm, _)| mae + 0.5 < gm);
                if inf >= 0.80 && mae <= 2.8 && beats_gable {
                    let pen = mae + 1.5;
                    if best_pitched.is_none_or(|(_, _, bp, _)| pen < bp) {
                        best_pitched = Some((k, mae, pen, inf));
                    }
                }
            }
        }
    }

    // ── Model selection (Occam's Razor: prefer Flat unless pitched beats it decisively) ──
    let chosen = match (flat_ok, best_pitched) {
        (true, Some((pk, p_mae, _, p_inf))) => {
            if (flat_mae > 1.8 && p_mae < flat_mae * 0.65 && p_inf >= flat_inlier_frac - 0.04)
                || (p_inf > flat_inlier_frac + 0.08 && p_mae <= flat_mae)
            {
                pk
            } else {
                RoofKind::Flat {
                    height: flat_h.clamp(-32767, 32767) as i16,
                    parapet_h: flat_parapet_h,
                }
            }
        }
        (true, None) => RoofKind::Flat {
            height: flat_h.clamp(-32767, 32767) as i16,
            parapet_h: flat_parapet_h,
        },
        (false, Some((pk, _, _, _))) => pk,
        (false, None) => {
            // Never fall back to raw jagged stepped lidar roof meshes on regular buildings: synthesize a clean
            // multi-tier architectural flat deck + step-separated rectangular RoofBoxes aligned to the building frame.
            let heights = std::mem::take(&mut sc.heights);
            let res = fit_multitier_flat(inp, &frame, &heights, flat_h, max_floor_req, sc);
            sc.heights = heights;
            match res {
                Some((kind, _)) => kind,
                None => return FittedRoof::SCAN,
            }
        }
    };

    let tint = median_roof_tint(
        &sc.samples,
        &sc.core,
        inp.is_living_foliage,
        &mut sc.tints_grey,
        &mut sc.tints_tone,
    );

    let (box_first, box_count, max_h) = match chosen {
        RoofKind::Flat { height, parapet_h } => {
            let first = out_boxes.len() as u32;
            let count = sc.cand_boxes.len().min(u16::MAX as usize) as u16;
            let mut mh = (height as i32 + parapet_h as i32).clamp(-32767, 32767) as i16;
            for bx in sc.cand_boxes.iter().take(count as usize) {
                mh = mh.max(bx.top);
                out_boxes.push(*bx);
            }
            (first, count, mh)
        }
        RoofKind::Shed { base, slope_u, slope_v, .. } => {
            let mh = (base + slope_u.abs() * frame.half_u + slope_v.abs() * frame.half_v)
                .ceil()
                .clamp(-32767.0, 32767.0) as i16;
            (0, 0, mh)
        }
        RoofKind::Gable { ridge_h, .. } | RoofKind::Hip { ridge_h, .. } => {
            (0, 0, ridge_h.ceil().clamp(-32767.0, 32767.0) as i16)
        }
        RoofKind::Scan => return FittedRoof::SCAN,
    };

    FittedRoof {
        cx: frame.cx,
        cz: frame.cz,
        ux: frame.ux,
        uz: frame.uz,
        kind: chosen,
        tint,
        box_first,
        box_count,
        max_h,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bayc_fitted_roof_and_box_roundtrip_and_reject_corrupt_bytes() {
        let samples = [
            FittedRoof::SCAN,
            FittedRoof {
                cx: 120.5, cz: 240.25, ux: 0.70710677, uz: 0.70710677,
                kind: RoofKind::Flat { height: 420, parapet_h: 5 },
                tint: 7, box_first: 0, box_count: 2, max_h: 445,
            },
            FittedRoof {
                cx: 300.0, cz: 100.0, ux: 1.0, uz: 0.0,
                kind: RoofKind::Shed { base: 250.5, slope_u: 0.25, slope_v: 0.0, eave_min: 235 },
                tint: 9, box_first: 0, box_count: 0, max_h: 268,
            },
            FittedRoof {
                cx: 500.0, cz: 500.0, ux: 0.0, uz: 1.0,
                kind: RoofKind::Gable { ridge_h: 310.0, eave_h: 280.0, slope: 0.5, ridge_off: -2.0, along_v: true },
                tint: colour(2, 6), box_first: 0, box_count: 0, max_h: 310,
            },
            FittedRoof {
                cx: 800.0, cz: 400.0, ux: 0.8, uz: 0.6,
                kind: RoofKind::Hip { ridge_h: 340.0, eave_h: 300.0, slope_v: 0.45, slope_u: 0.5, ridge_half_u: 22.5 },
                tint: 6, box_first: 0, box_count: 0, max_h: 340,
            },
        ];
        let mut buf = Vec::new();
        for r in &samples {
            buf.clear();
            write_fitted_roof_bayc(r, &mut buf);
            assert_eq!(buf.len(), FITTED_ROOF_BAYC_BYTES);
            let decoded = read_fitted_roof_bayc(&buf, 4).expect("valid roundtrip");
            assert_eq!(decoded, *r);
        }
        // Out-of-bounds box range must be rejected cleanly without panicking.
        buf.clear();
        write_fitted_roof_bayc(&samples[1], &mut buf);
        assert!(read_fitted_roof_bayc(&buf, 1).is_none(), "out-of-bounds box_count must fail");
        // Unknown tag must be rejected.
        buf[40] = 99;
        assert!(read_fitted_roof_bayc(&buf, 4).is_none(), "unknown roof tag must fail");
        // Non-finite float must be rejected.
        buf.clear();
        write_fitted_roof_bayc(&samples[1], &mut buf);
        buf[0..4].copy_from_slice(&f32::NAN.to_bits().to_le_bytes());
        assert!(read_fitted_roof_bayc(&buf, 4).is_none(), "NaN coordinate must fail");

        let bx = RoofBox { u0: -12.5, u1: 12.5, v0: -10.0, v1: 15.0, top: 445 };
        buf.clear();
        write_roof_box_bayc(&bx, &mut buf);
        assert_eq!(buf.len(), ROOF_BOX_BAYC_BYTES);
        assert_eq!(read_roof_box_bayc(&buf), Some(bx));
        buf[0..4].copy_from_slice(&f32::INFINITY.to_bits().to_le_bytes());
        assert!(read_roof_box_bayc(&buf).is_none(), "Inf box bound must fail");
    }
}
