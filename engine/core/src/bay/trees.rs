//! Surveyed SF street trees exposed as structured crown-lobe, palm-crown, and stem
//! descriptors over the Wasm FFI (#2647, Slice A1).
//!
//! Broadleaf crowns read the exact [`vegetation::pads`] scaffold used by [`vegetation::crown`],
//! apply the same trunk/landmark rejection rules as [`Pack::tree_what`], and pack each surviving
//! stem, lobe ellipsoid, or palm crown into a fixed 12-word (`48`-byte) [`TreeWire`] record with
//! exact `1/32`-cell `i32` world coordinates (zero `f32` precision loss at SF city coordinates).

use super::vegetation;
use super::{
    CANOPY, NONE, PATCH, Pack, ROAD, STATE, TRUNK_PALM, TRUNK_PALM_FAN, TRUNK_PLANTED,
    cos_sin_turns, foliage_tint, heroes_at, is_style_c, lidar_pole, measured_foliage, palm_reach,
    pick,
};
use crate::hash::{FastSet, hash, hash3};
use crate::kinds::{LEAVES, OWN, WOOD, colour, kind};
use crate::landmarks;
use crate::tree::Kind;
use std::cell::RefCell;

/// Number of `i32` words per packed tree-part record emitted by `bay_trees(x, z, size)` (#2647).
pub const TREE_STRIDE: usize = 12;

/// Fixed-point sub-cell scale for world coordinates and radii (`1/32` of a 10 cm cell = 3.125 mm).
pub const POS_SCALE: i32 = 32;

/// Full turn denominator for wire yaw (`1/65536` of a full turn, stored in low 16 bits of `yaw`).
pub const YAW_TURN: u32 = 65_536;

/// Maximum window `size` (cells) accepted by `bay_trees(x, z, size)` (matches `bay::furniture::tell`).
pub const MAX_QUERY_SIZE: i32 = 8_192;

/// Maximum packed tree-part records returned by a single `bay_trees(x, z, size)` query.
pub const MAX_QUERY_RECORDS: usize = 32_768;

/// Flag bits packed into bits 24..31 of wire word 1 (`meta`).
pub const FLAG_SURVEY_CLIPPED: u8 = 1 << 0;
pub const FLAG_LIMB: u8 = 1 << 1;
pub const FLAG_PLANTED: u8 = 1 << 2;

/// Geometry part kind packed into bits 0..7 of wire word 1 (`meta`).
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TreePartKind {
    /// Tapered trunk/stem (`stemMesh` in `engine/page/street-tree-mesh.ts`).
    Stem = 1,
    /// Ellipsoid foliage lobe (`lobeMesh` in `engine/page/street-tree-mesh.ts`).
    Lobe = 2,
    /// Three-whorl palm frond crown centered at stem tip (`palmMesh` in `engine/page/street-tree-mesh.ts`).
    PalmCrown = 3,
}

impl TreePartKind {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::Stem),
            2 => Some(Self::Lobe),
            3 => Some(Self::PalmCrown),
            _ => None,
        }
    }
}

/// Tree species / silhouette form packed into bits 8..15 of wire word 1 (`meta`).
/// Matches `LobeForm` / `PalmForm` in `engine/page/street-tree-mesh.ts` plus `Shrub` (#2647).
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TreeForm {
    Broadleaf = 0,
    Plane = 1,
    Ficus = 2,
    Gum = 3,
    Cypress = 4,
    Fan = 5,
    Feather = 6,
    Shrub = 7,
}

impl TreeForm {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Broadleaf),
            1 => Some(Self::Plane),
            2 => Some(Self::Ficus),
            3 => Some(Self::Gum),
            4 => Some(Self::Cypress),
            5 => Some(Self::Fan),
            6 => Some(Self::Feather),
            7 => Some(Self::Shrub),
            _ => None,
        }
    }
}

/// Wire layout of one packed tree-part record emitted by `bay_trees(x, z, size)` at `bay_trees_told()`.
/// Exactly 12 `i32` words (48 bytes), locked by `abi_check.rs` and `test/ffi-abi.mjs`.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TreeWire {
    /// Word 0: deterministic non-zero tree ID (`tree_id(tr)`), shared by a tree's stem and lobes.
    pub tree_id: i32,
    /// Word 1: `part | (form << 8) | (part_index << 16) | (flags << 24)`.
    pub meta: i32,
    /// Word 2: world X in `1/32` cell (stem foot center or lobe/palm-crown center).
    pub x32: i32,
    /// Word 3: world Y in `1/32` cell (stem foot Y or lobe/palm-crown center Y).
    pub y32: i32,
    /// Word 4: world Z in `1/32` cell (stem foot center or lobe/palm-crown center).
    pub z32: i32,
    /// Word 5: X radius in `1/32` cell (lobe rx / palm reach / stem base radius).
    pub rx32: i32,
    /// Word 6: Y extent in `1/32` cell (lobe ry / palm bud_rise / stem height).
    pub ry32: i32,
    /// Word 7: Z radius in `1/32` cell (lobe rz / palm reach / stem lean magnitude).
    pub rz32: i32,
    /// Word 8: yaw in `1/65536` turn (low 16 bits); high 16 bits reserved (`0`).
    pub yaw: i32,
    /// Word 9: deterministic appearance seed (`u32` bits as `i32`).
    pub seed: i32,
    /// Word 10: `leaf_kind: u16` (low 16) | (`bark_kind: u16` << 16).
    pub kinds: i32,
    /// Word 11: veil vertical cell bounds `(foot_y as i16)` (low 16) | (`top_y as i16` << 16).
    pub veil_y: i32,
}

