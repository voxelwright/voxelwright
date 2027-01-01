//! Place-agnostic streamed landmark geometry & overlay pack runtime (`LND1` / `LNDB`, #1505).
//!
//! Replaces compiled hardcoded landmarks (`heroes.rs`) in `core.wasm` with streamed binary packs
//! declared in each Place's `place.json` manifest. Every landmark is identified purely by its
//! place-assigned numeric `id` and provides:
//! - Bounding reach `[u0, y0, w0, u1, y1, w1]` and optional 12-float night beacon parameters
//! - Multi-LOD sparse `4×4×4` brickmap voxel volumes (aligned with `brickmap-v1` tiered pools)
//! - Optional exact shapes (`landmark_shapes`, #2325), asked at any cell size: a long bridge's own form, without bricks
//! - Optional 2D overlays for ownership spans, ground-surface overrides, smooth elevated bridge
//!   roadway decks, outdoor stair treads, and tree/road exclusion bitmasks.

use std::cell::RefCell;
use std::collections::HashMap;

use crate::brick_attr::{ATTR_MODE_DIRECT, ATTR_MODE_PALETTE4, ATTR_MODE_PALETTE16, ATTR_MODE_UNIFORM};
use crate::houses::House;
use crate::landmark_shapes::{LandmarkShapes, Plan, ground_under};
use crate::tree::Kind;

/// Wire magic for a single streamed landmark pack (`'LND1'`).
pub const MAGIC_LND1: u32 = 0x3144_4E4C;
/// Wire magic for a bundle of concatenated `LND1` packs (`'LNDB'`).
pub const MAGIC_LNDB: u32 = 0x4244_4E4C;
pub const LND1_VERSION: u32 = 1;

/// Coarsest world cell size (in 10 cm cells) rendered from landmark packs (matching legacy `REALM_MOST`).
pub const REALM_MOST: i32 = 16;
pub const WORLD_MOST: i32 = 8;

/// `LandmarkPack::flags` bits.
pub const FLAG_OWNS_ALL: u32 = 1 << 0;
pub const FLAG_OVER_GROUND_Y: u32 = 1 << 1;
pub const FLAG_OWNS_OVER_GROUND: u32 = 1 << 2;
pub const FLAG_HAS_NIGHT: u32 = 1 << 3;
/// For an axis-aligned reconstruction the 10 cm ownership grid spans exactly
/// the original survey bounds. Only a loaded replacement hides that row.
pub const FLAG_REPLACES_LOT: u32 = 1 << 4;
/// Coated glass: glass cells with a palette colour (`1..=241`) become coated panes carrying
/// their colour and wall bearing via the standard glass coat encoding (#2580).
pub const FLAG_COATED_GLASS: u32 = 1 << 5;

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
const REL_X_BITS: u32 = 12;
const REL_Z_BITS: u32 = 11;
const REL_Y_BITS: u32 = 9;
const REL_X_MAX: i32 = 1 << REL_X_BITS;
const REL_Z_MAX: i32 = 1 << REL_Z_BITS;
const REL_Y_MAX: i32 = 1 << REL_Y_BITS;
const COMPACT_POOL_BIT: u32 = 1 << 31;
const COMPACT_POOL_OFFSET_MASK: u32 = 0x1FFF_FFFF;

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

#[inline]
fn unpack_brick_key(key: u64) -> [i32; 3] {
    let bx = ((key & 0xFFFFF) as i64 - COORD_BIAS) as i32;
    let bz = (((key >> 20) & 0xFFFFF) as i64 - COORD_BIAS) as i32;
    let by = (((key >> 40) & 0xFFFFF) as i64 - COORD_BIAS) as i32;
    [bx, by, bz]
}

#[inline]
fn pack_rel_key(bx: i32, by: i32, bz: i32, origin: [i32; 3]) -> Option<u32> {
    let dx = bx.checked_sub(origin[0])?;
    let dy = by.checked_sub(origin[1])?;
    let dz = bz.checked_sub(origin[2])?;
    if !(0..REL_X_MAX).contains(&dx) || !(0..REL_Y_MAX).contains(&dy) || !(0..REL_Z_MAX).contains(&dz) {
        return None;
    }
    Some(((dy as u32) << (REL_X_BITS + REL_Z_BITS)) | ((dz as u32) << REL_X_BITS) | (dx as u32))
}

#[inline]
fn unpack_rel_key(rel: u32, origin: [i32; 3]) -> [i32; 3] {
    let dx = (rel & ((1 << REL_X_BITS) - 1)) as i32;
    let dz = ((rel >> REL_X_BITS) & ((1 << REL_Z_BITS) - 1)) as i32;
    let dy = (rel >> (REL_X_BITS + REL_Z_BITS)) as i32;
    [origin[0] + dx, origin[1] + dy, origin[2] + dz]
}

#[inline]
fn sample_compact_brick(occ: u64, attr: u32, pool: &[u16], lx: usize, ly: usize, lz: usize) -> Kind {
    let bit = LandmarkBrick::bit_index(lx, ly, lz);
    if (occ >> bit) & 1 == 0 {
        return 0;
    }
    if attr & COMPACT_POOL_BIT == 0 {
        return (attr & 0xFFFF) as u16;
    }
    let mode = (attr >> 29) & 3;
    let off = (attr & COMPACT_POOL_OFFSET_MASK) as usize;
    match mode {
        ATTR_MODE_PALETTE4 => {
            if off + 12 > pool.len() {
                return 0;
            }
            let word = pool[off + 4 + (bit >> 3)];
            let idx = ((word >> ((bit & 7) * 2)) & 3) as usize;
            pool[off + idx]
        }
        ATTR_MODE_PALETTE16 => {
            if off + 32 > pool.len() {
                return 0;
            }
            let word = pool[off + 16 + (bit >> 2)];
            let idx = ((word >> ((bit & 3) * 4)) & 15) as usize;
            pool[off + idx]
        }
        _ => {
            if off + 64 > pool.len() {
                return 0;
            }
            pool[off + bit]
        }
    }
}

#[inline]
fn compact_brick_to_wide(rel: u32, origin: [i32; 3], occ: u64, attr: u32, pool: &[u16]) -> LandmarkBrick {
    let [bx, by, bz] = unpack_rel_key(rel, origin);
    let key = pack_brick_key(bx, by, bz).unwrap_or(0);
    let occ_lo = occ as u32;
    let occ_hi = (occ >> 32) as u32;
    if attr & COMPACT_POOL_BIT == 0 {
        LandmarkBrick { key, occ_lo, occ_hi, attr_ref: 0, mip_kind: (attr & 0xFFFF) as u16 }
    } else {
        let mode = (attr >> 29) & 3;
        let off = attr & COMPACT_POOL_OFFSET_MASK;
        let mip_kind = match mode {
            ATTR_MODE_PALETTE4 | ATTR_MODE_PALETTE16 => pool.get(off as usize).copied().unwrap_or(0),
            _ => pool.get(off as usize + occ.trailing_zeros().min(63) as usize).copied().unwrap_or(0),
        };
        LandmarkBrick { key, occ_lo, occ_hi, attr_ref: ((mode & 3) << 30) | (off & 0x3FFF_FFFF), mip_kind }
    }
}

#[inline]
fn solid_brick_to_wide(rel: u32, origin: [i32; 3], kind: u16) -> LandmarkBrick {
    let [bx, by, bz] = unpack_rel_key(rel, origin);
    LandmarkBrick {
        key: pack_brick_key(bx, by, bz).unwrap_or(0),
        occ_lo: u32::MAX,
        occ_hi: u32::MAX,
        attr_ref: 0,
        mip_kind: kind,
    }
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

/// Compact, lossless storage for a sorted `LandmarkVolume`'s bricks (#2509).
///
/// Completely solid uniform bricks (`occ == u64::MAX`, `ATTR_MODE_UNIFORM`) are stored as 6-byte
/// `(u32 rel_key, u16 kind)` pairs, while partial/paletted bricks use 16-byte SoA `(u32 rel_key, u64 occ, u32 attr)`
/// arrays. Volumes whose brick span exceeds `4095 × 511 × 2047` fall back to 64-bit `LandmarkBrick` keys.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrickStorage {
    Compact {
        origin: [i32; 3],
        solid_keys: Vec<u32>,
        solid_kinds: Vec<u16>,
        keys: Vec<u32>,
        occ: Vec<u64>,
        attr: Vec<u32>,
    },
    Wide(Vec<LandmarkBrick>),
}

impl BrickStorage {
    fn from_sorted_bricks(bricks: Vec<LandmarkBrick>, pool_len: usize) -> Self {
        if bricks.is_empty() {
            return Self::Compact {
                origin: [0, 0, 0],
                solid_keys: Vec::new(),
                solid_kinds: Vec::new(),
                keys: Vec::new(),
                occ: Vec::new(),
                attr: Vec::new(),
            };
        }
        let mut min_b = [i32::MAX; 3];
        let mut max_b = [i32::MIN; 3];
        let mut solid_n = 0usize;
        let mut other_n = 0usize;
        for b in &bricks {
            let [bx, by, bz] = unpack_brick_key(b.key);
            min_b[0] = min_b[0].min(bx);
            min_b[1] = min_b[1].min(by);
            min_b[2] = min_b[2].min(bz);
            max_b[0] = max_b[0].max(bx);
            max_b[1] = max_b[1].max(by);
            max_b[2] = max_b[2].max(bz);
            if b.mode() == ATTR_MODE_UNIFORM && b.occ_lo == u32::MAX && b.occ_hi == u32::MAX {
                solid_n += 1;
            } else {
                other_n += 1;
            }
        }
        let fits = pool_len <= (COMPACT_POOL_OFFSET_MASK as usize)
            && max_b[0].checked_sub(min_b[0]).is_some_and(|d| d < REL_X_MAX)
            && max_b[1].checked_sub(min_b[1]).is_some_and(|d| d < REL_Y_MAX)
            && max_b[2].checked_sub(min_b[2]).is_some_and(|d| d < REL_Z_MAX);
        if !fits {
            return Self::Wide(bricks);
        }
        let origin = min_b;
        let mut solid_keys = Vec::with_capacity(solid_n);
        let mut solid_kinds = Vec::with_capacity(solid_n);
        let mut keys = Vec::with_capacity(other_n);
        let mut occ = Vec::with_capacity(other_n);
        let mut attr = Vec::with_capacity(other_n);
        for b in bricks {
            let [bx, by, bz] = unpack_brick_key(b.key);
            let Some(rel) = pack_rel_key(bx, by, bz, origin) else {
                unreachable!("validated bounds above");
            };
            let mode = b.mode();
            if mode == ATTR_MODE_UNIFORM && b.occ_lo == u32::MAX && b.occ_hi == u32::MAX {
                solid_keys.push(rel);
                solid_kinds.push(b.mip_kind);
            } else {
                let packed_attr = if mode == ATTR_MODE_UNIFORM {
                    u32::from(b.mip_kind)
                } else {
                    COMPACT_POOL_BIT | ((mode & 3) << 29) | (b.attr_ref & COMPACT_POOL_OFFSET_MASK)
                };
                keys.push(rel);
                occ.push(u64::from(b.occ_lo) | (u64::from(b.occ_hi) << 32));
                attr.push(packed_attr);
            }
        }
        Self::Compact { origin, solid_keys, solid_kinds, keys, occ, attr }
    }

    pub fn len(&self) -> usize {
        match self {
            Self::Compact { solid_keys, keys, .. } => solid_keys.len() + keys.len(),
            Self::Wide(v) => v.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn heap_bytes(&self) -> usize {
        match self {
            Self::Compact { solid_keys, solid_kinds, keys, occ, attr, .. } => {
                solid_keys.capacity() * 4
                    + solid_kinds.capacity() * 2
                    + keys.capacity() * 4
                    + occ.capacity() * 8
                    + attr.capacity() * 4
            }
            Self::Wide(v) => v.capacity() * std::mem::size_of::<LandmarkBrick>(),
        }
    }

    pub fn solid_cell_count(&self) -> u32 {
        match self {
            Self::Compact { solid_keys, occ, .. } => {
                (solid_keys.len() as u32) * 64 + occ.iter().map(|m| m.count_ones()).sum::<u32>()
            }
            Self::Wide(v) => v.iter().map(|b| b.occ_lo.count_ones() + b.occ_hi.count_ones()).sum(),
        }
    }

    fn write_lnd1_bricks(&self, pool: &[u16], out: &mut Vec<u8>) {
        let emit = |b: LandmarkBrick, out: &mut Vec<u8>| {
            out.extend_from_slice(&b.key.to_le_bytes());
            out.extend_from_slice(&b.occ_lo.to_le_bytes());
            out.extend_from_slice(&b.occ_hi.to_le_bytes());
            out.extend_from_slice(&b.attr_ref.to_le_bytes());
            out.extend_from_slice(&u32::from(b.mip_kind).to_le_bytes());
        };
        match self {
            Self::Wide(bricks) => {
                for &b in bricks {
                    emit(b, out);
                }
            }
            Self::Compact { origin, solid_keys, solid_kinds, keys, occ, attr } => {
                let (mut si, mut oi) = (0usize, 0usize);
                while si < solid_keys.len() && oi < keys.len() {
                    if solid_keys[si] < keys[oi] {
                        emit(solid_brick_to_wide(solid_keys[si], *origin, solid_kinds[si]), out);
                        si += 1;
                    } else {
                        emit(compact_brick_to_wide(keys[oi], *origin, occ[oi], attr[oi], pool), out);
                        oi += 1;
                    }
                }
                while si < solid_keys.len() {
                    emit(solid_brick_to_wide(solid_keys[si], *origin, solid_kinds[si]), out);
                    si += 1;
                }
                while oi < keys.len() {
                    emit(compact_brick_to_wide(keys[oi], *origin, occ[oi], attr[oi], pool), out);
                    oi += 1;
                }
            }
        }
    }
}

/// One LOD level of sparse `4×4×4` voxel bricks at cell resolution `step_dm` decimetres.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LandmarkVolume {
    /// Voxel size in 10 cm cells (e.g. `1` = 0.1 m, `2` = 0.2 m, `4` = 0.4 m, `8` = 0.8 m, `16` = 1.6 m).
    pub step_dm: u16,
    /// When true, `y` is sampled relative to local ground (`over_g`) rather than landmark foot (`up`).
    pub over_ground: bool,
    /// Sorted sparse bricks (compact SoA or 64-bit fallback) for O(log B) lookup.
    pub bricks: BrickStorage,
    /// Deduplicated tiered `Kind` attribute pool.
    pub pool: Vec<u16>,
}

impl LandmarkVolume {
    pub fn heap_bytes(&self) -> usize {
        self.bricks.heap_bytes() + self.pool.capacity() * 2
    }

