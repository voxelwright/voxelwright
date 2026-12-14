//! Decoupled `brickmap-v1` (`BRK1`) voxel sector storage & `BMD1` dirty-brick delta sync (#1498, #1505).
//!
//! Implements the GPU-aligned brickmap schema ratified by the `#1498` R&D spike:
//! - 32-bit [`SurfaceAttr`]: RGB565 sRGB albedo + material class + PBR roughness/metallic/emissive + flags.
//! - Hot 16-byte [`BrickTopo`]: 64-bit occupancy (`occ_lo`, `occ_hi`), tiered `attr_ref`, and area-averaged `mip_attr`.
//! - Deduplicated tiered `attr_pool`: `UNIFORM` (0 B), `PALETTE4` (32 B), `PALETTE16` (96 B), `DIRECT` (256 B).
//! - 32-byte [`MidNode`] (`16³` cells) with dual indirection: cold/far sectors stream popcount-compact
//!   (`MID_FLAG_COMPACT`) with zero `brick_table` overhead; active/editable sectors promote lazily to
//!   an O(1) 64-slot `brick_table` (`MID_FLAG_MUTABLE`).
//! - Compact `BMD1` dirty-brick delta wire format (16-byte header + 16 B/dirty brick) for GPU↔CPU sync.

use std::collections::HashMap;

use crate::kinds;
use crate::scratch::Scratch;
use crate::tree::{Kind, at};

pub const SECTOR_SIDE: usize = 64;
pub const BRICK_SIDE: usize = 4;
pub const MID_SIDE: usize = 16;
pub const MIDS_PER_SECTOR: usize = 64;
pub const BRICKS_PER_MID: usize = 64;
pub const VOXELS_PER_BRICK: usize = 64;
pub const INVALID_OFFSET: u32 = u32::MAX;

/// Brick attribute encoding modes stored in `BrickTopo::attr_ref[31:30]`.
pub const ATTR_MODE_UNIFORM: u32 = 0;
pub const ATTR_MODE_PALETTE4: u32 = 1;
pub const ATTR_MODE_PALETTE16: u32 = 2;
pub const ATTR_MODE_DIRECT: u32 = 3;

/// `MidNode::flags`: cold/streamed sector using popcount-compact child offsets in `brick_table_off`.
pub const MID_FLAG_COMPACT: u32 = 1 << 0;
/// `MidNode::flags`: promoted mutable sector using O(1) 64-slot `brick_table` at `brick_table_off`.
pub const MID_FLAG_MUTABLE: u32 = 1 << 1;

/// Wire magic for `brickmap-v1` binary sector packs (`'BRK1'`).
pub const MAGIC_BRK1: u32 = 0x314B_5242;
pub const BRK1_VERSION: u32 = 1;
/// Wire magic for dirty-brick delta packets (`'BMD1'`, matching `brickmap-spike-scene.ts`).
pub const MAGIC_BMD1: u32 = 0x3144_4D42;
pub const BMD1_VERSION: u32 = 1;

/// Hard decode bounds so malformed host packets can never trigger OOM traps in `wasm32`.
const MAX_BRICKS_PER_SECTOR: usize = 4096;
const MAX_ATTR_POOL_WORDS: usize = MAX_BRICKS_PER_SECTOR * VOXELS_PER_BRICK;
const MAX_BRICK_TABLE_WORDS: usize = MIDS_PER_SECTOR * BRICKS_PER_MID;
const MAX_BMD1_DIRTY: usize = MAX_BRICKS_PER_SECTOR;

/// 32-bit decoupled surface attribute escaping the legacy 16-bit `Kind` & 256-color palette:
/// - `[15:0]`  sRGB RGB565 albedo (65,536 colors)
/// - `[19:16]` material class (`0..15`, aligned with `kinds.rs`)
/// - `[23:20]` roughness (`0..15` -> `0.045..1.0`)
/// - `[26:24]` metallic (`0..7` -> `0.0..1.0`)
/// - `[29:27]` emissive HDR (`0..7` -> `0.0..4.0`)
/// - `[30]`    rubble / scorch flag
/// - `[31]`    translucent / glass flag
#[repr(transparent)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct SurfaceAttr(pub u32);

impl SurfaceAttr {
    pub const EMPTY: Self = Self(0);

    #[inline]
    pub fn pack(
        r_srgb: f32,
        g_srgb: f32,
        b_srgb: f32,
        mat: u8,
        roughness: f32,
        metallic: f32,
        emissive: f32,
        rubble: bool,
        translucent: bool,
    ) -> Self {
        let r5 = (r_srgb.clamp(0.0, 1.0) * 31.0).round() as u32;
        let g6 = (g_srgb.clamp(0.0, 1.0) * 63.0).round() as u32;
        let b5 = (b_srgb.clamp(0.0, 1.0) * 31.0).round() as u32;
        let rgb565 = (r5 << 11) | (g6 << 5) | b5;
        let m4 = u32::from(mat & 15);
        let r4 = (((roughness - 0.045) / 0.955).clamp(0.0, 1.0) * 15.0).round() as u32;
        let met3 = (metallic.clamp(0.0, 1.0) * 7.0).round() as u32;
        let emi3 = ((emissive / 4.0).clamp(0.0, 1.0) * 7.0).round() as u32;
        Self(
            rgb565
                | (m4 << 16)
                | (r4 << 20)
                | (met3 << 24)
                | (emi3 << 27)
                | (u32::from(rubble) << 30)
                | (u32::from(translucent) << 31),
        )
    }

    #[inline]
    pub fn is_empty(self) -> bool {
        self.0 == 0
    }

    #[inline]
    pub fn material(self) -> u8 {
        ((self.0 >> 16) & 15) as u8
    }

    #[inline]
    pub fn roughness(self) -> f32 {
        0.045 + (((self.0 >> 20) & 15) as f32 / 15.0) * 0.955
    }

    #[inline]
    pub fn metallic(self) -> f32 {
        ((self.0 >> 24) & 7) as f32 / 7.0
    }

    #[inline]
    pub fn emissive(self) -> f32 {
        (((self.0 >> 27) & 7) as f32 / 7.0) * 4.0
    }

    #[inline]
    pub fn is_rubble(self) -> bool {
        (self.0 >> 30) & 1 != 0
    }

    #[inline]
    pub fn is_translucent(self) -> bool {
        (self.0 >> 31) & 1 != 0
    }

    #[inline]
    pub fn rgb_linear(self) -> [f32; 3] {
        let r5 = ((self.0 >> 11) & 31) as usize;
        let g6 = ((self.0 >> 5) & 63) as usize;
        let b5 = (self.0 & 31) as usize;
        [SRGB5_TO_LIN[r5], SRGB6_TO_LIN[g6], SRGB5_TO_LIN[b5]]
    }

    /// Converts a legacy 16-bit engine [`Kind`] into a 32-bit [`SurfaceAttr`].
    #[inline]
    pub fn from_kind(k: Kind) -> Self {
        if k == 0 {
            return Self::EMPTY;
        }
        Self::kind_surface(k).0
    }

