//! Compact auxiliary per-pack roof lookup for tower tiers on coarse-only Bay packs (#2580).
//!
//! Coarse tiles (`tiles/1` at `tstep = 20`, `tiles/2` at `tstep = 160`) carry no building rows
//! (`buildings.is_empty()`) and render buildings through `What::Mass`. When procedural tower
//! tier trees refine a building's skyline heights, this module builds an immutable, reversible
//! sparse override table per coarse pack at load/rules-apply time without mutating `Pack`.
//!
//! Safety invariants:
//! - Coarse-only packs (`buildings.is_empty()` and `tstep > 5`); fine packs return empty with
//!   zero heap allocation and zero grid reads.
//! - Unaffected packs (no tower bbox intersects the pack's top grid) do zero grid work and
//!   allocate zero bytes.
//! - Overrides are restricted to each tower's exact root polygon (including courtyard holes)
//!   with a majority-cell guard (`center` plus at least 2 of 4 symmetric quadrants), verified
//!   occupied (`BUILT`, non-`CANOPY`, non-`NONE`, above ground, non-zero `walls` when present),
//!   and excluded wherever a landmark (`LND1` / `HSE1`) or bridge deck governs the cell.
//! - Adjacent tile seams and overlapping tower inputs resolve deterministically, independent of
//!   input slice order.

use super::*;
use std::cmp::Reverse;

const FLAG_HAS_TINT: u8 = 1;
/// Maximum top-grid dimension accepted by `Pack` headers (`pack.rs`).
const MAX_COARSE_TW: i32 = 8192;

/// Borrowed descriptor of one tower building supplied to [`CoarseRoofs::new`] at pack load.
///
/// All coordinates are in absolute pack decimetres (`x` east, `z` south, `y` up from sea level).
#[derive(Clone, Copy, Debug)]
pub(super) struct CoarseTower<'a> {
    /// Stable building identity key (e.g. `houses::record::key(low, high)`), used for
    /// `landmarks::built_over` checks and deterministic overlap tie-breaking.
    pub(super) key: u64,
    /// Axis-aligned bounding box minimum `[min_x, min_z]` of `root` in absolute pack dm.
    pub(super) low: [i32; 2],
    /// Axis-aligned bounding box maximum `[max_x, max_z]` of `root` in absolute pack dm.
    pub(super) high: [i32; 2],
    /// Original building's exact root polygon vertices `[x, z, looks]` in absolute pack dm.
    /// Bit 4 (`v[2] & 4 != 0`) marks the last vertex of each closed ring (outer ring + holes).
    pub(super) root: &'a [[i32; 3]],
    /// Nominal wall `Kind` (`b.wall`, or `0` to keep the coarse pack's existing `p.walls[cell]`).
    pub(super) wall: Kind,
    /// Optional uniform roof tint byte (`None` keeps the coarse pack's existing `p.tint[cell]`).
    pub(super) tint: Option<u8>,
}

#[cfg(test)]
/// Optional borrowed tier node for [`eval_tier_tree`].
#[derive(Clone, Copy, Debug)]
pub(super) struct CoarseTier<'a> {
    /// Parent tier index (`None` for the root tier, which covers `CoarseTower::root`).
    pub(super) parent: Option<usize>,
    /// Absolute roof elevation in decimetres.
    pub(super) top: i32,
    /// Closed child polygon ring `[[x, z]]` in absolute pack dm (empty for the root tier).
    pub(super) ring: &'a [[i32; 2]],
}

/// Borrowed overlay context for landmark and bridge exclusion without re-borrowing `STATE`.
#[derive(Clone, Copy)]
pub(super) struct CoarseContext<'a> {
    /// Whether hand-authored landmarks (`LND1`) are active (`st.landmarks.get()`).
    pub(super) landmarks_on: bool,
    /// Active landmark placements (`&st.heroes.borrow()`).
    pub(super) heroes: &'a [Hero],
    /// Loaded surveyed bridges (`Some(&st.bridges.borrow())` when `st.bridges_loaded.get()`).
    pub(super) bridges: Option<&'a Bridges>,
}

#[cfg(test)]
impl CoarseContext<'static> {
    pub(super) const EMPTY: Self = Self {
        landmarks_on: false,
        heroes: &[],
        bridges: None,
    };
}

/// Resolved coarse-cell override returned by [`CoarseRoofs::sample_at`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct CoarseSample {
    /// Overridden roof elevation in absolute pack dm.
    pub(super) top: i32,
    /// Optional nominal wall `Kind` override (`None` when `tower.wall == 0`).
    pub(super) wall: Option<Kind>,
    /// Optional uniform roof tint override (`None` when `tower.tint` was `None`).
    pub(super) tint: Option<u8>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct PackGridStamp {
    gx0: i32,
    gz0: i32,
    gstep: i32,
    tx0: i32,
    tz0: i32,
    tstep: i32,
    tw: i32,
}