    pub fn brick_count(&self) -> usize {
        self.bricks.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bricks.is_empty()
    }

    pub fn solid_cell_count(&self) -> u32 {
        self.bricks.solid_cell_count()
    }

    /// Samples voxel `(vu, vy, vw)` in this volume's grid coordinates.
    #[inline]
    pub fn sample_voxel(&self, vu: i32, vy: i32, vw: i32) -> Kind {
        let bx = vu.div_euclid(4);
        let by = vy.div_euclid(4);
        let bz = vw.div_euclid(4);
        match &self.bricks {
            BrickStorage::Compact { origin, solid_keys, solid_kinds, keys, occ, attr } => {
                let Some(rel) = pack_rel_key(bx, by, bz, *origin) else {
                    return 0;
                };
                if let Ok(idx) = solid_keys.binary_search(&rel) {
                    return solid_kinds[idx];
                }
                let Ok(idx) = keys.binary_search(&rel) else {
                    return 0;
                };
                let lx = vu.rem_euclid(4) as usize;
                let ly = vy.rem_euclid(4) as usize;
                let lz = vw.rem_euclid(4) as usize;
                sample_compact_brick(occ[idx], attr[idx], &self.pool, lx, ly, lz)
            }
            BrickStorage::Wide(bricks) => {
                let Some(key) = pack_brick_key(bx, by, bz) else {
                    return 0;
                };
                let Ok(idx) = bricks.binary_search_by_key(&key, |b| b.key) else {
                    return 0;
                };
                let lx = vu.rem_euclid(4) as usize;
                let ly = vy.rem_euclid(4) as usize;
                let lz = vw.rem_euclid(4) as usize;
                bricks[idx].sample(&self.pool, lx, ly, lz)
            }
        }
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

    /// Estimates the horizontal wall normal `(nu, nw)` at voxel `(vu, vy, vw)` in landmark-local space.
    /// Uses the solid-vs-air gradient over a radius-3 disk for solid volumes, falling back to the
    /// minor eigenvector of occupied shell voxels for 1-voxel-thick hollow shells (e.g. open crowns).
    pub fn wall_normal(&self, vu: i32, vy: i32, vw: i32) -> [f32; 2] {
        let mut gu = 0.0f32;
        let mut gw = 0.0f32;
        let mut cxx = 0.0f32;
        let mut czz = 0.0f32;
        let mut cxz = 0.0f32;
        for dw in -3..=3i32 {
            for du in -3..=3i32 {
                let r2 = du * du + dw * dw;
                if r2 == 0 || r2 > 10 {
                    continue;
                }
                if self.sample_voxel(vu + du, vy, vw + dw) != 0 {
                    let inv = 1.0 / (r2 as f32);
                    let fdu = du as f32;
                    let fdw = dw as f32;
                    gu -= fdu * inv;
                    gw -= fdw * inv;
                    cxx += fdu * fdu;
                    czz += fdw * fdw;
                    cxz += fdu * fdw;
                }
            }
        }
        let g2 = gu * gu + gw * gw;
        if g2 > 4.0 {
            let inv = g2.sqrt().recip();
            return [gu * inv, gw * inv];
        }
        let trace = cxx + czz;
        let diff = cxx - czz;
        let disc = (diff * diff + 4.0 * cxz * cxz).sqrt();
        if trace > 0.0 && disc > 1e-3 * trace {
            let lam = 0.5 * (trace - disc);
            let (nu, nw) = if cxx <= czz { (czz - lam, -cxz) } else { (-cxz, cxx - lam) };
            let n2 = nu * nu + nw * nw;
            if n2 > 1e-6 {
                let inv = n2.sqrt().recip();
                return [nu * inv, nw * inv];
            }
        }
        if g2 > 1e-6 {
            let inv = g2.sqrt().recip();
            return [gu * inv, gw * inv];
        }
        [0.0, 0.0]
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

        // In the order of their keys, whatever order they came in: the pool is laid down as they are met, and one source
        // must bake to the same bytes every time (a baker hands them over from a `HashMap`, #2325).
        let mut raw: Vec<(u64, [Kind; 64])> = raw.into_iter().filter_map(|([bx, by, bz], cells)| Some((pack_brick_key(bx, by, bz)?, cells))).collect();
        raw.sort_by_key(|r| r.0);
        for (key, cells) in raw {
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
        let bricks = BrickStorage::from_sorted_bricks(bricks, pool.len());
        Self { step_dm, over_ground, bricks, pool }
    }
}

/// Where each layer of a volume's bricks starts and ends (sorted by height first), as far as it was asked.
#[derive(Default)]
pub struct Layers(Vec<(i32, usize, usize, usize, usize)>);

impl Layers {
    fn of(&mut self, storage: &BrickStorage, by: i32) -> (usize, usize, usize, usize) {
        if let Some(&(_, sf, st, of, ot)) = self.0.iter().find(|l| l.0 == by) {
            return (sf, st, of, ot);
        }
        let (sf, st, of, ot) = match storage {
            BrickStorage::Compact { origin, solid_keys, keys, .. } => {
                let dy = by.checked_sub(origin[1]);
                if let Some(dy) = dy.filter(|d| (0..REL_Y_MAX).contains(d)) {
                    let dy = dy as u32;
                    let shift = REL_X_BITS + REL_Z_BITS;
                    let sf = solid_keys.partition_point(|&k| (k >> shift) < dy);
                    let st = sf + solid_keys[sf..].partition_point(|&k| (k >> shift) == dy);
                    let of = keys.partition_point(|&k| (k >> shift) < dy);
                    let ot = of + keys[of..].partition_point(|&k| (k >> shift) == dy);
                    (sf, st, of, ot)
                } else {
                    (0, 0, 0, 0)
                }
            }
            BrickStorage::Wide(bricks) => {
                let layer = |b: &LandmarkBrick| (b.key >> 40) as i64 - COORD_BIAS;
                let from = bricks.partition_point(|b| layer(b) < i64::from(by));
                let to = from + bricks[from..].partition_point(|b| layer(b) == i64::from(by));
                (0, 0, from, to)
            }
        };
        self.0.push((by, sf, st, of, ot));
        (sf, st, of, ot)
    }
}

#[derive(Clone, Copy)]
enum CachedBrick {
    Empty,
    Solid(Kind),
    Compact(u64, u32),
    Wide(LandmarkBrick),
}

/// One column of a volume, asked at heights one after another: the brick is looked up again only when the height leaves it.
struct BrickColumn<'a> {
    vol: &'a LandmarkVolume,
    layers: &'a mut Layers,
    inv: f32,
    vu: i32,
    vw: i32,
    by: i32,
    brick: CachedBrick,
}

impl<'a> BrickColumn<'a> {
    fn new(vol: &'a LandmarkVolume, layers: &'a mut Layers, u: f32, w: f32) -> Self {
        let inv = 10.0 / f32::from(vol.step_dm.max(1));
        Self { vol, layers, inv, vu: (u * inv).floor() as i32, vw: (w * inv).floor() as i32, by: i32::MIN, brick: CachedBrick::Empty }
    }

    /// The same answer as `LandmarkVolume::sample_metres`.
    #[inline]
    fn at(&mut self, y: f32) -> Kind {
        let vy = (y * self.inv).floor() as i32;
        let by = vy.div_euclid(4);
        if by != self.by {
            self.by = by;
            let (sf, st, of, ot) = self.layers.of(&self.vol.bricks, by);
            let bx = self.vu.div_euclid(4);
            let bz = self.vw.div_euclid(4);
            self.brick = match &self.vol.bricks {
                BrickStorage::Compact { origin, solid_keys, solid_kinds, keys, occ, attr } => {
                    if let Some(rel) = pack_rel_key(bx, by, bz, *origin) {
                        if let Ok(i) = solid_keys[sf..st].binary_search(&rel) {
                            CachedBrick::Solid(solid_kinds[sf + i])
                        } else if let Ok(i) = keys[of..ot].binary_search(&rel) {
                            CachedBrick::Compact(occ[of + i], attr[of + i])
                        } else {
                            CachedBrick::Empty
                        }
                    } else {
                        CachedBrick::Empty
                    }
                }
                BrickStorage::Wide(bricks) => pack_brick_key(bx, by, bz)
                    .and_then(|key| {
                        let layer = &bricks[of..ot];
                        layer.binary_search_by_key(&key, |b| b.key).ok().map(|i| CachedBrick::Wide(layer[i]))
                    })
                    .unwrap_or(CachedBrick::Empty),
            };
        }
        match self.brick {
            CachedBrick::Empty => 0,
            CachedBrick::Solid(k) => k,
            CachedBrick::Compact(occ, attr) => sample_compact_brick(
                occ,
                attr,
                &self.vol.pool,
                self.vu.rem_euclid(4) as usize,
                vy.rem_euclid(4) as usize,
                self.vw.rem_euclid(4) as usize,
            ),
            CachedBrick::Wide(b) => b.sample(
                &self.vol.pool,
                self.vu.rem_euclid(4) as usize,
                vy.rem_euclid(4) as usize,
                self.vw.rem_euclid(4) as usize,
            ),
        }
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
        if layer_ok { self.height(u, w) } else { None }
    }

    /// The deck's height there, whichever road asks.
    #[inline]
    pub fn height(&self, u: f32, w: f32) -> Option<f32> {
        self.height_beside(u, w, 0.0).map(|(top, _)| top)
    }

    /// The same up to `beside` metres past its edges too, and how far past one that is.
    #[inline]
    fn height_beside(&self, u: f32, w: f32, beside: f32) -> Option<(f32, f32)> {
        if self.du <= 0.0 || self.knots.len() < 2 {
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
        let off = (w - cw).abs();
        if hw <= 0.0 || off > hw + beside {
            return None;
        }
        let y_m = a.y_m + (b.y_m - a.y_m) * t;
        let sw = a.slope_w + (b.slope_w - a.slope_w) * t;
        Some((y_m + sw * (w - cw), (off - hw).max(0.0)))
    }

    pub fn heap_bytes(&self) -> usize {
        self.knots.capacity() * std::mem::size_of::<DeckKnot>()
    }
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
    /// What it is made of, asked before its volumes. A pack with shapes has its roadway's surface exactly on its deck, so
    /// `deck_top_m` may smooth their steps under a wheel.
    pub shapes: Option<LandmarkShapes>,
    /// A whole building made from rules (`houses`, #2580). It is all there is of its pack, and never one of a file.
    pub house: Option<House>,
}

/// The ids whole buildings take: past every landmark's.
pub const HOUSES: u32 = 0x4853_0000;

impl LandmarkPack {
    pub fn heap_bytes(&self) -> usize {
        self.volumes.iter().map(LandmarkVolume::heap_bytes).sum::<usize>()
            + self.owns_grid.as_ref().map_or(0, Grid2D::heap_bytes)
            + self.surface_grid.as_ref().map_or(0, Grid2D::heap_bytes)
            + self.tread_grid.as_ref().map_or(0, Grid2D::heap_bytes)
            + self.mask_grid.as_ref().map_or(0, Grid2D::heap_bytes)
            + self.decks.iter().map(DeckStrip::heap_bytes).sum::<usize>()
            + self.shapes.as_ref().map_or(0, LandmarkShapes::heap_bytes)
            + self.house.as_ref().map_or(0, House::heap_bytes)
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
        if let Some(house) = &self.house {
            // (Only its lot: a lamp and a tree on the pavement before it are the street's. `Pack::clear_outline` has taken
            // away what the survey had of the old building there.)
            return over_g >= 0.0 && house.in_lot(u, w);
        }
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
        if let Some(house) = &self.house {
            return house.dug(u, w);
        }
        let cm = self.tread_grid.as_ref()?.sample_metres(u, w)?;
        (cm != i16::MIN).then(|| f32::from(cm) * 0.01)
    }

