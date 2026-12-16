//! Brick-level 6-face connectivity and coarse load-bearing stress propagation (#1777).
//!
//! Operates on `4³` bricks (64-bit occupancy masks, `bit = x + 4*z + 16*y`, matching `paged/codec.rs`)
//! so structural graph analysis runs over 64x fewer nodes than 10 cm voxels, dropping to bit-parallel
//! 10 cm voxel components ONLY inside fractured seam bricks (`internal_components > 1`).
//!
//! All capacities, mass weights, traversal order, and load propagation use deterministic integer
//! arithmetic (`u64` grams / `g·cells`) with zero `HashMap` iteration order and zero graphics-tier
//! branching, guaranteeing identical collapse outcomes across `min` → `ultra` and every host.

use super::{Region, is_ground, rank};
use crate::hash::FastMap;
use crate::kinds::{
    BRICK, CONCRETE, GLASS, LEAVES, PLASTER, ROCK, ROOFING, STEEL, WOOD, bears, carries, material,
    rubble, spans, weighs,
};
use crate::tree::Kind;
use std::collections::VecDeque;

/// Validates that `low_cell[a] + dims[a] * 4` does not overflow `i32` on any axis (#1777).
/// Returns the exclusive upper cell bound `[hi_x, hi_y, hi_z]` when valid.
#[inline]
pub fn checked_brick_bounds(low_cell: [i32; 3], dims: [usize; 3]) -> Option<[i32; 3]> {
    let mut hi = [0i32; 3];
    for a in 0..3 {
        let span_cells = dims[a].checked_mul(4)?;
        let span_i32 = i32::try_from(span_cells).ok()?;
        hi[a] = low_cell[a].checked_add(span_i32)?;
    }
    Some(hi)
}

/// 6-face bitmasks inside a `4³` brick (`bit = x + 4*z + 16*y`, matching `paged/codec.rs`).
/// Face index order matches `paged/sector.rs`: `0=-X, 1=+X, 2=-Y, 3=+Y, 4=-Z, 5=+Z`.
pub const FACE_XM: u64 = 0x1111_1111_1111_1111;
pub const FACE_XP: u64 = 0x8888_8888_8888_8888;
pub const FACE_YM: u64 = 0x0000_0000_0000_ffff;
pub const FACE_YP: u64 = 0xffff_0000_0000_0000;
pub const FACE_ZM: u64 = 0x000f_000f_000f_000f;
pub const FACE_ZP: u64 = 0xf000_f000_f000_f000;

pub const FACE_MASKS: [u64; 6] = [FACE_XM, FACE_XP, FACE_YM, FACE_YP, FACE_ZM, FACE_ZP];
pub const FACE_DIRS: [[i32; 3]; 6] = [
    [-1, 0, 0],
    [1, 0, 0],
    [0, -1, 0],
    [0, 1, 0],
    [0, 0, -1],
    [0, 0, 1],
];

/// Opposite face index (`-X <-> +X`, `-Y <-> +Y`, `-Z <-> +Z`).
#[inline]
pub const fn opposite_face(f: usize) -> usize {
    f ^ 1
}

/// One bit-parallel 6-neighbor dilation step inside a `4³` brick (`x + 4*z + 16*y`).
#[inline]
pub const fn dilate_brick(mask: u64, occ: u64) -> u64 {
    let xp = (mask & !FACE_XP) << 1;
    let xm = (mask & !FACE_XM) >> 1;
    let zp = (mask & !FACE_ZP) << 4;
    let zm = (mask & !FACE_ZM) >> 4;
    let yp = mask << 16;
    let ym = mask >> 16;
    (mask | xp | xm | zp | zm | yp | ym) & occ
}

/// Flood-fills `seed` to all 6-connected occupied voxels inside `occ`.
#[inline]
pub fn flood_brick(mut cur: u64, occ: u64) -> u64 {
    cur &= occ;
    if cur == 0 {
        return 0;
    }
    loop {
        let next = dilate_brick(cur, occ);
        if next == cur {
            return cur;
        }
        cur = next;
    }
}

/// Returns the 6-bit face occupancy mask (`-X,+X,-Y,+Y,-Z,+Z`) for a `4³` brick occupancy mask.
#[inline]
pub const fn brick_face_occ(occ: u64) -> u8 {
    let mut m = 0u8;
    if occ & FACE_XM != 0 {
        m |= 1 << 0;
    }
    if occ & FACE_XP != 0 {
        m |= 1 << 1;
    }
    if occ & FACE_YM != 0 {
        m |= 1 << 2;
    }
    if occ & FACE_YP != 0 {
        m |= 1 << 3;
    }
    if occ & FACE_ZM != 0 {
        m |= 1 << 4;
    }
    if occ & FACE_ZP != 0 {
        m |= 1 << 5;
    }
    m
}

/// Extracts all 6-connected internal solid components of a `4³` brick (`0..=32` components).
pub fn split_brick_components(occ: u64) -> ([u64; 32], usize) {
    let mut out = [0u64; 32];
    if occ == 0 {
        return (out, 0);
    }
    if occ == u64::MAX {
        out[0] = u64::MAX;
        return (out, 1);
    }
    let mut rem = occ;
    let mut n = 0usize;
    while rem != 0 {
        let seed = 1u64 << rem.trailing_zeros();
        let comp = flood_brick(seed, rem);
        out[n] = comp;
        n += 1;
        rem &= !comp;
    }
    (out, n)
}