    // BRK1 keeps its linear nibble. BMD2 needs the original roughness, before that quantization.
    pub(crate) fn kind_surface(k: Kind) -> (Self, f32) {
        let mat = kinds::material(k);
        let col = (k >> 8) as u8;
        let (r, g, b) = legacy_kind_srgb(mat, col);
        let (rough, met, emi, trans): (f32, f32, f32, bool) = match mat {
            kinds::GLASS => (0.08, 0.0, 0.0, true),
            kinds::WATER => (0.06, 0.0, 0.0, true),
            kinds::STEEL => (0.35, 0.85, 0.0, false),
            kinds::LAMP => (0.20, 0.0, 2.5, false),
            kinds::ASPHALT => (0.88, 0.0, 0.0, false),
            kinds::CONCRETE | kinds::ROCK | kinds::BRICK => (0.85, 0.0, 0.0, false),
            kinds::PLASTER => (0.78, 0.0, 0.0, false),
            kinds::WOOD => (0.72, 0.0, 0.0, false),
            kinds::LEAVES | kinds::GRASS => (0.82, 0.0, 0.0, false),
            _ => (0.80, 0.0, 0.0, false),
        };
        let rough = if k & kinds::POLISHED != 0 { rough.min(0.18) } else { rough };
        (Self::pack(r, g, b, mat, rough, met, emi, k & kinds::RUBBLE != 0, trans), rough)
    }

    /// Quantizes a 32-bit [`SurfaceAttr`] back to a legacy 16-bit [`Kind`] for physics & legacy consumers.
    #[inline]
    pub fn to_kind(self) -> Kind {
        if self.0 == 0 {
            return 0;
        }
        let mat = self.material();
        if mat == 0 {
            return 0;
        }
        let r = ((self.0 >> 11) & 31) as f32 / 31.0;
        let g = ((self.0 >> 5) & 63) as f32 / 63.0;
        let b = (self.0 & 31) as f32 / 31.0;
        let col = quantize_srgb_to_legacy_color(r, g, b);
        let mut k = kinds::kind(mat, col);
        if self.is_rubble() {
            k |= kinds::RUBBLE;
        }
        if self.roughness() < 0.22 && !matches!(mat, kinds::GLASS | kinds::WATER | kinds::LAMP) {
            k |= kinds::POLISHED;
        }
        k
    }
}

/// Precomputed sRGB->linear LUTs (avoids per-voxel `powf` in `wasm32` software libm).
const fn build_srgb_lut<const N: usize>() -> [f32; N] {
    // Approximate sRGB EOTF using fast polynomial x^2.2 equivalent: x^2 * (0.82 + 0.18 * x) within <0.008 RMSE.
    let mut lut = [0.0f32; N];
    let mut i = 0;
    while i < N {
        let x = i as f32 / (N - 1) as f32;
        lut[i] = x * x * (0.82 + 0.18 * x);
        i += 1;
    }
    lut
}

static SRGB5_TO_LIN: [f32; 32] = build_srgb_lut::<32>();
static SRGB6_TO_LIN: [f32; 64] = build_srgb_lut::<64>();

#[inline]
fn lin_to_srgb_u8(v: f32) -> u32 {
    let x = v.clamp(0.0, 1.0);
    // Fast inverse approximation of gamma 2.2 (sqrt(x) * blend) with zero libm `powf`.
    let s = x.sqrt();
    let srgb = (0.91 * s + 0.09 * x).clamp(0.0, 1.0);
    (srgb * 255.0).round() as u32
}

#[inline]
fn pack_rgba8(r_lin: f32, g_lin: f32, b_lin: f32, alpha: f32) -> u32 {
    let r = lin_to_srgb_u8(r_lin);
    let g = lin_to_srgb_u8(g_lin);
    let b = lin_to_srgb_u8(b_lin);
    let a = (alpha.clamp(0.0, 1.0) * 255.0).round() as u32;
    r | (g << 8) | (b << 16) | (a << 24)
}

#[inline]
fn pack_mip_mat(roughness: f32, metallic: f32, emissive: f32, mat: u8) -> u32 {
    let r = (roughness.clamp(0.0, 1.0) * 255.0).round() as u32;
    let m = (metallic.clamp(0.0, 1.0) * 255.0).round() as u32;
    let e = ((emissive / 4.0).clamp(0.0, 1.0) * 255.0).round() as u32;
    r | (m << 8) | (e << 16) | (u32::from(mat & 15) << 24)
}

#[inline]
fn legacy_kind_srgb(mat: u8, col: u8) -> (f32, f32, f32) {
    if col == 0 {
        return match mat {
            kinds::EARTH => (0.44, 0.34, 0.24),
            kinds::ROCK => (0.48, 0.48, 0.50),
            kinds::GRASS => (0.32, 0.56, 0.24),
            kinds::SAND => (0.76, 0.70, 0.54),
            kinds::WATER => (0.14, 0.38, 0.58),
            kinds::ASPHALT => (0.24, 0.25, 0.27),
            kinds::CONCRETE => (0.64, 0.63, 0.60),
            kinds::BRICK => (0.62, 0.32, 0.24),
            kinds::PLASTER => (0.82, 0.80, 0.76),
            kinds::WOOD => (0.50, 0.36, 0.22),
            kinds::GLASS => (0.42, 0.56, 0.66),
            kinds::STEEL => (0.46, 0.48, 0.52),
            kinds::LEAVES => (0.24, 0.48, 0.20),
            kinds::ROOFING => (0.36, 0.34, 0.34),
            kinds::LAMP => (0.98, 0.92, 0.74),
            _ => (0.5, 0.5, 0.5),
        };
    }
    if col < 16 {
        let g = (1.0 - (f32::from(col) - 1.0) / 14.0 * 0.84).clamp(0.08, 0.95);
        return (g, g, g);
    }
    let idx = col - 16;
    let hue = idx / 10;
    let tone = idx % 10;
    let h = f32::from(hue) / 24.0 * 6.0;
    let sector = h.floor() as i32;
    let f = h - sector as f32;
    let (sat, val) = match tone {
        0 => (0.16, 0.84),
        1 => (0.28, 0.80),
        2 => (0.42, 0.76),
        3 => (0.55, 0.72),
        4 => (0.76, 0.68),
        5 => (0.68, 0.52),
        6 => (0.58, 0.34),
        7 => (0.18, 0.74),
        8 => (0.26, 0.52),
        _ => (0.30, 0.34),
    };
    let p = val * (1.0 - sat);
    let q = val * (1.0 - sat * f);
    let t = val * (1.0 - sat * (1.0 - f));
    match sector % 6 {
        0 => (val, t, p),
        1 => (q, val, p),
        2 => (p, val, t),
        3 => (p, q, val),
        4 => (t, p, val),
        _ => (val, p, q),
    }
}