impl PackGridStamp {
    #[inline]
    fn of(p: &Pack) -> Self {
        Self {
            gx0: p.gx0,
            gz0: p.gz0,
            gstep: p.gstep,
            tx0: p.tx0,
            tz0: p.tz0,
            tstep: p.tstep,
            tw: p.tw,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Entry {
    col: u16,
    top: i16,
    wall: Kind,
    tint: u8,
    flags: u8,
}

const _: () = assert!(std::mem::size_of::<Entry>() == 8);

/// Compact, reversible per-pack sparse lookup of overridden coarse roof heights.
///
/// Stores overridden cells in a row-offset CSR over `[min_row..=max_row]` (0 heap bytes for
/// unaffected packs). Never mutates `Pack`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct CoarseRoofs {
    stamp: PackGridStamp,
    min_row: u16,
    max_top: i16,
    bounds: [i32; 4],
    row_offsets: Vec<u32>,
    entries: Vec<Entry>,
}

impl Default for CoarseRoofs {
    fn default() -> Self {
        Self {
            stamp: PackGridStamp::default(),
            min_row: 0,
            max_top: NONE,
            bounds: [0; 4],
            row_offsets: Vec::new(),
            entries: Vec::new(),
        }
    }
}

#[derive(Clone, Copy)]
struct Candidate {
    row: u16,
    col: u16,
    q_in: u8,
    key: u64,
    low: [i32; 2],
    high: [i32; 2],
    entry: Entry,
}

/// True when `p` is a valid coarse-only pack that lacks building rows and renders via `What::Mass`.
fn is_coarse_only(p: &Pack) -> bool {
    if !p.buildings.is_empty() || p.tstep <= 5 || p.gstep <= 0 || p.gw < 2 || p.tw <= 0 || p.tw > MAX_COARSE_TW {
        return false;
    }
    let Some(tw) = usize::try_from(p.tw).ok() else {
        return false;
    };
    let Some(gw) = usize::try_from(p.gw).ok() else {
        return false;
    };
    let Some(top_n) = tw.checked_mul(tw) else {
        return false;
    };
    let Some(ground_n) = gw.checked_mul(gw) else {
        return false;
    };
    p.top.len() == top_n
        && p.class.len() == top_n
        && p.ground.len() == ground_n
        && (p.walls.is_empty() || p.walls.len() == top_n)
}

/// Exact integer odd-even ray-casting at `(x + 0.5, z + 0.5)` against a multi-ring root polygon
/// (`v[2] & 4 != 0` closes each ring, so interior courtyard holes flip parity back to outside).
fn point_in_root(verts: &[[i32; 3]], x: i32, z: i32) -> bool {
    if verts.len() < 3 {
        return false;
    }
    let px2 = i128::from(x) * 2 + 1;
    let pz2 = i128::from(z) * 2 + 1;
    let mut inside = false;
    let mut start = 0usize;
    for (i, a) in verts.iter().enumerate() {
        let last = a[2] & 4 != 0 || i + 1 == verts.len();
        let c = if last { verts[start] } else { verts[i + 1] };
        if last {
            start = i + 1;
        }
        if (a[1] > z) != (c[1] > z) {
            let dy = i128::from(c[1]) - i128::from(a[1]);
            let lhs = (px2 - i128::from(a[0]) * 2) * dy;
            let rhs = (pz2 - i128::from(a[1]) * 2) * (i128::from(c[0]) - i128::from(a[0]));
            if (dy > 0 && lhs < rhs) || (dy < 0 && lhs > rhs) {
                inside = !inside;
            }
        }
    }
    inside
}

#[cfg(test)]
/// Exact integer odd-even ray-casting at `(x + 0.5, z + 0.5)` against a single closed 2D ring.
fn point_in_ring_2d(ring: &[[i32; 2]], x: i32, z: i32) -> bool {
    let n = ring.len();
    if n < 3 {
        return false;
    }
    let px2 = i128::from(x) * 2 + 1;
    let pz2 = i128::from(z) * 2 + 1;
    let mut inside = false;
    for i in 0..n {
        let a = ring[i];
        let c = ring[if i + 1 < n { i + 1 } else { 0 }];
        if (a[1] > z) != (c[1] > z) {
            let dy = i128::from(c[1]) - i128::from(a[1]);
            let lhs = (px2 - i128::from(a[0]) * 2) * dy;
            let rhs = (pz2 - i128::from(a[1]) * 2) * (i128::from(c[0]) - i128::from(a[0]));
            if (dy > 0 && lhs < rhs) || (dy < 0 && lhs > rhs) {
                inside = !inside;
            }
        }
    }
    inside
}

#[cfg(test)]
/// Pure, cycle-safe evaluator for a borrowed tower tier tree at `(x, z)` (assumed inside `root`).
///
/// Picks the deepest tier whose ring and entire non-root ancestor chain contain `(x, z)`.
/// Overlapping siblings at the same depth break ties deterministically by higher `top`.
pub(super) fn eval_tier_tree(tiers: &[CoarseTier<'_>], x: i32, z: i32) -> Option<i32> {
    if tiers.is_empty() {
        return None;
    }
    let mut best: Option<(usize, i32)> = None;
    for tier in tiers {
        let in_self = if tier.parent.is_none() {
            tier.ring.is_empty() || point_in_ring_2d(tier.ring, x, z)
        } else {
            point_in_ring_2d(tier.ring, x, z)
        };
        if !in_self {
            continue;
        }
        let mut depth = 0usize;
        let mut cur = tier.parent;
        let mut valid = true;
        while let Some(pidx) = cur {
            depth += 1;
            if depth >= tiers.len() || pidx >= tiers.len() {
                valid = false;
                break;
            }
            let parent = tiers[pidx];
            if parent.parent.is_some() {
                if !point_in_ring_2d(parent.ring, x, z) {
                    valid = false;
                    break;
                }
            } else if !parent.ring.is_empty() && !point_in_ring_2d(parent.ring, x, z) {
                valid = false;
                break;
            }
            cur = parent.parent;
        }
        if !valid {
            continue;
        }
        if best.is_none_or(|(bd, bt)| (depth, tier.top) > (bd, bt)) {
            best = Some((depth, tier.top));
        }
    }
    best.map(|(_, top)| top)
}

fn hero_claims_column(heroes: &[Hero], x: i32, z: i32, g: i32, ys: &[i32]) -> bool {
    for h in heroes {
        if x < h.low[0] || z < h.low[1] || x > h.high[0] || z > h.high[1] {
            continue;
        }
        let Some(r) = landmarks::reach(h.sort) else {
            continue;
        };
        let (u, w) = h.local(x, z, 0.5);
        if u < r[0] || u >= r[3] || w < r[2] || w >= r[5] {
            continue;
        }
        for &y in ys {
            let up = (y - h.at[1]) as f32 * 0.1 + 0.05;
            let over_g = (y - g) as f32 * 0.1 + 0.05;
            if landmarks::owns_world(h.sort, u, up, over_g, w)
                || landmarks::kind_at_world(h.sort, u, up, over_g, w, 0.1, h.along) != 0
            {
                return true;
            }
        }
    }
    false
}

/// Mirrors `Pack::apply_lots` (`pack.rs:1155, 1171, 1187`) to exclude whole buildings owned by landmarks.
fn tower_is_landmark(p: &Pack, ctx: CoarseContext<'_>, tower: &CoarseTower<'_>) -> bool {
    if tower.key != 0 && landmarks::built_over(tower.key) {
        return true;
    }
    if !ctx.landmarks_on || ctx.heroes.is_empty() {
        return false;
    }
    let lot = [tower.low[0], tower.low[1], tower.high[0], tower.high[1]];
    let mut any_near = false;
    for h in ctx.heroes {
        if h.along == [1.0, 0.0] && landmarks::replacement(h.sort, h.at[0], h.at[2]) == Some(lot) {
            return true;
        }
        if tower.low[0] <= h.high[0]
            && tower.low[1] <= h.high[1]
            && tower.high[0] >= h.low[0]
            && tower.high[1] >= h.low[1]
        {
            any_near = true;
        }
    }
    if !any_near {
        return false;
    }
    let wide = i64::from(tower.high[0]) - i64::from(tower.low[0]);
    let deep = i64::from(tower.high[1]) - i64::from(tower.low[1]);
    let step = (wide.max(deep) / 40).max(3);
    let (mut inside, mut taken) = (0u64, 0u64);
    let mut z = i64::from(tower.low[1]);
    while z <= i64::from(tower.high[1]) {
        let mut x = i64::from(tower.low[0]);
        while x <= i64::from(tower.high[0]) {
            if let (Ok(xi), Ok(zi)) = (i32::try_from(x), i32::try_from(z)) {
                if point_in_root(tower.root, xi, zi) {
                    inside += 1;
                    let g = p.ground(xi, zi);
                    let top_ref = p
                        .cell(xi, zi)
                        .and_then(|k| (p.top[k] != NONE).then_some(i32::from(p.top[k])))
                        .filter(|&t| t > g)
                        .unwrap_or(g + 100);
                    let y0 = g.saturating_add(10);
                    let y1 = g + (top_ref - g) / 2;
                    if hero_claims_column(ctx.heroes, xi, zi, g, &[y0])
                        && hero_claims_column(ctx.heroes, xi, zi, g, &[y1])
                    {
                        taken += 1;
                    }
                }
            }
            x += step;
        }
        z += step;
    }
    inside > 0 && taken * 10 >= inside * 9
}

/// Excludes any coarse cell governed by a surveyed bridge deck or a landmark (including landmark decks).
fn cell_is_landmark_or_bridge(
    p: &Pack,
    ctx: CoarseContext<'_>,
    cx: i32,
    cz: i32,
    g: i32,
    orig_top: i32,
    eval_top: i32,
) -> bool {
    let size = p.tstep.min(16);
    if let Some(br) = ctx.bridges {
        let mut cb = br.eval_point(cx as f32 + 0.5, cz as f32 + 0.5, size);
        if cb.has_deck() {
            let here4 = ((p.ground_height(cx, cz) + 1.0) * 4.0).round() as i32;
            cb.yield_to_ground(cx, cz, |qx, qz| {
                if (qx, qz) == (cx, cz) {
                    here4
                } else {
                    ((p.ground_height(qx, qz) + 1.0) * 4.0).round() as i32
                }
            });
            if cb.has_deck()
                && cb
                    .lowest_soffit_above(g)
                    .is_none_or(|s| orig_top >= s - 12 || eval_top >= s - 12)
            {
                return true;
            }
        }
    }
    if ctx.landmarks_on && !ctx.heroes.is_empty() {
        let beside = 4.0 + size as f32 * 0.25;
        let tower_m = 3.0 + size as f32 * 0.05;
        let reach = (beside * 10.0) as i32;
        for h in ctx.heroes {
            if cx >= h.low[0].saturating_sub(reach)
                && cz >= h.low[1].saturating_sub(reach)
                && cx <= h.high[0].saturating_add(reach)
                && cz <= h.high[1].saturating_add(reach)
            {
                let (u, w) = h.local(cx, cz, 0.5);
                if let Some((deck_m, past)) = landmarks::deck_beside(h.sort, u, w, beside) {
                    let deck = h.at[1].saturating_add((deck_m * 10.0) as i32);
                    let covers_roof = |roof: i32| {
                        deck - g > 120 && roof >= deck - 150 && (past <= tower_m || roof <= deck + 100)
                    };
                    if covers_roof(orig_top) || covers_roof(eval_top) {
                        return true;
                    }
                }
            }
        }
        let ys = [
            g.saturating_add(10),
            g + (orig_top - g) / 2,
            orig_top,
            g + (eval_top - g) / 2,
            eval_top,
        ];
        if hero_claims_column(ctx.heroes, cx, cz, g, &ys) {
            return true;
        }
    }
    false
}

impl CoarseRoofs {
    /// Builds a compact auxiliary roof override lookup for coarse-only pack `p`.
    ///
    /// Does zero grid work and allocates zero bytes when `p` is not coarse-only, `towers` is empty,
    /// or no tower bounding box overlaps `p`'s top grid. Never mutates `p`.
    pub(super) fn new<F>(
        p: &Pack,
        ctx: CoarseContext<'_>,
        towers: &[CoarseTower<'_>],
        mut eval: F,
    ) -> Self
    where
        F: FnMut(usize, i32, i32) -> Option<i32>,
    {
        if !is_coarse_only(p) || towers.is_empty() {
            return Self::default();
        }
        let tx0 = i64::from(p.tx0);
        let tz0 = i64::from(p.tz0);
        let tstep = i64::from(p.tstep);
        let tw = i64::from(p.tw);
        let tx1 = tx0 + tw * tstep;
        let tz1 = tz0 + tw * tstep;
        let half = tstep / 2;
        let q_lo = tstep / 4;
        let q_hi = tstep - 1 - q_lo;

        let mut candidates: Vec<Candidate> = Vec::new();
        for (ti, tower) in towers.iter().enumerate() {
            if tower.root.len() < 3 || tower.low[0] > tower.high[0] || tower.low[1] > tower.high[1] {
                continue;
            }
            if i64::from(tower.high[0]) < tx0
                || i64::from(tower.low[0]) >= tx1
                || i64::from(tower.high[1]) < tz0
                || i64::from(tower.low[1]) >= tz1
            {
                continue;
            }
            if tower_is_landmark(p, ctx, tower) {
                continue;
            }
            let i0 = (i64::from(tower.low[0]) - tx0).div_euclid(tstep).clamp(0, tw - 1);
            let i1 = (i64::from(tower.high[0]) - tx0).div_euclid(tstep).clamp(0, tw - 1);
            let j0 = (i64::from(tower.low[1]) - tz0).div_euclid(tstep).clamp(0, tw - 1);
            let j1 = (i64::from(tower.high[1]) - tz0).div_euclid(tstep).clamp(0, tw - 1);
            let tw_usize = p.tw as usize;
            let flags = u8::from(tower.tint.is_some()) * FLAG_HAS_TINT;
            let tint = tower.tint.unwrap_or(0);

            for j in j0..=j1 {
                let z0 = tz0 + j * tstep;
                let (Ok(cz), Ok(zq0), Ok(zq1)) = (
                    i32::try_from(z0 + half),
                    i32::try_from(z0 + q_lo),
                    i32::try_from(z0 + q_hi),
                ) else {
                    continue;
                };
                let row_base = (j as usize) * tw_usize;
                for i in i0..=i1 {
                    let k = row_base + (i as usize);
                    let cls = p.class[k];
                    if cls & BUILT == 0 || cls & CANOPY != 0 {
                        continue;
                    }
                    let orig_top = p.top[k];
                    if orig_top == NONE {
                        continue;
                    }
                    if !p.walls.is_empty() && p.walls[k] == 0 {
                        continue;
                    }
                    let x0 = tx0 + i * tstep;
                    let (Ok(cx), Ok(xq0), Ok(xq1)) = (
                        i32::try_from(x0 + half),
                        i32::try_from(x0 + q_lo),
                        i32::try_from(x0 + q_hi),
                    ) else {
                        continue;
                    };
                    if !point_in_root(tower.root, cx, cz) {
                        continue;
                    }
                    let q_in = u8::from(point_in_root(tower.root, xq0, zq0))
                        + u8::from(point_in_root(tower.root, xq1, zq0))
                        + u8::from(point_in_root(tower.root, xq0, zq1))
                        + u8::from(point_in_root(tower.root, xq1, zq1));
                    if q_in < 2 {
                        continue;
                    }
                    let g = p.ground(cx, cz);
                    if i32::from(orig_top) <= g {
                        continue;
                    }
                    let Some(eval_top) = eval(ti, cx, cz) else {
                        continue;
                    };
                    if eval_top <= g || eval_top <= i32::from(NONE) {
                        continue;
                    }
                    let top_i16 = eval_top.clamp(i32::from(NONE) + 1, i32::from(i16::MAX)) as i16;
                    if cell_is_landmark_or_bridge(p, ctx, cx, cz, g, i32::from(orig_top), i32::from(top_i16)) {
                        continue;
                    }
                    candidates.push(Candidate {
                        row: j as u16,
                        col: i as u16,
                        q_in,
                        key: tower.key,
                        low: tower.low,
                        high: tower.high,
                        entry: Entry {
                            col: i as u16,
                            top: top_i16,
                            wall: tower.wall,
                            tint,
                            flags,
                        },
                    });
                }
            }
        }

        if candidates.is_empty() {
            return Self::default();
        }

        // Order-independent deterministic winner per `(row, col)`:
        // higher quadrant coverage, then lower `key`, then higher `top`, then canonical bbox.
        candidates.sort_unstable_by_key(|c| {
            (
                c.row,
                c.col,
                Reverse(c.q_in),
                c.key,
                Reverse(c.entry.top),
                c.low,
                c.high,
            )
        });
        candidates.dedup_by(|b, a| a.row == b.row && a.col == b.col);

        let min_row = candidates[0].row;
        let max_row = candidates[candidates.len() - 1].row;
        let row_span = usize::from(max_row - min_row) + 1;
        let mut row_offsets = vec![0u32; row_span + 1];
        let mut entries = Vec::with_capacity(candidates.len());
        let mut min_col = u16::MAX;
        let mut max_col = 0u16;
        let mut max_top = NONE;

        for c in &candidates {
            let rel = usize::from(c.row - min_row);
            row_offsets[rel + 1] = row_offsets[rel + 1].saturating_add(1);
            min_col = min_col.min(c.col);
            max_col = max_col.max(c.col);
            max_top = max_top.max(c.entry.top);
            entries.push(c.entry);
        }
        for r in 1..=row_span {
            row_offsets[r] = row_offsets[r].saturating_add(row_offsets[r - 1]);
        }

        let bounds = [
            (tx0 + i64::from(min_col) * tstep).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
            (tz0 + i64::from(min_row) * tstep).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
            (tx0 + (i64::from(max_col) + 1) * tstep).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
            (tz0 + (i64::from(max_row) + 1) * tstep).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
        ];

        Self {
            stamp: PackGridStamp::of(p),
            min_row,
            max_top,
            bounds,
            row_offsets,
            entries,
        }
    }

    /// Convenience wrapper that borrows `landmarks`, `heroes`, and `bridges` from thread-local `STATE`.
    /// Call only when `st.heroes` and `st.bridges` are not mutably borrowed.
    pub(super) fn from_state<F>(p: &Pack, towers: &[CoarseTower<'_>], eval: F) -> Self
    where
        F: FnMut(usize, i32, i32) -> Option<i32>,
    {
        let landmarks_on = STATE.with(|st| st.landmarks.get());
        let local_heroes: Vec<Hero> = if landmarks_on && !towers.is_empty() {
            let wide = (p.gw - 1) * p.gstep;
            let pad = 400i32;
            let (x0, z0, x1, z1) = (p.gx0 - pad, p.gz0 - pad, p.gx0 + wide + pad, p.gz0 + wide + pad);
            with_hero_index(|all, idx| {
                let mut matched = Vec::new();
                idx.collect_in_box(all, x0, z0, x1, z1, &mut matched);
                if !idx.authored().is_empty() {
                    matched.extend_from_slice(idx.authored());
                    matched.sort_unstable();
                    matched.dedup();
                }
                matched.into_iter().map(|i| all[i as usize]).collect()
            })
        } else {
            Vec::new()
        };
        STATE.with(|st| {
            let bridges = st.bridges.borrow();
            let ctx = CoarseContext {
                landmarks_on,
                heroes: &local_heroes,
                bridges: st.bridges_loaded.get().then_some(&*bridges),
            };
            Self::new(p, ctx, towers, eval)
        })
    }

    #[cfg(test)]
    /// True if this lookup belongs to `p`'s exact grid stamp.
    #[inline]
    pub(super) fn matches_pack(&self, p: &Pack) -> bool {
        !self.entries.is_empty() && self.stamp == PackGridStamp::of(p)
    }

    /// Overridden roof top in absolute dm at `(x, z)` on an occupied coarse cell, or `None`.
    #[inline]
    pub(super) fn height_at(&self, p: &Pack, x: i32, z: i32) -> Option<i32> {
        self.sample_at(p, x, z).map(|s| s.top)
    }

    /// Full overridden `(top, wall, tint)` at `(x, z)` on an occupied coarse cell, or `None`.
    #[inline]
    pub(super) fn sample_at(&self, p: &Pack, x: i32, z: i32) -> Option<CoarseSample> {
        if self.entries.is_empty() || self.stamp != PackGridStamp::of(p) {
            return None;
        }
        let here = p.cell(x, z)?;
        let cls = *p.class.get(here)?;
        if cls & BUILT == 0 || cls & CANOPY != 0 || *p.top.get(here)? == NONE {
            return None;
        }
        if !p.walls.is_empty() && *p.walls.get(here)? == 0 {
            return None;
        }
        let tw = usize::try_from(p.tw).ok()?;
        let row = u16::try_from(here / tw).ok()?;
        let col = u16::try_from(here % tw).ok()?;
        if row < self.min_row {
            return None;
        }
        let rel = usize::from(row - self.min_row);
        let lo = *self.row_offsets.get(rel)? as usize;
        let hi = *self.row_offsets.get(rel + 1)? as usize;
        let slice = self.entries.get(lo..hi)?;
        let idx = slice.binary_search_by_key(&col, |e| e.col).ok()?;
        let e = slice[idx];
        Some(CoarseSample {
            top: i32::from(e.top),
            wall: (e.wall != 0).then_some(e.wall),
            tint: (e.flags & FLAG_HAS_TINT != 0).then_some(e.tint),
        })
    }

    /// Maximum overridden roof top intersecting `[x0, x1) x [z0, z1)` in absolute dm,
    /// allowing `span()` to respect higher tier crowns without mutating `p.highs`.
    pub(super) fn max_height_in(&self, p: &Pack, x0: i32, z0: i32, x1: i32, z1: i32) -> Option<i32> {
        if self.entries.is_empty() || self.stamp != PackGridStamp::of(p) || x0 >= x1 || z0 >= z1 {
            return None;
        }
        if x1 <= self.bounds[0] || z1 <= self.bounds[1] || x0 >= self.bounds[2] || z0 >= self.bounds[3] {
            return None;
        }
        let tx0 = i64::from(p.tx0);
        let tz0 = i64::from(p.tz0);
        let tstep = i64::from(p.tstep);
        let tw = i64::from(p.tw);
        if tstep <= 0 || tw <= 0 {
            return None;
        }
        let i0 = (i64::from(x0) - tx0).div_euclid(tstep).clamp(0, tw - 1) as u16;
        let i1 = (i64::from(x1) - 1 - tx0).div_euclid(tstep).clamp(0, tw - 1) as u16;
        let max_row = self.min_row.saturating_add(self.row_offsets.len().saturating_sub(2) as u16);
        let j0 = (i64::from(z0) - tz0).div_euclid(tstep).clamp(i64::from(self.min_row), i64::from(max_row)) as u16;
        let j1 = (i64::from(z1) - 1 - tz0).div_euclid(tstep).clamp(i64::from(self.min_row), i64::from(max_row)) as u16;
        if i0 > i1 || j0 > j1 {
            return None;
        }
        let mut best = NONE;
        for row in j0..=j1 {
            let rel = usize::from(row - self.min_row);
            let Some(&lo) = self.row_offsets.get(rel) else { continue };
            let Some(&hi) = self.row_offsets.get(rel + 1) else { continue };
            let Some(slice) = self.entries.get(lo as usize..hi as usize) else { continue };
            let start = slice.partition_point(|e| e.col < i0);
            for e in &slice[start..] {
                if e.col > i1 {
                    break;
                }
                best = best.max(e.top);
                if best == self.max_top {
                    return Some(i32::from(best));
                }
            }
        }
        (best != NONE).then(|| i32::from(best))
    }

    /// Clears all overrides and frees auxiliary buffers for reversible rollback or pack recycling.
    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }

    #[inline]
    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[cfg(test)]
    #[inline]
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    #[inline]
    pub(super) fn heap_bytes(&self) -> usize {
        self.row_offsets.capacity() * std::mem::size_of::<u32>()
            + self.entries.capacity() * std::mem::size_of::<Entry>()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hash::hash;

    /// Builds a synthetic coarse-only `Pack` (`buildings.is_empty()`, `walls` populated, no global state).
    fn synthetic_coarse_pack(tx0: i32, tz0: i32, tstep: i32, tw: i32, ground_y: i16) -> Pack {
        let gstep = tstep;
        let gw = tw + 1;
        let n_top = (tw * tw) as usize;
        let n_ground = (gw * gw) as usize;
        Pack {
            gstep,
            gw,
            gx0: tx0,
            gz0: tz0,
            ground: vec![ground_y; n_ground],
            tstep,
            tw,
            tx0,
            tz0,
            top: vec![NONE; n_top],
            class: vec![YARD; n_top],
            tint: vec![3; n_top],
            walls: vec![0; n_top],
            ..Pack::default()
        }
    }

    fn set_built_rect(p: &mut Pack, i0: i32, j0: i32, i1: i32, j1: i32, top: i16, wall: Kind) {
        let tw = p.tw as usize;
        for j in j0..j1 {
            for i in i0..i1 {
                let k = (j as usize) * tw + (i as usize);
                p.top[k] = top;
                p.class[k] = YARD | BUILT;
                p.walls[k] = wall;
            }
        }
    }

    fn rect_root(x0: i32, z0: i32, x1: i32, z1: i32) -> [[i32; 3]; 4] {
        [
            [x0, z0, 1],
            [x1, z0, 1],
            [x1, z1, 1],
            [x0, z1, 1 | 4],
        ]
    }

    fn rect_ring_2d(x0: i32, z0: i32, x1: i32, z1: i32) -> [[i32; 2]; 4] {
        [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]
    }

    /// Minimal valid `BRDG` binary blob with a single straight horizontal span (`bridges.rs` format).
    fn synthetic_bridge_bytes(a: [i32; 2], b: [i32; 2], y_dm: i32, half_w: u8, thick: u8) -> Vec<u8> {
        let mut out = Vec::new();
        // Header (20 bytes): magic 'BRDG', version=1, n_spans=1, n_verts=2, n_piers=0
        for w in [0x4744_5242i32, 1, 1, 2, 0] {
            out.extend_from_slice(&w.to_le_bytes());
        }
        // Span header (8 bytes): flags:u16, thick:u8, pad:u8, count:u16, pad:u16
        out.extend_from_slice(&0u16.to_le_bytes());
        out.push(thick);
        out.push(0);
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        // First vertex (16 bytes): x:i32, z:i32, y4:i32, hl:u8, hr:u8, vf:u8, pad:u8
        out.extend_from_slice(&a[0].to_le_bytes());
        out.extend_from_slice(&a[1].to_le_bytes());
        out.extend_from_slice(&(y_dm * 4).to_le_bytes());
        out.extend_from_slice(&[half_w, half_w, 0, 0]);
        // Second vertex delta (10 bytes): dx:i16, dz:i16, dy4:i16, hl:u8, hr:u8, vf:u8, pad:u8
        for d in [(b[0] - a[0]) as i16, (b[1] - a[1]) as i16, 0] {
            out.extend_from_slice(&d.to_le_bytes());
        }
        out.extend_from_slice(&[half_w, half_w, 0, 0]);
        out
    }

    #[test]
    fn tower_tiers_override_occupied_cells_and_preserve_pack_for_rollback() {
        let mut p = synthetic_coarse_pack(500_000, 660_000, 20, 32, 100);
        let wall_tower = kind(PLASTER, grey(2));
        let wall_neighbor = kind(BRICK, grey(6));
        // Tower footprint [500040..500280] x [660040..660280] (cells 2..14 x 2..14), original noisy lidar 410.
        set_built_rect(&mut p, 2, 2, 14, 14, 410, wall_tower);
        // Adjacent ordinary neighbor [500280..500400] x [660040..660280] (cells 14..20 x 2..14) at 320.
        set_built_rect(&mut p, 14, 2, 20, 14, 320, wall_neighbor);
        // Street, tree canopy, and BUILT-with-NONE hole cells around and inside.
        p.class[32 + 5] = ROAD;
        p.class[15 * 32 + 5] = GRASS_HERE | CANOPY;
        p.top[15 * 32 + 5] = 240;
        // One cell inside the tower has BUILT set in class but top == NONE (observed in dist-sf tiles/1).
        p.top[3 * 32 + 3] = NONE;

        let orig_top = p.top.clone();
        let orig_class = p.class.clone();
        let orig_tint = p.tint.clone();
        let orig_walls = p.walls.clone();

        let root = rect_root(500_040, 660_040, 500_280, 660_280);
        let shaft = rect_ring_2d(500_100, 660_100, 500_220, 660_220);
        let crown = rect_ring_2d(500_140, 660_140, 500_180, 660_180);
        let tiers = [
            CoarseTier { parent: None, top: 400, ring: &[] },
            CoarseTier { parent: Some(0), top: 840, ring: &shaft },
            CoarseTier { parent: Some(1), top: 920, ring: &crown },
        ];
        let tower = CoarseTower {
            key: 42,
            low: [500_040, 660_040],
            high: [500_280, 660_280],
            root: &root,
            wall: wall_tower,
            tint: Some(7),
        };

        // Before: empty lookup produces no overrides; raster stays 410 everywhere.
        let empty = CoarseRoofs::default();
        assert!(empty.is_empty());
        assert_eq!(empty.heap_bytes(), 0);
        assert_eq!(empty.height_at(&p, 500_150, 660_150), None);

        // After: populated lookup overrides podium (400), shaft (840), crown (920).
        let mut coarse = CoarseRoofs::new(&p, CoarseContext::EMPTY, &[tower], |_, x, z| {
            eval_tier_tree(&tiers, x, z)
        });
        assert!(!coarse.is_empty());
        assert_eq!(coarse.height_at(&p, 500_050, 660_050), Some(400));
        assert_eq!(coarse.height_at(&p, 500_110, 660_110), Some(840));
        assert_eq!(
            coarse.sample_at(&p, 500_150, 660_150),
            Some(CoarseSample { top: 920, wall: Some(wall_tower), tint: Some(7) })
        );
        // BUILT-with-NONE cell inside footprint stays unoccupied (None).
        assert_eq!(coarse.height_at(&p, 500_070, 660_070), None);
        // Neighboring ordinary building, street, and tree canopy are untouched.
        assert_eq!(coarse.height_at(&p, 500_290, 660_100), None);
        assert_eq!(coarse.height_at(&p, 500_110, 660_030), None);
        assert_eq!(coarse.height_at(&p, 500_110, 660_310), None);
        // Vertical box max query sees the raised crown (920) without mutating p.highs.
        assert_eq!(coarse.max_height_in(&p, 500_120, 660_120, 500_200, 660_200), Some(920));
        assert_eq!(coarse.max_height_in(&p, 500_280, 660_040, 500_400, 660_280), None);

        // Original pack arrays were never mutated.
        assert_eq!(p.top, orig_top);
        assert_eq!(p.class, orig_class);
        assert_eq!(p.tint, orig_tint);
        assert_eq!(p.walls, orig_walls);

        // Removing release rules rolls back cleanly and releases heap memory back to zero.
        coarse.clear();
        assert!(coarse.is_empty());
        assert_eq!(coarse.heap_bytes(), 0);
        assert_eq!(coarse.height_at(&p, 500_150, 660_150), None);
    }

    #[test]
    fn inherit_wall_own_tint_sibling_tiers_and_from_state_work_cleanly() {
        let mut p = synthetic_coarse_pack(0, 0, 20, 20, 40);
        set_built_rect(&mut p, 2, 2, 16, 16, 300, kind(PLASTER, grey(4)));
        let root = rect_root(40, 40, 320, 320);
        let sib_a = rect_ring_2d(80, 80, 220, 220);
        let sib_b = rect_ring_2d(140, 80, 280, 220);
        // Overlapping siblings at depth 1: higher top (760) must win regardless of slice order.
        let tiers_ab = [
            CoarseTier { parent: None, top: 350, ring: &[] },
            CoarseTier { parent: Some(0), top: 620, ring: &sib_a },
            CoarseTier { parent: Some(0), top: 760, ring: &sib_b },
        ];
        let tiers_ba = [
            CoarseTier { parent: None, top: 350, ring: &[] },
            CoarseTier { parent: Some(0), top: 760, ring: &sib_b },
            CoarseTier { parent: Some(0), top: 620, ring: &sib_a },
        ];
        assert_eq!(eval_tier_tree(&tiers_ab, 170, 150), Some(760));
        assert_eq!(eval_tier_tree(&tiers_ba, 170, 150), Some(760));
        assert_eq!(eval_tier_tree(&tiers_ab, 110, 150), Some(620));
        assert_eq!(eval_tier_tree(&tiers_ab, 50, 50), Some(350));

        // `wall: 0` inherits pack wall (`None`), while `tint: Some(OWN)` (`Some(0)`) stays distinct from `None`.
        let tower = CoarseTower {
            key: 77,
            low: [40, 40],
            high: [320, 320],
            root: &root,
            wall: 0,
            tint: Some(OWN),
        };
        reset();
        let coarse = CoarseRoofs::from_state(&p, &[tower], |_, x, z| eval_tier_tree(&tiers_ab, x, z));
        assert_eq!(
            coarse.sample_at(&p, 170, 150),
            Some(CoarseSample { top: 760, wall: None, tint: Some(OWN) })
        );
        assert_eq!(coarse.len(), 196);
        // Compactness bound: 196 overridden cells + 15 row offsets <= 2 KiB.
        assert!(coarse.heap_bytes() <= 2048, "heap_bytes={}", coarse.heap_bytes());
        reset();
    }

    #[test]
    fn holes_courtyards_and_slivers_never_overwrite_outside_exact_polygon() {
        let mut p = synthetic_coarse_pack(0, 0, 20, 24, 50);
        let wall = kind(CONCRETE, grey(3));
        // Mark entire 0..20 x 0..20 built (simulating surrounding ordinary buildings + courtyard infill).
        set_built_rect(&mut p, 0, 0, 20, 20, 300, wall);

        // Tower outer ring [40..320] x [40..320] with a courtyard hole [120..240] x [120..240].
        // Also poke a small corner sliver 12 dm past x=320 at [320..332] x [140..152] inside cell (16, 7)
        // [320..340] x [140..160]: its center (330, 150) is inside the sliver, but only 1/4 quadrant is inside!
        let root: Vec<[i32; 3]> = vec![
            // Outer ring with small 12x12 dm tab at east wall (covers only 1 quadrant of cell (16, 7)).
            [40, 40, 1],
            [320, 40, 1],
            [320, 140, 1],
            [332, 140, 1],
            [332, 152, 1],
            [320, 152, 1],
            [320, 320, 1],
            [40, 320, 1 | 4],
            // Courtyard hole [120..240] x [120..240].
            [120, 120, 1],
            [240, 120, 1],
            [240, 240, 1],
            [120, 240, 1 | 4],
        ];
        let tower = CoarseTower {
            key: 7,
            low: [40, 40],
            high: [332, 320],
            root: &root,
            wall,
            tint: None,
        };

        let coarse = CoarseRoofs::new(&p, CoarseContext::EMPTY, &[tower], |_, _, _| Some(700));
        // Inside outer ring, outside hole -> overridden.
        assert_eq!(coarse.height_at(&p, 70, 70), Some(700));
        assert_eq!(coarse.height_at(&p, 290, 290), Some(700));
        // Inside courtyard hole -> NEVER overridden.
        for z in (125..235).step_by(20) {
            for x in (125..235).step_by(20) {
                assert_eq!(coarse.height_at(&p, x, z), None, "hole cell ({x},{z}) must stay untouched");
            }
        }
        // Outside outer ring -> NEVER overridden (neighboring ordinary buildings protected).
        assert_eq!(coarse.height_at(&p, 10, 10), None);
        assert_eq!(coarse.height_at(&p, 350, 150), None);
        // Tiny corner sliver covering <25% of cell (16, 7) [320..340] x [140..160] -> rejected so neighbor is safe.
        assert_eq!(coarse.height_at(&p, 330, 150), None);
        // `tint: None` preserves None in sample_at.
        assert_eq!(coarse.sample_at(&p, 70, 70), Some(CoarseSample { top: 700, wall: Some(wall), tint: None }));
    }

    #[test]
    fn unaffected_and_fine_packs_do_zero_work_and_zero_allocation() {
        let root = rect_root(500_000, 660_000, 500_200, 660_200);
        let tower = CoarseTower {
            key: 1,
            low: [500_000, 660_000],
            high: [500_200, 660_200],
            root: &root,
            wall: kind(PLASTER, WHITE),
            tint: Some(2),
        };

        // Unaffected coarse pack far away -> evaluator callback is never invoked, 0 heap bytes.
        let far_pack = synthetic_coarse_pack(0, 0, 20, 32, 100);
        let mut calls = 0usize;
        let coarse = CoarseRoofs::new(&far_pack, CoarseContext::EMPTY, &[tower], |_, _, _| {
            calls += 1;
            Some(900)
        });
        assert_eq!(calls, 0);
        assert!(coarse.is_empty());
        assert_eq!(coarse.heap_bytes(), 0);

        // Fine L0 pack (`tstep = 5`) -> rejected immediately, 0 calls, 0 heap bytes.
        let mut fine_pack = synthetic_coarse_pack(500_000, 660_000, 5, 32, 100);
        set_built_rect(&mut fine_pack, 0, 0, 16, 16, 400, kind(PLASTER, WHITE));
        let coarse_fine = CoarseRoofs::new(&fine_pack, CoarseContext::EMPTY, &[tower], |_, _, _| {
            calls += 1;
            Some(900)
        });
        assert_eq!(calls, 0);
        assert!(coarse_fine.is_empty());
        assert_eq!(coarse_fine.heap_bytes(), 0);

        // Coarse pack that somehow has building rows -> rejected immediately, 0 calls.
        let mut with_rows = synthetic_coarse_pack(500_000, 660_000, 20, 32, 100);
        set_built_rect(&mut with_rows, 0, 0, 10, 10, 400, kind(PLASTER, WHITE));
        with_rows.buildings.push(Building {
            form: None,
            first: 0,
            count: 0,
            wall: kind(PLASTER, WHITE),
            trim: kind(PLASTER, WHITE),
            glass: None,
            storey: 32,
            module: 24,
            home: false,
            special: 0,
            ground_floor: 0,
            seed: 0,
            base: 100,
            has_surveyed_bays: false,
            guessed_wall: false,
            eave_med: 400,
            low: [500_000, 660_000],
            high: [500_200, 660_200],
            traits: BuildingTraits::default(),
        });
        let coarse_rows = CoarseRoofs::new(&with_rows, CoarseContext::EMPTY, &[tower], |_, _, _| {
            calls += 1;
            Some(900)
        });
        assert_eq!(calls, 0);
        assert!(coarse_rows.is_empty());
    }

    #[test]
    fn bridges_and_landmarks_are_never_overwritten() {
        let mut p = synthetic_coarse_pack(0, 0, 20, 32, 100);
        let wall = kind(PLASTER, grey(2));
        set_built_rect(&mut p, 2, 2, 22, 22, 420, wall);

        let root = rect_root(40, 40, 440, 440);
        let tower = CoarseTower {
            key: 99,
            low: [40, 40],
            high: [440, 440],
            root: &root,
            wall,
            tint: Some(4),
        };

        // 1. Surveyed elevated bridge crossing east-west along z = 200 at y = 260 (soffit ~244, below roof 420/750).
        let br_bytes = synthetic_bridge_bytes([0, 200], [500, 200], 260, 45, 16);
        let br = Bridges::parse(&br_bytes).expect("valid synthetic bridge");
        let ctx_bridge = CoarseContext {
            landmarks_on: false,
            heroes: &[],
            bridges: Some(&br),
        };
        let coarse_br = CoarseRoofs::new(&p, ctx_bridge, &[tower], |_, _, _| Some(750));
        // Under the bridge deck corridor (z = 160..240) -> MUST NOT override.
        assert_eq!(coarse_br.height_at(&p, 210, 200), None);
        // Clear of the bridge (z = 80 and z = 360) -> overridden normally.
        assert_eq!(coarse_br.height_at(&p, 210, 80), Some(750));
        assert_eq!(coarse_br.height_at(&p, 210, 360), Some(750));

        // 2. Landmark / whole-building replacement covering part or all of the footprint.
        reset();
        let mut site = crate::houses::Site::level([2000, 2000], 0, 100);
        (site.width, site.depth) = (480, 480); // 120 dm x 120 dm -> [200..320] x [200..320] dm
        let site_key = site.key;
        let placed = landmarks::raise(&[site]);
        assert!(!placed.is_empty());
        let mut heroes = Vec::new();
        for (id, [hx, hz], foot, turn) in placed {
            let Some(r) = landmarks::reach(id) else { continue };
            let t = turn as f32 * 1e-6;
            let along = [t.cos(), t.sin()];
            let (mut low, mut high) = ([i32::MAX; 2], [i32::MIN; 2]);
            for (u, w) in [(r[0], r[2]), (r[3], r[2]), (r[0], r[5]), (r[3], r[5])] {
                let c = [
                    hx + ((u * along[0] - w * along[1]) * 10.0) as i32,
                    hz + ((u * along[1] + w * along[0]) * 10.0) as i32,
                ];
                low[0] = low[0].min(c[0] - 1);
                low[1] = low[1].min(c[1] - 1);
                high[0] = high[0].max(c[0] + 1);
                high[1] = high[1].max(c[1] + 1);
            }
            heroes.push(Hero { sort: id, at: [hx, foot, hz], along, low, high });
        }
        let ctx_lm = CoarseContext {
            landmarks_on: true,
            heroes: &heroes,
            bridges: None,
        };
        let coarse_lm = CoarseRoofs::new(&p, ctx_lm, &[tower], |_, _, _| Some(750));
        // Inside the raised house landmark [200..320] x [200..320] -> excluded.
        assert_eq!(coarse_lm.height_at(&p, 250, 250), None);
        // Far corner of the tower outside the landmark -> still overridden.
        assert_eq!(coarse_lm.height_at(&p, 70, 70), Some(750));

        // 3. Whole-tower `built_over(key)` check skips the entire tower.
        let replaced_tower = CoarseTower { key: site_key, ..tower };
        let coarse_replaced = CoarseRoofs::new(&p, ctx_lm, &[replaced_tower], |_, _, _| Some(750));
        assert!(coarse_replaced.is_empty());
        reset();
    }

    #[test]
    fn seam_boundaries_negative_coords_and_order_independence_are_deterministic() {
        // Two adjacent L1-style coarse tiles sharing an 80 dm overlap seam around x = -10_000.
        // Tile A: tx0 = -10_400, tw = 24 -> covers [-10_400, -9_920)
        // Tile B: tx0 = -10_080, tw = 24 -> covers [-10_080, -9_600)
        // Overlap band: [-10_080, -9_920) (8 cells wide, exact same 20 dm cell grid).
        let mut pack_a = synthetic_coarse_pack(-10_400, -20_400, 20, 24, 80);
        let mut pack_b = synthetic_coarse_pack(-10_080, -20_400, 20, 24, 80);
        let wall_a = kind(PLASTER, grey(2));
        let wall_b = kind(CONCRETE, grey(4));
        set_built_rect(&mut pack_a, 14, 4, 24, 20, 450, wall_a);
        set_built_rect(&mut pack_b, 0, 4, 12, 20, 450, wall_a);

        // Two touching/overlapping towers straddling the seam.
        let root_a = rect_root(-10_120, -20_320, -9_960, -20_080);
        let root_b = rect_root(-10_040, -20_240, -9_880, -20_040);
        let t_a = CoarseTower {
            key: 100,
            low: [-10_120, -20_320],
            high: [-9_960, -20_080],
            root: &root_a,
            wall: wall_a,
            tint: Some(2),
        };
        let t_b = CoarseTower {
            key: 200,
            low: [-10_040, -20_240],
            high: [-9_880, -20_040],
            root: &root_b,
            wall: wall_b,
            tint: Some(5),
        };

        let eval_ab = |ti: usize, x: i32, _z: i32| {
            if ti == 0 {
                Some(if x < -10_040 { 600 } else { 720 })
            } else {
                Some(880)
            }
        };
        let eval_ba = |ti: usize, x: i32, z: i32| eval_ab(1 - ti, x, z);

        let ca_ab = CoarseRoofs::new(&pack_a, CoarseContext::EMPTY, &[t_a, t_b], eval_ab);
        let ca_ba = CoarseRoofs::new(&pack_a, CoarseContext::EMPTY, &[t_b, t_a], eval_ba);
        let cb_ab = CoarseRoofs::new(&pack_b, CoarseContext::EMPTY, &[t_a, t_b], eval_ab);

        // Input order invariance (bit-for-bit identical table).
        assert_eq!(ca_ab, ca_ba);

        // Exact seam agreement across Tile A and Tile B on every cell in the overlap band.
        for z in (-20_360..-20_000).step_by(20) {
            for x in (-10_080..-9_920).step_by(20) {
                assert_eq!(
                    ca_ab.sample_at(&pack_a, x + 5, z + 5),
                    cb_ab.sample_at(&pack_b, x + 5, z + 5),
                    "seam mismatch at ({x},{z})"
                );
            }
        }

        // Stamp mismatch guard: looking up `ca_ab` against `pack_b` (different tx0) returns None.
        assert_eq!(ca_ab.height_at(&pack_b, -10_010, -20_210), None);
        assert!(!ca_ab.matches_pack(&pack_b));
        assert!(ca_ab.matches_pack(&pack_a));
    }

    #[test]
    fn tiles2_16m_and_malformed_tier_trees_are_panic_free() {
        // tiles/2 scale (`tstep = 160`) with a large downtown tower (48 m x 48 m = 3x3 coarse cells).
        let mut p2 = synthetic_coarse_pack(480_000, 640_000, 160, 16, 40);
        set_built_rect(&mut p2, 2, 2, 6, 6, 500, kind(CONCRETE, grey(3)));
        let root = rect_root(480_320, 640_320, 480_800, 640_800);
        let tower = CoarseTower {
            key: 55,
            low: [480_320, 640_320],
            high: [480_800, 640_800],
            root: &root,
            wall: kind(CONCRETE, grey(3)),
            tint: Some(4),
        };
        // Cyclic + out-of-bounds parent tier tree must never infinite-loop or panic.
        let r0 = rect_ring_2d(480_480, 640_480, 480_640, 640_640);
        let bad_tiers = [
            CoarseTier { parent: None, top: 610, ring: &[] },
            CoarseTier { parent: Some(2), top: 999, ring: &r0 },
            CoarseTier { parent: Some(1), top: 999, ring: &r0 },
            CoarseTier { parent: Some(99), top: 999, ring: &r0 },
        ];
        let coarse = CoarseRoofs::new(&p2, CoarseContext::EMPTY, &[tower], |_, x, z| {
            eval_tier_tree(&bad_tiers, x, z)
        });
        assert_eq!(coarse.height_at(&p2, 480_560, 640_560), Some(610));
        // Cell outside root (cell 5, 5 at 480_800..480_960) stays untouched.
        assert_eq!(coarse.height_at(&p2, 480_880, 640_880), None);

        // Below-ground / NONE heights from callback are rejected; oversized heights clamp cleanly.
        let coarse_clamped = CoarseRoofs::new(&p2, CoarseContext::EMPTY, &[tower], |_, x, _| {
            if x < 480_480 {
                Some(30) // below ground (40) -> rejected
            } else if x < 480_640 {
                Some(i32::from(NONE)) // sentinel -> rejected
            } else {
                Some(100_000) // clamps to i16::MAX (32767)
            }
        });
        assert_eq!(coarse_clamped.height_at(&p2, 480_400, 640_400), None);
        assert_eq!(coarse_clamped.height_at(&p2, 480_560, 640_400), None);
        assert_eq!(coarse_clamped.height_at(&p2, 480_720, 640_400), Some(i32::from(i16::MAX)));
    }

    #[test]
    fn seeded_property_loop_checks_invariants_and_exact_polygon_parity() {
        let mut p = synthetic_coarse_pack(100_000, 200_000, 20, 40, 60);
        // Seeded mix of built, non-built, canopy, and NONE cells.
        for j in 0..40 {
            for i in 0..40 {
                let h = hash(i, j, 2580);
                let k = (j * 40 + i) as usize;
                match h & 7 {
                    0..=4 => {
                        p.class[k] = YARD | BUILT;
                        p.top[k] = if (h >> 8) & 15 == 0 { NONE } else { 150 + ((h >> 12) & 255) as i16 };
                        p.walls[k] = kind(PLASTER, grey(3));
                    }
                    5 => {
                        p.class[k] = GRASS_HERE | CANOPY;
                        p.top[k] = 180;
                    }
                    _ => {
                        p.class[k] = ROAD;
                        p.top[k] = NONE;
                    }
                }
            }
        }
        let root = rect_root(100_120, 200_120, 100_640, 200_640);
        let child = rect_ring_2d(100_240, 200_240, 100_520, 200_520);
        let tiers = [
            CoarseTier { parent: None, top: 380, ring: &[] },
            CoarseTier { parent: Some(0), top: 640, ring: &child },
        ];
        let tower = CoarseTower {
            key: 2580,
            low: [100_120, 200_120],
            high: [100_640, 200_640],
            root: &root,
            wall: kind(PLASTER, grey(2)),
            tint: Some(3),
        };
        let coarse = CoarseRoofs::new(&p, CoarseContext::EMPTY, &[tower], |_, x, z| {
            eval_tier_tree(&tiers, x, z)
        });
        for j in 0..40i32 {
            for i in 0..40i32 {
                let x = p.tx0 + i * p.tstep + p.tstep / 2;
                let z = p.tz0 + j * p.tstep + p.tstep / 2;
                let k = (j * 40 + i) as usize;
                let got = coarse.height_at(&p, x, z);
                let in_rect = x >= 100_120 && x < 100_640 && z >= 200_120 && z < 200_640;
                let occupied = p.class[k] & BUILT != 0 && p.class[k] & CANOPY == 0 && p.top[k] != NONE;
                if in_rect && occupied {
                    let expected = if x >= 100_240 && x < 100_520 && z >= 200_240 && z < 200_520 {
                        640
                    } else {
                        380
                    };
                    assert_eq!(got, Some(expected), "seed=2580 cell=({i},{j})");
                } else {
                    assert_eq!(got, None, "seed=2580 outside/unoccupied cell=({i},{j})");
                }
            }
        }
    }
}
