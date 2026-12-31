//! SF tree forms. One horizontal sample intersects the limbs and leaf clusters once,
//! then all vertical cells and physics queries share the same wood and leaf spans.
use super::{REACH, TreeWhat, cos_sin_turns, hash};
use crate::hash::noise;
use crate::kinds::colour;

// Bits 19..21 of the existing BAY1 trunk word, set by street_detail.plant.
// Zero also works for old tiles without a species survey.
pub(super) const PLANE: i32 = 1;
pub(super) const FIG: i32 = 2;
pub(super) const GUM: i32 = 3;
pub(super) const CYPRESS: i32 = 4;

/// Maximum crown ellipsoid pads emitted for one broadleaf tree (1 leader + 5 primary + 5 secondary).
pub(super) const MAX_PADS: usize = 11;

/// One crown ellipsoid pad relative to the trunk base `(tr[0], tr[1])`, in 10 cm cells.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct CrownPad {
    /// Local X offset from `tr[0]` in cells.
    pub(super) px: f32,
    /// World Y center in cells.
    pub(super) py: f32,
    /// Local Z offset from `tr[1]` in cells.
    pub(super) pz: f32,
    /// Horizontal radius in cells.
    pub(super) r: f32,
    /// Vertical half-height in cells.
    pub(super) ry: f32,
    /// True for the five primary spray pads that carry a supporting wood limb from `fork`.
    pub(super) limb: bool,
}

/// Shared geometric scaffold of one broadleaf tree (`crown()` and `bay::trees` both read this).
#[derive(Clone, Copy, Debug)]
pub(super) struct CrownScaffold {
    pub(super) radius: f32,
    pub(super) deep: f32,
    pub(super) peak: f32,
    pub(super) fork: f32,
    pub(super) seed: u32,
    pub(super) form: i32,
    pub(super) pads: [CrownPad; MAX_PADS],
    pub(super) len: usize,
}

impl CrownScaffold {
    #[inline]
    pub(super) fn slice(&self) -> &[CrownPad] {
        &self.pads[..self.len]
    }
}

/// Horizontal crown reach in 10 cm cells for a broadleaf trunk `[tx, tz, top_y, flags]`.
#[inline]
pub(super) fn crown_radius(tr: [i32; 4], base: i32) -> f32 {
    let height = (tr[2] - base).max(28) as f32;
    let measured = (tr[3] >> 8) & 255;
    if measured > 0 {
        measured as f32
    } else {
        (height * 0.40).max(14.0)
    }
    .min(REACH as f32)
}

/// Stem radius in 10 cm cells at voxel cell size `size`.
#[inline]
pub(super) fn stem_radius(tr: [i32; 4], size: i32) -> f32 {
    ((tr[3] & 255) as f32 + 0.5).max(size as f32 * 0.72)
}

/// Top cell Y of a broadleaf trunk's central stem.
#[inline]
pub(super) fn stem_top_y(peak: f32, deep: f32) -> i32 {
    (peak - deep * 0.29) as i32
}

/// Species-overridden foliage palette index for a broadleaf form.
#[inline]
pub(super) fn form_tint(form: i32, tint: u8) -> u8 {
    match form {
        PLANE => colour(6, 5),
        FIG => colour(7, 6),
        GUM => colour(9, 8),
        CYPRESS => colour(8, 6),
        _ => tint,
    }
}

