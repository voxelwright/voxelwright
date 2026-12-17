//! Place-agnostic streamed landmark geometry & overlay pack runtime (`LND1` / `LNDB`, #1505).
//!
//! Replaces compiled hardcoded landmarks (`heroes.rs`) in `core.wasm` with streamed binary packs
//! declared in each Place's `place.json` manifest. Every landmark is identified purely by its
//! place-assigned numeric `id` and provides:
//! - Bounding reach `[u0, y0, w0, u1, y1, w1]` and optional 12-float night beacon parameters
//! - Multi-LOD sparse `4×4×4` brickmap voxel volumes (aligned with `brickmap-v1` tiered pools)
//! - Optional 2D overlays for ownership spans, ground-surface overrides, smooth elevated bridge
//!   roadway decks, outdoor stair treads, and tree/road exclusion bitmasks.

use std::cell::RefCell;
use std::collections::HashMap;

use crate::brick_attr::{ATTR_MODE_DIRECT, ATTR_MODE_PALETTE4, ATTR_MODE_PALETTE16, ATTR_MODE_UNIFORM};
use crate::tree::Kind;

/// Wire magic for a single streamed landmark pack (`'LND1'`).
pub const MAGIC_LND1: u32 = 0x3144_4E4C;
/// Wire magic for a bundle of concatenated `LND1` packs (`'LNDB'`).
pub const MAGIC_LNDB: u32 = 0x4244_4E4C;
pub const LND1_VERSION: u32 = 1;

/// Coarsest world cell size (in 10 cm cells) rendered from landmark packs (matching legacy `REALM_MOST`).
pub const REALM_MOST: i32 = 16;
pub const WORLD_MOST: i32 = 8;
/// Most landmarks whose boxes may cover one column. The boxes follow the grid, so on a street that runs at an angle
/// to it those of neighbouring lots overlap. A lot of 7.6 by 30 m at 45 degrees is under five or six (#1867).
pub const MOST_A_COLUMN: usize = 8;

/// `LandmarkPack::flags` bits.
pub const FLAG_OWNS_ALL: u32 = 1 << 0;
pub const FLAG_OVER_GROUND_Y: u32 = 1 << 1;
pub const FLAG_OWNS_OVER_GROUND: u32 = 1 << 2;
pub const FLAG_HAS_NIGHT: u32 = 1 << 3;
/// For an axis-aligned reconstruction the 10 cm ownership grid spans exactly
/// the original survey bounds. Only a loaded replacement hides that row.
pub const FLAG_REPLACES_LOT: u32 = 1 << 4;

/// `mask_grid` per-cell bitflags.
pub const MASK_ERASE_TREE_STEM: u8 = 1 << 0;
pub const MASK_ERASE_TREE_RETURN: u8 = 1 << 1;
pub const MASK_DRAPED_ROAD: u8 = 1 << 2;

/// High bit of wire `step_dm` indicating a ground-relative (`over_g`) landmark volume.
pub const VOL_FLAG_OVER_GROUND: u16 = 0x8000;

/// `OwnsGrid2D` per-cell ownership modes.
pub const OWNS_NONE: u8 = 0;
pub const OWNS_ALL: u8 = 1;
pub const OWNS_ABOVE: u8 = 2;
pub const OWNS_OUTSIDE_GAP: u8 = 3;

const MAX_PACKS_IN_BUNDLE: usize = 256;
// A 10 cm reconstruction needs every doubling through REALM_MOST. Otherwise
// encoding silently drops the 1.6 m volume and the marcher can skip thin walls.
const MAX_LOD_VOLUMES: usize = 5;
const MAX_BRICKS_PER_VOLUME: usize = 2_000_000;
const MAX_POOL_WORDS: usize = 16_000_000;
const MAX_GRID_CELLS: usize = 4_000_000;
const MAX_DECK_STRIPS: usize = 16;
const MAX_DECK_KNOTS: usize = 32_768;

/// One sparse `4×4×4` voxel brick in landmark-local `(u, y, w)` voxel space.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LandmarkBrick {
    /// Packed `(bx, by, bz)` key for O(log N) binary search:
    /// `[19:0]` = `(bx + BIAS)`, `[39:20]` = `(bz + BIAS)`, `[59:40]` = `(by + BIAS)`.
    pub key: u64,
    pub occ_lo: u32,
    pub occ_hi: u32,
    /// `[31:30]` = `ATTR_MODE_*`, `[29:0]` = word offset into `kind_pool` (u16 entries).
    pub attr_ref: u32,
    /// Inline `Kind` for `ATTR_MODE_UNIFORM`, or majority/mip `Kind` for non-uniform bricks.
    pub mip_kind: Kind,
}

const COORD_BIAS: i64 = 1 << 19;

#[inline]
pub fn pack_brick_key(bx: i32, by: i32, bz: i32) -> Option<u64> {
    let x = i64::from(bx) + COORD_BIAS;
    let y = i64::from(by) + COORD_BIAS;
    let z = i64::from(bz) + COORD_BIAS;
    if !(0..(1 << 20)).contains(&x) || !(0..(1 << 20)).contains(&y) || !(0..(1 << 20)).contains(&z) {
        return None;
    }
    Some((x as u64) | ((z as u64) << 20) | ((y as u64) << 40))
}

impl LandmarkBrick {
    #[inline]
    pub const fn mode(self) -> u32 {
        self.attr_ref >> 30
    }

    #[inline]
    pub const fn pool_offset(self) -> usize {
        (self.attr_ref & 0x3FFF_FFFF) as usize
    }

    #[inline]
    pub const fn bit_index(lx: usize, ly: usize, lz: usize) -> usize {
        (lx & 3) + 4 * (lz & 3) + 16 * (ly & 3)
    }

    #[inline]
    pub fn sample(self, pool: &[u16], lx: usize, ly: usize, lz: usize) -> Kind {
        let bit = Self::bit_index(lx, ly, lz);
        let solid = if bit < 32 {
            (self.occ_lo & (1u32 << bit)) != 0
        } else {
            (self.occ_hi & (1u32 << (bit - 32))) != 0
        };
        if !solid {
            return 0;
        }
        let off = self.pool_offset();
        match self.mode() {
            ATTR_MODE_UNIFORM => self.mip_kind,
            ATTR_MODE_PALETTE4 => {
                // 4 u16 palette entries + 8 u16 index words (2 bits * 64 = 128 bits)
                if off + 12 > pool.len() {
                    return self.mip_kind;
                }
                let word = pool[off + 4 + (bit >> 3)];
                let idx = ((word >> ((bit & 7) * 2)) & 3) as usize;
                pool[off + idx]
            }
            ATTR_MODE_PALETTE16 => {
                // 16 u16 palette entries + 16 u16 index words (4 bits * 64 = 256 bits)
                if off + 32 > pool.len() {
                    return self.mip_kind;
                }
                let word = pool[off + 16 + (bit >> 2)];
                let idx = ((word >> ((bit & 3) * 4)) & 15) as usize;
                pool[off + idx]
            }
            _ => {
                if off + 64 > pool.len() {
                    return self.mip_kind;
                }
                pool[off + bit]
            }
        }
    }
}

/// One LOD level of sparse `4×4×4` voxel bricks at cell resolution `step_dm` decimetres.
#[derive(Clone, Debug)]
pub struct LandmarkVolume {
    /// Voxel size in 10 cm cells (e.g. `1` = 0.1 m, `2` = 0.2 m, `4` = 0.4 m, `8` = 0.8 m, `16` = 1.6 m).
    pub step_dm: u16,
    /// When true, `y` is sampled relative to local ground (`over_g`) rather than landmark foot (`up`).
    pub over_ground: bool,
    /// Sorted by `LandmarkBrick::key` for O(log B) lookup.
    pub bricks: Vec<LandmarkBrick>,
    /// Deduplicated tiered `Kind` attribute pool.
    pub pool: Vec<u16>,
}

impl LandmarkVolume {
    pub fn heap_bytes(&self) -> usize {
        self.bricks.capacity() * std::mem::size_of::<LandmarkBrick>() + self.pool.capacity() * 2
    }