    #[inline]
    pub fn apron_cap_at(&self, u: f32, w: f32) -> Option<f32> {
        self.house.as_ref().and_then(|house| house.apron_cap(u, w))
    }

    #[inline]
    pub fn mask_at(&self, u: f32, w: f32) -> u8 {
        if self.house.as_ref().is_some_and(|h| h.in_lot(u, w)) {
            return MASK_ERASE_TREE_STEM | MASK_ERASE_TREE_RETURN;
        }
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

    /// Night room light code (`248..=253`) for a coated landmark pane at local `(u, y_up, w)`,
    /// matching `far.ts` `nightWall`: dark (`248`) inside a lit crown (`y >= night[0]`) and
    /// office-suite floor/bay runs below it.
    fn coated_room_ci(&self, u: f32, y_up: f32, w: f32) -> u8 {
        let has_night = self.flags & FLAG_HAS_NIGHT != 0;
        if has_night && self.night[7] > 0.0 && y_up >= self.night[0] {
            return 248;
        }
        let storey = if has_night && self.night[10] > 0.0 { self.night[10] } else { 3.5 };
        let bay = if has_night && self.night[11] > 0.0 { self.night[11] } else { 3.0 };
        let floor = (y_up / storey).floor() as i32;
        let side = if u.abs() >= w.abs() {
            if u >= 0.0 { 0i32 } else { 1 }
        } else if w >= 0.0 {
            2
        } else {
            3
        };
        let along = if side < 2 { w } else { u };
        let bay_i = (along / bay).floor() as i32;
        let unit = |h: u32| (h >> 8) as f32 * (1.0 / 16_777_216.0);
        let hf = unit(crate::hash::hash3(self.id as i32, floor, 7, 11));
        let busy = if has_night && self.night[10] > 0.0 { 0.42 } else { 0.30 };
        let floor_share = (busy * (0.2 + 2.4 * hf * hf)).min(0.82);
        let run = ((bay_i as f32) / 6.0 + hf * 6.0).floor() as i32;
        let h_run = unit(crate::hash::hash3(self.id as i32 + side * 31, floor, run, 31));
        if h_run < 1.0 - floor_share {
            return 248;
        }
        let h_bay = unit(crate::hash::hash3(self.id as i32 + side * 77, floor, bay_i, 77));
        if h_bay < 0.14 {
            return 248;
        }
        let cold = unit(crate::hash::hash3(self.id as i32 + side * 19, floor, run, 5));
        if cold >= 0.92 {
            return 253;
        }
        249 + (((h_bay - 0.14) / 0.86) * 4.0).clamp(0.0, 3.0) as u8
    }

    /// The decks over a place, for cells coarser than 0.4 m: a coarse volume is sampled at its cells' middles, a deck is
    /// thinner than one, and a car ahead of the finer boxes drove over open water (#1972). `bridges::kind_at` has the
    /// same rule for the surveyed bridges.
    #[inline]
    fn coarse_roads(&self, u: f32, w: f32, step_dm: u16) -> [Option<f32>; MAX_DECK_STRIPS] {
        std::array::from_fn(|i| if step_dm > 4 && self.shapes.is_none() { self.decks.get(i).and_then(|d| d.height(u, w)) } else { None })
    }

    /// The road in the coarse cell whose middle is at `up`: one cell holds each deck, the one whose top is nearest it.
    /// It has the road's own kind, from the finest volume.
    #[inline]
    fn coarse_road(&self, roads: &[Option<f32>; MAX_DECK_STRIPS], u: f32, up: f32, w: f32, s_m: f32) -> Kind {
        // In whole 10 cm, where the middle of so coarse a cell always is: rounding must not leave a road between two cells.
        let dm = |y: f32| (y * 10.0 + 0.01).floor() as i32;
        let (mid, size) = (dm(up), dm(s_m));
        let Some(road) = roads.iter().flatten().find(|&&y| (0..size).contains(&(dm(y) - mid))) else { return 0 };
        let fine = self.volume_for_step_mode(1, false);
        (0..6).map(|i| road + 0.15 - i as f32 * 0.1).find_map(|y| fine.map(|v| v.sample_metres(u, y, w)).filter(|&k| k != 0)).unwrap_or(crate::kinds::kind(crate::kinds::ASPHALT, crate::kinds::grey(10)))
    }

    /// `axis` is which way `u` runs in the world's grid (`landmark_shapes::Plan`).
    #[inline]
    pub fn kind_at_world(&self, u: f32, up: f32, over_g: f32, w: f32, s_m: f32, axis: [f32; 2]) -> Kind {
        if let Some(house) = &self.house {
            return house.kind_at((u, w), up, s_m);
        }
        if let Some(shapes) = &self.shapes {
            let k = shapes.kind_at(&Plan { u, w, axis, ground: Some(ground_under(up, over_g)) }, up, s_m);
            if k != 0 {
                return k;
            }
        }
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
        match self.volume_for_step_mode(step_dm, false).map_or(0, |v| v.sample_metres(u, y, w)) {
            0 => self.coarse_road(&self.coarse_roads(u, w, step_dm), u, up, w, s_m),
            k => k,
        }
    }

    /// `kind_at_world` and `owns_world` for a column's cells, bottom up: `at(i)` is cell `i`'s middle over the foot and over
    /// the ground. Writes the kind of each cell `made` has as air, and answers a bit for each whose air the pack owns.
    /// The volumes are picked once and a brick is found once for the cells in it; `layers` keeps where each layer of
    /// bricks is from column to column.
    fn column_at_world(&self, layers: &mut [Layers; 2], (u, w): (f32, f32), axis: [f32; 2], s_m: f32, at: impl Fn(usize) -> (f32, f32), cells: std::ops::Range<usize>, made: &mut [Kind; 64]) -> u64 {
        if let Some(house) = &self.house {
            let mut own = [0; 64];
            house.column((u, w), at(0).0, s_m, cells.clone(), &mut own);
            let mut owned = 0u64;
            for i in cells {
                if made[i] == 0 {
                    made[i] = own[i];
                    let (up, over_g) = at(i);
                    owned |= u64::from(own[i] == 0 && self.owns_world(u, up, over_g, w)) << i;
                }
            }
            return owned;
        }
        let step_dm = ((s_m * 10.0).round() as u16).max(1);
        let [og_layers, foot_layers] = layers;
        let mut over = self.volume_for_step_mode(step_dm, true).map(|v| BrickColumn::new(v, og_layers, u, w));
        let mut foot = self.volume_for_step_mode(step_dm, false).map(|v| BrickColumn::new(v, foot_layers, u, w));
        let by_ground = self.flags & FLAG_OVER_GROUND_Y != 0;
        let owns_over = self.flags & FLAG_OWNS_OVER_GROUND != 0;
        let cell = if self.flags & FLAG_OWNS_ALL != 0 {
            Some(OwnsCell { mode: OWNS_ALL, a_dm: 0, b_dm: 0 })
        } else {
            self.owns_grid.as_ref().and_then(|g| g.sample_metres(u, w)).map(OwnsCell::unpack)
        };
        let roads = self.coarse_roads(u, w, step_dm);
        let mut owned = 0u64;
        let mut shaped = [0; 64];
        if let Some(shapes) = &self.shapes {
            let (up, over_g) = at(0);
            shapes.column(&Plan { u, w, axis, ground: Some(ground_under(up, over_g)) }, up, s_m, cells.clone(), &mut shaped);
        }
        for i in cells {
            if made[i] != 0 {
                continue;
            }
            let (up, over_g) = at(i);
            let y = if by_ground { over_g } else { up };
            let mut k = shaped[i];
            if k == 0 && over_g > 0.0 {
                k = over.as_mut().map_or(0, |v| v.at(over_g));
            }
            if k == 0 {
                k = foot.as_mut().map_or(0, |v| v.at(y));
            }
            if k == 0 {
                k = self.coarse_road(&roads, u, up, w, s_m);
            }
            made[i] = k;
            let held = if owns_over { over_g >= 0.0 && cell.is_some_and(|c| c.owns_y(y)) } else { cell.is_some_and(|c| c.owns_y(up)) };
            if k == 0 && held {
                owned |= 1 << i;
            }
        }
        owned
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
            | (u32::from(self.shapes.is_some()) << 4);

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
            vol.bricks.write_lnd1_bricks(&vol.pool, &mut out);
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
        if let Some(ref shapes) = self.shapes {
            shapes.encode(&mut out);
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

fn skip_rle_grid(bytes: &[u8], cursor: &mut usize, run_bytes: usize) -> Option<()> {
    let _u0_dm = rd_u32(bytes, cursor)?;
    let _w0_dm = rd_u32(bytes, cursor)?;
    let step_dm = rd_u32(bytes, cursor)? as i32;
    let nu = rd_u32(bytes, cursor)?;
    let nw = rd_u32(bytes, cursor)?;
    let runs = rd_u32(bytes, cursor)? as usize;
    let total = (nu as usize).checked_mul(nw as usize)?;
    if step_dm <= 0 || total > MAX_GRID_CELLS || runs > total.saturating_add(1) {
        return None;
    }
    let skip = runs.checked_mul(run_bytes)?;
    let end = cursor.checked_add(skip)?;
    if end > bytes.len() {
        return None;
    }
    *cursor = end;
    Some(())
}

fn decode_lnd1_at(bytes: &[u8], cursor: &mut usize) -> Option<LandmarkPack> {
    decode_lnd1_at_filtered(bytes, cursor, 1)
}

fn decode_lnd1_at_filtered(bytes: &[u8], cursor: &mut usize, min_step_dm: u16) -> Option<LandmarkPack> {
    let stub_only = min_step_dm == u16::MAX;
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

    let mut volumes = Vec::with_capacity(if stub_only { 0 } else { vol_n });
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
        let bricks_start = *cursor;
        let pool_start = bricks_start.checked_add(brick_bytes)?;
        let vol_end = pool_start.checked_add(pool_bytes)?;
        if vol_end > bytes.len() {
            return None;
        }
        let mut padded_end = vol_end;
        while padded_end % 4 != 0 {
            if padded_end >= bytes.len() {
                return None;
            }
            padded_end += 1;
        }
        if stub_only || step_dm < min_step_dm {
            *cursor = padded_end;
            continue;
        }
        // Pass 1: validate sort order + pool bounds, and compute exact compact bounds & counts with zero heap allocs.
        let mut scan = bricks_start;
        let mut prev_key: Option<u64> = None;
        let mut min_b = [i32::MAX; 3];
        let mut max_b = [i32::MIN; 3];
        let mut solid_n = 0usize;
        let mut other_n = 0usize;
        for _ in 0..brick_n {
            let key = rd_u64(bytes, &mut scan)?;
            if prev_key.is_some_and(|pk| key <= pk) {
                return None;
            }
            prev_key = Some(key);
            let occ_lo = rd_u32(bytes, &mut scan)?;
            let occ_hi = rd_u32(bytes, &mut scan)?;
            let attr_ref = rd_u32(bytes, &mut scan)?;
            let _mip_kind = rd_u32(bytes, &mut scan)?;
            let mode = attr_ref >> 30;
            let pool_off = (attr_ref & 0x3FFF_FFFF) as usize;
            let need = match mode {
                ATTR_MODE_UNIFORM => 0,
                ATTR_MODE_PALETTE4 => 12,
                ATTR_MODE_PALETTE16 => 32,
                _ => 64,
            };
            if need > 0 && pool_off.checked_add(need)? > pool_n {
                return None;
            }
            let [bx, by, bz] = unpack_brick_key(key);
            min_b[0] = min_b[0].min(bx);
            min_b[1] = min_b[1].min(by);
            min_b[2] = min_b[2].min(bz);
            max_b[0] = max_b[0].max(bx);
            max_b[1] = max_b[1].max(by);
            max_b[2] = max_b[2].max(bz);
            if mode == ATTR_MODE_UNIFORM && occ_lo == u32::MAX && occ_hi == u32::MAX {
                solid_n += 1;
            } else {
                other_n += 1;
            }
        }
        // Pass 2: decode directly into exact-sized compact SoA (or wide fallback) without double allocation.
        let fits_compact = brick_n == 0
            || (pool_n <= (COMPACT_POOL_OFFSET_MASK as usize)
                && max_b[0].checked_sub(min_b[0]).is_some_and(|d| d < REL_X_MAX)
                && max_b[1].checked_sub(min_b[1]).is_some_and(|d| d < REL_Y_MAX)
                && max_b[2].checked_sub(min_b[2]).is_some_and(|d| d < REL_Z_MAX));
        let bricks = if fits_compact {
            let origin = if brick_n == 0 { [0, 0, 0] } else { min_b };
            let mut solid_keys = Vec::with_capacity(solid_n);
            let mut solid_kinds = Vec::with_capacity(solid_n);
            let mut keys = Vec::with_capacity(other_n);
            let mut occ = Vec::with_capacity(other_n);
            let mut attr = Vec::with_capacity(other_n);
            for _ in 0..brick_n {
                let key = rd_u64(bytes, cursor)?;
                let occ_lo = rd_u32(bytes, cursor)?;
                let occ_hi = rd_u32(bytes, cursor)?;
                let attr_ref = rd_u32(bytes, cursor)?;
                let mip_kind = (rd_u32(bytes, cursor)? & 0xFFFF) as u16;
                let [bx, by, bz] = unpack_brick_key(key);
                let rel = pack_rel_key(bx, by, bz, origin)?;
                let mode = attr_ref >> 30;
                if mode == ATTR_MODE_UNIFORM && occ_lo == u32::MAX && occ_hi == u32::MAX {
                    solid_keys.push(rel);
                    solid_kinds.push(mip_kind);
                } else {
                    let packed_attr = if mode == ATTR_MODE_UNIFORM {
                        u32::from(mip_kind)
                    } else {
                        COMPACT_POOL_BIT | ((mode & 3) << 29) | (attr_ref & COMPACT_POOL_OFFSET_MASK)
                    };
                    keys.push(rel);
                    occ.push(u64::from(occ_lo) | (u64::from(occ_hi) << 32));
                    attr.push(packed_attr);
                }
            }
            BrickStorage::Compact { origin, solid_keys, solid_kinds, keys, occ, attr }
        } else {
            let mut wide = Vec::with_capacity(brick_n);
            for _ in 0..brick_n {
                let key = rd_u64(bytes, cursor)?;
                let occ_lo = rd_u32(bytes, cursor)?;
                let occ_hi = rd_u32(bytes, cursor)?;
                let attr_ref = rd_u32(bytes, cursor)?;
                let mip_kind = (rd_u32(bytes, cursor)? & 0xFFFF) as u16;
                wide.push(LandmarkBrick { key, occ_lo, occ_hi, attr_ref, mip_kind });
            }
            BrickStorage::Wide(wide)
        };
        let mut pool = Vec::with_capacity(pool_n);
        for _ in 0..pool_n {
            let s = bytes.get(*cursor..*cursor + 2)?;
            *cursor += 2;
            pool.push(u16::from_le_bytes([s[0], s[1]]));
        }
        *cursor = padded_end;
        volumes.push(LandmarkVolume { step_dm, over_ground, bricks, pool });
    }
    volumes.sort_by_key(|v| (v.over_ground, v.step_dm));

    let owns_grid = if sections & 1 != 0 {
        if stub_only { skip_rle_grid(bytes, cursor, 8)?; None } else { Some(decode_rle_u32_grid(bytes, cursor)?) }
    } else {
        None
    };
    let surface_grid = if sections & 2 != 0 {
        if stub_only { skip_rle_grid(bytes, cursor, 4)?; None } else { Some(decode_rle_u16_grid(bytes, cursor)?) }
    } else {
        None
    };
    let tread_grid = if sections & 4 != 0 {
        if stub_only { skip_rle_grid(bytes, cursor, 4)?; None } else { Some(decode_rle_i16_grid(bytes, cursor)?) }
    } else {
        None
    };
    let mask_grid = if sections & 8 != 0 {
        if stub_only { skip_rle_grid(bytes, cursor, 4)?; None } else { Some(decode_rle_u8_grid(bytes, cursor)?) }
    } else {
        None
    };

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
    let shapes = if sections & 16 != 0 { Some(LandmarkShapes::decode(bytes, cursor)?) } else { None };

    Some(LandmarkPack {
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
        shapes,
        house: None,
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
    decode_any_filtered(bytes, 1)
}

/// Decodes an `LND1` pack or `LNDB` bundle, keeping only volumes with `step_dm >= min_step_dm`.
/// Pass `u16::MAX` for metadata-only stubs (keeps `reach`, `night`, `decks`, `shapes`; skips volumes and dense grids).
pub fn decode_any_filtered(bytes: &[u8], min_step_dm: u16) -> Option<Vec<LandmarkPack>> {
    if bytes.len() < 8 {
        return None;
    }
    let magic = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    match magic {
        MAGIC_LND1 => {
            let mut cursor = 0usize;
            let pack = decode_lnd1_at_filtered(bytes, &mut cursor, min_step_dm)?;
            if cursor != bytes.len() {
                return None;
            }
            Some(vec![pack])
        }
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
                let mut inner = 0usize;
                let pack = decode_lnd1_at_filtered(slice, &mut inner, min_step_dm)?;
                if inner != slice.len() {
                    return None;
                }
                out.push(pack);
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
    loaded_min_step: HashMap<u32, u16>,
    faces: Vec<u32>,
    houses: crate::houses::store::HouseStore,
}

#[inline]
fn register_fittings(fittings: Vec<(crate::fittings::FittingKey, crate::fittings::PlacedFitting)>) {
    for (key, fitting) in fittings {
        crate::fittings::register_keyed(key, fitting);
    }
}

#[inline]
fn remove_fittings(spans: Vec<(u64, u32)>) {
    for (fkey, count) in spans {
        for n in 0..count {
            crate::fittings::remove_keyed((fkey, n));
        }
    }
}

#[inline]
fn sync_house_fittings(
    unloaded: Vec<(u64, u32)>,
    added: Vec<(crate::fittings::FittingKey, crate::fittings::PlacedFitting)>,
) {
    if !unloaded.is_empty() {
        remove_fittings(unloaded);
    }
    if !added.is_empty() {
        register_fittings(added);
    }
}

#[inline]
fn with_house<R>(id: u32, f: impl FnOnce(&House) -> R) -> Option<R> {
    let (res, unloaded, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let (res, added) = reg.houses.with_house(id, f)?;
        let unloaded = reg.houses.take_unloaded_fittings();
        Some((res, unloaded, added))
    })?;
    sync_house_fittings(unloaded, new_fittings);
    Some(res)
}

thread_local! {
    static REGISTRY: RefCell<Registry> = RefCell::new(Registry::default());
}

/// Loads one `LND1` pack or an `LNDB` bundle into this core's landmark registry.
/// Returns how many landmark packs were loaded, or `-1` on invalid bytes.
pub fn load(bytes: &[u8]) -> i32 {
    load_min_step(bytes, 1)
}

/// Loads one `LND1` pack or an `LNDB` bundle, filtering out volumes finer than `min_step_dm`.
/// Pass `u16::MAX` to register lightweight metadata stubs (`reach`, `night`, `decks`, `shapes`) without brick memory.
pub fn load_min_step(bytes: &[u8], min_step_dm: u16) -> i32 {
    let eff = min_step_dm.max(1);
    let Some(decoded) = decode_any_filtered(bytes, eff) else {
        return -1;
    };
    let n = decoded.len() as i32;
    REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        for p in decoded {
            reg.loaded_min_step.insert(p.id, eff);
            reg.packs.insert(p.id, p);
        }
    });
    // What the Bay told of the cells a landmark stands in is told again (`bay::kind_single`'s kept cells, #1924).
    crate::bay::bump_public_gen();
    n
}

/// Returns the finest `min_step_dm` loaded for `id` (`1` = full, `u16::MAX` = stub only), or `None` if absent.
pub fn loaded_min_step(id: u32) -> Option<u16> {
    REGISTRY.with(|r| r.borrow().loaded_min_step.get(&id).copied())
}

/// Drops heavy voxel volumes and 2D overlay grids from a loaded landmark while preserving its lightweight
/// metadata stub (`id`, `flags`, `reach`, `night`, `decks`, `shapes`) so hero bounds stay registered and
/// freed Wasm heap is immediately reused when visiting another landmark (#2509).
pub fn evict_volumes(id: u32) -> i32 {
    let evicted = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let Some(p) = reg.packs.get_mut(&id) else {
            return false;
        };
        let had = !p.volumes.is_empty()
            || p.owns_grid.is_some()
            || p.surface_grid.is_some()
            || p.tread_grid.is_some()
            || p.mask_grid.is_some();
        p.volumes.clear();
        p.volumes.shrink_to_fit();
        p.owns_grid = None;
        p.surface_grid = None;
        p.tread_grid = None;
        p.mask_grid = None;
        reg.loaded_min_step.insert(id, u16::MAX);
        had
    });
    if evicted {
        crate::bay::bump_public_gen();
    }
    i32::from(evicted)
}

/// Drops one streamed landmark pack by ID. Returns 1 if removed, 0 if not loaded.
pub fn drop_pack(id: u32) -> i32 {
    let dropped = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        reg.loaded_min_step.remove(&id);
        reg.packs.remove(&id).is_some()
    });
    if dropped {
        crate::bay::bump_public_gen();
    }
    i32::from(dropped)
}

/// Clears all loaded landmark packs, on-demand house records/cache, and face output scratch.
pub fn clear() {
    let old_fittings = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        reg.packs.clear();
        reg.loaded_min_step.clear();
        reg.faces.clear();
        reg.houses.clear()
    });
    if !old_fittings.is_empty() {
        remove_fittings(old_fittings);
    }
}

