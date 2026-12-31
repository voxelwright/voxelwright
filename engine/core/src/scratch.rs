//! A sector being made: its cells laid out flat, and the shapes that fill them. Shapes are told
//! in the world's finest cells; the scratch may be coarser (a far copy), so each fill says how a
//! shape that is thinner than a coarse cell is to be treated.

use crate::hash::hash3;
use crate::kinds::{crumbles, gives, material};
use crate::subsurface;
use crate::tree::{CELLS, Kind, SIDE, at};

/// A row of cells of one kind along x, in the finest cells: from `x0` up to but not `x1`, at `y` and `z`. Kind 0 empties them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Run {
    pub x0: i32,
    pub x1: i32,
    pub y: i32,
    pub z: i32,
    pub kind: Kind,
}

/// An axis-aligned box of cells of one kind (`x0..x1`, `y0..y1`, `z0..z1`, half-open, finest cells). Kind 0 empties them.
/// Encodes large-scale clearing edits (such as skyscraper collapse waves) 64-500x more compactly than 1-cell `Run`s.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BoxRun {
    pub x0: i32,
    pub x1: i32,
    pub y0: i32,
    pub y1: i32,
    pub z0: i32,
    pub z1: i32,
    pub kind: Kind,
}

/// A horizontal quarter-cell slab inside one sector cell: `0..fill` quarters filled with `kind`, `fill..4` air.
/// Used by procedural Bay road/pavement/bank grading so horizontal slabs skip intermediate `Run` lists and block scans.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FineSlab {
    pub cell: u32,
    pub fill: u8,
    pub kind: Kind,
}

/// How a shape meets cells bigger than its detail.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Meet {
    /// Every cell the shape touches: a wall stays a wall however coarse.
    Touch,
    /// Cells whose middle is in the shape: trim and panes come and go fairly.
    Middle,
    /// Only cells wholly inside the shape: hollowing never eats the wall round it.
    Within,
}

/// How many blocks of finer cells one sector may hold (#259), and how many of its cells one edit of finer cells may
/// reach. An edit that would pass either is refused there whole (`Scratch::fine_runs`). So while an edit is tried
/// the scratch holds at most twice this many blocks, each 1 KiB.
pub const FINE_BLOCKS: usize = 16384;
/// How many words a sector's tree may be. One with no finer cells is never over `PLAIN_WORDS`; an edit of finer
/// cells whose blocks and their leaves' tables could take the tree past this is refused there whole.
pub const TREE_WORDS: usize = 1 << 19;
/// The most words a tree of cells alone can be: the root, 64 mids, 4,096 leaves, and every cell's kind (tree.rs).
pub const PLAIN_WORDS: usize = 4 + 4 * 64 + 4 * 4096 + CELLS / 2;
/// How many blocks' room a scratch keeps from one sector to the next: more is given back when the next is begun.
const KEPT_BLOCKS: usize = 1024;
const NONE: u32 = u32::MAX;
/// High bit on `Scratch::words[slot]` marking a fine block known to be constant in every 2×2×2 sub-block
/// (all quarter-cell blocks and quarter-cell slabs), letting `tree::encode_fine_with_words` skip `alike_in_twos`.
pub(crate) const COARSE_BLOCK_BIT: u32 = 1 << 31;
/// High bit on `Scratch::fine_of` slot values indicating a compact 4×4×4 quarter block stored directly in
/// `Scratch::fine_q` (128 bytes) instead of expanded 8×8×8 `Scratch::fine` (1024 bytes).
pub(crate) const QUARTER_SLOT_BIT: u32 = 1 << 31;
const BLOCK_WORDS_MASK: u32 = 0x7FFF_FFFF;

pub struct Scratch {
    pub cells: Vec<Kind>,
    /// The sector's low corner, in its own (perhaps coarse) cells.
    pub low: [i32; 3],
    /// How many times a cell's edge has doubled: 0 is the world's finest.
    pub lod: u32,
    /// Whether cells may hold finer cells (#259, the page's `bricks`): where they may not, an edit of finer cells is
    /// refused whole and the sector is what it would be without it.
    pub finer: bool,
    /// Whether procedural visual sub-cell detail (`bay::fill`'s 2.5 cm road/bank grades, 1.25 cm kerbs, fine cables)
    /// is emitted when `finer` is true. True for rendering (`make_sector`); false for `Ground` (`bodies.rs`) so
    /// edited sectors stay identical to `bay::kind_single` / `bay::solid_single` on every unedited cell while still
    /// applying user `Edit::Fine` edits (#431).
    pub fine_detail: bool,
    /// In how many of the finest boxes a generated building's cells may hold quarters (2.5 cm parts of a front at a
    /// 10 cm cell, 5 cm at 20 cm): `landmarks::REALM_MOST` lets no more than two. They are most of what a city street
    /// takes of the brick pool, so a small pool has fewer (the page's `houseQuarters`, #2844). A landmark's own stay.
    pub house_quarters: u32,
    /// How many edits of finer cells this sector refused: the switch is off, or a limit above.
    pub refused: u32,
    /// Cells that hold finer cells (kinds.rs FINE): which block each such cell has (by its place in `cells`), and the
    /// blocks, each 8 x 8 x 8 kinds at x + 8 z + 64 y. A cell of quarter cells is written here two times each way;
    /// the tree says which it is (tree.rs `encode_fine`). A cell has the mark only while it has a block here that is
    /// neither empty nor all one kind: `fine_runs` alone gives the mark, and no shape or edit can (`plain`). A cell
    /// that lost its mark to a later shape may still be listed until the next edit of finer cells.
    pub fine_of: std::collections::HashMap<u32, u32, std::hash::BuildHasherDefault<crate::bodies::Mix>>,
    pub fine: Vec<[Kind; 512]>,
    /// Cells with a few finer cells of a whole building in them and nothing else: a moulding, a sash, the lip of a shelf.
    /// They are air to a body and to what holds things up, so no edit takes them. They go with what they are on
    /// (`drop_thin`).
    thin: Vec<Thin>,
    /// Blocks of `fine` that are no cell's, to be used again; how many words each block is in the tree; the cells an
    /// edit being tried reaches, a bit each; and what it changed: the cell, what it was, its block before and now.
    spare: Vec<u32>,
    words: Vec<u32>,
    /// Compact 4×4×4 quarter blocks used by `make_sector` (`quarter_compact == true`) to avoid 8× expansion to 512 cells.
    pub(crate) quarter_compact: bool,
    /// Whether `bay::make_clipped` should populate `thin` via `keep_thin` (only needed when edits may run `drop_thin`).
    pub(crate) track_thin: bool,
    fine_q: Vec<[Kind; 64]>,
    words_q: Vec<u32>,
    spare_q: Vec<u32>,
    q_evals: Vec<(Kind, u32)>,
    reached: Vec<u64>,
    tried: Vec<(u32, Kind, u32, u32)>,
    /// For a coarse copy taking rows (`rows`) or boxes (`boxes`): sparse per-cell emptied counts and cleared-part
    /// bitmasks (`FastMap` avoids allocating 5 MB of dense 262,144-entry arrays for a few dozen edited cells, #544).
    emptied_sparse: std::collections::HashMap<u32, ([u32; 3], u64), std::hash::BuildHasherDefault<crate::bodies::Mix>>,
    /// Whether a coarse copy (lod 1 to 10) keeps `occ`: set by `fill_of` for a sector that takes rows, before the
    /// town's shapes are made (#254). A coarse cell stands for a thing that may fill only a corner of it (a wall
    /// touches); rows emptying that corner are a small part of the cell, so without knowing what was there the cell
    /// stays solid in the air after what it stood for was lifted away.
    pub track_occ: bool,
    /// Where in each coarse cell the shapes put something (`grid`: 2 a side at lod 1, 4 coarser): a bit is set if a
    /// shape reached any of the finest cells it covers, and cleared only by a shape of kind 0 that covered it all.
    occ: Vec<u64>,
    /// Lazy per-cell glazing tint (`1..=241`, `0` = untinted) with sparse 4³ brick and 16³ mid masks (#2580).
    glass_tints: GlassTints,
}

/// Directory `(mid, brick)` indices (`0..64`, `0..64`, matching `paged::codec::brick_id`)
/// for a flat sector cell index `i = at(x, y, z)`.
#[inline]
const fn cell_brick_mb(i: usize) -> (usize, usize) {
    let x = i & 63;
    let z = (i >> 6) & 63;
    let y = (i >> 12) & 63;
    let m = (x >> 4) | ((z >> 4) << 2) | ((y >> 4) << 4);
    let b = ((x >> 2) & 3) | (((z >> 2) & 3) << 2) | (((y >> 2) & 3) << 4);
    (m, b)
}

/// A pane's coat: its tint, and in the high byte the bearing of the wall it is set in, that a mirror needs and no count of the
/// cells round it tells (#2580). `n` is a level normal of the wall, whichever of its two sides. There are 127 of them to the
/// half turn, from 1, and 0 where it is not known.
pub fn coat(tint: u8, n: [f32; 2]) -> u16 {
    let turn = n[0].atan2(n[1]).rem_euclid(std::f32::consts::PI) * (127.0 / std::f32::consts::PI);
    u16::from(tint) | (1 + turn.round() as u16 % 127) << 8
}

/// Lazy per-cell glazing tint storage with sparse brick masks.
/// Stock sectors never allocate `tints`; sector reuse clears only dirty bricks.
struct GlassTints {
    tints: Vec<u16>,
    bricks: [u64; 64],
    mids: u64,
}

impl GlassTints {
    fn new() -> Self {
        Self { tints: Vec::new(), bricks: [0; 64], mids: 0 }
    }

    #[inline]
    fn any(&self) -> bool {
        self.mids != 0
    }

    #[inline]
    fn mid_mask(&self, m: usize) -> u64 {
        self.bricks.get(m).copied().unwrap_or(0)
    }

    #[inline]
    fn get(&self, i: usize) -> u16 {
        if self.mids == 0 {
            return 0;
        }
        self.tints.get(i).copied().unwrap_or(0)
    }

    #[inline]
    fn set(&mut self, i: usize, coat: u16) {
        if i >= CELLS {
            return;
        }
        if !(1..=241).contains(&(coat & 255)) {
            self.clear_cell(i);
            return;
        }
        if self.tints.len() < CELLS {
            self.tints.clear();
            self.tints.reserve_exact(CELLS);
            self.tints.resize(CELLS, 0);
        }
        let (m, b) = cell_brick_mb(i);
        self.tints[i] = coat;
        self.bricks[m] |= 1u64 << b;
        self.mids |= 1u64 << m;
    }

    fn clear(&mut self) {
        let mut mids = self.mids;
        if mids == 0 {
            return;
        }
        while mids != 0 {
            let m = mids.trailing_zeros() as usize;
            mids &= mids - 1;
            let mx = (m & 3) * 16;
            let mz = ((m >> 2) & 3) * 16;
            let my = ((m >> 4) & 3) * 16;
            let mut bricks = self.bricks[m];
            self.bricks[m] = 0;
            while bricks != 0 {
                let b = bricks.trailing_zeros() as usize;
                bricks &= bricks - 1;
                let base = at(mx + (b & 3) * 4, my + ((b >> 4) & 3) * 4, mz + ((b >> 2) & 3) * 4);
                for dy in 0..4 {
                    for dz in 0..4 {
                        let row = base + at(0, dy, dz);
                        self.tints[row..row + 4].fill(0);
                    }
                }
            }
        }
        self.mids = 0;
    }

    #[inline]
    fn brick_has_any(&self, m: usize, b: usize) -> bool {
        let base = at(
            (m & 3) * 16 + (b & 3) * 4,
            ((m >> 4) & 3) * 16 + ((b >> 4) & 3) * 4,
            ((m >> 2) & 3) * 16 + ((b >> 2) & 3) * 4,
        );
        for dy in 0..4 {
            for dz in 0..4 {
                let row = base + at(0, dy, dz);
                if self.tints[row..row + 4] != [0; 4] {
                    return true;
                }
            }
        }
        false
    }

    #[inline]
    fn prune_brick(&mut self, m: usize, b: usize) {
        if !self.brick_has_any(m, b) {
            self.bricks[m] &= !(1u64 << b);
            if self.bricks[m] == 0 {
                self.mids &= !(1u64 << m);
            }
        }
    }

    #[inline]
    fn clear_cell(&mut self, i: usize) {
        if self.mids == 0 || i >= CELLS {
            return;
        }
        let (m, b) = cell_brick_mb(i);
        if (self.bricks[m] >> b) & 1 != 0 && self.tints[i] != 0 {
            self.tints[i] = 0;
            self.prune_brick(m, b);
        }
    }

    #[inline]
    fn clear_row(&mut self, x0: usize, x1: usize, y: usize, z: usize) {
        if self.mids == 0 || x0 >= x1 {
            return;
        }
        let my = y >> 4;
        let mz = z >> 4;
        let by = (y >> 2) & 3;
        let bz = (z >> 2) & 3;
        for bx in (x0 >> 2)..=((x1 - 1) >> 2) {
            let m = (bx >> 2) | (mz << 2) | (my << 4);
            let b = (bx & 3) | (bz << 2) | (by << 4);
            if (self.bricks[m] >> b) & 1 == 0 {
                continue;
            }
            let lx0 = x0.max(bx * 4);
            let lx1 = x1.min(bx * 4 + 4);
            let row = at(lx0, y, z);
            let len = lx1 - lx0;
            if self.tints[row..row + len].iter().any(|&v| v != 0) {
                self.tints[row..row + len].fill(0);
                self.prune_brick(m, b);
            }
        }
    }

    fn clear_box(&mut self, x0: usize, x1: usize, y0: usize, y1: usize, z0: usize, z1: usize) {
        if self.mids == 0 || x0 >= x1 || y0 >= y1 || z0 >= z1 {
            return;
        }
        for by in (y0 >> 2)..=((y1 - 1) >> 2) {
            let my = by >> 2;
            let ly0 = y0.max(by * 4);
            let ly1 = y1.min(by * 4 + 4);
            for bz in (z0 >> 2)..=((z1 - 1) >> 2) {
                let mz = bz >> 2;
                let lz0 = z0.max(bz * 4);
                let lz1 = z1.min(bz * 4 + 4);
                for bx in (x0 >> 2)..=((x1 - 1) >> 2) {
                    let m = (bx >> 2) | (mz << 2) | (my << 4);
                    let b = (bx & 3) | ((bz & 3) << 2) | ((by & 3) << 4);
                    if (self.bricks[m] >> b) & 1 == 0 {
                        continue;
                    }
                    let lx0 = x0.max(bx * 4);
                    let lx1 = x1.min(bx * 4 + 4);
                    let len = lx1 - lx0;
                    let mut cleared = false;
                    for y in ly0..ly1 {
                        for z in lz0..lz1 {
                            let row = at(lx0, y, z);
                            if self.tints[row..row + len].iter().any(|&v| v != 0) {
                                self.tints[row..row + len].fill(0);
                                cleared = true;
                            }
                        }
                    }
                    if cleared {
                        self.prune_brick(m, b);
                    }
                }
            }
        }
    }
}

/// How a coarse cell `lod` times coarser is cut for `Scratch::occ`: how many parts a side, and how many times the
/// finest cell's edge one part's is doubled. At lod 1 a part is a finest cell, bit `x + 2 z + 4 y`; coarser it is
/// one of 4 x 4 x 4, bit `x + 4 z + 16 y`.
#[inline]
fn grid(lod: u32) -> (u32, u32) {
    if lod == 1 { (2, 0) } else { (4, lod - 2) }
}

/// The bits from `a` up to but not `b`.
#[inline]
fn ones(a: u32, b: u32) -> u64 {
    if b <= a {
        0
    } else if b - a >= 64 {
        !0
    } else {
        ((1u64 << (b - a)) - 1) << a
    }
}

/// How far apart two places are, squared: an edit's ball may be anywhere, so it stops at the end of the numbers.
#[inline]
fn apart(dx: i64, dy: i64, dz: i64) -> i64 {
    dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy)).saturating_add(dz.saturating_mul(dz))
}

/// Precomputed squared-radius bounds for a blast of radius `r`, eliminating per-voxel `hash3` calls
/// outside each material's ragged shell while remaining bit-exact with [`blown`].
pub(crate) struct BlastBounds {
    pub centre: [i64; 3],
    pub r: i64,
    pub seed: u32,
    pub max_reach: i64,
    pub max_reach2: i64,
    pub min_r2: [i64; 16],
    pub max_r2: [i64; 16],
    pub min_pos: [bool; 16],
    /// Ground at or under this height stands whatever the blast (`subsurface::BEDROCK_Y`).
    bedrock: i64,
}

impl BlastBounds {
    pub(crate) fn new(centre: [i32; 3], r: i32, seed: u32) -> Self {
        let r64 = r as i64;
        let max_reach = if r64 > 0 { r64 * 44 / 16 + 1 } else { 0 };
        let (mut min_r2, mut max_r2, mut min_pos) = ([0i64; 16], [0i64; 16], [false; 16]);
        if r64 > 0 {
            for m in 0..16u8 {
                let g = gives(m) as i64 * 8;
                let cr = crumbles(m) as i64;
                let lo = r64 * (g - cr * 8) / 128;
                let hi = r64 * (g + cr * 7) / 128;
                if lo > 0 {
                    min_pos[m as usize] = true;
                    min_r2[m as usize] = lo.saturating_mul(lo);
                }
                if hi > 0 {
                    max_r2[m as usize] = hi.saturating_mul(hi);
                }
            }
        }
        BlastBounds {
            centre: centre.map(|v| v as i64),
            r: r64,
            seed,
            max_reach,
            max_reach2: max_reach.saturating_mul(max_reach),
            min_r2,
            max_r2,
            min_pos,
            bedrock: subsurface::local_bedrock_y().into(),
        }
    }

    #[inline]
    pub(crate) fn hits(&self, wx: i64, wy: i64, wz: i64, d2: i64, kind: Kind) -> bool {
        let m = material(kind) as usize;
        if d2 > self.max_r2[m] || (wy <= self.bedrock && subsurface::natural(m as u8)) {
            return false;
        }
        if self.min_pos[m] && d2 <= self.min_r2[m] {
            return true;
        }
        let lump = (hash3((wx >> 1) as i32, (wy >> 1) as i32, (wz >> 1) as i32, self.seed) & 15) as i64 - 8;
        let out = self.r * (gives(m as u8) as i64 * 8 + crumbles(m as u8) as i64 * lump) / 128;
        out > 0 && d2 <= out.saturating_mul(out)
    }
}

/// Maximum blast radius supported by the brick-relative `i32` rule without intermediate overflow
/// (`max_reach = (8192 * 44) / 16 + 1 = 22529`, `3 * (22529 + 3)^2 = 1_523_073_072 <= i32::MAX`).
pub const BLAST_I32_MAX_RADIUS: i32 = 8192;

/// Maximum reach of a blast of radius `r` (glass gives 44/16 of `r`, plus 1 cell margin), in L0 cells.
#[inline]
pub const fn blast_max_reach_i32(r: i32) -> i32 {
    if r > 0 { (r * 44) / 16 + 1 } else { 0 }
}