/// Counts touching voxel face pairs (`0..=16`) across shared face `face_a` from brick `occ_a`
/// into the adjacent neighbor brick `occ_b` along `FACE_DIRS[face_a]`.
#[inline]
pub const fn face_abut_count(occ_a: u64, occ_b: u64, face_a: usize) -> u8 {
    let shared = match face_a {
        // -X of A (x=0) meets +X of B (x=3): shift A left by 3
        0 => ((occ_a & FACE_XM) << 3) & (occ_b & FACE_XP),
        // +X of A (x=3) meets -X of B (x=0): shift A right by 3
        1 => ((occ_a & FACE_XP) >> 3) & (occ_b & FACE_XM),
        // -Y of A (y=0) meets +Y of B (y=3): shift A left by 48
        2 => (occ_a << 48) & (occ_b & FACE_YP),
        // +Y of A (y=3) meets -Y of B (y=0): shift A right by 48
        3 => (occ_a >> 48) & (occ_b & FACE_YM),
        // -Z of A (z=0) meets +Z of B (z=3): shift A left by 12
        4 => ((occ_a & FACE_ZM) << 12) & (occ_b & FACE_ZP),
        // +Z of A (z=3) meets -Z of B (z=0): shift A right by 12
        5 => ((occ_a & FACE_ZP) >> 12) & (occ_b & FACE_ZM),
        _ => 0,
    };
    shared.count_ones() as u8
}

/// Per-brick 6-face connectivity and structural material summary.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BrickSummary {
    /// 64-bit voxel occupancy mask (`bit = x + 4*z + 16*y`).
    pub occ: u64,
    /// 6-bit mask of faces with at least one occupied voxel (`-X,+X,-Y,+Y,-Z,+Z`).
    pub face_occ: u8,
    /// For each face `f`, 6-bit mask of faces reachable internally from `occ & FACE_MASKS[f]`.
    pub face_conn: [u8; 6],
    /// Number of 6-connected voxel components inside this brick (`> 1` indicates a fractured seam brick).
    pub internal_components: u8,
    /// Dominant structural material id (`kinds.rs`).
    pub dominant_mat: u8,
    /// Bitmask of voxels in `occ` that are directly grounded (natural ground/bedrock or grounded floor).
    pub ground_mask: u64,
    /// True if this brick contains any grounded voxel (`ground_mask != 0`).
    pub grounded: bool,
    /// True if all occupied built cells are loose rubble (can rest vertically only, no lateral tension).
    pub is_rubble: bool,
    /// Total mass of occupied non-ground cells in grams (`1 kg = 1000 g`).
    pub mass_g: u32,
}

impl BrickSummary {
    /// Builds a `BrickSummary` directly from an occupancy mask, material id, and ground flag.
    pub fn from_mask(occ: u64, mat: u8, grounded: bool) -> Self {
        Self::from_mask_with_rubble(occ, mat, grounded, false)
    }

    /// Builds a `BrickSummary` with explicit rubble flag.
    pub fn from_mask_with_rubble(occ: u64, mat: u8, grounded: bool, is_rubble: bool) -> Self {
        let ground_mask = if grounded { occ } else { 0 };
        Self::from_parts(occ, mat, ground_mask, is_rubble)
    }

    /// Builds a `BrickSummary` with an exact per-voxel `ground_mask` (`ground_mask & occ`).
    pub fn from_parts(occ: u64, mat: u8, ground_mask: u64, is_rubble: bool) -> Self {
        if occ == 0 {
            return Self::default();
        }
        let ground_mask = ground_mask & occ;
        let grounded = ground_mask != 0;
        let face_occ = brick_face_occ(occ);
        let (comps, n_comps) = split_brick_components(occ);
        let mut face_conn = [0u8; 6];
        if n_comps == 1 {
            for f in 0..6 {
                if face_occ & (1 << f) != 0 {
                    face_conn[f] = face_occ;
                }
            }
        } else {
            for &comp in &comps[..n_comps] {
                let cf = brick_face_occ(comp);
                for f in 0..6 {
                    if cf & (1 << f) != 0 {
                        face_conn[f] |= cf;
                    }
                }
            }
        }
        let non_ground_count = (occ & !ground_mask).count_ones();
        let mass_g = non_ground_count.saturating_mul(density_g(mat));
        Self {
            occ,
            face_occ,
            face_conn,
            internal_components: n_comps as u8,
            dominant_mat: mat,
            ground_mask,
            grounded,
            is_rubble,
            mass_g,
        }
    }

    /// Builds a `BrickSummary` from 64 `Kind` cells laid out in brick lane order (`x + 4*z + 16*y`).
    pub fn from_cells(cells: &[Kind; 64], base_grounded: bool) -> Self {
        let mut occ = 0u64;
        let mut ground_mask = 0u64;
        let mut best_kind: Kind = 0;
        let mut best_rank = 0u32;
        let mut any_non_rubble = false;
        let mut mass_g = 0u32;
        for (bit, &k) in cells.iter().enumerate() {
            if k == 0 {
                continue;
            }
            let bbit = 1u64 << bit;
            occ |= bbit;
            if is_ground(k) || (base_grounded && bit < 16) {
                ground_mask |= bbit;
            } else {
                let m = material(k);
                mass_g = mass_g.saturating_add(density_g(m));
                if !rubble(k) {
                    any_non_rubble = true;
                }
            }
            let r = rank(k);
            if best_kind == 0 || r > best_rank {
                best_kind = k;
                best_rank = r;
            }
        }
        if occ == 0 {
            return Self::default();
        }
        let has_ground = ground_mask != 0;
        let mut summary = Self::from_parts(
            occ,
            material(best_kind),
            ground_mask,
            !any_non_rubble && !has_ground,
        );
        summary.mass_g = mass_g;
        summary
    }
}

/// Deterministic per-cell mass in grams (`1 kg = 1000 g`), matching `kinds::weighs` without float drift.
#[inline]
pub fn density_g(mat: u8) -> u32 {
    (weighs(mat).max(0.05) * 1000.0).round() as u32
}

/// Deterministic integer structural capacities per touching voxel face (`area = 1..=16`) in grams
/// and `g·cells`, aligned with `support/stress.rs::structural_props`.
#[derive(Clone, Copy, Debug)]
struct BrickMatCap {
    /// Max compressive load per touching face-voxel (grams).
    compressive_per_cell_g: u64,
    /// Max shear load per touching face-voxel (grams).
    shear_per_cell_g: u64,
    /// Max cantilever bending moment per touching face-voxel (`g·cells`).
    moment_per_cell_g_cells: u64,
    /// Max lateral span in bricks (`>= 1`).
    max_brick_span: u8,
}