    /// Samples voxel `(vu, vy, vw)` in this volume's grid coordinates.
    #[inline]
    pub fn sample_voxel(&self, vu: i32, vy: i32, vw: i32) -> Kind {
        let bx = vu.div_euclid(4);
        let by = vy.div_euclid(4);
        let bz = vw.div_euclid(4);
        let Some(key) = pack_brick_key(bx, by, bz) else {
            return 0;
        };
        let Ok(idx) = self.bricks.binary_search_by_key(&key, |b| b.key) else {
            return 0;
        };
        let lx = vu.rem_euclid(4) as usize;
        let ly = vy.rem_euclid(4) as usize;
        let lz = vw.rem_euclid(4) as usize;
        self.bricks[idx].sample(&self.pool, lx, ly, lz)
    }

    /// Samples local metres `(u, y, w)`.
    #[inline]
    pub fn sample_metres(&self, u: f32, y: f32, w: f32) -> Kind {
        let inv = 10.0 / f32::from(self.step_dm.max(1));
        let vu = (u * inv).floor() as i32;
        let vy = (y * inv).floor() as i32;
        let vw = (w * inv).floor() as i32;
        self.sample_voxel(vu, vy, vw)
    }

    /// Builds a deduplicated sparse `LandmarkVolume` from a map of `(bx, by, bz) -> [Kind; 64]`.
    pub fn from_bricks(step_dm: u16, raw: impl IntoIterator<Item = ([i32; 3], [Kind; 64])>) -> Self {
        Self::from_bricks_with_mode(step_dm, false, raw)
    }

    /// Builds a deduplicated sparse `LandmarkVolume` with explicit foot-relative vs ground-relative `y`.
    pub fn from_bricks_with_mode(
        step_dm: u16,
        over_ground: bool,
        raw: impl IntoIterator<Item = ([i32; 3], [Kind; 64])>,
    ) -> Self {
        let mut bricks = Vec::new();
        let mut pool = Vec::new();
        let mut dedup: HashMap<Vec<u16>, u32> = HashMap::new();

        for ([bx, by, bz], cells) in raw {
            let Some(key) = pack_brick_key(bx, by, bz) else {
                continue;
            };
            let mut occ_lo = 0u32;
            let mut occ_hi = 0u32;
            let mut unique = [0u16; 17];
            let mut unique_n = 0usize;
            let mut first_solid = 0u16;
            for (bit, &k) in cells.iter().enumerate() {
                if k == 0 {
                    continue;
                }
                if first_solid == 0 {
                    first_solid = k;
                }
                if bit < 32 {
                    occ_lo |= 1u32 << bit;
                } else {
                    occ_hi |= 1u32 << (bit - 32);
                }
                if unique_n <= 16 && !unique[..unique_n].contains(&k) {
                    unique[unique_n] = k;
                    unique_n += 1;
                }
            }
            if occ_lo == 0 && occ_hi == 0 {
                continue;
            }
            let (mode, block): (u32, Option<Vec<u16>>) = if unique_n <= 1 {
                (ATTR_MODE_UNIFORM, None)
            } else if unique_n <= 4 {
                let mut b = vec![0u16; 12];
                b[..unique_n].copy_from_slice(&unique[..unique_n]);
                for (bit, &k) in cells.iter().enumerate() {
                    if k == 0 { continue; }
                    let idx = unique[..unique_n].iter().position(|&u| u == k).unwrap_or(0) as u16;
                    b[4 + (bit >> 3)] |= idx << ((bit & 7) * 2);
                }
                (ATTR_MODE_PALETTE4, Some(b))
            } else if unique_n <= 16 {
                let mut b = vec![0u16; 32];
                b[..unique_n].copy_from_slice(&unique[..unique_n]);
                for (bit, &k) in cells.iter().enumerate() {
                    if k == 0 { continue; }
                    let idx = unique[..unique_n].iter().position(|&u| u == k).unwrap_or(0) as u16;
                    b[16 + (bit >> 2)] |= idx << ((bit & 3) * 4);
                }
                (ATTR_MODE_PALETTE16, Some(b))
            } else {
                (ATTR_MODE_DIRECT, Some(cells.to_vec()))
            };

            let off = if let Some(b) = block {
                if let Some(&existing) = dedup.get(&b) {
                    existing
                } else {
                    let o = pool.len() as u32;
                    pool.extend_from_slice(&b);
                    dedup.insert(b, o);
                    o
                }
            } else {
                0
            };

            bricks.push(LandmarkBrick {
                key,
                occ_lo,
                occ_hi,
                attr_ref: ((mode & 3) << 30) | (off & 0x3FFF_FFFF),
                mip_kind: first_solid,
            });
        }
        bricks.sort_unstable_by_key(|b| b.key);
        Self { step_dm, over_ground, bricks, pool }
    }
}

/// 2D ownership overlay cell supporting solid footprint, `y >= a`, and `y <= a || y >= b` bridge arches.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OwnsCell {
    pub mode: u8,
    /// Metres in decimetres (0.1 m) for `OWNS_ABOVE` (`y >= a`) or `OWNS_OUTSIDE_GAP` (`y <= a || y >= b`).
    pub a_dm: i16,
    pub b_dm: i16,
}

impl OwnsCell {
    #[inline]
    pub fn pack(self) -> u32 {
        // Pack mode (2 bits) + a_dm (15-bit signed, -16384..16383) + b_dm (15-bit signed).
        let a = (i32::from(self.a_dm).clamp(-16384, 16383) + 16384) as u32;
        let b = (i32::from(self.b_dm).clamp(-16384, 16383) + 16384) as u32;
        (u32::from(self.mode & 3) << 30) | ((a & 0x7FFF) << 15) | (b & 0x7FFF)
    }

    #[inline]
    pub fn unpack(v: u32) -> Self {
        let mode = (v >> 30) as u8;
        let a = ((v >> 15) & 0x7FFF) as i32 - 16384;
        let b = (v & 0x7FFF) as i32 - 16384;
        Self { mode, a_dm: a as i16, b_dm: b as i16 }
    }

    #[inline]
    pub fn owns_y(self, y_m: f32) -> bool {
        let y_dm = y_m * 10.0;
        match self.mode {
            OWNS_ALL => true,
            OWNS_ABOVE => y_dm >= f32::from(self.a_dm),
            OWNS_OUTSIDE_GAP => y_dm <= f32::from(self.a_dm) || y_dm >= f32::from(self.b_dm),
            _ => false,
        }
    }
}

/// Generic dense 2D grid in landmark-local `(u, w)` decimetres (RLE-compressed on wire).
#[derive(Clone, Debug)]
pub struct Grid2D<T: Copy + Eq> {
    pub u0_dm: i32,
    pub w0_dm: i32,
    pub step_dm: i32,
    pub nu: u32,
    pub nw: u32,
    pub data: Vec<T>,
}

impl<T: Copy + Eq> Grid2D<T> {
    #[inline]
    pub fn sample_metres(&self, u: f32, w: f32) -> Option<T> {
        if self.step_dm <= 0 || self.nu == 0 || self.nw == 0 {
            return None;
        }
        let iu = ((u * 10.0).floor() as i32 - self.u0_dm).div_euclid(self.step_dm);
        let iw = ((w * 10.0).floor() as i32 - self.w0_dm).div_euclid(self.step_dm);
        if iu < 0 || iw < 0 || (iu as u32) >= self.nu || (iw as u32) >= self.nw {
            return None;
        }
        self.data.get((iw as usize) * (self.nu as usize) + (iu as usize)).copied()
    }

    pub fn heap_bytes(&self) -> usize {
        self.data.capacity() * std::mem::size_of::<T>()
    }
}

/// One longitudinal knot of a smooth elevated bridge deck strip (`center_w`, `half_w`, `y_m`, `slope_w`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DeckKnot {
    pub center_w: f32,
    pub half_w: f32,
    pub y_m: f32,
    /// Optional lateral cross-fall slope `dy/dw` (0.0 for level decks).
    pub slope_w: f32,
}

/// Generic smooth piecewise-linear elevated roadway deck profile (works for any suspension bridge or viaduct).
#[derive(Clone, Debug)]
pub struct DeckStrip {
    /// Target OSM road layer (`-1` matches any `layer >= 1`; `-2` matches any `layer >= 2`).
    pub layer: i32,
    /// Optional abutment threshold: when `u < layer0_u_max`, `layer == 0` roads also join this deck.
    pub layer0_u_max: f32,
    /// Longitudinal start `u0` and uniform knot step `du` in metres.
    pub u0: f32,
    pub du: f32,
    pub knots: Vec<DeckKnot>,
}