/// Single deterministic voxel blast test in brick-relative `i32` arithmetic (#1765).
///
/// Mirrors the WGSL GPU prediction compute shader bit-for-bit with zero `f32`/`i64` intermediates, but that ground in
/// the bedrock (`subsurface::BEDROCK_Y`) is never hit, which the shader's short-lived picture does not know (#2540):
/// - `brick_origin`: world-space L0 cell origin of the `4³` brick (each coordinate a multiple of 4).
/// - `local`: voxel offset inside the brick (`0..=3` each axis).
/// - `mat`: 4-bit physical material class (`0..=15`, resolved per voxel from `Kind` or `SurfaceAttr`).
/// - `rel`: `brick_origin - centre` in `i32` (caller must verify `rel` lies within `[-max_reach - 3, max_reach]`).
/// - `r`: blast radius in L0 cells (`0 < r <= BLAST_I32_MAX_RADIUS`).
/// - `seed`: `lumps(&centre)`.
#[inline]
pub fn blast_hits_i32(
    brick_origin: [i32; 3],
    local: [i32; 3],
    mat: u8,
    rel: [i32; 3],
    r: i32,
    seed: u32,
) -> bool {
    if r <= 0 || r > BLAST_I32_MAX_RADIUS {
        return false;
    }
    let m = mat & 15;
    let g = gives(m);
    if g <= 0 {
        return false;
    }
    let dx = rel[0] + local[0];
    let dy = rel[1] + local[1];
    let dz = rel[2] + local[2];
    let max_reach = blast_max_reach_i32(r);
    if dx < -max_reach || dx > max_reach || dy < -max_reach || dy > max_reach || dz < -max_reach || dz > max_reach {
        return false;
    }
    let d2 = dx * dx + dy * dy + dz * dz;
    // `brick_origin` is a multiple of 4, so `(brick_origin[a] + local[a]) >> 1 == (brick_origin[a] >> 1) + (local[a] >> 1)`
    // identically for both positive and negative coordinates.
    let hx = (brick_origin[0] >> 1) + (local[0] >> 1);
    let hy = (brick_origin[1] >> 1) + (local[1] >> 1);
    let hz = (brick_origin[2] >> 1) + (local[2] >> 1);
    let lump = (hash3(hx, hy, hz, seed) & 15) as i32 - 8;
    let factor = g * 8 + crumbles(m) * lump;
    if factor <= 0 {
        return false;
    }
    let out = (r * factor) >> 7;
    out > 0 && d2 <= out * out && !(subsurface::natural(m) && brick_origin[1] + local[1] <= subsurface::local_bedrock_y())
}

/// Evaluates [`blast_hits_i32`] for a single world-space L0 cell `pos` and material `mat`.
#[inline]
pub fn blast_cell_hits_i32(pos: [i32; 3], mat: u8, centre: [i32; 3], r: i32, seed: u32) -> bool {
    if r <= 0 || r > BLAST_I32_MAX_RADIUS {
        return false;
    }
    let brick_origin = [pos[0] & !3, pos[1] & !3, pos[2] & !3];
    let local = [pos[0] & 3, pos[1] & 3, pos[2] & 3];
    let max_reach = blast_max_reach_i32(r);
    let limit = max_reach + 3;
    let (Some(rx), Some(ry), Some(rz)) = (
        brick_origin[0].checked_sub(centre[0]),
        brick_origin[1].checked_sub(centre[1]),
        brick_origin[2].checked_sub(centre[2]),
    ) else {
        return false;
    };
    if rx < -limit || rx > max_reach || ry < -limit || ry > max_reach || rz < -limit || rz > max_reach {
        return false;
    }
    blast_hits_i32(brick_origin, local, mat, [rx, ry, rz], r, seed)
}

/// Evaluates the single deterministic blast rule across one `4³` brick (`bit = lx + 4*lz + 16*ly`)
/// in brick-relative `i32` arithmetic, resolving material class per voxel for mixed-material bricks.
/// Returns the 64-bit mask of occupied voxels carved to air.
pub fn blast_brick_mask_i32(
    brick_origin: [i32; 3],
    occ: u64,
    materials: &[u8; 64],
    centre: [i32; 3],
    r: i32,
    seed: u32,
) -> u64 {
    if occ == 0 || r <= 0 || r > BLAST_I32_MAX_RADIUS {
        return 0;
    }
    let max_reach = blast_max_reach_i32(r);
    let limit = max_reach + 3;
    let (Some(rx), Some(ry), Some(rz)) = (
        brick_origin[0].checked_sub(centre[0]),
        brick_origin[1].checked_sub(centre[1]),
        brick_origin[2].checked_sub(centre[2]),
    ) else {
        return 0;
    };
    if rx < -limit || rx > max_reach || ry < -limit || ry > max_reach || rz < -limit || rz > max_reach {
        return 0;
    }
    let rel = [rx, ry, rz];
    let mut carved = 0u64;
    let mut rem = occ;
    while rem != 0 {
        let bit = rem.trailing_zeros() as usize;
        rem &= rem - 1;
        let local = [(bit & 3) as i32, ((bit >> 4) & 3) as i32, ((bit >> 2) & 3) as i32];
        if blast_hits_i32(brick_origin, local, materials[bit], rel, r, seed) {
            carved |= 1u64 << bit;
        }
    }
    carved
}

/// Whether a blast of radius `r` at `centre` empties a cell of `kind` whose middle is `at`: each material as far out
/// as it gives (kinds.rs), the edge left ragged by `seed` where it crumbles. Cells in fours share a number, so the
/// edge breaks in pieces bigger than a cell.
#[inline]
pub(crate) fn blown(at: [i64; 3], kind: Kind, centre: [i64; 3], r: i64, seed: u32) -> bool {
    let m = material(kind);
    if subsurface::natural(m) && at[1] <= subsurface::local_bedrock_y().into() {
        return false;
    }
    let lump = (hash3((at[0] >> 1) as i32, (at[1] >> 1) as i32, (at[2] >> 1) as i32, seed) & 15) as i64 - 8;
    let out = r * (gives(m) as i64 * 8 + crumbles(m) as i64 * lump) / 128;
    out > 0 && apart(at[0] - centre[0], at[1] - centre[1], at[2] - centre[2]) <= out.saturating_mul(out)
}

/// The whole number whose square is the most that is not over `v` (which is not below zero).
fn root(v: i64) -> i64 {
    let v = v.min(1 << 62);
    let mut w = (v as f64).sqrt() as i64;
    while w.saturating_mul(w) > v {
        w -= 1;
    }
    while (w + 1).saturating_mul(w + 1) <= v {
        w += 1;
    }
    w
}

/// Sets a line of cells at height `y` (the finest cells') as an edit does: ground in the bedrock is not emptied.
#[inline]
fn put(cells: &mut [Kind], kind: Kind, y: i64) {
    if kind != 0 || y > subsurface::local_bedrock_y().into() {
        cells.fill(kind);
        return;
    }
    for c in cells {
        if !subsurface::held(*c) {
            *c = 0;
        }
    }
}

/// A kind as a shape or an edit may give it to a cell: without the mark of finer cells, which is the scratch's own.
#[inline]
pub const fn plain(kind: Kind) -> Kind {
    kind & !crate::kinds::FINE
}

/// Both the sector and the adjacent grade guard use the same 8³ block.
#[inline]
fn paint_fine_row(b: &mut [Kind; 512], from: usize, to: usize, ly: usize, lz: usize, wide: usize, kind: Kind) {
    for dy in 0..wide {
        for dz in 0..wide {
            let line = 8 * (lz + dz) + 64 * (ly + dy);
            b[line + from..line + to].fill(kind);
        }
    }
}

fn quarter_kind_and_words(q: &[Kind; 64]) -> (Kind, u32) {
    use crate::kinds::FINE;
    // Fast register path for the overwhelming majority of quarter blocks (0, 1, or 2 non-zero kinds).
    let (mut k0, mut c0) = (0 as Kind, 0u8);
    let (mut k1, mut c1) = (0 as Kind, 0u8);
    let mut non_zero = 0u32;
    for (idx, &k) in q.iter().enumerate() {
        if k == 0 {
            continue;
        }
        non_zero += 1;
        if k == k0 {
            c0 += 1;
        } else if k0 == 0 {
            k0 = k;
            c0 = 1;
        } else if k == k1 {
            c1 += 1;
        } else if k1 == 0 {
            k1 = k;
            c1 = 1;
        } else {
            // 3+ distinct non-zero kinds: preserve exact first-appearance order and finish in a small stack table.
            let mut uniq = [(0 as Kind, 0u8); 64];
            uniq[0] = (k0, c0);
            uniq[1] = (k1, c1);
            uniq[2] = (k, 1);
            let mut ulen = 3usize;
            for &rk in &q[idx + 1..] {
                if rk == 0 {
                    continue;
                }
                non_zero += 1;
                let mut found = false;
                for slot in &mut uniq[..ulen] {
                    if slot.0 == rk {
                        slot.1 += 1;
                        found = true;
                        break;
                    }
                }
                if !found {
                    uniq[ulen] = (rk, 1);
                    ulen += 1;
                }
            }
            let (mut best, mut best_n) = (0 as Kind, 0u8);
            for &(uk, cnt) in &uniq[..ulen] {
                if cnt >= best_n {
                    best = uk;
                    best_n = cnt;
                }
            }
            return (best | FINE, 3 + non_zero.div_ceil(2));
        }
    }
    if k0 == 0 {
        return (0, 0);
    }
    if k1 == 0 {
        if c0 == 64 {
            return (k0, 0);
        }
        return (k0 | FINE, 3);
    }
    let best = if c1 >= c0 { k1 } else { k0 };
    (best | FINE, 3 + non_zero.div_ceil(2))
}

fn expand_quarter_block_into(q: &[Kind; 64], b: &mut [Kind; 512]) {
    for qy in 0..4 {
        let y_dst = qy * 128;
        for qz in 0..4 {
            let src = qy * 16 + qz * 4;
            let z_dst = y_dst + qz * 16;
            let (k0, k1, k2, k3) = (q[src], q[src + 1], q[src + 2], q[src + 3]);
            let row = [k0, k0, k1, k1, k2, k2, k3, k3];
            b[z_dst..z_dst + 8].copy_from_slice(&row);
            b[z_dst + 8..z_dst + 16].copy_from_slice(&row);
        }
        b.copy_within(y_dst..y_dst + 64, y_dst + 64);
    }
}

fn fine_kind(b: &[Kind; 512], counts: &mut Vec<(Kind, u32)>) -> Kind {
    use crate::kinds::FINE;
    counts.clear();
    for &k in b.iter().filter(|&&k| k != 0) {
        match counts.iter_mut().find(|c| c.0 == k) {
            Some(c) => c.1 += 1,
            None => counts.push((k, 1)),
        }
    }
    match counts.iter().max_by_key(|c| c.1) {
        None => 0,
        Some(&(k, 512)) => k,
        Some(&(k, _)) => k | FINE,
    }
}

/// A cell of `Scratch::thin`: how many cells it is from what it is on, and whether that is beside it in the next sector.
#[derive(Clone, Copy)]
struct Thin {
    cell: u32,
    far: u8,
    over: bool,
}

impl Scratch {
    pub fn new() -> Self {
        Scratch { cells: vec![0; CELLS], low: [0; 3], lod: 0, finer: false, fine_detail: true, house_quarters: 2, refused: 0, fine_of: Default::default(), fine: Vec::new(), thin: Vec::new(), spare: Vec::new(), words: Vec::new(), quarter_compact: false, track_thin: true, fine_q: Vec::new(), words_q: Vec::new(), spare_q: Vec::new(), q_evals: Vec::new(), reached: Vec::new(), tried: Vec::new(), emptied_sparse: Default::default(), track_occ: false, occ: Vec::new(), glass_tints: GlassTints::new() }
    }

    #[inline]
    pub(crate) fn fine_words(&self) -> &[u32] {
        &self.words
    }

    #[inline]
    pub(crate) fn fine_q(&self) -> &[[Kind; 64]] {
        &self.fine_q
    }

    /// The words of what cell `cell` holds, as every writer of sectors puts them down: how many, and whether it is told
    /// in 8 x 8 x 8 rather than quarters. None where it holds nothing. A slot is one of two sizes: whoever looks in
    /// `fine` alone finds none of a house's quarters.
    pub(crate) fn pack_fine(&self, cell: u32, buf: &mut [u32; 273]) -> Option<(bool, usize)> {
        let slot = *self.fine_of.get(&cell)?;
        if slot & QUARTER_SLOT_BIT != 0 {
            let q = self.fine_q.get((slot & !QUARTER_SLOT_BIT) as usize)?;
            return q.iter().any(|&k| k != 0).then(|| (false, crate::tree::pack_quarter_block(q, buf)));
        }
        let block = self.fine.get(slot as usize)?;
        if block.iter().all(|&k| k == 0) {
            return None;
        }
        let (coarse, n) = crate::tree::pack_block(block, buf, &mut [0; 512]);
        Some((!coarse, n))
    }

    #[inline]
    fn slot_words(&self, slot: u32) -> usize {
        if slot & QUARTER_SLOT_BIT != 0 {
            self.words_q[(slot & !QUARTER_SLOT_BIT) as usize] as usize
        } else {
            (self.words[slot as usize] & BLOCK_WORDS_MASK) as usize
        }
    }

    #[inline]
    fn recycle_slot(&mut self, slot: u32) {
        if slot & QUARTER_SLOT_BIT != 0 {
            self.spare_q.push(slot & !QUARTER_SLOT_BIT);
        } else {
            self.spare.push(slot);
        }
    }

    /// Associates a glass tint palette swatch (`1..=241`) with flat cell index `i`,
    /// or clears it when `tint` is `0` or outside `1..=241`. Allocates backing storage lazily.
    #[inline]
    pub fn set_glass_tint(&mut self, i: usize, tint: u8) {
        self.glass_tints.set(i, tint.into());
    }

    /// The same with which way the pane looks (`coat`).
    #[inline]
    pub fn set_coat(&mut self, i: usize, coat: u16) {
        self.glass_tints.set(i, coat);
    }

    /// The same of a window's cell. One cut finer is known as a window by its own kind, whatever its quarter cells began as:
    /// the tint is told of the cell, and its panes and their lights are the quarter cells' own.
    pub fn glaze(&mut self, i: usize, coat: u16) {
        use crate::kinds::{FINE, GLASS, kind, material};
        let Some(cell) = self.cells.get_mut(i) else { return };
        if *cell & FINE != 0 && (material(*cell) != GLASS || *cell >> 8 < 248) {
            *cell = kind(GLASS, 248) | FINE;
        }
        self.set_coat(i, coat);
    }

    /// The tint of a cell and which way its pane looks (`coat`), or 0.
    #[inline]
    pub fn coat(&self, i: usize) -> u16 {
        self.glass_tints.get(i)
    }

    /// Returns the glass tint palette swatch (`1..=241`) at flat cell index `i`, or `0` if untinted.
    #[inline]
    pub fn glass_tint(&self, i: usize) -> u8 {
        self.glass_tints.get(i) as u8
    }

    /// Returns whether any cell in this sector carries an active glass tint.
    #[inline]
    pub fn has_glass_tints(&self) -> bool {
        self.glass_tints.any()
    }

    /// 64-bit brick occupancy mask for 16³ directory mid `m` (`0..64`) indicating bricks with active glass tints.
    #[inline]
    pub(crate) fn glass_tint_mid_mask(&self, m: usize) -> u64 {
        self.glass_tints.mid_mask(m)
    }

    #[cfg(test)]
    pub(crate) fn glass_tint_capacity(&self) -> usize {
        self.glass_tints.tints.capacity()
    }

    pub fn start(&mut self, sx: i32, sy: i32, sz: i32, lod: u32) {
        self.cells.fill(0);
        self.start_raw(sx, sy, sz, lod);
    }

    /// As `start`, without zero-filling `cells`: for callers (`Ground::fill`) that immediately overwrite every cell.
    pub fn start_raw(&mut self, sx: i32, sy: i32, sz: i32, lod: u32) {
        // What a sector of many finer cells took is given back: only a little is kept for the next.
        self.release_oversized_fine();
        self.fine_of.clear();
        self.fine.clear();
        self.thin.clear();
        self.spare.clear();
        self.words.clear();
        self.fine_q.clear();
        self.words_q.clear();
        self.spare_q.clear();
        self.glass_tints.clear();
        self.refused = 0;
        self.track_occ = false;
        self.low = [sx.wrapping_mul(SIDE as i32), sy.wrapping_mul(SIDE as i32), sz.wrapping_mul(SIDE as i32)];
        self.lod = lod;
    }

    /// Releases the fine-block scratch of a sector that had many, as the next one starts (#544). Not sooner:
    /// `sector_top8` reads the sector just made.
    fn release_oversized_fine(&mut self) {
        if self.fine.capacity() > KEPT_BLOCKS {
            self.fine = Vec::new();
            self.fine_of = Default::default();
            self.spare = Vec::new();
            self.words = Vec::new();
            self.tried = Vec::new();
        }
        if self.fine_q.capacity() > KEPT_BLOCKS {
            self.fine_q = Vec::new();
            self.fine_of = Default::default();
            self.words_q = Vec::new();
            self.spare_q = Vec::new();
            self.q_evals = Vec::new();
        }
    }

    /// Releases coarse-edit tracking scratch (`occ`, `emptied_sparse`) once a coarse sector build finishes
    /// so it is never pinned across sectors (#544).
    pub fn release_coarse_scratch(&mut self) {
        if !self.occ.is_empty() || self.occ.capacity() > 0 {
            self.occ = Vec::new();
        }
        if self.emptied_sparse.capacity() > 1024 {
            self.emptied_sparse = Default::default();
        } else {
            self.emptied_sparse.clear();
        }
        self.track_occ = false;
    }

    /// Keeps `occ` from here on, from nothing, in a copy 1 to 10 times coarser (`fill_of`, before the town's shapes).
    /// Backing vectors (`occ`, `cleared`) allocate lazily so Bay-mode sectors (which never write `occ`) pay 0 bytes (#544).
    pub fn track(&mut self) {
        if !(1..=10).contains(&self.lod) {
            return;
        }
        if !self.occ.is_empty() {
            self.occ.fill(0);
        }
        self.track_occ = true;
    }

    #[inline]
    fn ensure_occ(&mut self) {
        if self.occ.len() < CELLS {
            self.occ.clear();
            self.occ.reserve_exact(CELLS);
            self.occ.resize(CELLS, 0);
        }
    }

    /// The parts of this scratch's cell `c` along `axis` that the span `lo..hi` of the finest cells reaches (with
    /// `full`, covers whole), as bits of `occ`.
    #[inline]
    fn parts(&self, axis: usize, c: usize, lo: i64, hi: i64, full: bool) -> u64 {
        let (k, (n, sh)) = (self.lod, grid(self.lod));
        let f0 = (self.low[axis] as i64 + c as i64) << k;
        let (a, b) = (lo.max(f0) - f0, hi.min(f0 + (1 << k)) - f0);
        if a >= b {
            return 0;
        }
        let sub = 1i64 << sh;
        let (a, b) = if full { ((a + sub - 1) >> sh, b >> sh) } else { (a >> sh, (b + sub - 1) >> sh) };
        let (a, b) = (a as u32, b as u32);
        match axis {
            0 => ones(a, b).wrapping_mul(if n == 2 { 0x55 } else { 0x1111_1111_1111_1111 }),
            2 => ones(n * a, n * b).wrapping_mul(if n == 2 { 0x11 } else { 0x0001_0001_0001_0001 }),
            _ => ones(n * n * a, n * n * b),
        }
    }

    /// `occ` for a box filled (kind 0: emptied), corners in the finest cells.
    fn occupy(&mut self, lo: [i64; 3], hi: [i64; 3], empties: bool) {
        let (x0, x1) = self.span(0, lo[0], hi[0], Meet::Touch);
        let (y0, y1) = self.span(1, lo[1], hi[1], Meet::Touch);
        let (z0, z1) = self.span(2, lo[2], hi[2], Meet::Touch);
        if x0 >= x1 || y0 >= y1 || z0 >= z1 {
            return;
        }
        if empties && self.occ.is_empty() {
            return;
        }
        self.ensure_occ();
        let mut xm = [0u64; SIDE];
        for x in x0..x1 {
            xm[x] = self.parts(0, x, lo[0], hi[0], empties);
        }
        for y in y0..y1 {
            let ym = self.parts(1, y, lo[1], hi[1], empties);
            for z in z0..z1 {
                let yz = ym & self.parts(2, z, lo[2], hi[2], empties);
                if yz == 0 {
                    continue;
                }
                let row = at(0, y, z);
                for x in x0..x1 {
                    let m = xm[x] & yz;
                    if empties {
                        self.occ[row + x] &= !m;
                    } else {
                        self.occ[row + x] |= m;
                    }
                }
            }
        }
    }

    /// The sector's low and high corners in the finest cells (high exclusive).
    pub fn bounds(&self) -> ([i32; 3], [i32; 3]) {
        let s = SIDE as i32;
        (self.low.map(|v| v << self.lod), self.low.map(|v| (v + s) << self.lod))
    }