pub fn count() -> usize {
    REGISTRY.with(|r| {
        let reg = r.borrow();
        reg.packs.len() + reg.houses.len()
    })
}

pub fn house_count() -> usize {
    REGISTRY.with(|r| r.borrow().houses.len())
}

pub fn house_lot_sig() -> u64 {
    REGISTRY.with(|r| r.borrow().houses.lot_sig())
}

pub fn set_house_budget(bytes: usize) {
    let unloaded = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        reg.houses.set_budget(bytes);
        reg.houses.take_unloaded_fittings()
    });
    if !unloaded.is_empty() {
        remove_fittings(unloaded);
    }
}

pub fn house_budget_bytes() -> usize {
    REGISTRY.with(|r| r.borrow().houses.budget_bytes())
}

pub fn house_cache_bytes() -> usize {
    REGISTRY.with(|r| r.borrow().houses.cache_heap_bytes())
}

pub fn house_records_bytes() -> usize {
    REGISTRY.with(|r| r.borrow().houses.records_heap_bytes())
}

pub fn house_built_count() -> usize {
    REGISTRY.with(|r| r.borrow().houses.built_count())
}

pub fn house_total_builds() -> usize {
    REGISTRY.with(|r| r.borrow().houses.total_builds())
}

pub fn house_build_failures() -> usize {
    REGISTRY.with(|r| r.borrow().houses.failed_builds())
}

pub fn ensure_house_fittings(id: u32) {
    if id < HOUSES {
        return;
    }
    let (unloaded, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let added = reg.houses.ensure_fittings(id);
        let unloaded = reg.houses.take_unloaded_fittings();
        (unloaded, added)
    });
    sync_house_fittings(unloaded, new_fittings);
}

pub fn heap_bytes() -> usize {
    REGISTRY.with(|r| {
        let reg = r.borrow();
        reg.packs.values().map(LandmarkPack::heap_bytes).sum::<usize>()
            + reg.faces.capacity() * 4
            + reg.houses.total_heap_bytes()
    })
}

pub fn reach(id: u32) -> Option<[f32; 6]> {
    if id >= HOUSES {
        return REGISTRY.with(|r| r.borrow().houses.reach(id));
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).map(|p| p.reach))
}

/// Fetches `reach` for a batch of landmark/house IDs under a single `REGISTRY` borrow.
pub(crate) fn reaches_into(ids: impl Iterator<Item = u32>, out: &mut Vec<Option<[f32; 6]>>) {
    out.clear();
    REGISTRY.with(|r| {
        let reg = r.borrow();
        for id in ids {
            let reach = if id >= HOUSES {
                reg.houses.reach(id)
            } else {
                reg.packs.get(&id).map(|p| p.reach)
            };
            out.push(reach);
        }
    });
}

/// Runs `f(&house, uses_general_plan)` once for a whole building under a single `REGISTRY` borrow and SLRU touch.
/// Non-generic (`dyn FnMut`) so all sector phases share one `HouseStore::with_house` monomorphization.
pub(crate) fn with_house_sector(id: u32, f: &mut dyn FnMut(&House, bool)) -> bool {
    let Some((unloaded, new_fittings)) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let general = reg.houses.uses_general_plan(id);
        let ((), added) = reg.houses.with_house(id, |h| f(h, general))?;
        let unloaded = reg.houses.take_unloaded_fittings();
        Some((unloaded, added))
    }) else {
        return false;
    };
    sync_house_fittings(unloaded, new_fittings);
    true
}

/// Computes pane coats for one column of an already-borrowed `House` (matching `landmarks::coats`).
pub(crate) fn house_coats_for(house: &House, general: bool, (u, w): (f32, f32), axis: [f32; 2], s_m: f32, up: f32) -> [u16; 64] {
    let mut out = [0; 64];
    if !general || house.glass == 0 {
        return out;
    }
    let mut told = [None; 64];
    house.coats((u, w), up, s_m, &mut told);
    for (row, (coat, told)) in out.iter_mut().zip(told).enumerate() {
        let clear = up + row as f32 * s_m < f32::from(house.glass_from) / crate::houses::Q;
        *coat = told.map_or(if clear { 0 } else { u16::from(house.glass) }, |(tint, [a, o])| {
            crate::scratch::coat(if clear { 0 } else { tint }, [a * axis[0] - o * axis[1], a * axis[1] + o * axis[0]])
        });
    }
    out
}

/// Evaluates whether landmark or house `id` actually stands over column `(u, w)` at cell size `s_m`.
/// Returns priority `3` (authored landmark or solid house geometry), `2` (house lot interior / fine trim),
/// `1` (street clearing only), or `0` (outside actual reach / nothing at this column).
pub(crate) fn column_presence(id: u32, u: f32, w: f32, s_m: f32) -> u8 {
    if id < HOUSES {
        return REGISTRY.with(|r| {
            let reg = r.borrow();
            let Some(p) = reg.packs.get(&id) else { return 0 };
            let r = p.reach;
            if u >= r[0] && u < r[3] && w >= r[2] && w < r[5] { 3 } else { 0 }
        });
    }
    let (tier, unloaded, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let (tier, added) = reg.houses.column_presence(id, u, w, s_m);
        let unloaded = reg.houses.take_unloaded_fittings();
        (tier, unloaded, added)
    });
    sync_house_fittings(unloaded, new_fittings);
    tier
}