#[inline]
fn material_cap(mat: u8) -> BrickMatCap {
    let sp = (spans(mat) / 4).max(1);
    match mat {
        STEEL => BrickMatCap {
            compressive_per_cell_g: 240_000_000,
            shear_per_cell_g: 18_000_000,
            moment_per_cell_g_cells: 14_000_000,
            max_brick_span: sp,
        },
        CONCRETE | ROCK => BrickMatCap {
            compressive_per_cell_g: 48_000_000,
            shear_per_cell_g: 1_100_000,
            moment_per_cell_g_cells: 2_400_000,
            max_brick_span: sp,
        },
        BRICK | PLASTER => BrickMatCap {
            compressive_per_cell_g: 8_000_000,
            shear_per_cell_g: 220_000,
            moment_per_cell_g_cells: 420_000,
            max_brick_span: sp,
        },
        WOOD | ROOFING => BrickMatCap {
            compressive_per_cell_g: 6_000_000,
            shear_per_cell_g: 260_000,
            moment_per_cell_g_cells: 750_000,
            max_brick_span: sp,
        },
        GLASS => BrickMatCap {
            compressive_per_cell_g: 2_400_000,
            shear_per_cell_g: 90_000,
            moment_per_cell_g_cells: 140_000,
            max_brick_span: sp,
        },
        _ => {
            let d = u64::from(density_g(mat));
            let comp = (u64::from(bears(mat).min(1_000_000)) * d / 2).max(500_000);
            let shear = (u64::from(carries(mat).min(100_000)) * d / 2).max(80_000);
            BrickMatCap {
                compressive_per_cell_g: comp,
                shear_per_cell_g: shear,
                moment_per_cell_g_cells: shear.saturating_mul(2).max(160_000),
                max_brick_span: sp,
            }
        }
    }
}

/// Why a brick cluster or load-bearing edge failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BrickFailureReason {
    /// No 6-face path to ground (severed or floating).
    Disconnected,
    /// Vertical bearing stress exceeded compressive capacity of surviving face area.
    CompressionOverload,
    /// Transverse shear load exceeded shear capacity of surviving face area.
    ShearOverload,
    /// Cantilever bending moment exceeded moment capacity of surviving face area.
    BendingOverload,
}

/// One overloaded brick-to-brick edge detected during stress propagation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StressFailureEdge {
    pub parent_brick: [i32; 3],
    pub child_brick: [i32; 3],
    pub face: u8,
    pub contact_cells: u8,
    pub stress_permille: u32,
    pub reason: BrickFailureReason,
}

/// One detached brick-level cluster ready to become a Dynamic SBV.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DetachedBrickCluster {
    /// `(brick_world_origin_cells, 64-bit local occupancy mask)` sorted deterministically.
    pub bricks: Vec<([i32; 3], u64)>,
    pub cell_count: usize,
    pub mass_g: u64,
    pub dominant_mat: u8,
    pub low_cell: [i32; 3],
    pub high_cell: [i32; 3],
    pub reason: BrickFailureReason,
}

/// Output of [`BrickGraph::evaluate`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BrickStructuralResult {
    pub detached: Vec<DetachedBrickCluster>,
    pub overloaded_edges: Vec<StressFailureEdge>,
    /// Peak normalized stress across all evaluated load paths in permille (`1000 == 1.0`).
    pub max_stress_permille: u32,
    /// Number of fractured seam bricks whose internal 6-connected components were split.
    pub seam_bricks_split: usize,
    /// Number of deterministic stress-redistribution rounds executed.
    pub stress_rounds: u32,
}

/// Per-component physical properties inside a fractured seam brick (`internal_components > 1`).
#[derive(Clone, Copy, Debug)]
struct SeamComponent {
    occ: u64,
    mat: u8,
    grounded: bool,
    is_rubble: bool,
    mass_g: u32,
}

/// Dense `4³`-brick grid for deterministic brick-level 6-face connectivity and stress propagation.
pub struct BrickGraph {
    /// World cell coordinate of brick `(0, 0, 0)` (aligned to 4-cell brick origin).
    pub low_cell: [i32; 3],
    /// Grid dimensions in bricks `[bx, by, bz]`.
    pub dims: [usize; 3],
    pub bricks: Vec<BrickSummary>,
    /// Exact per-component properties only for fractured seam bricks (`internal_components > 1`).
    seam_components: FastMap<usize, Vec<SeamComponent>>,
}

#[derive(Clone, Copy)]
struct GraphNode {
    bpos: [usize; 3],
    occ: u64,
    mat: u8,
    grounded: bool,
    is_rubble: bool,
    is_leaves: bool,
    mass_g: u64,
}

#[derive(Clone, Copy)]
struct GraphEdge {
    to: usize,
    face: u8,
    contact_cells: u8,
    torn: bool,
}

const MAX_BUCKETS: usize = 128;

#[derive(Default)]
struct GraphScratch {
    nodes: Vec<GraphNode>,
    ranges: Vec<(usize, usize)>,
    offsets: Vec<usize>,
    edges: Vec<GraphEdge>,
    cost: Vec<u16>,
    parent: Vec<usize>,
    parent_face: Vec<u8>,
    parent_area: Vec<u8>,
    settled: Vec<bool>,
    order: Vec<usize>,
    carried_mass: Vec<u64>,
    moment_x: Vec<i64>,
    moment_z: Vec<i64>,
    hang_moment: Vec<u64>,
    failures: Vec<Option<BrickFailureReason>>,
    buckets: Vec<VecDeque<usize>>,
    stack: Vec<usize>,
}

thread_local! {
    static GRAPH: std::cell::RefCell<GraphScratch> = Default::default();
}