    /// A span of the finest cells as a span of this scratch's cells along one axis, clipped to the sector.
    #[inline]
    fn span(&self, axis: usize, lo: i64, hi: i64, meet: Meet) -> (usize, usize) {
        let k = self.lod;
        let (a, b) = if k == 0 {
            (lo, hi)
        } else {
            let s = 1i64 << k;
            match meet {
                Meet::Touch => (lo >> k, (hi + s - 1) >> k),
                Meet::Middle => ((lo + s / 2 - 1) >> k, (hi + s / 2 - 1) >> k),
                Meet::Within => ((lo + s - 1) >> k, hi >> k),
            }
        };
        let (a, b) = (a - self.low[axis] as i64, b - self.low[axis] as i64);
        (a.clamp(0, SIDE as i64) as usize, b.clamp(0, SIDE as i64) as usize)
    }

    /// Fills a box, corners in the finest cells (`hi` exclusive). Kind 0 empties it.
    pub fn fill(&mut self, lo: [i32; 3], hi: [i32; 3], kind: Kind, meet: Meet) {
        if self.track_occ {
            self.occupy(lo.map(|v| v as i64), hi.map(|v| v as i64), kind == 0);
        }
        let (x0, x1) = self.span(0, lo[0] as i64, hi[0] as i64, meet);
        let (y0, y1) = self.span(1, lo[1] as i64, hi[1] as i64, meet);
        let (z0, z1) = self.span(2, lo[2] as i64, hi[2] as i64, meet);
        if x0 >= x1 || y0 >= y1 || z0 >= z1 {
            return;
        }
        for y in y0..y1 {
            for z in z0..z1 {
                self.cells[at(x0, y, z)..at(x1, y, z)].fill(kind);
            }
        }
        self.glass_tints.clear_box(x0, x1, y0, y1, z0, z1);
    }

    /// Fills a ball, centre and radius in the finest cells. `thin` of every 256 of the finest cells are left as they
    /// were (a tree's crown has gaps), by `seed`; a coarser copy fills its cells whole, and keeps the gaps in `occ`. With `within` only the air inside that box (low corner, high corner exclusive) is filled:
    /// a crown grows round what is there and stops at a line, it does not eat into a wall.
    pub fn ball(&mut self, centre: [i32; 3], r: i32, kind: Kind, thin: u32, seed: u32, within: Option<([i32; 3], [i32; 3])>) {
        if self.track_occ && kind != 0 && r >= 0 {
            self.occupy_ball(centre.map(|v| v as i64), r as i64, within, thin, seed);
        }
        // A ball of no size or less holds nothing.
        let (c, r) = (centre.map(|v| v as i64), r as i64);
        let (x0, x1) = self.span(0, c[0] - r, c[0] + r + 1, Meet::Touch);
        let (y0, y1) = self.span(1, c[1] - r, c[1] + r + 1, Meet::Touch);
        let (z0, z1) = self.span(2, c[2] - r, c[2] + r + 1, Meet::Touch);
        let (k, half) = (self.lod, (1i64 << self.lod) / 2);
        let r2 = r * r;
        for y in y0..y1 {
            for z in z0..z1 {
                for x in x0..x1 {
                    // The cell's middle, in the finest cells.
                    let wx = (((self.low[0] + x as i32) as i64) << k) + half;
                    let wy = (((self.low[1] + y as i32) as i64) << k) + half;
                    let wz = (((self.low[2] + z as i32) as i64) << k) + half;
                    let (dx, dy, dz) = (wx - centre[0] as i64, wy - centre[1] as i64, wz - centre[2] as i64);
                    if apart(dx, dy, dz) > r2 {
                        continue;
                    }
                    if let Some((lo, hi)) = within {
                        let inside = wx >= lo[0] as i64 && wx < hi[0] as i64 && wy >= lo[1] as i64 && wy < hi[1] as i64 && wz >= lo[2] as i64 && wz < hi[2] as i64;
                        if !inside || self.cells[at(x, y, z)] != 0 {
                            continue;
                        }
                    }
                    if k == 0 && thin > 0 && hash3(wx as i32, wy as i32, wz as i32, seed) & 255 < thin {
                        continue;
                    }
                    let idx = at(x, y, z);
                    self.cells[idx] = kind;
                    self.glass_tints.clear_cell(idx);
                }
            }
        }
    }

    /// `occ` for a ball filled: every part with a finest cell in the ball (and in `within`, if there is one), but for
    /// the gaps `thin` leaves where a part is a finest cell.
    fn occupy_ball(&mut self, c: [i64; 3], r: i64, within: Option<([i32; 3], [i32; 3])>, thin: u32, seed: u32) {
        let (k, (n, sh)) = (self.lod, grid(self.lod));
        let n = n as usize;
        let mut span = [(0, 0); 3];
        // How far each part of each cell along each axis is from the middle, squared (past `within`, too far).
        let mut far = [[[i64::MAX; 4]; SIDE]; 3];
        for a in 0..3 {
            let (lo, hi) = match within {
                Some((lo, hi)) => ((c[a] - r).max(lo[a] as i64), (c[a] + r + 1).min(hi[a] as i64)),
                None => (c[a] - r, c[a] + r + 1),
            };
            span[a] = self.span(a, lo, hi, Meet::Touch);
            for i in span[a].0..span[a].1 {
                let f0 = (self.low[a] as i64 + i as i64) << k;
                for b in 0..n {
                    let (p0, p1) = ((f0 + ((b as i64) << sh)).max(lo), (f0 + ((b as i64 + 1) << sh)).min(hi) - 1);
                    if p0 > p1 {
                        continue;
                    }
                    let d = if c[a] < p0 { p0 - c[a] } else if c[a] > p1 { c[a] - p1 } else { 0 };
                    far[a][i][b] = d * d;
                }
            }
        }
        let r2 = r * r;
        for y in span[1].0..span[1].1 {
            for z in span[2].0..span[2].1 {
                for x in span[0].0..span[0].1 {
                    let mut m = 0u64;
                    for by in 0..n {
                        let dy = far[1][y][by];
                        if dy > r2 {
                            continue;
                        }
                        for bz in 0..n {
                            let dyz = dy.saturating_add(far[2][z][bz]);
                            if dyz > r2 {
                                continue;
                            }
                            for bx in 0..n {
                                if dyz.saturating_add(far[0][x][bx]) > r2 {
                                    continue;
                                }
                                if sh == 0 && thin > 0 {
                                    let f = |a: usize, i: usize, b: usize| (((self.low[a] as i64 + i as i64) << k) + b as i64) as i32;
                                    if hash3(f(0, x, bx), f(1, y, by), f(2, z, bz), seed) & 255 < thin {
                                        continue;
                                    }
                                }
                                m |= 1 << (bx + n * bz + n * n * by);
                            }
                        }
                    }
                    if m != 0 {
                        self.ensure_occ();
                        self.occ[at(x, y, z)] |= m;
                    }
                }
            }
        }
    }

    /// A blast: empties the cells round `centre`, each as far out as its material gives (kinds.rs), with the
    /// edge left ragged by `seed` where the material crumbles. `r` is the blast's own radius, in the finest cells.
    pub fn blast(&mut self, centre: [i32; 3], r: i32, seed: u32) {
        if r <= 0 {
            return;
        }
        let bb = BlastBounds::new(centre, r, seed);
        let c = bb.centre;
        // Past what a blast takes of the ground that gives most (20/16 of its radius), and a cell of wall.
        let bare = r as i64 * 5 / 4 + 2;
        self.expose(c.map(|v| v - bare), c.map(|v| v + bare + 1));
        let reach = bb.max_reach;
        let (x0, x1) = self.span(0, c[0] - reach, c[0] + reach + 1, Meet::Touch);
        let (y0, y1) = self.span(1, c[1] - reach, c[1] + reach + 1, Meet::Touch);
        let (z0, z1) = self.span(2, c[2] - reach, c[2] + reach + 1, Meet::Touch);
        if x0 >= x1 || y0 >= y1 || z0 >= z1 {
            return;
        }
        let (k, half) = (self.lod, (1i64 << self.lod) / 2);
        let step = 1i64 << k;
        let wx_start = (((self.low[0] + x0 as i32) as i64) << k) + half;
        for y in y0..y1 {
            let wy = (((self.low[1] + y as i32) as i64) << k) + half;
            let dy = wy - c[1];
            let dy2 = dy.saturating_mul(dy);
            if dy2 > bb.max_reach2 {
                continue;
            }
            for z in z0..z1 {
                let wz = (((self.low[2] + z as i32) as i64) << k) + half;
                let dz = wz - c[2];
                let dyz2 = dy2.saturating_add(dz.saturating_mul(dz));
                if dyz2 > bb.max_reach2 {
                    continue;
                }
                let row = at(0, y, z);
                let mut wx = wx_start;
                for x in x0..x1 {
                    let kind = self.cells[row + x];
                    if kind != 0 {
                        let dx = wx - c[0];
                        let d2 = dyz2.saturating_add(dx.saturating_mul(dx));
                        if bb.hits(wx, wy, wz, d2, kind) {
                            self.cells[row + x] = 0;
                            self.glass_tints.clear_cell(row + x);
                        }
                    }
                    wx += step;
                }
            }
        }
    }

    /// Rows of cells finer than the world's (#259): x0, x1, y and z count cells of which `1 << shift` lie along one of
    /// the world's (4 or 8). Returns whether the sector took them: it takes all of them or none.
    ///
    /// In the finest copy a cell they reach holds a block of finer cells (a cell that was whole is first that kind all
    /// through, so a row of kind 0 cuts a notch a fine cell wide); a block left empty is air again and one left full
    /// of one kind a plain cell. The rows are refused where the switch is off (`finer`), where they reach more than
    /// `FINE_BLOCKS` of the sector's cells (a row of kind 0 does not reach a cell of air), where the sector would
    /// then hold more than `FINE_BLOCKS` blocks, and where its blocks and their leaves' tables could then take its
    /// tree past `TREE_WORDS`. A sector that refuses them is as it was before them, and says so in `refused`.
    ///
    /// A coarser copy takes them by its cells' middles (rows of the world's own cells no longer: `rows`): a row
    /// through the middle of one of its cells sets or empties that cell, a later row over an earlier. So what rows put there, the same rows of
    /// kind 0 take away. It has no blocks and no limit, and takes rows the finest copy refused for a limit.
    pub fn fine_runs(&mut self, runs: &[Run], shift: u32) -> bool {
        self.fine_runs_with(runs, shift, |_, _, _, _, _| {})
    }

    /// Report centre-sampled spans at coarse levels, including adjacent
    /// layers used by the road grader. At L0 report only committed cells.
    pub fn fine_runs_with(&mut self, runs: &[Run], shift: u32, mut replaced: impl FnMut(usize, usize, i64, usize, Kind)) -> bool {
        if !self.finer || !(2..=3).contains(&shift) {
            self.refused += 1;
            return false;
        }
        let (low, side) = (self.low.map(|v| v as i64), SIDE as i64);
        if self.lod > 0 {
            let k = shift + self.lod;
            if k > 40 {
                return true;
            }
            let (half, mask) = ((1i64 << k) / 2, (1i64 << k) - 1);
            for r in runs {
                if r.y as i64 & mask != half || r.z as i64 & mask != half {
                    continue;
                }
                let (y, z) = ((r.y as i64 >> k) - low[1], (r.z as i64 >> k) - low[2]);
                if y < -2 || y > side || z < 0 || z >= side {
                    continue;
                }
                let x0 = (((r.x0 as i64 + half - 1) >> k) - low[0]).clamp(0, side) as usize;
                let x1 = (((r.x1 as i64 + half - 1) >> k) - low[0]).clamp(0, side) as usize;
                if x0 < x1 {
                    let kind = plain(r.kind);
                    if (0..side).contains(&y) {
                        let i = at(x0, y as usize, z as usize);
                        self.cells[i..i + (x1 - x0)].fill(kind);
                        self.glass_tints.clear_row(x0, x1, y as usize, z as usize);
                    }
                    replaced(x0, x1, y, z as usize, kind);
                }
            }
            return true;
        }
        if !self.sector_fine_runs(runs, shift) { return false; }
        for &(cell, ..) in &self.tried {
            let i = cell as usize;
            let x = i % SIDE;
            replaced(x, x + 1, (i / (SIDE * SIDE)) as i64, i / SIDE % SIDE, self.cells[i]);
        }
        true
    }

    /// Rows of fine subcells (`1 << shift` per sector cell, 4 or 8) in this sector's own cell coordinates
    /// (`self.low * (1 << shift)`), allowing thin features like overhead wires to stay fine at L1/L2 too (#154).
    pub fn sector_fine_runs(&mut self, runs: &[Run], shift: u32) -> bool {
        use crate::kinds::FINE;
        if !self.finer || !(2..=3).contains(&shift) {
            self.refused += 1;
            return false;
        }
        let (low, side) = (self.low.map(|v| v as i64), SIDE as i64);
        let per = 1i64 << shift;
        // The part of a row that lies in this sector: its line of cells, and from which fine cell to which along it,
        // counted from the sector's side.
        let clip = |r: &Run| {
            let (y, z) = ((r.y as i64 >> shift) - low[1], (r.z as i64 >> shift) - low[2]);
            let (x0, x1) = ((r.x0 as i64 - low[0] * per).max(0), (r.x1 as i64 - low[0] * per).min(side * per));
            (y >= 0 && y < side && z >= 0 && z < side && x0 < x1).then_some((y as usize, z as usize, x0, x1))
        };
        // Cells that lost their mark to a later shape give their blocks back.
        self.prune_stale_fine();
        // How many cells the rows reach, before any is given a block. Nothing taken out of air changes it.
        self.reached.clear();
        self.reached.resize(CELLS / 64, 0);
        let mut reached = 0;
        for r in runs {
            let Some((y, z, x0, x1)) = clip(r) else { continue };
            for x in (x0 >> shift) as usize..=((x1 - 1) >> shift) as usize {
                let i = at(x, y, z);
                if self.reached[i / 64] >> (i % 64) & 1 == 0 && (plain(r.kind) != 0 || self.cells[i] != 0) {
                    self.reached[i / 64] |= 1 << (i % 64);
                    reached += 1;
                }
            }
            if reached > FINE_BLOCKS {
                self.refused += 1;
                return false;
            }
        }
        self.tried.clear();
        if reached == 0 {
            return true;
        }
        // The rows are tried: each cell they reach gets a block of its own to be changed in, and the block it had is
        // kept until it is known that the sector takes them. Pre-size exactly using `reached` so `Vec::push` never
        // doubles `fine` from 4 MB -> 8 MB -> 16 MB with simultaneous old+new allocations in wasm linear memory (#544).
        let need_blocks = reached.saturating_sub(self.spare.len());
        if self.fine.capacity() < self.fine.len() + need_blocks {
            self.fine.reserve_exact(need_blocks);
            self.words.reserve_exact(need_blocks);
        }
        if self.tried.capacity() < reached {
            self.tried.reserve_exact(reached);
        }
        if self.fine_of.capacity() < self.fine_of.len() + reached {
            self.fine_of.reserve(reached);
        }
        // How many of a block's cells one of the rows' cells is, each way.
        let wide = (8 >> shift) as usize;
        for r in runs {
            let Some((y, z, x0, x1)) = clip(r) else { continue };
            let (kind, ly, lz) = (plain(r.kind), (r.y as i64 & (per - 1)) as usize * wide, (r.z as i64 & (per - 1)) as usize * wide);
            for x in (x0 >> shift)..=((x1 - 1) >> shift) {
                let i = at(x as usize, y, z);
                let slot = if self.reached[i / 64] >> (i % 64) & 1 != 0 {
                    self.reached[i / 64] &= !(1 << (i % 64));
                    let was = self.cells[i];
                    let old = if was & FINE != 0 { self.fine_of.get(&(i as u32)).copied().unwrap_or(NONE) } else { NONE };
                    let from = if old != NONE {
                        if old & QUARTER_SLOT_BIT != 0 {
                            let mut b = [0 as Kind; 512];
                            expand_quarter_block_into(&self.fine_q[(old & !QUARTER_SLOT_BIT) as usize], &mut b);
                            b
                        } else {
                            self.fine[old as usize]
                        }
                    } else {
                        [plain(was); 512]
                    };
                    let slot = match self.spare.pop() {
                        Some(slot) => {
                            self.fine[slot as usize] = from;
                            slot
                        }
                        None => {
                            self.fine.push(from);
                            self.words.push(0);
                            self.fine.len() as u32 - 1
                        }
                    };
                    self.fine_of.insert(i as u32, slot);
                    self.tried.push((i as u32, was, old, slot));
                    slot
                } else {
                    let Some(&slot) = self.fine_of.get(&(i as u32)) else { continue };
                    slot
                };
                let (from, to) = ((x0.max(x * per) - x * per) as usize * wide, (x1.min((x + 1) * per) - x * per) as usize * wide);
                paint_fine_row(&mut self.fine[slot as usize], from, to, ly, lz, wide, kind);
            }
        }
        // What each block came to: air, a plain cell, or a cell of fine cells whose own kind is what most of them are.
        let mut counts: Vec<(Kind, u32)> = Vec::new();
        for &(i, _, _, slot) in &self.tried {
            let b = &self.fine[slot as usize];
            self.cells[i as usize] = fine_kind(b, &mut counts);
            let (coarse, bw) = crate::tree::block_words_and_coarse(b);
            self.words[slot as usize] = (bw as u32) | if coarse { COARSE_BLOCK_BIT } else { 0 };
        }
        // How many blocks the sector now has, and what they and a table for each leaf that has one are in its tree.
        let (mut blocks, mut words, mut leaves) = (0, 0, [0u64; 64]);
        for (&i, &slot) in &self.fine_of {
            if self.cells[i as usize] & FINE == 0 {
                continue;
            }
            blocks += 1;
            let i = i as usize;
            let leaf = (i % SIDE) / 4 + 16 * ((i / SIDE % SIDE) / 4 + 16 * (i / (SIDE * SIDE) / 4));
            if leaves[leaf / 64] >> (leaf % 64) & 1 == 0 {
                leaves[leaf / 64] |= 1 << (leaf % 64);
                words += 64;
            }
            words += self.slot_words(slot);
        }
        let took = blocks <= FINE_BLOCKS && PLAIN_WORDS + words <= TREE_WORDS;
        for &(i, was, old, slot) in &self.tried {
            if !took {
                // As it was: the cell, and the block it had.
                self.spare.push(slot);
                self.cells[i as usize] = was;
                if old != NONE {
                    self.fine_of.insert(i, old);
                } else {
                    self.fine_of.remove(&i);
                }
                continue;
            }
            if old != NONE {
                if old & QUARTER_SLOT_BIT != 0 {
                    self.spare_q.push(old & !QUARTER_SLOT_BIT);
                } else {
                    self.spare.push(old);
                }
            }
            if self.cells[i as usize] & FINE == 0 {
                self.fine_of.remove(&i);
                self.spare.push(slot);
            }
            self.glass_tints.clear_cell(i as usize);
        }
        self.refused += !took as u32;
        took
    }