pub(crate) fn replacement(id: u32, x: i32, z: i32) -> Option<[i32; 4]> {
    if id >= HOUSES {
        return None;
    }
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

pub fn night(id: u32) -> Option<[f32; 12]> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .and_then(|p| (p.flags & FLAG_HAS_NIGHT != 0).then_some(p.night))
    })
}

/// `LandmarkShapes::lights` of a loaded pack, one at a time. None past the last, and where a landmark has none.
pub fn light(id: u32, which: usize) -> Option<f32> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.shapes.as_ref()).and_then(|s| s.lights().get(which).copied()))
}

pub fn owns(id: u32, u: f32, y: f32, w: f32) -> bool {
    if id >= HOUSES {
        return false;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).is_some_and(|p| p.owns(u, y, w)))
}

pub fn owns_world(id: u32, u: f32, up: f32, over_g: f32, w: f32) -> bool {
    if id >= HOUSES {
        return over_g >= 0.0 && REGISTRY.with(|r| r.borrow().houses.in_lot(id, u, w));
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).is_some_and(|p| p.owns_world(u, up, over_g, w)))
}

pub fn surface_at(id: u32, u: f32, w: f32) -> Option<Kind> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.surface_at(u, w)))
}

pub fn surface_at_world(id: u32, u: f32, w: f32, ground_m: f32) -> Option<Kind> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.surface_at_world(u, w, ground_m)))
}

pub fn tread_at(id: u32, u: f32, w: f32) -> Option<f32> {
    if id >= HOUSES {
        if !REGISTRY.with(|r| r.borrow().houses.in_lot(id, u, w)) {
            return None;
        }
        return with_house(id, |h| h.dug(u, w)).flatten();
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.tread_at(u, w)))
}

pub fn apron_cap_at(id: u32, u: f32, w: f32) -> Option<f32> {
    if id < HOUSES {
        return None;
    }
    if !REGISTRY.with(|r| r.borrow().houses.may_have_apron(id, u, w)) {
        return None;
    }
    with_house(id, |h| h.apron_cap(u, w)).flatten()
}

pub fn erases_tree(id: u32, u: f32, w: f32) -> bool {
    if id >= HOUSES {
        return REGISTRY.with(|r| r.borrow().houses.in_lot(id, u, w));
    }
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .is_some_and(|p| p.mask_at(u, w) & MASK_ERASE_TREE_STEM != 0)
    })
}

pub fn erases_tree_return(id: u32, u: f32, w: f32) -> bool {
    if id >= HOUSES {
        return REGISTRY.with(|r| r.borrow().houses.in_lot(id, u, w));
    }
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .is_some_and(|p| p.mask_at(u, w) & MASK_ERASE_TREE_RETURN != 0)
    })
}

pub fn draped_road(id: u32, u: f32, w: f32, ground_m: f32) -> bool {
    if id >= HOUSES {
        return false;
    }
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
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.bridge_deck_m(u, w, layer)))
}

/// How high the roadway a landmark carries is at a place, over its foot, where its cells are the roadway's own to the
/// nearest cell: a wheel then rolls on this and not on their steps (`bay::road`), as the page draws it
/// (`page/march/span.ts`): off the very line those cells were made by, as wide as its strip starts out. None where it has
/// none, or was baked in cells of its own.
pub fn deck_top_m(id: u32, u: f32, w: f32) -> Option<f32> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| {
        let registry = r.borrow();
        let pack = registry.packs.get(&id)?;
        let [top, off] = pack.shapes.as_ref()?.road_at(u, w)?;
        (off.abs() <= pack.decks.first()?.knots.first()?.half_w).then_some(top)
    })
}

/// How high a landmark's upper deck is over its foot at a place, or up to `beside` metres past its edges, and how far
/// past one that is.
pub fn deck_beside(id: u32, u: f32, w: f32, beside: f32) -> Option<(f32, f32)> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.decks.iter().find_map(|d| d.height_beside(u, w, beside))))
}

/// `LandmarkShapes::line` of a loaded pack: where the middle of its roadway is across it at `u`, and how high.
pub fn line(id: u32, u: f32) -> Option<[f32; 2]> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.shapes.as_ref()).and_then(|s| s.line(u)))
}

/// `LandmarkShapes::line_ends` of a loaded pack.
pub fn line_ends(id: u32) -> Option<[f32; 2]> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.shapes.as_ref()).and_then(LandmarkShapes::line_ends))
}

/// `LandmarkShapes::mark` of a loaded pack: the `i`th line painted on its roadway.
pub fn mark(id: u32, i: usize) -> Option<[f32; 7]> {
    if id >= HOUSES {
        return None;
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).and_then(|p| p.shapes.as_ref()).and_then(|s| s.mark(i)))
}

/// `LandmarkShapes::lamp` of a loaded pack; of a whole building, the lamps of its rooms, the last number 2 and up to 1 more
/// for how warm, and 2 more than that for one that is out of an evening.
pub fn lamp(id: u32, i: usize) -> Option<[f32; 4]> {
    if id >= HOUSES {
        let (res, unloaded, new_fittings) = REGISTRY.with(|r| {
            let mut reg = r.borrow_mut();
            let (res, added) = reg.houses.lamp(id, i);
            let unloaded = reg.houses.take_unloaded_fittings();
            (res, unloaded, added)
        });
        sync_house_fittings(unloaded, new_fittings);
        return res;
    }
    REGISTRY.with(|r| {
        let registry = r.borrow();
        let pack = registry.packs.get(&id)?;
        pack.shapes.as_ref().and_then(|s| s.lamp(i))
    })
}

/// `LandmarkShapes::quartered_within` of a loaded pack: which of its shapes `quarters` has to be asked about within `reach`
/// metres of (u, w), between the heights `rows` over its foot.
pub fn quartered_within(id: u32, (u, w): (f32, f32), axis: [f32; 2], reach: f32, rows: [f32; 2], s_m: f32, out: &mut Vec<u16>) {
    out.clear();
    if id >= HOUSES {
        if with_house(id, |house| house.fine_within((u, w), reach, rows, s_m)).unwrap_or(false) {
            out.push(0);
        }
        return;
    }
    REGISTRY.with(|r| {
        let registry = r.borrow();
        let Some(pack) = registry.packs.get(&id) else { return };
        if let Some(shapes) = &pack.shapes {
            shapes.quartered_within(&Plan { u, w, axis, ground: None }, reach, rows, s_m, out);
        }
    });
}

/// `LandmarkShapes::quarters` of a loaded pack: what its shapes make of the quarter cells of a column `s_m` wide, `up` and
/// `over_g` its lowest cell's lower side over the foot and over the ground, and a bit for each whole cell to take from it.
/// None where the pack has no shapes there.
pub fn quarters(id: u32, some: &[u16], (u, w): (f32, f32), axis: [f32; 2], s_m: f32, (up, over_g): (f32, f32), near: &mut Vec<u16>, out: &mut [[Kind; 256]; 16]) -> u64 {
    if id >= HOUSES {
        return with_house(id, |house| house.quarters((u, w), axis, up, s_m, near, out)).unwrap_or(0);
    }
    REGISTRY.with(|r| {
        let registry = r.borrow();
        let Some(pack) = registry.packs.get(&id) else { return 0 };
        let held = pack.shapes.as_ref().map_or(0..0, |s| s.quarters(some, &Plan { u, w, axis, ground: Some(ground_under(up, over_g)) }, up, s_m, near, out));
        let (from, to) = (held.start / 4, held.end.div_ceil(4).min(64));
        if from < to { (u64::MAX >> (64 - (to - from))) << from } else { 0 }
    })
}

/// Stands whole buildings in the world in the place of those it had, keeping records resident without building them
/// until queried. Answers where each one's frame is: its id, the cell its corner is in, its foot, and how its front
/// is turned, millionths of a radian.
pub fn raise(sites: &[crate::houses::Site]) -> Vec<(u32, [i32; 2], i32, i32)> {
    raise_with_fitted(sites, None)
}

/// The optional house is already built for the unique matching site in this slice (`HSU1`), along with its shop uses
/// so eviction and rebuild remain identical.
pub(crate) fn raise_with_fitted(
    sites: &[crate::houses::Site],
    fitted: Option<(usize, [crate::houses::ShopUse; 3], crate::houses::House)>,
) -> Vec<(u32, [i32; 2], i32, i32)> {
    let (stood, old_fittings, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        reg.packs.retain(|id, _| *id < HOUSES);
        reg.houses.raise(sites, fitted)
    });
    if !old_fittings.is_empty() {
        remove_fittings(old_fittings);
    }
    if !new_fittings.is_empty() {
        register_fittings(new_fittings);
    }
    stood
}

/// Installs validated raw house bytes directly without decoding `Site`s or allocating per-house metadata (#2580).
pub(crate) fn raise_raw(
    raw: crate::houses::store::RawHouses,
    fitted: Option<(usize, [crate::houses::ShopUse; 3], crate::houses::House)>,
) {
    let (old_fittings, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        reg.packs.retain(|id, _| *id < HOUSES);
        reg.houses.raise_raw(raw, fitted)
    });
    if !old_fittings.is_empty() {
        remove_fittings(old_fittings);
    }
    if !new_fittings.is_empty() {
        register_fittings(new_fittings);
    }
}

/// Foot and turn of whole building `id` directly from its raw record, matching `bay::stand`.
pub(crate) fn house_stand(id: u32) -> Option<[f64; 4]> {
    REGISTRY.with_borrow(|reg| reg.houses.stand(id))
}

/// `id` of the `pos`th whole building in ascending key placement order.
pub(crate) fn house_ordered_id(pos: usize) -> Option<u32> {
    REGISTRY.with_borrow(|reg| reg.houses.ordered_id(pos))
}

/// `(id, foot)` of the `pos`th whole building in ascending key placement order.
pub(crate) fn house_ordered_id_and_foot(pos: usize) -> Option<(u32, i32)> {
    REGISTRY.with_borrow(|reg| reg.houses.ordered_id_and_foot(pos))
}

/// Visits `(order_pos, fast_world_aabb)` for all houses in placement order under a single `REGISTRY` borrow.
pub(crate) fn for_each_house_fast_aabb_in_order(f: impl FnMut(usize, [i32; 4])) {
    REGISTRY.with_borrow(|reg| reg.houses.for_each_fast_world_aabb_in_order(f));
}

/// Exact `(sort, at, along, low, high)` hero geometry of the `pos`th house in placement order.
#[cfg(test)]
pub(crate) fn house_exact_hero_by_order(pos: usize) -> Option<(u32, [i32; 3], [f32; 2], [i32; 2], [i32; 2])> {
    REGISTRY.with_borrow(|reg| reg.houses.exact_hero_by_order(pos))
}

/// Exact hero geometry of the `pos`th house ONLY if it overlaps `[x0..=x1] × [z0..=z1]` (cache-first, single borrow).
pub(crate) fn house_hero_in_box_by_order(
    pos: usize,
    x0: i32,
    z0: i32,
    x1: i32,
    z1: i32,
) -> Option<(u32, [i32; 3], [f32; 2], [i32; 2], [i32; 2])> {
    REGISTRY.with_borrow(|reg| reg.houses.hero_in_box_by_order(pos, x0, z0, x1, z1))
}

/// Decodes a `Site` on demand for `id` (tests verifying on-demand parity with full decoding).
#[cfg(test)]
pub(crate) fn decode_house_site(id: u32) -> Option<crate::houses::Site> {
    REGISTRY.with_borrow(|reg| reg.houses.decode_site(id))
}

/// Whether a whole building stands in the world instead of the surveyed outline of these bounds (`houses::record::key`).
pub(crate) fn built_over(key: u64) -> bool {
    REGISTRY.with(|r| r.borrow().houses.built_over(key))
}

/// Survey identity and the sides, independent of furniture and shop use.
pub(crate) fn survey_lot(id: u32) -> Option<(u64, Vec<crate::houses::record::LotLine>)> {
    REGISTRY.with_borrow(|reg| reg.houses.survey_lot(id))
}

/// Match hero placement on both tile load and refresh. IDs preserve file order among sibling wings.
pub(crate) fn lot_lines() -> Vec<Vec<crate::houses::record::LotLine>> {
    REGISTRY.with_borrow(|reg| reg.houses.lot_lines())
}

/// Lot lines for specific house IDs (already in hero placement order), without building any house.
pub(crate) fn lot_lines_for_ids(ids: &[u32]) -> Vec<Vec<crate::houses::record::LotLine>> {
    REGISTRY.with_borrow(|reg| reg.houses.lot_lines_for_ids(ids))
}

/// Streams lot lines for coarse-tile candidates where `want(aabb)` is true, reusing one buffer under one borrow.
pub(crate) fn for_each_house_lot_lines_filtered(
    candidates: &[(u32, [i32; 4])],
    want: impl FnMut([i32; 4]) -> bool,
    visit: impl FnMut(&[crate::houses::record::LotLine]),
) {
    REGISTRY.with_borrow(|reg| reg.houses.for_each_lot_lines_filtered(candidates, want, visit));
}