impl DeckStrip {
    #[inline]
    pub fn sample(&self, u: f32, w: f32, layer: i32) -> Option<f32> {
        let layer_ok = match self.layer {
            -1 => layer >= 1 || (layer == 0 && u < self.layer0_u_max),
            -2 => layer >= 2 || (layer == 0 && u < self.layer0_u_max),
            target => layer == target || (layer == 0 && u < self.layer0_u_max),
        };
        if !layer_ok || self.du <= 0.0 || self.knots.len() < 2 {
            return None;
        }
        let f = (u - self.u0) / self.du;
        let max_f = (self.knots.len() - 1) as f32;
        if f < 0.0 || f > max_f {
            return None;
        }
        let i = (f.floor() as usize).min(self.knots.len() - 2);
        let t = (f - i as f32).clamp(0.0, 1.0);
        let a = self.knots[i];
        let b = self.knots[i + 1];
        if a.half_w <= 0.0 && b.half_w <= 0.0 {
            return None;
        }
        let cw = a.center_w + (b.center_w - a.center_w) * t;
        let hw = a.half_w + (b.half_w - a.half_w) * t;
        if hw <= 0.0 || (w - cw).abs() > hw {
            return None;
        }
        let y_m = a.y_m + (b.y_m - a.y_m) * t;
        let sw = a.slope_w + (b.slope_w - a.slope_w) * t;
        Some(y_m + sw * (w - cw))
    }

    pub fn heap_bytes(&self) -> usize {
        self.knots.capacity() * std::mem::size_of::<DeckKnot>()
    }
}

/// Version 1 of the optional wall finish section. Empty on legacy packs.
/// Tags in edge order: legacy, smooth, lapped boards, brick. Runs cover
/// plaster in the two detailed volumes, including cells outside the lot.
#[derive(Clone, Default, Debug, PartialEq)]
pub struct WallFinish {
    pub tags: Vec<u8>,
    /// Sorted by (level, z, x, low). Two exact f32 integers per interval:
    /// x | z<<10 | level<<20, low | (top-1)<<10 | tag<<20.
    pub runs: Vec<[u32; 2]>,
    /// The building's own paints by tint (1..=255, ascending): tint, then the square roots of its linear red, green and
    /// blue in ten bits each, red lowest. A section of its own on the wire, absent on packs without measured paint.
    pub paints: Vec<[u32; 2]>,
    /// Sorted by (z, x), one per column that holds a painted cell: x | z<<10, lowest | highest<<10.
    pub columns: Vec<[u32; 2]>,
}

/// Complete streamed definition of one place-agnostic landmark loaded from an `LND1` pack.
#[derive(Clone, Debug)]
pub struct LandmarkPack {
    pub id: u32,
    pub flags: u32,
    pub reach: [f32; 6],
    pub night: [f32; 12],
    /// Multi-LOD sparse brickmap volumes sorted ascending by `step_dm`.
    pub volumes: Vec<LandmarkVolume>,
    pub owns_grid: Option<Grid2D<u32>>,
    pub surface_grid: Option<Grid2D<u16>>,
    pub tread_grid: Option<Grid2D<i16>>,
    pub mask_grid: Option<Grid2D<u8>>,
    pub decks: Vec<DeckStrip>,
    /// Clockwise reconstruction edges in local cells `[u0, w0, u1, w1, base, top]`, top exclusive.
    pub walls: Vec<[f32; 6]>,
    pub finish: WallFinish,
}

impl LandmarkPack {
    /// Near volumes have one offset per (level, x, z) and one word per run.
    /// Keep the directory out of the wire format and off the other workers.
    pub fn finish_dimensions(&self) -> [usize; 3] {
        [3, 4, 5].map(|i| (self.reach[i] * 10.).round() as usize)
    }

    pub fn finish_field_words(&self) -> usize {
        if self.finish.tags.is_empty() { return 0; }
        let [x, _, z] = self.finish_dimensions();
        7 + x * z + (x / 2) * (z / 2) + self.finish.runs.len()
    }

    pub fn heap_bytes(&self) -> usize {
        self.volumes.iter().map(LandmarkVolume::heap_bytes).sum::<usize>()
            + self.owns_grid.as_ref().map_or(0, Grid2D::heap_bytes)
            + self.surface_grid.as_ref().map_or(0, Grid2D::heap_bytes)
            + self.tread_grid.as_ref().map_or(0, Grid2D::heap_bytes)
            + self.mask_grid.as_ref().map_or(0, Grid2D::heap_bytes)
            + self.finish.tags.capacity() + self.finish.runs.capacity() * 8
            + (self.finish.paints.capacity() + self.finish.columns.capacity()) * 8
            + self.walls.capacity() * std::mem::size_of::<[f32; 6]>()
            + self.decks.iter().map(DeckStrip::heap_bytes).sum::<usize>()
    }

    #[inline]
    pub fn owns(&self, u: f32, y: f32, w: f32) -> bool {
        if self.flags & FLAG_OWNS_ALL != 0 {
            return true;
        }
        if let Some(ref g) = self.owns_grid {
            if let Some(packed) = g.sample_metres(u, w) {
                return OwnsCell::unpack(packed).owns_y(y);
            }
        }
        false
    }

    #[inline]
    pub fn owns_world(&self, u: f32, up: f32, over_g: f32, w: f32) -> bool {
        if self.flags & FLAG_OWNS_OVER_GROUND != 0 {
            if over_g < 0.0 {
                return false;
            }
            let y = if self.flags & FLAG_OVER_GROUND_Y != 0 { over_g } else { up };
            return self.owns(u, y, w);
        }
        self.owns(u, up, w)
    }

    #[inline]
    pub fn surface_at(&self, u: f32, w: f32) -> Option<Kind> {
        let k = self.surface_grid.as_ref()?.sample_metres(u, w)?;
        (k != 0).then_some(k)
    }

    #[inline]
    pub fn surface_at_world(&self, u: f32, w: f32, ground_m: f32) -> Option<Kind> {
        let k = self.surface_at(u, w)?;
        // Where terrain meets an elevated bridge deck (abutment joint), let the ground road keep its asphalt.
        if self.bridge_deck_m(u, w, 1).is_some_and(|deck| ground_m >= deck - 0.5) {
            return None;
        }
        Some(k)
    }

    #[inline]
    pub fn tread_at(&self, u: f32, w: f32) -> Option<f32> {
        let cm = self.tread_grid.as_ref()?.sample_metres(u, w)?;
        (cm != i16::MIN).then(|| f32::from(cm) * 0.01)
    }

    #[inline]
    pub fn mask_at(&self, u: f32, w: f32) -> u8 {
        self.mask_grid.as_ref().and_then(|g| g.sample_metres(u, w)).unwrap_or(0)
    }

    #[inline]
    pub fn bridge_deck_m(&self, u: f32, w: f32, layer: i32) -> Option<f32> {
        for strip in &self.decks {
            if let Some(y) = strip.sample(u, w, layer) {
                return Some(y);
            }
        }
        None
    }

    /// Picks the best available LOD volume for cell size `step_dm` decimetres matching `over_ground`.
    #[inline]
    pub fn volume_for_step_mode(&self, step_dm: u16, over_ground: bool) -> Option<&LandmarkVolume> {
        let mut best_le: Option<&LandmarkVolume> = None;
        let mut finest: Option<&LandmarkVolume> = None;
        for v in &self.volumes {
            if v.over_ground != over_ground {
                continue;
            }
            if finest.is_none() {
                finest = Some(v);
            }
            if v.step_dm <= step_dm {
                best_le = Some(v);
            }
        }
        best_le.or(finest)
    }

    /// Picks the best available foot-relative LOD volume for cell size `step_dm` decimetres.
    #[inline]
    pub fn volume_for_step(&self, step_dm: u16) -> Option<&LandmarkVolume> {
        self.volume_for_step_mode(step_dm, false)
            .or_else(|| self.volume_for_step_mode(step_dm, true))
    }