impl BrickGraph {
    /// Allocates an empty brick grid of dimensions `dims` (in `4³` bricks) starting at `low_cell`.
    pub fn new(low_cell: [i32; 3], dims: [usize; 3]) -> Self {
        let total = dims[0].saturating_mul(dims[1]).saturating_mul(dims[2]);
        Self {
            low_cell,
            dims,
            bricks: vec![BrickSummary::default(); total],
            seam_components: FastMap::default(),
        }
    }

    #[inline]
    pub fn brick_index(&self, bx: usize, by: usize, bz: usize) -> usize {
        bx + self.dims[0] * (bz + self.dims[2] * by)
    }

    /// Sets one brick directly from a 64-bit occupancy mask, material, and ground flag.
    pub fn set_brick(&mut self, bx: usize, by: usize, bz: usize, occ: u64, mat: u8, grounded: bool) {
        if bx >= self.dims[0] || by >= self.dims[1] || bz >= self.dims[2] {
            return;
        }
        let idx = self.brick_index(bx, by, bz);
        self.bricks[idx] = BrickSummary::from_mask(occ, mat, grounded);
        self.seam_components.remove(&idx);
    }

    /// Sets one brick from 64 `Kind` cells in brick lane order (`x + 4*z + 16*y`).
    /// For fractured seam bricks (`internal_components > 1`), computes exact per-component material,
    /// grounding, rubble flag, and mass so disconnected voxels never cross-contaminate (#1777).
    pub fn set_brick_cells(&mut self, bx: usize, by: usize, bz: usize, cells: &[Kind; 64], grounded: bool) {
        if bx >= self.dims[0] || by >= self.dims[1] || bz >= self.dims[2] {
            return;
        }
        let idx = self.brick_index(bx, by, bz);
        let summary = BrickSummary::from_cells(cells, grounded);
        if summary.internal_components > 1 {
            let (comps, n_comps) = split_brick_components(summary.occ);
            let mut per_comp = Vec::with_capacity(n_comps);
            for &comp in &comps[..n_comps] {
                let mut c_grounded = false;
                let mut any_non_rubble = false;
                let mut best_kind: Kind = 0;
                let mut best_rank = 0u32;
                let mut c_mass_g = 0u32;
                let mut bits = comp;
                while bits != 0 {
                    let bit = bits.trailing_zeros() as usize;
                    bits &= bits - 1;
                    let k = cells[bit];
                    if k == 0 {
                        continue;
                    }
                    if is_ground(k) || (grounded && bit < 16) {
                        c_grounded = true;
                    } else {
                        c_mass_g = c_mass_g.saturating_add(density_g(material(k)));
                        if !rubble(k) {
                            any_non_rubble = true;
                        }
                    }
                    let r = rank(k);
                    if best_kind == 0 || r > best_rank {
                        best_kind = k;
                        best_rank = r;
                    }
                }
                per_comp.push(SeamComponent {
                    occ: comp,
                    mat: material(best_kind),
                    grounded: c_grounded,
                    is_rubble: !c_grounded && !any_non_rubble,
                    mass_g: if c_grounded { 0 } else { c_mass_g },
                });
            }
            self.seam_components.insert(idx, per_comp);
        } else {
            self.seam_components.remove(&idx);
        }
        self.bricks[idx] = summary;
    }

    /// Builds a `BrickGraph` from a voxel [`Region`]. When `ground_bottom` is true, any brick on
    /// `by == 0` touching `y == 0` (`occ & FACE_YM != 0`) is treated as grounded.
    pub fn from_region(r: &Region, ground_bottom: bool) -> Self {
        let dims = [
            r.size[0].div_ceil(4),
            r.size[1].div_ceil(4),
            r.size[2].div_ceil(4),
        ];
        if checked_brick_bounds(r.low, dims).is_none() {
            return Self::new(r.low, [0, 0, 0]);
        }
        let mut graph = Self::new(r.low, dims);
        for by in 0..dims[1] {
            for bz in 0..dims[2] {
                for bx in 0..dims[0] {
                    let mut cells = [0 as Kind; 64];
                    let mut any = false;
                    for ly in 0..4 {
                        let y = by * 4 + ly;
                        if y >= r.size[1] {
                            continue;
                        }
                        for lz in 0..4 {
                            let z = bz * 4 + lz;
                            if z >= r.size[2] {
                                continue;
                            }
                            for lx in 0..4 {
                                let x = bx * 4 + lx;
                                if x >= r.size[0] {
                                    continue;
                                }
                                let k = r.cells[r.at(x, y, z)];
                                if k != 0 {
                                    cells[lx + 4 * lz + 16 * ly] = k;
                                    any = true;
                                }
                            }
                        }
                    }
                    if any {
                        let base_grounded = ground_bottom
                            && by == 0
                            && cells[..16].iter().any(|&k| k != 0);
                        graph.set_brick_cells(bx, by, bz, &cells, base_grounded);
                    }
                }
            }
        }
        graph
    }

