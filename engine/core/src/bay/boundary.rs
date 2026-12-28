//! Generic edit boundary tracking, seam/grade smoothing, curb carving, and sector synthesis (#1499).

use super::*;

/// At eye level, carry the interpolated grade of the ground (a road's, a pavement's, a bank's) into its top 10 cm cell.
#[cfg(test)]
pub(super) fn grade_rows(c: &Column, x: i32, z: i32, low_y: i32, rows: &mut Vec<Run>) {
    let Some(top4) = c.road_top4 else { return };
    let y = top4.div_euclid(4);
    let fill = top4.rem_euclid(4);
    if fill == 0 || y < low_y || y >= low_y + SIDE as i32 ||
        c.fixtures.iter().any(|s| s.low <= y && y <= s.high) { return; }
    // Do not carve or pad raw terrain grade over a landscape hero's pond, plaza or floral parterre (#60).
    for slot in 0..c.hero_n as usize {
        if let Some((h, u, w)) = c.heroes[slot] {
            if landmarks::surface_at(h.sort, u, w).is_some() {
                return;
            }
        }
    }
    // Its top cell is the ground's, or a pavement's kerb over it. The grade is carved only from that ground and laid
    // only into air: not into a tree's trunk, a stoop's step or a landmark's foot, which stand in the same cells.
    let (lo, hi, kind) = if y <= c.g + c.kerb { (fill, 4, 0) } else { (0, fill, c.ground) };
    // (Carving, the cell over it must be air too: kind_at answers the ground for every cell at or under its top, so a
    // landmark, a bush or a stoop standing on it is seen only from there.)
    if kind_at(c, x, y, z, 1) != if kind == 0 { c.ground } else { 0 } || kind == 0 && kind_at(c, x, y + 1, z, 1) != 0 { return; }
    for sy in lo..hi {
        for sz in 0..4 {
            rows.push(Run { x0:x*4, x1:x*4+4, y:y*4+sy, z:z*4+sz, kind });
        }
    }
}

/// The coarsest cells whose street tops are graded (`coarse_grade_rows`): 20 cm (L1, 51–102 m), where an ungraded
/// terrace is four pixels tall. Measured on `test/play-gate.mjs` (desktop & phone auto min, AMD RDNA-3): L1 passes
/// smoothly (0 stalls), while turning on L2 (40 cm) adds +2.3 s boot and a reproducible 167 ms chase stall at 5.5 s (#1114).
pub(super) const GRADED_MOST: i32 = 2;

/// The two layers below a raised kerb and the headroom above a carved
/// surface. Keep the *last* material written, so a repair can restore support
/// and a later blast tests the repair's material. Untouched planes cost nothing.
#[derive(Default)]
pub struct EditBoundary {
    deeper: Vec<Kind>,
    below: Vec<Kind>,
    above: Vec<Kind>,
    // Explicit air can suppress an otherwise invisible, still-pending cap.
    // Authored fine strokes own their cells even if their kind did not change.
    authored: Vec<u64>,
    // A raised surface occupies air in the coarse pass. Keep only the
    // parameters needed to test surviving slabs without allocating them.
    blasts: Vec<([i64; 3], i64, u32)>,
}

impl EditBoundary {
    pub const fn new() -> Self {
        Self { below: Vec::new(), deeper: Vec::new(), above: Vec::new(), authored: Vec::new(), blasts: Vec::new() }
    }

    pub(super) fn owns(&self, i: usize) -> bool {
        self.authored.get(i / SIDE).is_some_and(|bits| (bits >> (i % SIDE)) & 1 != 0)
    }

    pub(super) fn claim(&mut self, i: usize, width: usize, owned: bool) {
        if self.authored.is_empty() {
            if !owned { return; }
            self.authored.resize(SIDE * SIDE, 0);
        }
        let mask = (u64::MAX >> (SIDE - width)) << (i % SIDE);
        let row = &mut self.authored[i / SIDE];
        if owned { *row |= mask; } else { *row &= !mask; }
    }

    pub fn coarse_stroke(&mut self, s: &mut Scratch, runs: &[Run], shift: u32) {
        debug_assert_eq!(s.lod, 1);
        s.fine_runs_with(runs, shift, |x0, x1, y, z, kind| self.write(x0, x1, y, z, kind, true));
    }

    #[inline]
    pub(crate) fn below_kind(&self, cx: usize, cz: usize) -> Option<Kind> {
        self.below.get(cz * SIDE + cx).copied().filter(|&kind| kind != FINE)
    }

    #[inline]
    pub(super) fn below_cut(&self, cx: usize, cz: usize) -> bool {
        self.below_kind(cx, cz) == Some(0)
    }

    #[inline]
    pub(super) fn lost_base(&self, cx: usize, cz: usize, ground: Kind) -> bool {
        self.deeper.get(cz * SIDE + cx).is_some_and(|&v| v != FINE && v != ground)
    }

    #[inline]
    pub fn above_filled(&self, cx: usize, cz: usize) -> bool {
        self.above.get(cz * SIDE + cx).is_some_and(|&v| v != 0 && v != FINE)
    }

    // The bare FINE flag denotes an untouched neighbour. Only the owner of
    // a committed stroke can supply a mixed (material | FINE) cell.
    pub fn committed_neighbour(&mut self, x: usize, y: i64, z: usize, kind: Kind) {
        self.write_plane(x, x + 1, y, z, kind);
    }

    pub(super) fn write(&mut self, x0: usize, x1: usize, y: i64, z: usize, kind: Kind, stroke: bool) {
        if (0..SIDE as i64).contains(&y) {
            self.claim(at(x0, y as usize, z), x1 - x0, stroke || crate::scratch::plain(kind) == 0);
        } else {
            self.write_plane(x0, x1, y, z, crate::scratch::plain(kind));
        }
    }

    pub(super) fn write_plane(&mut self, x0: usize, x1: usize, y: i64, z: usize, kind: Kind) {
        let plane = match y {
            -2 => &mut self.deeper,
            -1 => &mut self.below,
            y if y == SIDE as i64 => &mut self.above,
            _ => return,
        };
        if plane.is_empty() { plane.resize(SIDE * SIDE, FINE); }
        plane[z * SIDE + x0..z * SIDE + x1].fill(kind);
    }

    pub fn boxes(&mut self, s: &mut Scratch, boxes: &[crate::scratch::BoxRun]) {
        s.boxes_with::<true>(boxes, |x0, x1, y, z, kind| self.write(x0, x1, y, z, kind, false));
    }

    #[inline]
    pub fn mark_run(&mut self, low: [i32; 3], lod: u32, r: &Run) {
        if r.x0 >= r.x1 { return; }
        let side = SIDE as i64;
        let y = (r.y as i64 >> lod) - low[1] as i64;
        let z = (r.z as i64 >> lod) - low[2] as i64;
        if z < 0 || z >= side || y < -2 || y > side { return; }
        let x0 = ((r.x0 as i64 >> lod) - low[0] as i64).max(0);
        let x1 = (((r.x1 as i64 - 1) >> lod) + 1 - low[0] as i64).min(side);
        if x0 < x1 { self.write(x0 as usize, x1 as usize, y, z as usize, r.kind, false); }
    }

    #[inline]
    pub(super) fn cap_hit(&self, x: i32, y: i32, z: i32, kind: Kind) -> bool {
        let pos = [x as i64, y as i64, z as i64];
        self.blasts.iter().any(|&(centre, r, seed)| crate::scratch::blown(pos, kind, centre, r, seed))
    }

    pub(super) fn original_neighbour(oc: &OwnedColumn, packs: &[Pack], x: i32, y: i32, z: i32, size: i32) -> Kind {
        let mut c = oc.as_column(packs);
        c.fixtures.extend(oc.fixtures.iter().copied().filter(|f| f.rod[6] > 3));
        kind_at(&c, x, y, z, size)
    }

    // Visit only the three neighbouring planes. Use the same centre, distance
    // and material-dependent ragged edge as Scratch::blast.
    pub fn mark_ball(&mut self, low: [i32; 3], lod: u32, centre: [i32; 3], radius: i32, kind: Kind, seed: u32) {
        if radius < 0 || (kind == 0 && radius == 0) { return; }
        let bb = crate::scratch::BlastBounds::new(centre, radius, seed);
        if kind == 0 { self.blasts.push((bb.centre, bb.r, seed)); }
        let reach = if kind == 0 { bb.max_reach } else { radius as i64 };
        let limit = reach.saturating_mul(reach);
        let size = 1 << lod;
        let half = (size / 2) as i64;
        let span = |axis: usize| {
            let start = ((bb.centre[axis] - reach) >> lod) - low[axis] as i64;
            let end = ((bb.centre[axis] + reach) >> lod) + 1 - low[axis] as i64;
            start.clamp(0, SIDE as i64) as usize..end.clamp(0, SIDE as i64) as usize
        };
        let mid = |axis: usize, i: i64| ((low[axis] as i64 + i) << lod) + half;
        let dist = |axis: usize, w: i64| {
            let d = w - bb.centre[axis];
            d.saturating_mul(d)
        };
        let [ox, oy, oz] = crate::world_source::origin().origin_cells;
        STATE.with(|st| state_with_ref(&st.packs, |packs| STATE.with(|st| state_with_ref(&st.sector_cols, |cache| {
            for (y, plane) in [(-2, &mut self.deeper), (-1, &mut self.below), (SIDE as i64, &mut self.above)] {
                let wy = mid(1, y);
                let dy2 = dist(1, wy);
                if dy2 > limit { continue; }
                for z in span(2) {
                    let wz = mid(2, z as i64);
                    let dyz = dy2.saturating_add(dist(2, wz));
                    if dyz > limit { continue; }
                    for x in span(0) {
                        let wx = mid(0, x as i64);
                        let d2 = dyz.saturating_add(dist(0, wx));
                        if d2 > limit { continue; }
                        let i = z * SIDE + x;
                        if kind == 0 {
                            let mut was = plane.get(i).copied().unwrap_or(FINE);
                            if was == FINE {
                                // The ceiling guard only needs to undo a previous
                                // fill. The generator already tests native headroom.
                                if y >= 0 { continue; }
                                was = Self::original_neighbour(
                                    &cache.cols[i],
                                    packs,
                                    (wx as i32).saturating_add(ox),
                                    ((wy - half) as i32).saturating_add(oy),
                                    (wz as i32).saturating_add(oz),
                                    size,
                                );
                            }
                            if was == 0 || !bb.hits(wx, wy, wz, d2, was) { continue; }
                        }
                        if plane.is_empty() { plane.resize(SIDE * SIDE, FINE); }
                        plane[i] = crate::scratch::plain(kind);
                    }
                }
            }
        }))));
    }
}