    #[inline]
    pub fn kind_at_world(&self, u: f32, up: f32, over_g: f32, w: f32, s_m: f32) -> Kind {
        let step_dm = ((s_m * 10.0).round() as u16).max(1);
        if over_g > 0.0 {
            if let Some(og_vol) = self.volume_for_step_mode(step_dm, true) {
                let k = og_vol.sample_metres(u, over_g, w);
                if k != 0 {
                    return k;
                }
            }
        }
        let y = if self.flags & FLAG_OVER_GROUND_Y != 0 { over_g } else { up };
        let Some(vol) = self.volume_for_step_mode(step_dm, false) else {
            return 0;
        };
        vol.sample_metres(u, y, w)
    }

    /// Encodes this landmark pack into compact little-endian `LND1` binary wire format.
    pub fn encode_lnd1(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(256);
        let vol_n = self.volumes.len().min(MAX_LOD_VOLUMES);
        let deck_n = self.decks.len().min(MAX_DECK_STRIPS);
        let sections: u32 = u32::from(self.owns_grid.is_some())
            | (u32::from(self.surface_grid.is_some()) << 1)
            | (u32::from(self.tread_grid.is_some()) << 2)
            | (u32::from(self.mask_grid.is_some()) << 3)
            | (u32::from(!self.walls.is_empty()) << 4)
            | (u32::from(!self.finish.tags.is_empty()) << 5)
            | (u32::from(!self.finish.paints.is_empty()) << 6);

        for w in [
            MAGIC_LND1,
            LND1_VERSION,
            self.id,
            self.flags,
            vol_n as u32,
            deck_n as u32,
            sections,
            0u32,
        ] {
            out.extend_from_slice(&w.to_le_bytes());
        }
        for v in self.reach {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for v in self.night {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for vol in &self.volumes[..vol_n] {
            let wire_step = u32::from(vol.step_dm & !VOL_FLAG_OVER_GROUND)
                | if vol.over_ground { u32::from(VOL_FLAG_OVER_GROUND) } else { 0 };
            out.extend_from_slice(&wire_step.to_le_bytes());
            out.extend_from_slice(&(vol.bricks.len() as u32).to_le_bytes());
            out.extend_from_slice(&(vol.pool.len() as u32).to_le_bytes());
            for b in &vol.bricks {
                out.extend_from_slice(&b.key.to_le_bytes());
                out.extend_from_slice(&b.occ_lo.to_le_bytes());
                out.extend_from_slice(&b.occ_hi.to_le_bytes());
                out.extend_from_slice(&b.attr_ref.to_le_bytes());
                out.extend_from_slice(&u32::from(b.mip_kind).to_le_bytes());
            }
            for &w in &vol.pool {
                out.extend_from_slice(&w.to_le_bytes());
            }
            while out.len() % 4 != 0 {
                out.push(0);
            }
        }
        if let Some(ref g) = self.owns_grid {
            encode_rle_u32_grid(g, &mut out);
        }
        if let Some(ref g) = self.surface_grid {
            encode_rle_u16_grid(g, &mut out);
        }
        if let Some(ref g) = self.tread_grid {
            encode_rle_i16_grid(g, &mut out);
        }
        if let Some(ref g) = self.mask_grid {
            encode_rle_u8_grid(g, &mut out);
        }
        for strip in &self.decks[..deck_n] {
            let kn = strip.knots.len().min(MAX_DECK_KNOTS);
            out.extend_from_slice(&strip.layer.to_le_bytes());
            out.extend_from_slice(&strip.layer0_u_max.to_le_bytes());
            out.extend_from_slice(&strip.u0.to_le_bytes());
            out.extend_from_slice(&strip.du.to_le_bytes());
            out.extend_from_slice(&(kn as u32).to_le_bytes());
            for k in &strip.knots[..kn] {
                out.extend_from_slice(&k.center_w.to_le_bytes());
                out.extend_from_slice(&k.half_w.to_le_bytes());
                out.extend_from_slice(&k.y_m.to_le_bytes());
                out.extend_from_slice(&k.slope_w.to_le_bytes());
            }
        }
        if !self.walls.is_empty() {
            out.extend_from_slice(&(self.walls.len() as u32).to_le_bytes());
            for wall in &self.walls {
                for v in wall { out.extend_from_slice(&v.to_le_bytes()); }
            }
        }
        if !self.finish.tags.is_empty() {
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&(self.finish.tags.len() as u32).to_le_bytes());
            out.extend_from_slice(&self.finish.tags);
            out.extend_from_slice(&(self.finish.runs.len() as u32).to_le_bytes());
            for run in &self.finish.runs {
                for v in run { out.extend_from_slice(&v.to_le_bytes()); }
            }
        }
        if !self.finish.paints.is_empty() {
            out.extend_from_slice(&1u32.to_le_bytes());
            for rows in [&self.finish.paints, &self.finish.columns] {
                out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
                for v in rows.iter().flatten() { out.extend_from_slice(&v.to_le_bytes()); }
            }
        }
        out
    }

    /// Decodes a single `LND1` binary pack with strict bounds validation (never panics).
    pub fn decode_lnd1(bytes: &[u8]) -> Option<Self> {
        let mut cursor = 0usize;
        let pack = decode_lnd1_at(bytes, &mut cursor)?;
        if cursor != bytes.len() {
            return None;
        }
        Some(pack)
    }
}

fn encode_rle_u32_grid(g: &Grid2D<u32>, out: &mut Vec<u8>) {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for &v in &g.data {
        if let Some(last) = runs.last_mut() {
            if last.1 == v && last.0 < u32::MAX {
                last.0 += 1;
                continue;
            }
        }
        runs.push((1, v));
    }
    for w in [g.u0_dm as u32, g.w0_dm as u32, g.step_dm as u32, g.nu, g.nw, runs.len() as u32] {
        out.extend_from_slice(&w.to_le_bytes());
    }
    for (c, v) in runs {
        out.extend_from_slice(&c.to_le_bytes());
        out.extend_from_slice(&v.to_le_bytes());
    }
}

fn encode_rle_u16_grid(g: &Grid2D<u16>, out: &mut Vec<u8>) {
    let mut runs: Vec<(u32, u16)> = Vec::new();
    for &v in &g.data {
        if let Some(last) = runs.last_mut() {
            if last.1 == v && last.0 < 65535 {
                last.0 += 1;
                continue;
            }
        }
        runs.push((1, v));
    }
    for w in [g.u0_dm as u32, g.w0_dm as u32, g.step_dm as u32, g.nu, g.nw, runs.len() as u32] {
        out.extend_from_slice(&w.to_le_bytes());
    }
    for (c, v) in runs {
        let packed = (c << 16) | u32::from(v);
        out.extend_from_slice(&packed.to_le_bytes());
    }
}

fn encode_rle_i16_grid(g: &Grid2D<i16>, out: &mut Vec<u8>) {
    let mut runs: Vec<(u32, i16)> = Vec::new();
    for &v in &g.data {
        if let Some(last) = runs.last_mut() {
            if last.1 == v && last.0 < 65535 {
                last.0 += 1;
                continue;
            }
        }
        runs.push((1, v));
    }
    for w in [g.u0_dm as u32, g.w0_dm as u32, g.step_dm as u32, g.nu, g.nw, runs.len() as u32] {
        out.extend_from_slice(&w.to_le_bytes());
    }
    for (c, v) in runs {
        let packed = (c << 16) | u32::from(v as u16);
        out.extend_from_slice(&packed.to_le_bytes());
    }
}

fn encode_rle_u8_grid(g: &Grid2D<u8>, out: &mut Vec<u8>) {
    let mut runs: Vec<(u32, u8)> = Vec::new();
    for &v in &g.data {
        if let Some(last) = runs.last_mut() {
            if last.1 == v && last.0 < (1 << 24) - 1 {
                last.0 += 1;
                continue;
            }
        }
        runs.push((1, v));
    }
    for w in [g.u0_dm as u32, g.w0_dm as u32, g.step_dm as u32, g.nu, g.nw, runs.len() as u32] {
        out.extend_from_slice(&w.to_le_bytes());
    }
    for (c, v) in runs {
        let packed = (c << 8) | u32::from(v);
        out.extend_from_slice(&packed.to_le_bytes());
    }
}

fn rd_u32(bytes: &[u8], cursor: &mut usize) -> Option<u32> {
    let s = bytes.get(*cursor..*cursor + 4)?;
    *cursor += 4;
    Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn rd_u64(bytes: &[u8], cursor: &mut usize) -> Option<u64> {
    let s = bytes.get(*cursor..*cursor + 8)?;
    *cursor += 8;
    Some(u64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]))
}