    /// Writes 4×4×4 quarter-cell blocks directly into `fine` storage (each entry is `(cell_idx, [Kind; 64])` with
    /// `plain` kinds in `x + 4*z + 16*y` order), enforcing the exact same atomic `FINE_BLOCKS` and `TREE_WORDS`
    /// budgets and majority-kind tie-breaking as `sector_fine_runs(..., 2)` without per-run hashing or 512-cell rescans.
    pub fn sector_quarter_blocks(&mut self, incoming: &[(u32, [Kind; 64])]) -> bool {
        use crate::kinds::FINE;
        if !self.finer {
            self.refused += 1;
            return false;
        }
        if incoming.is_empty() {
            return true;
        }
        self.prune_stale_fine();
        if incoming.len() > FINE_BLOCKS {
            self.refused += 1;
            return false;
        }
        let mut leaves = [0u64; 64];
        let (mut total_blocks, mut total_words) = (0usize, 0usize);
        if !self.fine_of.is_empty() {
            for (&i, &slot) in &self.fine_of {
                total_blocks += 1;
                let iu = i as usize;
                let leaf = (iu % SIDE) / 4 + 16 * ((iu / SIDE % SIDE) / 4 + 16 * (iu / (SIDE * SIDE) / 4));
                if leaves[leaf / 64] >> (leaf % 64) & 1 == 0 {
                    leaves[leaf / 64] |= 1 << (leaf % 64);
                    total_words += 64;
                }
                total_words += self.slot_words(slot);
            }
        }
        self.q_evals.clear();
        if self.q_evals.capacity() < incoming.len() {
            self.q_evals.reserve(incoming.len() - self.q_evals.len());
        }
        let mut need_new = 0usize;
        for &(cell, ref q) in incoming {
            let (kind, bwords) = quarter_kind_and_words(q);
            self.q_evals.push((kind, bwords));
            if kind & FINE != 0 {
                total_blocks += 1;
                need_new += 1;
                let iu = cell as usize;
                let leaf = (iu % SIDE) / 4 + 16 * ((iu / SIDE % SIDE) / 4 + 16 * (iu / (SIDE * SIDE) / 4));
                if leaves[leaf / 64] >> (leaf % 64) & 1 == 0 {
                    leaves[leaf / 64] |= 1 << (leaf % 64);
                    total_words += 64;
                }
                total_words += bwords as usize;
            }
        }
        if total_blocks > FINE_BLOCKS || PLAIN_WORDS + total_words > TREE_WORDS {
            self.refused += 1;
            return false;
        }
        if self.fine_of.capacity() < self.fine_of.len() + need_new {
            self.fine_of.reserve(need_new);
        }
        if self.quarter_compact {
            let need_alloc = need_new.saturating_sub(self.spare_q.len());
            if self.fine_q.capacity() < self.fine_q.len() + need_alloc {
                self.fine_q.reserve_exact(need_alloc);
                self.words_q.reserve_exact(need_alloc);
            }
        } else {
            let need_alloc = need_new.saturating_sub(self.spare.len());
            if self.fine.capacity() < self.fine.len() + need_alloc {
                self.fine.reserve_exact(need_alloc);
                self.words.reserve_exact(need_alloc);
            }
        }
        for (idx, &(cell, ref q)) in incoming.iter().enumerate() {
            let (kind, bwords) = self.q_evals[idx];
            let iu = cell as usize;
            self.cells[iu] = kind;
            self.glass_tints.clear_cell(iu);
            if kind & FINE == 0 {
                if let Some(old) = self.fine_of.remove(&cell) {
                    self.recycle_slot(old);
                }
                continue;
            }
            let new_slot = if self.quarter_compact {
                let qslot = match self.spare_q.pop() {
                    Some(s) => {
                        self.fine_q[s as usize] = *q;
                        self.words_q[s as usize] = bwords;
                        s
                    }
                    None => {
                        self.fine_q.push(*q);
                        self.words_q.push(bwords);
                        self.fine_q.len() as u32 - 1
                    }
                };
                qslot | QUARTER_SLOT_BIT
            } else {
                let tagged = bwords | COARSE_BLOCK_BIT;
                match self.spare.pop() {
                    Some(slot) => {
                        expand_quarter_block_into(q, &mut self.fine[slot as usize]);
                        self.words[slot as usize] = tagged;
                        slot
                    }
                    None => {
                        let mut block = [0 as Kind; 512];
                        expand_quarter_block_into(q, &mut block);
                        self.fine.push(block);
                        self.words.push(tagged);
                        self.fine.len() as u32 - 1
                    }
                }
            };
            if let Some(old) = self.fine_of.insert(cell, new_slot) {
                self.recycle_slot(old);
            }
        }
        true
    }

    /// Restore an already validated block for an incremental paged write.
    /// The fine-stroke budget uses a parallel word count for every slot.
    pub(crate) fn restore_fine(&mut self, cell: u32, block: [Kind; 512], words: usize) {
        self.fine_of.insert(cell, self.fine.len() as u32);
        self.fine.push(block);
        self.words.push(words as u32);
    }

    /// How far each of the `thin` cells is from one that is more than thin, through thin ones: 1 beside it, 255 with none.
    fn thin_from(&self) -> Vec<u8> {
        const THIN: u8 = 255;
        let mut far: std::collections::HashMap<u32, u8, std::hash::BuildHasherDefault<crate::bodies::Mix>> = self.thin.iter().map(|t| (t.cell, THIN)).collect();
        // The cells beside one: none where the sector ends.
        let beside = |i: u32| {
            let (across, up) = (SIDE as u32, (SIDE * SIDE) as u32);
            let (x, z, y) = (i % across, i / across % across, i / up);
            let last = across - 1;
            [(x > 0).then(|| i - 1), (x < last).then(|| i + 1), (z > 0).then(|| i - across), (z < last).then(|| i + across), (y > 0).then(|| i - up), (y < last).then(|| i + up)]
        };
        let mut row: Vec<u32> = self.thin.iter()
            .filter(|t| t.over || beside(t.cell).into_iter().flatten().any(|j| self.cells[j as usize] != 0 && !far.contains_key(&j)))
            .map(|t| t.cell).collect();
        let mut next = Vec::new();
        for steps in 1..THIN {
            for i in row.drain(..) {
                let Some(was) = far.get_mut(&i).filter(|f| **f == THIN) else { continue };
                *was = steps;
                next.extend(beside(i).into_iter().flatten().filter(|j| self.cells[*j as usize] != 0 && far.get(j) == Some(&THIN)));
            }
            std::mem::swap(&mut row, &mut next);
            if row.is_empty() {
                break;
            }
        }
        self.thin.iter().map(|t| far[&t.cell]).collect()
    }

    /// Lists the cells of a sector as it was built that are `thin`, before any edit. `held` says whether a cell of the next
    /// sector, by its place in this one's row of cells, is more than thin: what an edit does there is not known here.
    pub fn keep_thin(&mut self, cells: Vec<u32>, held: impl Fn([i32; 3]) -> bool) {
        let last = SIDE as i32 - 1;
        self.thin = cells.into_iter().filter(|&i| self.cells[i as usize] & crate::kinds::FINE != 0).map(|cell| {
            let i = cell as usize;
            let at = [i % SIDE, i / (SIDE * SIDE), i / SIDE % SIDE].map(|v| v as i32);
            let over = (0..3).any(|a| [(0, -1), (last, 1)].iter().any(|&(side, by)| at[a] == side && { let mut next = at; next[a] += by; held(next) }));
            Thin { cell, far: 0, over }
        }).collect();
        let far = self.thin_from();
        for (t, far) in self.thin.iter_mut().zip(far) {
            t.far = far;
        }
    }

    /// Takes away the thin cells whose hold the edits took: what is left is further from them than it was built, by more
    /// than a moulding reaches over a chip.
    pub fn drop_thin(&mut self) {
        const OVER: u8 = 2;
        if self.thin.is_empty() {
            return;
        }
        // An edit may have filled one since: it is what it was filled with.
        let Scratch { thin, cells, .. } = self;
        thin.retain(|t| cells[t.cell as usize] & crate::kinds::FINE != 0);
        let far = self.thin_from();
        let Scratch { thin, cells, glass_tints, .. } = self;
        for (t, far) in thin.iter().zip(far) {
            if far > t.far.saturating_add(OVER) {
                cells[t.cell as usize] = 0;
                glass_tints.clear_cell(t.cell as usize);
            }
        }
        self.prune_stale_fine();
    }

    /// Reclaims `fine_of` entries whose coarse cells lost the `FINE` bit to a later coarse edit so `tree::encode_fine`
    /// can take its `plain_fast` path when no fine cells remain.
    pub fn prune_stale_fine(&mut self) {
        use crate::kinds::FINE;
        if self.fine_of.is_empty() {
            return;
        }
        let Scratch { cells, fine_of, spare, spare_q, .. } = self;
        fine_of.retain(|&i, slot| {
            let keeps = cells[i as usize] & FINE != 0;
            if !keeps {
                if *slot & QUARTER_SLOT_BIT != 0 {
                    spare_q.push(*slot & !QUARTER_SLOT_BIT);
                } else {
                    spare.push(*slot);
                }
            }
            keeps
        });
    }

    /// Writes horizontal quarter-cell slabs (`0..fill` solid `kind`, `fill..4` air) directly into `fine` blocks,
    /// enforcing the same atomic `FINE_BLOCKS` and `TREE_WORDS` budgets as `sector_fine_runs` without per-run loops,
    /// 512-cell frequency counts, or `block_words` rescans.
    pub fn fine_slabs(&mut self, slabs: &[FineSlab]) -> bool {
        use crate::kinds::FINE;
        if !self.finer {
            self.refused += 1;
            return false;
        }
        if slabs.is_empty() {
            return true;
        }
        self.prune_stale_fine();
        self.reached.clear();
        self.reached.resize(CELLS / 64, 0);
        let (mut blocks, mut words, mut leaves) = (0usize, 0usize, [0u64; 64]);
        for (&i, &slot) in &self.fine_of {
            blocks += 1;
            let iu = i as usize;
            let leaf = (iu % SIDE) / 4 + 16 * ((iu / SIDE % SIDE) / 4 + 16 * (iu / (SIDE * SIDE) / 4));
            if leaves[leaf / 64] >> (leaf % 64) & 1 == 0 {
                leaves[leaf / 64] |= 1 << (leaf % 64);
                words += 64;
            }
            words += self.slot_words(slot);
        }
        let mut new_blocks = 0usize;
        for slab in slabs {
            let i = slab.cell as usize;
            if i >= CELLS || !(1..=3).contains(&slab.fill) || plain(slab.kind) == 0 {
                continue;
            }
            if self.reached[i / 64] >> (i % 64) & 1 != 0 {
                continue;
            }
            self.reached[i / 64] |= 1 << (i % 64);
            if let Some(&old_slot) = self.fine_of.get(&slab.cell) {
                words = words + 3 - self.slot_words(old_slot);
                if old_slot & QUARTER_SLOT_BIT != 0 {
                    new_blocks += 1;
                }
            } else {
                blocks += 1;
                new_blocks += 1;
                let leaf = (i % SIDE) / 4 + 16 * ((i / SIDE % SIDE) / 4 + 16 * (i / (SIDE * SIDE) / 4));
                if leaves[leaf / 64] >> (leaf % 64) & 1 == 0 {
                    leaves[leaf / 64] |= 1 << (leaf % 64);
                    words += 64;
                }
                words += 3;
            }
        }
        // A later slab can replace a more expensive block. Judge the final
        // size, independent of the order of disjoint replacements.
        if blocks > FINE_BLOCKS || PLAIN_WORDS + words > TREE_WORDS {
            self.refused += 1;
            return false;
        }
        if new_blocks > 0 {
            let need = new_blocks.saturating_sub(self.spare.len());
            if self.fine.capacity() < self.fine.len() + need {
                self.fine.reserve_exact(need);
                self.words.reserve_exact(need);
            }
            if self.fine_of.capacity() < self.fine_of.len() + new_blocks {
                self.fine_of.reserve(new_blocks);
            }
        }
        for slab in slabs {
            let i = slab.cell as usize;
            if i >= CELLS || !(1..=3).contains(&slab.fill) || plain(slab.kind) == 0 {
                continue;
            }
            let k = plain(slab.kind);
            let split = (slab.fill as usize) * 128;
            let slot = match self.fine_of.get(&slab.cell).copied() {
                Some(existing) if existing & QUARTER_SLOT_BIT == 0 => existing,
                old_opt => {
                    if let Some(old_q) = old_opt {
                        self.spare_q.push(old_q & !QUARTER_SLOT_BIT);
                    }
                    let slot = match self.spare.pop() {
                        Some(s) => s,
                        None => {
                            self.fine.push([0; 512]);
                            self.words.push(0);
                            self.fine.len() as u32 - 1
                        }
                    };
                    self.fine_of.insert(slab.cell, slot);
                    slot
                }
            };
            let b = &mut self.fine[slot as usize];
            b[..split].fill(k);
            b[split..].fill(0);
            self.cells[i] = k | FINE;
            self.words[slot as usize] = 3 | COARSE_BLOCK_BIT;
            self.glass_tints.clear_cell(i);
        }
        true
    }

    /// Sets rows of cells in the finest copy: a piece taken out of the world (kind 0) or put down in it. The rows are
    /// sorted by y, then z, then x.
    pub fn runs(&mut self, runs: &[Run]) {
        let side = SIDE as i64;
        let low = self.low.map(|v| v as i64);
        // The rows are sorted by y: only those at this sector's heights are looked at.
        let (first, last) = (runs.partition_point(|r| (r.y as i64) < low[1]), runs.partition_point(|r| (r.y as i64) < low[1] + side));
        // Rows that are not in order may give a first past the last: then all are looked at.
        let rows = if first <= last { &runs[first..last] } else { runs };
        self.run_slice(rows);
    }

    // A streamed chunk can include unsorted support and headroom rows.
    pub(crate) fn run_slice(&mut self, rows: &[Run]) {
        let side = SIDE as i64;
        let low = self.low.map(i64::from);
        let mut cuts = [[i64::MAX; 3], [i64::MIN; 3]];
        for r in rows.iter().filter(|r| r.kind == 0 && r.x0 < r.x1) {
            let (from, to) = ([r.x0, r.y, r.z].map(i64::from), [r.x1 - 1, r.y, r.z].map(i64::from));
            if (0..3).all(|a| to[a] >= low[a] && from[a] < low[a] + side) {
                cuts = [std::array::from_fn(|a| cuts[0][a].min(from[a])), std::array::from_fn(|a| cuts[1][a].max(to[a]))];
            }
        }
        if cuts[0][0] <= cuts[1][0] {
            self.expose(cuts[0].map(|v| v - 1), cuts[1].map(|v| v + 2));
        }
        for r in rows {
            let (y, z) = (r.y as i64 - low[1], r.z as i64 - low[2]);
            if y < 0 || y >= side || z < 0 || z >= side {
                continue;
            }
            let (x0, x1) = ((r.x0 as i64 - low[0]).clamp(0, side) as usize, (r.x1 as i64 - low[0]).clamp(0, side) as usize);
            if x0 < x1 {
                put(&mut self.cells[at(x0, y as usize, z as usize)..at(x1, y as usize, z as usize)], plain(r.kind), r.y as i64);
                self.glass_tints.clear_row(x0, x1, y as usize, z as usize);
            }
        }
    }

    /// Before an edit cuts a sector that was held as plain earth, for no cell of it showed (#1654): puts in the beds
    /// that are there, in the whole bricks the box `lo..hi` reaches. Every copy of the world cuts, and shows, the same.
    fn expose(&mut self, lo: [i64; 3], hi: [i64; 3]) {
        if self.lod != 0 || !crate::bay::on() || crate::podium::on() {
            return;
        }
        let low = self.low.map(i64::from);
        let from: [usize; 3] = std::array::from_fn(|a| (lo[a] - low[a]).clamp(0, SIDE as i64) as usize & !3);
        let to: [usize; 3] = std::array::from_fn(|a| ((hi[a] - low[a]).clamp(0, SIDE as i64) as usize).next_multiple_of(4));
        let sector = self.low.map(|v| v >> 6);
        if (0..3).any(|a| from[a] >= to[a]) || !crate::bay::is_uniform_earth_sector(sector[0], sector[1], sector[2], 0) {
            return;
        }
        let earth = crate::kinds::kind(crate::kinds::EARTH, crate::kinds::OWN);
        let [ox, oy, oz] = crate::world_source::origin().origin_cells;
        for y in from[1]..to[1] {
            for z in from[2]..to[2] {
                for x in from[0]..to[0] {
                    let cell = &mut self.cells[at(x, y, z)];
                    if *cell == earth {
                        *cell = subsurface::deep_kind(self.low[0] + ox + x as i32, self.low[1] + oy + y as i32, self.low[2] + oz + z as i32);
                    }
                }
            }
        }
    }

    /// What rows of the finest cells come to in a coarser copy. `runs` are what every edit of rows left, a later
    /// over an earlier (`Laid`): none lies over another, sorted by y, then z, then x. A coarse cell stands for all
    /// the cells it covers, as the town's own rule has it (a wall touches, the ground's top cell is the surface's
    /// kind): a cell any row fills is solid and is the kind of the highest row that fills it, so a thing one cell
    /// thin is in every copy; a cell no row fills is air once rows have emptied half of it or more, so a thing
    /// taken away is gone and a nick is not a pit. A cell the ground's top passes through (anywhere between the
    /// lowest and the highest of its column's ground and the four columns' beside it) is mostly air already, and
    /// taking away what stood on the ground empties only air there: in such a cell only what is emptied under the
    /// lowest of those tops counts, against that much of the cell (or the cell is emptied whole), so the ground is
    /// dug away by digging and not by clearing what was on it. A cell over the ground is also air once all or more
    /// than half of what the town's shapes put in it is emptied (`occ`, #254), or at lod 1 and 2 in the Bay once
    /// the Bay holds nothing else there (`bare`); a cell made by its middle that rows took all of goes with its
    /// group (`loose`). Emptying is counted in cells up to 2^10 across; coarser than that rows only fill.
    pub fn rows(&mut self, runs: &[Run]) {
        let (k, side) = (self.lod, SIDE as i64);
        if k == 0 || k > 30 {
            return;
        }
        let low = self.low.map(|v| v as i64);
        // The row's line and the cells along it that it reaches in this sector, and where the sector begins in the finest cells.
        let from = low[0] << k;
        let reach = |r: &Run| {
            let (y, z) = ((r.y as i64 >> k) - low[1], (r.z as i64 >> k) - low[2]);
            let (x0, x1) = ((r.x0 as i64).max(from), (r.x1 as i64).min(from + (side << k)));
            (y >= 0 && y < side && z >= 0 && z < side && x0 < x1).then(|| (y as usize, z as usize, x0 - from, x1 - from))
        };
        if k <= 10 && runs.iter().any(|r| r.kind == 0) {
            self.emptied_sparse.clear();
            // The ground's top at the middle of each column that is asked about and of those beside it, as the
            // town's far copies take it; then the lowest and highest of a column's and its four neighbours'.
            let wide = SIDE + 2;
            let mut tops = vec![i64::MIN; wide * wide];
            let mut band = |x: usize, z: usize| {
                let mut top = |x: usize, z: usize| {
                    let t = &mut tops[x + wide * z];
                    if *t == i64::MIN {
                        let middle = |v: i64| (((v << k) + (1 << k) / 2).clamp(i32::MIN as i64, i32::MAX as i64)) as i32;
                        *t = crate::city::ground(middle(low[0] + x as i64 - 1), middle(low[2] + z as i64 - 1)) as i64;
                    }
                    *t
                };
                let all = [top(x + 1, z + 1), top(x, z + 1), top(x + 2, z + 1), top(x + 1, z), top(x + 1, z + 2)];
                (all.into_iter().min().unwrap_or(0), all.into_iter().max().unwrap_or(0))
            };
            // How many sheets of a cell count: all `1 << k`, or in a cell the ground's top passes through those under the lowest top (none, perhaps).
            let sheets = |y: usize, (lo, hi): (i64, i64)| {
                let (y0, y1) = ((low[1] + y as i64) << k, ((low[1] + y as i64 + 1) << k) - 1);
                if y1 < lo || y0 > hi { 1 << k } else { (lo.min(y1) - y0 + 1).max(0) }
            };
            for r in runs.iter().filter(|r| r.kind == 0) {
                let Some((y, z, x0, x1)) = reach(r) else { continue };
                for x in x0 >> k..=(x1 - 1) >> k {
                    let (i, n) = (at(x as usize, y, z), (x1.min((x + 1) << k) - x0.max(x << k)) as u32);
                    let under_hit = (r.y as i64 - ((low[1] + y as i64) << k)) < sheets(y, band(x as usize, z));
                    // The cell's middle finest cell, and the parts of it the row reached.
                    let half = 1i64 << (k - 1);
                    let mid = [from + (x << k) + half, ((low[1] + y as i64) << k) + half, ((low[2] + z as i64) << k) + half];
                    let mid_hit = r.y as i64 == mid[1] && r.z as i64 == mid[2] && (r.x0 as i64..r.x1 as i64).contains(&mid[0]);
                    let cleared_mask = if self.track_occ {
                        let (x, (y0, z0)) = (x as usize, (r.y as i64, r.z as i64));
                        self.parts(0, x, r.x0 as i64, r.x1 as i64, false)
                            & self.parts(1, y, y0, y0 + 1, false)
                            & self.parts(2, z, z0, z0 + 1, false)
                    } else {
                        0
                    };
                    let entry = self.emptied_sparse.entry(i as u32).or_insert(([0; 3], 0));
                    entry.0[0] += n;
                    if under_hit {
                        entry.0[1] += n;
                    }
                    if mid_hit {
                        entry.0[2] = 1;
                    }
                    entry.1 |= cleared_mask;
                }
            }
            // Cells the rows reached, and of those the ones that still stand over the ground, a bit each.
            let (mut reached, mut standing) = (vec![0u64; CELLS / 64], vec![0u64; CELLS / 64]);
            let bay = k <= 2 && crate::bay::on();
            let emptied_sparse = std::mem::take(&mut self.emptied_sparse);
            for (i, (counts, cleared_bits)) in &emptied_sparse {
                let i = *i as usize;
                reached[i / 64] |= 1 << (i % 64);
                let y = i / (SIDE * SIDE);
                let ground = band(i % SIDE, i / SIDE % SIDE);
                let has = sheets(y, ground) << (2 * k);
                let [all, under, mid] = counts.map(|n| n as i64);
                let mut empty = all == 1 << (3 * k) || (has > 0 && under * 2 >= has);
                // A cell over the ground (#254) stood for what the town's shapes put in it, which may be a corner: it is
                // air once all of that, or half of it, is gone. A cell the town did not shape there (the Bay's, a far
                // town's) was made by its middle: it is air once its middle and a few more cells are gone.
                if !empty && (low[1] + y as i64) << k > ground.1 {
                    empty = if self.track_occ && !self.occ.is_empty() && self.occ[i] != 0 {
                        let (was, (_, sh)) = (self.occ[i], grid(k));
                        let (before, left) = (was.count_ones() as i64, (was & !cleared_bits).count_ones() as i64);
                        // At lod 1 and 2 a part is a finest cell, so more than half is counted in parts; coarser, in
                        // finest cells against the most the parts could hold, for a part is reached by a row through any of it.
                        left == 0 || if sh == 0 { (before - left) * 2 > before } else { all * 2 > before << (3 * sh) }
                    } else if bay && self.track_occ {
                        // At lod 1 and 2 the Bay's cells are told one by one: air once all it held is gone.
                        self.bare(i, *cleared_bits)
                    } else {
                        mid != 0 && all >= (1i64 << (k - 1)).min(4)
                    };
                }
                if empty {
                    put(&mut self.cells[i..=i], 0, ((low[1] + y as i64) << k) + (1i64 << (k - 1)));
                    self.glass_tints.clear_cell(i);
                } else if (low[1] + y as i64) << k > ground.1 {
                    standing[i / 64] |= 1 << (i % 64);
                }
            }
            self.emptied_sparse = emptied_sparse;
            self.emptied_sparse.clear();
            self.loose(&mut standing, &reached);
        }
        for r in runs.iter().filter(|r| r.kind != 0) {
            let Some((y, z, x0, x1)) = reach(r) else { continue };
            let (cx0, cx1) = ((x0 >> k) as usize, ((x1 - 1) >> k) as usize);
            self.cells[at(cx0, y, z)..=at(cx1, y, z)].fill(plain(r.kind));
            self.glass_tints.clear_row(cx0, cx1 + 1, y, z);
        }
    }

