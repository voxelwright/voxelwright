//! Surveyed SF street trees exposed as structured crown-lobe, palm-crown, and stem
//! descriptors over the Wasm FFI (#2647, Slice A1).
//!
//! Broadleaf crowns read the exact [`vegetation::pads`] scaffold used by [`vegetation::crown`],
//! apply the same trunk/landmark rejection rules as [`Pack::tree_what`], and pack each surviving
//! stem, lobe ellipsoid, or palm crown into a fixed 12-word (`48`-byte) [`TreeWire`] record with
//! exact `1/32`-cell `i32` world coordinates (zero `f32` precision loss at SF city coordinates).
//!
//! Hedges, shrubs and planter plants (trunkless canopy) follow the trees as smaller lobes of the
//! [`TreeForm::Shrub`] form, one to a metre of ground, read from the same columns the cells are drawn from.

use super::vegetation;
use super::{
    BUILT, CANOPY, GRASS_HERE, NONE, PATCH, PAVEMENT, Pack, ROAD, STATE, TRUNK_PALM, TRUNK_PALM_FAN,
    TRUNK_PLANTED, TreeWhat, What, column_for_min_y, cos_sin_turns, foliage_tint, heroes_at,
    kind_at, lidar_pole, measured_foliage, palm_reach, pick, state_with_ref,
};
use crate::hash::{FastSet, hash, hash3};
use crate::kinds::{LEAVES, WOOD, colour, kind, material};
use crate::landmarks;
use crate::tree::Kind;
use std::cell::{Cell, RefCell};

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