const _: () = assert!(core::mem::size_of::<TreeWire>() == TREE_STRIDE * 4);

impl TreeWire {
    #[inline]
    pub const fn to_words(self) -> [i32; TREE_STRIDE] {
        [
            self.tree_id,
            self.meta,
            self.x32,
            self.y32,
            self.z32,
            self.rx32,
            self.ry32,
            self.rz32,
            self.yaw,
            self.seed,
            self.kinds,
            self.veil_y,
        ]
    }

    #[inline]
    pub const fn from_words(w: &[i32; TREE_STRIDE]) -> Self {
        Self {
            tree_id: w[0],
            meta: w[1],
            x32: w[2],
            y32: w[3],
            z32: w[4],
            rx32: w[5],
            ry32: w[6],
            rz32: w[7],
            yaw: w[8],
            seed: w[9],
            kinds: w[10],
            veil_y: w[11],
        }
    }

    #[inline]
    pub const fn part(self) -> Option<TreePartKind> {
        TreePartKind::from_u8((self.meta as u32 & 0xFF) as u8)
    }

    #[inline]
    pub const fn form(self) -> Option<TreeForm> {
        TreeForm::from_u8(((self.meta as u32 >> 8) & 0xFF) as u8)
    }

    #[inline]
    pub const fn part_index(self) -> u8 {
        ((self.meta as u32 >> 16) & 0xFF) as u8
    }

    #[inline]
    pub const fn flags(self) -> u8 {
        ((self.meta as u32 >> 24) & 0xFF) as u8
    }

    #[inline]
    pub const fn leaf_kind(self) -> Kind {
        (self.kinds as u32 & 0xFFFF) as Kind
    }

    #[inline]
    pub const fn bark_kind(self) -> Kind {
        ((self.kinds as u32 >> 16) & 0xFFFF) as Kind
    }

    #[inline]
    pub const fn veil_span(self) -> (i16, i16) {
        let u = self.veil_y as u32;
        ((u & 0xFFFF) as u16 as i16, (u >> 16) as u16 as i16)
    }
}

/// Deterministic, non-zero tree ID from a surveyed trunk `[tx, tz, top_y, flags]`.
/// Stable across tile reloads and identical across native and Wasm builds.
#[inline]
pub fn tree_id(tr: [i32; 4]) -> u32 {
    let h = hash3(tr[0], tr[1], tr[2], 0x5452_4545);
    if h == 0 { 1 } else { h }
}