fn rd_f32(bytes: &[u8], cursor: &mut usize) -> Option<f32> {
    Some(f32::from_bits(rd_u32(bytes, cursor)?))
}

fn decode_rle_u32_grid(bytes: &[u8], cursor: &mut usize) -> Option<Grid2D<u32>> {
    let u0_dm = rd_u32(bytes, cursor)? as i32;
    let w0_dm = rd_u32(bytes, cursor)? as i32;
    let step_dm = rd_u32(bytes, cursor)? as i32;
    let nu = rd_u32(bytes, cursor)?;
    let nw = rd_u32(bytes, cursor)?;
    let runs = rd_u32(bytes, cursor)? as usize;
    let total = (nu as usize).checked_mul(nw as usize)?;
    if step_dm <= 0 || total > MAX_GRID_CELLS || runs > total.saturating_add(1) {
        return None;
    }
    if cursor.checked_add(runs.checked_mul(8)?)? > bytes.len() {
        return None;
    }
    let mut data = Vec::with_capacity(total);
    for _ in 0..runs {
        let c = rd_u32(bytes, cursor)? as usize;
        let v = rd_u32(bytes, cursor)?;
        if data.len().checked_add(c)? > total {
            return None;
        }
        data.resize(data.len() + c, v);
    }
    if data.len() != total {
        return None;
    }
    Some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
}

fn decode_rle_u16_grid(bytes: &[u8], cursor: &mut usize) -> Option<Grid2D<u16>> {
    let u0_dm = rd_u32(bytes, cursor)? as i32;
    let w0_dm = rd_u32(bytes, cursor)? as i32;
    let step_dm = rd_u32(bytes, cursor)? as i32;
    let nu = rd_u32(bytes, cursor)?;
    let nw = rd_u32(bytes, cursor)?;
    let runs = rd_u32(bytes, cursor)? as usize;
    let total = (nu as usize).checked_mul(nw as usize)?;
    if step_dm <= 0 || total > MAX_GRID_CELLS || runs > total.saturating_add(1) {
        return None;
    }
    if cursor.checked_add(runs.checked_mul(4)?)? > bytes.len() {
        return None;
    }
    let mut data = Vec::with_capacity(total);
    for _ in 0..runs {
        let packed = rd_u32(bytes, cursor)?;
        let c = (packed >> 16) as usize;
        let v = (packed & 0xFFFF) as u16;
        if data.len().checked_add(c)? > total {
            return None;
        }
        data.resize(data.len() + c, v);
    }
    if data.len() != total {
        return None;
    }
    Some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
}

fn decode_rle_i16_grid(bytes: &[u8], cursor: &mut usize) -> Option<Grid2D<i16>> {
    let g = decode_rle_u16_grid(bytes, cursor)?;
    let data = g.data.into_iter().map(|v| v as i16).collect();
    Some(Grid2D { u0_dm: g.u0_dm, w0_dm: g.w0_dm, step_dm: g.step_dm, nu: g.nu, nw: g.nw, data })
}

fn decode_rle_u8_grid(bytes: &[u8], cursor: &mut usize) -> Option<Grid2D<u8>> {
    let u0_dm = rd_u32(bytes, cursor)? as i32;
    let w0_dm = rd_u32(bytes, cursor)? as i32;
    let step_dm = rd_u32(bytes, cursor)? as i32;
    let nu = rd_u32(bytes, cursor)?;
    let nw = rd_u32(bytes, cursor)?;
    let runs = rd_u32(bytes, cursor)? as usize;
    let total = (nu as usize).checked_mul(nw as usize)?;
    if step_dm <= 0 || total > MAX_GRID_CELLS || runs > total.saturating_add(1) {
        return None;
    }
    if cursor.checked_add(runs.checked_mul(4)?)? > bytes.len() {
        return None;
    }
    let mut data = Vec::with_capacity(total);
    for _ in 0..runs {
        let packed = rd_u32(bytes, cursor)?;
        let c = (packed >> 8) as usize;
        let v = (packed & 0xFF) as u8;
        if data.len().checked_add(c)? > total {
            return None;
        }
        data.resize(data.len() + c, v);
    }
    if data.len() != total {
        return None;
    }
    Some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
}