    /// Empties each group of `standing` cells (a bit each) that touches no solid cell but its own and none past the
    /// sector's sides: cells rows reached that stand over the ground joined to nothing the rows did not reach. A
    /// coarse cell made by its middle (the Bay's, a far town's) may stand for less of what is there than its middle
    /// says, so rows can take all of it and miss the cell; a stump, or a wall chipped, is still joined to what stands.
    /// A coarse cell may even stand where the finest copy holds nothing: in the Bay a slanted front's glass, sampled
    /// by columns (asked of the Bay, up to 8 times coarser); in the town a crown's cell whose finest cells are all its
    /// gaps (by `occ`, at lod 1 and 2). Such a cell beside the group, which no row could reach, goes with it.
    fn loose(&mut self, standing: &mut [u64], reached: &[u64]) {
        let ask = (1..=3).contains(&self.lod) && crate::bay::on() || (1..=2).contains(&self.lod) && self.track_occ;
        let (mut group, mut next, mut seen) = (Vec::<usize>::new(), Vec::new(), vec![0u64; standing.len()]);
        if ask {
            // Cells beside those the rows reached that stand where the Bay's finest copy holds nothing.
            for word in 0..reached.len() {
                let mut w = reached[word];
                while w != 0 {
                    let i = word * 64 + w.trailing_zeros() as usize;
                    w &= w - 1;
                    for n in Self::beside(i).into_iter().flatten() {
                        let is = |b: &[u64]| b[n / 64] >> (n % 64) & 1 != 0;
                        if self.cells[n] != 0 && !is(reached) && !is(standing) && self.bare(n, 0) {
                            standing[n / 64] |= 1 << (n % 64);
                        }
                    }
                }
            }
        }
        for word in 0..standing.len() {
            while standing[word] != 0 {
                let first = word * 64 + standing[word].trailing_zeros() as usize;
                standing[first / 64] &= !(1 << (first % 64));
                seen[first / 64] |= 1 << (first % 64);
                let (mut held, from) = (false, group.len());
                next.push(first);
                while let Some(i) = next.pop() {
                    group.push(i);
                    for n in Self::beside(i) {
                        let Some(n) = n else {
                            held = true;
                            continue;
                        };
                        if self.cells[n] == 0 {
                            continue;
                        }
                        if seen[n / 64] >> (n % 64) & 1 != 0 {
                            continue;
                        }
                        if standing[n / 64] >> (n % 64) & 1 != 0 || (ask && !held && reached[n / 64] >> (n % 64) & 1 == 0 && self.bare(n, 0)) {
                            standing[n / 64] &= !(1 << (n % 64));
                            seen[n / 64] |= 1 << (n % 64);
                            next.push(n);
                        } else {
                            held = true;
                        }
                    }
                }
                if !held {
                    for &i in &group[from..] {
                        self.cells[i] = 0;
                        self.glass_tints.clear_cell(i);
                    }
                }
            }
        }
    }

    /// The six cells beside cell `i`, none past the sector's sides.
    #[inline]
    fn beside(i: usize) -> [Option<usize>; 6] {
        let (x, y, z, s) = (i % SIDE, i / (SIDE * SIDE), i / SIDE % SIDE, SIDE);
        [(x + 1 < s).then(|| i + 1), (x > 0).then(|| i - 1), (z + 1 < s).then(|| i + s), (z > 0).then(|| i - s), (y + 1 < s).then(|| i + s * s), (y > 0).then(|| i - s * s)]
    }

    /// Whether the finest copy holds nothing in cell `i` but where `gone` says (a bit a finest cell, as `occ` has
    /// them at lod 1 and 2: what rows emptied): the Bay is asked; in the town, a cell over the ground the shapes put
    /// nothing in (`occ`).
    fn bare(&self, i: usize, gone: u64) -> bool {
        let (k, c) = (self.lod, [i % SIDE, i / (SIDE * SIDE), i / SIDE % SIDE]);
        if !crate::bay::on() {
            if !self.track_occ || (!self.occ.is_empty() && self.occ[i] & !gone != 0) {
                return false;
            }
            // Over the ground's top at the middle of its column and of the four beside it.
            let middle = |a: usize, d: i32| (((self.low[a] + c[a] as i32 + d) as i64) << k) as i32 + (1 << k) / 2;
            let top = [(0, 0), (1, 0), (-1, 0), (0, 1), (0, -1)].map(|(dx, dz)| crate::city::ground(middle(0, dx), middle(2, dz))).into_iter().max().unwrap_or(0);
            return ((self.low[1] + c[1] as i32) << k) > top;
        }
        let o: [i32; 3] = std::array::from_fn(|a| (self.low[a] + c[a] as i32) << k);
        let n = 1 << k;
        (0..n).all(|y| (0..n).all(|z| (0..n).all(|x| (k <= 2 && gone >> (x + n * z + n * n * y) & 1 != 0) || crate::bay::kind_single(o[0] + x, o[1] + y, o[2] + z) == 0)))
    }

    /// Sets or empties axis-aligned 3D boxes of finest cells (`Edit::Boxes`) at any LOD.
    /// At `lod == 0`, fills contiguous X slices directly; at `lod > 0`, clears wholly covered coarse cells in O(1)
    /// and applies the same ground-band half-volume rule as `Scratch::rows` on partially covered boundary cells.
    pub fn boxes(&mut self, boxes: &[BoxRun]) {
        self.boxes_with::<false>(boxes, |_, _, _, _, _| {});
    }

    /// With grading, report only the spans actually replaced, including two
    /// support layers and one layer of headroom beyond this sector. Partial
    /// volumes on those planes share the owning sector's exact threshold.
    pub(crate) fn boxes_with<const EDGES: bool>(
        &mut self, boxes: &[BoxRun], mut replaced: impl FnMut(usize, usize, i64, usize, Kind),
    ) {
        if boxes.is_empty() { return; }
        let (k, side) = (self.lod, SIDE as i64);
        let low = self.low.map(|v| v as i64);
        let below = if EDGES { 2 } else { 0 };
        let height = side + below + i64::from(EDGES);
        // Temporary overlap keys use padded Y, dense scratch never does.
        let mut write = |cells: &mut [Kind], x0: usize, x1: usize, cy: usize, z: usize, kind: Kind| {
            let y = cy as i64 - below;
            if (0..side).contains(&y) {
                let start = at(x0, y as usize, z);
                put(&mut cells[start..start + x1 - x0], kind, ((low[1] + y) << k) + ((1i64 << k) >> 1));
            }
            if EDGES { replaced(x0, x1, y, z, kind); }
        };
        if k == 0 {
            for b in boxes {
                let y0 = (b.y0 as i64 - low[1] + below).clamp(0, height) as usize;
                let y1 = (b.y1 as i64 - low[1] + below).clamp(0, height) as usize;
                let z0 = (b.z0 as i64 - low[2]).clamp(0, side) as usize;
                let z1 = (b.z1 as i64 - low[2]).clamp(0, side) as usize;
                let x0 = (b.x0 as i64 - low[0]).clamp(0, side) as usize;
                let x1 = (b.x1 as i64 - low[0]).clamp(0, side) as usize;
                if x0 >= x1 || y0 >= y1 || z0 >= z1 { continue; }
                if b.kind == 0 {
                    self.expose([b.x0, b.y0, b.z0].map(|v| v as i64 - 1), [b.x1, b.y1, b.z1].map(|v| v as i64 + 1));
                }
                for cy in y0..y1 {
                    let y = cy as i64 - below;
                    for z in z0..z1 {
                        write(&mut self.cells, x0, x1, cy, z, plain(b.kind));
                        if (0..side).contains(&y) {
                            self.glass_tints.clear_row(x0, x1, y as usize, z);
                        }
                    }
                }
            }
            return;
        }
        if k > 30 { return; }
        let step = 1i64 << k;
        let half = step >> 1;
        let (sx0, sy0, sz0) = (low[0] << k, (low[1] - below) << k, low[2] << k);
        let (sx1, sy1, sz1) = (sx0 + (side << k), sy0 + (height << k), sz0 + (side << k));
        let mut any_partial = false;
        let full_vol = 1i64 << (3 * k);
        let mut tops: Vec<i64> = Vec::new();
        let wide = SIDE + 2;
        for b in boxes {
            if self.track_occ {
                self.occupy([b.x0, b.y0, b.z0].map(|v| v as i64), [b.x1, b.y1, b.z1].map(|v| v as i64), b.kind == 0);
            }
            let (bx0, bx1) = ((b.x0 as i64).max(sx0), (b.x1 as i64).min(sx1));
            let (by0, by1) = ((b.y0 as i64).max(sy0), (b.y1 as i64).min(sy1));
            let (bz0, bz1) = ((b.z0 as i64).max(sz0), (b.z1 as i64).min(sz1));
            if bx0 >= bx1 || by0 >= by1 || bz0 >= bz1 {
                continue;
            }
            let cx0 = ((bx0 - sx0) >> k) as usize;
            let cx1 = (((bx1 - 1 - sx0) >> k) as usize).min(SIDE - 1);
            let cy0 = ((by0 - sy0) >> k) as usize;
            let cy1 = ((by1 - 1 - sy0) >> k) as usize;
            let cz0 = ((bz0 - sz0) >> k) as usize;
            let cz1 = (((bz1 - 1 - sz0) >> k) as usize).min(SIDE - 1);
            if b.kind != 0 {
                let kind = plain(b.kind);
                for cy in cy0..=cy1 {
                    let y = cy as i64 - below;
                    for cz in cz0..=cz1 {
                        write(&mut self.cells, cx0, cx1 + 1, cy, cz, kind);
                        if (0..side).contains(&y) {
                            self.glass_tints.clear_row(cx0, cx1 + 1, y as usize, cz);
                        }
                    }
                }
                continue;
            }
            if k > 10 {
                continue;
            }
            // Structural clearing boxes (`>= 8x8x8` cells, e.g. `TallFar` building collapse) clear any coarse sky voxel
            // strictly above the ground band whose `bay::make` center sample `(cell_0 + half)` lies inside the box,
            // eliminating floating LOD 2-4 edge/spire pixels across wave boundaries while preserving terrain 100%.
            let structural = (b.x1 as i64 - b.x0 as i64) >= 8 && (b.y1 as i64 - b.y0 as i64) >= 8 && (b.z1 as i64 - b.z0 as i64) >= 8;
            // At coarse LODs (`k >= 4`, >= 1.6 m voxels), `bay::make` samples coarse packs whose spire/wing edges can
            // land right on an 8-cell structural box high edge (`mx == b.x1`).
            let hi_pad = if k >= 4 { 1i64 } else { 0i64 };
            for cy in cy0..=cy1 {
                let cell_y0 = sy0 + ((cy as i64) << k);
                let cell_y1 = cell_y0 + step;
                let my = cell_y0 + half;
                let y_hits_mid = my >= b.y0 as i64 && my < b.y1 as i64 + hi_pad;
                let iy0 = by0.max(cell_y0);
                let iy1 = by1.min(cell_y1);
                let oy = iy1 - iy0;
                for cz in cz0..=cz1 {
                    let cell_z0 = sz0 + ((cz as i64) << k);
                    let mz = cell_z0 + half;
                    let yz_hits_mid = y_hits_mid && mz >= b.z0 as i64 && mz < b.z1 as i64 + hi_pad;
                    let oz = bz1.min(cell_z0 + step) - bz0.max(cell_z0);
                    let oy_oz = oy * oz;
                    for cx in cx0..=cx1 {
                        let cell_x0 = sx0 + ((cx as i64) << k);
                        let ox = bx1.min(cell_x0 + step) - bx0.max(cell_x0);
                        let i = at(cx, cy, cz);
                        let vol = ox * oy_oz;
                        if vol == full_vol {
                            write(&mut self.cells, cx, cx + 1, cy, cz, 0);
                            let y = cy as i64 - below;
                            if (0..side).contains(&y) {
                                self.glass_tints.clear_cell(at(cx, y as usize, cz));
                            }
                            continue;
                        }
                        if tops.is_empty() {
                            tops.resize(wide * wide, i64::MIN);
                        }
                        let mut top = |tx: usize, tz: usize| -> i64 {
                            let t = &mut tops[tx + wide * tz];
                            if *t == i64::MIN {
                                let middle = |v: i64| (((v << k) + (1 << k) / 2).clamp(i32::MIN as i64, i32::MAX as i64)) as i32;
                                *t = crate::city::ground(middle(low[0] + tx as i64 - 1), middle(low[2] + tz as i64 - 1)) as i64;
                            }
                            *t
                        };
                        let all = [top(cx + 1, cz + 1), top(cx, cz + 1), top(cx + 2, cz + 1), top(cx + 1, cz), top(cx + 1, cz + 2)];
                        let (lo_g, hi_g) = (all.into_iter().min().unwrap_or(0), all.into_iter().max().unwrap_or(0));
                        if structural && cell_y0 > hi_g && yz_hits_mid {
                            let mx = cell_x0 + half;
                            if mx >= b.x0 as i64 && mx < b.x1 as i64 + hi_pad {
                                write(&mut self.cells, cx, cx + 1, cy, cz, 0);
                                let y = cy as i64 - below;
                                if (0..side).contains(&y) {
                                    self.glass_tints.clear_cell(at(cx, y as usize, cz));
                                }
                                continue;
                            }
                        }
                        if !any_partial {
                            self.emptied_sparse.clear();
                            any_partial = true;
                        }
                        let sh = if cell_y1 - 1 < lo_g || cell_y0 > hi_g { step } else { (lo_g.min(cell_y1 - 1) - cell_y0 + 1).max(0) };
                        let under_y = (iy1.min(cell_y0 + sh) - iy0).max(0);
                        let entry = self.emptied_sparse.entry(i as u32).or_insert(([0; 3], 0));
                        entry.0[0] = entry.0[0].saturating_add(vol as u32);
                        entry.0[1] = entry.0[1].saturating_add((ox * oz * under_y) as u32);
                    }
                }
            }
        }
        if any_partial {
            for (i, (counts, _)) in self.emptied_sparse.drain() {
                let i = i as usize;
                let (cx, cy, cz) = (i % SIDE, i / (SIDE * SIDE), i / SIDE % SIDE);
                let cell_y0 = sy0 + ((cy as i64) << k);
                let cell_y1 = cell_y0 + step - 1;
                let all = [
                    tops[(cx + 1) + wide * (cz + 1)],
                    tops[cx + wide * (cz + 1)],
                    tops[(cx + 2) + wide * (cz + 1)],
                    tops[(cx + 1) + wide * cz],
                    tops[(cx + 1) + wide * (cz + 2)],
                ];
                let (lo_g, hi_g) = (all.into_iter().min().unwrap_or(0), all.into_iter().max().unwrap_or(0));
                let sh = if cell_y1 < lo_g || cell_y0 > hi_g { step } else { (lo_g.min(cell_y1) - cell_y0 + 1).max(0) };
                let has = sh << (2 * k);
                let [all_v, under_v, _] = counts.map(|n| n as i64);
                if all_v >= full_vol || (has > 0 && under_v * 2 >= has) {
                    write(&mut self.cells, cx, cx + 1, cy, cz, 0);
                    let y = cy as i64 - below;
                    if (0..side).contains(&y) {
                        self.glass_tints.clear_cell(at(cx, y as usize, cz));
                    }
                }
            }
        }
    }
}

impl Default for Scratch {
    fn default() -> Self {
        Self::new()
    }
}

/// What edits of rows have come to, in the finest cells: every row laid, a later over an earlier, line by line,
/// within a box (low corner, high corner exclusive). It is what the finest copy holds wherever a row has been, so a
/// coarser copy can be made from it (`Scratch::rows`), and a blast or a ball that came after the rows is told to it
/// as it is to the finest cells.
///
/// Uses a flat sorted `base` plus a flat `pending` batch flushed via a single sort-and-sweep with two reused scratch
/// buffers (zero per-line heap allocations), falling back to `patched` only for lines touched by a later `ball`/`blast`.
pub struct Laid {
    /// Rows taken as they came: none over another, sorted by y, then z, then x.
    base: Vec<Run>,
    /// Queued rows from consecutive `take()` calls with chronological tag `(seq << 1) | under`.
    pending: Vec<(Run, u32)>,
    next_seq: u32,
    /// Lines modified by `blast()`/`ball()` after `base`: overrides `base` on those `(y, z)` lines.
    patched: std::collections::BTreeMap<(i32, i32), Vec<Run>>,
    low: [i32; 3],
    high: [i32; 3],
}