#[inline]
fn quantize_srgb_to_legacy_color(r: f32, g: f32, b: f32) -> u8 {
    let max_c = r.max(g).max(b);
    let min_c = r.min(g).min(b);
    let delta = max_c - min_c;
    if max_c < 0.01 || delta / max_c < 0.10 {
        let g_idx = (((1.0 - max_c) / 0.84) * 14.0 + 1.0).round().clamp(1.0, 15.0) as u8;
        return g_idx;
    }
    let mut h = if (max_c - r).abs() < 1e-6 {
        ((g - b) / delta).rem_euclid(6.0)
    } else if (max_c - g).abs() < 1e-6 {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    if h < 0.0 {
        h += 6.0;
    }
    let hue = ((h / 6.0 * 24.0).round() as u8) % 24;
    let sat = delta / max_c;
    let tone = if max_c < 0.42 {
        if sat > 0.42 { 6 } else { 9 }
    } else if max_c < 0.62 {
        if sat > 0.45 { 5 } else { 8 }
    } else if sat < 0.22 {
        0
    } else if sat < 0.35 {
        1
    } else if sat < 0.48 {
        2
    } else if sat < 0.66 {
        3
    } else {
        4
    };
    kinds::colour(hue, tone)
}

/// Hot 16-byte `4×4×4` brick topology & attribute indirection (`#1498` `brickmap-v1`).
/// Primary and shadow rays touch ONLY this 16-byte record and never read `attr_pool` until hit.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BrickTopo {
    pub occ_lo: u32,
    pub occ_hi: u32,
    /// `[31:30]` = `ATTR_MODE_*`, `[29:0]` = word offset into `attr_pool` (0 for `ATTR_MODE_UNIFORM`).
    pub attr_ref: u32,
    /// Inline [`SurfaceAttr`] for `UNIFORM` bricks, or area-averaged mip [`SurfaceAttr`] for non-uniform bricks.
    pub mip_attr: u32,
}

impl BrickTopo {
    #[inline]
    pub const fn mode(self) -> u32 {
        self.attr_ref >> 30
    }

    #[inline]
    pub const fn pool_offset(self) -> usize {
        (self.attr_ref & 0x3FFF_FFFF) as usize
    }

    #[inline]
    pub const fn make_attr_ref(mode: u32, pool_off: u32) -> u32 {
        ((mode & 3) << 30) | (pool_off & 0x3FFF_FFFF)
    }

    #[inline]
    pub const fn bit_index(lx: usize, ly: usize, lz: usize) -> usize {
        (lx & 3) + 4 * (lz & 3) + 16 * (ly & 3)
    }

    #[inline]
    pub const fn is_solid(self, lx: usize, ly: usize, lz: usize) -> bool {
        let bit = Self::bit_index(lx, ly, lz);
        if bit < 32 {
            (self.occ_lo & (1u32 << bit)) != 0
        } else {
            (self.occ_hi & (1u32 << (bit - 32))) != 0
        }
    }

    #[inline]
    pub const fn popcount(self) -> u32 {
        self.occ_lo.count_ones() + self.occ_hi.count_ones()
    }

    #[inline]
    pub const fn is_empty(self) -> bool {
        self.occ_lo == 0 && self.occ_hi == 0
    }

    /// Reads the `SurfaceAttr` for voxel `(lx, ly, lz)` using `attr_pool` (0 if air).
    #[inline]
    pub fn sample_attr(self, attr_pool: &[u32], lx: usize, ly: usize, lz: usize) -> SurfaceAttr {
        if !self.is_solid(lx, ly, lz) {
            return SurfaceAttr::EMPTY;
        }
        let bit = Self::bit_index(lx, ly, lz);
        let off = self.pool_offset();
        match self.mode() {
            ATTR_MODE_UNIFORM => SurfaceAttr(self.mip_attr),
            ATTR_MODE_PALETTE4 => {
                if off + 8 > attr_pool.len() {
                    return SurfaceAttr(self.mip_attr);
                }
                let word = attr_pool[off + 4 + (bit >> 4)];
                let idx = ((word >> ((bit & 15) * 2)) & 3) as usize;
                SurfaceAttr(attr_pool[off + idx])
            }
            ATTR_MODE_PALETTE16 => {
                if off + 24 > attr_pool.len() {
                    return SurfaceAttr(self.mip_attr);
                }
                let word = attr_pool[off + 16 + (bit >> 3)];
                let idx = ((word >> ((bit & 7) * 4)) & 15) as usize;
                SurfaceAttr(attr_pool[off + idx])
            }
            _ => {
                if off + 64 > attr_pool.len() {
                    return SurfaceAttr(self.mip_attr);
                }
                SurfaceAttr(attr_pool[off + bit])
            }
        }
    }
}

/// 32-byte `16³`-cell intermediate node (`#1498` `brickmap-v1`), supporting both cold popcount-compact
/// streaming and lazy O(1) mutable `brick_table` promotion.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MidNode {
    pub mask_lo: u32,
    pub mask_hi: u32,
    /// When `flags & MID_FLAG_MUTABLE != 0`, base index in `brick_table` (64 slots).
    /// When `flags & MID_FLAG_COMPACT != 0`, base index in `bricks` (indexed by popcount of lower mask bits).
    /// `INVALID_OFFSET` when this `16³` mid-node is completely empty.
    pub brick_table_off: u32,
    pub solid_count: u32,
    pub mip_rgba8: u32,
    pub mip_mat_pbr: u32,
    pub flags: u32,
    pub _pad: u32,
}

impl Default for MidNode {
    fn default() -> Self {
        Self::EMPTY
    }
}

impl MidNode {
    pub const EMPTY: Self = Self {
        mask_lo: 0,
        mask_hi: 0,
        brick_table_off: INVALID_OFFSET,
        solid_count: 0,
        mip_rgba8: 0,
        mip_mat_pbr: 0,
        flags: 0,
        _pad: 0,
    };

    #[inline]
    pub const fn is_empty(self) -> bool {
        self.mask_lo == 0 && self.mask_hi == 0
    }

    #[inline]
    pub const fn bit_index(bx: usize, by: usize, bz: usize) -> usize {
        (bx & 3) + 4 * (bz & 3) + 16 * (by & 3)
    }

    #[inline]
    pub const fn has_brick(self, b_bit: usize) -> bool {
        if b_bit < 32 {
            (self.mask_lo & (1u32 << b_bit)) != 0
        } else {
            (self.mask_hi & (1u32 << (b_bit - 32))) != 0
        }
    }

    /// Resolves brick index in `bricks` for child `b_bit` (`0..64`), supporting both compact and mutable modes.
    #[inline]
    pub fn resolve_brick(self, brick_table: &[u32], b_bit: usize) -> Option<usize> {
        if self.brick_table_off == INVALID_OFFSET || !self.has_brick(b_bit) {
            return None;
        }
        let base = self.brick_table_off as usize;
        if self.flags & MID_FLAG_MUTABLE != 0 {
            let slot = *brick_table.get(base + b_bit)?;
            (slot != INVALID_OFFSET).then_some(slot as usize)
        } else {
            let rank = if b_bit < 32 {
                (self.mask_lo & ((1u32 << b_bit).wrapping_sub(1))).count_ones() as usize
            } else {
                self.mask_lo.count_ones() as usize
                    + (self.mask_hi & ((1u32 << (b_bit - 32)).wrapping_sub(1))).count_ones() as usize
            };
            Some(base + rank)
        }
    }
}

/// One `64×64×64` sector encoded in `brickmap-v1` format.
#[derive(Clone, Debug)]
pub struct BrickmapSector {
    pub sx: i32,
    pub sy: i32,
    pub sz: i32,
    pub lod: u32,
    pub mids: [MidNode; MIDS_PER_SECTOR],
    pub brick_table: Vec<u32>,
    pub bricks: Vec<BrickTopo>,
    pub attr_pool: Vec<u32>,
    pub mip_rgba8: u32,
    pub mip_mat_pbr: u32,
    pub solid_count: u32,
    pub mutable: bool,
}