/// Reproduce four near street columns in a 20 cm cell, to the nearest 5 cm.
/// Only grade ground or air. Leave trunks, steps, fixtures and landmarks intact.
/// `cx`, `cz` count the sector's cells; the rows are in quarters of them (`sector_fine_runs`, shift 2).
/// When `live` is provided (edited sector), skips any cell altered or undermined by coarse edits (#1418).
#[allow(clippy::too_many_arguments)]
pub(super) fn coarse_grade_rows(
    c: &Column,
    fixtures: &[FixtureSpan],
    graded: [i32; 4],
    x: i32,
    z: i32,
    size: i32,
    cx: i32,
    cz: i32,
    low_y: i32,
    live: Option<(&[Kind], usize, usize, &EditBoundary)>,
    rows: &mut Vec<Run>,
) {
    for slot in 0..c.hero_n as usize {
        if let Some((h, u, w)) = c.heroes[slot] {
            if landmarks::surface_at(h.sort, u, w).is_some() {
                return;
            }
        }
    }
    debug_assert_eq!(size, 2);
    let top = graded[3].div_euclid(4);
    let kinds = [top - 2, top - 1, top, top + 1, top + 2].map(|y| kind_at(c, x, y * size, z, size));
    // A graded top rests on solid ground underneath. Check the cell above each carved layer per-y below so an
    // overhanging tree crown (`What::Crown`) several cells above the street does not disable road grading (#1114).
    if kinds[0] != c.ground {
        return;
    }
    if let Some((cells, lcx, lcz, b)) = live {
        let base = top - 2;
        if base >= low_y && base < low_y + SIDE as i32 {
            if cells[at(lcx, (base - low_y) as usize, lcz)] != c.ground {
                return;
            }
        } else if base == low_y - 1 && b.below_kind(lcx, lcz).is_some_and(|v| v != c.ground) {
            return;
        }
    }
    for (n, y) in (top - 1..=top + 1).enumerate() {
        let had = kinds[n + 1];
        if had != 0 && had != c.ground || y < low_y || y >= low_y + SIDE as i32 {
            continue;
        }
        // When carving down a ground cell, never carve beneath a solid non-ground structure (trunk, pole, building).
        let above = kinds[n + 2];
        if had == c.ground && above != 0 && above != c.ground {
            continue;
        }
        if fixtures.iter().any(|f| f.low < (y + 1) * size && y * size <= f.high) {
            continue;
        }
        if let Some((cells, lcx, lcz, b)) = live {
            let ly = (y - low_y) as usize;
            let i = at(lcx, ly, lcz);
            if cells[i] != had || b.owns(i) {
                // Higher layers can be buffered over air. Once the lower
                // layer is lost, no amount of matching air restores support.
                return;
            }
            if had == 0 {
                let supported = if ly > 0 {
                    // A second raised layer rests on the first, still buffered in rows.
                    cells[at(lcx, ly - 1, lcz)] == kinds[n]
                } else {
                    match b.below_kind(lcx, lcz) {
                        Some(kind) => kind == c.ground,
                        None => kinds[n] != 0 || (!b.lost_base(lcx, lcz, c.ground)
                            && !b.cap_hit(x, y * size - size / 2, z, c.ground)),
                    }
                };
                if !supported || b.cap_hit(x, y * size + size / 2, z, c.ground) {
                    return;
                }
            } else {
                let clear_above = if ly + 1 < SIDE {
                    cells[at(lcx, ly + 1, lcz)] == 0 || cells[at(lcx, ly + 1, lcz)] == c.ground
                } else {
                    !b.above_filled(lcx, lcz)
                };
                let solid_below = if ly > 0 {
                    cells[at(lcx, ly - 1, lcz)] != 0
                } else {
                    !b.below_cut(lcx, lcz)
                };
                if !clear_above || !solid_below {
                    continue;
                }
            }
        }
        // What changes: ground over a sub-column's top is carved to air; air under it is filled with the ground.
        let (kind, change) = if had == c.ground { (0, true) } else { (c.ground, false) };
        for qy in 0..4 {
            for qz in 0..4 {
                let mut qx = 0;
                while qx < 4 {
                    let flips = |qx: usize| (graded[(qz / 2) * 2 + qx / 2] - y * 4 <= qy) == change;
                    if !flips(qx) {
                        qx += 1;
                        continue;
                    }
                    let start = qx;
                    while qx < 4 && flips(qx) {
                        qx += 1;
                    }
                    rows.push(Run { x0: cx * 4 + start as i32, x1: cx * 4 + qx as i32, y: y * 4 + qy, z: cz * 4 + qz as i32, kind });
                }
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum CurbOutcome {
    None,
    Carved,
    Edited,
}

/// Carve a kerb-straddling 10 cm column at 1.25 cm (8x8x8, shift 3) so diagonal block edges and rounded corners
/// run straight and smooth instead of 10 cm staircases (#150).
/// When `live` is provided (edited sector), skips columns whose coarse cells were altered by edits (#1418).
#[allow(clippy::too_many_arguments)]
pub(super) fn curb_rows(
    c: &Column,
    curb: CurbCarve,
    kerbs: &[KerbEval],
    packs: &[Pack],
    x: i32,
    z: i32,
    low_y: i32,
    live: Option<(&[Kind], usize, usize, &EditBoundary)>,
    rows: &mut Vec<Run>,
) -> CurbOutcome {
    let road_top8 = curb.base_top4 * 2;
    let pave_top8 = road_top8 + 8;
    let y_lo = road_top8.div_euclid(8).min(c.g).max(low_y);
    let y_hi = (pave_top8 - 1).div_euclid(8).max(c.g + c.kerb).min(low_y + SIDE as i32 - 1);
    if y_lo > y_hi {
        return CurbOutcome::None;
    }
    for slot in 0..c.hero_n as usize {
        if let Some((h, u, w)) = c.heroes[slot] {
            if landmarks::surface_at(h.sort, u, w).is_some() {
                return CurbOutcome::None;
            }
        }
    }
    if let Some((cells, lcx, lcz, b)) = live {
        for y in y_lo..=y_hi {
            let ly = (y - low_y) as usize;
            let coarse = kind_at(c, x, y, z, 1);
            if cells[at(lcx, ly, lcz)] != coarse || b.owns(at(lcx, ly, lcz)) {
                return CurbOutcome::Edited;
            }
            // The kerb may add two layers over air. Compare the entire band
            // to its ungraded column, then check support only below the band.
            if coarse == c.ground && y == c.g + c.kerb {
                let clear_above = if ly + 1 < SIDE {
                    cells[at(lcx, ly + 1, lcz)] == 0
                } else {
                    !b.above_filled(lcx, lcz)
                };
                if !clear_above && kind_at(c, x, y + 1, z, 1) == 0 {
                    return CurbOutcome::Edited;
                }
            }
        }
        if y_lo > low_y {
            if cells[at(lcx, (y_lo - 1 - low_y) as usize, lcz)] == 0 {
                return CurbOutcome::Edited;
            }
        } else if b.below_cut(lcx, lcz) || (c.g + c.kerb < low_y - 1 && b.lost_base(lcx, lcz, c.ground)) {
            return CurbOutcome::Edited;
        }
    }
    let mut mask = [0u8; 8];
    let mut all_pave = true;
    let mut all_road = true;
    for sz in 0..8 {
        let pz = z as f32 + (sz as f32 + 0.5) * 0.125;
        let mut bits = 0u8;
        for sx in 0..8 {
            let px = x as f32 + (sx as f32 + 0.5) * 0.125;
            let is_pave = match curb.pack_idx {
                None => signed_distance_in_slice(kerbs, px, pz).map_or(c.kerb > 0, |d| d >= 0.0),
                Some(pi) => packs[pi as usize].unkerbed_road_at(px, pz).map_or(c.kerb > 0, |r| r <= 0.5),
            };
            if is_pave {
                bits |= 1 << sx;
                all_road = false;
            } else {
                all_pave = false;
            }
        }
        mask[sz] = bits;
    }
    if all_pave || all_road {
        return CurbOutcome::None;
    }
    // The mixed kerb's coarse material is the majority among its solid
    // subcells. Test that material on each pending layer, including a
    // lower layer across the floor that the upper one would rest on.
    let mut last = y_hi;
    if let Some((_, _, _, b)) = live.filter(|l| !l.3.blasts.is_empty()) {
        let paved = mask.iter().map(|v| v.count_ones() as i32).sum::<i32>();
        for y in (c.g + c.kerb + 1)..=y_hi {
            let road = (road_top8 - y * 8).clamp(0, 8) * (64 - paved);
            let pave = (pave_top8 - y * 8).clamp(0, 8) * paved;
            let kind = if pave > road || (pave == road && mask[0] & 1 == 0) { curb.pave_kind } else { curb.road_kind };
            if b.cap_hit(x, y, z, kind) {
                last = y - 1;
                break;
            }
        }
    }
    let mut emitted = false;
    for y in y_lo..=last {
        if c.fixtures.iter().any(|s| s.low <= y && y <= s.high) {
            continue;
        }
        let coarse = kind_at(c, x, y, z, 1);
        if coarse != 0 && coarse != c.ground {
            continue;
        }
        if coarse == c.ground && y == c.g + c.kerb {
            let above = kind_at(c, x, y + 1, z, 1);
            if above != 0 && above != c.ground {
                continue;
            }
        }
        for sy in 0..8 {
            let wy8 = y * 8 + sy;
            for sz in 0..8 {
                let row_bits = mask[sz];
                let mut sx = 0usize;
                while sx < 8 {
                    let is_pave = (row_bits >> sx) & 1 != 0;
                    let want = if is_pave {
                        if wy8 < pave_top8 { curb.pave_kind } else { 0 }
                    } else if wy8 < road_top8 {
                        curb.road_kind
                    } else {
                        0
                    };
                    if want == coarse {
                        sx += 1;
                        continue;
                    }
                    let start = sx;
                    sx += 1;
                    while sx < 8 {
                        let next_pave = (row_bits >> sx) & 1 != 0;
                        let next_want = if next_pave {
                            if wy8 < pave_top8 { curb.pave_kind } else { 0 }
                        } else if wy8 < road_top8 {
                            curb.road_kind
                        } else {
                            0
                        };
                        if next_want != want {
                            break;
                        }
                        sx += 1;
                    }
                    rows.push(Run { x0: x * 8 + start as i32, x1: x * 8 + sx as i32, y: wy8, z: z * 8 + sz as i32, kind: want });
                    emitted = true;
                }
            }
        }
    }
    if emitted || last < y_hi { CurbOutcome::Carved } else { CurbOutcome::None }
}

/// A coarse column's ground under the sea (whose top is the world's zero, drawn by the page as a level plane) stays a
/// coarse cell under the sea's top, however shallow the water, as the lake's does (city.rs): a coarse cell is what
/// its middle is, so the Bay's bed (`BED`, 3 m down) filled the cell under zero up to the sea's own level from 6.4 m
/// cells on, met before the sea, and the far Bay was drawn as a flat band of sand (#710).
pub(super) fn under_the_sea(g: i32, size: i32) -> i32 {
    if size > 1 && g < 0 { g.min(-(size / 2) - 1) } else { g }
}

/// Makes the coarse (10 cm at L0, `1 << lod` coarser) cells of one Bay sector plus breakable fine trim (overhead
/// cables and Broadway tunnel trim). Procedural ground/curb/bridge/L1 grading is applied separately by [`apply_fine`]
/// so edited sectors can run coarse edits first and avoid allocating fine caps on destroyed road columns (#1418).
pub fn make_base(s: &mut Scratch) {
    make_clipped(s, None);
}

/// A window of a whole building, which takes the building's own glass by day (`House::glass`).
const fn is_pane(k: Kind) -> bool {
    k & 15 == GLASS as Kind && k >> 8 >= 248
}

/// Whether a cell told in quarter cells is window, if only by the edge of a pane, and no more of it wall.
fn glazed(quarters: &[[Kind; 256]; 16], cy: usize) -> bool {
    let mut held = [0; 2];
    for &k in quarters.iter().flat_map(|column| &column[cy * 4..cy * 4 + 4]).filter(|&&k| k != 0) {
        held[usize::from(is_pane(k))] += 1;
    }
    held[1] > 0 && held[1] >= held[0]
}

/// Overlays subcells of `quarters[0..16][cy*4..cy*4+4]` that differ from `was` into `dst`.
fn overlay_quarter_block(quarters: &[[Kind; 256]; 16], cy: usize, was: Kind, dst: &mut [Kind; 64]) {
    let base = cy * 4;
    for qy in 0..4 {
        let py = base + qy;
        let dst_y = qy * 16;
        for qz in 0..4 {
            let row_q = qz * 4;
            let row_dst = dst_y + row_q;
            for qx in 0..4 {
                let k = quarters[row_q + qx][py];
                if k != was {
                    dst[row_dst + qx] = crate::scratch::plain(k);
                }
            }
        }
    }
}

/// Checks if all 64 quarter subcells of `cy` are equal; returns `Some(first)` if uniform, `None` if mixed.
fn uniform_quarter_cell(quarters: &[[Kind; 256]; 16], cy: usize) -> Option<Kind> {
    let base = cy * 4;
    let first = quarters[0][base];
    for col in quarters {
        let s = &col[base..base + 4];
        if s[0] != first || s[1] != first || s[2] != first || s[3] != first {
            return None;
        }
    }
    Some(first)
}

fn push_quarter_cell_fresh(
    quarters: &[[Kind; 256]; 16],
    cy: usize,
    cell: usize,
    was: Kind,
    blocks: &mut Vec<(u32, [Kind; 64])>,
    whole: &mut Vec<(usize, Kind)>,
) {
    if let Some(first) = uniform_quarter_cell(quarters, cy) {
        if first != was {
            whole.push((cell, first));
        }
        return;
    }
    let mut q = [crate::scratch::plain(was); 64];
    overlay_quarter_block(quarters, cy, was, &mut q);
    blocks.push((cell as u32, q));
}

fn push_quarter_cell_overlap(
    quarters: &[[Kind; 256]; 16],
    cy: usize,
    cell: usize,
    was: Kind,
    overlap: &[(u32, usize)],
    blocks: &mut Vec<(u32, [Kind; 64])>,
    whole: &mut Vec<(usize, Kind)>,
) {
    if let Some(first) = uniform_quarter_cell(quarters, cy) {
        if first != was {
            whole.push((cell, first));
        }
        return;
    }
    let cell_u32 = cell as u32;
    if let Ok(pos) = overlap.binary_search_by_key(&cell_u32, |&(c, _)| c) {
        let idx = overlap[pos].1;
        overlay_quarter_block(quarters, cy, was, &mut blocks[idx].1);
        return;
    }
    let mut q = [crate::scratch::plain(was); 64];
    overlay_quarter_block(quarters, cy, was, &mut q);
    blocks.push((cell_u32, q));
}

fn push_quarter_cell(
    quarters: &[[Kind; 256]; 16],
    cy: usize,
    cell: usize,
    was: Kind,
    col_start: usize,
    blocks: &mut Vec<(u32, [Kind; 64])>,
    whole: &mut Vec<(usize, Kind)>,
) {
    if let Some(first) = uniform_quarter_cell(quarters, cy) {
        if first != was {
            whole.push((cell, first));
        }
        return;
    }
    let cell_u32 = cell as u32;
    if let Some((_, existing)) = blocks[col_start..].iter_mut().find(|(c, _)| *c == cell_u32) {
        overlay_quarter_block(quarters, cy, was, existing);
        return;
    }
    let mut q = [crate::scratch::plain(was); 64];
    overlay_quarter_block(quarters, cy, was, &mut q);
    blocks.push((cell_u32, q));
}

/// The non-glass part of a cold blast only needs this sphere. A clipped
/// sector is temporary and must never enter the whole-sector cache.
pub(crate) fn make_clipped(s: &mut Scratch, sphere: Option<([i32; 3], i32)>) {
    let (k, size) = (s.lod, 1i32 << s.lod);
    let side = SIDE as i32;
    let mut cables = Vec::new();
    let mut tunnel_road = Vec::new();
    let mut tunnel_curbs = Vec::new();
    // A landmark's shapes in quarter cells: the rows, and the cells the quarters find all alike.
    let landmark_quarters = s.finer && s.fine_detail && size <= landmarks::REALM_MOST && sphere.is_none();
    let (mut quarter_blocks, mut quarter_whole, mut quarter_thin): (Vec<(u32, [Kind; 64])>, Vec<(usize, Kind)>, Vec<u32>) = (Vec::new(), Vec::new(), Vec::new());
    // Which of a landmark's shapes come into this sector, by its sort: asked once each.
    let mut quarter_some: Vec<(u32, Vec<u16>, bool)> = Vec::new();
    let mut quarter_coats: Vec<(usize, u16)> = Vec::new();
    let (mut quarter_near, mut quarters) = (Vec::new(), Box::new([[0; 256]; 16]));
    let epoch = STATE.with(|st| st.pack_gen.get());
    let origin = crate::world_source::origin().origin_cells;
    let [ox, oy, oz] = origin;
    let x_min = (s.low[0] << k) + size / 2 + ox;
    let z_min = (s.low[2] << k) + size / 2 + oz;
    let x_max = ((s.low[0] + side - 1) << k) + size / 2 + ox;
    let z_max = ((s.low[2] + side - 1) << k) + size / 2 + oz;
    let least = least_step(size);
    let low_y = (s.low[1] << k) + oy;
    let fine_l0 = s.finer && s.fine_detail && k == 0;
    let fine_cables = s.finer && s.fine_detail && k <= 2;
    // Never rasterize thin cables into coarse solid voxels (at L1/L2 they use fine blocks when `s.finer`, or are omitted).
    let skip_cables = fine_cables || k > 0;

    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        STATE.with(|st| state_with_mut(&st.sector_cols, |cache| {
            let mut clipped = Vec::new();
            if sphere.is_some() || cache.epoch != epoch || cache.low_x != s.low[0] || cache.low_z != s.low[2] || cache.lod != k || cache.cols.len() != SIDE * SIDE {
                let sector_packs: Vec<usize> = packs.iter().enumerate().filter_map(|(i, p)| {
                    let wide = (p.gw - 1) * p.gstep;
                    (x_max >= p.gx0 && z_max >= p.gz0 && x_min < p.gx0 + wide && z_min < p.gz0 + wide).then_some(i)
                }).collect();
                let sector_heroes: Vec<Hero> = if size <= landmarks::REALM_MOST && STATE.with(|st| st.landmarks.get()) {
                    with_hero_index(|all, idx| {
                        let mut matched = Vec::new();
                        idx.collect_in_box(all, x_min, z_min, x_max, z_max, &mut matched);
                        matched.into_iter().map(|i| all[i as usize]).collect()
                    })
                } else {
                    Vec::new()
                };
                let hero_grid = SectorHeroGrid::build(&sector_heroes, x_min, z_min, k);
                let mut trunk_cache = TrunkEraseCache::new();
                let sector_marks: Vec<[i32; 4]> = STATE.with(|st| state_with_ref(&st.marks, |m| {
                    m.covers.iter().copied().filter(|c| x_max >= c[0] && z_max >= c[1] && x_min < c[2] && z_min < c[3]).collect()
                }));
                cache.kerbs = if size <= 4 {
                    STATE.with(|st| state_with_ref(&st.kerbs, |kb| kb.for_box(x_min, z_min, x_max, z_max)))
                } else {
                    Vec::new()
                };
                let ((b_segs, b_piers), near_mw) = STATE.with(|st| state_with_ref(&st.bridges, |br| (br.for_box(x_min, z_min, x_max, z_max), br.near_motorway_box(x_min, z_min, x_max, z_max))));
                cache.bridges = b_segs;
                cache.piers = b_piers;
                cache.cols.clear();
                cache.cols.reserve(SIDE * SIDE);
                for cz in 0..side {
                    let z = ((s.low[2] + cz) << k) + size / 2 + oz;
                    for cx in 0..side {
                        let x = ((s.low[0] + cx) << k) + size / 2 + ox;
                        if let Some((at, r2)) = sphere {
                            let dx = s.low[0] + cx - at[0];
                            let dz = s.low[2] + cz - at[2];
                            let dy = at[1] - s.low[1];
                            let left = r2 - dx * dx - dz * dz;
                            if left < 0 { continue; }
                            let height = (left as f32).sqrt() as i32;
                            let from = (dy - height).max(0);
                            let to = (dy + height + 1).min(side);
                            if from >= to { continue; }
                            clipped.push((cx, cz, from, to));
                        }
                        let (heroes, hero_n) = hero_grid.at_col(cx as usize, cz as usize, x, z, size);
                        let mut oc = owned_column_with_heroes(packs, &sector_packs, heroes, hero_n, &sector_marks, &cache.kerbs, &cache.bridges, &cache.piers, near_mw, x, z, size, least, Some(&mut trunk_cache));
                        oc.g = under_the_sea(oc.g, size);
                        cache.cols.push(oc);
                    }
                }
                cache.low_x = s.low[0];
                cache.low_z = s.low[2];
                cache.lod = if sphere.is_some() { u32::MAX } else { k };
                cache.epoch = epoch;
            }

            let half = size / 2;
            let plain_walls = k == 0 && STATE.with(|st| st.rules.borrow().wall_overrides.is_empty());
            let sector_tunnel = STATE.with(|st| st.tunnels.borrow().sector_near(x_min, z_min, x_max, z_max));
            struct HouseCol {
                idx: u16,
                cx: u8,
                cz: u8,
                cy_start: u8,
                has_solid_fixture: bool,
                quarters_done: bool,
                owned_air: u64,
                past_hero: u64,
            }
            let mut house_cols: Vec<HouseCol> = Vec::new();
            let mut slot0_work: Vec<(u32, u16)> = Vec::new();
            let mut slot1_work: Vec<(u32, u16)> = Vec::new();
            let batch_houses = sphere.is_none() && !sector_tunnel;
            let mut hero_layers = Vec::new();
            for (idx, oc) in cache.cols.iter().enumerate() {
                let (cx, cz, from, to) = if sphere.is_some() { clipped[idx] } else {
                    ((idx % SIDE) as i32, (idx / SIDE) as i32, 0, side)
                };
                let x = ((s.low[0] + cx) << k) + half + ox;
                let z = ((s.low[2] + cz) << k) + half + oz;
                let has_fixtures = !oc.fixtures.is_empty();
                if fine_l0 && sector_tunnel {
                    let oc_gf = oc.road_top4.map(|t4| (t4 - oc.kerb * 4) as f32 * 0.25 - 1.0).unwrap_or(oc.g as f32);
                    STATE.with(|st| {
                        let t = st.tunnels.borrow();
                        t.fine_rows(x, z, low_y, oc_gf, &mut tunnel_road);
                        t.rail_rows(x, z, low_y, &mut tunnel_curbs);
                    });
                }
                if fine_cables && has_fixtures {
                    for fixture in &oc.fixtures {
                        if fixture.rod[6] <= 3 {
                            fixture.cable_rows_lod(s.low[0] + cx, s.low[2] + cz, s.low[1], k, origin, &mut cables);
                        }
                    }
                }
                let has_solid_fixture = if skip_cables {
                    oc.fixtures.iter().any(|f| f.rod[6] > 3)
                } else {
                    has_fixtures
                };
                // Outside tunnels and authored landmark surfaces, every column has
                // the same ground rule, including under buildings, houses, and trees.
                let pure_houses = oc.hero_n > 0 && batch_houses && oc.heroes[..oc.hero_n as usize].iter().flatten().all(|(h, ..)| h.sort >= landmarks::HOUSES);
                let mut cy_start = from;
                if (oc.hero_n == 0 && !sector_tunnel) || pure_houses {
                    let open = oc.hero_n == 0 && matches!(oc.what, OwnedWhat::Open) && !has_solid_fixture && oc.bridges.is_empty();
                    let top = if open && size == 1 { oc.g + oc.kerb } else { oc.g };
                    let min_mid = low_y + half;
                    if min_mid <= top {
                        cy_start = (((top - min_mid) >> k) + 1).clamp(from, to);
                        let mut beds = crate::subsurface::Beds::new(x, z, oc.g, oc.ground, size);
                        for cy in from..cy_start {
                            let v = beds.at(min_mid + (cy << k));
                            if v != 0 {
                                s.cells[at(cx as usize, cy as usize, cz as usize)] = v;
                            }
                        }
                    }
                    if open || cy_start == to { continue; }
                }
                if pure_houses {
                    let wi = house_cols.len() as u16;
                    house_cols.push(HouseCol {
                        idx: idx as u16,
                        cx: cx as u8,
                        cz: cz as u8,
                        cy_start: cy_start as u8,
                        has_solid_fixture,
                        quarters_done: false,
                        owned_air: 0,
                        past_hero: 0,
                    });
                    if let Some((h0, ..)) = oc.heroes[0] {
                        slot0_work.push((h0.sort, wi));
                    }
                    if oc.hero_n > 1 && let Some((h1, ..)) = oc.heroes[1] {
                        slot1_work.push((h1.sort, wi));
                    }
                    continue;
                }
                let cy_end = if oc.hero_n == 0 && !has_solid_fixture && !sector_tunnel {
                    let mut max_mid = match oc.what {
                        OwnedWhat::Open => if size == 1 { oc.g + oc.kerb } else { oc.g },
                        OwnedWhat::In(_, _, _, RoofColumn { roof, .. }, _) | OwnedWhat::Mass(roof, _, _) => roof.max(oc.g),
                        OwnedWhat::By(_, _, _, roof, _, tree) => tree.map_or(roof + 3, |t| t.top().max(roof + 3)).max(oc.g + oc.kerb),
                        OwnedWhat::Crown { top, trunk, .. } => crown_top(top, trunk).max(oc.g + oc.kerb),
                        OwnedWhat::Palm(PalmColumn { top, .. }) => top.max(oc.g + oc.kerb),
                    };
                    if !oc.bridges.is_empty() {
                        max_mid = max_mid.max(oc.bridges.max_y(oc.g));
                    }
                    let min_mid = low_y + half;
                    if min_mid > max_mid { continue; }
                    (((max_mid - min_mid) >> k) + 1).min(to)
                } else {
                    to
                };
                // A deep wall needs only its ground-storey and upper wall materials.
                if plain_walls && oc.hero_n == 0 && !has_solid_fixture && oc.bridges.is_empty() && !sector_tunnel
                    && let OwnedWhat::In(pi, bi, p, RoofColumn { roof, wall_top, step_far, .. }, false) = oc.what
                    && p.far >= 12.0 && p.shop.is_none() && step_far >= 3.0
                {
                    let b = &packs[pi].buildings[bi];
                    if b.form.is_none() && !(2..=3).contains(&b.special) {
                        let end = cy_end.min(roof - low_y).min(wall_top - low_y + 1);
                        for cy in cy_start..end {
                            s.cells[at(cx as usize, cy as usize, cz as usize)] = wall_at(b, low_y + cy - oc.g);
                        }
                        cy_start = cy_start.max(end);
                        if cy_start >= cy_end { continue; }
                    }
                }
                let mut c = oc.as_column(packs);
                if has_solid_fixture {
                    if skip_cables {
                        c.fixtures.extend(oc.fixtures.iter().copied().filter(|f| f.rod[6] > 3));
                    } else {
                        c.fixtures.extend_from_slice(&oc.fixtures);
                    }
                }
                let mut hero_made = [0; SIDE];
                let hero_air = if c.hero_n == 0 { 0 } else {
                    heroes_column(&c, low_y, k as i32, cy_start as usize..cy_end.max(cy_start) as usize, &mut hero_layers, &mut hero_made)
                };
                for cy in cy_start..cy_end {
                    let y = low_y + (cy << k);
                    let tunnel = if sector_tunnel { tunnel_at(&c, x, y, z, size) } else { None };
                    let v = tunnel.or_else(|| ground_kind(&c, x, y, z, size)).unwrap_or_else(|| {
                        let made = hero_made[cy as usize];
                        if made != 0 || hero_air >> cy & 1 != 0 { made } else { kind_past_heroes(&c, x, y, z, size) }
                    });
                    if v != 0 {
                        s.cells[at(cx as usize, cy as usize, cz as usize)] = v;
                    }
                }
                if landmark_quarters && !sector_tunnel {
                    let col_q_start = quarter_blocks.len();
                    for (h, u, w) in c.heroes[..c.hero_n as usize].iter().flatten() {
                        let foot = ((low_y - h.at[1]) as f32 * 0.1, (low_y - c.g) as f32 * 0.1);
                        let width = size as f32 * 0.1;
                        let which = quarter_some.iter().position(|(sort, ..)| *sort == h.sort).unwrap_or_else(|| {
                            // The sector's middle from this column's, turned into the landmark's frame.
                            let half = SIDE as f32 * 0.5;
                            let (dx, dz) = ((half - cx as f32 - 0.5) * width, (half - cz as f32 - 0.5) * width);
                            let mid = (*u + dx * h.along[0] + dz * h.along[1], *w + dz * h.along[0] - dx * h.along[1]);
                            let mut some = Vec::new();
                            landmarks::quartered_within(h.sort, mid, h.along, half * width * std::f32::consts::SQRT_2, [foot.0, foot.0 + SIDE as f32 * width], width, &mut some);
                            quarter_some.push((h.sort, some, landmarks::is_coated(h.sort)));
                            quarter_some.len() - 1
                        });
                        let Some((_, some, coated)) = quarter_some.get(which) else { continue };
                        let mut coats = None;
                        let mut coat = |cy: usize| coats.get_or_insert_with(|| landmarks::coats(h.sort, (*u, *w), h.along, width, foot.0))[cy];
                        if *coated {
                            let rows = cy_start.max(0) as usize..cy_end.max(0) as usize;
                            quarter_coats.extend(rows.filter(|&cy| is_pane(hero_made[cy])).map(|cy| (at(cx as usize, cy, cz as usize), coat(cy))));
                        }
                        if some.is_empty() { continue }
                        let held = landmarks::quarters(h.sort, some, (*u, *w), h.along, width, foot, &mut quarter_near, &mut quarters);
                        for cy in (cy_start.max(0) as usize..cy_end.max(0) as usize).filter(|cy| held >> cy & 1 != 0) {
                            let i = at(cx as usize, cy, cz as usize);
                            // The ground's cells stay the ground's, and what is no landmark's stays its own.
                            if s.cells[i] != hero_made[cy] || ground_kind(&c, x, low_y + ((cy as i32) << k), z, size).is_some() {
                                continue;
                            }
                            if h.sort >= landmarks::HOUSES && s.cells[i] == 0 && s.track_thin {
                                quarter_thin.push(i as u32);
                            }
                            if *coated && glazed(&quarters, cy) {
                                quarter_coats.push((i, coat(cy)));
                            }
                            push_quarter_cell(&quarters, cy, i, s.cells[i], col_q_start, &mut quarter_blocks, &mut quarter_whole);
                        }
                    }
                }
            }

            // Sector-batched whole-building evaluation: borrow each House at most once per phase instead of per column.
            if !house_cols.is_empty() {
                slot0_work.sort_unstable_by_key(|&(sort, _)| sort);
                slot1_work.sort_unstable_by_key(|&(sort, _)| sort);
                let width = size as f32 * 0.1;
                let bit = 1u8 << k.min(4);
                let q_scale = crate::houses::Q;
                let mut sector_places: Vec<u16> = Vec::new();
                // (slot, run_start, run_end, sort, fine_bounds, is_coated)
                let mut quarter_runs: Vec<(u8, usize, usize, u32, Option<[f32; 4]>, bool)> = Vec::new();

                let pad_q = width * 0.75 * q_scale;
                let track_thin = s.track_thin;
                let mut overlap_qb: Vec<(u32, usize)> = Vec::new();

                // Phase 1: coarse house columns, slot 0 then slot 1. For single-hero `slot == 0` columns whose
                // `past_hero` is guaranteed 0, evaluate quarters & coats right here under the same House borrow.
                for (slot, work_list) in [(0usize, slot0_work.as_slice()), (1usize, slot1_work.as_slice())] {
                    let mut run_start = 0usize;
                    while run_start < work_list.len() {
                        let sort = work_list[run_start].0;
                        let mut run_end = run_start + 1;
                        while run_end < work_list.len() && work_list[run_end].0 == sort {
                            run_end += 1;
                        }
                        let run = &work_list[run_start..run_end];
                        let (mut u_min, mut u_max, mut w_min, mut w_max) = (f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY);
                        let mut min_cy = SIDE;
                        let first_h = cache.cols[house_cols[run[0].1 as usize].idx as usize].heroes[slot].unwrap().0;
                        for &(_, wi) in run {
                            let hc = &house_cols[wi as usize];
                            let (_, u, w) = cache.cols[hc.idx as usize].heroes[slot].unwrap();
                            u_min = u_min.min(u);
                            u_max = u_max.max(u);
                            w_min = w_min.min(w);
                            w_max = w_max.max(w);
                            min_cy = min_cy.min(hc.cy_start as usize);
                        }
                        let mid0 = (low_y - first_h.at[1]) as f32 * 0.1 + size as f32 * 0.05;
                        let foot_m = (low_y - first_h.at[1]) as f32 * 0.1;
                        let mut deferred: Option<(Option<[f32; 4]>, bool)> = None;
                        landmarks::with_house_sector(sort, &mut |house, general| {
                            let (a0, o0) = house.at(u_min, w_min);
                            let (a1, o1) = house.at(u_max, w_max);
                            let y_span = [(mid0 + (min_cy as f32 - 1.0) * width) * q_scale, (mid0 + (SIDE as f32 + 1.0) * width) * q_scale];
                            let collected = house.collect_sector_places([a0, a1], y_span, [o0, o1], bit, 24, &mut sector_places);
                            let empty_solids = collected.is_some() && sector_places.is_empty();
                            let places_opt = collected.map(|_| sector_places.as_slice());
                            let is_coated = landmark_quarters && general && house.glass != 0;
                            let fine_bounds = if landmark_quarters {
                                house.fine_bounds_in_box(
                                    [a0 - pad_q, a1 + pad_q],
                                    [foot_m * q_scale, (foot_m + SIDE as f32 * width) * q_scale],
                                    [o0 - pad_q, o1 + pad_q],
                                    bit,
                                )
                            } else {
                                None
                            };
                            let want_quarters = fine_bounds.is_some() || is_coated;
                            let mut any_deferred = false;
                            if empty_solids {
                                for &(_, wi) in run {
                                    let hc = &mut house_cols[wi as usize];
                                    let oc = &cache.cols[hc.idx as usize];
                                    let (_, u, w) = oc.heroes[slot].unwrap();
                                    if house.in_lot(u, w) {
                                        hc.owned_air |= u64::MAX << hc.cy_start;
                                    }
                                }
                                any_deferred = want_quarters;
                            } else {
                                let mut own = [0 as Kind; SIDE];
                                for &(_, wi) in run {
                                    let hc = &mut house_cols[wi as usize];
                                    let oc = &cache.cols[hc.idx as usize];
                                    let (h, u, w) = oc.heroes[slot].unwrap();
                                    let cs = hc.cy_start as usize;
                                    own[cs..SIDE].fill(0);
                                    let in_lot = house.column_with_places(places_opt, (u, w), mid0, width, bit, cs..SIDE, &mut own);
                                    let base_xz = (hc.cz as usize) * SIDE + (hc.cx as usize);
                                    if slot == 0 {
                                        for cy in cs..SIDE {
                                            let k_own = own[cy];
                                            if k_own != 0 {
                                                s.cells[base_xz + cy * (SIDE * SIDE)] = k_own;
                                            } else if in_lot {
                                                hc.owned_air |= 1u64 << cy;
                                            }
                                        }
                                        if want_quarters {
                                            let no_past_hero = in_lot
                                                || (matches!(oc.what, OwnedWhat::Open)
                                                    && !hc.has_solid_fixture
                                                    && oc.bridges.is_empty()
                                                    && !(size == 1 && oc.kerb > 0));
                                            if oc.hero_n == 1 && no_past_hero {
                                                hc.quarters_done = true;
                                                let mut coats: Option<[u16; 64]> = None;
                                                if is_coated {
                                                    for cy in cs..SIDE {
                                                        let cell_i = base_xz + cy * (SIDE * SIDE);
                                                        if is_pane(s.cells[cell_i]) {
                                                            let coat = coats.get_or_insert_with(|| {
                                                                landmarks::house_coats_for(house, general, (u, w), h.along, width, foot_m)
                                                            })[cy];
                                                            quarter_coats.push((cell_i, coat));
                                                        }
                                                    }
                                                }
                                                if let Some(fb) = fine_bounds {
                                                    let (ha, ho) = house.at(u, w);
                                                    if ha + pad_q >= fb[0] && ha - pad_q <= fb[1] && ho + pad_q >= fb[2] && ho - pad_q <= fb[3] {
                                                        let held = house.quarters((u, w), h.along, foot_m, width, &mut quarter_near, &mut quarters);
                                                        let mut rem = held & (u64::MAX << cs);
                                                        while rem != 0 {
                                                            let cy = rem.trailing_zeros() as usize;
                                                            rem &= rem - 1;
                                                            let cell_i = base_xz + cy * (SIDE * SIDE);
                                                            let was = s.cells[cell_i];
                                                            if was == 0 && track_thin {
                                                                quarter_thin.push(cell_i as u32);
                                                            }
                                                            if is_coated && glazed(&quarters, cy) {
                                                                let coat = coats.get_or_insert_with(|| {
                                                                    landmarks::house_coats_for(house, general, (u, w), h.along, width, foot_m)
                                                                })[cy];
                                                                quarter_coats.push((cell_i, coat));
                                                            }
                                                            push_quarter_cell_fresh(&quarters, cy, cell_i, was, &mut quarter_blocks, &mut quarter_whole);
                                                        }
                                                    }
                                                }
                                            } else {
                                                any_deferred = true;
                                            }
                                        }
                                    } else {
                                        for cy in cs..SIDE {
                                            let cell_i = base_xz + cy * (SIDE * SIDE);
                                            if s.cells[cell_i] == 0 {
                                                let k_own = own[cy];
                                                if k_own != 0 {
                                                    s.cells[cell_i] = k_own;
                                                } else if in_lot {
                                                    hc.owned_air |= 1u64 << cy;
                                                }
                                            }
                                        }
                                        if want_quarters {
                                            any_deferred = true;
                                        }
                                    }
                                }
                            }
                            if any_deferred {
                                deferred = Some((fine_bounds, is_coated));
                            }
                        });
                        if let Some((fine_bounds, is_coated)) = deferred {
                            quarter_runs.push((slot as u8, run_start, run_end, sort, fine_bounds, is_coated));
                        }
                        run_start = run_end;
                    }
                }

                // Phase 2: evaluate `kind_past_heroes` only where neither hero produced a solid cell nor owned air.
                for hc in &mut house_cols {
                    let open_mask = !hc.owned_air & (u64::MAX << hc.cy_start);
                    if open_mask == 0 {
                        continue;
                    }
                    let oc = &cache.cols[hc.idx as usize];
                    let base_xz = (hc.cz as usize) * SIDE + (hc.cx as usize);
                    if matches!(oc.what, OwnedWhat::Open) && !hc.has_solid_fixture && oc.bridges.is_empty() {
                        if size == 1 && oc.kerb > 0 {
                            let cy_i = oc.g + oc.kerb - low_y;
                            if cy_i >= hc.cy_start as i32 && cy_i < side {
                                let cy = cy_i as usize;
                                let cell_i = base_xz + cy * (SIDE * SIDE);
                                if (open_mask >> cy) & 1 != 0 && s.cells[cell_i] == 0 && oc.ground != 0 {
                                    s.cells[cell_i] = oc.ground;
                                    hc.past_hero |= 1u64 << cy;
                                }
                            }
                        }
                        continue;
                    }
                    let cx = hc.cx as i32;
                    let cz = hc.cz as i32;
                    let x = ((s.low[0] + cx) << k) + half + ox;
                    let z = ((s.low[2] + cz) << k) + half + oz;
                    let mut c = oc.as_column(packs);
                    if hc.has_solid_fixture {
                        if skip_cables {
                            c.fixtures.extend(oc.fixtures.iter().copied().filter(|f| f.rod[6] > 3));
                        } else {
                            c.fixtures.extend_from_slice(&oc.fixtures);
                        }
                    }
                    let mut rem = open_mask;
                    while rem != 0 {
                        let cy = rem.trailing_zeros() as usize;
                        rem &= rem - 1;
                        let cell_i = base_xz + cy * (SIDE * SIDE);
                        if s.cells[cell_i] != 0 {
                            continue;
                        }
                        let v = kind_past_heroes(&c, x, low_y + ((cy as i32) << k), z, size);
                        if v != 0 {
                            s.cells[cell_i] = v;
                            hc.past_hero |= 1u64 << cy;
                        }
                    }
                }

                // Phase 3: batched quarters & coats for columns deferred from Phase 1 (multi-hero overlap or possible past_hero).
                if !quarter_runs.is_empty() {
                    let mut overlap_sorted = false;
                    for (slot, run_start, run_end, sort, fine_bounds, is_coated) in quarter_runs {
                        if slot == 1 && !overlap_sorted {
                            overlap_qb.sort_unstable_by_key(|&(c, _)| c);
                            overlap_sorted = true;
                        }
                        let run = if slot == 0 { &slot0_work[run_start..run_end] } else { &slot1_work[run_start..run_end] };
                        landmarks::with_house_sector(sort, &mut |house, general| {
                            for &(_, wi) in run {
                                let hc = &house_cols[wi as usize];
                                if slot == 0 && hc.quarters_done {
                                    continue;
                                }
                                let oc = &cache.cols[hc.idx as usize];
                                let (h, u, w) = oc.heroes[slot as usize].unwrap();
                                let foot_m = (low_y - h.at[1]) as f32 * 0.1;
                                let base_xz = (hc.cz as usize) * SIDE + (hc.cx as usize);
                                let mut coats: Option<[u16; 64]> = None;
                                if is_coated {
                                    for cy in hc.cy_start as usize..SIDE {
                                        if (hc.past_hero >> cy) & 1 == 0 {
                                            let cell_i = base_xz + cy * (SIDE * SIDE);
                                            if is_pane(s.cells[cell_i]) {
                                                let coat = coats.get_or_insert_with(|| {
                                                    landmarks::house_coats_for(house, general, (u, w), h.along, width, foot_m)
                                                })[cy];
                                                quarter_coats.push((cell_i, coat));
                                            }
                                        }
                                    }
                                }
                                let Some(fb) = fine_bounds else {
                                    continue;
                                };
                                let (ha, ho) = house.at(u, w);
                                if ha + pad_q < fb[0] || ha - pad_q > fb[1] || ho + pad_q < fb[2] || ho - pad_q > fb[3] {
                                    continue;
                                }
                                let held = house.quarters((u, w), h.along, foot_m, width, &mut quarter_near, &mut quarters);
                                let mut rem = held & (u64::MAX << hc.cy_start) & !hc.past_hero;
                                while rem != 0 {
                                    let cy = rem.trailing_zeros() as usize;
                                    rem &= rem - 1;
                                    let cell_i = base_xz + cy * (SIDE * SIDE);
                                    let was = s.cells[cell_i];
                                    if was == 0 && track_thin {
                                        quarter_thin.push(cell_i as u32);
                                    }
                                    if is_coated && glazed(&quarters, cy) {
                                        let coat = coats.get_or_insert_with(|| {
                                            landmarks::house_coats_for(house, general, (u, w), h.along, width, foot_m)
                                        })[cy];
                                        quarter_coats.push((cell_i, coat));
                                    }
                                    if slot == 0 {
                                        let qb_before = quarter_blocks.len();
                                        push_quarter_cell_fresh(&quarters, cy, cell_i, was, &mut quarter_blocks, &mut quarter_whole);
                                        if oc.hero_n > 1 && quarter_blocks.len() > qb_before {
                                            overlap_qb.push((cell_i as u32, qb_before));
                                        }
                                    } else {
                                        push_quarter_cell_overlap(&quarters, cy, cell_i, was, &overlap_qb, &mut quarter_blocks, &mut quarter_whole);
                                    }
                                }
                            }
                        });
                    }
                }
            }
        }));
    }));
    if quarter_blocks.is_empty() || s.sector_quarter_blocks(&quarter_blocks) {
        for (i, kind) in quarter_whole {
            s.cells[i] = kind;
        }
        if s.track_thin && !quarter_thin.is_empty() {
            let low = s.low;
            s.keep_thin(quarter_thin, |[cx, cy, cz]| {
                let (x, z) = (((low[0] + cx) << k) + size / 2 + ox, ((low[2] + cz) << k) + size / 2 + oz);
                let width = size as f32 * 0.1;
                heroes_at(x, z, size).0.iter().flatten().filter(|(h, ..)| h.sort >= landmarks::HOUSES)
                    .any(|(h, u, w)| landmarks::kind_at_world(h.sort, *u, (low_y + (cy << k) - h.at[1]) as f32 * 0.1 + width * 0.5, 0.0, *w, width, h.along) != 0)
            });
        }
    }
    for (i, coat) in quarter_coats.into_iter().filter(|c| c.1 != 0) {
        s.glaze(i, coat);
    }
    if origin != [0, 0, 0] {
        for r in &mut tunnel_road {
            r.x0 -= ox << 2;
            r.x1 -= ox << 2;
            r.y -= oy << 2;
            r.z -= oz << 2;
        }
        for r in &mut tunnel_curbs {
            r.x0 -= ox << 3;
            r.x1 -= ox << 3;
            r.y -= oy << 3;
            r.z -= oz << 3;
        }
    }
    if !tunnel_road.is_empty() { s.fine_runs(&tunnel_road, 2); }
    if !tunnel_curbs.is_empty() { s.fine_runs(&tunnel_curbs, 3); }
    if !cables.is_empty() { s.sector_fine_runs(&cables, if k == 0 { 2 } else { 3 }); }
}

impl EditBoundary {
    /// A fine stroke cuts into the current surface. Grade only its columns,
    /// then undo every provisional layer the stroke did not take ownership
    /// of. The next edit and the final grade both see the new live support.
    pub fn fine_stroke(
        &mut self, s: &mut Scratch, runs: &[Run], shift: u32,
        mut committed: impl FnMut(usize, i64, usize, Kind),
    ) -> bool {
        debug_assert_eq!(s.lod, 0);
        if !(2..=3).contains(&shift) {
            s.fine_runs(runs, shift);
            return false;
        }
        let [x, y, z] = s.low.map(i64::from);
        let mut columns = [0u64; SIDE];
        for r in runs {
            let ly = (r.y as i64 >> shift) - y;
            let lz = (r.z as i64 >> shift) - z;
            if r.x0 >= r.x1 || !(0..SIDE as i64).contains(&ly) || !(0..SIDE as i64).contains(&lz) {
                continue;
            }
            let lo = ((r.x0 as i64 >> shift) - x).max(0);
            let hi = (((r.x1 as i64 - 1) >> shift) + 1 - x).min(SIDE as i64);
            if lo < hi { columns[lz as usize] |= (u64::MAX >> (SIDE as i64 - (hi - lo))) << lo; }
        }
        if columns.iter().all(|&row| row == 0) { return false; }

        // Save the original kind, never a recyclable fine-block slot.
        // An existing authored block is already excluded from grading.
        let cells = || columns.iter().enumerate().flat_map(|(cz, &row)| {
            (0..SIDE).filter(move |&cx| row & (1 << cx) != 0)
                .flat_map(move |cx| (0..SIDE).map(move |cy| at(cx, cy, cz)))
        });
        let count = columns.iter().map(|row| row.count_ones() as usize).sum::<usize>();
        let mut base = Vec::with_capacity(count * SIDE);
        base.extend(cells().map(|i| s.cells[i]));
        grade_columns(s, Some(self), Some(&columns));
        s.fine_runs_with(runs, shift, |cx, _, cy, cz, kind| {
            self.claim(at(cx, cy as usize, cz), 1, true);
            if cy == 0 || cy >= SIDE as i64 - 2 { committed(cx, y + cy, cz, kind); }
        });
        for (i, was) in cells().zip(base) {
            if !self.owns(i) && was & FINE == 0 { s.cells[i] = was; }
        }
        s.prune_stale_fine();
        true
    }
}

/// Applies procedural visual surface grading (`grade_rows`, `curb_rows`, `bridges::grade_slabs_live`, and L1
/// `coarse_grade_rows`) onto `s`, reusing the warm `SECTOR_COLS` cache from [`make_base`]. When `boundary` is
/// `Some` (an edited sector), checks live `s.cells` and `boundary` so destroyed or overlaid road/kerb/deck columns
/// never allocate fine blocks or leave floating sub-cell caps over 10 cm cuts (#1418).
pub fn apply_fine(s: &mut Scratch, boundary: Option<&EditBoundary>) {
    if boundary.is_some() {
        s.drop_thin();
    }
    grade_columns(s, boundary, None);
}

pub(super) fn grade_columns(s: &mut Scratch, boundary: Option<&EditBoundary>, columns: Option<&[u64; SIDE]>) {
    let (k, size) = (s.lod, 1i32 << s.lod);
    let fine_l0 = s.finer && s.fine_detail && k == 0;
    let graded_lod = s.finer && s.fine_detail && k > 0 && size <= GRADED_MOST;
    if !fine_l0 && !graded_lod {
        return;
    }
    let side = SIDE as i32;
    let epoch = STATE.with(|st| st.pack_gen.get());
    let origin = crate::world_source::origin().origin_cells;
    let [ox, oy, oz] = origin;
    let x_min = (s.low[0] << k) + size / 2 + ox;
    let z_min = (s.low[2] << k) + size / 2 + oz;
    let x_max = ((s.low[0] + side - 1) << k) + size / 2 + ox;
    let z_max = ((s.low[2] + side - 1) << k) + size / 2 + oz;
    let half = size / 2;
    let low_y = s.low[1] + (oy >> k);
    let edited = boundary.is_some();
    let mut slabs = Vec::new();
    let mut curbs = Vec::new();
    let mut graded_rows = Vec::new();

    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        STATE.with(|st| state_with_ref(&st.sector_cols, |cache| {
            debug_assert!(cache.epoch == epoch && cache.low_x == s.low[0] && cache.low_z == s.low[2] && cache.lod == k && cache.cols.len() == SIDE * SIDE);
            if cache.epoch != epoch || cache.low_x != s.low[0] || cache.low_z != s.low[2] || cache.lod != k || cache.cols.len() != SIDE * SIDE {
                return;
            }
            let sector_tunnel = fine_l0 && STATE.with(|st| st.tunnels.borrow().sector_near(x_min, z_min, x_max, z_max));
            for cz in 0..side {
                let row = columns.map_or(u64::MAX, |c| c[cz as usize]);
                if row == 0 { continue; }
                let z = ((s.low[2] + cz) << k) + half + oz;
                let row_base = (cz as usize) * SIDE;
                let ucz = cz as usize;
                for cx in 0..side {
                    if row & (1 << cx) == 0 { continue; }
                    let x = ((s.low[0] + cx) << k) + half + ox;
                    let ucx = cx as usize;
                    let oc = &cache.cols[row_base + ucx];
                    let has_fixtures = !oc.fixtures.is_empty();
                    if fine_l0 {
                        let on_tunnel_surf = sector_tunnel && STATE.with(|st| st.tunnels.borrow().on_surface(x, z));
                        let mut curb_outcome = CurbOutcome::None;
                        if !on_tunnel_surf {
                            if let Some(curb) = oc.curb {
                                let mut c = oc.as_column(packs);
                                if has_fixtures { c.fixtures = oc.fixtures.clone(); }
                                let live = boundary.map(|b| (s.cells.as_slice(), ucx, ucz, b));
                                curb_outcome = curb_rows(&c, curb, &cache.kerbs, packs, x, z, low_y, live, &mut curbs);
                            }
                            if curb_outcome == CurbOutcome::None {
                                if let Some(top4) = oc.road_top4 {
                                    let y = top4.div_euclid(4);
                                    let fill = top4.rem_euclid(4);
                                    if fill != 0
                                        && y >= low_y
                                        && y < low_y + side
                                        && !oc.fixtures.iter().any(|f| f.low <= y && y <= f.high)
                                    {
                                        let mut hero_blocks = false;
                                        for slot in 0..oc.hero_n as usize {
                                            if let Some((h, u, w)) = oc.heroes[slot] {
                                                if landmarks::surface_at(h.sort, u, w).is_some() {
                                                    hero_blocks = true;
                                                    break;
                                                }
                                            }
                                        }
                                        if !hero_blocks {
                                            let ly = (y - low_y) as usize;
                                            let cell_idx = at(ucx, ly, ucz);
                                            let live = s.cells[cell_idx];
                                            let base_y = oc.g + oc.kerb;
                                            let emit = if y <= base_y {
                                                if live != oc.ground {
                                                    false
                                                } else {
                                                    let clear_above = if ly + 1 < SIDE {
                                                        s.cells[at(ucx, ly + 1, ucz)] == 0
                                                    } else if boundary.is_some_and(|b| b.above_filled(ucx, ucz)) {
                                                        false
                                                    } else if matches!(oc.what, OwnedWhat::Open)
                                                        && oc.hero_n == 0
                                                        && !has_fixtures
                                                        && oc.bridges.is_empty()
                                                        && !sector_tunnel
                                                    {
                                                        true
                                                    } else {
                                                        let mut c = oc.as_column(packs);
                                                        if has_fixtures { c.fixtures = oc.fixtures.clone(); }
                                                        kind_at(&c, x, y + 1, z, 1) == 0
                                                    };
                                                    let solid_below = !edited || if ly > 0 {
                                                        s.cells[at(ucx, ly - 1, ucz)] != 0
                                                    } else {
                                                        !boundary.unwrap().below_cut(ucx, ucz)
                                                    };
                                                    clear_above && solid_below
                                                }
                                            } else if live != 0 {
                                                false
                                            } else if edited {
                                                if ly > 0 {
                                                    s.cells[at(ucx, ly - 1, ucz)] == oc.ground
                                                } else {
                                                    boundary.unwrap().below_kind(ucx, ucz).unwrap_or(oc.ground) == oc.ground
                                                }
                                            } else {
                                                true
                                            };
                                            if emit {
                                                slabs.push(crate::scratch::FineSlab {
                                                    cell: cell_idx as u32,
                                                    fill: fill as u8,
                                                    kind: oc.ground,
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        if oc.bridges.has_deck() {
                            let below = boundary.and_then(|b| b.below_kind(ucx, ucz));
                            let above = boundary.is_some_and(|b| b.above_filled(ucx, ucz));
                            bridges::grade_slabs_live(&oc.bridges, oc.g, ucx, ucz, low_y, &s.cells, edited, below, above, &mut slabs);
                        }
                    }
                    if graded_lod {
                        if let Some(graded) = oc.graded {
                            let c = oc.as_column(packs);
                            let live = boundary.map(|b| (s.cells.as_slice(), ucx, ucz, b));
                            coarse_grade_rows(&c, &oc.fixtures, graded, x, z, size, s.low[0] + cx, s.low[2] + cz, low_y, live, &mut graded_rows);
                        }
                    }
                }
            }
        }));
    }));
    if let Some(b) = boundary {
        slabs.retain(|slab| {
            let i = slab.cell as usize;
            if b.owns(i) { return false; }
            if s.cells[i] != 0 || b.blasts.is_empty() { return true; }
            !b.cap_hit(s.low[0] + (i % SIDE) as i32, s.low[1] + (i / (SIDE * SIDE)) as i32,
                s.low[2] + (i / SIDE % SIDE) as i32, slab.kind)
        });
    }
    if origin != [0, 0, 0] {
        for r in &mut curbs {
            r.x0 -= ox << 3;
            r.x1 -= ox << 3;
            r.y -= oy << 3;
            r.z -= oz << 3;
        }
        if oy != 0 {
            let y_shift = (oy >> k) * 4;
            for r in &mut graded_rows {
                r.y -= y_shift;
            }
        }
    }
    if !slabs.is_empty() { s.fine_slabs(&slabs); }
    if !curbs.is_empty() { s.fine_runs(&curbs, 3); }
    if !graded_rows.is_empty() { s.sector_fine_runs(&graded_rows, 2); }
}

/// Makes one sector of the Bay in `s`, at the coarseness `s` was started with.
/// Caches the 4,096 column evaluations for the current `(low_x, low_z, lod)` across vertical sectors `sy`,
/// hoists sector-invariant pack/hero/mark filters outside the loop, and early-exits above open/roof tops (#73).
pub fn make(s: &mut Scratch) {
    make_base(s);
    apply_fine(s, None);
}

struct PartialColsSlot {
    epoch: u32,
    low_x: i32,
    low_z: i32,
    lod: u32,
    origin: [i32; 3],
    used: u64,
    sector_packs: Vec<usize>,
    sector_heroes: Vec<Hero>,
    sector_marks: Vec<[i32; 4]>,
    kerbs: Vec<KerbEval>,
    bridges: Vec<BridgeSegEval>,
    piers: Vec<BridgePier>,
    near_mw: bool,
    sector_tunnel: bool,
    index: Box<[u16; SIDE * SIDE]>,
    cols: Vec<OwnedColumn>,
}

impl PartialColsSlot {
    fn new() -> Self {
        Self {
            epoch: 0,
            low_x: 0,
            low_z: 0,
            lod: 0,
            origin: [0; 3],
            used: 0,
            sector_packs: Vec::new(),
            sector_heroes: Vec::new(),
            sector_marks: Vec::new(),
            kerbs: Vec::new(),
            bridges: Vec::new(),
            piers: Vec::new(),
            near_mw: false,
            sector_tunnel: false,
            index: Box::new([u16::MAX; SIDE * SIDE]),
            cols: Vec::new(),
        }
    }

    fn reset_for(&mut self, epoch: u32, low_x: i32, low_z: i32, lod: u32, origin: [i32; 3]) {
        let [ox, _, oz] = origin;
        let size = 1i32 << lod;
        let half = size / 2;
        let side = SIDE as i32;
        let x_min = (low_x << lod) + half + ox;
        let z_min = (low_z << lod) + half + oz;
        let x_max = ((low_x + side - 1) << lod) + half + ox;
        let z_max = ((low_z + side - 1) << lod) + half + oz;
        self.sector_packs = STATE.with(|st| state_with_ref(&st.packs, |packs| {
            packs.iter().enumerate().filter_map(|(i, p)| {
                let wide = (p.gw - 1) * p.gstep;
                (x_max >= p.gx0 && z_max >= p.gz0 && x_min < p.gx0 + wide && z_min < p.gz0 + wide).then_some(i)
            }).collect()
        }));
        self.sector_heroes = if size <= landmarks::REALM_MOST && STATE.with(|st| st.landmarks.get()) {
            with_hero_index(|all, idx| {
                let mut matched = Vec::new();
                idx.collect_in_box(all, x_min, z_min, x_max, z_max, &mut matched);
                matched.into_iter().map(|i| all[i as usize]).collect()
            })
        } else {
            Vec::new()
        };
        self.sector_marks = STATE.with(|st| state_with_ref(&st.marks, |m| {
            m.covers.iter().copied().filter(|c| x_max >= c[0] && z_max >= c[1] && x_min < c[2] && z_min < c[3]).collect()
        }));
        self.kerbs = if size <= 4 {
            STATE.with(|st| state_with_ref(&st.kerbs, |kb| kb.for_box(x_min, z_min, x_max, z_max)))
        } else {
            Vec::new()
        };
        let ((b_segs, b_piers), near_mw) = STATE.with(|st| state_with_ref(&st.bridges, |br| {
            (br.for_box(x_min, z_min, x_max, z_max), br.near_motorway_box(x_min, z_min, x_max, z_max))
        }));
        self.bridges = b_segs;
        self.piers = b_piers;
        self.near_mw = near_mw;
        self.sector_tunnel = STATE.with(|st| st.tunnels.borrow().sector_near(x_min, z_min, x_max, z_max));
        self.index.fill(u16::MAX);
        self.cols.clear();
        self.epoch = epoch;
        self.low_x = low_x;
        self.low_z = low_z;
        self.lod = lod;
        self.origin = origin;
    }

    #[inline]
    fn get_or_build(&mut self, packs: &[Pack], cx: usize, cz: usize, x: i32, z: i32, size: i32, least: i32) -> &OwnedColumn {
        let cell = cz * SIDE + cx;
        let idx = self.index[cell];
        if idx != u16::MAX {
            return &self.cols[idx as usize];
        }
        let mut col = owned_column(
            packs, &self.sector_packs, &self.sector_heroes, &self.sector_marks,
            &self.kerbs, &self.bridges, &self.piers, self.near_mw, x, z, size, least,
        );
        col.g = under_the_sea(col.g, size);
        let next = self.cols.len() as u16;
        self.index[cell] = next;
        self.cols.push(col);
        &self.cols[next as usize]
    }
}

/// Separate small LRU pools for L0 (up to 4 desktop / 2 phone sectors) and coarse LODs (2 desktop / 1 phone)
/// so L1/L2 cascade builds never evict L0 partial columns while staying bounded on phone arenas (#2443).
struct PartialColsPool {
    clock: u64,
    l0_cap: usize,
    coarse_cap: usize,
    l0: Vec<PartialColsSlot>,
    coarse: Vec<PartialColsSlot>,
    quarters: Option<Box<[[Kind; 256]; 16]>>,
}

impl Default for PartialColsPool {
    fn default() -> Self {
        Self { clock: 0, l0_cap: 4, coarse_cap: 2, l0: Vec::new(), coarse: Vec::new(), quarters: None }
    }
}

impl PartialColsPool {
    fn slot_mut(&mut self, epoch: u32, low_x: i32, low_z: i32, lod: u32, origin: [i32; 3]) -> &mut PartialColsSlot {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        let (pool, cap) = if lod == 0 {
            (&mut self.l0, self.l0_cap)
        } else {
            (&mut self.coarse, self.coarse_cap)
        };
        if let Some(pos) = pool.iter().position(|s| {
            s.epoch == epoch && s.low_x == low_x && s.low_z == low_z && s.lod == lod && s.origin == origin
        }) {
            pool[pos].used = clock;
            return &mut pool[pos];
        }
        let pos = if pool.len() < cap {
            pool.push(PartialColsSlot::new());
            pool.len() - 1
        } else {
            pool.iter().enumerate().min_by_key(|(_, s)| s.used).map_or(0, |(i, _)| i)
        };
        let slot = &mut pool[pos];
        slot.reset_for(epoch, low_x, low_z, lod, origin);
        slot.used = clock;
        slot
    }

    fn clear(&mut self) {
        self.l0.clear();
        self.coarse.clear();
        self.quarters = None;
    }

    fn configure(&mut self, arena_words: usize) {
        self.clear();
        if arena_words > 0 && arena_words <= 32 << 20 {
            self.l0_cap = 2;
            self.coarse_cap = 1;
        } else {
            self.l0_cap = 4;
            self.coarse_cap = 2;
        }
    }
}

thread_local! {
    static PARTIAL_COLS: std::cell::RefCell<PartialColsPool> = Default::default();
}

pub(crate) fn configure_partial_cols(arena_words: usize) {
    PARTIAL_COLS.with_borrow_mut(|p| p.configure(arena_words));
}

pub(super) fn clear_partial_cols() {
    PARTIAL_COLS.with_borrow_mut(|p| p.clear());
}

/// Evaluates `kind_at` for a single pack-space cell `(px, py, pz)` using the shared L0 `PARTIAL_COLS` cache,
/// so vertical sweeps (`onBeforeBlast`, `canopyHits`) reuse columns across Y planes and seed `make_columns` (#2443).
pub(super) fn cached_l0_column_kind(packs: &[Pack], px: i32, py: i32, pz: i32, epoch: u32) -> (Kind, Option<SolidEntry>) {
    let origin = crate::world_source::origin().origin_cells;
    let [ox, _, oz] = origin;
    let local_x = px.wrapping_sub(ox);
    let local_z = pz.wrapping_sub(oz);
    let low_x = local_x & !63;
    let low_z = local_z & !63;
    let cx = (local_x as usize) & 63;
    let cz = (local_z as usize) & 63;
    let least = least_step(1);
    PARTIAL_COLS.with_borrow_mut(|pool| {
        let slot = pool.slot_mut(epoch, low_x, low_z, 0, origin);
        let oc = slot.get_or_build(packs, cx, cz, px, pz, 1, least);
        let mut c = oc.as_column(packs);
        if !oc.fixtures.is_empty() {
            c.fixtures = oc.fixtures.clone();
        }
        let solid = if c.hero_n == 0 {
            let max_fix = c.fixtures.iter().map(|f| f.high).max().unwrap_or(i32::MIN);
            let (base_ceil, col_top) = match c.what {
                What::Open => (c.fixtures.iter().map(|f| f.low).min().unwrap_or(i32::MAX), c.g + c.kerb),
                What::By(_, _, roof, _, Some(t)) => (i32::MIN, t.top().max(roof + 4).max(c.g + c.kerb)),
                What::In(_, _, RoofColumn { roof, .. }, _) | What::By(_, _, roof, ..) | What::Mass(roof, ..) => (i32::MIN, (roof + 4).max(c.g + c.kerb)),
                What::Crown { top, trunk, .. } => (i32::MIN, crown_top(top, trunk).max(c.g + c.kerb)),
                What::Palm(PalmColumn { top, .. }) => (i32::MIN, top.max(c.g + c.kerb)),
            };
            let (ceil, air_above) = if c.bridges.is_empty() {
                (base_ceil, col_top.max(max_fix))
            } else {
                (i32::MIN, col_top.max(max_fix).max(c.bridges.max_y(c.g)))
            };
            Some(SolidEntry { x: px, z: pz, epoch, top: c.g + c.kerb, g: c.g, ground: c.ground, ceil, air_above })
        } else {
            None
        };
        (kind_at(&c, px, py, pz, 1), solid)
    })
}

#[inline]
fn mark_brick_col(mask: &mut [u64; 4], cx: usize, cz: usize) {
    let col = (cz >> 2) * 16 + (cx >> 2);
    mask[col >> 6] |= 1u64 << (col & 63);
}

/// Looks up or builds the L0 `OwnedColumn` for pack-space `(px, pz)` in `PARTIAL_COLS`, so
/// `BayRegion::eval_column` and `make_columns` share evaluated columns across sectors (#2443).
pub(super) fn with_cached_l0_column<R>(
    packs: &[Pack],
    px: i32,
    pz: i32,
    epoch: u32,
    f: impl FnOnce(Column<'_>) -> R,
) -> R {
    let origin = crate::world_source::origin().origin_cells;
    let [ox, _, oz] = origin;
    let local_x = px.wrapping_sub(ox);
    let local_z = pz.wrapping_sub(oz);
    let low_x = local_x & !63;
    let low_z = local_z & !63;
    let cx = (local_x as usize) & 63;
    let cz = (local_z as usize) & 63;
    let least = least_step(1);
    PARTIAL_COLS.with_borrow_mut(|pool| {
        let slot = pool.slot_mut(epoch, low_x, low_z, 0, origin);
        let oc = slot.get_or_build(packs, cx, cz, px, pz, 1, least);
        let mut c = oc.as_column(packs);
        if !oc.fixtures.is_empty() {
            c.fixtures = oc.fixtures.clone();
        }
        f(c)
    })
}

/// Evaluates only the `(cx, cz)` columns marked in `cols_mask` (zeroing those columns in `s.cells` first)
/// with bit-exact parity to [`make`] (base + fine grading), reusing per-column `OwnedColumn` evaluations
/// across vertically stacked sectors `(sx, sy, sz)`. Returns `Some(col_coarse_diff)` on success where bit
/// `bz * 16 + bx` marks brick columns whose non-`FINE` coarse cells could differ from `bay::kind_single`
/// (`quarter_whole` or skipped thin cables) (#2443).
pub(crate) fn make_columns(s: &mut Scratch, cols_mask: &[u64; SIDE]) -> Option<[u64; 4]> {
    let mut cz_min = SIDE;
    let mut cz_max = 0usize;
    let mut any = false;
    for (cz, &row) in cols_mask.iter().enumerate() {
        if row == 0 {
            continue;
        }
        any = true;
        cz_min = cz_min.min(cz);
        cz_max = cz_max.max(cz);
    }
    if !any {
        return Some([0; 4]);
    }
    let (k, size) = (s.lod, 1i32 << s.lod);
    let side = SIDE as i32;
    let half = size / 2;
    let epoch = STATE.with(|st| st.pack_gen.get());
    let origin = crate::world_source::origin().origin_cells;
    let [ox, oy, oz] = origin;
    let least = least_step(size);
    let low_y = (s.low[1] << k) + oy;
    let fine_l0 = s.finer && s.fine_detail && k == 0;
    let graded_lod = s.finer && s.fine_detail && k > 0 && size <= GRADED_MOST;
    let fine_cables = s.finer && s.fine_detail && k <= 2;
    let skip_cables = fine_cables || k > 0;
    let landmark_quarters = s.finer && s.fine_detail && size <= landmarks::REALM_MOST;
    let plain_walls = k == 0 && STATE.with(|st| st.rules.borrow().wall_overrides.is_empty());
    let mut cables = Vec::new();
    let mut tunnel_road = Vec::new();
    let mut tunnel_curbs = Vec::new();
    let mut quarter_blocks: Vec<(u32, [Kind; 64])> = Vec::new();
    let mut quarter_whole = Vec::new();
    let mut quarter_some: Vec<(u32, Vec<u16>, bool)> = Vec::new();
    let mut quarter_coats: Vec<(usize, u16)> = Vec::new();
    let mut quarter_near = Vec::new();
    let mut fine_indices: Vec<(i32, i32)> = Vec::new();
    let mut hero_layers = Vec::new();
    let mut col_has_fine = [0u64; 4];

    PARTIAL_COLS.with_borrow_mut(|pool| {
        let mut quarters = pool.quarters.take();
        let cache = pool.slot_mut(epoch, s.low[0], s.low[2], k, origin);
        let sector_tunnel = cache.sector_tunnel;
        let has_heroes = !cache.sector_heroes.is_empty();
        STATE.with(|st| state_with_ref(&st.packs, |packs| {
            for cz in cz_min..=cz_max {
                let mut row = cols_mask[cz];
                if row == 0 {
                    continue;
                }
                let z = ((s.low[2] + cz as i32) << k) + half + oz;
                while row != 0 {
                    let cx = row.trailing_zeros() as usize;
                    row &= row - 1;
                    let icx = cx as i32;
                    let icz = cz as i32;
                    for cy in 0..SIDE {
                        s.cells[at(cx, cy, cz)] = 0;
                    }
                    let x = ((s.low[0] + icx) << k) + half + ox;
                    let oc = cache.get_or_build(packs, cx, cz, x, z, size, least);
                    let has_fixtures = !oc.fixtures.is_empty();
                    if fine_l0 && sector_tunnel {
                        let oc_gf = oc.road_top4.map(|t4| (t4 - oc.kerb * 4) as f32 * 0.25 - 1.0).unwrap_or(oc.g as f32);
                        STATE.with(|st| {
                            let t = st.tunnels.borrow();
                            t.fine_rows(x, z, low_y, oc_gf, &mut tunnel_road);
                            t.rail_rows(x, z, low_y, &mut tunnel_curbs);
                        });
                    }
                    if fine_cables && has_fixtures {
                        let mut any_cable = false;
                        for fixture in &oc.fixtures {
                            if fixture.rod[6] <= 3 {
                                any_cable = true;
                                fixture.cable_rows_lod(s.low[0] + icx, s.low[2] + icz, s.low[1], k, origin, &mut cables);
                            }
                        }
                        if any_cable {
                            mark_brick_col(&mut col_has_fine, cx, cz);
                        }
                    }
                    let has_solid_fixture = if skip_cables {
                        oc.fixtures.iter().any(|f| f.rod[6] > 3)
                    } else {
                        has_fixtures
                    };
                    let mut cy_start = 0i32;
                    let mut done_col = false;
                    if oc.hero_n == 0 && !sector_tunnel {
                        let open = matches!(oc.what, OwnedWhat::Open) && !has_solid_fixture && oc.bridges.is_empty();
                        let top = if open && size == 1 { oc.g + oc.kerb } else { oc.g };
                        let min_mid = low_y + half;
                        if min_mid <= top {
                            cy_start = (((top - min_mid) >> k) + 1).clamp(0, side);
                            let mut beds = crate::subsurface::Beds::new(x, z, oc.g, oc.ground, size);
                            for cy in 0..cy_start {
                                let v = beds.at(min_mid + (cy << k));
                                if v != 0 {
                                    s.cells[at(cx, cy as usize, cz)] = v;
                                }
                            }
                        }
                        if open || cy_start == side {
                            done_col = true;
                        }
                    }
                    if !done_col {
                        let cy_end = if oc.hero_n == 0 && !has_solid_fixture && !sector_tunnel {
                            let mut max_mid = match oc.what {
                                OwnedWhat::Open => if size == 1 { oc.g + oc.kerb } else { oc.g },
                                OwnedWhat::In(_, _, _, RoofColumn { roof, .. }, _) | OwnedWhat::Mass(roof, _, _) => roof.max(oc.g),
                                OwnedWhat::By(_, _, _, roof, _, tree) => tree.map_or(roof + 3, |t| t.top().max(roof + 3)).max(oc.g + oc.kerb),
                                OwnedWhat::Crown { top, trunk, .. } => crown_top(top, trunk).max(oc.g + oc.kerb),
                                OwnedWhat::Palm(PalmColumn { top, .. }) => top.max(oc.g + oc.kerb),
                            };
                            if !oc.bridges.is_empty() {
                                max_mid = max_mid.max(oc.bridges.max_y(oc.g));
                            }
                            let min_mid = low_y + half;
                            if min_mid > max_mid {
                                0
                            } else {
                                (((max_mid - min_mid) >> k) + 1).min(side)
                            }
                        } else {
                            side
                        };
                        if cy_start < cy_end {
                            if plain_walls && oc.hero_n == 0 && !has_solid_fixture && oc.bridges.is_empty() && !sector_tunnel
                                && let OwnedWhat::In(pi, bi, p, RoofColumn { roof, wall_top, step_far, .. }, false) = oc.what
                                && p.far >= 12.0 && p.shop.is_none() && step_far >= 3.0
                            {
                                let b = &packs[pi].buildings[bi];
                                if b.form.is_none() && !(2..=3).contains(&b.special) {
                                    let end = cy_end.min(roof - low_y).min(wall_top - low_y + 1);
                                    for cy in cy_start..end {
                                        s.cells[at(cx, cy as usize, cz)] = wall_at(b, low_y + cy - oc.g);
                                    }
                                    cy_start = cy_start.max(end);
                                }
                            }
                            if cy_start < cy_end {
                                let mut c = oc.as_column(packs);
                                if has_solid_fixture {
                                    if skip_cables {
                                        c.fixtures.extend(oc.fixtures.iter().copied().filter(|f| f.rod[6] > 3));
                                    } else {
                                        c.fixtures.extend_from_slice(&oc.fixtures);
                                    }
                                }
                                let mut hero_made = [0; SIDE];
                                let hero_air = if c.hero_n == 0 { 0 } else {
                                    heroes_column(&c, low_y, k as i32, cy_start as usize..cy_end as usize, &mut hero_layers, &mut hero_made)
                                };
                                for cy in cy_start..cy_end {
                                    let y = low_y + (cy << k);
                                    let tunnel = if sector_tunnel { tunnel_at(&c, x, y, z, size) } else { None };
                                    let v = tunnel.or_else(|| ground_kind(&c, x, y, z, size)).unwrap_or_else(|| {
                                        let made = hero_made[cy as usize];
                                        if made != 0 || hero_air >> cy & 1 != 0 { made } else { kind_past_heroes(&c, x, y, z, size) }
                                    });
                                    if v != 0 {
                                        s.cells[at(cx, cy as usize, cz)] = v;
                                    }
                                }
                                if landmark_quarters
                                    && has_heroes
                                    && !sector_tunnel
                                    && c.hero_n != 0
                                {
                                    let qw0 = quarter_whole.len();
                                    let col_q_start = quarter_blocks.len();
                                    for (h, u, w) in c.heroes[..c.hero_n as usize].iter().flatten() {
                                        let foot = ((low_y - h.at[1]) as f32 * 0.1, (low_y - c.g) as f32 * 0.1);
                                        let width = size as f32 * 0.1;
                                        let which = quarter_some.iter().position(|(sort, ..)| *sort == h.sort).unwrap_or_else(|| {
                                            let half_s = SIDE as f32 * 0.5;
                                            let (dx, dz) = ((half_s - icx as f32 - 0.5) * width, (half_s - icz as f32 - 0.5) * width);
                                            let mid = (*u + dx * h.along[0] + dz * h.along[1], *w + dz * h.along[0] - dx * h.along[1]);
                                            let mut some = Vec::new();
                                            landmarks::quartered_within(h.sort, mid, h.along, half_s * width * std::f32::consts::SQRT_2, [foot.0, foot.0 + SIDE as f32 * width], width, &mut some);
                                            quarter_some.push((h.sort, some, landmarks::is_coated(h.sort)));
                                            quarter_some.len() - 1
                                        });
                                        let Some((_, some, coated)) = quarter_some.get(which) else { continue };
                                        let mut coats = None;
                                        let mut coat = |cy: usize| coats.get_or_insert_with(|| landmarks::coats(h.sort, (*u, *w), h.along, width, foot.0))[cy];
                                        if *coated {
                                            let rows = cy_start.max(0) as usize..cy_end.max(0) as usize;
                                            quarter_coats.extend(rows.filter(|&cy| is_pane(hero_made[cy])).map(|cy| (at(cx as usize, cy, cz as usize), coat(cy))));
                                        }
                                        if some.is_empty() { continue }
                                        let qbuf = quarters.get_or_insert_with(|| Box::new([[0; 256]; 16]));
                                        let held = landmarks::quarters(h.sort, some, (*u, *w), h.along, width, foot, &mut quarter_near, qbuf);
                                        for cy in (cy_start.max(0) as usize..cy_end.max(0) as usize).filter(|cy| held >> cy & 1 != 0) {
                                            let i = at(cx, cy, cz);
                                            if s.cells[i] != hero_made[cy] || ground_kind(&c, x, low_y + ((cy as i32) << k), z, size).is_some() {
                                                continue;
                                            }
                                            if *coated && glazed(qbuf, cy) {
                                                quarter_coats.push((i, coat(cy)));
                                            }
                                            push_quarter_cell(qbuf, cy, i, s.cells[i], col_q_start, &mut quarter_blocks, &mut quarter_whole);
                                        }
                                    }
                                    if quarter_whole.len() != qw0 {
                                        mark_brick_col(&mut col_has_fine, cx, cz);
                                    }
                                }
                            }
                        }
                    }
                    if fine_l0 || graded_lod {
                        fine_indices.push((icx, icz));
                    }
                }
            }
        }));
        let mut ok = true;
        if !quarter_blocks.is_empty() {
            if !s.sector_quarter_blocks(&quarter_blocks) {
                ok = false;
            } else {
                for (i, kind) in quarter_whole {
                    s.cells[i] = kind;
                }
            }
        } else if !quarter_whole.is_empty() {
            for (i, kind) in quarter_whole {
                s.cells[i] = kind;
            }
        }
        if ok {
            for (i, coat) in quarter_coats.into_iter().filter(|c| c.1 != 0) {
                s.glaze(i, coat);
            }
            if origin != [0, 0, 0] {
                for r in &mut tunnel_road {
                    r.x0 -= ox << 2;
                    r.x1 -= ox << 2;
                    r.y -= oy << 2;
                    r.z -= oz << 2;
                }
                for r in &mut tunnel_curbs {
                    r.x0 -= ox << 3;
                    r.x1 -= ox << 3;
                    r.y -= oy << 3;
                    r.z -= oz << 3;
                }
            }
            if !tunnel_road.is_empty() { s.fine_runs(&tunnel_road, 2); }
            if !tunnel_curbs.is_empty() { s.fine_runs(&tunnel_curbs, 3); }
            if !cables.is_empty() { s.sector_fine_runs(&cables, if k == 0 { 2 } else { 3 }); }

            if !fine_indices.is_empty() {
                let grade_low_y = s.low[1] + (oy >> k);
                let mut slabs = Vec::new();
                let mut curbs = Vec::new();
                let mut graded_rows = Vec::new();
                STATE.with(|st| state_with_ref(&st.packs, |packs| {
                    for &(cx, cz) in &fine_indices {
                        let ucx = cx as usize;
                        let ucz = cz as usize;
                        let idx = cache.index[ucz * SIDE + ucx];
                        if idx == u16::MAX { continue; }
                        let oc = &cache.cols[idx as usize];
                        let x = ((s.low[0] + cx) << k) + half + ox;
                        let z = ((s.low[2] + cz) << k) + half + oz;
                        let has_fixtures = !oc.fixtures.is_empty();
                        if fine_l0 {
                            let on_tunnel_surf = sector_tunnel && STATE.with(|st| st.tunnels.borrow().on_surface(x, z));
                            let mut curb_outcome = CurbOutcome::None;
                            if !on_tunnel_surf {
                                if let Some(curb) = oc.curb {
                                    let mut c = oc.as_column(packs);
                                    if has_fixtures { c.fixtures = oc.fixtures.clone(); }
                                    curb_outcome = curb_rows(&c, curb, &cache.kerbs, packs, x, z, grade_low_y, None, &mut curbs);
                                }
                                if curb_outcome == CurbOutcome::None
                                    && let Some(top4) = oc.road_top4
                                {
                                    let y = top4.div_euclid(4);
                                    let fill = top4.rem_euclid(4);
                                    if fill != 0
                                        && y >= grade_low_y
                                        && y < grade_low_y + side
                                        && !oc.fixtures.iter().any(|f| f.low <= y && y <= f.high)
                                    {
                                        let mut hero_blocks = false;
                                        for slot in 0..oc.hero_n as usize {
                                            if let Some((h, u, w)) = oc.heroes[slot]
                                                && landmarks::surface_at(h.sort, u, w).is_some()
                                            {
                                                hero_blocks = true;
                                                break;
                                            }
                                        }
                                        if !hero_blocks {
                                            let ly = (y - grade_low_y) as usize;
                                            let cell_idx = at(ucx, ly, ucz);
                                            let live = s.cells[cell_idx];
                                            let base_y = oc.g + oc.kerb;
                                            let emit = if y <= base_y {
                                                if live != oc.ground {
                                                    false
                                                } else if ly + 1 < SIDE {
                                                    s.cells[at(ucx, ly + 1, ucz)] == 0
                                                } else if matches!(oc.what, OwnedWhat::Open)
                                                    && oc.hero_n == 0
                                                    && !has_fixtures
                                                    && oc.bridges.is_empty()
                                                    && !sector_tunnel
                                                {
                                                    true
                                                } else {
                                                    let mut c = oc.as_column(packs);
                                                    if has_fixtures { c.fixtures = oc.fixtures.clone(); }
                                                    kind_at(&c, x, y + 1, z, 1) == 0
                                                }
                                            } else {
                                                live == 0
                                            };
                                            if emit {
                                                slabs.push(crate::scratch::FineSlab {
                                                    cell: cell_idx as u32,
                                                    fill: fill as u8,
                                                    kind: oc.ground,
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                            if oc.bridges.has_deck() {
                                bridges::grade_slabs_live(&oc.bridges, oc.g, ucx, ucz, grade_low_y, &s.cells, false, None, false, &mut slabs);
                            }
                        }
                        if graded_lod
                            && let Some(graded) = oc.graded
                        {
                            let c = oc.as_column(packs);
                            coarse_grade_rows(&c, &oc.fixtures, graded, x, z, size, s.low[0] + cx, s.low[2] + cz, grade_low_y, None, &mut graded_rows);
                        }
                    }
                }));
                if origin != [0, 0, 0] {
                    for r in &mut curbs {
                        r.x0 -= ox << 3;
                        r.x1 -= ox << 3;
                        r.y -= oy << 3;
                        r.z -= oz << 3;
                    }
                    if oy != 0 {
                        let y_shift = (oy >> k) * 4;
                        for r in &mut graded_rows {
                            r.y -= y_shift;
                        }
                    }
                }
                if !slabs.is_empty() { s.fine_slabs(&slabs); }
                if !curbs.is_empty() { s.fine_runs(&curbs, 3); }
                if !graded_rows.is_empty() { s.sector_fine_runs(&graded_rows, 2); }
            }
        }
        pool.quarters = quarters;
        ok.then_some(col_has_fine)
    })
}