/// Largest cell size (40 cm, 205 m on desktop) at which a drawn core leaves tree wood out once the page draws
/// stems as meshes. Coarser cells stand past the meshes' reach and keep their trunks.
const TRUNK_MESH_MAX_SIZE: i32 = 4;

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
    let erased_by_mask = super::with_hero_index(|all, idx| {
        let mut erased = false;
        idx.at_point(all, tr[0], tr[1], |h| {
            let (u, w) = h.local(tr[0], tr[1], 0.0);
            if landmarks::erases_tree(h.sort, u, w) {
                erased = true;
                return false;
            }
            true
        });
        erased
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

/// What stands taller than this on its own (1 dm) is no street tree of this city's: its return is a crane's, or the wall's of
/// the tower beside it. A palm of 177 m stood in a car park where a tower was being built (#2580).
const LONE_MOST: i32 = 320;
/// And no wood's tree is taller than this: the blue gums on the hills reach sixty metres.
const WOOD_MOST: i32 = 600;
/// A block of the canopy survey (cells of half a metre), and the share of tall crowns within two blocks that makes a wood.
/// Over downtown's giants it is a hundredth, in the parks and on the hills it is a third and more.
const WOOD_BLOCK: usize = 32;
const WOOD_SHARE: f32 = 0.15;

/// Trees no higher than trees grow: measured again as a common one of the street, or of the wood.
pub(super) fn believe_heights(p: &mut Pack) {
    if p.tstep != 5 || p.tw < 5 {
        return;
    }
    let tw = p.tw as usize;
    let wide = tw.div_ceil(WOOD_BLOCK);
    // (The ground's middle of each block does to count by: on a hill it is two metres out at its rim.)
    let ground: Vec<i32> = (0..wide * wide).map(|b| {
        let middle = |k: usize| ((k * WOOD_BLOCK + WOOD_BLOCK / 2).min(tw - 1)) as i32 * p.tstep;
        p.ground(p.tx0 + middle(b % wide), p.tz0 + middle(b / wide))
    }).collect();
    let mut tall = vec![0u32; wide * wide];
    let mut giants = Vec::new();
    for j in 0..tw {
        let row = j * tw;
        for i in 0..tw {
            let k = row + i;
            if p.class[k] & (CANOPY | BUILT) != CANOPY || p.top[k] == NONE { continue; }
            let b = j / WOOD_BLOCK * wide + i / WOOD_BLOCK;
            let height = i32::from(p.top[k]) - ground[b];
            tall[b] += u32::from(height > 200);
            if height > LONE_MOST - 40 { giants.push(k as u32); }
        }
    }
    // (A pole's return is no tree at any height: it is left out where the trunks are counted.)
    let tall_trunk = |p: &Pack, t: &[i32; 4]| {
        let height = t[2] - p.ground(t[0], t[1]);
        height > LONE_MOST && !lidar_pole(t[3], height)
    };
    if giants.is_empty() && !p.trunks.iter().any(|t| tall_trunk(p, t)) {
        return;
    }
    let wood: Vec<bool> = (0..wide * wide).map(|b| {
        let near = |k: usize| k.saturating_sub(2)..=(k + 2).min(wide - 1);
        let span = |k: usize| (tw - k * WOOD_BLOCK).min(WOOD_BLOCK);
        let (mut held, mut all) = (0, 0);
        for z in near(b / wide) { for x in near(b % wide) {
            held += tall[z * wide + x];
            all += span(x) * span(z);
        } }
        held as f32 > all as f32 * WOOD_SHARE
    }).collect();
    let believed = |height: i32, wood: bool, palm: bool, x: i32, z: i32| {
        if height <= if wood && !palm { WOOD_MOST } else { LONE_MOST } { return height; }
        let own = (hash(x >> 6, z >> 6, 2580) % 40) as i32;
        if palm { 140 + own } else if wood { 420 + own } else { 110 + own }
    };
    for k in giants {
        let (i, j) = (k as usize % tw, k as usize / tw);
        let (x, z) = (p.tx0 + i as i32 * p.tstep + 2, p.tz0 + j as i32 * p.tstep + 2);
        let g = p.ground(x, z);
        p.top[k as usize] = (g + believed(i32::from(p.top[k as usize]) - g, wood[j / WOOD_BLOCK * wide + i / WOOD_BLOCK], false, x, z)) as i16;
    }
    for n in 0..p.trunks.len() {
        let t = p.trunks[n];
        if !tall_trunk(p, &t) { continue; }
        let block = |v: i32, o: i32| ((v - o).max(0) / p.tstep) as usize / WOOD_BLOCK;
        let b = block(t[1], p.tz0).min(wide - 1) * wide + block(t[0], p.tx0).min(wide - 1);
        let g = p.ground(t[0], t[1]);
        p.trunks[n][2] = g + believed(t[2] - g, wood[b], t[3] & TRUNK_PALM != 0, t[0], t[1]);
    }
}

impl Pack {
    // The survey's 2.8 m minimum separates young trees from shrubs.
    // A new paving course can cross that threshold. Keep the measured
    // tree and its canopy above the new support, retaining the original
    // survey height for identity, erasure and save-game lookups.
    // Conversely, lowering the paving does not turn low returns
    // into new shrubs, or an existing hedge into a tree. A planted
    // bed keeps its height above the slab as it moves down.
    pub(super) fn foliage_top(&self, x: i32, z: i32, g: i32, top: i32, paved: bool) -> i32 {
        if self.walk_grade.is_empty() || !paved && top >= g + 28 {
            return top;
        }
        let old = super::walk_grade::raw(self, (x - self.gx0) as f32, (z - self.gz0) as f32);
        let old = (old + 0.5).floor() as i32;
        if top >= old + 28 {
            top.max(g + 28)
        } else if paved {
            top - (old - g).max(0)
        } else {
            top
        }
    }

    pub(super) fn seated_stem(&self, mut tr: [i32; 4], base: i32) -> [i32; 4] {
        tr[2] = self.foliage_top(tr[0], tr[1], base, tr[2], false);
        tr
    }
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
            let top_y = p.foliage_top(sx, sz, g, i32::from(top_raw), cls & 7 == PAVEMENT);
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

/// The palette colour a lobe's leaves are drawn in, from its column's surveyed tint.
fn leaf_colour(raw_tint: u8) -> u8 {
    foliage_tint(if measured_foliage(raw_tint) { raw_tint } else { colour(6, 5) }, false)
}

/// Emits all wire records (stem + lobes or stem + palm crown) for one validated trunk in `p`.
pub(super) fn emit_trunk(p: &Pack, tr: [i32; 4], out: &mut Vec<TreeWire>) {
    let base_g = p.ground(tr[0], tr[1]);
    if p.tstep > 0 && (p.surface(tr[0], tr[1]).0 & 7 == ROAD || lidar_pole(tr[3], tr[2] - base_g)) {
        return;
    }
    let is_palm = tr[3] & TRUNK_PALM != 0;
    let id = tree_id(tr);
    let tr = p.seated_stem(tr, base_g);
    if tr[2] - base_g < 28 {
        return;
    }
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
    let leaf_kind = kind(LEAVES, leaf_colour(vegetation::form_tint(sc.form, surf_tint)));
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

/// Side of the square of ground one hedge lobe stands for, in cells (1 m). It divides the page's 500-cell
/// tile, so every square belongs to exactly one tile and its lobe is the same from any query holding its corner.
pub const HEDGE_BLOCK: i32 = 10;

/// The columns of a square that are read, along each axis: no gap over two cells.
const HEDGE_COLUMNS: [i32; 5] = [0, 2, 5, 7, 9];

/// A hedge lobe's horizontal radii over the half extents of the leaves it stands for, so that it holds the corners
/// of their box. The page pulls its tear samples back in by as much (`HEDGE_TEAR` in `street-trees.ts`).
const HEDGE_SWELL: f32 = 1.42;

/// Where a hedge lobe's middle and half height sit, as shares of its leaves' height. Low and tall, because a bed
/// is widest at the foot: the lobe reaches under the ground, and just over its highest leaf.
const HEDGE_MIDDLE: f32 = 0.4;
const HEDGE_HALF_HEIGHT: f32 = 0.68;

const HEDGE_SALT: u32 = 0x4845_4447;

/// The lowest and highest drawn leaf cell of a grounded, trunkless column, and its surveyed tint. It is the
/// column the cells themselves are made from, so road, buildings, landmarks, decks and survey clipping agree.
fn hedge_column(packs: &[Pack], x: i32, z: i32) -> Option<(i32, i32, u8)> {
    let (col, _) = column_for_min_y(packs, x, z, 1, None);
    let (foot, top, tint) = match &col.what {
        What::Crown { foot, top, lower: None, trunk: None, tint, .. }
        | What::By(.., Some(TreeWhat::Crown { foot, top, lower: None, trunk: None, tint, .. })) => (*foot, *top, *tint),
        _ => return None,
    };
    // A tree's own leaves start well over head height; a bed starts on the ground.
    if foot != col.g + 1 {
        return None;
    }
    let leaf = |&y: &i32| material(kind_at(&col, x, y, z, 1)) == LEAVES;
    let low = (foot..=top).find(leaf)?;
    let high = (low..=top).rev().find(leaf)?;
    Some((low, high, tint))
}

/// The samples of `p` that cover cells `[low, high]` along each axis, as `(sample, x, z)` of each middle.
fn samples_over(p: &Pack, low: [i32; 2], high: [i32; 2]) -> impl Iterator<Item = (usize, i32, i32)> + '_ {
    let at = move |v: i32, from: i32| (v - from).div_euclid(p.tstep).clamp(0, p.tw - 1);
    (at(low[1], p.tz0)..=at(high[1], p.tz0)).flat_map(move |j| {
        (at(low[0], p.tx0)..=at(high[0], p.tx0)).map(move |i| {
            ((j * p.tw + i) as usize, p.tx0 + i * p.tstep + p.tstep / 2, p.tz0 + j * p.tstep + p.tstep / 2)
        })
    })
}

/// Cheap gate before any column is built: whether a sample over the square is low trunkless canopy.
fn may_hold_hedge(p: &Pack, x: i32, z: i32) -> bool {
    let far = HEDGE_BLOCK - 1;
    samples_over(p, [x, z], [x + far, z + far]).any(|(k, sx, sz)| {
        // Wider than a bed's own heights: `top` slopes between samples and the ground under them.
        if p.class[k] & (CANOPY | BUILT) != CANOPY || p.top[k] == NONE {
            return false;
        }
        let g = p.ground(sx, sz);
        let top = p.foliage_top(sx, sz, g, i32::from(p.top[k]), p.class[k] & 7 == PAVEMENT);
        (-5..40).contains(&(top - g))
    })
}

/// Whether no leaf mesh may reach over a column: road as drawn (surveyed kerbs included) or inside a building.
fn hedge_keeps_off(packs: &[Pack], x: i32, z: i32) -> bool {
    let Some(p) = pick(packs, x, z, 1) else { return false };
    let raw = p.cell(x, z).map_or(GRASS_HERE, |k| p.class[k]);
    let sdf = if matches!(raw & 7, ROAD | PAVEMENT) {
        STATE.with(|st| state_with_ref(&st.kerbs, |kerbs| p.resolve_kerb_global(kerbs, x, z)))
    } else {
        None
    };
    p.surface_with_kerbs(x, z, sdf).0 & 7 == ROAD || p.building_inside(x, z).is_some()
}

/// Narrows a lobe's horizontal radii until its footprint touches no column it must keep off, giving up on
/// whichever axis loses less for each one. `middle` is in cells from `origin`.
fn clear_footprint(packs: &[Pack], p: &Pack, origin: [i32; 2], middle: [f32; 2], mut radii: [f32; 2]) -> [f32; 2] {
    let low = [0, 1].map(|a| origin[a] + (middle[a] - radii[a]).floor() as i32);
    let high = [0, 1].map(|a| origin[a] + (middle[a] + radii[a]).ceil() as i32);
    // Most beds stand in yards and grass: no road sample or building near means nothing to test.
    let near_road = samples_over(p, low.map(|v| v - p.tstep), high.map(|v| v + p.tstep))
        .any(|(k, ..)| matches!(p.class[k] & 7, ROAD | PAVEMENT) || p.class[k] & BUILT != 0);
    let patch = |v: i32, from: i32| ((v - from) >> PATCH).clamp(0, p.pw - 1);
    let near_wall = (patch(low[1], p.gz0)..=patch(high[1], p.gz0)).any(|j| {
        (patch(low[0], p.gx0)..=patch(high[0], p.gx0)).any(|i| {
            p.near.get((j * p.pw + i) as usize).iter().any(|&b| {
                let b = &p.buildings[b as usize];
                b.low[0] <= high[0] && b.high[0] >= low[0] && b.low[1] <= high[1] && b.high[1] >= low[1]
            })
        })
    });
    if !near_road && !near_wall {
        return radii;
    }
    for z in low[1]..high[1] {
        for x in low[0]..high[0] {
            // From the middle to the nearest point of the column's square.
            let gap = [x - origin[0], z - origin[1]];
            let gap = [0, 1].map(|a| (gap[a] as f32 - middle[a]).max(middle[a] - gap[a] as f32 - 1.0).max(0.0));
            let part = [0, 1].map(|a| gap[a] / radii[a].max(1e-3));
            if part[0] * part[0] + part[1] * part[1] >= 1.0 || !hedge_keeps_off(packs, x, z) {
                continue;
            }
            // What each axis alone must shrink to for the column to fall outside.
            let keep = [0, 1].map(|a| part[a] / (1.0 - part[1 - a] * part[1 - a]).max(1e-6).sqrt());
            let a = usize::from(keep[1] > keep[0]);
            radii[a] *= keep[a].min(1.0);
        }
    }
    radii
}

/// Emits the lobe standing for the hedge, shrub or planter leaves of the square at `(x, z)`, if it holds any.
fn emit_hedge(packs: &[Pack], x: i32, z: i32, out: &mut Vec<TreeWire>) {
    let middle = HEDGE_BLOCK / 2;
    let Some(p) = pick(packs, x + middle, z + middle, 1) else { return };
    // A coarse pack stands in while the fine one loads; its beds stay cells.
    if p.gstep > 10 || p.tstep <= 0 || p.tw <= 0 || !may_hold_hedge(p, x, z) {
        return;
    }
    let id = hash3(x, 0, z, HEDGE_SALT).max(1);
    if ERASED.with_borrow(|set| set.contains(&id)) {
        return;
    }
    // Bounds of the leaves, in cells from the square's corner along x and z, and in world cells along y.
    let (mut low, mut high) = ([HEDGE_BLOCK; 2], [0; 2]);
    let (mut foot, mut top, mut tint) = (i32::MAX, i32::MIN, None);
    for dz in HEDGE_COLUMNS {
        for dx in HEDGE_COLUMNS {
            let Some((a, b, column_tint)) = hedge_column(packs, x + dx, z + dz) else { continue };
            // A cell each way for the unread columns between, kept inside the square.
            for (axis, d) in [dx, dz].into_iter().enumerate() {
                low[axis] = low[axis].min((d - 1).max(0));
                high[axis] = high[axis].max((d + 2).min(HEDGE_BLOCK));
            }
            foot = foot.min(a);
            top = top.max(b);
            tint.get_or_insert(column_tint);
        }
    }
    let Some(tint) = tint else { return };
    let half = [0, 1].map(|a| (high[a] - low[a]) as f32 * 0.5);
    let centre = [0, 1].map(|a| (high[a] + low[a]) as f32 * 0.5);
    let swollen = half.map(|h| h * HEDGE_SWELL);
    let [rx, rz] = clear_footprint(packs, p, [x, z], centre, swollen);
    // Too thin to draw beside a road or wall: its cells stay.
    if rx < 1.0 || rz < 1.0 {
        return;
    }
    // Rounded down to the wire's step, so rounding never carries the edge back over a road.
    let down = |r: f32| (r * POS_SCALE as f32) as i32;
    let tall = (top + 1 - foot) as f32;
    let seed = hash(x, z, HEDGE_SALT);
    out.push(TreeWire {
        tree_id: id as i32,
        meta: pack_meta(TreePartKind::Lobe, TreeForm::Shrub, 0, 0),
        x32: cell_offset_to_pos32(x, centre[0]),
        y32: cell_offset_to_pos32(foot, tall * HEDGE_MIDDLE),
        z32: cell_offset_to_pos32(z, centre[1]),
        rx32: down(rx),
        ry32: extent_to_pos32(tall * HEDGE_HALF_HEIGHT),
        rz32: down(rz),
        // Only half turns: any other would swing the narrowed footprint over what it was cleared of.
        yaw: ((seed & 1) * (YAW_TURN / 2)) as i32,
        seed: seed as i32,
        kinds: pack_u16_pair(kind(LEAVES, leaf_colour(tint)), kind(WOOD, colour(2, 9))),
        veil_y: pack_veil_y(foot, top),
    });
}

/// Appends the hedge lobes of the squares whose corner lies in `[x, x + size) × [z, z + size)`.
fn collect_hedges(packs: &[Pack], x: i32, z: i32, size: i32, out: &mut Vec<TreeWire>) {
    let block = i64::from(HEDGE_BLOCK);
    let span = i64::from(size.min(MAX_QUERY_SIZE));
    let first = |v: i64| (v + block - 1).div_euclid(block);
    for bz in first(i64::from(z))..first(i64::from(z) + span) {
        for bx in first(i64::from(x))..first(i64::from(x) + span) {
            if out.len() >= MAX_QUERY_RECORDS {
                return;
            }
            let (Ok(x), Ok(z)) = (i32::try_from(bx * block), i32::try_from(bz * block)) else { continue };
            emit_hedge(packs, x, z, out);
        }
    }
}

thread_local! {
    static NEAR: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    static ERASED: RefCell<FastSet<u32>> = RefCell::new(FastSet::default());
    /// Whether the page draws this core's tree trunks and palm stems as meshes (`?treeMesh`, #2647 Slice A6).
    /// Only cores that make the drawn world turn it on. The solver's core never does, so what is solid stays
    /// solid (Contract S).
    static TRUNKS_DRAWN: Cell<bool> = const { Cell::new(false) };
}

/// Tells this core whether the page draws trunks and palm stems as meshes. A change bumps the pack generation,
/// so cached columns and sectors are made again.
pub fn set_trunks_drawn(on: bool) {
    if TRUNKS_DRAWN.replace(on) != on {
        super::bump_public_gen();
    }
}

/// Whether the page draws this core's trunks and palm stems as meshes.
#[inline]
pub fn trunks_drawn() -> bool {
    TRUNKS_DRAWN.get()
}

/// Whether cells of `size` leave tree wood out, because a mesh stands there (Contract S).
#[inline]
pub(super) fn omit_trunks(size: i32) -> bool {
    size <= TRUNK_MESH_MAX_SIZE && trunks_drawn()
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

/// The surveyed trunks whose foot lies in `[x0, x1) × [z0, z1)`, each with the index of the pack that draws it,
/// in one order whichever packs loaded first.
fn trunks_in(packs: &[Pack], [x0, z0]: [i64; 2], [x1, z1]: [i64; 2]) -> Vec<(usize, [i32; 4])> {
    let mut trunks: Vec<(usize, [i32; 4])> = Vec::new();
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
            trunks.push((p_idx, tr));
        }
    }

    trunks.sort_unstable_by_key(|&(_, tr)| (tr[0], tr[1], tr[2], tree_id(tr)));
    trunks.dedup_by(|a, b| a.1[0] == b.1[0] && a.1[1] == b.1[1] && a.1[2] == b.1[2]);
    trunks
}

/// The stem of a surveyed tree as its mesh draws it, for who asks which tree a loose piece is of.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Stem {
    /// [`TreeWire::tree_id`].
    pub id: u32,
    /// The ground's cell under it, and how many cells it goes up from there.
    pub foot: [i32; 3],
    pub high: i32,
    /// How far from its foot's column its own wood goes, and its crown (cells).
    pub near: i32,
    pub reach: i32,
    /// From which height up to which a palm's fronds hang, which its stem's cells do not all touch.
    pub fronds: Option<[i32; 2]>,
}

/// The stems [`tell`] would tell of trees whose foot lies in `[lo, hi)`.
pub(crate) fn stems_in(lo: [i32; 2], hi: [i32; 2]) -> Vec<Stem> {
    STATE.with(|s| {
        let packs = s.packs.borrow();
        let mut records = Vec::new();
        trunks_in(&packs, lo.map(i64::from), hi.map(i64::from))
            .into_iter()
            .filter_map(|(p_idx, tr)| {
                records.clear();
                emit_trunk(&packs[p_idx], tr, &mut records);
                let stem = records.iter().find(|r| r.meta as u32 & 255 == TreePartKind::Stem as u32)?;
                // Rounded up, in cells: a radius and what a palm leans, then the farthest edge of a crown's part.
                let up = |v: i32| (v + POS_SCALE - 1).div_euclid(POS_SCALE);
                let reach = records.iter().map(|r| up((r.x32 - stem.x32).abs().max((r.z32 - stem.z32).abs()) + r.rx32)).max()?;
                Some(Stem {
                    id: stem.tree_id as u32,
                    foot: [tr[0], stem.y32.div_euclid(POS_SCALE), tr[1]],
                    high: up(stem.ry32),
                    near: up(stem.rx32) + up(stem.rz32),
                    reach,
                    fronds: records.iter().find(|r| r.meta as u32 & 255 == TreePartKind::PalmCrown as u32).map(|r| {
                        let (low, high) = r.veil_span();
                        [i32::from(low), i32::from(high)]
                    }),
                })
            })
            .collect()
    })
}

/// Collects all non-erased tree-part wire records whose trunk base lies in
/// `[x, x + size) × [z, z + size)` cells across the loaded packs in deterministic order,
/// followed by the hedge lobes of the same window.
pub(super) fn collect_from_packs(packs: &[Pack], x: i32, z: i32, size: i32) -> Vec<TreeWire> {
    if size <= 0 || packs.is_empty() {
        return Vec::new();
    }
    let span = i64::from(size.min(MAX_QUERY_SIZE));
    let (x0, z0) = (i64::from(x), i64::from(z));

    let mut records = Vec::new();
    for (p_idx, tr) in trunks_in(packs, [x0, z0], [x0 + span, z0 + span]) {
        if records.len() >= MAX_QUERY_RECORDS {
            break;
        }
        emit_trunk(&packs[p_idx], tr, &mut records);
    }
    if records.len() > MAX_QUERY_RECORDS {
        records.truncate(MAX_QUERY_RECORDS);
    }
    collect_hedges(packs, x, z, size, &mut records);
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
    use crate::bay::{Building, PatchIndex, hero, wall_lengths};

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
            segments: Vec::new(),
            trunks,
            near: PatchIndex::default(),
            stems: PatchIndex::default(),
            fixtures: Vec::new(),
            fixtures_near: PatchIndex::default(),
            skybridges: Vec::new(),
            restored_sidewalk: Vec::new(),
            walk_edits: Vec::new(), walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(), returns: Default::default(), lot_edits: Default::default(),
            pw: 3,
            lows: vec![100; 25],
            highs: vec![300; 25], form_caps: Vec::new(), lowest_floor: None, coarse_roofs: Default::default(),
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
    fn a_raised_walk_keeps_the_surveyed_tree_and_its_solid_stem() {
        let tr = [150, 150, 128, 1 | 15 << 8];
        let mut p = make_pack([0, 0], vec![tr], Some(128));
        let mut out = vec![];
        for lift in [0, 1, 2] {
            p.walk_grade = vec![lift * 32; p.ground.len()];
            out.clear();
            emit_trunk(&p, tr, &mut out);
            let stem = out.iter().find(|r| r.part() == Some(TreePartKind::Stem)).unwrap();
            assert_eq!(stem.tree_id as u32, tree_id(tr));
            let g = 100 + i32::from(lift);
            assert_eq!(stem.y32, g * 32);
            assert!(out.iter().any(|r| r.part() == Some(TreePartKind::Lobe)));
            let tree = p.tree_what(&[None; 2], 150, 150, g, 1, PAVEMENT | CANOPY, 0);
            assert!(matches!(tree, Some(TreeWhat::Crown { trunk: Some(_), .. })));
        }
    }

    #[test]
    fn lowering_a_walk_preserves_its_planters_without_growing_shrubs_in_the_lane() {
        let mut p = make_pack([0, 0], vec![], Some(104));
        let leaves = |p: &Pack| {
            let g = p.ground(150, 150);
            match p.tree_what(&[None; 2], 150, 150, g, 1, PAVEMENT | CANOPY, 0) {
                Some(TreeWhat::Crown { foot, top, trunk: None, .. }) => (top + 1 - foot).max(0),
                None => 0,
                _ => panic!("unexpected stem"),
            }
        };
        // A low return in a paving sample falls below the 50 cm
        // planting threshold. A one-metre hedge is a real obstacle.
        for top in [104, 110, 127] {
            p.top.fill(top);
            p.walk_grade.clear();
            let before = leaves(&p);
            assert_eq!(before > 0, top > 104);
            p.walk_grade = vec![-3 * 32; p.ground.len()];
            assert_eq!(leaves(&p), before, "survey top {top}");
        }
    }

    /// 32 m on flat ground: a road with a planted pavement against it, a hedge row, an uneven bed, lone shrubs,
    /// a bed cut by a road on the slant, and one against a house.
    fn hedge_pack(origin: [i32; 2], trunks: Vec<[i32; 4]>) -> Pack {
        let mut p = make_pack(origin, trunks, None);
        let within = |v: i32, a: i32, b: i32| v >= a && v < b;
        for j in 0..p.tw {
            for i in 0..p.tw {
                let slant = i - j > 8 && within(j, 44, 62);
                let ground = if i < 8 || slant { ROAD } else if i < 14 { PAVEMENT } else { GRASS_HERE };
                let tall = if ground == ROAD {
                    0
                } else if within(i, 8, 11) && within(j, 4, 40) {
                    10
                } else if within(i, 20, 42) && within(j, 10, 13) {
                    12
                } else if within(i, 24, 44) && within(j, 22, 38) {
                    8 + (i * 7 + j * 3) % 14
                } else if within(i, 50, 52) && within(j, 10, 12) {
                    9
                } else if within(i, 46, 62) && within(j, 44, 56) {
                    11
                } else if within(i, 50, 54) && within(j, 20, 36) {
                    14
                } else {
                    0
                };
                let k = (j * p.tw + i) as usize;
                p.class[k] = ground | if tall > 0 { CANOPY } else { 0 };
                p.top[k] = if tall > 0 { 100 + tall as i16 } else { NONE };
            }
        }
        // A house against the east side of the last bed.
        let [x, z] = origin;
        let (low, high) = ([x + 270, z + 90], [x + 310, z + 190]);
        p.verts = vec![[low[0], low[1], 0], [high[0], low[1], 0], [high[0], high[1], 0], [low[0], high[1], 4]];
        p.edge_len = wall_lengths(&p.verts).collect();
        let wall = kind(crate::kinds::PLASTER, colour(2, 7));
        p.buildings = vec![Building { first: 0, count: 4, wall, trim: wall, glass: None, storey: 32, module: 30, home: false,
            special: 0, ground_floor: 0, seed: 7, base: 100, has_surveyed_bays: false, guessed_wall: false, eave_med: 180, low, high, form: None, traits: Default::default() }];
        p.near = PatchIndex::build((p.pw * p.pw) as usize, |push| (0..(p.pw * p.pw) as usize).for_each(|cell| push(cell, 0)));
        p
    }

    fn hedges(records: &[TreeWire]) -> Vec<TreeWire> {
        records.iter().copied().filter(|r| r.form() == Some(TreeForm::Shrub)).collect()
    }

    /// Every leaf cell of a pack without trees, as the cells are drawn.
    fn leaf_cells(packs: &[Pack], origin: [i32; 2]) -> Vec<[i32; 3]> {
        let mut cells = Vec::new();
        for z in origin[1]..origin[1] + 320 {
            for x in origin[0]..origin[0] + 320 {
                let (col, _) = column_for_min_y(packs, x, z, 1, None);
                cells.extend((101..145).filter(|&y| material(kind_at(&col, x, y, z, 1)) == LEAVES).map(|y| [x, y, z]));
            }
        }
        cells
    }

    #[test]
    fn hedge_lobes_cover_the_trunkless_canopy_cells_and_keep_off_roads_and_houses() {
        clear_erased();
        STATE.with(|st| st.heroes.borrow_mut().clear());
        let origin = [552_000, 665_000];
        let packs = [hedge_pack(origin, Vec::new())];
        let records = collect_from_packs(&packs, origin[0], origin[1], 320);
        let lobes = hedges(&records);
        assert_eq!(lobes.len(), records.len(), "no trees here");

        let cells = leaf_cells(&packs, origin);
        assert!(cells.len() > 20_000, "a scene with too few leaves: {}", cells.len());
        let covered = cells.iter().filter(|c| lobes.iter().any(|l| point_within_lobe(c[0], c[1], c[2], l, 0.0))).count();
        eprintln!("hedge lobes: {} hold {covered} of {} leaf cells", lobes.len(), cells.len());
        assert!(covered * 100 >= cells.len() * 95, "{covered} of {} leaf cells lie in a hedge lobe", cells.len());

        let mut kept_off = 0;
        for l in &lobes {
            assert_eq!(l.part(), Some(TreePartKind::Lobe));
            assert!(l.tree_id != 0 && (l.yaw == 0 || l.yaw == 32_768));
            let [cx, _, cz] = pos32_to_cells([l.x32, l.y32, l.z32]);
            let [rx, _, rz] = pos32_to_cells([l.rx32, l.ry32, l.rz32]);
            for z in (cz - rz).floor() as i32..(cz + rz).ceil() as i32 {
                for x in (cx - rx).floor() as i32..(cx + rx).ceil() as i32 {
                    let dx = (f64::from(x) - cx).max(cx - f64::from(x + 1)).max(0.0) / rx;
                    let dz = (f64::from(z) - cz).max(cz - f64::from(z + 1)).max(0.0) / rz;
                    if dx * dx + dz * dz >= 1.0 {
                        continue;
                    }
                    kept_off += 1;
                    assert_ne!(packs[0].surface(x, z).0 & 7, ROAD, "lobe at ({cx}, {cz}) r ({rx}, {rz}) over road ({x}, {z})");
                    assert!(packs[0].building_inside(x, z).is_none(), "lobe at ({cx}, {cz}) inside the house at ({x}, {z})");
                }
            }
            let (foot, top) = l.veil_span();
            assert!(foot >= 101 && top >= foot && top <= 121, "veil {foot}..{top} over the survey");
        }
        assert!(kept_off > 1_000);
    }

    #[test]
    fn hedge_lobes_leave_tree_records_alone_and_are_the_same_from_every_tile() {
        clear_erased();
        STATE.with(|st| st.heroes.borrow_mut().clear());
        let origin = [552_000, 665_000];
        let trunk = [origin[0] + 180, origin[1] + 100, 190, 2 | (24 << 8)];
        let mut with = hedge_pack(origin, vec![trunk]);
        // Lidar over the tree, so its lobes are emitted beside the beds'.
        for j in 14..28 {
            for i in 30..42 {
                let k = (j * with.tw + i) as usize;
                (with.class[k], with.top[k]) = (GRASS_HERE | CANOPY, 195);
            }
        }
        let mut bare = hedge_pack(origin, vec![trunk]);
        bare.top.copy_from_slice(&with.top);
        bare.class.copy_from_slice(&with.class);
        for k in 0..bare.top.len() {
            if bare.top[k] != 195 {
                (bare.top[k], bare.class[k]) = (NONE, bare.class[k] & !CANOPY);
            }
        }
        let packs = [with];
        let records = collect_from_packs(&packs, origin[0], origin[1], 320);
        let trees = records.len() - hedges(&records).len();
        assert!(trees > 3, "the tree is listed");
        assert_eq!(records[..trees], collect_from_packs(&[bare], origin[0], origin[1], 320)[..], "trees come first, unchanged");
        assert!(records[trees..].iter().all(|r| r.form() == Some(TreeForm::Shrub)));

        let whole = hedges(&records);
        let mut ids: Vec<i32> = whole.iter().map(|r| r.tree_id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), whole.len(), "one id a lobe");
        // Windows that cut squares in two still give each to the one holding its corner: once, and the same.
        let mut parts = Vec::new();
        for z in [0, 107, 214] {
            for x in [0, 107, 214] {
                parts.extend(hedges(&collect_from_packs(&packs, origin[0] + x, origin[1] + z, 107)));
            }
        }
        let sorted = |list: &[TreeWire]| {
            let mut words: Vec<_> = list.iter().map(|r| r.to_words()).collect();
            words.sort_unstable();
            words
        };
        assert_eq!(sorted(&parts), sorted(&whole));

        let gone = whole[whole.len() / 2].tree_id;
        mark_erased(gone as u32);
        let left = hedges(&collect_from_packs(&packs, origin[0], origin[1], 320));
        assert_eq!(left.len(), whole.len() - 1);
        assert!(left.iter().all(|r| r.tree_id != gone));
        clear_erased();
    }

    #[test]
    fn empty_and_negative_queries_return_zero_safely() {
        assert_eq!(tell(552_000, 665_000, 0), 0);
        assert_eq!(tell(552_000, 665_000, -100), 0);
        assert_eq!(tell(i32::MAX, i32::MAX, 64), 0);
        assert_eq!(collect_from_packs(&[], 0, 0, 64).len(), 0);
    }
}