impl BrickmapSector {
    /// Builds a cold/popcount-compact `brickmap-v1` sector from dense `64³` `SurfaceAttr` voxels
    /// indexed in `tree::at(x, y, z)` (`x + 64 * z + 4096 * y`) order.
    pub fn from_attrs(sx: i32, sy: i32, sz: i32, lod: u32, attrs: &[SurfaceAttr]) -> Self {
        let mut mids = [MidNode::EMPTY; MIDS_PER_SECTOR];
        let mut bricks: Vec<BrickTopo> = Vec::new();
        let mut attr_pool: Vec<u32> = Vec::new();
        let mut dedup: HashMap<Vec<u32>, u32> = HashMap::new();
        let mut sec_r = 0.0f32;
        let mut sec_g = 0.0f32;
        let mut sec_b = 0.0f32;
        let mut sec_rough = 0.0f32;
        let mut sec_met = 0.0f32;
        let mut sec_emi = 0.0f32;
        let mut sec_mat_counts = [0u32; 16];
        let mut sec_solid = 0u32;

        if attrs.len() < SECTOR_SIDE * SECTOR_SIDE * SECTOR_SIDE {
            return Self {
                sx,
                sy,
                sz,
                lod,
                mids,
                brick_table: Vec::new(),
                bricks,
                attr_pool,
                mip_rgba8: 0,
                mip_mat_pbr: 0,
                solid_count: 0,
                mutable: false,
            };
        }

        let mut brick_vals = [SurfaceAttr::EMPTY; VOXELS_PER_BRICK];
        for my in 0..4usize {
            for mz in 0..4usize {
                for mx in 0..4usize {
                    let mid_idx = mx + 4 * mz + 16 * my;
                    let mid_brick_base = bricks.len() as u32;
                    let mut mask_lo = 0u32;
                    let mut mask_hi = 0u32;
                    let mut mid_solid = 0u32;
                    let mut mid_r = 0.0f32;
                    let mut mid_g = 0.0f32;
                    let mut mid_b = 0.0f32;
                    let mut mid_rough = 0.0f32;
                    let mut mid_met = 0.0f32;
                    let mut mid_emi = 0.0f32;
                    let mut mid_mat_counts = [0u32; 16];

                    for by in 0..4usize {
                        for bz in 0..4usize {
                            for bx in 0..4usize {
                                let b_bit = MidNode::bit_index(bx, by, bz);
                                let x0 = mx * MID_SIDE + bx * BRICK_SIDE;
                                let y0 = my * MID_SIDE + by * BRICK_SIDE;
                                let z0 = mz * MID_SIDE + bz * BRICK_SIDE;
                                let mut occ_lo = 0u32;
                                let mut occ_hi = 0u32;
                                let mut solid_n = 0u32;
                                for ly in 0..4usize {
                                    for lz in 0..4usize {
                                        for lx in 0..4usize {
                                            let v = attrs[at(x0 + lx, y0 + ly, z0 + lz)];
                                            let bit = BrickTopo::bit_index(lx, ly, lz);
                                            brick_vals[bit] = v;
                                            if !v.is_empty() {
                                                solid_n += 1;
                                                if bit < 32 {
                                                    occ_lo |= 1u32 << bit;
                                                } else {
                                                    occ_hi |= 1u32 << (bit - 32);
                                                }
                                            }
                                        }
                                    }
                                }
                                if solid_n == 0 {
                                    continue;
                                }
                                if b_bit < 32 {
                                    mask_lo |= 1u32 << b_bit;
                                } else {
                                    mask_hi |= 1u32 << (b_bit - 32);
                                }
                                let (topo, br_r, br_g, br_b, br_rough, br_met, br_emi, br_mat) =
                                    pack_brick(occ_lo, occ_hi, &brick_vals, &mut attr_pool, &mut dedup);
                                bricks.push(topo);
                                mid_solid += solid_n;
                                let w = solid_n as f32;
                                mid_r += br_r * w;
                                mid_g += br_g * w;
                                mid_b += br_b * w;
                                mid_rough += br_rough * w;
                                mid_met += br_met * w;
                                mid_emi += br_emi * w;
                                mid_mat_counts[usize::from(br_mat & 15)] += solid_n;
                            }
                        }
                    }

                    if mid_solid > 0 {
                        let inv = 1.0 / mid_solid as f32;
                        let dom_mat = dominant_material(&mid_mat_counts);
                        mids[mid_idx] = MidNode {
                            mask_lo,
                            mask_hi,
                            brick_table_off: mid_brick_base,
                            solid_count: mid_solid,
                            mip_rgba8: pack_rgba8(
                                mid_r * inv,
                                mid_g * inv,
                                mid_b * inv,
                                mid_solid as f32 / (MID_SIDE * MID_SIDE * MID_SIDE) as f32,
                            ),
                            mip_mat_pbr: pack_mip_mat(
                                mid_rough * inv,
                                mid_met * inv,
                                mid_emi * inv,
                                dom_mat,
                            ),
                            flags: MID_FLAG_COMPACT,
                            _pad: 0,
                        };
                        sec_solid += mid_solid;
                        sec_r += mid_r;
                        sec_g += mid_g;
                        sec_b += mid_b;
                        sec_rough += mid_rough;
                        sec_met += mid_met;
                        sec_emi += mid_emi;
                        for (m, &c) in mid_mat_counts.iter().enumerate() {
                            sec_mat_counts[m] += c;
                        }
                    }
                }
            }
        }

        let (mip_rgba8, mip_mat_pbr) = if sec_solid > 0 {
            let inv = 1.0 / sec_solid as f32;
            (
                pack_rgba8(
                    sec_r * inv,
                    sec_g * inv,
                    sec_b * inv,
                    sec_solid as f32 / (SECTOR_SIDE * SECTOR_SIDE * SECTOR_SIDE) as f32,
                ),
                pack_mip_mat(
                    sec_rough * inv,
                    sec_met * inv,
                    sec_emi * inv,
                    dominant_material(&sec_mat_counts),
                ),
            )
        } else {
            (0, 0)
        };

        Self {
            sx,
            sy,
            sz,
            lod,
            mids,
            brick_table: Vec::new(),
            bricks,
            attr_pool,
            mip_rgba8,
            mip_mat_pbr,
            solid_count: sec_solid,
            mutable: false,
        }
    }

    /// Builds a cold/compact `brickmap-v1` sector from legacy 16-bit `Kind` cells.
    pub fn from_kinds(sx: i32, sy: i32, sz: i32, lod: u32, cells: &[Kind]) -> Self {
        let mut attrs = vec![SurfaceAttr::EMPTY; SECTOR_SIDE * SECTOR_SIDE * SECTOR_SIDE];
        for (dst, &k) in attrs.iter_mut().zip(cells.iter()) {
            if k != 0 {
                *dst = SurfaceAttr::from_kind(k);
            }
        }
        Self::from_attrs(sx, sy, sz, lod, &attrs)
    }