/// Streams outer wall and pitched roof planes for `ids` directly from raw house records without building any house (#2580).
pub(crate) fn for_each_house_far_walls(
    ids: &[u32],
    field_corner: [i32; 2],
    min_len: f32,
    emit: impl FnMut(crate::houses::FarWall),
) {
    REGISTRY.with_borrow(|reg| reg.houses.for_each_far_walls(ids, field_corner, min_len, emit));
}

/// Whether a landmark's or whole building's panes are coated at all.
pub fn is_coated(id: u32) -> bool {
    if id < HOUSES {
        return REGISTRY.with(|r| r.borrow().packs.get(&id).is_some_and(|p| p.flags & FLAG_COATED_GLASS != 0));
    }
    let (res, unloaded, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let (res, added) = reg.houses.is_coated(id);
        let unloaded = reg.houses.take_unloaded_fittings();
        (res, unloaded, added)
    });
    sync_house_fittings(unloaded, new_fittings);
    res
}

/// For a coated authored landmark (`FLAG_COATED_GLASS`), computes `(cy, room_kind, coat)` for each row in `rows`
/// whose cell in `hero_made` is coloured glass (`GLASS` with palette colour `1..=241`).
pub fn coat_landmark_column(
    id: u32,
    (u, w): (f32, f32),
    axis: [f32; 2],
    s_m: f32,
    (up0, over_g0): (f32, f32),
    rows: std::ops::Range<usize>,
    hero_made: &[Kind; 64],
    out: &mut Vec<(usize, Kind, u16)>,
) {
    out.clear();
    if id >= HOUSES {
        return;
    }
    if !rows.clone().any(|cy| {
        let k = hero_made[cy];
        crate::kinds::material(k) == crate::kinds::GLASS && (1..242).contains(&(k >> 8))
    }) {
        return;
    }
    REGISTRY.with(|r| {
        let reg = r.borrow();
        let Some(pack) = reg.packs.get(&id) else {
            return;
        };
        if pack.flags & FLAG_COATED_GLASS == 0 {
            return;
        }
        let step_dm = ((s_m * 10.0).round() as u16).max(1);
        let by_ground = pack.flags & FLAG_OVER_GROUND_Y != 0;
        let vol = pack
            .volume_for_step_mode(step_dm, by_ground)
            .or_else(|| pack.volume_for_step(step_dm));
        let inv = vol.map_or(1.0, |v| 10.0 / f32::from(v.step_dm.max(1)));
        let vu = (u * inv).floor() as i32;
        let vw = (w * inv).floor() as i32;
        let mut cached_vy = i32::MIN;
        let mut cached_world_n = [0.0f32; 2];
        for cy in rows {
            let k = hero_made[cy];
            if crate::kinds::material(k) != crate::kinds::GLASS {
                continue;
            }
            let tint = (k >> 8) as u8;
            if !(1..242).contains(&tint) {
                continue;
            }
            let y_up = up0 + (cy as f32 + 0.5) * s_m;
            let y_sample = if by_ground { over_g0 + (cy as f32 + 0.5) * s_m } else { y_up };
            let world_n = if let Some(v) = vol {
                let vy = (y_sample * inv).floor() as i32;
                if vy != cached_vy {
                    cached_vy = vy;
                    let [nu, nw] = v.wall_normal(vu, vy, vw);
                    cached_world_n = [nu * axis[0] - nw * axis[1], nu * axis[1] + nw * axis[0]];
                }
                cached_world_n
            } else {
                [0.0, 0.0]
            };
            let coat = if world_n[0] * world_n[0] + world_n[1] * world_n[1] > 1e-6 {
                crate::scratch::coat(tint, world_n)
            } else {
                u16::from(tint)
            };
            let room_ci = pack.coated_room_ci(u, y_up, w);
            let new_k = (k & 0xff) | (u16::from(room_ci) << 8);
            out.push((cy, new_k, coat));
        }
    });
}

/// The coat (`scratch::coat`) of the panes in each row of a column of cells, `s_m` wide and `up` metres over the foot at its
/// lowest side. The clear glass of a shop or a lobby has no tint, and is told its wall alone. `axis` is which way `u` runs in the world.
pub fn coats(id: u32, (u, w): (f32, f32), axis: [f32; 2], s_m: f32, up: f32) -> [u16; 64] {
    let mut out = [0; 64];
    if id < HOUSES {
        REGISTRY.with(|r| {
            let reg = r.borrow();
            let Some(pack) = reg.packs.get(&id) else { return };
            if pack.flags & FLAG_COATED_GLASS == 0 {
                return;
            }
            let step_dm = ((s_m * 10.0).round() as u16).max(1);
            let Some(vol) = pack.volume_for_step(step_dm) else { return };
            let inv = 10.0 / f32::from(vol.step_dm.max(1));
            let vu = (u * inv).floor() as i32;
            let vw = (w * inv).floor() as i32;
            let mut cached_vy = i32::MIN;
            let mut cached_world_n = [0.0f32; 2];
            for (row, slot) in out.iter_mut().enumerate() {
                let y = up + (row as f32 + 0.5) * s_m;
                let vy = (y * inv).floor() as i32;
                let k = vol.sample_voxel(vu, vy, vw);
                if crate::kinds::material(k) != crate::kinds::GLASS {
                    continue;
                }
                let tint = (k >> 8) as u8;
                if !(1..242).contains(&tint) {
                    continue;
                }
                if vy != cached_vy {
                    cached_vy = vy;
                    let [nu, nw] = vol.wall_normal(vu, vy, vw);
                    cached_world_n = [nu * axis[0] - nw * axis[1], nu * axis[1] + nw * axis[0]];
                }
                *slot = if cached_world_n[0] * cached_world_n[0] + cached_world_n[1] * cached_world_n[1] > 1e-6 {
                    crate::scratch::coat(tint, cached_world_n)
                } else {
                    u16::from(tint)
                };
            }
        });
        return out;
    }
    if !REGISTRY.with(|r| r.borrow().houses.uses_general_plan(id)) {
        return out;
    }
    with_house(id, |house| {
        if house.glass == 0 {
            return;
        }
        let mut told = [None; 64];
        house.coats((u, w), up, s_m, &mut told);
        for (row, (coat, told)) in out.iter_mut().zip(told).enumerate() {
            let clear = up + row as f32 * s_m < f32::from(house.glass_from) / crate::houses::Q;
            *coat = told.map_or(if clear { 0 } else { u16::from(house.glass) }, |(tint, [a, o])| {
                crate::scratch::coat(if clear { 0 } else { tint }, [a * axis[0] - o * axis[1], a * axis[1] + o * axis[0]])
            });
        }
    });
    out
}

/// Its garage doors, by their sills, in the house's final frame, wing flips and all. May build the house on demand.
pub(crate) fn garage_sills(id: u32, mut tell: impl FnMut([f32; 2], crate::houses::GarageSill)) {
    if id < HOUSES {
        return;
    }
    let (told, unloaded, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let (told, added) = reg.houses.garage_sills(id);
        let unloaded = reg.houses.take_unloaded_fittings();
        (told, unloaded, added)
    });
    sync_house_fittings(unloaded, new_fittings);
    if let Some((origin, sills)) = told {
        for sill in sills {
            tell(origin, sill);
        }
    }
}

/// How wide and deep a whole building's lot is, cells (answered from the record without building).
pub fn house_lot(id: u32) -> Option<[f64; 2]> {
    REGISTRY.with(|r| r.borrow().houses.lot(id))
}

/// Whether a whole building's street floor is let to the shops the city's directory has there (`House::let_out`),
/// answered from the record without building.
pub fn house_let_out(id: u32) -> bool {
    REGISTRY.with(|r| r.borrow().houses.let_out(id))
}

/// The `k`th shop front of a whole building, all metres in the landmark's own frame: the middle of it in plan, which way it
/// looks, how wide it is, its floor over the foot, and where the board with its name hangs (NaN: it has none). May build the
/// house on demand.
pub fn house_front(id: u32, k: usize) -> Option<[f32; 9]> {
    if id < HOUSES {
        return None;
    }
    let (res, unloaded, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let (res, added) = reg.houses.house_front(id, k);
        let unloaded = reg.houses.take_unloaded_fittings();
        (res, unloaded, added)
    });
    sync_house_fittings(unloaded, new_fittings);
    res
}

/// Whether the place is pavement now that a whole building stands on its own lot, and not where the survey had it.
pub fn paves(id: u32, u: f32, w: f32) -> bool {
    if id < HOUSES {
        return false;
    }
    let (paved, unloaded, new_fittings) = REGISTRY.with(|r| {
        let mut reg = r.borrow_mut();
        let (paved, added) = reg.houses.paves(id, u, w);
        (paved, reg.houses.take_unloaded_fittings(), added)
    });
    sync_house_fittings(unloaded, new_fittings);
    paved
}

/// Tells each face of a whole building's walls: from and to in plan, which way it faces and its heights, all metres in the
/// landmark's own frame, whether it looks into a room, and the paint of the house's boards (`House::boards`).
/// Releases the `REGISTRY` borrow before invoking `tell` so callbacks may call `landmarks::reach` etc.
pub fn house_faces(id: u32, mut tell: impl FnMut([f32; 2], [f32; 2], [f32; 2], [f32; 2], bool, u8)) {
    const M: f32 = 1.0 / crate::houses::Q;
    let Some(faces) = with_house(id, |house| {
        let [u, w] = house.origin;
        house
            .faces
            .iter()
            .map(|f| ([f.from[0] * M + u, f.from[1] * M + w], [f.to[0] * M + u, f.to[1] * M + w], f.n, f.y.map(|y| y * M), f.indoors, house.boards))
            .collect::<Vec<_>>()
    }) else {
        return;
    };
    for (from, to, n, y, indoors, boards) in faces {
        tell(from, to, n, y, indoors, boards);
    }
}

/// `House::light_built` of a whole building: 0 for every other landmark.
pub fn light_built(id: u32, at: (f32, f32), up: f32) -> Kind {
    if id < HOUSES {
        return 0;
    }
    with_house(id, |h| h.light_built(at, up)).unwrap_or(0)
}

/// Asks a whole building for its furniture (`House::piece_at` and on).
pub(crate) fn furnished<R>(id: u32, ask: impl FnOnce(&crate::houses::House) -> R) -> Option<R> {
    if id < HOUSES { None } else { with_house(id, ask) }
}

/// `House::grids` of a whole building, each with the paint of the house's boards (`House::boards`).
/// Releases the `REGISTRY` borrow before invoking `tell` so callbacks may call `landmarks::*`.
pub fn house_grids(id: u32, mut tell: impl FnMut(crate::houses::Lattice, u8)) {
    let Some((grids, boards)) = with_house(id, |house| (house.grids().collect::<Vec<_>>(), house.boards)) else {
        return;
    };
    for grid in grids {
        tell(grid, boards);
    }
}

pub fn kind_at_world(id: u32, u: f32, up: f32, over_g: f32, w: f32, s_m: f32, axis: [f32; 2]) -> Kind {
    if id >= HOUSES {
        let pad = s_m + 0.1;
        let inside = REGISTRY.with(|r| {
            r.borrow().houses.reach(id).is_some_and(|b| {
                u >= b[0] - pad
                    && u <= b[3] + pad
                    && up >= b[1] - pad
                    && up <= b[4] + pad
                    && w >= b[2] - pad
                    && w <= b[5] + pad
            })
        });
        if !inside {
            return 0;
        }
        return with_house(id, |h| h.kind_at((u, w), up, s_m)).unwrap_or(0);
    }
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .map_or(0, |p| p.kind_at_world(u, up, over_g, w, s_m, axis))
    })
}

/// Non-building `kind_at_world` for distant (> 20 m) sky-cover and acoustic rays: uses built house geometry
/// when cached, or falls back to the raw lot footprint & roof envelope without triggering `House::build` (#2855).
pub fn kind_at_world_no_build(id: u32, u: f32, up: f32, over_g: f32, w: f32, s_m: f32, axis: [f32; 2]) -> Kind {
    if id >= HOUSES {
        return REGISTRY.with(|r| r.borrow().houses.kind_at_no_build(id, u, up, w, s_m));
    }
    REGISTRY.with(|r| {
        r.borrow()
            .packs
            .get(&id)
            .map_or(0, |p| p.kind_at_world(u, up, over_g, w, s_m, axis))
    })
}