fn decode_lnd1_at(bytes: &[u8], cursor: &mut usize) -> Option<LandmarkPack> {
    if rd_u32(bytes, cursor)? != MAGIC_LND1 || rd_u32(bytes, cursor)? != LND1_VERSION {
        return None;
    }
    let id = rd_u32(bytes, cursor)?;
    let flags = rd_u32(bytes, cursor)?;
    let vol_n = rd_u32(bytes, cursor)? as usize;
    let deck_n = rd_u32(bytes, cursor)? as usize;
    let sections = rd_u32(bytes, cursor)?;
    let _reserved = rd_u32(bytes, cursor)?;
    if vol_n > MAX_LOD_VOLUMES || deck_n > MAX_DECK_STRIPS {
        return None;
    }
    let mut reach = [0.0f32; 6];
    for slot in &mut reach {
        let v = rd_f32(bytes, cursor)?;
        if !v.is_finite() {
            return None;
        }
        *slot = v;
    }
    let mut night = [0.0f32; 12];
    for slot in &mut night {
        let v = rd_f32(bytes, cursor)?;
        if (flags & FLAG_HAS_NIGHT != 0) && !v.is_finite() {
            return None;
        }
        *slot = v;
    }

    let mut volumes = Vec::with_capacity(vol_n);
    for _ in 0..vol_n {
        let raw_step = rd_u32(bytes, cursor)?;
        if raw_step > u32::from(u16::MAX) {
            return None;
        }
        let over_ground = (raw_step as u16 & VOL_FLAG_OVER_GROUND) != 0;
        let step_dm = (raw_step as u16) & !VOL_FLAG_OVER_GROUND;
        let brick_n = rd_u32(bytes, cursor)? as usize;
        let pool_n = rd_u32(bytes, cursor)? as usize;
        if step_dm == 0 || brick_n > MAX_BRICKS_PER_VOLUME || pool_n > MAX_POOL_WORDS {
            return None;
        }
        let brick_bytes = brick_n.checked_mul(24)?;
        let pool_bytes = pool_n.checked_mul(2)?;
        if cursor.checked_add(brick_bytes)?.checked_add(pool_bytes)? > bytes.len() {
            return None;
        }
        let mut bricks = Vec::with_capacity(brick_n);
        let mut prev_key: Option<u64> = None;
        for _ in 0..brick_n {
            let key = rd_u64(bytes, cursor)?;
            if prev_key.is_some_and(|pk| key <= pk) {
                return None;
            }
            prev_key = Some(key);
            let occ_lo = rd_u32(bytes, cursor)?;
            let occ_hi = rd_u32(bytes, cursor)?;
            let attr_ref = rd_u32(bytes, cursor)?;
            let mip_kind = (rd_u32(bytes, cursor)? & 0xFFFF) as u16;
            let b = LandmarkBrick { key, occ_lo, occ_hi, attr_ref, mip_kind };
            let need = match b.mode() {
                ATTR_MODE_UNIFORM => 0,
                ATTR_MODE_PALETTE4 => 12,
                ATTR_MODE_PALETTE16 => 32,
                _ => 64,
            };
            if need > 0 && b.pool_offset().checked_add(need)? > pool_n {
                return None;
            }
            bricks.push(b);
        }
        let mut pool = Vec::with_capacity(pool_n);
        for _ in 0..pool_n {
            let s = bytes.get(*cursor..*cursor + 2)?;
            *cursor += 2;
            pool.push(u16::from_le_bytes([s[0], s[1]]));
        }
        while *cursor % 4 != 0 {
            if *cursor >= bytes.len() {
                return None;
            }
            *cursor += 1;
        }
        volumes.push(LandmarkVolume { step_dm, over_ground, bricks, pool });
    }
    volumes.sort_by_key(|v| (v.over_ground, v.step_dm));

    let owns_grid = if sections & 1 != 0 { Some(decode_rle_u32_grid(bytes, cursor)?) } else { None };
    let surface_grid = if sections & 2 != 0 { Some(decode_rle_u16_grid(bytes, cursor)?) } else { None };
    let tread_grid = if sections & 4 != 0 { Some(decode_rle_i16_grid(bytes, cursor)?) } else { None };
    let mask_grid = if sections & 8 != 0 { Some(decode_rle_u8_grid(bytes, cursor)?) } else { None };

    let mut decks = Vec::with_capacity(deck_n);
    for _ in 0..deck_n {
        let layer = rd_u32(bytes, cursor)? as i32;
        let layer0_u_max = rd_f32(bytes, cursor)?;
        let u0 = rd_f32(bytes, cursor)?;
        let du = rd_f32(bytes, cursor)?;
        let kn = rd_u32(bytes, cursor)? as usize;
        if !u0.is_finite() || !du.is_finite() || du <= 0.0 || kn < 2 || kn > MAX_DECK_KNOTS {
            return None;
        }
        if cursor.checked_add(kn.checked_mul(16)?)? > bytes.len() {
            return None;
        }
        let mut knots = Vec::with_capacity(kn);
        for _ in 0..kn {
            let center_w = rd_f32(bytes, cursor)?;
            let half_w = rd_f32(bytes, cursor)?;
            let y_m = rd_f32(bytes, cursor)?;
            let slope_w = rd_f32(bytes, cursor)?;
            if !center_w.is_finite() || !half_w.is_finite() || !y_m.is_finite() || !slope_w.is_finite() {
                return None;
            }
            knots.push(DeckKnot { center_w, half_w, y_m, slope_w });
        }
        decks.push(DeckStrip { layer, layer0_u_max, u0, du, knots });
    }

    let mut walls = Vec::new();
    if sections & 16 != 0 {
        let n = rd_u32(bytes, cursor)? as usize;
        if flags & FLAG_REPLACES_LOT == 0 || n > 4096 { return None; }
        for _ in 0..n {
            let mut wall = [0.; 6];
            for slot in &mut wall {
                *slot = rd_f32(bytes, cursor)?;
                if !slot.is_finite() || slot.abs() > 2048. { return None; }
            }
            let [u, w, v, t, base, top] = wall;
            if base >= top || (u - v).hypot(w - t) < 0.5 { return None; }
            walls.push(wall);
        }
    }
    let mut finish = WallFinish::default();
    if sections & 32 != 0 {
        if walls.is_empty() || rd_u32(bytes, cursor)? != 1 || rd_u32(bytes, cursor)? as usize != walls.len() {
            return None;
        }
        let end = cursor.checked_add(walls.len())?;
        let tags = bytes.get(*cursor..end)?;
        if tags.iter().any(|&t| t > 3) { return None; }
        finish.tags = tags.to_vec();
        *cursor = end;
        let n = rd_u32(bytes, cursor)? as usize;
        if n > MAX_POOL_WORDS || cursor.checked_add(n.checked_mul(8)?)? > bytes.len() { return None; }
        let [nx, ny, nz] = [3, 4, 5].map(|i| (reach[i] * 10.).round() as u32);
        if [nx, ny, nz].iter().any(|&v| v == 0 || v > 1024 || v % 2 != 0) { return None; }
        let mut prev = None;
        for _ in 0..n {
            let key = rd_u32(bytes, cursor)?;
            let span = rd_u32(bytes, cursor)?;
            let (low, last) = (span & 1023, (span >> 10) & 1023);
            if key >= 1 << 21 || span >= 1 << 22 || low > last || prev >= Some((key, low)) { return None; }
            let level = key >> 20;
            if key & 1023 >= nx >> level || (key >> 10) & 1023 >= nz >> level || last >= ny >> level { return None; }
            prev = Some((key, last));
            finish.runs.push([key, span]);
        }
    }
    if sections & 64 != 0 {
        if flags & FLAG_REPLACES_LOT == 0 || rd_u32(bytes, cursor)? != 1 { return None; }
        let [nx, ny, nz] = [3, 4, 5].map(|i| (reach[i] * 10.).round() as u32);
        if [nx, ny, nz].iter().any(|&v| v == 0 || v > 1024) { return None; }
        let n = rd_u32(bytes, cursor)? as usize;
        if n == 0 || n > 255 { return None; }
        let mut prev = 0;
        for _ in 0..n {
            let row = [rd_u32(bytes, cursor)?, rd_u32(bytes, cursor)?];
            if row[0] <= prev || row[0] > 255 || row[1] >= 1 << 30 { return None; }
            prev = row[0];
            finish.paints.push(row);
        }
        let n = rd_u32(bytes, cursor)? as usize;
        if n > (nx * nz) as usize || cursor.checked_add(n.checked_mul(8)?)? > bytes.len() { return None; }
        let mut prev = None;
        for _ in 0..n {
            let [key, span] = [rd_u32(bytes, cursor)?, rd_u32(bytes, cursor)?];
            let (low, high) = (span & 1023, span >> 10);
            if key >= 1 << 20 || key & 1023 >= nx || key >> 10 >= nz || low > high || high >= ny || prev >= Some(key) { return None; }
            prev = Some(key);
            finish.columns.push([key, span]);
        }
    }
    Some(LandmarkPack {
        finish,
        walls,
        id,
        flags,
        reach,
        night,
        volumes,
        owns_grid,
        surface_grid,
        tread_grid,
        mask_grid,
        decks,
    })
}

/// Encodes multiple `LandmarkPack`s into a single `LNDB` bundle.
pub fn encode_bundle(packs: &[LandmarkPack]) -> Vec<u8> {
    let count = packs.len().min(MAX_PACKS_IN_BUNDLE);
    let mut out = Vec::new();
    for w in [MAGIC_LNDB, LND1_VERSION, count as u32, 0u32] {
        out.extend_from_slice(&w.to_le_bytes());
    }
    for p in &packs[..count] {
        let enc = p.encode_lnd1();
        out.extend_from_slice(&(enc.len() as u32).to_le_bytes());
        out.extend_from_slice(&enc);
    }
    out
}

/// Decodes either a single `LND1` pack or a multi-pack `LNDB` bundle.
pub fn decode_any(bytes: &[u8]) -> Option<Vec<LandmarkPack>> {
    if bytes.len() < 8 {
        return None;
    }
    let magic = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    match magic {
        MAGIC_LND1 => Some(vec![LandmarkPack::decode_lnd1(bytes)?]),
        MAGIC_LNDB => {
            if bytes.len() < 16 {
                return None;
            }
            let mut cursor = 4usize;
            if rd_u32(bytes, &mut cursor)? != LND1_VERSION {
                return None;
            }
            let count = rd_u32(bytes, &mut cursor)? as usize;
            let _res = rd_u32(bytes, &mut cursor)?;
            if count > MAX_PACKS_IN_BUNDLE {
                return None;
            }
            let mut out = Vec::with_capacity(count);
            for _ in 0..count {
                let len = rd_u32(bytes, &mut cursor)? as usize;
                let end = cursor.checked_add(len)?;
                let slice = bytes.get(cursor..end)?;
                out.push(LandmarkPack::decode_lnd1(slice)?);
                cursor = end;
            }
            if cursor != bytes.len() {
                return None;
            }
            Some(out)
        }
        _ => None,
    }
}

// ── Thread-local streamed landmark registry ──────────────────────────────────

#[derive(Default)]
struct Registry {
    packs: HashMap<u32, LandmarkPack>,
    faces: Vec<u32>,
}

thread_local! {
    static REGISTRY: RefCell<Registry> = RefCell::new(Registry::default());
}

/// Loads one `LND1` pack or an `LNDB` bundle into this core's landmark registry.
/// Returns how many landmark packs were loaded, or `-1` on invalid bytes.
pub fn load(bytes: &[u8]) -> i32 {
    let Some(decoded) = decode_any(bytes) else {
        return -1;
    };
    let n = decoded.len() as i32;
    REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        for p in decoded {
            reg.packs.insert(p.id, p);
        }
    });
    n
}

/// Drops one streamed landmark pack by ID. Returns 1 if removed, 0 if not loaded.
pub fn drop_pack(id: u32) -> i32 {
    REGISTRY.with(|r| i32::from(r.borrow_mut().packs.remove(&id).is_some()))
}

/// Clears all loaded landmark packs and face output scratch.
pub fn clear() {
    REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        reg.packs.clear();
        reg.faces.clear();
    });
}

pub fn count() -> usize {
    REGISTRY.with(|r| r.borrow().packs.len())
}