impl Laid {
    pub fn within(low: [i32; 3], high: [i32; 3]) -> Self {
        Laid { base: Vec::new(), pending: Vec::new(), next_seq: 0, patched: Default::default(), low, high }
    }

    /// The box of a sector `lod` times coarser, in the finest cells, held to the end of the numbers.
    pub fn of(s: &Scratch) -> Self {
        let end = |v: i32| ((v as i64) << s.lod.min(31)).clamp(i32::MIN as i64, i32::MAX as i64) as i32;
        Laid::within(s.low.map(end), s.low.map(|v| end(v.saturating_add(SIDE as i32))))
    }

    /// A row as far as it is in the box.
    #[inline]
    fn cut(&self, r: &Run) -> Option<Run> {
        let r = Run { x0: r.x0.max(self.low[0]), x1: r.x1.min(self.high[0]), kind: plain(r.kind), ..*r };
        (r.x0 < r.x1 && r.y >= self.low[1] && r.y < self.high[1] && r.z >= self.low[2] && r.z < self.high[2]).then_some(r)
    }

    /// Applies one run onto a sorted non-overlapping `line`, reusing `kept` with zero per-call heap allocations.
    #[inline]
    fn apply_run(line: &mut Vec<Run>, kept: &mut Vec<Run>, r: Run, under: bool) {
        if line.last().is_none_or(|l| l.x1 <= r.x0) {
            if let Some(l) = line.last_mut() {
                if l.x1 == r.x0 && l.kind == r.kind {
                    l.x1 = r.x1;
                    return;
                }
            }
            line.push(r);
            return;
        }
        kept.clear();
        let mut from = r.x0;
        for &old in line.iter() {
            if old.x1 <= r.x0 || old.x0 >= r.x1 {
                kept.push(old);
                continue;
            }
            if under && old.kind != 0 {
                if old.x0 > from {
                    kept.push(Run { x0: from, x1: old.x0, ..r });
                }
                from = from.max(old.x1);
                kept.push(old);
                continue;
            }
            if old.x0 < r.x0 {
                kept.push(Run { x1: r.x0, ..old });
            }
            if old.x1 > r.x1 {
                kept.push(Run { x0: r.x1, ..old });
            }
        }
        if from < r.x1 {
            kept.push(Run { x0: from, ..r });
        }
        kept.sort_unstable_by_key(|r| r.x0);
        // Coalesce adjacent same-kind runs in place.
        let mut write = 0usize;
        for read in 0..kept.len() {
            let cur = kept[read];
            if write > 0 && kept[write - 1].x1 == cur.x0 && kept[write - 1].kind == cur.kind {
                kept[write - 1].x1 = cur.x1;
            } else {
                kept[write] = cur;
                write += 1;
            }
        }
        kept.truncate(write);
        std::mem::swap(line, kept);
    }

    /// Flushes `self.patched` (from `blast`/`ball`) into `self.base`.
    fn flush_patched(&mut self) {
        if self.patched.is_empty() {
            return;
        }
        let patched = std::mem::take(&mut self.patched);
        let base = std::mem::take(&mut self.base);
        let mut at = 0usize;
        let mut out = Vec::with_capacity(base.len() + patched.len());
        for (key, line) in patched {
            let to = at + base[at..].partition_point(|r| (r.y, r.z) < key);
            out.extend_from_slice(&base[at..to]);
            at = to + base[to..].partition_point(|r| (r.y, r.z) == key);
            out.extend(line);
        }
        out.extend_from_slice(&base[at..]);
        self.base = out;
    }

    /// Flushes queued `self.pending` runs into `self.base` with one sort + linear two-pointer sweep.
    fn flush_pending(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        self.flush_patched();
        let mut pending = std::mem::take(&mut self.pending);
        self.next_seq = 0;
        pending.sort_unstable_by_key(|&(r, tag)| (r.y, r.z, tag));
        let base = std::mem::take(&mut self.base);
        let mut out = Vec::with_capacity(base.len() + pending.len());
        let mut line: Vec<Run> = Vec::with_capacity(16);
        let mut kept: Vec<Run> = Vec::with_capacity(16);
        let (mut bi, mut pi) = (0usize, 0usize);
        while pi < pending.len() {
            let key = (pending[pi].0.y, pending[pi].0.z);
            let b_start = bi;
            while bi < base.len() && (base[bi].y, base[bi].z) < key {
                bi += 1;
            }
            if bi > b_start {
                out.extend_from_slice(&base[b_start..bi]);
            }
            line.clear();
            while bi < base.len() && (base[bi].y, base[bi].z) == key {
                line.push(base[bi]);
                bi += 1;
            }
            while pi < pending.len() && (pending[pi].0.y, pending[pi].0.z) == key {
                let (r, tag) = pending[pi];
                Self::apply_run(&mut line, &mut kept, r, (tag & 1) != 0);
                pi += 1;
            }
            out.extend_from_slice(&line);
        }
        if bi < base.len() {
            out.extend_from_slice(&base[bi..]);
        }
        self.base = out;
    }

    /// A line to be changed by `blast`/`ball`: with what `base` had on it.
    fn line(&mut self, y: i32, z: i32) -> &mut Vec<Run> {
        let base = &self.base;
        self.patched.entry((y, z)).or_insert_with(|| {
            let from = base.partition_point(|r| (r.y, r.z) < (y, z));
            base[from..from + base[from..].partition_point(|r| (r.y, r.z) == (y, z))].to_vec()
        })
    }

    /// Takes one edit of rows. With `whole`, a line of rows that only empty is a piece taken out of something that
    /// far copies hold solid (a house): the line is emptied from its first cell to its last, but not where an
    /// earlier edit filled.
    pub fn take(&mut self, runs: &[Run], whole: bool) {
        if runs.is_empty() {
            return;
        }
        if self.base.is_empty() && self.pending.is_empty() && self.patched.is_empty() && laid(runs) {
            if !whole {
                self.base = runs.iter().filter_map(|r| self.cut(r)).collect();
                return;
            }
            // Fast single-pass `whole` when `base` is empty: nothing filled exists under gaps yet.
            self.base.reserve(runs.len());
            let mut i = 0;
            while i < runs.len() {
                let mut j = i + 1;
                while j < runs.len() && runs[j].y == runs[i].y && runs[j].z == runs[i].z {
                    j += 1;
                }
                let line = &runs[i..j];
                i = j;
                let (y, z) = (line[0].y, line[0].z);
                if y < self.low[1] || y >= self.high[1] || z < self.low[2] || z >= self.high[2] {
                    continue;
                }
                if line.len() > 1 && line.iter().all(|r| r.kind == 0) {
                    if let Some(c) = self.cut(&Run { x0: line[0].x0, x1: line[line.len() - 1].x1, y, z, kind: 0 }) {
                        self.base.push(c);
                    }
                } else {
                    for r in line {
                        if let Some(c) = self.cut(r) {
                            if let Some(last) = self.base.last_mut() {
                                if last.y == c.y && last.z == c.z && last.x1 == c.x0 && last.kind == c.kind {
                                    last.x1 = c.x1;
                                    continue;
                                }
                            }
                            self.base.push(c);
                        }
                    }
                }
            }
            return;
        }
        if self.next_seq > (1u32 << 30) {
            self.flush_pending();
        }
        let mut i = 0;
        while i < runs.len() {
            let mut j = i + 1;
            while j < runs.len() && runs[j].y == runs[i].y && runs[j].z == runs[i].z {
                j += 1;
            }
            let line = &runs[i..j];
            i = j;
            let (y, z) = (line[0].y, line[0].z);
            if y < self.low[1] || y >= self.high[1] || z < self.low[2] || z >= self.high[2] {
                continue;
            }
            for r in line {
                if let Some(c) = self.cut(r) {
                    self.pending.push((c, self.next_seq << 1));
                    self.next_seq += 1;
                }
            }
            if whole && line.len() > 1 && line.iter().all(|r| r.kind == 0) {
                for w in line.windows(2) {
                    if let Some(c) = self.cut(&Run { x0: w[0].x1, x1: w[1].x0, ..w[0] }) {
                        self.pending.push((c, (self.next_seq << 1) | 1));
                        self.next_seq += 1;
                    }
                }
            }
        }
    }

    /// The lines within `reach` of a place that may be changed there: those with a row within `reach` of it along x
    /// too (with `filled`, a row that fills). Each is taken out to be changed.
    fn near(&mut self, c: [i64; 3], reach: i64, filled: bool) -> Vec<(i32, i32)> {
        let end = |v: i64| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
        let (y0, y1, z0, z1) = (end(c[1] - reach), end(c[1] + reach), end(c[2] - reach), end(c[2] + reach));
        if !self.pending.is_empty() {
            // Avoid flushing a huge `base` on every interleaved `Ball`:
            // - if `pending` is small relative to `base`, apply `pending` directly into `patched` (O(P) instead of O(B));
            // - otherwise flush `pending` into `base` once (amortized O(N log N) overall).
            if self.pending.len().saturating_mul(8) < self.base.len() {
                let mut pending = std::mem::take(&mut self.pending);
                self.next_seq = 0;
                pending.sort_unstable_by_key(|&(r, tag)| (r.y, r.z, tag));
                let mut kept: Vec<Run> = Vec::with_capacity(16);
                let mut pi = 0usize;
                while pi < pending.len() {
                    let (y, z) = (pending[pi].0.y, pending[pi].0.z);
                    let line = self.line(y, z);
                    while pi < pending.len() && pending[pi].0.y == y && pending[pi].0.z == z {
                        let (r, tag) = pending[pi];
                        Self::apply_run(line, &mut kept, r, (tag & 1) != 0);
                        pi += 1;
                    }
                }
            } else {
                self.flush_pending();
            }
        }
        if self.base.is_empty() && self.patched.is_empty() {
            return Vec::new();
        }
        let touched = |r: &Run| !(filled && r.kind == 0) && (r.x1 as i64) > c[0] - reach && (r.x0 as i64) <= c[0] + reach;
        let rows = &self.base[self.base.partition_point(|r| r.y < y0)..self.base.partition_point(|r| r.y <= y1)];
        let mut found: Vec<(i32, i32)> = rows.iter().filter(|r| r.z >= z0 && r.z <= z1 && touched(r)).map(|r| (r.y, r.z)).collect();
        found.dedup();
        let any = |line: &Vec<Run>| line.iter().any(touched);
        if (y1 as i64 - y0 as i64) < self.patched.len() as i64 {
            for y in y0..=y1 {
                found.extend(self.patched.range((y, z0)..=(y, z1)).filter(|(_, line)| any(line)).map(|(&at, _)| at));
            }
        } else {
            found.extend(self.patched.range((y0, i32::MIN)..=(y1, i32::MAX)).filter(|(at, line)| at.1 >= z0 && at.1 <= z1 && any(line)).map(|(&at, _)| at));
        }
        found.sort_unstable();
        found.dedup();
        for &(y, z) in &found {
            self.line(y, z);
        }
        found
    }

    /// A blast after the rows: every cell a row filled is emptied or not as the finest copy's is (`blown`).
    pub fn blast(&mut self, centre: [i32; 3], r: i32, seed: u32) {
        let (c, reach) = (centre.map(|v| v as i64), r as i64 * 44 / 16 + 1);
        if r <= 0 {
            return;
        }
        for (y, z) in self.near(c, reach, true) {
            let Some(line) = self.patched.get_mut(&(y, z)) else { continue };
            let mut kept: Vec<Run> = Vec::with_capacity(line.len() + 2);
            let mut put = |r: Run| match kept.last_mut() {
                Some(l) if l.x1 == r.x0 && l.kind == r.kind => l.x1 = r.x1,
                _ => kept.push(r),
            };
            for old in line.drain(..) {
                let (x0, x1) = ((old.x0 as i64).max(c[0] - reach), (old.x1 as i64).min(c[0] + reach + 1));
                if old.kind == 0 || x0 >= x1 || (subsurface::natural(material(old.kind)) && y <= subsurface::local_bedrock_y()) {
                    put(old);
                    continue;
                }
                if (old.x0 as i64) < x0 {
                    put(Run { x1: x0 as i32, ..old });
                }
                // Nearer than the least its material gives, every cell goes; past the most, none: only between
                // the two is each cell asked.
                let (m, off) = (material(old.kind), apart(0, y as i64 - c[1], z as i64 - c[2]));
                let out = |lump: i64| (r as i64 * (gives(m) as i64 * 8 + crumbles(m) as i64 * lump) / 128).max(0);
                let half = |out: i64| if out == 0 || out.saturating_mul(out) < off { -1 } else { root(out.saturating_mul(out) - off) };
                let (sure, may) = (half(out(-8)), half(out(7)));
                let mut x = x0;
                while x < x1 {
                    let d = (x - c[0]).abs();
                    let (kind, to) = if d > may {
                        (old.kind, if x < c[0] { c[0] - may } else { x1 })
                    } else if d <= sure {
                        (0, c[0] + sure + 1)
                    } else {
                        (if blown([x, y as i64, z as i64], old.kind, c, r as i64, seed) { 0 } else { old.kind }, x + 1)
                    };
                    let to = to.clamp(x + 1, x1);
                    put(Run { x0: x as i32, x1: to as i32, kind, ..old });
                    x = to;
                }
                if (old.x1 as i64) > x1 {
                    put(Run { x0: x1 as i32, ..old });
                }
            }
            *line = kept;
        }
    }

    /// A ball filled after the rows: inside it the rows say nothing any more, and the ball is what is there.
    pub fn ball(&mut self, centre: [i32; 3], r: i32) {
        if r < 0 {
            return;
        }
        let (c, r) = (centre.map(|v| v as i64), r as i64);
        for (y, z) in self.near(c, r, false) {
            let Some(line) = self.patched.get_mut(&(y, z)) else { continue };
            let left = r * r - apart(0, y as i64 - c[1], z as i64 - c[2]);
            if left < 0 {
                continue;
            }
            let w = root(left);
            let (x0, x1) = (c[0] - w, c[0] + w + 1);
            let mut kept = Vec::with_capacity(line.len() + 1);
            for old in line.drain(..) {
                if (old.x1 as i64) <= x0 || (old.x0 as i64) >= x1 {
                    kept.push(old);
                    continue;
                }
                if (old.x0 as i64) < x0 {
                    kept.push(Run { x1: x0 as i32, ..old });
                }
                if (old.x1 as i64) > x1 {
                    kept.push(Run { x0: x1 as i32, ..old });
                }
            }
            *line = kept;
        }
    }

    /// Boxes applied after earlier rows: inside each box, earlier rows say nothing any more (the box owns those cells).
    pub fn boxes(&mut self, boxes: &[BoxRun]) {
        if boxes.is_empty() {
            return;
        }
        if !self.pending.is_empty() {
            if self.pending.len().saturating_mul(8) < self.base.len() {
                let mut pending = std::mem::take(&mut self.pending);
                self.next_seq = 0;
                pending.sort_unstable_by_key(|&(r, tag)| (r.y, r.z, tag));
                let mut kept: Vec<Run> = Vec::with_capacity(16);
                let mut pi = 0usize;
                while pi < pending.len() {
                    let (y, z) = (pending[pi].0.y, pending[pi].0.z);
                    let line = self.line(y, z);
                    while pi < pending.len() && pending[pi].0.y == y && pending[pi].0.z == z {
                        let (r, tag) = pending[pi];
                        Self::apply_run(line, &mut kept, r, (tag & 1) != 0);
                        pi += 1;
                    }
                }
            } else {
                self.flush_pending();
            }
        }
        if self.base.is_empty() && self.patched.is_empty() {
            return;
        }
        for b in boxes {
            let (x0, x1) = (b.x0.max(self.low[0]), b.x1.min(self.high[0]));
            let (y0, y1) = (b.y0.max(self.low[1]), b.y1.min(self.high[1]));
            let (z0, z1) = (b.z0.max(self.low[2]), b.z1.min(self.high[2]));
            if x0 >= x1 || y0 >= y1 || z0 >= z1 {
                continue;
            }
            let touched = |r: &Run| r.x1 > x0 && r.x0 < x1;
            let rows = &self.base[self.base.partition_point(|r| r.y < y0)..self.base.partition_point(|r| r.y < y1)];
            let mut found: Vec<(i32, i32)> = rows.iter().filter(|r| r.z >= z0 && r.z < z1 && touched(r)).map(|r| (r.y, r.z)).collect();
            found.dedup();
            let any = |line: &Vec<Run>| line.iter().any(touched);
            if (y1 as i64 - y0 as i64) < self.patched.len() as i64 {
                for y in y0..y1 {
                    found.extend(self.patched.range((y, z0)..(y, z1)).filter(|(_, line)| any(line)).map(|(&at, _)| at));
                }
            } else {
                found.extend(self.patched.range((y0, i32::MIN)..(y1, i32::MIN)).filter(|(at, line)| at.1 >= z0 && at.1 < z1 && any(line)).map(|(&at, _)| at));
            }
            found.sort_unstable();
            found.dedup();
            for (y, z) in found {
                let line = self.line(y, z);
                let mut kept = Vec::with_capacity(line.len() + 1);
                for old in line.drain(..) {
                    if old.x1 <= x0 || old.x0 >= x1 {
                        kept.push(old);
                        continue;
                    }
                    if old.x0 < x0 {
                        kept.push(Run { x1: x0, ..old });
                    }
                    if old.x1 > x1 {
                        kept.push(Run { x0: x1, ..old });
                    }
                }
                *line = kept;
            }
        }
    }

    /// The rows: none over another, sorted by y, then z, then x.
    pub fn rows(mut self) -> Vec<Run> {
        if !self.pending.is_empty() {
            self.flush_pending();
        }
        if !self.patched.is_empty() {
            self.flush_patched();
        }
        self.base
    }
}

/// Whether rows are as `Laid::rows` gives them: none empty, none over another, sorted by y, then z, then x.
pub fn laid(runs: &[Run]) -> bool {
    runs.iter().all(|r| r.x0 < r.x1) && runs.windows(2).all(|w| (w[0].y, w[0].z, w[0].x1) <= (w[1].y, w[1].z, w[1].x0))
}

/// Edits, one after another, as rows that leave a column of sectors the same in the copy `lod` times coarser when
/// they are put in after every ball and blast among the edits, those in their own order: every row, a later over
/// an earlier, each ball and blast told to the rows before it as the finest cells are told, cut to the column (`x`
/// and `z`, low and high, in the finest cells). A coarser copy needs all the rows, not a sample: it shows a cell for
/// what all the cells it covers hold. Sorted by y, then z, then x. Edits of finer cells are passed over: a list with
/// one among its rows is not to be merged across it.
pub fn merged(edits: &[crate::Edit], lod: u32, x: [i32; 2], z: [i32; 2]) -> Vec<Run> {
    let mut laid = Laid::within([x[0], i32::MIN, z[0]], [x[1], i32::MAX, z[1]]);
    for e in edits {
        match e {
            crate::Edit::Runs(runs) => laid.take(runs, lod >= 2),
            crate::Edit::Rows(runs) => laid.take(runs, false),
            crate::Edit::Ball { centre, radius, kind: 0 } => laid.blast(*centre, *radius, lumps(centre)),
            crate::Edit::Ball { centre, radius, .. } => laid.ball(*centre, *radius),
            crate::Edit::Boxes(boxes) => laid.boxes(boxes),
            crate::Edit::Fine(..) => {}
        }
    }
    laid.rows()
}