/// Combines an integer world cell with a local cell offset into `1/32`-cell `i32`
/// without `f32` precision loss at city-scale coordinates. Non-finite offsets contribute `0`.
#[inline]
pub fn cell_offset_to_pos32(cell: i32, offset: f32) -> i32 {
    let base = i64::from(cell) * i64::from(POS_SCALE);
    let sub = if offset.is_finite() {
        (f64::from(offset) * f64::from(POS_SCALE)).round() as i64
    } else {
        0
    };
    base.saturating_add(sub)
        .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

/// Converts a non-negative cell extent/radius to `1/32`-cell `i32`. Non-finite or negative values yield `0`.
#[inline]
pub fn extent_to_pos32(cells: f32) -> i32 {
    if !cells.is_finite() || cells <= 0.0 {
        return 0;
    }
    (f64::from(cells) * f64::from(POS_SCALE))
        .round()
        .clamp(0.0, f64::from(i32::MAX)) as i32
}

/// Converts world cell coordinates (`f64`, lossless at city scale) to `1/32`-cell `i32`.
/// Returns `None` if any coordinate is non-finite or outside `i32` range.
#[inline]
pub fn cells_to_pos32(cells: [f64; 3]) -> Option<[i32; 3]> {
    let mut out = [0i32; 3];
    for (slot, &v) in out.iter_mut().zip(&cells) {
        if !v.is_finite() {
            return None;
        }
        let scaled = (v * f64::from(POS_SCALE)).round();
        if scaled < f64::from(i32::MIN) || scaled > f64::from(i32::MAX) {
            return None;
        }
        *slot = scaled as i32;
    }
    Some(out)
}

/// Converts `1/32`-cell `i32` coordinates back to world cells (`f64`, exact for all `1/32` steps).
#[inline]
pub fn pos32_to_cells(pos32: [i32; 3]) -> [f64; 3] {
    pos32.map(|v| f64::from(v) / f64::from(POS_SCALE))
}

#[inline]
fn pack_meta(part: TreePartKind, form: TreeForm, part_index: u8, flags: u8) -> i32 {
    (u32::from(part as u8)
        | (u32::from(form as u8) << 8)
        | (u32::from(part_index) << 16)
        | (u32::from(flags) << 24)) as i32
}

#[inline]
fn pack_u16_pair(lo: u16, hi: u16) -> i32 {
    (u32::from(lo) | (u32::from(hi) << 16)) as i32
}

#[inline]
fn pack_veil_y(foot: i32, top: i32) -> i32 {
    let lo = foot.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16 as u16;
    let hi = top.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16 as u16;
    pack_u16_pair(lo, hi)
}

/// Maps a broadleaf `BAY1` trunk form code (`(tr[3] >> 19) & 7`) to [`TreeForm`].
#[inline]
fn broadleaf_form(code: i32) -> TreeForm {
    match code {
        vegetation::PLANE => TreeForm::Plane,
        vegetation::FIG => TreeForm::Ficus,
        vegetation::GUM => TreeForm::Gum,
        vegetation::CYPRESS => TreeForm::Cypress,
        _ => TreeForm::Broadleaf,
    }
}

/// Whether any loaded landmark erases the trunk at `(tr[0], tr[1])`, matching `Pack::tree_what`.
fn trunk_erased_by_landmark(tr: [i32; 4], base_g: i32, is_palm: bool) -> bool {
    if !STATE.with(|st| st.landmarks.get()) {
        return false;
    }
    let erased_by_mask = STATE.with(|st| {
        st.heroes.borrow().iter().any(|h| {
            if tr[0] < h.low[0] || tr[0] > h.high[0] || tr[1] < h.low[1] || tr[1] > h.high[1] {
                return false;
            }
            let (u, w) = h.local(tr[0], tr[1], 0.0);
            landmarks::erases_tree(h.sort, u, w)
        })
    });
    if erased_by_mask {
        return true;
    }
    if is_palm {
        return false;
    }
    let (th, th_n) = heroes_at(tr[0], tr[1], 1);
    th[..th_n as usize].iter().flatten().any(|&(h, u, w)| {
        let up = (base_g + 15 - h.at[1]) as f32 * 0.1;
        landmarks::owns_world(h.sort, u, up, 1.5, w)
    })
}

/// Samples the pack's canopy survey over one broadleaf pad footprint to determine whether the
/// lidar survey supports leaves under that pad, its maximum survey height cap, and its minimum
/// vertical clearance above ground/road.
fn sample_pad_survey(
    p: &Pack,
    tr: [i32; 4],
    radius: f32,
    pad: vegetation::CrownPad,
) -> Option<(i32, i32)> {
    if p.tstep <= 0 || p.tw <= 0 {
        return None;
    }
    let px_w = tr[0] as f32 + pad.px;
    let pz_w = tr[1] as f32 + pad.pz;
    let tstep = p.tstep;
    let half_sample = tstep as f32 * 0.5;
    // Include any `tstep` grid sample whose square touches the pad circle and tree reach.
    let pad_lim = pad.r + half_sample * core::f32::consts::SQRT_2;
    let pad_lim2 = pad_lim * pad_lim;
    let reach_lim = radius + 2.0 + half_sample * core::f32::consts::SQRT_2;
    let reach_lim2 = reach_lim * reach_lim;

    let i0 = ((px_w - pad_lim).floor() as i32 - p.tx0).div_euclid(tstep).clamp(0, p.tw - 1);
    let i1 = ((px_w + pad_lim).ceil() as i32 - p.tx0).div_euclid(tstep).clamp(0, p.tw - 1);
    let j0 = ((pz_w - pad_lim).floor() as i32 - p.tz0).div_euclid(tstep).clamp(0, p.tw - 1);
    let j1 = ((pz_w + pad_lim).ceil() as i32 - p.tz0).div_euclid(tstep).clamp(0, p.tw - 1);

    let tw = p.tw as usize;
    let mut has_canopy = false;
    let mut max_survey = i32::MIN;
    let mut min_clear = i32::MAX;

    for tj in j0..=j1 {
        let sz = p.tz0 + tj * tstep + tstep / 2;
        let dz_p = sz as f32 - pz_w;
        let dz_t = (sz - tr[1]) as f32;
        let row = tj as usize * tw;
        for ti in i0..=i1 {
            let sx = p.tx0 + ti * tstep + tstep / 2;
            let dx_p = sx as f32 - px_w;
            if dx_p * dx_p + dz_p * dz_p > pad_lim2 {
                continue;
            }
            let dx_t = (sx - tr[0]) as f32;
            if dx_t * dx_t + dz_t * dz_t > reach_lim2 {
                continue;
            }
            let k = row + ti as usize;
            let cls = p.class[k];
            let top_raw = p.top[k];
            if cls & CANOPY == 0 || top_raw == NONE {
                continue;
            }
            let g = p.ground(sx, sz);
            let top_y = i32::from(top_raw);
            if top_y < g + 28 {
                continue;
            }
            let road = cls & 7 == ROAD || p.steps(sx, sz, cls);
            let clear = g + if road { 32 } else { 18 };
            has_canopy = true;
            max_survey = max_survey.max(top_y);
            min_clear = min_clear.min(clear);
        }
    }

    has_canopy.then_some((min_clear, max_survey))
}

/// Emits all wire records (stem + lobes or stem + palm crown) for one validated trunk in `p`.
pub(super) fn emit_trunk(p: &Pack, tr: [i32; 4], out: &mut Vec<TreeWire>) {
    let base_g = p.ground(tr[0], tr[1]);
    if p.tstep > 0 && (p.surface(tr[0], tr[1]).0 & 7 == ROAD || lidar_pole(tr[3], tr[2] - base_g)) {
        return;
    }
    let is_palm = tr[3] & TRUNK_PALM != 0;
    if tr[2] - base_g < 28 {
        return;
    }
    let id = tree_id(tr);
    if ERASED.with_borrow(|set| set.contains(&id)) {
        return;
    }
    if trunk_erased_by_landmark(tr, base_g, is_palm) {
        return;
    }

    let planted_flag = if tr[3] & TRUNK_PLANTED != 0 { FLAG_PLANTED } else { 0 };

    if is_palm {
        let tall = (tr[2] - base_g).max(28);
        let is_fan = tr[3] & TRUNK_PALM_FAN != 0;
        let form = if is_fan { TreeForm::Fan } else { TreeForm::Feather };
        let bud_rise = if is_fan {
            (tall as f32 * 0.11).clamp(9.0, 16.0)
        } else {
            (tall as f32 * 0.14).clamp(11.0, 22.0)
        };
        let head_y = (tr[2] - bud_rise.round() as i32).max(base_g + 22);
        let reach = palm_reach(tr, base_g) as f32;
        let h0 = hash(tr[0], tr[1], 837);
        let (lx, lz) = cos_sin_turns((h0 & 255) as f32 / 256.0);
        let lean_mag =
            (1.2 + ((h0 >> 8) & 7) as f32 * 0.35) * (tall as f32 / 120.0).clamp(0.5, 1.35);
        let r_base = if is_fan { 1.45f32 } else { 1.70f32 };
        let leaf_kind = kind(LEAVES, if is_fan { colour(6, 5) } else { colour(7, 5) });
        let bark_kind = kind(WOOD, colour(2, 9));
        let kinds = pack_u16_pair(leaf_kind, bark_kind);

        // Palm stem (foot at base_g, height to head_y, lean direction in yaw, lean magnitude in rz32).
        out.push(TreeWire {
            tree_id: id as i32,
            meta: pack_meta(TreePartKind::Stem, form, 0, planted_flag),
            x32: cell_offset_to_pos32(tr[0], 0.5),
            y32: cell_offset_to_pos32(base_g, 0.0),
            z32: cell_offset_to_pos32(tr[1], 0.5),
            rx32: extent_to_pos32(r_base),
            ry32: extent_to_pos32((head_y - base_g + 1) as f32),
            rz32: extent_to_pos32(lean_mag),
            yaw: ((h0 & 255) << 8) as i32,
            seed: h0 as i32,
            kinds,
            veil_y: pack_veil_y(base_g, head_y),
        });

        // Palm frond crown centered at leaning stem tip `(cx, head_y + 0.5, cz)`.
        let crown_foot = (head_y as f32 - bud_rise).floor() as i32;
        let crown_top = (head_y as f32 + bud_rise * 1.25).ceil() as i32;
        out.push(TreeWire {
            tree_id: id as i32,
            meta: pack_meta(TreePartKind::PalmCrown, form, 0, planted_flag),
            x32: cell_offset_to_pos32(tr[0], 0.5 + lx * lean_mag),
            y32: cell_offset_to_pos32(head_y, 0.5),
            z32: cell_offset_to_pos32(tr[1], 0.5 + lz * lean_mag),
            rx32: extent_to_pos32(reach),
            ry32: extent_to_pos32(bud_rise),
            rz32: extent_to_pos32(reach),
            yaw: (((h0 >> 12) & 255) << 8) as i32,
            seed: h0 as i32,
            kinds,
            veil_y: pack_veil_y(crown_foot, crown_top),
        });
        return;
    }

    // Broadleaf tree: share the exact `vegetation::pads()` scaffold used by `vegetation::crown()`.
    let sc = vegetation::pads(tr, base_g);
    let form = broadleaf_form(sc.form);
    let (surf_cls, surf_tint) = p.surface(tr[0], tr[1]);
    let raw_tint = vegetation::form_tint(sc.form, surf_tint);
    let leaf_col = if is_style_c() {
        foliage_tint(if measured_foliage(raw_tint) { raw_tint } else { colour(6, 5) }, false)
    } else if measured_foliage(raw_tint) {
        raw_tint
    } else {
        OWN
    };
    let leaf_kind = kind(LEAVES, leaf_col);
    let bark_kind = kind(WOOD, colour(2, 9));
    let kinds = pack_u16_pair(leaf_kind, bark_kind);
    let base_yaw16 = (((sc.seed >> 24) & 0xFF) << 8) as u16;

    // Grounded stem unless trunk base sits on road/steps.
    let on_road = surf_cls & 7 == ROAD || p.steps(tr[0], tr[1], surf_cls);
    let stem_top = vegetation::stem_top_y(sc.peak, sc.deep);
    if !on_road && stem_top >= base_g {
        let stem_r = vegetation::stem_radius(tr, 1);
        out.push(TreeWire {
            tree_id: id as i32,
            meta: pack_meta(TreePartKind::Stem, form, 0, planted_flag),
            x32: cell_offset_to_pos32(tr[0], 0.5),
            y32: cell_offset_to_pos32(base_g, 0.0),
            z32: cell_offset_to_pos32(tr[1], 0.5),
            rx32: extent_to_pos32(stem_r),
            ry32: extent_to_pos32((stem_top - base_g + 1) as f32),
            rz32: 0,
            yaw: i32::from(base_yaw16),
            seed: sc.seed as i32,
            kinds,
            veil_y: pack_veil_y(base_g, stem_top),
        });
    }

    // Crown lobes: each surviving pad clipped to the pack's lidar survey & clearance envelope.
    // `rough_pad = 0.11 * sc.deep` accounts for the maximum `±0.11 * deep` vertical roughness
    // applied by `vegetation::crown()`. Keep `cy` centered at `pad.py` when unclipped so `sc.peak`
    // does not bias the leader lobe downward, and only shift `cy` when lidar survey or clearance
    // trims the pad's `[raw_lo, raw_hi]` span.
    let rough_pad = 0.11 * sc.deep;
    let mut spray_idx: u16 = 0;
    for (pad_idx, &pad) in sc.slice().iter().enumerate() {
        let lobe_yaw16 = if pad_idx == 0 {
            base_yaw16
        } else if pad.limb {
            let y = base_yaw16.wrapping_add(((u32::from(spray_idx) * YAW_TURN) / 5) as u16);
            spray_idx += 1;
            y
        } else {
            // Second-tier pad sits halfway between spray `spray_idx - 1` and the next spray (~36 deg).
            let prev = spray_idx.saturating_sub(1);
            base_yaw16.wrapping_add((((u32::from(prev) * 2 + 1) * YAW_TURN) / 10) as u16)
        };

        let Some((min_clear, max_survey)) = sample_pad_survey(p, tr, sc.radius, pad) else {
            continue;
        };
        let raw_lo = pad.py - pad.ry;
        let raw_hi = pad.py + pad.ry;
        let top_cap = (max_survey as f32).min(sc.peak);
        let veil_lo = (raw_lo - rough_pad).max(min_clear as f32);
        let veil_hi = (raw_hi + rough_pad).min(top_cap);
        if veil_hi < veil_lo + 3.0 {
            continue;
        }
        let clip_lo = raw_lo.max(min_clear as f32);
        let clip_hi = raw_hi.min(top_cap);
        let cy = if clip_hi > clip_lo {
            0.5 * (clip_lo + clip_hi)
        } else {
            0.5 * (veil_lo + veil_hi)
        };
        let ry = (cy - veil_lo).max(veil_hi - cy).max(1.5);
        // Exact bounding ellipsoid for `|y - pad.py| <= pad.ry * sqrt(1 - (h/pad.r)^2) + rough_pad`:
        // expanding `rx` by `sqrt(1 + rough_pad / pad.ry)` ensures every column out to `q -> 1`
        // stays inside the lobe ellipsoid (and matches `lobeMesh`'s ~0.88 mean shell radius).
        let survey_clipped = (max_survey as f32) < raw_hi;
        let shift = (pad.py - cy).abs();
        let rx_scale = (1.0 + (rough_pad + shift * 0.5) / pad.ry.max(1.0)).sqrt().min(1.35);
        let r_horiz = pad.r * rx_scale;
        let cy_floor = cy.floor() as i32;
        let mut flags = planted_flag;
        if survey_clipped {
            flags |= FLAG_SURVEY_CLIPPED;
        }
        if pad.limb {
            flags |= FLAG_LIMB;
        }
        out.push(TreeWire {
            tree_id: id as i32,
            meta: pack_meta(TreePartKind::Lobe, form, pad_idx as u8, flags),
            x32: cell_offset_to_pos32(tr[0], 0.5 + pad.px),
            y32: cell_offset_to_pos32(cy_floor, (cy - cy_floor as f32) + 0.5),
            z32: cell_offset_to_pos32(tr[1], 0.5 + pad.pz),
            rx32: extent_to_pos32(r_horiz),
            ry32: extent_to_pos32(ry),
            rz32: extent_to_pos32(r_horiz),
            yaw: i32::from(lobe_yaw16),
            seed: sc.seed as i32,
            kinds,
            veil_y: pack_veil_y(veil_lo.floor() as i32, veil_hi.ceil() as i32),
        });
    }
}

thread_local! {
    static NEAR: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    static ERASED: RefCell<FastSet<u32>> = RefCell::new(FastSet::default());
}

/// Marks a tree ID as felled/erased so subsequent `bay_trees` queries omit it.
pub fn mark_erased(id: u32) {
    ERASED.with_borrow_mut(|s| {
        s.insert(id);
    });
}

/// Restores a previously erased tree ID.
pub fn restore_erased(id: u32) {
    ERASED.with_borrow_mut(|s| {
        s.remove(&id);
    });
}

/// Clears all felled/erased tree overrides.
pub fn clear_erased() {
    ERASED.with_borrow_mut(FastSet::clear);
}

/// Collects all non-erased tree-part wire records whose trunk base lies in
/// `[x, x + size) × [z, z + size)` cells across the loaded packs in deterministic order.
pub(super) fn collect_from_packs(packs: &[Pack], x: i32, z: i32, size: i32) -> Vec<TreeWire> {
    if size <= 0 || packs.is_empty() {
        return Vec::new();
    }
    let span = i64::from(size.min(MAX_QUERY_SIZE));
    let x0 = i64::from(x);
    let z0 = i64::from(z);
    let x1 = x0 + span;
    let z1 = z0 + span;

    let mut trunks: Vec<(usize, [i32; 4], u32)> = Vec::new();
    let mut seen_idx: Vec<u32> = Vec::new();

    for (p_idx, p) in packs.iter().enumerate() {
        if p.gstep > 10 || p.stems.is_empty() || p.pw <= 0 {
            continue;
        }
        let patch = |v: i64, from: i32, pw: i32| {
            ((v.saturating_sub(i64::from(from))) >> PATCH).clamp(0, i64::from(pw - 1)) as i32
        };
        let px0 = patch(x0, p.gx0, p.pw);
        let px1 = patch(x1 - 1, p.gx0, p.pw);
        let pz0 = patch(z0, p.gz0, p.pw);
        let pz1 = patch(z1 - 1, p.gz0, p.pw);
        seen_idx.clear();
        for pz in pz0..=pz1 {
            let row = (pz * p.pw) as usize;
            for px in px0..=px1 {
                seen_idx.extend_from_slice(p.stems.get(row + px as usize));
            }
        }
        seen_idx.sort_unstable();
        seen_idx.dedup();
        for &ti in &seen_idx {
            let tr = p.trunks[ti as usize];
            let tx = i64::from(tr[0]);
            let tz = i64::from(tr[1]);
            if tx < x0 || tx >= x1 || tz < z0 || tz >= z1 {
                continue;
            }
            if !pick(packs, tr[0], tr[1], 1).is_some_and(|q| std::ptr::eq(q, p)) {
                continue;
            }
            trunks.push((p_idx, tr, tree_id(tr)));
        }
    }

    trunks.sort_unstable_by_key(|&(_, tr, id)| (tr[0], tr[1], tr[2], id));
    trunks.dedup_by(|a, b| a.1[0] == b.1[0] && a.1[1] == b.1[1] && a.1[2] == b.1[2]);

    let mut records = Vec::new();
    for (p_idx, tr, _) in trunks {
        if records.len() >= MAX_QUERY_RECORDS {
            break;
        }
        emit_trunk(&packs[p_idx], tr, &mut records);
    }
    if records.len() > MAX_QUERY_RECORDS {
        records.truncate(MAX_QUERY_RECORDS);
    }
    records
}

/// Queries all non-erased surveyed trees in `[x, x + size) × [z, z + size)` cells, packs their
/// stems, crown lobes, and palm crowns into `NEAR` (`TREE_STRIDE = 12` `i32` words each), and
/// returns the record count. Read the packed words via [`told`].
pub fn tell(x: i32, z: i32, size: i32) -> usize {
    let records = STATE.with(|s| collect_from_packs(&s.packs.borrow(), x, z, size));
    NEAR.with_borrow_mut(|out| {
        out.clear();
        let need_words = records.len() * TREE_STRIDE;
        if out.capacity() > 65_536 && need_words <= 16_384 {
            out.shrink_to(16_384);
        }
        out.reserve(need_words);
        for rec in &records {
            out.extend_from_slice(&rec.to_words());
        }
        out.len() / TREE_STRIDE
    })
}

/// Pointer to packed `i32` tree-part records (`TREE_STRIDE = 12` words each) from the last [`tell`].
pub fn told() -> *const i32 {
    NEAR.with_borrow(|n| n.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bay::{PAVEMENT, PatchIndex, TreeWhat, hero};

    fn make_pack(origin: [i32; 2], trunks: Vec<[i32; 4]>, canopy_top: Option<i16>) -> Pack {
        let gw = 32i32;
        let tw = 64i32;
        let top = vec![canopy_top.unwrap_or(NONE); (tw * tw) as usize];
        let class = vec![
            if canopy_top.is_some() { PAVEMENT | CANOPY } else { PAVEMENT };
            (tw * tw) as usize
        ];
        let mut p = Pack {
            cooked: false,
            gstep: 10,
            gw,
            gx0: origin[0],
            gz0: origin[1],
            ground: vec![100; (gw * gw) as usize],
            tstep: 5,
            tw,
            tx0: origin[0],
            tz0: origin[1],
            top,
            class,
            tint: vec![colour(7, 5); (tw * tw) as usize],
            under_leaf_road: Vec::new(),
            walls: Vec::new(),
            buildings: Vec::new(),
            verts: Vec::new(),
            edge_len: Vec::new(),
            made: Default::default(),
            segments: Vec::new(),
            trunks,
            near: PatchIndex::default(),
            stems: PatchIndex::default(),
            fixtures: Vec::new(),
            fixtures_near: PatchIndex::default(),
            skybridges: Vec::new(),
            restored_sidewalk: Vec::new(),
            walk_edits: Vec::new(),
            pw: 3,
            lows: vec![100; 25],
            highs: vec![300; 25],
            bw: 5,
            roofs: Vec::new(),
            roof_boxes: Vec::new(),
        };
        let pcells = (p.pw * p.pw) as usize;
        let patch = |v: i32, o: i32, pw: i32| ((v - o) >> PATCH).clamp(0, pw - 1);
        let stems = PatchIndex::build(pcells, |push| {
            for (i, t) in p.trunks.iter().enumerate() {
                for pz in patch(t[1] - super::super::REACH, p.gz0, p.pw)
                    ..=patch(t[1] + super::super::REACH, p.gz0, p.pw)
                {
                    for px in patch(t[0] - super::super::REACH, p.gx0, p.pw)
                        ..=patch(t[0] + super::super::REACH, p.gx0, p.pw)
                    {
                        push((pz * p.pw + px) as usize, i as u32);
                    }
                }
            }
        });
        p.stems = stems;
        p
    }

    /// True if voxel center `(x + 0.5, y + 0.5, z + 0.5)` lies within `tol` cells of the ellipsoid
    /// described by `lobe` (using the exact inflated-axes bound, which implies Euclidean distance `<= tol`).
    fn point_within_lobe(x: i32, y: i32, z: i32, lobe: &TreeWire, tol: f64) -> bool {
        let [cx, cy, cz] = pos32_to_cells([lobe.x32, lobe.y32, lobe.z32]);
        let [rx, ry, rz] = pos32_to_cells([lobe.rx32, lobe.ry32, lobe.rz32]);
        let dx = (f64::from(x) + 0.5) - cx;
        let dy = (f64::from(y) + 0.5) - cy;
        let dz = (f64::from(z) + 0.5) - cz;
        let nx = dx / (rx + tol);
        let ny = dy / (ry + tol);
        let nz = dz / (rz + tol);
        nx * nx + ny * ny + nz * nz <= 1.0
    }

    #[test]
    fn every_crown_leaf_cell_lies_within_one_cell_of_a_listed_lobe() {
        clear_erased();
        STATE.with(|st| st.heroes.borrow_mut().clear());

        let origin = [552_000, 665_000];
        let cases = [
            // Default broadleaf, small + mature (6 and 11 pads)
            [origin[0] + 140, origin[1] + 140, 178, 2 | (24 << 8)],
            [origin[0] + 140, origin[1] + 140, 232, 3 | (44 << 8) | (vegetation::PLANE << 19)],
            [origin[0] + 140, origin[1] + 140, 248, 4 | (50 << 8) | (vegetation::FIG << 19)],
            [origin[0] + 140, origin[1] + 140, 264, 3 | (46 << 8) | (vegetation::GUM << 19)],
            [origin[0] + 140, origin[1] + 140, 212, 2 | (40 << 8) | (vegetation::CYPRESS << 19)],
            // Survey-clipped broadleaf (survey cap lower than trunk top)
            [origin[0] + 140, origin[1] + 140, 225, 3 | (34 << 8)],
        ];
        let survey_caps = [190i16, 240, 260, 280, 220, 195];

        for (tr, survey_cap) in cases.into_iter().zip(survey_caps) {
            let p = make_pack(origin, vec![tr], Some(survey_cap));
            let records = collect_from_packs(&[p], origin[0], origin[1], 320);
            let lobes: Vec<TreeWire> = records
                .iter()
                .copied()
                .filter(|r| r.part() == Some(TreePartKind::Lobe))
                .collect();
            let stems: Vec<TreeWire> = records
                .iter()
                .copied()
                .filter(|r| r.part() == Some(TreePartKind::Stem))
                .collect();
            assert_eq!(stems.len(), 1, "expected 1 stem for tr={tr:?}");
            assert!(!lobes.is_empty(), "expected non-empty lobes for tr={tr:?}");

            let base = 100;
            let r = vegetation::crown_radius(tr, base).ceil() as i32 + 2;
            let mut leaf_cells_checked = 0usize;
            for dz in -r..=r {
                for dx in -r..=r {
                    let x = tr[0] + dx;
                    let z = tr[1] + dz;
                    let Some(TreeWhat::Crown { foot, top, trunk, .. }) =
                        vegetation::crown(tr, base, x, z, base, i32::from(survey_cap), false, 1, colour(7, 5))
                    else {
                        continue;
                    };
                    if foot > top {
                        continue;
                    }
                    for y in foot..=top {
                        if trunk.is_some_and(|[a, b]| y >= a && y <= b) {
                            continue;
                        }
                        leaf_cells_checked += 1;
                        assert!(
                            lobes.iter().any(|l| point_within_lobe(x, y, z, l, 1.0)),
                            "leaf cell ({x}, {y}, {z}) for tr={tr:?} (survey={survey_cap}) is >1 cell outside all {} lobes",
                            lobes.len()
                        );
                    }
                }
            }
            assert!(leaf_cells_checked > 500, "expected dense crown leaf coverage for tr={tr:?}");
        }
    }

    #[test]
    fn city_coordinates_and_wire_packing_round_trip_exactly() {
        // Confirm f32 cannot resolve 1/32 cell at real SF coordinates (~552_000, ~665_000).
        let sf_x_f32 = 552_000.0_f32;
        assert_eq!(sf_x_f32 + (1.0_f32 / 32.0), sf_x_f32);

        for sub in 0..32 {
            let frac = f64::from(sub) / 32.0;
            let cells = [552_000.0 + frac, 240.0 + frac, 665_000.0 + frac];
            let pos32 = cells_to_pos32(cells).expect("SF coordinates fit i32");
            assert_eq!(pos32, [552_000 * 32 + sub, 240 * 32 + sub, 665_000 * 32 + sub]);
            assert_eq!(pos32_to_cells(pos32), cells);
        }

        // Exact cell + local fractional offset at SF scale.
        assert_eq!(cell_offset_to_pos32(552_140, 0.5 + 12.25), 552_140 * 32 + 408);
        assert_eq!(cell_offset_to_pos32(665_280, -3.75), 665_280 * 32 - 120);
        assert_eq!(cell_offset_to_pos32(552_140, f32::NAN), 552_140 * 32);

        // Wire round-trip preserves all 12 words.
        let sample = TreeWire {
            tree_id: 0x1234_5678,
            meta: pack_meta(TreePartKind::Lobe, TreeForm::Ficus, 3, FLAG_SURVEY_CLIPPED | FLAG_LIMB),
            x32: 552_140 * 32 + 16,
            y32: 185 * 32 + 8,
            z32: 665_280 * 32 + 24,
            rx32: 22 * 32,
            ry32: 14 * 32,
            rz32: 22 * 32,
            yaw: 16_384,
            seed: 0x7A5C_1234,
            kinds: pack_u16_pair(kind(LEAVES, colour(7, 6)), kind(WOOD, colour(2, 9))),
            veil_y: pack_veil_y(168, 202),
        };
        let words = sample.to_words();
        assert_eq!(TreeWire::from_words(&words), sample);
        assert_eq!(sample.part(), Some(TreePartKind::Lobe));
        assert_eq!(sample.form(), Some(TreeForm::Ficus));
        assert_eq!(sample.part_index(), 3);
        assert_eq!(sample.flags(), FLAG_SURVEY_CLIPPED | FLAG_LIMB);
        assert_eq!(sample.leaf_kind(), kind(LEAVES, colour(7, 6)));
        assert_eq!(sample.bark_kind(), kind(WOOD, colour(2, 9)));
        assert_eq!(sample.veil_span(), (168, 202));
    }

    #[test]
    fn erased_landmark_felled_and_invalid_trunks_are_omitted() {
        clear_erased();
        STATE.with(|st| st.heroes.borrow_mut().clear());

        let origin = [0, 0];
        let keep_tr = [250, 250, 175, 2 | (22 << 8) | (vegetation::PLANE << 19)];
        let felled_tr = [250, 120, 180, 2 | (22 << 8)];
        let landmark_tr = [100, 150, 175, 2 | (24 << 8)];
        let palm_fan_tr = [250, 180, 240, 2 | TRUNK_PALM | TRUNK_PALM_FAN];
        let palm_feather_tr = [200, 220, 230, 2 | TRUNK_PALM];
        let pole_tr = [280, 250, 210, 1 | (8 << 8)]; // rejected by lidar_pole

        let p = make_pack(
            origin,
            vec![keep_tr, felled_tr, landmark_tr, palm_fan_tr, palm_feather_tr, pole_tr],
            Some(245),
        );

        // Place a streamed landmark owning (100, 150) — same setup as `tree_what` test.
        let owns_all = landmarks::OwnsCell { mode: landmarks::OWNS_ALL, a_dm: 0, b_dm: 0 }.pack();
        let owned_pack = landmarks::LandmarkPack {
            id: 9047,
            house: None,
            flags: 0,
            reach: [-25.0, 25.0, 0.0, 25.0, -25.0, 25.0],
            night: [0.0; 12],
            volumes: Vec::new(),
            owns_grid: Some(landmarks::Grid2D {
                u0_dm: -100,
                w0_dm: -100,
                step_dm: 10,
                nu: 20,
                nw: 21,
                data: vec![owns_all; 20 * 21],
            }),
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            decks: Vec::new(),
            shapes: None,
        };
        assert_eq!(landmarks::load(&owned_pack.encode_lnd1()), 1);
        let _ = hero(9047, 100, 50, 100, 0);

        // Mark `felled_tr` as felled/erased by its stable ID.
        let felled_id = tree_id(felled_tr);
        mark_erased(felled_id);

        let records = collect_from_packs(&[p], 0, 0, 320);
        let ids: FastSet<u32> = records.iter().map(|r| r.tree_id as u32).collect();

        assert!(ids.contains(&tree_id(keep_tr)), "surviving plane tree must be listed");
        assert!(ids.contains(&tree_id(palm_fan_tr)), "fan palm must be listed");
        assert!(ids.contains(&tree_id(palm_feather_tr)), "feather palm must be listed");
        assert!(!ids.contains(&felled_id), "felled tree must be omitted");
        assert!(!ids.contains(&tree_id(landmark_tr)), "landmark-erased tree must be omitted");
        assert!(!ids.contains(&tree_id(pole_tr)), "lidar_pole trunk must be omitted");

        // Verify palm forms and part kinds.
        let fan_parts: Vec<_> = records.iter().filter(|r| r.tree_id as u32 == tree_id(palm_fan_tr)).collect();
        assert_eq!(fan_parts.len(), 2);
        assert_eq!(fan_parts[0].part(), Some(TreePartKind::Stem));
        assert_eq!(fan_parts[0].form(), Some(TreeForm::Fan));
        assert_eq!(fan_parts[1].part(), Some(TreePartKind::PalmCrown));
        assert_eq!(fan_parts[1].form(), Some(TreeForm::Fan));

        let feather_parts: Vec<_> = records.iter().filter(|r| r.tree_id as u32 == tree_id(palm_feather_tr)).collect();
        assert_eq!(feather_parts.len(), 2);
        assert_eq!(feather_parts[0].form(), Some(TreeForm::Feather));
        assert_eq!(feather_parts[1].part(), Some(TreePartKind::PalmCrown));

        // Cleanup global state for sibling tests.
        clear_erased();
        STATE.with(|st| st.heroes.borrow_mut().clear());
        landmarks::drop_pack(9047);
    }

    #[test]
    fn empty_and_negative_queries_return_zero_safely() {
        assert_eq!(tell(552_000, 665_000, 0), 0);
        assert_eq!(tell(552_000, 665_000, -100), 0);
        assert_eq!(tell(i32::MAX, i32::MAX, 64), 0);
        assert_eq!(collect_from_packs(&[], 0, 0, 64).len(), 0);
    }
}