/// `LandmarkPack::column_at_world` of a loaded pack. A sector on the Bay Bridge took 23 ms with each of its 262,144 cells
/// looking up the pack and searching its bricks, where one beside the bridge took 2: at 90 mph the road ahead never came,
/// and every coarser box waited behind it (#1972).
pub fn column_at_world(id: u32, layers: &mut [Layers; 2], place: (f32, f32), axis: [f32; 2], s_m: f32, at: impl Fn(usize) -> (f32, f32), cells: std::ops::Range<usize>, made: &mut [Kind; 64]) -> u64 {
    // Evaluate `at` outside the `REGISTRY` borrow so callbacks can never panic on re-entrant reads.
    let mut ats = [(0.0f32, 0.0f32); 64];
    ats[0] = at(0);
    for i in cells.clone() {
        if i < ats.len() {
            ats[i] = at(i);
        }
    }
    if id >= HOUSES {
        return with_house(id, |house| {
            let (u, w) = place;
            let mut own = [0; 64];
            house.column((u, w), ats[0].0, s_m, cells.clone(), &mut own);
            let in_lot = house.in_lot(u, w);
            let mut owned = 0u64;
            for i in cells {
                if made[i] == 0 {
                    made[i] = own[i];
                    let (_, over_g) = ats[i];
                    owned |= u64::from(own[i] == 0 && over_g >= 0.0 && in_lot) << i;
                }
            }
            owned
        })
        .unwrap_or(0);
    }
    REGISTRY.with(|r| r.borrow().packs.get(&id).map_or(0, |p| p.column_at_world(layers, place, axis, s_m, |i| ats[i], cells, made)))
}

/// What ground a landmark lays is made of where it does not say, as the world has it (`bay::query`).
pub const LAID: Kind = crate::kinds::kind(crate::kinds::CONCRETE, crate::kinds::colour(2, 7));