pub fn heap_bytes() -> usize {
    REGISTRY.with(|r| {
        let reg = r.borrow();
        reg.packs.values().map(LandmarkPack::heap_bytes).sum::<usize>() + reg.faces.capacity() * 4
    })
}

pub fn reach(id: u32) -> Option<[f32; 6]> {
    REGISTRY.with(|r| r.borrow().packs.get(&id).map(|p| p.reach))
}

pub(crate) fn replacement(id: u32, x: i32, z: i32) -> Option<[i32; 4]> {
    REGISTRY.with(|r| {
        let reg = r.borrow();
        let p = reg.packs.get(&id)?;
        let g = p.owns_grid.as_ref()?;
        if p.flags & FLAG_REPLACES_LOT == 0 || g.step_dm != 1
            || !p.volumes.iter().any(|v| v.step_dm == 1 && !v.bricks.is_empty()) {
            return None;
        }
        let (a, b) = (x.checked_add(g.u0_dm)?, z.checked_add(g.w0_dm)?);
        Some([a, b, a.checked_add(i32::try_from(g.nu).ok()?)?, b.checked_add(i32::try_from(g.nw).ok()?)?])
    })
}

pub(crate) fn visit_walls(id: u32, visit: impl FnOnce(&LandmarkPack)) {
    REGISTRY.with_borrow(|r| {
        if let Some(p) = r.packs.get(&id) {
            visit(p);
        }
    });
}

pub fn night(id: u32) -> Option<[f32; 12]> {
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .and_then(|p| (p.flags & FLAG_HAS_NIGHT != 0).then_some(p.night))
    })
}

pub fn owns(id: u32, u: f32, y: f32, w: f32) -> bool {
    REGISTRY.with(|r| r.borrow().packs.get(&id).is_some_and(|p| p.owns(u, y, w)))
}

pub fn owns_world(id: u32, u: f32, up: f32, over_g: f32, w: f32) -> bool {
    REGISTRY.with(|r| r.borrow().packs.get(&id).is_some_and(|p| p.owns_world(u, up, over_g, w)))
}

pub fn surface_at(id: u32, u: f32, w: f32) -> Option<Kind> {
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.surface_at(u, w)))
}

pub fn surface_at_world(id: u32, u: f32, w: f32, ground_m: f32) -> Option<Kind> {
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.surface_at_world(u, w, ground_m)))
}

pub fn tread_at(id: u32, u: f32, w: f32) -> Option<f32> {
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.tread_at(u, w)))
}

pub fn erases_tree(id: u32, u: f32, w: f32) -> bool {
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .is_some_and(|p| p.mask_at(u, w) & MASK_ERASE_TREE_STEM != 0)
    })
}

pub fn erases_tree_return(id: u32, u: f32, w: f32) -> bool {
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .is_some_and(|p| p.mask_at(u, w) & MASK_ERASE_TREE_RETURN != 0)
    })
}

pub fn draped_road(id: u32, u: f32, w: f32, ground_m: f32) -> bool {
    REGISTRY.with(|r| {
        r.borrow().packs.get(&id).is_some_and(|p| {
            if p.mask_at(u, w) & MASK_DRAPED_ROAD == 0 {
                return false;
            }
            p.bridge_deck_m(u, w, 1).is_none_or(|deck| ground_m < deck - 3.0)
        })
    })
}

pub fn bridge_deck_m(id: u32, u: f32, w: f32, layer: i32) -> Option<f32> {
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.bridge_deck_m(u, w, layer)))
}

pub fn kind_at_world(id: u32, u: f32, up: f32, over_g: f32, w: f32, s_m: f32) -> Kind {
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .map_or(0, |p| p.kind_at_world(u, up, over_g, w, s_m))
    })
}

/// Emits outside voxel faces for a block of a loaded landmark pack (for far-bake & audit tools).
#[cfg(feature = "offline-tools")]
pub fn faces(id: u32, step: i32, from: [i32; 3], size: [i32; 3]) -> usize {
    let [nu, ny, nw] = size.map(|n| n.clamp(0, 1023) as usize);
    if nu == 0 || ny == 0 || nw == 0 || step <= 0 {
        return 0;
    }
    let s = step as f32 * 0.1;
    let (gu, gy, gw) = (nu + 2, ny + 2, nw + 2);
    let mut grid = vec![0u16; gu * gy * gw];
    let has_pack = REGISTRY.with(|r| {
        let reg = r.borrow();
        let Some(pack) = reg.packs.get(&id) else {
            return false;
        };
        let step_dm = step.clamp(1, u16::MAX as i32) as u16;
        let Some(vol) = pack.volume_for_step(step_dm) else {
            return false;
        };
        for iy in 0..gy {
            let y = (from[1] + iy as i32 - 1) as f32 * s + s * 0.5;
            for iw in 0..gw {
                let w = (from[2] + iw as i32 - 1) as f32 * s + s * 0.5;
                let row = (iy * gw + iw) * gu;
                for iu in 0..gu {
                    let u = (from[0] + iu as i32 - 1) as f32 * s + s * 0.5;
                    grid[row + iu] = vol.sample_metres(u, y, w);
                }
            }
        }
        true
    });
    if !has_pack {
        return 0;
    }
    let at_g = |iu: usize, iy: usize, iw: usize| grid[(iy * gw + iw) * gu + iu];
    let mut out = Vec::new();
    let mut push = |x: usize, y: usize, z: usize, long: usize, axis: u32, side: u32, k: Kind| {
        out.push((x as u32) | ((y as u32) << 10) | ((z as u32) << 20));
        out.push((long as u32) | (axis << 8) | (side << 10) | ((k as u32) << 16));
    };
    // Emit faces run-length merged along u (axis 1 & 2) and w (axis 0), matching legacy hero_faces ABI.
    for iy in 0..ny {
        for iw in 0..nw {
            for &(axis, side, du, dy, dw) in &[
                (1u32, 0u32, 0i32, -1i32, 0i32),
                (1, 1, 0, 1, 0),
                (2, 0, 0, 0, -1),
                (2, 1, 0, 0, 1),
            ] {
                let mut iu = 0usize;
                while iu < nu {
                    let k = at_g(iu + 1, iy + 1, iw + 1);
                    if k == 0
                        || at_g(
                            (iu as i32 + 1 + du) as usize,
                            (iy as i32 + 1 + dy) as usize,
                            (iw as i32 + 1 + dw) as usize,
                        ) != 0
                    {
                        iu += 1;
                        continue;
                    }
                    let start = iu;
                    iu += 1;
                    while iu < nu && iu - start < 255 {
                        let kn = at_g(iu + 1, iy + 1, iw + 1);
                        let nb = at_g(
                            (iu as i32 + 1 + du) as usize,
                            (iy as i32 + 1 + dy) as usize,
                            (iw as i32 + 1 + dw) as usize,
                        );
                        if kn != k || nb != 0 {
                            break;
                        }
                        iu += 1;
                    }
                    push(start, iy, iw, iu - start, axis, side, k);
                }
            }
        }
        for iu in 0..nu {
            for &(side, du) in &[(0u32, -1i32), (1, 1)] {
                let mut iw = 0usize;
                while iw < nw {
                    let k = at_g(iu + 1, iy + 1, iw + 1);
                    if k == 0 || at_g((iu as i32 + 1 + du) as usize, iy + 1, iw + 1) != 0 {
                        iw += 1;
                        continue;
                    }
                    let start = iw;
                    iw += 1;
                    while iw < nw && iw - start < 255 {
                        let kn = at_g(iu + 1, iy + 1, iw + 1);
                        let nb = at_g((iu as i32 + 1 + du) as usize, iy + 1, iw + 1);
                        if kn != k || nb != 0 {
                            break;
                        }
                        iw += 1;
                    }
                    push(iu, iy, start, iw - start, 0, side, k);
                }
            }
        }
    }
    let words = out.len();
    REGISTRY.with(|r| r.borrow_mut().faces = out);
    words
}