/// Computes the exact crown ellipsoid pads for a surveyed broadleaf tree.
/// Shared between `crown()` (voxel rasterizer) and `bay::trees` (FFI lobe exporter)
/// so voxel crowns and instanced lobe meshes agree by construction.
#[inline]
pub(super) fn pads(tr: [i32; 4], base: i32) -> CrownScaffold {
    let height = (tr[2] - base).max(28) as f32;
    let radius = crown_radius(tr, base);
    let seed = hash(tr[0], tr[1], 1433);
    let form = (tr[3] >> 19) & 7;
    // Height fraction occupied by leaves, side lobe radius, crown drift to the east.
    let (depth, spread, drift) = match form {
        PLANE => (0.54, 0.42, 0.0),
        FIG => (0.58, 0.53, 0.0),
        GUM => (0.63, 0.36, 0.08),
        CYPRESS => (0.35, 0.50, 0.20),
        _ => (0.47 + (seed & 7) as f32 * 0.018, 0.44, 0.0),
    };
    let deep = (height * depth)
        .clamp(14.0, 95.0)
        .min((radius * 2.4).max(24.0));
    let peak = tr[2] as f32;
    let fork = (peak - deep - 0.24 * radius).max((base + 19) as f32);

    let mut out = [CrownPad { px: 0.0, py: 0.0, pz: 0.0, r: 0.0, ry: 0.0, limb: false }; MAX_PADS];
    let mut len = 0usize;
    let mut push = |px: f32, pz: f32, py: f32, r: f32, ry: f32, limb: bool| {
        out[len] = CrownPad { px, py, pz, r, ry, limb };
        len += 1;
    };

    // Overlap a high leader with five lower sprays. Each limb enters the same
    // spray it supports. Turn the entire scaffold once per tree, then rotate by 72°.
    let (mut ux, mut uz) = cos_sin_turns((seed >> 24) as f32 / 256.0);
    push(
        radius * drift * 0.5,
        0.0,
        peak - deep * 0.30,
        radius * (spread + 0.09),
        deep * 0.30,
        false,
    );
    for i in 0..5 {
        let bits = seed >> (i * 5);
        let arm = radius * (0.44 + (bits & 3) as f32 * 0.05);
        let py = peak - deep * (0.43 + ((bits >> 2) & 7) as f32 * 0.045);
        let px = ux * arm + radius * drift;
        let pz = uz * arm;
        push(px, pz, py, radius * spread, deep * 0.275, true);
        // Mature, spreading crowns carry a second tier between the main limbs.
        // A single ring left conspicuous bare wedges in the widest park trees.
        if radius >= 38.0 && form != GUM {
            push(
                radius * (0.55 * ux - 0.40 * uz + drift),
                radius * (0.40 * ux + 0.55 * uz),
                peak - deep * (0.31 + (bits & 3) as f32 * 0.04),
                radius * 0.345,
                deep * 0.21,
                false,
            );
        }
        (ux, uz) = (
            0.309017 * ux - 0.95105654 * uz,
            0.95105654 * ux + 0.309017 * uz,
        );
    }

    CrownScaffold { radius, deep, peak, fork, seed, form, pads: out, len }
}

/// One wood interval per column. Join touching limbs, but never fill the
/// air between two trees. A grounded stem takes priority over a loose limb.
pub(super) fn combine_wood(
    near: Option<[i32; 2]>,
    upper: Option<[i32; 2]>,
    ground: i32,
) -> Option<[i32; 2]> {
    match (near, upper) {
        (Some([a, b]), Some([c, d])) if c <= b + 1 && a <= d + 1 => Some([a.min(c), b.max(d)]),
        (Some([a, _]), Some([c, _])) if c <= ground && a > ground => upper,
        _ => near.or(upper),
    }
}