    /// Lazily promotes this cold/compact sector to mutable O(1) 64-slot `brick_table` indirection (#1498).
    pub fn promote_to_mutable(&mut self) {
        if self.mutable {
            return;
        }
        self.brick_table.clear();
        for mid in &mut self.mids {
            if mid.is_empty() || mid.brick_table_off == INVALID_OFFSET {
                continue;
            }
            let compact_base = mid.brick_table_off as usize;
            let table_base = self.brick_table.len() as u32;
            self.brick_table.resize(self.brick_table.len() + BRICKS_PER_MID, INVALID_OFFSET);
            let mut rank = 0usize;
            for b_bit in 0..BRICKS_PER_MID {
                if mid.has_brick(b_bit) {
                    self.brick_table[table_base as usize + b_bit] = (compact_base + rank) as u32;
                    rank += 1;
                }
            }
            mid.brick_table_off = table_base;
            mid.flags = MID_FLAG_MUTABLE;
        }
        self.mutable = true;
    }

    #[inline]
    pub fn sample_attr(&self, lx: usize, ly: usize, lz: usize) -> SurfaceAttr {
        if lx >= SECTOR_SIDE || ly >= SECTOR_SIDE || lz >= SECTOR_SIDE {
            return SurfaceAttr::EMPTY;
        }
        let mid_idx = (lx >> 4) + 4 * (lz >> 4) + 16 * (ly >> 4);
        let mid = self.mids[mid_idx];
        let b_bit = MidNode::bit_index((lx >> 2) & 3, (ly >> 2) & 3, (lz >> 2) & 3);
        let Some(brick_id) = mid.resolve_brick(&self.brick_table, b_bit) else {
            return SurfaceAttr::EMPTY;
        };
        let Some(&brick) = self.bricks.get(brick_id) else {
            return SurfaceAttr::EMPTY;
        };
        brick.sample_attr(&self.attr_pool, lx & 3, ly & 3, lz & 3)
    }

    #[inline]
    pub fn is_solid(&self, lx: usize, ly: usize, lz: usize) -> bool {
        if lx >= SECTOR_SIDE || ly >= SECTOR_SIDE || lz >= SECTOR_SIDE {
            return false;
        }
        let mid_idx = (lx >> 4) + 4 * (lz >> 4) + 16 * (ly >> 4);
        let mid = self.mids[mid_idx];
        let b_bit = MidNode::bit_index((lx >> 2) & 3, (ly >> 2) & 3, (lz >> 2) & 3);
        let Some(brick_id) = mid.resolve_brick(&self.brick_table, b_bit) else {
            return false;
        };
        self.bricks.get(brick_id).is_some_and(|b| b.is_solid(lx & 3, ly & 3, lz & 3))
    }