#[cfg(feature = "offline-tools")]
pub fn faces_at() -> *const u32 {
    REGISTRY.with(|r| r.borrow().faces.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kinds::{BRICK, CONCRETE, GLASS, WATER, kind, grey};

    #[test]
    fn lnd1_and_lndb_roundtrip_with_overlays() {
        let mut cells = [0u16; 64];
        cells[0] = kind(BRICK, grey(4));
        cells[1] = kind(GLASS, grey(2));
        let vol = LandmarkVolume::from_bricks(4, [([0, 0, 0], cells)]);
        let pack = LandmarkPack {
            id: 42,
            flags: FLAG_HAS_NIGHT,
            reach: [-10.0, 0.0, -10.0, 10.0, 40.0, 10.0],
            night: [1.0; 12],
            volumes: vec![vol],
            owns_grid: Some(Grid2D {
                u0_dm: -100,
                w0_dm: -100,
                step_dm: 100,
                nu: 2,
                nw: 2,
                data: vec![
                    OwnsCell { mode: OWNS_OUTSIDE_GAP, a_dm: 0, b_dm: 220 }.pack();
                    4
                ],
            }),
            surface_grid: Some(Grid2D {
                u0_dm: -100,
                w0_dm: -100,
                step_dm: 100,
                nu: 2,
                nw: 2,
                data: vec![kind(WATER, 0); 4],
            }),
            tread_grid: Some(Grid2D {
                u0_dm: 0,
                w0_dm: 0,
                step_dm: 10,
                nu: 2,
                nw: 2,
                data: vec![125, 150, i16::MIN, i16::MIN],
            }),
            mask_grid: Some(Grid2D {
                u0_dm: 0,
                w0_dm: 0,
                step_dm: 10,
                nu: 2,
                nw: 2,
                data: vec![MASK_ERASE_TREE_STEM, MASK_DRAPED_ROAD | MASK_ERASE_TREE_RETURN, 0, 0],
            }),
            walls: vec![],
            finish: Default::default(),
            decks: vec![
                DeckStrip {
                    layer: -1,
                    layer0_u_max: -50.0,
                    u0: -100.0,
                    du: 100.0,
                    knots: vec![
                        DeckKnot { center_w: 0.0, half_w: 12.0, y_m: 30.0, slope_w: -0.03 },
                        DeckKnot { center_w: 4.0, half_w: 12.0, y_m: 40.0, slope_w: 0.0 },
                    ],
                },
                DeckStrip {
                    layer: -2,
                    layer0_u_max: f32::NEG_INFINITY,
                    u0: 0.0,
                    du: 100.0,
                    knots: vec![
                        DeckKnot { center_w: 0.0, half_w: 10.0, y_m: 50.0, slope_w: 0.0 },
                        DeckKnot { center_w: 0.0, half_w: 10.0, y_m: 50.0, slope_w: 0.0 },
                    ],
                },
            ],
        };

        let wire = encode_bundle(&[pack]);
        let loaded = load(&wire);
        assert_eq!(loaded, 1);
        assert_eq!(reach(42), Some([-10.0, 0.0, -10.0, 10.0, 40.0, 10.0]));
        assert_eq!(night(42), Some([1.0; 12]));
        assert!(owns(42, 0.0, 25.0, 0.0));
        assert!(!owns(42, 0.0, 10.0, 0.0));
        assert_eq!(surface_at(42, 0.0, 0.0), Some(kind(WATER, 0)));
        assert_eq!(tread_at(42, 0.5, 0.5), Some(1.25));
        assert!(erases_tree(42, 0.5, 0.5));
        assert!(!erases_tree_return(42, 0.5, 0.5));
        assert!(erases_tree_return(42, 1.5, 0.5));
        assert!(draped_road(42, 1.5, 0.5, 0.0));
        assert_eq!(bridge_deck_m(42, -50.0, 2.0, 1), Some(35.0));
        assert!((bridge_deck_m(42, -100.0, 10.0, 1).unwrap() - 29.7).abs() < 1e-4);
        assert_eq!(bridge_deck_m(42, -60.0, 1.0, 0), Some(34.0 + (-0.018) * (-0.6)));
        assert_eq!(bridge_deck_m(42, -20.0, 3.0, 0), None);
        assert_eq!(bridge_deck_m(42, 50.0, 0.0, 3), Some(50.0));
        assert_eq!(kind_at_world(42, 0.2, 0.2, 0.2, 0.2, 0.4), kind(BRICK, grey(4)));
        assert_eq!(kind_at_world(42, 0.6, 0.2, 0.2, 0.2, 0.4), kind(GLASS, grey(2)));
        let _ = kind(CONCRETE, 0);
        clear();
    }

    #[test]
    fn keeps_every_reconstruction_level() {
        let mut pack = LandmarkPack {
            id: 10000,
            flags: FLAG_REPLACES_LOT,
            reach: [0., 0., 0., 1.6, 1.6, 1.6],
            night: [0.; 12],
            volumes: [1, 2, 4, 8, 16].map(|step| {
                let mut cells = [0; 64];
                cells[0] = kind(BRICK, step as u8);
                LandmarkVolume::from_bricks(step, [([0; 3], cells)])
            }).into(),
            owns_grid: None, surface_grid: None, tread_grid: None, mask_grid: None, decks: vec![],
            walls: vec![[1.25, 5., 13., 6., 2., 16.]],
            finish: Default::default(),
        };
        let decoded = LandmarkPack::decode_lnd1(&pack.encode_lnd1()).unwrap();
        assert_eq!(decoded.walls, pack.walls);
        let wire = pack.encode_lnd1();
        assert!(LandmarkPack::decode_lnd1(&wire[..wire.len() - 1]).is_none());
        assert!(decoded.finish.tags.is_empty());
        assert_eq!(decoded.encode_lnd1(), wire);
        pack.finish = WallFinish { tags: vec![2], runs: vec![[3, 2 | 9 << 10 | 2 << 20]], ..Default::default() };
        let tagged = pack.encode_lnd1();
        assert_eq!(LandmarkPack::decode_lnd1(&tagged).unwrap().finish, pack.finish);
        for i in [wire.len(), wire.len() + 4, wire.len() + 8, wire.len() + 9, tagged.len() - 1] {
            let mut bad = tagged.clone();
            bad[i] = 255;
            assert!(LandmarkPack::decode_lnd1(&bad).is_none());
        }
        assert!(LandmarkPack::decode_lnd1(&tagged[..tagged.len()-1]).is_none());
        for wall in [[0., 0., 0., 0., 0., 5.], [0., 0., 1., 0., 5., 5.], [f32::NAN; 6]] {
            pack.walls[0] = wall;
            assert!(LandmarkPack::decode_lnd1(&pack.encode_lnd1()).is_none());
        }
        for step in [1, 2, 4, 8, REALM_MOST] {
            let s = step as f32 / 10.;
            assert_eq!(decoded.kind_at_world(s/2., s/2., 1., s/2., s), kind(BRICK, step as u8));
        }
    }

    #[test]
    fn decode_rejects_unsorted_bricks_and_supports_over_ground_volumes() {
        let mut a = [0u16; 64];
        a[0] = kind(BRICK, grey(3));
        let mut b = [0u16; 64];
        b[0] = kind(GLASS, grey(2));
        let mut vol = LandmarkVolume::from_bricks(4, [([0, 0, 0], a), ([1, 0, 0], b)]);
        vol.bricks.reverse(); // corrupt sort order
        let bad = LandmarkPack {
            id: 77,
            flags: 0,
            reach: [0.0; 6],
            night: [0.0; 12],
            volumes: vec![vol],
            owns_grid: None,
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            walls: vec![],
            finish: Default::default(),
            decks: Vec::new(),
        };
        assert!(LandmarkPack::decode_lnd1(&bad.encode_lnd1()).is_none());

        // Over-ground volume takes precedence when over_g > 0, falls back to foot-relative otherwise.
        let og = LandmarkVolume::from_bricks_with_mode(4, true, [([0, 0, 0], b)]);
        let base = LandmarkVolume::from_bricks(4, [([0, 0, 0], a)]);
        let good = LandmarkPack {
            id: 78,
            flags: 0,
            reach: [0.0; 6],
            night: [0.0; 12],
            volumes: vec![base, og],
            owns_grid: None,
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            walls: vec![],
            finish: Default::default(),
            decks: Vec::new(),
        };
        let dec = LandmarkPack::decode_lnd1(&good.encode_lnd1()).expect("valid pack");
        assert_eq!(dec.kind_at_world(0.1, 0.1, 0.1, 0.1, 0.4), kind(GLASS, grey(2)));
        assert_eq!(dec.kind_at_world(0.1, 0.1, 0.0, 0.1, 0.4), kind(BRICK, grey(3)));
    }
}