pub(super) fn crown(
    tr: [i32; 4],
    base: i32,
    x: i32,
    z: i32,
    ground: i32,
    survey: i32,
    road: bool,
    size: i32,
    tint: u8,
) -> Option<TreeWhat> {
    let dx = (x - tr[0]) as f32;
    let dz = (z - tr[1]) as f32;
    let far2 = dx * dx + dz * dz;
    let radius = crown_radius(tr, base);
    if far2 > (radius + 2.0).powi(2) {
        return None;
    }
    let sc = pads(tr, base);
    let (deep, peak, fork, seed, form) = (sc.deep, sc.peak, sc.fork, sc.seed, sc.form);
    let clear = ground + if road { 32 } else { 18 };
    let stem_r = stem_radius(tr, size);
    let stem = !road && far2 <= stem_r * stem_r;
    let mut wood = stem.then_some([ground, stem_top_y(peak, deep)]);
    let mut lo = f32::INFINITY;
    let mut hi = f32::NEG_INFINITY;
    let mut edge = 1.0f32;

    for p in sc.slice() {
        let q = ((dx - p.px).powi(2) + (dz - p.pz).powi(2)) / (p.r * p.r);
        if q < 1.0 {
            let half = p.ry * (1.0 - q).sqrt();
            lo = lo.min(p.py - half);
            hi = hi.max(p.py + half);
            edge = edge.min(q);
        }
        if p.limb && !stem && !road && size <= 4 {
            let length2 = p.px * p.px + p.pz * p.pz;
            let u = ((dx * p.px + dz * p.pz) / length2).clamp(0.0, 1.0);
            let width = (stem_r * 0.72 * (1.0 - 0.50 * u)).max(0.94 * size as f32);
            if (dx - p.px * u).powi(2) + (dz - p.pz * u).powi(2) <= width * width {
                let rise = (p.py - fork).max(0.0);
                let y = fork + rise * u;
                let half = width + 0.65 * size as f32 * rise / length2.sqrt();
                wood = Some([((y - half) as i32).max(clear), (y + half).ceil() as i32]);
            }
        }
    }

    // Break up the half-metre survey steps in coherent sprays. Never pull a low
    // lidar return up to form a disconnected shelf under a tall tree.
    let rough = (noise(x + z, x - z, 8, seed) - 0.5) * 0.22 * deep;
    // Feather the outer fifth toward the survey limit instead of cutting a
    // vertical face across the widest lobes. Preserve a core in each spray.
    let taper = ((far2 / (radius * radius) - 0.64) * 2.55).clamp(0.0, 0.92);
    let trim = (hi - lo).max(0.0) * 0.5 * taper;
    let fleck = (hash(x, z, seed) & 3) as f32 * 0.6 + trim;
    let mut foot = ((lo + rough + fleck) as i32).max(clear);
    let mut top = ((hi - rough - fleck) as i32).min(survey).min(tr[2]);
    if !stem {
        wood = wood.and_then(|[a, b]| (a <= b.min(survey)).then_some([a, b.min(survey)]));
    }
    if top < foot.saturating_add(3) {
        top = wood?[1];
        foot = top + 1;
    } else if let Some([start, end]) = wood {
        if stem {
            // Wood is tested before leaves. From the survey cap to the
            // end of a continuous stem, only wood occupies this column.
            top = top.max(end);
        } else {
            wood = (start <= top).then_some([start, end.min(top)]);
        }
    }
    let tint = form_tint(form, tint);
    Some(TreeWhat::Crown {
        foot,
        top,
        lower: None,
        trunk: wood,
        tint,
        edge,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pre-refactor `crown()` reference kept solely to prove bit-exact invariance after extracting `pads()`.
    fn crown_reference(
        tr: [i32; 4],
        base: i32,
        x: i32,
        z: i32,
        ground: i32,
        survey: i32,
        road: bool,
        size: i32,
        tint: u8,
    ) -> Option<TreeWhat> {
        let dx = (x - tr[0]) as f32;
        let dz = (z - tr[1]) as f32;
        let far2 = dx * dx + dz * dz;
        let height = (tr[2] - base).max(28) as f32;
        let measured = (tr[3] >> 8) & 255;
        let radius = if measured > 0 {
            measured as f32
        } else {
            (height * 0.40).max(14.0)
        }
        .min(REACH as f32);
        if far2 > (radius + 2.0).powi(2) {
            return None;
        }
        let seed = hash(tr[0], tr[1], 1433);
        let form = (tr[3] >> 19) & 7;
        let (depth, spread, drift) = match form {
            PLANE => (0.54, 0.42, 0.0),
            FIG => (0.58, 0.53, 0.0),
            GUM => (0.63, 0.36, 0.08),
            CYPRESS => (0.35, 0.50, 0.20),
            _ => (0.47 + (seed & 7) as f32 * 0.018, 0.44, 0.0),
        };
        let deep = (height * depth)
            .clamp(14.0, 95.0)
            .min((radius * 2.4).max(24.0));
        let peak = tr[2] as f32;
        let clear = ground + if road { 32 } else { 18 };
        let fork = (peak - deep - 0.24 * radius).max((base + 19) as f32);
        let stem_r = ((tr[3] & 255) as f32 + 0.5).max(size as f32 * 0.72);
        let stem = !road && far2 <= stem_r * stem_r;
        let mut wood = stem.then_some([ground, (peak - deep * 0.29) as i32]);
        let mut lo = f32::INFINITY;
        let mut hi = f32::NEG_INFINITY;
        let mut edge = 1.0f32;

        let (mut ux, mut uz) = cos_sin_turns((seed >> 24) as f32 / 256.0);
        let mut pad = |px: f32, pz: f32, y: f32, r: f32, ry: f32| {
            let q = ((dx - px).powi(2) + (dz - pz).powi(2)) / (r * r);
            if q < 1.0 {
                let half = ry * (1.0 - q).sqrt();
                lo = lo.min(y - half);
                hi = hi.max(y + half);
                edge = edge.min(q);
            }
        };
        pad(
            radius * drift * 0.5,
            0.0,
            peak - deep * 0.30,
            radius * (spread + 0.09),
            deep * 0.30,
        );
        for i in 0..5 {
            let bits = seed >> (i * 5);
            let arm = radius * (0.44 + (bits & 3) as f32 * 0.05);
            let py = peak - deep * (0.43 + ((bits >> 2) & 7) as f32 * 0.045);
            let px = ux * arm + radius * drift;
            let pz = uz * arm;
            pad(px, pz, py, radius * spread, deep * 0.275);
            if radius >= 38.0 && form != GUM {
                pad(
                    radius * (0.55 * ux - 0.40 * uz + drift),
                    radius * (0.40 * ux + 0.55 * uz),
                    peak - deep * (0.31 + (bits & 3) as f32 * 0.04),
                    radius * 0.345,
                    deep * 0.21,
                );
            }
            if !stem && !road && size <= 4 {
                let length2 = px * px + pz * pz;
                let u = ((dx * px + dz * pz) / length2).clamp(0.0, 1.0);
                let width = (stem_r * 0.72 * (1.0 - 0.50 * u)).max(0.94 * size as f32);
                if (dx - px * u).powi(2) + (dz - pz * u).powi(2) <= width * width {
                    let rise = (py - fork).max(0.0);
                    let y = fork + rise * u;
                    let half = width + 0.65 * size as f32 * rise / length2.sqrt();
                    wood = Some([((y - half) as i32).max(clear), (y + half).ceil() as i32]);
                }
            }
            (ux, uz) = (
                0.309017 * ux - 0.95105654 * uz,
                0.95105654 * ux + 0.309017 * uz,
            );
        }

        let rough = (noise(x + z, x - z, 8, seed) - 0.5) * 0.22 * deep;
        let taper = ((far2 / (radius * radius) - 0.64) * 2.55).clamp(0.0, 0.92);
        let trim = (hi - lo).max(0.0) * 0.5 * taper;
        let fleck = (hash(x, z, seed) & 3) as f32 * 0.6 + trim;
        let mut foot = ((lo + rough + fleck) as i32).max(clear);
        let mut top = ((hi - rough - fleck) as i32).min(survey).min(tr[2]);
        if !stem {
            wood = wood.and_then(|[a, b]| (a <= b.min(survey)).then_some([a, b.min(survey)]));
        }
        if top < foot.saturating_add(3) {
            top = wood?[1];
            foot = top + 1;
        } else if let Some([start, end]) = wood {
            if stem {
                top = top.max(end);
            } else {
                wood = (start <= top).then_some([start, end.min(top)]);
            }
        }
        let tint = match form {
            PLANE => colour(6, 5),
            FIG => colour(7, 6),
            GUM => colour(9, 8),
            CYPRESS => colour(8, 6),
            _ => tint,
        };
        Some(TreeWhat::Crown {
            foot,
            top,
            lower: None,
            trunk: wood,
            tint,
            edge,
        })
    }

    #[test]
    fn crown_is_bit_identical_after_extracting_pads() {
        let cases = [
            // (trunk [tx, tz, top_y, flags], base, survey_cap)
            ([552_100, 665_200, 180, 2 | (24 << 8)], 100, 185),
            ([552_117, 665_241, 230, 3 | (44 << 8) | (PLANE << 19)], 100, 235),
            ([552_143, 665_289, 250, 4 | (52 << 8) | (FIG << 19)], 105, 220),
            ([552_179, 665_313, 275, 3 | (46 << 8) | (GUM << 19)], 100, 280),
            ([552_211, 665_355, 210, 2 | (40 << 8) | (CYPRESS << 19)], 95, 215),
            ([552_251, 665_397, 145, 1], 100, 145), // unmeasured radius fallback
        ];
        for (tr, base, survey) in cases {
            let r = crown_radius(tr, base).ceil() as i32 + 3;
            let sc = pads(tr, base);
            assert!(sc.len == 6 || sc.len == 11, "unexpected pad count {}", sc.len);
            for size in [1, 2, 4, 8] {
                for road in [false, true] {
                    for dz in (-r..=r).step_by(3) {
                        for dx in (-r..=r).step_by(3) {
                            let x = tr[0] + dx;
                            let z = tr[1] + dz;
                            let got = crown(tr, base, x, z, base, survey, road, size, colour(7, 5));
                            let want = crown_reference(tr, base, x, z, base, survey, road, size, colour(7, 5));
                            match (got, want) {
                                (None, None) => {}
                                (
                                    Some(TreeWhat::Crown { foot: gf, top: gt, lower: gl, trunk: gtr, tint: gti, edge: ge }),
                                    Some(TreeWhat::Crown { foot: wf, top: wt, lower: wl, trunk: wtr, tint: wti, edge: we }),
                                ) => {
                                    assert_eq!((gf, gt, gl, gtr, gti, ge.to_bits()), (wf, wt, wl, wtr, wti, we.to_bits()),
                                        "mismatch for tr={tr:?} at ({dx},{dz}) size={size} road={road}");
                                }
                                _ => panic!("variant mismatch for tr={tr:?} at ({dx},{dz}) size={size} road={road}"),
                            }
                        }
                    }
                }
            }
        }
    }
}