    /// Builds a `BrickGraph` by reading cells from `Bodies::ground` across `dims` bricks starting at `low_cell`.
    pub fn from_ground(
        ground: &mut crate::bodies::Ground,
        low_cell: [i32; 3],
        dims: [usize; 3],
        ground_bottom: bool,
    ) -> Self {
        if checked_brick_bounds(low_cell, dims).is_none() {
            return Self::new(low_cell, [0, 0, 0]);
        }
        let mut graph = Self::new(low_cell, dims);
        for by in 0..dims[1] {
            let cy0 = low_cell[1] + (by * 4) as i32;
            for bz in 0..dims[2] {
                let cz0 = low_cell[2] + (bz * 4) as i32;
                for bx in 0..dims[0] {
                    let cx0 = low_cell[0] + (bx * 4) as i32;
                    let origin = [cx0, cy0, cz0];
                    let cells = ground.structural_brick(origin);
                    if cells == [0; 64] {
                        continue;
                    }
                    graph.set_brick_cells(bx, by, bz, &cells, ground_bottom && by == 0);
                    if ground_bottom {
                        // This is a crop, not a cut. Only anchor components with a real
                        // face contact continuing beyond a side or the ceiling.
                        let idx = graph.brick_index(bx, by, bz);
                        let b = &mut graph.bricks[idx];
                        let boundary = [bx == 0, bx + 1 == dims[0], false, by + 1 == dims[1], bz == 0, bz + 1 == dims[2]];
                        for (face, is_boundary) in boundary.into_iter().enumerate() {
                            if !is_boundary || (b.grounded && b.internal_components == 1) {
                                continue;
                            }
                            let mut bits = b.occ & FACE_MASKS[face];
                            while bits != 0 {
                                let bit = bits.trailing_zeros() as usize;
                                bits &= bits - 1;
                                let offsets = [bit & 3, bit >> 4, (bit >> 2) & 3];
                                let mut p = origin;
                                for a in 0..3 {
                                    p[a] += offsets[a] as i32;
                                }
                                let axis = face / 2;
                                let Some(outside) = p[axis].checked_add(FACE_DIRS[face][axis]) else { continue };
                                p[axis] = outside;
                                let k = ground.kind_no_alloc(p[0], p[1], p[2]);
                                if k == 0 || rubble(k) || material(k) == crate::kinds::WATER
                                    || (material(k) == LEAVES) != (material(cells[bit]) == LEAVES) {
                                    continue;
                                }
                                b.grounded = true;
                                b.ground_mask |= 1 << bit;
                                if let Some(comps) = graph.seam_components.get_mut(&idx) {
                                    for c in comps.iter_mut().filter(|c| c.occ & (1 << bit) != 0) {
                                        c.grounded = true;
                                        c.mass_g = 0;
                                        c.is_rubble = false;
                                        bits &= !c.occ;
                                    }
                                } else {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        graph
    }

    /// Builds a `BrickGraph` directly from `paged::Store` over `dims` bricks starting at `low_cell`.
    pub fn from_paged_store(
        store: &crate::paged::Store,
        low_cell: [i32; 3],
        dims: [usize; 3],
        ground_bottom: bool,
    ) -> Self {
        if checked_brick_bounds(low_cell, dims).is_none() {
            return Self::new(low_cell, [0, 0, 0]);
        }
        let mut graph = Self::new(low_cell, dims);
        for by in 0..dims[1] {
            let cy0 = low_cell[1] + (by * 4) as i32;
            for bz in 0..dims[2] {
                let cz0 = low_cell[2] + (bz * 4) as i32;
                for bx in 0..dims[0] {
                    let cx0 = low_cell[0] + (bx * 4) as i32;
                    let cells = store.sample_brick([cx0, cy0, cz0]);
                    if cells != [0; 64] {
                        graph.set_brick_cells(bx, by, bz, &cells, ground_bottom && by == 0);
                    }
                }
            }
        }
        graph
    }

    /// Runs deterministic brick-level 6-face connectivity + coarse load-bearing stress propagation.
    pub fn evaluate(&self) -> BrickStructuralResult {
        GRAPH.with_borrow_mut(|scratch| {
            let result = self.evaluate_with(scratch);
            // Don't retain a pathological seam explosion on the worker.
            if scratch.nodes.capacity() > 8192 {
                *scratch = GraphScratch::default();
            }
            result
        })
    }

    fn evaluate_with(&self, scratch: &mut GraphScratch) -> BrickStructuralResult {
        let [dx, dy, dz] = self.dims;
        let total = dx.saturating_mul(dy).saturating_mul(dz);
        if total == 0 || self.bricks.len() < total || checked_brick_bounds(self.low_cell, self.dims).is_none() {
            return BrickStructuralResult::default();
        }

        // 1. Expand occupied bricks into graph nodes (1 per intact brick; k per fractured seam brick).
        let GraphScratch { nodes, ranges: brick_node_range, offsets, edges: adj, cost, parent, parent_face,
            parent_area, settled, order, carried_mass, moment_x, moment_z, hang_moment,
            failures: node_fail_reason, buckets, stack } = scratch;
        nodes.clear();
        brick_node_range.clear();
        brick_node_range.resize(total, (0, 0));
        let mut seam_bricks_split = 0usize;

        for by in 0..dy {
            for bz in 0..dz {
                for bx in 0..dx {
                    let bidx = self.brick_index(bx, by, bz);
                    let b = self.bricks[bidx];
                    if b.occ == 0 {
                        continue;
                    }
                    let start = nodes.len();
                    if b.internal_components <= 1 {
                        nodes.push(GraphNode {
                            bpos: [bx, by, bz],
                            occ: b.occ,
                            mat: b.dominant_mat,
                            grounded: b.grounded,
                            is_rubble: b.is_rubble,
                            is_leaves: b.dominant_mat == LEAVES,
                            mass_g: u64::from(b.mass_g),
                        });
                    } else {
                        seam_bricks_split += 1;
                        if let Some(comps) = self.seam_components.get(&bidx) {
                            for c in comps {
                                nodes.push(GraphNode {
                                    bpos: [bx, by, bz],
                                    occ: c.occ,
                                    mat: c.mat,
                                    grounded: c.grounded,
                                    is_rubble: c.is_rubble,
                                    is_leaves: c.mat == LEAVES,
                                    mass_g: u64::from(c.mass_g),
                                });
                            }
                        } else {
                            let (comps, n_comps) = split_brick_components(b.occ);
                            let total_non_ground = (b.occ & !b.ground_mask).count_ones().max(1) as u64;
                            for &comp in &comps[..n_comps] {
                                let c_grounded = (comp & b.ground_mask) != 0;
                                let c_non_ground = (comp & !b.ground_mask).count_ones() as u64;
                                let c_mass = if c_grounded {
                                    0
                                } else {
                                    (u64::from(b.mass_g).saturating_mul(c_non_ground) + total_non_ground / 2)
                                        / total_non_ground
                                };
                                nodes.push(GraphNode {
                                    bpos: [bx, by, bz],
                                    occ: comp,
                                    mat: b.dominant_mat,
                                    grounded: c_grounded,
                                    is_rubble: !c_grounded && b.is_rubble,
                                    is_leaves: b.dominant_mat == LEAVES,
                                    mass_g: c_mass,
                                });
                            }
                        }
                    }
                    brick_node_range[bidx] = (start, nodes.len());
                }
            }
        }

        let n_nodes = nodes.len();
        if n_nodes == 0 {
            return BrickStructuralResult::default();
        }

        // 2. Build 6-face adjacency edges with exact face-abutment contact area (1..=16 voxels).
        // Contiguous edges avoid one heap allocation per occupied brick. Preserve
        // face and neighbour order for deterministic equal-cost paths.
        adj.clear();
        offsets.clear();
        for ni in 0..n_nodes {
            offsets.push(adj.len());
            let a = nodes[ni];
            let [bx, by, bz] = a.bpos;
            let a_faces = brick_face_occ(a.occ);
            for (face, dir) in FACE_DIRS.iter().enumerate() {
                if a_faces & (1 << face) == 0 {
                    continue;
                }
                let nx = bx as i32 + dir[0];
                let ny = by as i32 + dir[1];
                let nz = bz as i32 + dir[2];
                if nx < 0 || ny < 0 || nz < 0 || nx >= dx as i32 || ny >= dy as i32 || nz >= dz as i32 {
                    continue;
                }
                let nb_idx = self.brick_index(nx as usize, ny as usize, nz as usize);
                let (ns, ne) = brick_node_range[nb_idx];
                if ns == ne {
                    continue;
                }
                for nj in ns..ne {
                    let b = nodes[nj];
                    let area = face_abut_count(a.occ, b.occ, face);
                    if area > 0 {
                        adj.push(GraphEdge {
                            to: nj,
                            face: face as u8,
                            contact_cells: area,
                            torn: false,
                        });
                    }
                }
            }
        }

        offsets.push(adj.len());
        let range = |i: usize| offsets[i]..offsets[i + 1];

        // 3. Deterministic multi-round connectivity + load-bearing stress propagation.
        const UNREACHED: u16 = u16::MAX;
        const MAX_STRESS_ROUNDS: u32 = 6;

        cost.resize(n_nodes, UNREACHED);
        parent.resize(n_nodes, usize::MAX);
        parent_face.resize(n_nodes, 0);
        parent_area.resize(n_nodes, 0);
        settled.resize(n_nodes, false);
        carried_mass.resize(n_nodes, 0);
        moment_x.resize(n_nodes, 0);
        moment_z.resize(n_nodes, 0);
        hang_moment.resize(n_nodes, 0);
        node_fail_reason.clear();
        node_fail_reason.resize(n_nodes, None);
        let mut overloaded_edges: Vec<StressFailureEdge> = Vec::new();
        let mut max_stress_permille = 0u32;
        let mut stress_rounds = 0u32;
        let mut last_round_torn = false;

        buckets.resize_with(MAX_BUCKETS, VecDeque::new);

        let run_connectivity = |adj: &[GraphEdge],
                                cost: &mut [u16],
                                parent: &mut [usize],
                                parent_face: &mut [u8],
                                parent_area: &mut [u8],
                                settled: &mut [bool],
                                order: &mut Vec<usize>,
                                buckets: &mut [VecDeque<usize>]| {
            cost.fill(UNREACHED);
            parent.fill(usize::MAX);
            parent_face.fill(0);
            parent_area.fill(0);
            settled.fill(false);
            order.clear();
            for q in buckets.iter_mut() {
                q.clear();
            }

            // Seed grounded nodes at cost 0 in deterministic index order.
            for (ni, node) in nodes.iter().enumerate() {
                if node.grounded {
                    cost[ni] = 0;
                    buckets[0].push_back(ni);
                }
            }

            // Multi-bucket Dijkstra: +Y (rests on below) = +0, lateral = +1, -Y (hangs from above) = +2.
            for c in 0..MAX_BUCKETS {
                while let Some(u) = buckets[c].pop_front() {
                    if settled[u] || cost[u] as usize != c {
                        continue;
                    }
                    settled[u] = true;
                    order.push(u);
                    let src = nodes[u];
                    for e in &adj[range(u)] {
                        if e.torn {
                            continue;
                        }
                        let v = e.to;
                        let dst = nodes[v];
                        if dst.grounded {
                            continue;
                        }
                        let step_cost: usize = match e.face {
                            3 => 0, // +Y: child rests directly on parent below
                            2 => 2, // -Y: child hangs from parent above
                            _ => 1, // ±X, ±Z: lateral cantilever
                        };
                        if step_cost > 0 && (src.is_rubble || dst.is_rubble) {
                            continue;
                        }
                        if step_cost > 0 && src.is_leaves != dst.is_leaves {
                            continue;
                        }
                        let cap = material_cap(dst.mat);
                        let next_c = c + step_cost;
                        if next_c >= MAX_BUCKETS
                            || next_c > cap.max_brick_span as usize
                            || next_c >= cost[v] as usize
                        {
                            continue;
                        }
                        cost[v] = next_c as u16;
                        parent[v] = u;
                        parent_face[v] = e.face;
                        parent_area[v] = e.contact_cells;
                        buckets[next_c].push_back(v);
                    }
                }
            }
        };

        for round in 0..MAX_STRESS_ROUNDS {
            stress_rounds = round + 1;
            run_connectivity(
                adj,
                cost,
                parent,
                parent_face,
                parent_area,
                settled,
                order,
                buckets,
            );

            // Reverse topological load + signed horizontal bending-moment propagation in pure integer grams / g·cells.
            // Symmetric loads on opposite sides of a column cancel cleanly (`+Mx - Mx = 0`), while asymmetric
            // overhangs accumulate true cantilever bending moment.
            carried_mass.fill(0);
            moment_x.fill(0);
            moment_z.fill(0);
            hang_moment.fill(0);
            for &v in order.iter().rev() {
                let node = nodes[v];
                if node.grounded {
                    continue;
                }
                carried_mass[v] = carried_mass[v].saturating_add(node.mass_g);
                let u = parent[v];
                if u == usize::MAX {
                    continue;
                }
                let cm = carried_mass[v];
                let cm_i = cm.min(i64::MAX as u64 / 8) as i64;
                carried_mass[u] = carried_mass[u].saturating_add(cm);
                match parent_face[v] {
                    // +Y: child rests on parent below; pass half of net unbalanced moment into supporting column.
                    3 => {
                        moment_x[u] = moment_x[u].saturating_add(moment_x[v] / 2);
                        moment_z[u] = moment_z[u].saturating_add(moment_z[v] / 2);
                        hang_moment[u] = hang_moment[u].saturating_add(hang_moment[v] / 2);
                    }
                    // -Y: child hangs from parent above; 1.5x tensile/bending penalty over 4-cell lever arm.
                    2 => {
                        moment_x[u] = moment_x[u].saturating_add(moment_x[v]);
                        moment_z[u] = moment_z[u].saturating_add(moment_z[v]);
                        hang_moment[u] = hang_moment[u]
                            .saturating_add(hang_moment[v])
                            .saturating_add(cm.saturating_mul(6));
                    }
                    // -X: child at -X from parent -> lever arm -4 cells along X.
                    0 => {
                        moment_x[u] = moment_x[u]
                            .saturating_add(moment_x[v])
                            .saturating_sub(cm_i.saturating_mul(4));
                        moment_z[u] = moment_z[u].saturating_add(moment_z[v]);
                        hang_moment[u] = hang_moment[u].saturating_add(hang_moment[v]);
                    }
                    // +X: child at +X from parent -> lever arm +4 cells along X.
                    1 => {
                        moment_x[u] = moment_x[u]
                            .saturating_add(moment_x[v])
                            .saturating_add(cm_i.saturating_mul(4));
                        moment_z[u] = moment_z[u].saturating_add(moment_z[v]);
                        hang_moment[u] = hang_moment[u].saturating_add(hang_moment[v]);
                    }
                    // -Z: child at -Z from parent -> lever arm -4 cells along Z.
                    4 => {
                        moment_x[u] = moment_x[u].saturating_add(moment_x[v]);
                        moment_z[u] = moment_z[u]
                            .saturating_add(moment_z[v])
                            .saturating_sub(cm_i.saturating_mul(4));
                        hang_moment[u] = hang_moment[u].saturating_add(hang_moment[v]);
                    }
                    // +Z: child at +Z from parent -> lever arm +4 cells along Z.
                    _ => {
                        moment_x[u] = moment_x[u].saturating_add(moment_x[v]);
                        moment_z[u] = moment_z[u]
                            .saturating_add(moment_z[v])
                            .saturating_add(cm_i.saturating_mul(4));
                        hang_moment[u] = hang_moment[u].saturating_add(hang_moment[v]);
                    }
                }
            }

            // Evaluate every active parent->child load-bearing edge against contact-area-scaled capacities.
            let mut torn_any = false;
            for &v in order.iter() {
                let u = parent[v];
                if u == usize::MAX || nodes[v].grounded {
                    continue;
                }
                let area = u64::from(parent_area[v].max(1));
                let face = parent_face[v];
                let cap_v = material_cap(nodes[v].mat);
                let cap_u = material_cap(nodes[u].mat);
                // Effective joint capacity uses the weaker of the two non-ground materials (or the child's
                // material when anchored directly to grounded bedrock/floor).
                let (comp_base, shear_base, moment_base) = if nodes[u].grounded {
                    (
                        cap_v.compressive_per_cell_g,
                        cap_v.shear_per_cell_g,
                        cap_v.moment_per_cell_g_cells,
                    )
                } else {
                    (
                        cap_v.compressive_per_cell_g.min(cap_u.compressive_per_cell_g),
                        cap_v.shear_per_cell_g.min(cap_u.shear_per_cell_g),
                        cap_v.moment_per_cell_g_cells.min(cap_u.moment_per_cell_g_cells),
                    )
                };
                let comp_cap = comp_base.saturating_mul(area).max(1);
                let shear_cap = shear_base.saturating_mul(area).max(1);
                let moment_cap = moment_base.saturating_mul(area).max(1);

                let load_g = carried_mass[v];
                let load_i = load_g.min(i64::MAX as u64 / 8) as i64;
                let (edge_mx, edge_mz, edge_hang) = match face {
                    3 => (moment_x[v], moment_z[v], hang_moment[v]),
                    2 => (moment_x[v], moment_z[v], hang_moment[v].saturating_add(load_g.saturating_mul(6))),
                    0 => (moment_x[v].saturating_sub(load_i.saturating_mul(4)), moment_z[v], hang_moment[v]),
                    1 => (moment_x[v].saturating_add(load_i.saturating_mul(4)), moment_z[v], hang_moment[v]),
                    4 => (moment_x[v], moment_z[v].saturating_sub(load_i.saturating_mul(4)), hang_moment[v]),
                    _ => (moment_x[v], moment_z[v].saturating_add(load_i.saturating_mul(4)), hang_moment[v]),
                };
                let moment_edge = edge_mx
                    .unsigned_abs()
                    .saturating_add(edge_mz.unsigned_abs())
                    .saturating_add(edge_hang);

                let comp_pm = ((load_g.saturating_mul(1000)) / comp_cap).min(u32::MAX as u64) as u32;
                let shear_pm = if face != 3 {
                    ((load_g.saturating_mul(1000)) / shear_cap).min(u32::MAX as u64) as u32
                } else {
                    0
                };
                let bend_pm = if face != 3 || moment_edge > 0 {
                    ((moment_edge.saturating_mul(1000)) / moment_cap).min(u32::MAX as u64) as u32
                } else {
                    0
                };

                let peak_pm = comp_pm.max(shear_pm).max(bend_pm);
                if peak_pm > max_stress_permille {
                    max_stress_permille = peak_pm;
                }

                let fail_reason = if comp_pm >= 1000 && comp_pm >= shear_pm && comp_pm >= bend_pm {
                    Some(BrickFailureReason::CompressionOverload)
                } else if bend_pm >= 1000 && bend_pm >= shear_pm {
                    Some(BrickFailureReason::BendingOverload)
                } else if shear_pm >= 1000 {
                    Some(BrickFailureReason::ShearOverload)
                } else {
                    None
                };

                if let Some(reason) = fail_reason {
                    torn_any = true;
                    // Tear both directions of this overloaded edge so re-propagation cannot traverse it.
                    for e in &mut adj[range(u)] {
                        if e.to == v && e.face == face {
                            e.torn = true;
                        }
                    }
                    let opp = opposite_face(face as usize) as u8;
                    for e in &mut adj[range(v)] {
                        if e.to == u && e.face == opp {
                            e.torn = true;
                        }
                    }
                    node_fail_reason[v].get_or_insert(reason);
                    let to_world = |p: [usize; 3]| [
                        self.low_cell[0] + (p[0] as i32) * 4,
                        self.low_cell[1] + (p[1] as i32) * 4,
                        self.low_cell[2] + (p[2] as i32) * 4,
                    ];
                    overloaded_edges.push(StressFailureEdge {
                        parent_brick: to_world(nodes[u].bpos),
                        child_brick: to_world(nodes[v].bpos),
                        face,
                        contact_cells: parent_area[v],
                        stress_permille: peak_pm,
                        reason,
                    });
                }
            }

            last_round_torn = torn_any;
            if !torn_any {
                break;
            }
        }

        // Recompute connectivity once more if the final stress round tore edges, so nodes whose
        // last remaining support broke on the final round are classified as detached (#1777).
        if last_round_torn {
            run_connectivity(
                adj,
                cost,
                parent,
                parent_face,
                parent_area,
                settled,
                order,
                buckets,
            );
        }

        // 4. Group all unreached nodes into 6-connected detached brick clusters (deterministic order).
        let visited = settled;
        visited.fill(false);
        let mut detached: Vec<DetachedBrickCluster> = Vec::new();

        for start in 0..n_nodes {
            if cost[start] != UNREACHED || nodes[start].grounded || visited[start] {
                continue;
            }
            visited[start] = true;
            stack.clear();
            stack.push(start);
            let mut bricks_out: Vec<([i32; 3], u64)> = Vec::new();
            let mut cell_count = 0usize;
            let mut mass_g = 0u64;
            let mut mat_mass = [0u64; 16];
            let mut low_cell = [i32::MAX; 3];
            let mut high_cell = [i32::MIN; 3];
            let mut reason = BrickFailureReason::Disconnected;

            while let Some(u) = stack.pop() {
                let node = nodes[u];
                if let Some(r) = node_fail_reason[u] {
                    reason = r;
                }
                let origin = [
                    self.low_cell[0] + (node.bpos[0] as i32) * 4,
                    self.low_cell[1] + (node.bpos[1] as i32) * 4,
                    self.low_cell[2] + (node.bpos[2] as i32) * 4,
                ];
                bricks_out.push((origin, node.occ));
                cell_count += node.occ.count_ones() as usize;
                mass_g = mass_g.saturating_add(node.mass_g);
                mat_mass[(node.mat & 15) as usize] =
                    mat_mass[(node.mat & 15) as usize].saturating_add(node.mass_g.max(1));
                let (lo, hi) = crate::tree::bounds_from_mask(node.occ);
                for a in 0..3 {
                    low_cell[a] = low_cell[a].min(origin[a] + lo[a] as i32);
                    high_cell[a] = high_cell[a].max(origin[a] + hi[a] as i32 + 1);
                }
                for e in &adj[range(u)] {
                    if e.torn {
                        continue;
                    }
                    let v = e.to;
                    if cost[v] == UNREACHED && !nodes[v].grounded && !visited[v] {
                        visited[v] = true;
                        stack.push(v);
                    }
                }
            }

            bricks_out.sort_unstable_by_key(|&(o, occ)| (o[1], o[2], o[0], occ));
            let dominant_mat = mat_mass
                .iter()
                .enumerate()
                .max_by_key(|&(m, &w)| (w, core::cmp::Reverse(m)))
                .map_or(BRICK, |(m, _)| m as u8);
            detached.push(DetachedBrickCluster {
                bricks: bricks_out,
                cell_count,
                mass_g,
                dominant_mat,
                low_cell,
                high_cell,
                reason,
            });
        }

        detached.sort_unstable_by_key(|c| (c.low_cell[1], c.low_cell[2], c.low_cell[0], c.cell_count));
        BrickStructuralResult {
            detached,
            overloaded_edges,
            max_stress_permille,
            seam_bricks_split,
            stress_rounds,
        }
    }
}

#[test]
fn dense_graph_reuses_flat_edges_and_resets_empty_ranges() {
    let mut g = BrickGraph::new([0; 3], [16; 3]);
    g.bricks.fill(BrickSummary::from_mask(u64::MAX, BRICK, true));
    assert!(g.evaluate().detached.is_empty());
    let layout = || GRAPH.with_borrow(|s| (s.edges.as_ptr(), s.edges.len(), s.offsets.len()));
    let first = layout();
    assert_eq!(first.1, 6 * 15 * 16 * 16);
    assert_eq!(first.2, 4097);
    g.bricks.fill(BrickSummary::default());
    g.set_brick(1, 1, 1, 1, BRICK, false);
    assert_eq!(g.evaluate().detached.len(), 1);
    assert_eq!(layout(), (first.0, 0, 2));
}