    /// Unpacks this `brickmap-v1` sector into a [`Scratch`] sector buffer for legacy tree encoding / collision.
    pub fn fill_scratch(&self, s: &mut Scratch) {
        for my in 0..4usize {
            for mz in 0..4usize {
                for mx in 0..4usize {
                    let mid = self.mids[mx + 4 * mz + 16 * my];
                    if mid.is_empty() {
                        continue;
                    }
                    for by in 0..4usize {
                        for bz in 0..4usize {
                            for bx in 0..4usize {
                                let b_bit = MidNode::bit_index(bx, by, bz);
                                let Some(brick_id) = mid.resolve_brick(&self.brick_table, b_bit) else {
                                    continue;
                                };
                                let Some(&brick) = self.bricks.get(brick_id) else {
                                    continue;
                                };
                                if brick.is_empty() {
                                    continue;
                                }
                                let x0 = mx * MID_SIDE + bx * BRICK_SIDE;
                                let y0 = my * MID_SIDE + by * BRICK_SIDE;
                                let z0 = mz * MID_SIDE + bz * BRICK_SIDE;
                                for ly in 0..4usize {
                                    for lz in 0..4usize {
                                        for lx in 0..4usize {
                                            let a = brick.sample_attr(&self.attr_pool, lx, ly, lz);
                                            if !a.is_empty() {
                                                let k = a.to_kind();
                                                if k != 0 {
                                                    s.cells[at(x0 + lx, y0 + ly, z0 + lz)] = k;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// Encodes this sector in compact `BRK1` binary wire format.
    /// Cold/compact sectors omit `brick_table` completely (0 bytes).
    pub fn encode_brk1(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(
            48 + MIDS_PER_SECTOR * 32
                + self.brick_table.len() * 4
                + self.bricks.len() * 16
                + self.attr_pool.len() * 4,
        );
        let flags = u32::from(self.mutable);
        for w in [
            MAGIC_BRK1,
            BRK1_VERSION,
            self.sx as u32,
            self.sy as u32,
            self.sz as u32,
            self.lod,
            flags,
            self.solid_count,
            self.mip_rgba8,
            self.mip_mat_pbr,
            self.bricks.len() as u32,
            self.attr_pool.len() as u32,
            self.brick_table.len() as u32,
            0u32,
        ] {
            out.extend_from_slice(&w.to_le_bytes());
        }
        for m in &self.mids {
            for w in [
                m.mask_lo,
                m.mask_hi,
                m.brick_table_off,
                m.solid_count,
                m.mip_rgba8,
                m.mip_mat_pbr,
                m.flags,
                m._pad,
            ] {
                out.extend_from_slice(&w.to_le_bytes());
            }
        }
        for &slot in &self.brick_table {
            out.extend_from_slice(&slot.to_le_bytes());
        }
        for b in &self.bricks {
            for w in [b.occ_lo, b.occ_hi, b.attr_ref, b.mip_attr] {
                out.extend_from_slice(&w.to_le_bytes());
            }
        }
        for &word in &self.attr_pool {
            out.extend_from_slice(&word.to_le_bytes());
        }
        out
    }

    /// Decodes a `BRK1` binary sector pack with strict bounds validation (never panics).
    pub fn decode_brk1(bytes: &[u8]) -> Option<Self> {
        const HEADER_WORDS: usize = 14;
        const HEADER_BYTES: usize = HEADER_WORDS * 4;
        const MIDS_BYTES: usize = MIDS_PER_SECTOR * 32;
        if bytes.len() < HEADER_BYTES + MIDS_BYTES || bytes.len() % 4 != 0 {
            return None;
        }
        let read_u32 = |off: usize| -> Option<u32> {
            let s = bytes.get(off..off + 4)?;
            Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        };
        if read_u32(0)? != MAGIC_BRK1 || read_u32(4)? != BRK1_VERSION {
            return None;
        }
        let sx = read_u32(8)? as i32;
        let sy = read_u32(12)? as i32;
        let sz = read_u32(16)? as i32;
        let lod = read_u32(20)?;
        if lod > 12 {
            return None;
        }
        let flags = read_u32(24)?;
        let mutable = (flags & 1) != 0;
        let solid_count = read_u32(28)?;
        let mip_rgba8 = read_u32(32)?;
        let mip_mat_pbr = read_u32(36)?;
        let brick_count = read_u32(40)? as usize;
        let attr_words = read_u32(44)? as usize;
        let table_words = read_u32(48)? as usize;
        if brick_count > MAX_BRICKS_PER_SECTOR
            || attr_words > MAX_ATTR_POOL_WORDS
            || table_words > MAX_BRICK_TABLE_WORDS
        {
            return None;
        }
        let expected_bytes = HEADER_BYTES
            .checked_add(MIDS_BYTES)?
            .checked_add(table_words.checked_mul(4)?)?
            .checked_add(brick_count.checked_mul(16)?)?
            .checked_add(attr_words.checked_mul(4)?)?;
        if bytes.len() != expected_bytes {
            return None;
        }

        let mut cursor = HEADER_BYTES;
        let mut mids = [MidNode::EMPTY; MIDS_PER_SECTOR];
        for m in &mut mids {
            m.mask_lo = read_u32(cursor)?;
            m.mask_hi = read_u32(cursor + 4)?;
            m.brick_table_off = read_u32(cursor + 8)?;
            m.solid_count = read_u32(cursor + 12)?;
            m.mip_rgba8 = read_u32(cursor + 16)?;
            m.mip_mat_pbr = read_u32(cursor + 20)?;
            m.flags = read_u32(cursor + 24)?;
            m._pad = read_u32(cursor + 28)?;
            cursor += 32;
            if m.flags & !(MID_FLAG_COMPACT | MID_FLAG_MUTABLE) != 0 {
                return None;
            }
            if m.brick_table_off != INVALID_OFFSET {
                let want_flag = if mutable { MID_FLAG_MUTABLE } else { MID_FLAG_COMPACT };
                if m.flags != want_flag {
                    return None;
                }
                let mid_mutable = mutable;
                let base = m.brick_table_off as usize;
                if mid_mutable {
                    if base.checked_add(BRICKS_PER_MID)? > table_words {
                        return None;
                    }
                } else {
                    let n_children = (m.mask_lo.count_ones() + m.mask_hi.count_ones()) as usize;
                    if base.checked_add(n_children)? > brick_count {
                        return None;
                    }
                }
            }
        }

        let mut brick_table = Vec::with_capacity(table_words);
        for _ in 0..table_words {
            let slot = read_u32(cursor)?;
            if slot != INVALID_OFFSET && (slot as usize) >= brick_count {
                return None;
            }
            brick_table.push(slot);
            cursor += 4;
        }

        let mut bricks = Vec::with_capacity(brick_count);
        for _ in 0..brick_count {
            let topo = BrickTopo {
                occ_lo: read_u32(cursor)?,
                occ_hi: read_u32(cursor + 4)?,
                attr_ref: read_u32(cursor + 8)?,
                mip_attr: read_u32(cursor + 12)?,
            };
            cursor += 16;
            let need = match topo.mode() {
                ATTR_MODE_UNIFORM => 0,
                ATTR_MODE_PALETTE4 => 8,
                ATTR_MODE_PALETTE16 => 24,
                _ => 64,
            };
            if need > 0 && topo.pool_offset().checked_add(need)? > attr_words {
                return None;
            }
            bricks.push(topo);
        }

        let mut attr_pool = Vec::with_capacity(attr_words);
        for _ in 0..attr_words {
            attr_pool.push(read_u32(cursor)?);
            cursor += 4;
        }

        Some(Self {
            sx,
            sy,
            sz,
            lod,
            mids,
            brick_table,
            bricks,
            attr_pool,
            mip_rgba8,
            mip_mat_pbr,
            solid_count,
            mutable,
        })
    }

    /// Applies a `BMD1` dirty-brick delta packet (16-byte header + 16 B/dirty brick) in place,
    /// lazily promoting the sector to mutable mode and rebuilding affected `MidNode` masks & solid counts.
    /// Returns the number of dirty bricks applied, or `None` if the packet is malformed.
    pub fn apply_bmd1(&mut self, bytes: &[u8]) -> Option<usize> {
        let records = decode_bmd1(bytes)?;
        if records.is_empty() {
            return Some(0);
        }
        // Validate every brick_id (and direct-mode attribute consistency) before mutating any state.
        for rec in &records {
            let &b = self.bricks.get(rec.brick_id as usize)?;
            if (rec.occ_lo != 0 || rec.occ_hi != 0) && b.mode() == ATTR_MODE_DIRECT {
                let off = b.pool_offset();
                for bit in 0..64usize {
                    let solid = if bit < 32 {
                        (rec.occ_lo & (1u32 << bit)) != 0
                    } else {
                        (rec.occ_hi & (1u32 << (bit - 32))) != 0
                    };
                    if solid && self.attr_pool.get(off + bit).copied().unwrap_or(0) == 0 && rec.mip_attr == 0 {
                        return None;
                    }
                }
            }
        }
        self.promote_to_mutable();
        for rec in &records {
            let b = &mut self.bricks[rec.brick_id as usize];
            if (rec.occ_lo != 0 || rec.occ_hi != 0) && b.mode() == ATTR_MODE_DIRECT && rec.mip_attr != 0 {
                let off = b.pool_offset();
                for bit in 0..64usize {
                    let solid = if bit < 32 {
                        (rec.occ_lo & (1u32 << bit)) != 0
                    } else {
                        (rec.occ_hi & (1u32 << (bit - 32))) != 0
                    };
                    if solid {
                        if let Some(slot) = self.attr_pool.get_mut(off + bit) {
                            if *slot == 0 {
                                *slot = rec.mip_attr;
                            }
                        }
                    }
                }
            }
            b.occ_lo = rec.occ_lo;
            b.occ_hi = rec.occ_hi;
            b.mip_attr = rec.mip_attr;
        }
        self.rebuild_mid_summaries();
        Some(records.len())
    }

    /// Recomputes `MidNode` masks, solid counts, and area-averaged mips from `bricks`.
    fn rebuild_mid_summaries(&mut self) {
        let mut sec_solid = 0u32;
        let mut sec_r = 0.0f32;
        let mut sec_g = 0.0f32;
        let mut sec_b = 0.0f32;
        let mut sec_rough = 0.0f32;
        let mut sec_met = 0.0f32;
        let mut sec_emi = 0.0f32;
        let mut sec_mats = [0u32; 16];

        for mid in &mut self.mids {
            if mid.brick_table_off == INVALID_OFFSET {
                continue;
            }
            let mut new_lo = 0u32;
            let mut new_hi = 0u32;
            let mut mid_solid = 0u32;
            let mut mid_r = 0.0f32;
            let mut mid_g = 0.0f32;
            let mut mid_b = 0.0f32;
            let mut mid_rough = 0.0f32;
            let mut mid_met = 0.0f32;
            let mut mid_emi = 0.0f32;
            let mut mid_mats = [0u32; 16];

            let mid_mutable = (mid.flags & MID_FLAG_MUTABLE) != 0;
            let table_base = mid.brick_table_off as usize;
            for b_bit in 0..BRICKS_PER_MID {
                let bid = if mid_mutable {
                    let Some(&slot) = self.brick_table.get(table_base + b_bit) else {
                        continue;
                    };
                    if slot == INVALID_OFFSET {
                        continue;
                    }
                    slot as usize
                } else {
                    let Some(bid) = mid.resolve_brick(&self.brick_table, b_bit) else {
                        continue;
                    };
                    bid
                };
                let Some(&b) = self.bricks.get(bid) else {
                    continue;
                };
                let pop = b.popcount();
                if pop == 0 {
                    continue;
                }
                if b_bit < 32 {
                    new_lo |= 1u32 << b_bit;
                } else {
                    new_hi |= 1u32 << (b_bit - 32);
                }
                let ma = SurfaceAttr(b.mip_attr);
                let [r, g, bl] = ma.rgb_linear();
                let w = pop as f32;
                mid_solid += pop;
                mid_r += r * w;
                mid_g += g * w;
                mid_b += bl * w;
                mid_rough += ma.roughness() * w;
                mid_met += ma.metallic() * w;
                mid_emi += ma.emissive() * w;
                mid_mats[usize::from(ma.material() & 15)] += pop;
            }
            mid.mask_lo = new_lo;
            mid.mask_hi = new_hi;
            mid.solid_count = mid_solid;
            if mid_solid > 0 {
                let inv = 1.0 / mid_solid as f32;
                mid.mip_rgba8 = pack_rgba8(
                    mid_r * inv,
                    mid_g * inv,
                    mid_b * inv,
                    mid_solid as f32 / (MID_SIDE * MID_SIDE * MID_SIDE) as f32,
                );
                mid.mip_mat_pbr = pack_mip_mat(
                    mid_rough * inv,
                    mid_met * inv,
                    mid_emi * inv,
                    dominant_material(&mid_mats),
                );
                sec_solid += mid_solid;
                sec_r += mid_r;
                sec_g += mid_g;
                sec_b += mid_b;
                sec_rough += mid_rough;
                sec_met += mid_met;
                sec_emi += mid_emi;
                for (i, &c) in mid_mats.iter().enumerate() {
                    sec_mats[i] += c;
                }
            } else {
                mid.mip_rgba8 = 0;
                mid.mip_mat_pbr = 0;
            }
        }
        self.solid_count = sec_solid;
        if sec_solid > 0 {
            let inv = 1.0 / sec_solid as f32;
            self.mip_rgba8 = pack_rgba8(
                sec_r * inv,
                sec_g * inv,
                sec_b * inv,
                sec_solid as f32 / (SECTOR_SIDE * SECTOR_SIDE * SECTOR_SIDE) as f32,
            );
            self.mip_mat_pbr = pack_mip_mat(
                sec_rough * inv,
                sec_met * inv,
                sec_emi * inv,
                dominant_material(&sec_mats),
            );
        } else {
            self.mip_rgba8 = 0;
            self.mip_mat_pbr = 0;
        }
    }
}

/// One 16-byte dirty brick delta record in a `BMD1` packet.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bmd1Record {
    pub brick_id: u32,
    pub occ_lo: u32,
    pub occ_hi: u32,
    pub mip_attr: u32,
}

/// Encodes dirty brick records into the `BMD1` wire format (16-byte header + 16 B/dirty brick).
pub fn encode_bmd1(records: &[Bmd1Record]) -> Vec<u8> {
    let mut out = Vec::with_capacity(16 + records.len() * 16);
    for w in [MAGIC_BMD1, BMD1_VERSION, records.len() as u32, 0u32] {
        out.extend_from_slice(&w.to_le_bytes());
    }
    for r in records {
        for w in [r.brick_id, r.occ_lo, r.occ_hi, r.mip_attr] {
            out.extend_from_slice(&w.to_le_bytes());
        }
    }
    out
}

/// Decodes and validates a `BMD1` dirty-brick delta packet.
pub fn decode_bmd1(bytes: &[u8]) -> Option<Vec<Bmd1Record>> {
    if bytes.len() < 16 || bytes.len() % 4 != 0 {
        return None;
    }
    let rd = |off: usize| -> u32 {
        u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
    };
    if rd(0) != MAGIC_BMD1 || rd(4) != BMD1_VERSION {
        return None;
    }
    let count = rd(8) as usize;
    if count > MAX_BMD1_DIRTY || bytes.len() != 16usize.checked_add(count.checked_mul(16)?)? {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let base = 16 + i * 16;
        out.push(Bmd1Record {
            brick_id: rd(base),
            occ_lo: rd(base + 4),
            occ_hi: rd(base + 8),
            mip_attr: rd(base + 12),
        });
    }
    Some(out)
}

#[inline]
fn dominant_material(counts: &[u32; 16]) -> u8 {
    let mut best_m = 0u8;
    let mut best_c = 0u32;
    for (m, &c) in counts.iter().enumerate() {
        if c > best_c {
            best_c = c;
            best_m = m as u8;
        }
    }
    best_m
}

/// Shared by BRK1 and live Kind bricks. Index by physical bit, including holes,
/// so a change in occupancy never shifts the attributes of surviving cells.
pub(crate) fn pack_attributes(vals: &[u32; 64], out: &mut [u32; 64]) -> (u32, usize) {
    let mut n = 0;
    let mut indices = [0u32; 64];
    out.fill(0);
    for (bit, &v) in vals.iter().enumerate() {
        if v == 0 { continue; }
        let idx = out[..n].iter().position(|&u| u == v).unwrap_or(n);
        if idx == n {
            if n == 16 {
                *out = *vals;
                return (ATTR_MODE_DIRECT, 64);
            }
            out[n] = v;
            n += 1;
        }
        indices[bit] = idx as u32;
    }
    if n <= 1 { return (ATTR_MODE_UNIFORM, 0); }
    if n <= 4 {
        for (bit, idx) in indices.into_iter().enumerate() {
            out[4 + (bit >> 4)] |= idx << ((bit & 15) * 2);
        }
        (ATTR_MODE_PALETTE4, 8)
    } else {
        for (bit, idx) in indices.into_iter().enumerate() {
            out[16 + (bit >> 3)] |= idx << ((bit & 7) * 4);
        }
        (ATTR_MODE_PALETTE16, 24)
    }
}

fn pack_brick(
    occ_lo: u32,
    occ_hi: u32,
    vals: &[SurfaceAttr; VOXELS_PER_BRICK],
    attr_pool: &mut Vec<u32>,
    dedup: &mut HashMap<Vec<u32>, u32>,
) -> (BrickTopo, f32, f32, f32, f32, f32, f32, u8) {
    let mut first = 0;
    let mut uniform = true;
    let mut sum_r = 0.0f32;
    let mut sum_g = 0.0f32;
    let mut sum_b = 0.0f32;
    let mut sum_rough = 0.0f32;
    let mut sum_met = 0.0f32;
    let mut sum_emi = 0.0f32;
    let mut mat_counts = [0u32; 16];
    let mut rubble_n = 0u32;
    let mut trans_n = 0u32;
    let mut solid_n = 0u32;

    for &a in vals {
        if a.is_empty() {
            continue;
        }
        solid_n += 1;
        let [r, g, b] = a.rgb_linear();
        sum_r += r;
        sum_g += g;
        sum_b += b;
        sum_rough += a.roughness();
        sum_met += a.metallic();
        sum_emi += a.emissive();
        mat_counts[usize::from(a.material() & 15)] += 1;
        if a.is_rubble() {
            rubble_n += 1;
        }
        if a.is_translucent() {
            trans_n += 1;
        }
        if first == 0 { first = a.0; }
        uniform &= first == a.0;
    }

    let inv = 1.0 / solid_n.max(1) as f32;
    let avg_r = sum_r * inv;
    let avg_g = sum_g * inv;
    let avg_b = sum_b * inv;
    let avg_rough = sum_rough * inv;
    let avg_met = sum_met * inv;
    let avg_emi = sum_emi * inv;
    let dom_mat = dominant_material(&mat_counts);

    let mip_attr = if uniform && first != 0 {
        first
    } else {
        let r_s = lin_to_srgb_u8(avg_r) as f32 / 255.0;
        let g_s = lin_to_srgb_u8(avg_g) as f32 / 255.0;
        let b_s = lin_to_srgb_u8(avg_b) as f32 / 255.0;
        SurfaceAttr::pack(
            r_s,
            g_s,
            b_s,
            dom_mat,
            avg_rough,
            avg_met,
            avg_emi,
            rubble_n * 2 >= solid_n,
            trans_n * 2 >= solid_n,
        )
        .0
    };

    let mut packed = [0; VOXELS_PER_BRICK];
    let (mode, len) = pack_attributes(&vals.map(|v| v.0), &mut packed);
    let block = &packed[..len];
    let pool_off = if block.is_empty() {
        0
    } else if let Some(&existing) = dedup.get(block) {
        existing
    } else {
        let off = attr_pool.len() as u32;
        attr_pool.extend_from_slice(block);
        dedup.insert(block.to_vec(), off);
        off
    };

    (
        BrickTopo {
            occ_lo,
            occ_hi,
            attr_ref: BrickTopo::make_attr_ref(mode, pool_off),
            mip_attr,
        },
        avg_r,
        avg_g,
        avg_b,
        avg_rough,
        avg_met,
        avg_emi,
        dom_mat,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brickmap_structs_match_1498_gpu_sizes() {
        assert_eq!(std::mem::size_of::<SurfaceAttr>(), 4);
        assert_eq!(std::mem::size_of::<BrickTopo>(), 16);
        assert_eq!(std::mem::size_of::<MidNode>(), 32);
        assert_eq!(std::mem::size_of::<Bmd1Record>(), 16);
    }

    #[test]
    fn brickmap_brk1_and_bmd1_roundtrip_and_lazy_promotion() {
        let mut attrs = vec![SurfaceAttr::EMPTY; SECTOR_SIDE * SECTOR_SIDE * SECTOR_SIDE];
        let brick_a = SurfaceAttr::pack(0.7, 0.3, 0.2, kinds::BRICK, 0.85, 0.0, 0.0, false, false);
        let plaster = SurfaceAttr::pack(0.9, 0.85, 0.72, kinds::PLASTER, 0.75, 0.0, 0.0, false, false);
        let glass = SurfaceAttr::pack(0.4, 0.6, 0.75, kinds::GLASS, 0.08, 0.0, 0.0, false, true);

        // Uniform brick at (0..4, 0..4, 0..4)
        for y in 0..4 {
            for z in 0..4 {
                for x in 0..4 {
                    attrs[at(x, y, z)] = brick_a;
                }
            }
        }
        // Palette-4 brick at (4..8, 0..4, 0..4)
        for y in 0..4 {
            for z in 0..4 {
                for x in 4..8 {
                    attrs[at(x, y, z)] = if (x + y + z) % 3 == 0 {
                        glass
                    } else if (x + y) % 2 == 0 {
                        plaster
                    } else {
                        brick_a
                    };
                }
            }
        }

        let sec = BrickmapSector::from_attrs(1, 0, -2, 0, &attrs);
        assert!(!sec.mutable, "freshly packed sector must stay cold/compact");
        assert!(sec.brick_table.is_empty(), "cold sector must allocate 0 brick_table words");
        assert_eq!(sec.bricks.len(), 2);
        assert_eq!(sec.bricks[0].mode(), ATTR_MODE_UNIFORM);
        assert_eq!(sec.bricks[1].mode(), ATTR_MODE_PALETTE4);
        assert_eq!(sec.solid_count, 128);
        assert_eq!(sec.sample_attr(0, 0, 0), brick_a);
        assert_eq!(sec.sample_attr(4, 0, 0), plaster);
        assert_eq!(sec.sample_attr(5, 0, 0), brick_a);
        assert_eq!(sec.sample_attr(6, 0, 0), glass);
        assert_eq!(sec.sample_attr(10, 10, 10), SurfaceAttr::EMPTY);

        // BRK1 wire round-trip
        let wire = sec.encode_brk1();
        let mut decoded = BrickmapSector::decode_brk1(&wire).expect("valid BRK1 decodes");
        assert!(!decoded.mutable);
        assert_eq!(decoded.solid_count, 128);
        assert_eq!(decoded.sample_attr(4, 0, 0), plaster);
        assert_eq!(decoded.sample_attr(5, 0, 0), brick_a);
        assert_eq!(decoded.sample_attr(6, 0, 0), glass);

        // BMD1 delta patch carves half of brick 0 and lazily promotes to mutable
        let delta = encode_bmd1(&[Bmd1Record {
            brick_id: 0,
            occ_lo: 0,
            occ_hi: u32::MAX,
            mip_attr: brick_a.0,
        }]);
        assert_eq!(decoded.apply_bmd1(&delta), Some(1));
        assert!(decoded.mutable);
        assert_eq!(decoded.sample_attr(0, 0, 0), SurfaceAttr::EMPTY);

        // M1 regression: emptying a brick completely via BMD1 and then refilling it via a second BMD1
        // must restore its MidNode occupancy bit and solidity.
        assert!(decoded.mutable, "BMD1 apply must promote sector to mutable brick_table");
        assert!(!decoded.brick_table.is_empty());
        assert_eq!(decoded.solid_count, 96);
        assert!(!decoded.is_solid(0, 0, 0));
        assert!(decoded.is_solid(0, 2, 0));

        // M1 regression: emptying a brick completely and later refilling it via BMD1 must restore visibility.
        let clear_all = encode_bmd1(&[Bmd1Record {
            brick_id: 0,
            occ_lo: 0,
            occ_hi: 0,
            mip_attr: 0,
        }]);
        assert_eq!(decoded.apply_bmd1(&clear_all), Some(1));
        assert_eq!(decoded.sample_attr(0, 0, 0), SurfaceAttr::EMPTY);
        assert_eq!(decoded.sample_attr(0, 2, 0), SurfaceAttr::EMPTY);
        assert_eq!(decoded.solid_count, 64);
        let refill = encode_bmd1(&[Bmd1Record {
            brick_id: 0,
            occ_lo: 1,
            occ_hi: 0,
            mip_attr: brick_a.0,
        }]);
        assert_eq!(decoded.apply_bmd1(&refill), Some(1));
        assert_eq!(decoded.sample_attr(0, 0, 0), brick_a);
        assert_eq!(decoded.solid_count, 65);

        // H4 regression: BRK1 header mutable=0 with a MidNode claiming MID_FLAG_MUTABLE must be rejected cleanly.
        let mut corrupt = wire.clone();
        // MidNode 0 flags live at offset 56 + 24 = 80
        corrupt[80..84].copy_from_slice(&MID_FLAG_MUTABLE.to_le_bytes());
        assert!(BrickmapSector::decode_brk1(&corrupt).is_none());

        // Corrupt / truncated packets rejected cleanly without panicking
        assert!(BrickmapSector::decode_brk1(&wire[..wire.len() - 4]).is_none());
        assert!(decode_bmd1(&delta[..8]).is_none());
        let bad_delta = encode_bmd1(&[Bmd1Record {
            brick_id: 999,
            occ_lo: 0,
            occ_hi: 0,
            mip_attr: 0,
        }]);
        assert_eq!(decoded.apply_bmd1(&bad_delta), None);
    }
}