/// The cells of a whole building's block for `faces`: a wall in one colour however its bricks have worn, and glass by its coat.
#[cfg(feature = "offline-tools")]
fn house_cells(house: &House, s: f32, from: [i32; 3], [gu, gy, gw]: [usize; 3], grid: &mut [Kind]) {
    let mut column = [0; 64];
    let mut coats = [None; 64];
    let glass_from = f32::from(house.glass_from) / crate::houses::Q;
    for iw in 0..gw {
        let w = (from[2] + iw as i32 - 1) as f32 * s + s * 0.5;
        for iu in 0..gu {
            let u = (from[0] + iu as i32 - 1) as f32 * s + s * 0.5;
            for low in (0..gy).step_by(64) {
                let rows = (gy - low).min(64);
                column.fill(0);
                let mid = (from[1] + low as i32 - 1) as f32 * s + s * 0.5;
                house.column((u, w), mid, s, 0..rows, &mut column);
                let has_glass = column[..rows].iter().any(|&k| crate::kinds::material(k) == crate::kinds::GLASS);
                if has_glass && house.glass != 0 {
                    coats.fill(None);
                    house.coats((u, w), mid - s * 0.5, s, &mut coats);
                }
                for (iy, &raw) in column[..rows].iter().enumerate() {
                    if raw == 0 {
                        continue;
                    }
                    let mut k = raw;
                    if crate::kinds::material(k) == crate::kinds::GLASS {
                        let y = mid + iy as f32 * s;
                        let ci = (k >> 8) as u8;
                        if y < glass_from {
                            k = if matches!(ci, 251 | 254 | 255) {
                                crate::kinds::kind(crate::kinds::GLASS, 0) | crate::kinds::CHARGED
                            } else {
                                crate::kinds::kind(crate::kinds::GLASS, 0) | crate::kinds::POLISHED
                            };
                        } else if house.glass != 0 {
                            let coat = coats[iy].map_or(house.glass, |(c, _)| c);
                            k = if house.board != 0 && house.board != house.glass && coat == house.board {
                                crate::kinds::kind(crate::kinds::GLASS, house.board) | crate::kinds::POLISHED
                            } else {
                                crate::kinds::kind(crate::kinds::GLASS, coat)
                            };
                        } else {
                            k = crate::kinds::kind(crate::kinds::GLASS, if ci < 242 { ci } else { 0 });
                        }
                    } else if !house.skins.is_empty() {
                        for skin in &house.skins {
                            if skin.to.contains(&k) {
                                k = skin.of;
                                break;
                            }
                        }
                    }
                    grid[((low + iy) * gw + iw) * gu + iu] = k;
                }
            }
        }
    }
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
    let has_pack = if id >= HOUSES {
        with_house(id, |house| house_cells(house, s, from, [gu, gy, gw], &mut grid)).is_some()
    } else { REGISTRY.with(|r| {
        let reg = r.borrow();
        let Some(pack) = reg.packs.get(&id) else {
            return false;
        };
        let step_dm = step.clamp(1, u16::MAX as i32) as u16;
        if let Some(shapes) = &pack.shapes {
            // (What stands on the ground is the world's cells' alone: the far model does not know the ground. Of a deck a
            // landmark lays itself, and of what grows on it, it knows no more than it is told here.)
            let mut column = [0; 64];
            let grown = pack.volume_for_step_mode(step_dm, false);
            for iw in 0..gw {
                let w = (from[2] + iw as i32 - 1) as f32 * s + s * 0.5;
                for iu in 0..gu {
                    let u = (from[0] + iu as i32 - 1) as f32 * s + s * 0.5;
                    let laid = pack.tread_at(u, w).map(|top| (top, pack.surface_at(u, w).unwrap_or(LAID)));
                    let plan = Plan { u, w, axis: [1.0, 0.0], ground: None };
                    for low in (0..gy).step_by(64) {
                        column.fill(0);
                        let mid = (from[1] + low as i32 - 1) as f32 * s + s * 0.5;
                        shapes.column(&plan, mid, s, 0..(gy - low).min(64), &mut column);
                        for (iy, &k) in column.iter().enumerate().take(gy - low) {
                            let y = mid + iy as f32 * s;
                            grid[((low + iy) * gw + iw) * gu + iu] = match laid {
                                _ if k != 0 => k,
                                Some((top, paving)) if y < top => paving,
                                _ => grown.map_or(0, |v| v.sample_metres(u, y, w)),
                            };
                        }
                    }
                }
            }
            return true;
        }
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
    }) };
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

/// A bridge told by its shapes, for the tests: 90 m long and 20 m wide, its roadway 5 m over its foot in the middle, up 3 in
/// 100 along it and 1 in 100 across, with a line painted down its middle and, every 8 m, a painted line and a joint across.
#[cfg(test)]
pub(crate) fn a_bridge(id: u32) -> LandmarkPack { a_bridge_at(id, [3.65, 5.0, 6.35]) }

/// The same with its roadway so high (m) at its one end, its middle and its other end.
#[cfg(test)]
pub(crate) fn a_bridge_at(id: u32, high: [f32; 3]) -> LandmarkPack {
    use crate::kinds::{ASPHALT, CONCRETE, OWN, PLASTER, WHITE, grey, kind};
    use crate::landmark_shapes::{BOX, Frame, Guide, GuideKnot, OVER_GUIDE, Shape, THIN, TOP};
    let across = |kind: Kind, at: [f32; 2], half: [f32; 2], count: u32| Shape {
        kind, form: BOX, frame: 0, flags: THIN | TOP, cells: [1, 16], count, every: if count > 1 { 8.0 } else { 0.0 },
        at: [at[0], -0.3, at[1]], p: [half[0], half[1], half[0], half[1], 0.3, 0.0, 0.0, 0.0],
    };
    let knots = |y: f32| GuideKnot { y, fall: 0.01, ..GuideKnot::default() };
    let line = Guide { u0: -45.0, du: 45.0, knots: high.map(knots).to_vec() };
    let shapes = vec![
        across(kind(ASPHALT, OWN), [0.0, 0.0], [45.0, 10.0], 1),
        across(kind(PLASTER, WHITE), [0.0, 0.0], [45.0, 0.1], 1),
        across(kind(PLASTER, WHITE), [-40.0, 0.0], [0.15, 10.0], 11),
        across(kind(CONCRETE, grey(10)), [-36.0, 0.0], [0.2, 10.0], 10),
    ];
    LandmarkPack {
        id, flags: 0, reach: [-45.0, 0.0, -20.0, 45.0, 20.0, 20.0], night: [0.0; 12], volumes: vec![],
        owns_grid: None, surface_grid: None, tread_grid: None, mask_grid: None,
        decks: vec![DeckStrip {
            layer: 1, layer0_u_max: f32::NEG_INFINITY, u0: -45.0, du: 45.0,
            knots: high.map(|y_m| DeckKnot { center_w: 0.0, half_w: 10.0, y_m, slope_w: 0.01 }).to_vec(),
        }],
        shapes: LandmarkShapes::new(vec![line], vec![Frame { height: OVER_GUIDE, follows: true, ..Frame::FOOT }], shapes),
        house: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::landmark_shapes::{Guide, GuideKnot};
    use crate::kinds::{BRICK, CONCRETE, GLASS, WATER, kind, grey};

    #[test]
    fn bricks_bake_to_the_same_bytes_in_whatever_order_they_come() {
        let brick = |i: i32| ([i % 3, i / 3, 7 - i], std::array::from_fn(|c| if c % 5 == 0 { 0 } else { kind(BRICK, (c as i32 % (2 + i)) as u8) }));
        let bytes = |order: &[i32]| LandmarkVolume::from_bricks(4, order.iter().map(|&i| brick(i)));
        let (a, b) = (bytes(&[0, 1, 2, 3, 4, 5]), bytes(&[4, 0, 5, 2, 1, 3]));
        assert_eq!((&a.bricks, &a.pool), (&b.bricks, &b.pool));
        if let BrickStorage::Compact { solid_keys, keys, .. } = &a.bricks {
            assert!(solid_keys.windows(2).all(|p| p[0] < p[1]));
            assert!(keys.windows(2).all(|p| p[0] < p[1]));
        }
    }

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
            house: None,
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
            // A pole beside the bricks, and the line of the deck a wheel meets.
            shapes: LandmarkShapes::new(vec![Guide { u0: -100.0, du: 100.0, knots: vec![GuideKnot { y: 30.0, fall: -0.03, ..GuideKnot::default() }, GuideKnot { centre: 4.0, y: 40.0, ..GuideKnot::default() }] }], vec![crate::landmark_shapes::Frame::FOOT], vec![crate::landmark_shapes::Shape {
                kind: kind(CONCRETE, 0), form: crate::landmark_shapes::BOX, frame: 0, flags: crate::landmark_shapes::THIN, cells: [1, 16], count: 1, every: 0.0,
                at: [5.0, 0.0, 5.0], p: [0.1, 0.1, 0.1, 0.1, 9.0, 0.0, 0.0, 0.0],
            }]),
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
        assert_eq!(kind_at_world(42, 0.2, 0.2, 0.2, 0.2, 0.4, [1.0, 0.0]), kind(BRICK, grey(4)));
        assert_eq!(kind_at_world(42, 0.6, 0.2, 0.2, 0.2, 0.4, [1.0, 0.0]), kind(GLASS, grey(2)));
        for s in [0.1, 0.4, 1.6] {
            assert_eq!(kind_at_world(42, 5.0, 4.0, 4.0, 5.0, s, [1.0, 0.0]), kind(CONCRETE, 0), "the pole in cells of {s} m");
        }
        assert_eq!([deck_top_m(42, -50.0, 2.0), deck_top_m(42, -50.0, 20.0), deck_top_m(42, 1.0, 4.0)], [Some(35.0), None, None], "on it, beside it and past its end");
        clear();
    }

    #[test]
    fn keeps_every_reconstruction_level() {
        let pack = LandmarkPack {
            id: 10000,
            flags: 0,
            reach: [0., 0., 0., 1.6, 1.6, 1.6],
            night: [0.; 12],
            volumes: [1, 2, 4, 8, 16].map(|step| {
                let mut cells = [0; 64];
                cells[0] = kind(BRICK, step as u8);
                LandmarkVolume::from_bricks(step, [([0; 3], cells)])
            }).into(),
            owns_grid: None, surface_grid: None, tread_grid: None, mask_grid: None, decks: vec![], shapes: None, house: None,
        };
        let decoded = LandmarkPack::decode_lnd1(&pack.encode_lnd1()).unwrap();
        for step in [1, 2, 4, 8, REALM_MOST] {
            let s = step as f32 / 10.;
            assert_eq!(decoded.kind_at_world(s/2., s/2., 1., s/2., s, [1.0, 0.0]), kind(BRICK, step as u8));
        }
    }

    #[test]
    fn a_column_is_what_its_cells_are_one_by_one() {
        let brick = |seed: usize| std::array::from_fn(|i| if (i * 7 + seed) % 3 == 0 { 0 } else { kind(BRICK, (i + seed) as u8 & 31) });
        let bricks = |n: i32| (0..n * n * n).filter(|i| i % 4 != 1).map(move |i| ([i % n - 1, i / n % n - 1, i / n / n - 1], brick(i as usize))).collect::<Vec<_>>();
        let owns = |mode, a_dm, b_dm| OwnsCell { mode, a_dm, b_dm }.pack();
        for flags in [0, FLAG_OWNS_ALL, FLAG_OWNS_OVER_GROUND, FLAG_OVER_GROUND_Y, FLAG_OWNS_OVER_GROUND | FLAG_OVER_GROUND_Y] {
            let pack = LandmarkPack {
                id: 1,
                flags,
                reach: [0.; 6],
                night: [0.; 12],
                volumes: vec![
                    LandmarkVolume::from_bricks(1, bricks(6)),
                    LandmarkVolume::from_bricks(4, bricks(4)),
                    LandmarkVolume::from_bricks_with_mode(2, true, bricks(3)),
                ],
                owns_grid: Some(Grid2D {
                    u0_dm: -4, w0_dm: -4, step_dm: 8, nu: 2, nw: 2,
                    data: vec![owns(OWNS_NONE, 0, 0), owns(OWNS_ALL, 0, 0), owns(OWNS_ABOVE, 6, 0), owns(OWNS_OUTSIDE_GAP, 2, 12)],
                }),
                surface_grid: None, tread_grid: None, mask_grid: None,
                decks: vec![DeckStrip { layer: -1, layer0_u_max: 0., u0: -1., du: 4., knots: vec![DeckKnot { center_w: 0.5, half_w: 1., y_m: 3.1, slope_w: 0.1 }; 2] }], shapes: None, house: None,
            };
            for size in [1, 2, 4, 8, 16] {
                let (s_m, mut layers, mut solid) = (size as f32 * 0.1, Default::default(), 0);
                for (cu, cw) in (-8..20).flat_map(|a| (-8..20).map(move |b| (a, b))) {
                    let (u, w, g) = (cu as f32 * 0.1 + 0.05, cw as f32 * 0.1 + 0.05, (cu + cw) % 5);
                    let at = |i: usize| ((i as i32 * size - 12) as f32 * 0.1 + s_m / 2., (i as i32 * size - 12 - g) as f32 * 0.1 + s_m / 2.);
                    let mut made = [0; 64];
                    let owned = pack.column_at_world(&mut layers, (u, w), [1.0, 0.0], s_m, at, 0..64, &mut made);
                    for (i, &k) in made.iter().enumerate() {
                        let (up, over_g) = at(i);
                        assert_eq!(k, pack.kind_at_world(u, up, over_g, w, s_m, [1.0, 0.0]), "{flags} {size} {u} {w} {i}");
                        assert_eq!(owned >> i & 1 != 0, k == 0 && pack.owns_world(u, up, over_g, w), "{flags} {size} {u} {w} {i}");
                        solid += usize::from(k != 0);
                    }
                }
                assert!(solid > 500);
            }
        }
    }

    #[test]
    fn a_coarse_cell_always_holds_each_deck() {
        // Two decks 0.3 m thick, as the finest volume has them, and a coarsest volume that lost both.
        let decks = [31.3f32, 38.0];
        let mut bricks = std::collections::BTreeMap::new();
        for v in decks.iter().map(|y| (y * 10.).round() as i32).flat_map(|top| top - 3..top) {
            for side in 0..16 {
                let cells = bricks.entry([side % 4, v.div_euclid(4), side / 4]).or_insert([0; 64]);
                cells[16 * v.rem_euclid(4) as usize..][..16].fill(kind(GLASS, 3));
            }
        }
        let strip = |y_m| DeckStrip { layer: -1, layer0_u_max: 0., u0: 0., du: 10., knots: vec![DeckKnot { center_w: 0.8, half_w: 0.8, y_m, slope_w: 0. }; 2] };
        let pack = LandmarkPack {
            id: 1, flags: FLAG_OWNS_ALL, reach: [0.; 6], night: [0.; 12],
            volumes: vec![LandmarkVolume::from_bricks(1, bricks), LandmarkVolume::from_bricks(8, [])],
            owns_grid: None, surface_grid: None, tread_grid: None, mask_grid: None, decks: decks.map(strip).to_vec(), shapes: None, house: None,
        };
        for size in [8, 16] {
            let s_m = size as f32 * 0.1;
            for foot in 0..size {
                let at = |i: usize| { let up = (i as i32 * size - foot) as f32 * 0.1 + s_m / 2.; (up, up) };
                let mut made = [0; 64];
                pack.column_at_world(&mut Default::default(), (0.8, 0.8), [1.0, 0.0], s_m, at, 0..64, &mut made);
                let held: Vec<f32> = (0..64).filter(|&i| made[i] != 0).map(|i| at(i).0 + s_m / 2.).collect();
                assert_eq!(held.len(), 2, "cells of {size}, foot {foot}: {held:?}");
                assert!(held.iter().zip(decks).all(|(top, deck)| (top - deck).abs() <= s_m / 2. + 1e-3), "{held:?}");
                assert!(made.iter().all(|&k| k == 0 || k == kind(GLASS, 3)), "the road keeps its own kind");
            }
        }
    }

    #[test]
    fn decode_rejects_unsorted_bricks_and_supports_over_ground_volumes() {
        let mut a = [0u16; 64];
        a[0] = kind(BRICK, grey(3));
        let mut b = [0u16; 64];
        b[0] = kind(GLASS, grey(2));
        let vol = LandmarkVolume::from_bricks(4, [([0, 0, 0], a), ([1, 0, 0], b)]);
        let mut wire = LandmarkPack {
            id: 77,
            flags: 0,
            reach: [0.0; 6],
            night: [0.0; 12],
            volumes: vec![vol],
            owns_grid: None,
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            decks: Vec::new(),
            shapes: None,
            house: None,
        }.encode_lnd1();
        // Swap the two encoded 24-byte bricks inside the LND1 wire buffer to corrupt sort order.
        let brick0 = 32 + 24 + 48 + 12;
        let brick1 = brick0 + 24;
        let mut swapped = [0u8; 24];
        swapped.copy_from_slice(&wire[brick0..brick1]);
        wire.copy_within(brick1..brick1 + 24, brick0);
        wire[brick1..brick1 + 24].copy_from_slice(&swapped);
        assert!(LandmarkPack::decode_lnd1(&wire).is_none());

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
            decks: Vec::new(),
            shapes: None,
            house: None,
        };
        let dec = LandmarkPack::decode_lnd1(&good.encode_lnd1()).expect("valid pack");
        assert_eq!(dec.kind_at_world(0.1, 0.1, 0.1, 0.1, 0.4, [1.0, 0.0]), kind(GLASS, grey(2)));
        assert_eq!(dec.kind_at_world(0.1, 0.1, 0.0, 0.1, 0.4, [1.0, 0.0]), kind(BRICK, grey(3)));
    }

    #[test]
    fn compact_storage_matches_wide_and_saves_heap() {
        let mut raw = Vec::new();
        // Mix of full solid uniform bricks, partial uniform bricks, pal4, pal16, and negative coords.
        for bx in -3i32..4 {
            for by in -1i32..3 {
                for bz in -2i32..3 {
                    let h = ((bx * 31 + by * 17 + bz * 13) & 7) as usize;
                    let mut cells = [0u16; 64];
                    match h {
                        0..=2 => cells.fill(kind(BRICK, ((bx + bz).rem_euclid(6)) as u8)),
                        3 | 4 => {
                            for i in (0..64).step_by(2) {
                                cells[i] = kind(CONCRETE, (by.rem_euclid(4)) as u8);
                            }
                        }
                        5 | 6 => {
                            for (i, c) in cells.iter_mut().enumerate() {
                                if i % 3 != 0 {
                                    *c = [kind(BRICK, 1), kind(GLASS, 2), kind(CONCRETE, 3), kind(WATER, 0)][i & 3];
                                }
                            }
                        }
                        _ => {
                            for (i, c) in cells.iter_mut().enumerate() {
                                *c = kind(BRICK, (i % 12) as u8);
                            }
                        }
                    }
                    raw.push(([bx, by, bz], cells));
                }
            }
        }
        let compact = LandmarkVolume::from_bricks(4, raw.iter().copied());
        assert!(matches!(compact.bricks, BrickStorage::Compact { .. }));
        // Build an equivalent Wide volume directly from the encoded wire bricks to compare bit-exact parity & memory.
        let mut wire_bricks = Vec::new();
        compact.bricks.write_lnd1_bricks(&compact.pool, &mut wire_bricks);
        let wide_bricks: Vec<LandmarkBrick> = wire_bricks
            .as_chunks::<24>()
            .0
            .iter()
            .map(|c| {
                let key = u64::from_le_bytes(c[0..8].try_into().unwrap());
                let occ_lo = u32::from_le_bytes(c[8..12].try_into().unwrap());
                let occ_hi = u32::from_le_bytes(c[12..16].try_into().unwrap());
                let attr_ref = u32::from_le_bytes(c[16..20].try_into().unwrap());
                let mip_kind = u16::from_le_bytes(c[20..22].try_into().unwrap());
                LandmarkBrick { key, occ_lo, occ_hi, attr_ref, mip_kind }
            })
            .collect();
        let wide = LandmarkVolume {
            step_dm: compact.step_dm,
            over_ground: compact.over_ground,
            bricks: BrickStorage::Wide(wide_bricks),
            pool: compact.pool.clone(),
        };
        assert!(
            compact.heap_bytes() < wide.heap_bytes() * 75 / 100,
            "expected >=25% heap reduction: compact={} vs wide={}",
            compact.heap_bytes(),
            wide.heap_bytes()
        );
        // Sample every single voxel cell across the volume bounds via both direct lookup and BrickColumn.
        let mut c_layers = Layers::default();
        let mut w_layers = Layers::default();
        for cx in -12..16 {
            for cz in -8..12 {
                let u = (cx as f32 + 0.5) * 0.4;
                let w = (cz as f32 + 0.5) * 0.4;
                let mut c_col = BrickColumn::new(&compact, &mut c_layers, u, w);
                let mut w_col = BrickColumn::new(&wide, &mut w_layers, u, w);
                for cy in -4..12 {
                    let y = (cy as f32 + 0.5) * 0.4;
                    let kc = compact.sample_metres(u, y, w);
                    let kw = wide.sample_metres(u, y, w);
                    assert_eq!(kc, kw, "sample mismatch at ({cx},{cy},{cz})");
                    assert_eq!(c_col.at(y), kw, "column mismatch at ({cx},{cy},{cz})");
                    assert_eq!(w_col.at(y), kw, "wide column mismatch at ({cx},{cy},{cz})");
                }
            }
        }
        // Round-trip through LND1 wire format must produce identical bytes for Compact and Wide.
        let wrap = |v: LandmarkVolume| LandmarkPack {
            id: 501,
            flags: 0,
            reach: [-10.0, -5.0, -10.0, 10.0, 10.0, 10.0],
            night: [0.0; 12],
            volumes: vec![v],
            owns_grid: None,
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            decks: Vec::new(),
            shapes: None,
            house: None,
        };
        assert_eq!(wrap(compact).encode_lnd1(), wrap(wide).encode_lnd1());
    }

    #[test]
    fn stub_load_upgrades_to_full_and_evicts_volumes_keeping_metadata() {
        let mut cells = [0u16; 64];
        cells.fill(kind(BRICK, 3));
        let pack = LandmarkPack {
            id: 602,
            flags: FLAG_HAS_NIGHT,
            reach: [-12.0, 0.0, -8.0, 12.0, 30.0, 8.0],
            night: [0.5; 12],
            volumes: vec![
                LandmarkVolume::from_bricks(1, [([0, 0, 0], cells)]),
                LandmarkVolume::from_bricks(8, [([0, 0, 0], cells)]),
            ],
            owns_grid: Some(Grid2D { u0_dm: -10, w0_dm: -10, step_dm: 10, nu: 2, nw: 2, data: vec![OwnsCell { mode: OWNS_ALL, a_dm: 0, b_dm: 0 }.pack(); 4] }),
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            decks: vec![DeckStrip {
                layer: -1,
                layer0_u_max: 0.0,
                u0: -10.0,
                du: 20.0,
                knots: vec![DeckKnot { center_w: 0.0, half_w: 5.0, y_m: 12.0, slope_w: 0.0 }; 2],
            }],
            shapes: None,
            house: None,
        };
        let wire = pack.encode_lnd1();
        clear();
        // 1. Stub load skips volumes and grids but keeps reach, night, and decks.
        assert_eq!(load_min_step(&wire, u16::MAX), 1);
        assert_eq!(loaded_min_step(602), Some(u16::MAX));
        assert_eq!(reach(602), Some([-12.0, 0.0, -8.0, 12.0, 30.0, 8.0]));
        assert_eq!(night(602), Some([0.5; 12]));
        assert_eq!(bridge_deck_m(602, 0.0, 0.0, 1), Some(12.0));
        assert_eq!(kind_at_world(602, 0.1, 0.1, 0.1, 0.1, 0.1, [1.0, 0.0]), 0);
        let stub_bytes = heap_bytes();

        // 2. Coarse step=8 load loads only step>=8 volumes.
        assert_eq!(load_min_step(&wire, 8), 1);
        assert_eq!(loaded_min_step(602), Some(8));
        assert_eq!(kind_at_world(602, 0.1, 0.1, 0.1, 0.1, 0.8, [1.0, 0.0]), kind(BRICK, 3));

        // 3. Full upgrade loads all volumes and grids.
        assert_eq!(load_min_step(&wire, 1), 1);
        assert_eq!(loaded_min_step(602), Some(1));
        assert_eq!(kind_at_world(602, 0.1, 0.1, 0.1, 0.1, 0.1, [1.0, 0.0]), kind(BRICK, 3));
        assert!(owns(602, 0.0, 5.0, 0.0));
        assert!(heap_bytes() > stub_bytes);

        // 4. Evicting volumes drops heavy storage back to stub bytes while keeping reach/decks.
        assert_eq!(evict_volumes(602), 1);
        assert_eq!(evict_volumes(602), 0);
        assert_eq!(loaded_min_step(602), Some(u16::MAX));
        assert_eq!(reach(602), Some([-12.0, 0.0, -8.0, 12.0, 30.0, 8.0]));
        assert_eq!(bridge_deck_m(602, 0.0, 0.0, 1), Some(12.0));
        assert_eq!(heap_bytes(), stub_bytes);
        clear();
    }
}