/// The number a blast's ragged edge is made from: the blast's own, the same wherever it is worked out.
pub fn lumps(centre: &[i32; 3]) -> u32 {
    crate::hash::hash(centre[0], centre[2], centre[1] as u32)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::kinds::{BRICK, kind};
    use crate::{Edit, fill, hash::hash};

    #[test]
    fn many_edits_of_rows_merged_leave_every_copy_the_same() {
        // Rows scattered through one sector's place at each coarseness, some over others, some emptying.
        for lod in 0..4u32 {
            let side = (SIDE as i32) << lod;
            let (sx, sy, sz) = (3, 0, 5);
            let low = [sx * side, sy * side, sz * side];
            let edits: Vec<Edit> = (0..12)
                .map(|e| {
                    let mut runs: Vec<Run> = (0..300)
                        .map(|i| {
                            let h = |n: u32| hash(e, i, n) as i32;
                            let x0 = low[0] - 20 + h(1).rem_euclid(side + 20);
                            Run { x0, x1: x0 + 1 + h(2).rem_euclid(40 << lod), y: low[1] + h(3).rem_euclid(side), z: low[2] - 4 + h(4).rem_euclid(side + 8), kind: if h(5) % 3 == 0 { 0 } else { kind(BRICK, 1 + (e as u8 % 5)) } }
                        })
                        .collect();
                    runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
                    Edit::Runs(runs)
                })
                .collect();
            let (mut one, mut other) = (Scratch::new(), Scratch::new());
            fill(&mut one, sx, sy, sz, lod, &edits);
            let rows = merged(&edits, lod, [low[0], low[0] + side], [low[2], low[2] + side]);
            assert!(rows.windows(2).all(|w| (w[0].y, w[0].z, w[0].x1) <= (w[1].y, w[1].z, w[1].x0)), "the merged rows are in order and none lies over another");
            fill(&mut other, sx, sy, sz, lod, &[Edit::Rows(rows)]);
            let differ = one.cells.iter().zip(&other.cells).filter(|(a, b)| a != b).count();
            assert_eq!(differ, 0, "{lod} times coarser, {differ} cells differ between the edits one after another and merged");
        }
    }

    const ASPHALT: Kind = kind(crate::kinds::ASPHALT, 0);
    /// The plain east of the town: rolling open ground.
    const PLAIN: [i32; 2] = [45000, 4300];

    /// Where feet stand at a column: the cell over the ground's top.
    fn feet(x: i32, z: i32) -> i32 {
        crate::city::footing(x, z).0
    }

    /// The sector of the copy `lod` times coarser that holds the plain's ground, and its low corner in the finest cells.
    fn plain(lod: u32) -> ([i32; 3], [i32; 3]) {
        let side = (SIDE as i32) << lod;
        let at = [PLAIN[0].div_euclid(side), feet(PLAIN[0], PLAIN[1]).div_euclid(side), PLAIN[1].div_euclid(side)];
        (at, at.map(|v| v * side))
    }

    fn sorted(mut runs: Vec<Run>) -> Vec<Run> {
        runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        runs
    }

    /// A path one cell wide along x on the ground across the sector, and a wall one cell thick and twenty high along z.
    fn path_and_wall(lod: u32) -> (Vec<Run>, Vec<Run>) {
        let (side, (_, low)) = ((SIDE as i32) << lod, plain(lod));
        let (pz, wx) = (low[2] + side / 2 + 3, low[0] + side / 2 + 5);
        let path = (low[0]..low[0] + side).map(|x| Run { x0: x, x1: x + 1, y: feet(x, pz), z: pz, kind: ASPHALT }).collect();
        let wall = (low[2]..low[2] + side).flat_map(|z| (0..20).map(move |up| Run { x0: wx, x1: wx + 1, y: feet(wx, z) + up, z, kind: kind(BRICK, 0) })).collect();
        (sorted(path), sorted(wall))
    }

    /// Of the coarse cells in the sector that hold a cell of `runs`, how many are `kind`: (are, all).
    fn held(s: &Scratch, runs: &[Run], kind: Kind, but: impl Fn(&Run) -> bool) -> (usize, usize) {
        let (k, mut cells) = (s.lod, std::collections::BTreeMap::new());
        for r in runs.iter().filter(|r| !but(r)) {
            for x in r.x0..r.x1 {
                let c = [(x >> k) - s.low[0], (r.y >> k) - s.low[1], (r.z >> k) - s.low[2]];
                if c.iter().all(|&v| v >= 0 && v < SIDE as i32) {
                    cells.insert(c, s.cells[at(c[0] as usize, c[1] as usize, c[2] as usize)] == kind);
                }
            }
        }
        (cells.values().filter(|&&is| is).count(), cells.len())
    }

    #[test]
    fn a_thing_one_cell_thin_is_in_every_coarser_copy() {
        for lod in 1..=8u32 {
            let ((sx, sy, sz), (path, wall)) = (plain(lod).0.into(), path_and_wall(lod));
            let mut s = Scratch::new();
            fill(&mut s, sx, sy, sz, lod, &[Edit::Runs(path.clone()), Edit::Runs(wall.clone())]);
            // Where the two cross, the cell is the kind of the higher row: those cells are left out of both counts.
            let (wx, pz) = (wall[0].x0 >> lod, path[0].z >> lod);
            let (road, of) = held(&s, &path, ASPHALT, |r| r.x0 >> lod == wx);
            let (bricks, all) = held(&s, &wall, kind(BRICK, 0), |r| r.z >> lod == pz);
            println!("{lod} times coarser: the path is in {road} of the {of} cells it crosses, the wall in {bricks} of {all}");
            assert!(of >= 50 && all >= 60, "{lod} times coarser the path crosses {of} cells of the sector and the wall {all}");
            assert_eq!((road, bricks), (of, all), "{lod} times coarser: the path is in {road} of {of} cells, the wall in {bricks} of {all}");
        }
    }

    #[test]
    fn what_rows_put_the_same_rows_take_away_in_every_copy() {
        for lod in 0..=8u32 {
            let (((sx, sy, sz), low), (path, wall)) = ((plain(lod).0.into(), plain(lod).1), path_and_wall(lod));
            let gone = |runs: &[Run]| Edit::Runs(runs.iter().map(|r| Run { kind: 0, ..*r }).collect());
            // A ball of brick in a corner of the sector, away from the path and the wall, put in between.
            let ball = Edit::Ball { centre: [low[0] + (8 << lod), feet(low[0], low[2]), low[2] + (8 << lod)], radius: 6 << lod, kind: kind(BRICK, 2) };
            let (mut bare, mut one, mut other) = (Scratch::new(), Scratch::new(), Scratch::new());
            fill(&mut bare, sx, sy, sz, lod, std::slice::from_ref(&ball));
            fill(&mut one, sx, sy, sz, lod, &[Edit::Runs(path.clone()), Edit::Runs(wall.clone()), gone(&wall), gone(&path)]);
            fill(&mut other, sx, sy, sz, lod, &[Edit::Runs(wall.clone()), Edit::Runs(path.clone()), ball.clone(), gone(&path[..path.len() / 2]), gone(&wall), gone(&path[path.len() / 2..])]);
            let mut none = Scratch::new();
            fill(&mut none, sx, sy, sz, lod, &[]);
            assert_eq!(one.cells.iter().zip(&none.cells).filter(|(a, b)| a != b).count(), 0, "{lod} times coarser: built and taken away, the sector is not what it was");
            assert_eq!(other.cells.iter().zip(&bare.cells).filter(|(a, b)| a != b).count(), 0, "{lod} times coarser: built, a ball put elsewhere, taken away in parts: the sector is not the ball alone");
        }
    }

    #[test]
    fn a_thick_thing_built_and_taken_away_leaves_the_ground_whole() {
        for lod in 1..=8u32 {
            let ((sx, sy, sz), low) = (plain(lod).0.into(), plain(lod).1);
            let side = (SIDE as i32) << lod;
            let (x, z) = (low[0] + side / 2 + 3, low[2] + side / 2 + 3);
            // A box 40 cells a side stood on the ground under each of its columns, a wall two thick and 30 high along
            // x, and two posts 30 high on one line of rows, 90 cells apart.
            let mut built: Vec<Run> = (0..40).flat_map(|dz| (0..40).flat_map(move |dx| (0..40).map(move |up| Run { x0: x + dx, x1: x + dx + 1, y: feet(x + dx, z + dz) + up, z: z + dz, kind: kind(BRICK, 0) }))).collect();
            built.extend((0..2).flat_map(|dz| (-200..200).flat_map(move |dx| (0..30).map(move |up| Run { x0: x + dx, x1: x + dx + 1, y: feet(x + dx, z + 80 + dz) + up, z: z + 80 + dz, kind: kind(BRICK, 1) }))));
            let base = feet(x, z - 40);
            built.extend((0..30).flat_map(|up| [0, 90].map(|dx| Run { x0: x + dx, x1: x + dx + 2, y: base + up, z: z - 40, kind: kind(BRICK, 2) })));
            let built = sorted(built);
            let gone = Edit::Runs(built.iter().map(|r| Run { kind: 0, ..*r }).collect());
            let (mut s, mut none) = (Scratch::new(), Scratch::new());
            fill(&mut none, sx, sy, sz, lod, &[]);
            fill(&mut s, sx, sy, sz, lod, &[Edit::Runs(built.clone())]);
            assert!(s.cells.iter().zip(&none.cells).filter(|(a, b)| a != b).count() > 0, "{lod} times coarser: nothing was built in the sector");
            fill(&mut s, sx, sy, sz, lod, &[Edit::Runs(built), gone]);
            let differ = s.cells.iter().zip(&none.cells).filter(|(a, b)| a != b).count();
            println!("{lod} times coarser: a box, a thick wall and two posts built and taken away left {differ} cells changed");
            assert_eq!(differ, 0, "{lod} times coarser: a box, a thick wall and two posts built and taken away left {differ} cells changed");
        }
    }

    #[test]
    fn a_nick_is_not_a_pit_and_a_cell_emptied_whole_is_air() {
        let mut buried = 0;
        for lod in 1..=8u32 {
            let ((sx, sy, sz), low) = (plain(lod).0.into(), plain(lod).1);
            let (side, cell) = ((SIDE as i32) << lod, 1 << lod);
            let mut none = Scratch::new();
            fill(&mut none, sx, sy, sz, lod, &[]);
            // One cell of the ground's top, and a ditch one cell wide and deep along x. (At twice the size a ditch
            // is half of a cell's ground where that is one sheet, and shows there: it is dug from four times up.)
            let (x, z) = (low[0] + side / 2, low[2] + side / 2);
            let ditch = sorted((low[0]..low[0] + if lod == 1 { 0 } else { side }).map(|x| Run { x0: x, x1: x + 1, y: feet(x, z) - 1, z, kind: 0 }).collect());
            let mut s = Scratch::new();
            fill(&mut s, sx, sy, sz, lod, &[Edit::Runs(vec![Run { x0: x, x1: x + 1, y: feet(x, z + 9) - 1, z: z + 9, kind: 0 }]), Edit::Runs(ditch)]);
            assert_eq!(s.cells.iter().zip(&none.cells).filter(|(a, b)| a != b).count(), 0, "{lod} times coarser: a cell and a ditch one cell wide dug from the ground changed the copy");
            // The ground's top cell emptied whole; and a cell well under the ground emptied but for one sheet (in
            // a cell the ground's top passes through, that much would not be known to be half of what is there).
            let c = (0..SIDE).rev().map(|y| [SIDE / 2, y, SIDE / 2]).find(|c| none.cells[at(c[0], c[1], c[2])] != 0).expect("ground in the sector");
            let rows = |c: [usize; 3], but: i32| -> Vec<Run> {
                let corner = [low[0] + c[0] as i32 * cell, low[1] + c[1] as i32 * cell, low[2] + c[2] as i32 * cell];
                (0..cell).flat_map(|dy| (but..cell).map(move |dz| Run { x0: corner[0], x1: corner[0] + cell, y: corner[1] + dy, z: corner[2] + dz, kind: 0 })).collect()
            };
            let mut dug = rows(c, 0);
            let deep = (c[1] >= 4).then(|| [c[0] + 2, c[1] - 4, c[2]]);
            dug.extend(deep.iter().flat_map(|&c| rows(c, 1)));
            buried += deep.is_some() as u32;
            fill(&mut s, sx, sy, sz, lod, &[Edit::Runs(sorted(dug))]);
            assert_eq!(s.cells[at(c[0], c[1], c[2])], 0, "{lod} times coarser: the ground's top cell emptied whole is not air");
            if let Some(c) = deep {
                assert_eq!(s.cells[at(c[0], c[1], c[2])], 0, "{lod} times coarser: a cell under the ground emptied but for one sheet is not air");
            }
            assert_eq!(s.cells.iter().zip(&none.cells).filter(|(a, b)| a != b).count(), 1 + deep.is_some() as usize, "{lod} times coarser: emptying cells changed others");
        }
        assert!(buried >= 4, "a cell under the ground was dug at {buried} levels");
    }

    #[test]
    fn a_built_wall_blasted_is_in_a_coarser_copy_what_is_left_of_it() {
        // A wall one cell thick along x, 40 high, with a charge at its foot: what the finest copy holds of it after.
        let (x0, z) = (PLAIN[0], PLAIN[1]);
        let wall = sorted((x0..x0 + 240).flat_map(|x| (0..40).map(move |up| Run { x0: x, x1: x + 1, y: feet(x, z) + up, z, kind: kind(BRICK, 0) })).collect());
        let centre = [x0 + 120, feet(x0 + 120, z) + 6, z];
        let edits = [Edit::Runs(wall.clone()), Edit::Ball { centre, radius: 16, kind: 0 }];
        let mut left = std::collections::BTreeSet::new();
        let mut s = Scratch::new();
        for r in &wall {
            let at_ = [r.x0.div_euclid(SIDE as i32), r.y.div_euclid(SIDE as i32), r.z.div_euclid(SIDE as i32)];
            if s.low != at_.map(|v| v * SIDE as i32) || s.lod != 0 || left.is_empty() {
                fill(&mut s, at_[0], at_[1], at_[2], 0, &edits);
            }
            if s.cells[at((r.x0 - s.low[0]) as usize, (r.y - s.low[1]) as usize, (r.z - s.low[2]) as usize)] == r.kind {
                left.insert([r.x0, r.y, r.z]);
            }
        }
        assert!(left.len() > wall.len() / 2 && left.len() < wall.len() - 300, "{} of the wall's {} cells are left near", left.len(), wall.len());
        for lod in 1..=6u32 {
            let side = (SIDE as i32) << lod;
            let (sx, sy, sz) = (centre[0].div_euclid(side), centre[1].div_euclid(side), centre[2].div_euclid(side));
            fill(&mut s, sx, sy, sz, lod, &edits);
            let mut bare = Scratch::new();
            fill(&mut bare, sx, sy, sz, lod, &edits[1..]);
            let (mut stands, mut gone) = (0, 0);
            for c in wall.iter().map(|r| [r.x0 >> lod, r.y >> lod, r.z >> lod]).collect::<std::collections::BTreeSet<_>>() {
                let i = [c[0] - s.low[0], c[1] - s.low[1], c[2] - s.low[2]];
                if i.iter().any(|&v| v < 0 || v >= SIDE as i32) {
                    continue;
                }
                let i = at(i[0] as usize, i[1] as usize, i[2] as usize);
                let any = wall.iter().any(|r| [r.x0 >> lod, r.y >> lod, r.z >> lod] == c && left.contains(&[r.x0, r.y, r.z]));
                if any {
                    stands += 1;
                    assert_eq!(s.cells[i], kind(BRICK, 0), "{lod} times coarser: a cell that still holds wall near is not wall");
                } else {
                    gone += 1;
                    assert_eq!(s.cells[i], bare.cells[i], "{lod} times coarser: wall blasted away near still stands");
                }
            }
            assert!(stands > 0 && (gone > 0 || lod > 3), "{lod} times coarser: {stands} cells of wall stand, {gone} are gone");
        }
    }

    #[test]
    fn edits_merged_with_balls_among_them_leave_every_copy_the_same() {
        for lod in 0..=5u32 {
            let (((sx, sy, sz), low), side) = ((plain(lod).0.into(), plain(lod).1), (SIDE as i32) << lod);
            let rows = |e: u32| {
                Edit::Runs(sorted((0..400).map(|i| {
                    let h = |n: u32| hash(e as i32, i, n) as i32;
                    let (x0, z) = (low[0] - 20 + h(1).rem_euclid(side + 20), low[2] + h(4).rem_euclid(side));
                    Run { x0, x1: x0 + 1 + h(2).rem_euclid(40 << lod), y: feet(x0.max(low[0]), z) - 6 + h(3).rem_euclid(30), z, kind: if h(5) % 3 == 0 { 0 } else { kind(BRICK, 1 + (e as u8 % 5)) } }
                }).collect()))
            };
            let ball = |e: u32, kind: Kind| Edit::Ball { centre: [low[0] + hash(e as i32, 1, 9).rem_euclid(side as u32) as i32, feet(low[0] + side / 2, low[2] + side / 2), low[2] + hash(e as i32, 2, 9).rem_euclid(side as u32) as i32], radius: 12 << lod, kind };
            let edits = [rows(1), rows(2), rows(3), ball(4, 0), rows(5), rows(6), ball(7, kind(BRICK, 7)), rows(8), rows(9)];
            let (x, z) = ([low[0], low[0] + side], [low[2], low[2] + side]);
            // As the page tidies a column: every ball and blast in their order, then all the rows as one.
            let tidy = [edits[3].clone(), edits[6].clone(), Edit::Rows(merged(&edits, lod, x, z))];
            // And tidied again when more has come: the merged rows, a blast, more rows.
            let more = [ball(10, 0), rows(11), rows(12)];
            let all: Vec<Edit> = edits.iter().chain(&more).cloned().collect();
            let after: Vec<Edit> = tidy.iter().chain(&more).cloned().collect();
            let again = [edits[3].clone(), edits[6].clone(), more[0].clone(), Edit::Rows(merged(&after, lod, x, z))];
            let (mut whole, mut twice, mut thrice) = (Scratch::new(), Scratch::new(), Scratch::new());
            fill(&mut whole, sx, sy, sz, lod, &all);
            fill(&mut twice, sx, sy, sz, lod, &after);
            fill(&mut thrice, sx, sy, sz, lod, &again);
            assert!(whole.cells == twice.cells && whole.cells == thrice.cells, "{lod} times coarser: edits after a tidied column differ from the same edits one after another");
            let (mut one, mut other) = (Scratch::new(), Scratch::new());
            fill(&mut one, sx, sy, sz, lod, &edits);
            fill(&mut other, sx, sy, sz, lod, &tidy);
            let differ = one.cells.iter().zip(&other.cells).filter(|(a, b)| a != b).count();
            assert_eq!(differ, 0, "{lod} times coarser, {differ} cells differ between edits one after another and the balls then the rows merged");
        }
    }

    /// Each solid cell of the finest copy in a box (low corner, high corner exclusive) after `edits`.
    pub(crate) fn finest(lo: [i32; 3], hi: [i32; 3], edits: &[Edit], mut each: impl FnMut([i32; 3])) {
        let side = SIDE as i32;
        let mut s = Scratch::new();
        for sy in lo[1].div_euclid(side)..=(hi[1] - 1).div_euclid(side) {
            for sz in lo[2].div_euclid(side)..=(hi[2] - 1).div_euclid(side) {
                for sx in lo[0].div_euclid(side)..=(hi[0] - 1).div_euclid(side) {
                    fill(&mut s, sx, sy, sz, 0, edits);
                    for y in lo[1].max(sy * side)..hi[1].min((sy + 1) * side) {
                        for z in lo[2].max(sz * side)..hi[2].min((sz + 1) * side) {
                            for x in lo[0].max(sx * side)..hi[0].min((sx + 1) * side) {
                                if s.cells[at((x - sx * side) as usize, (y - sy * side) as usize, (z - sz * side) as usize)] != 0 {
                                    each([x, y, z]);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// A piece lifted out of the world as `Bodies::take` lifts it: every solid cell of the finest copy in a box, as
    /// rows of kind 0.
    pub(crate) fn lifted(lo: [i32; 3], hi: [i32; 3]) -> Vec<Run> {
        lifted_after(lo, hi, &[])
    }

    /// As `lifted`, of what stands after `before`.
    pub(crate) fn lifted_after(lo: [i32; 3], hi: [i32; 3], before: &[Edit]) -> Vec<Run> {
        let mut runs: Vec<Run> = Vec::new();
        finest(lo, hi, before, |c| match runs.last_mut() {
            Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] => r.x1 += 1,
            _ => runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }),
        });
        sorted(runs)
    }

    /// What a take did to a copy `lod` times coarser, by the cells it reached: `ghosts` still stand though every
    /// finest cell they cover is empty; `holes` stood and are air though half or more of what they covered still
    /// stands; `specks` were not reached and stand alone in the air, every cell beside them air, over no finest cell.
    #[derive(Debug, Default)]
    pub(crate) struct Taken {
        pub ghosts: usize,
        pub holes: usize,
        pub specks: usize,
        pub reached: usize,
    }

    /// What `take` did to the copy `lod` times coarser (`Taken`). The same edits merged (`merged`) must leave every
    /// cell of those sectors as they are one after another.
    pub(crate) fn ghosts(lod: u32, take: &[Run]) -> Taken {
        ghosts_after(lod, &[], take)
    }

    /// As `ghosts`, of a take after the balls and blasts `before`.
    pub(crate) fn ghosts_after(lod: u32, before: &[Edit], take: &[Run]) -> Taken {
        use std::collections::{BTreeMap, BTreeSet};
        let reached: BTreeSet<[i32; 3]> = take.iter().flat_map(|r| (r.x0..r.x1).map(move |x| [x >> lod, r.y >> lod, r.z >> lod])).collect();
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for c in &reached {
            for a in 0..3 {
                lo[a] = lo[a].min((c[a] - 1) << lod);
                hi[a] = hi[a].max((c[a] + 2) << lod);
            }
        }
        let edits: Vec<Edit> = before.iter().cloned().chain([Edit::Runs(take.to_vec())]).collect();
        let (mut was, mut left) = (BTreeMap::new(), BTreeMap::new());
        finest(lo, hi, before, |c| *was.entry(c.map(|v| v >> lod)).or_insert(0) += 1);
        finest(lo, hi, &edits, |c| *left.entry(c.map(|v| v >> lod)).or_insert(0) += 1);
        let side = SIDE as i32;
        let mut sectors: BTreeMap<[i32; 3], (Vec<Kind>, Vec<Kind>)> = BTreeMap::new();
        let mut kind = |c: [i32; 3]| {
            let key = c.map(|v| v.div_euclid(side));
            let (before, after) = sectors.entry(key).or_insert_with(|| {
                let (mut bare, mut one, mut other) = (Scratch::new(), Scratch::new(), Scratch::new());
                fill(&mut bare, key[0], key[1], key[2], lod, before);
                fill(&mut one, key[0], key[1], key[2], lod, &edits);
                let span = (SIDE as i32) << lod;
                let rows = merged(&edits, lod, [key[0] * span, (key[0] + 1) * span], [key[2] * span, (key[2] + 1) * span]);
                let tidy: Vec<Edit> = before.iter().cloned().chain([Edit::Rows(rows)]).collect();
                fill(&mut other, key[0], key[1], key[2], lod, &tidy);
                assert!(one.cells == other.cells, "{lod} times coarser: the take merged differs from the take itself");
                (bare.cells, one.cells)
            });
            let i = c.map(|v| v.rem_euclid(side) as usize);
            let i = at(i[0], i[1], i[2]);
            (before[i], after[i])
        };
        let mut taken = Taken { reached: reached.len(), ..Default::default() };
        for c in &reached {
            let (before, after) = kind(*c);
            let (had, has) = (*was.get(c).unwrap_or(&0), *left.get(c).unwrap_or(&0));
            taken.ghosts += (has == 0 && after != 0) as usize;
            taken.holes += (before != 0 && after == 0 && has * 2 > had) as usize;
        }
        let (clo, chi) = (lo.map(|v| (v >> lod) + 1), hi.map(|v| (v >> lod) - 1));
        for y in clo[1]..chi[1] {
            for z in clo[2]..chi[2] {
                for x in clo[0]..chi[0] {
                    let c = [x, y, z];
                    if reached.contains(&c) || left.contains_key(&c) || kind(c).1 == 0 {
                        continue;
                    }
                    let alone = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].iter().all(|d| kind([x + d[0], y + d[1], z + d[2]]).1 == 0);
                    taken.specks += alone as usize;
                }
            }
        }
        taken
    }

    #[test]
    fn cleaving_hollow_chimney_posts_and_roofs_leaves_no_coarse_ghosts() {
        use crate::city::{BLOCK_X, BLOCK_Z, Block, YARD, YARD_CHIMNEY, YARD_TOWER, block, ground};
        let (cx, cz) = (YARD.0 * BLOCK_X + YARD_CHIMNEY.0, YARD.1 * BLOCK_Z + YARD_CHIMNEY.1);
        let cg = ground(cx, cz);
        let (tx, tz) = (YARD.0 * BLOCK_X + YARD_TOWER.0, YARD.1 * BLOCK_Z + YARD_TOWER.1);
        let tg = ground(tx, tz);
        // A yard tree: a trunk three cells square and its crown.
        let (ex, ez) = (YARD.0 * BLOCK_X + 250, YARD.1 * BLOCK_Z + 180);
        let eg = ground(ex, ez);
        // A house of a row, cut over its ground floor: its walls, floors, roof two cells thick and what stands on it.
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| block(bx, bz) == Block::Homes && ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (hx, hz) = (bx * BLOCK_X + 140 + 76 * 4, bz * BLOCK_Z + 140);
        let hg = ground(hx + 38, hz);
        let pieces = [
            ("chimney", lifted([cx - 8, cg + 21, cz - 8], [cx + 8, cg + 190, cz + 8])),
            ("water tower leg", lifted([tx - 22, tg + 41, tz - 22], [tx - 16, tg + 72, tz - 16])),
            ("tree", lifted([ex - 30, eg + 5, ez - 30], [ex + 30, eg + 90, ez + 30])),
            ("house", lifted([hx, hg + 41, hz - 10], [hx + 76, hg + 140, hz + 260])),
        ];
        let mut all = 0;
        // The chimney with a charge set off at one corner first (Charge), then lifted (Cleave).
        let charge = [Edit::Ball { centre: [cx - 7, cg + 80, cz - 7], radius: 6, kind: 0 }];
        let blasted = lifted_after([cx - 8, cg + 21, cz - 8], [cx + 8, cg + 190, cz + 8], &charge);
        for lod in 1..=4u32 {
            let t = ghosts_after(lod, &charge, &blasted);
            println!("{lod} times coarser: the chimney blasted then lifted leaves {} of the {} cells it reached standing, {} holes, {} specks", t.ghosts, t.reached, t.holes, t.specks);
            all += t.ghosts + t.specks;
        }
        for (what, take) in &pieces {
            assert!(take.len() > 20, "the {what} has {} rows over the cut", take.len());
            for lod in 1..=4u32 {
                let t = ghosts(lod, take);
                println!("{lod} times coarser: the {what} lifted leaves {} of the {} cells it reached standing, {} holes, {} specks", t.ghosts, t.reached, t.holes, t.specks);
                all += t.ghosts + t.specks;
            }
        }
        assert_eq!(all, 0, "cells of a coarser copy stand in the air where everything they cover was lifted away, or alone beside it");
    }

    #[test]
    fn single_cell_chip_in_standing_wall_does_not_punch_coarse_hole() {
        use crate::city::{BLOCK_X, BLOCK_Z, Block, YARD, YARD_CHIMNEY, YARD_TOWER, block, ground};
        let (cx, cz) = (YARD.0 * BLOCK_X + YARD_CHIMNEY.0, YARD.1 * BLOCK_Z + YARD_CHIMNEY.1);
        let (tx, tz) = (YARD.0 * BLOCK_X + YARD_TOWER.0, YARD.1 * BLOCK_Z + YARD_TOWER.1);
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| block(bx, bz) == Block::Homes && ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (hx, hz) = (bx * BLOCK_X + 140 + 76 * 4, bz * BLOCK_Z + 140);
        let chips = [
            // The chimney's wall, two cells thick, half way up; the water tower's deck, a steel plate two thick; a
            // house's side wall, two thick near and solid far.
            ("chimney wall", [cx, ground(cx, cz) + 30, cz - 7]),
            ("chimney wall", [cx + 1, ground(cx, cz) + 31, cz - 6]),
            ("water tower deck", [tx + 3, ground(tx, tz) + 112, tz + 3]),
            ("house wall", [hx, ground(hx + 38, hz) + 70, hz + 100]),
            ("house wall", [hx + 1, ground(hx + 38, hz) + 71, hz + 101]),
        ];
        for (what, c) in chips {
            let mut solid = 0;
            finest(c, c.map(|v| v + 1), &[], |_| solid += 1);
            assert_eq!(solid, 1, "the {what} is solid at {c:?}");
            for lod in 1..=3u32 {
                let side = (SIDE as i32) << lod;
                let key = c.map(|v| v.div_euclid(side));
                let (mut chipped, mut whole) = (Scratch::new(), Scratch::new());
                fill(&mut whole, key[0], key[1], key[2], lod, &[]);
                fill(&mut chipped, key[0], key[1], key[2], lod, &[Edit::Runs(vec![Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }])]);
                let i = c.map(|v| (v >> lod).rem_euclid(SIDE as i32) as usize);
                assert_ne!(whole.cells[at(i[0], i[1], i[2])], 0, "{lod} times coarser the {what} stands at {c:?}");
                let differ = whole.cells.iter().zip(&chipped.cells).filter(|(a, b)| a != b).count();
                assert_eq!(differ, 0, "{lod} times coarser: one cell chipped from the {what} changed {differ} cells");
            }
        }
    }

    #[test]
    fn boxes_edit_clears_sky_preserves_ground_and_merges_with_laid() {
        let (x0, z0) = (PLAIN[0] + 16, PLAIN[1] + 16);
        let g = crate::city::ground(x0 + 8, z0 + 8);
        // Build a 16x40x16 concrete tower above ground, clear it with `Edit::Boxes`, then drop rubble on top.
        let tower_box = BoxRun { x0, x1: x0 + 16, y0: g + 2, y1: g + 42, z0, z1: z0 + 16, kind: kind(crate::kinds::CONCRETE, 1) };
        let clear_box = BoxRun { x0, x1: x0 + 16, y0: g + 2, y1: g + 42, z0, z1: z0 + 16, kind: 0 };
        let rubble_runs = sorted(
            (x0 + 4..x0 + 12)
                .flat_map(|x| (z0 + 4..z0 + 12).map(move |z| Run { x0: x, x1: x + 1, y: g + 2, z, kind: crate::kinds::RUBBLE | kind(crate::kinds::CONCRETE, 3) }))
                .collect(),
        );
        // 1. At LOD 0: `Edit::Boxes` clears the tower 100% and leaves terrain <= g intact.
        let s0_lo = [x0.div_euclid(SIDE as i32), g.div_euclid(SIDE as i32), z0.div_euclid(SIDE as i32)];
        let (mut bare, mut cleared) = (Scratch::new(), Scratch::new());
        fill(&mut bare, s0_lo[0], s0_lo[1], s0_lo[2], 0, &[]);
        fill(&mut cleared, s0_lo[0], s0_lo[1], s0_lo[2], 0, &[Edit::Boxes(vec![tower_box]), Edit::Boxes(vec![clear_box])]);
        assert_eq!(bare.cells, cleared.cells, "LOD 0: Edit::Boxes add+clear must match bare terrain");
        // 2. Across LOD 0..=5: compacting [Boxes, Runs, Boxes, Runs] via `merged()` (Laid::boxes) preserves post-box rubble
        //    and removes pre-box runs cleared by the box.
        let pre_runs = sorted(
            (x0..x0 + 16)
                .flat_map(|x| (z0..z0 + 16).map(move |z| Run { x0: x, x1: x + 1, y: g + 10, z, kind: kind(BRICK, 2) }))
                .collect(),
        );
        let edits = [
            Edit::Boxes(vec![tower_box]),
            Edit::Runs(pre_runs),
            Edit::Boxes(vec![clear_box]),
            Edit::Runs(rubble_runs),
        ];
        for lod in 0..=5u32 {
            let side = (SIDE as i32) << lod;
            let (sx, sy, sz) = (x0.div_euclid(side), g.div_euclid(side), z0.div_euclid(side));
            let (x_span, z_span) = ([sx * side, (sx + 1) * side], [sz * side, (sz + 1) * side]);
            let tidy = [edits[0].clone(), edits[2].clone(), Edit::Rows(merged(&edits, lod, x_span, z_span))];
            let (mut direct, mut compacted) = (Scratch::new(), Scratch::new());
            fill(&mut direct, sx, sy, sz, lod, &edits);
            fill(&mut compacted, sx, sy, sz, lod, &tidy);
            assert_eq!(direct.cells, compacted.cells, "LOD {lod}: Edit::Boxes + Laid::boxes merge diverged");
            // Ground directly underneath the cleared tower remains solid.
            let gx = ((x0 + 8) >> lod) - direct.low[0];
            let gy = ((g - (1 << lod)) >> lod) - direct.low[1];
            let gz = ((z0 + 8) >> lod) - direct.low[2];
            if (0..SIDE as i32).contains(&gx) && (0..SIDE as i32).contains(&gy) && (0..SIDE as i32).contains(&gz) {
                assert_ne!(direct.cells[at(gx as usize, gy as usize, gz as usize)], 0, "LOD {lod}: Edit::Boxes must not carve ground");
            }
        }
    }

    #[test]
    fn fine_slabs_matches_fine_runs_and_prunes_stale_blocks() {
        use crate::kinds::{ASPHALT, FINE, kind};
        let asphalt = kind(ASPHALT, 9);
        let mut by_runs = Scratch::new();
        let mut by_slabs = Scratch::new();
        by_runs.finer = true;
        by_slabs.finer = true;
        by_runs.start(0, 0, 0, 0);
        by_slabs.start(0, 0, 0, 0);

        let mut runs = Vec::new();
        let mut slabs = Vec::new();
        for (idx, fill) in [(at(4, 10, 6), 1u8), (at(5, 10, 6), 2u8), (at(6, 10, 6), 3u8)] {
            let (x, y, z) = ((idx % SIDE) as i32, (idx / (SIDE * SIDE)) as i32, (idx / SIDE % SIDE) as i32);
            for sy in 0..fill as i32 {
                for sz in 0..4 {
                    runs.push(Run { x0: x * 4, x1: x * 4 + 4, y: y * 4 + sy, z: z * 4 + sz, kind: asphalt });
                }
            }
            slabs.push(FineSlab { cell: idx as u32, fill, kind: asphalt });
        }
        assert!(by_runs.fine_runs(&runs, 2));
        assert!(by_slabs.fine_slabs(&slabs));
        assert_eq!(by_runs.cells, by_slabs.cells);
        for slab in &slabs {
            assert_eq!(by_slabs.cells[slab.cell as usize], asphalt | FINE);
            let b_runs = by_runs.fine[by_runs.fine_of[&slab.cell] as usize];
            let b_slabs = by_slabs.fine[by_slabs.fine_of[&slab.cell] as usize];
            assert_eq!(b_runs, b_slabs, "fine_slabs block must be bit-exact with fine_runs for fill={}", slab.fill);
        }

        // Clearing those cells and pruning stale fine entries empties `fine_of` cleanly.
        by_slabs.boxes(&[BoxRun { x0: 4, x1: 7, y0: 10, y1: 11, z0: 6, z1: 7, kind: 0 }]);
        by_slabs.prune_stale_fine();
        assert!(by_slabs.fine_of.is_empty(), "prune_stale_fine must reclaim cleared fine blocks");

        // Refuses atomically when `finer == false` or `FINE_BLOCKS` exceeded.
        by_slabs.finer = false;
        assert!(!by_slabs.fine_slabs(&slabs));
        assert_eq!(by_slabs.refused, 1);
        assert!(by_slabs.fine_of.is_empty());

        by_slabs.finer = true;
        let too_many: Vec<FineSlab> = (0..=FINE_BLOCKS).map(|i| FineSlab { cell: i as u32, fill: 2, kind: asphalt }).collect();
        assert!(!by_slabs.fine_slabs(&too_many));
        assert_eq!(by_slabs.refused, 2);
        assert!(by_slabs.fine_of.is_empty(), "over-budget fine_slabs must leave scratch untouched");
    }

    #[test]
    fn glass_tints_are_lazy_sparse_reset_and_cleared_on_overwrite() {
        use crate::kinds::{CONCRETE, GLASS};

        let mut s = Scratch::new();
        assert!(!s.has_glass_tints());
        assert_eq!(s.glass_tint_capacity(), 0, "stock scratch must not allocate glass tint storage");
        assert_eq!(s.glass_tint(0), 0);
        assert_eq!(s.glass_tint(CELLS), 0);

        // Zero, out-of-range palette values, and out-of-bounds indices never allocate.
        for (idx, tint) in [(0, 0), (10, 242), (20, 255), (CELLS, 42)] {
            s.set_glass_tint(idx, tint);
        }
        assert!(!s.has_glass_tints());
        assert_eq!(s.glass_tint_capacity(), 0);

        // Setting valid 1..=241 tints allocates once and sets exact mid/brick masks.
        let a = at(3, 5, 7);
        let b = at(61, 62, 63);
        s.set_glass_tint(a, 1);
        s.set_glass_tint(b, 241);
        assert!(s.has_glass_tints());
        assert_eq!(s.glass_tint_capacity(), CELLS);
        assert_eq!(s.glass_tint(a), 1);
        assert_eq!(s.glass_tint(b), 241);
        assert_eq!(s.glass_tint(at(4, 5, 7)), 0);

        // Clearing back to 0 prunes masks cleanly.
        s.set_glass_tint(a, 0);
        assert_eq!(s.glass_tint(a), 0);
        assert!(s.has_glass_tints());
        s.set_glass_tint(b, 250); // invalid palette clears
        assert_eq!(s.glass_tint(b), 0);
        assert!(!s.has_glass_tints());

        // Sparse reset on start_raw and start clears dirty bricks across mids.
        s.set_glass_tint(a, 42);
        s.set_glass_tint(b, 99);
        s.start_raw(0, 0, 0, 0);
        assert!(!s.has_glass_tints());
        assert_eq!((s.glass_tint(a), s.glass_tint(b)), (0, 0));

        // Overwriting via Scratch edit methods clears tint even when replacing with GLASS ci>=248.
        s.start(0, 0, 0, 0);
        let g248 = kind(GLASS, 248);
        let g250 = kind(GLASS, 250);
        for c in [at(2, 10, 4), at(3, 10, 4), at(10, 20, 12), at(30, 30, 30)] {
            s.cells[c] = g248;
            s.set_glass_tint(c, 55);
        }
        s.runs(&[Run { x0: 2, x1: 3, y: 10, z: 4, kind: g250 }]);
        assert_eq!(s.glass_tint(at(2, 10, 4)), 0, "runs overwrite must clear glass tint");
        assert_eq!(s.glass_tint(at(3, 10, 4)), 55, "untouched sibling keeps tint");

        s.boxes(&[BoxRun { x0: 3, x1: 4, y0: 10, y1: 11, z0: 4, z1: 5, kind: g250 }]);
        assert_eq!(s.glass_tint(at(3, 10, 4)), 0, "boxes overwrite must clear glass tint");

        s.fill([10, 20, 12], [11, 21, 13], kind(CONCRETE, 1), Meet::Touch);
        assert_eq!(s.glass_tint(at(10, 20, 12)), 0, "fill overwrite must clear glass tint");

        s.ball([30, 30, 30], 1, g250, 0, 0, None);
        assert_eq!(s.glass_tint(at(30, 30, 30)), 0, "ball overwrite must clear glass tint");
        assert!(!s.has_glass_tints());

        // Fine slab and blast also clear tint.
        s.finer = true;
        let fcell = at(8, 12, 8);
        s.cells[fcell] = g248;
        s.set_glass_tint(fcell, 77);
        assert!(s.fine_slabs(&[FineSlab { cell: fcell as u32, fill: 2, kind: g248 }]));
        assert_eq!(s.glass_tint(fcell), 0, "fine_slabs overwrite must clear glass tint");

        let bcell = at(16, 16, 16);
        s.cells[bcell] = g248;
        s.set_glass_tint(bcell, 88);
        s.blast([16, 16, 16], 4, 0);
        assert_eq!(s.glass_tint(bcell), 0, "blast must clear glass tint");
        assert!(!s.has_glass_tints());
    }
}
