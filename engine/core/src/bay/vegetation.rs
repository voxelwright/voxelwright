//! SF tree forms. One horizontal sample intersects the limbs and leaf clusters once,
//! then all vertical cells and physics queries share the same wood and leaf spans.
use super::{REACH, TRUNK_PLANTED, TRUNK_SPECIES_KNOWN, TreeWhat, cos_sin_turns, hash};
use crate::hash::noise;
use crate::kinds::colour;

// Bits 19..21 of the existing BAY1 trunk word, set by street_detail.plant.
// Zero also works for old tiles without a species survey.
const PLANE: i32 = 1;
const FIG: i32 = 2;
const GUM: i32 = 3;
const CYPRESS: i32 = 4;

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

/// A tree the city's record names, on a trunk the survey saw (not one `plant` put there).
pub(super) fn recorded(flags: i32) -> bool {
    flags & (TRUNK_SPECIES_KNOWN | TRUNK_PLANTED) == TRUNK_SPECIES_KNOWN
}

/// How far a crown reaches from its trunk, in cells, for a tree `height` cells tall. A recorded tree's measured
/// radius is read off the same canopy strip that clips it, so it is not taken narrower than its height says.
pub(super) fn radius(tr: [i32; 4], height: f32) -> f32 {
    let measured = ((tr[3] >> 8) & 255) as f32;
    let r = if measured <= 0.0 {
        (height * 0.40).max(14.0)
    } else if recorded(tr[3]) {
        measured.max(height * 0.28)
    } else {
        measured
    };
    r.min(REACH as f32)
}

/// How far from its trunk a recorded tree standing on `base` may put a cell in a column. The blocks' height bounds
/// and the single-cell queries both ask, so neither stops short of the drawn crown.
pub(super) fn reach(tr: [i32; 4], base: i32) -> i32 {
    radius(tr, (tr[2] - base).max(28) as f32).ceil() as i32 + 2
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
    let height = (tr[2] - base).max(28) as f32;
    let radius = radius(tr, height);
    if far2 > (radius + 2.0).powi(2) {
        return None;
    }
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
    let clear = ground + if road { 32 } else { 18 };
    let fork = (peak - deep - 0.24 * radius).max((base + 19) as f32);
    let stem_r = ((tr[3] & 255) as f32 + 0.5).max(size as f32 * 0.72);
    // A trunk on the carriageway was rejected at load. A recorded tree that stands on the pavement's raster but on
    // the road side of the surveyed kerb line is still a tree at the kerb (#1867).
    let stem = (!road || recorded(tr[3])) && far2 <= stem_r * stem_r;
    let mut wood = stem.then_some([ground, (peak - deep * 0.29) as i32]);
    let mut lo = f32::INFINITY;
    let mut hi = f32::NEG_INFINITY;
    let mut edge = 1.0f32;

    // Overlap a high leader with five lower sprays. Each limb enters the same
    // spray it supports. Turn the entire scaffold once per tree, then rotate by 72°.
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
        // Mature, spreading crowns carry a second tier between the main limbs.
        // A single ring left conspicuous bare wedges in the widest park trees.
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
