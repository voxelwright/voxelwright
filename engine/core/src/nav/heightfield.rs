//! Multi-layer 16×16 voxel heightfield extraction for a 6.4 m × 6.4 m nav tile (#164).
//!
//! Each tile aligns 1-to-1 in XZ with one 64×64 fine-cell sector column (`TILE_CELLS = 64`).
//! At `NAV_STEP = 4` (40 cm), each tile holds `16 × 16 = 256` walkable columns, each with
//! zero or more stacked [`NavSpan`] layers (supporting bridges, underpasses, multi-storey
//! interiors, roofs, freshly blasted craters, and player-built voxel bridges).

use crate::bodies::Ground;
use crate::city;
use crate::kinds::{WATER, gives_way, material, rubble};

/// A cell as someone on foot meets it: leaves give way (kinds.rs `gives_way`, #1447), so to the scan they are air.
/// A hedge on a pavement is room to wade through over the pavement, and a crown is no floor to stand on.
#[inline]
pub(crate) fn walked(k: Kind) -> Kind {
    if gives_way(material(k)) > 0.0 { 0 } else { k }
}
use crate::support::Region;
use crate::tree::Kind;

/// Fine cells (10 cm each) along one side of a nav tile: 64 cells = 6.4 m.
pub const TILE_CELLS: i32 = 64;
/// Fine cells between adjacent nav columns: 4 cells = 40 cm.
pub const NAV_STEP: i32 = 4;
/// Walkable nav columns per side of a tile: 64 / 4 = 16.
pub const TILE_COLS: usize = (TILE_CELLS / NAV_STEP) as usize;
/// Total walkable nav columns per tile: 16 * 16 = 256.
pub const TILE_COL_COUNT: usize = TILE_COLS * TILE_COLS;

/// Minimum vertical air clearance above a walkable floor cell (18 cells = 1.8 m).
pub const AGENT_TALL: i32 = 18;
/// Maximum height change for ordinary walking (<= 2 cells = 20 cm).
pub const STEP_MAX: i32 = 2;
/// Maximum step-up for vaulting with hands (3..=10 cells = 0.3..1.0 m, matching `about.ts` `HANDS`).
pub const VAULT_MAX: i32 = 10;
/// Maximum safe drop-down (3..=30 cells = 0.3..3.0 m, matching `about.ts`).
pub const DROP_MAX: i32 = 30;
/// Maximum climbable vertical rise for climbing-capable agents (11..=64 cells = 1.1..6.4 m).
pub const CLIMB_MAX: i32 = 64;

/// Cardinal directions for intra-tile and border transitions.
pub const DIR_POS_X: u8 = 0;
pub const DIR_NEG_X: u8 = 1;
pub const DIR_POS_Z: u8 = 2;
pub const DIR_NEG_Z: u8 = 3;

pub const DIR_OFFSETS: [(i32, i32); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];

#[inline]
pub const fn opposite_dir(dir: u8) -> u8 {
    dir ^ 1
}

/// Movement transition class encoded into path waypoints and portal edges.
pub const MOVE_WALK: u8 = 0;
pub const MOVE_VAULT: u8 = 1;
pub const MOVE_DROP: u8 = 2;
pub const MOVE_CLIMB: u8 = 3;
pub const MOVE_NONE: u8 = 255;

/// Pathfinding capability bitflags for `nav_find_path`.
/// When `flags == 0`, standard pedestrian navigation (`NAV_ALLOW_VAULT | NAV_ALLOW_DROP`) is used.
pub const NAV_ALLOW_VAULT: u32 = 1 << 0;
pub const NAV_ALLOW_DROP: u32 = 1 << 1;
pub const NAV_ALLOW_CLIMB: u32 = 1 << 2;
pub const NAV_WALK_ONLY: u32 = 1 << 3;

/// Span metadata flags.
pub const SPAN_RUBBLE: u8 = 1 << 0;

/// Returns whether a transition of `move_kind` is permitted under `flags`.
#[inline]
pub const fn move_allowed(move_kind: u8, flags: u32) -> bool {
    if move_kind == MOVE_WALK {
        return true;
    }
    if flags & NAV_WALK_ONLY != 0 {
        return false;
    }
    let effective = if flags == 0 {
        NAV_ALLOW_VAULT | NAV_ALLOW_DROP
    } else {
        flags
    };
    match move_kind {
        MOVE_VAULT => effective & NAV_ALLOW_VAULT != 0,
        MOVE_DROP => effective & NAV_ALLOW_DROP != 0,
        MOVE_CLIMB => effective & NAV_ALLOW_CLIMB != 0,
        _ => false,
    }
}

/// Converts a world fine-cell coordinate to its nav tile coordinate.
#[inline]
pub const fn world_to_tile(v: i32) -> i32 {
    v.div_euclid(TILE_CELLS)
}

/// Converts a world fine-cell coordinate to its local column index `0..TILE_COLS`.
#[inline]
pub const fn world_to_col(v: i32) -> usize {
    (v.rem_euclid(TILE_CELLS) / NAV_STEP) as usize
}

/// World fine-cell center coordinate for column `c` (`0..TILE_COLS`) of tile `t`.
#[inline]
pub const fn col_center(t: i32, c: usize) -> i32 {
    t * TILE_CELLS + (c as i32) * NAV_STEP + (NAV_STEP / 2)
}

/// Column index `0..256` from `(cx, cz)`.
#[inline]
pub const fn col_index(cx: usize, cz: usize) -> usize {
    cz * TILE_COLS + cx
}

/// One walkable surface layer in a tile column.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NavSpan {
    /// Foot elevation (first air cell directly above solid floor cell `y - 1`).
    pub y: i32,
    /// Vertical air clearance above `y` in fine cells (`>= AGENT_TALL`, `u16::MAX` for open sky).
    pub clearance: u16,
    /// Floor material (low 4 bits of `Kind`).
    pub material: u8,
    /// Span flags (`SPAN_RUBBLE`, etc.).
    pub flags: u8,
    /// Connected walkable region ID inside this tile (`u16::MAX` if unassigned).
    pub region: u16,
    /// Start index into `NavTile::edges`.
    pub edge_start: u16,
    /// Number of outgoing intra-tile edges in `NavTile::edges`.
    pub edge_count: u8,
    /// Column index (`cz * 16 + cx`) that owns this span.
    pub col: u8,
}

/// Directed walkable transition between two spans inside the same tile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpanEdge {
    pub to_span: u16,
    pub dir: u8,
    pub move_kind: u8,
}

/// Abstract voxel world query source used by heightfield extraction.
/// Implemented directly for live `bodies::Ground` and synthetic unit-test worlds.
pub trait VoxelSource {
    /// Returns the `Kind` of fine cell `(x, y, z)` (`0` for air).
    fn kind(&mut self, x: i32, y: i32, z: i32) -> Kind;
    /// Optional bulk snapshot of `[tx*64..(tx+1)*64) × [y_lo..y_hi) × [tz*64..(tz+1)*64)` so
    /// tile extraction and intra-tile wall checks run directly over a flat slice with zero
    /// per-cell HashMap lookups or `Sector::Bits` rebuilds.
    fn tile_region(&mut self, _tx: i32, _tz: i32, _y_lo: i32, _y_hi: i32) -> Option<Region> {
        None
    }
    /// Optional slab `[y0..y1)` of the tile's box, inside one sector, so a sliced bake gathers an edited tile's cells a
    /// sector at a time (#974). `None` means the source only gives whole boxes (`tile_region`).
    fn tile_region_slab(&mut self, _tx: i32, _tz: i32, _y0: i32, _y1: i32) -> Option<Region> {
        None
    }
    /// Optional fill of one slab, reusing `buf`'s backing allocation across edited nav tiles.
    /// Returns `true` with the slab in `region` when filled.
    #[allow(clippy::too_many_arguments)]
    fn tile_region_slab_into(
        &mut self,
        _tx: i32,
        _tz: i32,
        _y0: i32,
        _y1: i32,
        _low: [i32; 3],
        _size: [usize; 3],
        _region: &mut Option<Region>,
        _buf: &mut Vec<Kind>,
    ) -> bool {
        false
    }
    /// Whether an edit reaches tile `(tx, tz)`'s column, so reading its cells may have the world make whole sectors.
    fn tile_edited(&mut self, _tx: i32, _tz: i32) -> bool {
        false
    }
    /// Optional row-sliced direct extractor for unedited Bay tiles (`cz` in `row_start..row_end`):
    /// returns `true` when this source supports fast Bay extraction and appended rows into `raw_spans`/`col_counts` (#2855).
    #[allow(clippy::too_many_arguments)]
    fn fast_bay_spans_rows(
        &mut self,
        _tx: i32,
        _tz: i32,
        _y_lo: i32,
        _y_hi: i32,
        _min_foot: i32,
        _row_start: usize,
        _row_end: usize,
        _raw_spans: &mut Vec<NavSpan>,
        _col_counts: &mut [u8; TILE_COL_COUNT],
    ) -> bool {
        false
    }
    /// Optional direct 256-column extractor for unedited Bay tiles (avoids building 3–4 full 64³ sectors
    /// and evicting `Ground::kept` just to sample 16×16 nav columns).
    fn fast_bay_spans(
        &mut self,
        _tx: i32,
        _tz: i32,
        _y_lo: i32,
        _y_hi: i32,
        _min_foot: i32,
    ) -> Option<(Vec<NavSpan>, [u8; TILE_COL_COUNT])> {
        None
    }
    /// Returns inclusive-low, exclusive-high vertical scan range `(y_lo, y_hi)` for tile `(tx, tz)`,
    /// expanding for any recorded edit vertical range `edit_y`.
    fn tile_y_bounds(&mut self, tx: i32, tz: i32, edit_y: Option<(i32, i32)>) -> (i32, i32);
    /// Lowest foot elevation considered dry (default `0`, since `y < 0` is submerged in `city::SEA`).
    fn min_foot_y(&self) -> i32 {
        0
    }
}

impl VoxelSource for Ground {
    #[inline]
    fn kind(&mut self, x: i32, y: i32, z: i32) -> Kind {
        Ground::kind(self, x, y, z)
    }

    fn tile_region(&mut self, tx: i32, tz: i32, y_lo: i32, y_hi: i32) -> Option<Region> {
        let h = (y_hi - y_lo).max(1) as usize;
        Some(self.region(
            [tx * TILE_CELLS, y_lo, tz * TILE_CELLS],
            [TILE_CELLS as usize, h, TILE_CELLS as usize],
        ))
    }

    fn tile_edited(&mut self, tx: i32, tz: i32) -> bool {
        self.has_edit_in_box([tx * TILE_CELLS, i32::MIN / 2, tz * TILE_CELLS], [(tx + 1) * TILE_CELLS, i32::MAX / 2, (tz + 1) * TILE_CELLS])
    }

    fn tile_region_slab(&mut self, tx: i32, tz: i32, y0: i32, y1: i32) -> Option<Region> {
        let h = (y1 - y0).max(1) as usize;
        Some(self.region([tx * TILE_CELLS, y0, tz * TILE_CELLS], [TILE_CELLS as usize, h, TILE_CELLS as usize]))
    }

    fn tile_region_slab_into(
        &mut self,
        tx: i32,
        tz: i32,
        y0: i32,
        _y1: i32,
        low: [i32; 3],
        size: [usize; 3],
        region: &mut Option<Region>,
        buf: &mut Vec<Kind>,
    ) -> bool {
        let reg = region.get_or_insert_with(|| {
            let need = size[0] * size[1] * size[2];
            let mut cells = std::mem::take(buf);
            cells.clear();
            if cells.capacity() < need {
                cells.reserve_exact(need);
            }
            cells.resize(need, 0);
            Region { low, size, cells }
        });
        self.region_slab_into(tx, y0.div_euclid(TILE_CELLS), tz, reg);
        true
    }

    fn fast_bay_spans_rows(
        &mut self,
        tx: i32,
        tz: i32,
        y_lo: i32,
        y_hi: i32,
        min_foot: i32,
        row_start: usize,
        row_end: usize,
        raw_spans: &mut Vec<NavSpan>,
        col_counts: &mut [u8; TILE_COL_COUNT],
    ) -> bool {
        if !crate::bay::on() {
            return false;
        }
        let lo = [tx * TILE_CELLS, (y_lo - 64).min(min_foot - 1), tz * TILE_CELLS];
        let hi = [(tx + 1) * TILE_CELLS, y_hi + AGENT_TALL + 2, (tz + 1) * TILE_CELLS];
        if self.has_edit_in_box(lo, hi) {
            return false;
        }
        crate::bay::extract_nav_spans_rows(tx, tz, y_lo, y_hi, min_foot, row_start, row_end, raw_spans, col_counts);
        true
    }

    fn fast_bay_spans(
        &mut self,
        tx: i32,
        tz: i32,
        y_lo: i32,
        y_hi: i32,
        min_foot: i32,
    ) -> Option<(Vec<NavSpan>, [u8; TILE_COL_COUNT])> {
        if !crate::bay::on() {
            return None;
        }
        let lo = [tx * TILE_CELLS, (y_lo - 64).min(min_foot - 1), tz * TILE_CELLS];
        let hi = [(tx + 1) * TILE_CELLS, y_hi + AGENT_TALL + 2, (tz + 1) * TILE_CELLS];
        if self.has_edit_in_box(lo, hi) {
            return None;
        }
        Some(crate::bay::extract_nav_spans(tx, tz, y_lo, y_hi, min_foot))
    }

    fn tile_y_bounds(&mut self, tx: i32, tz: i32, edit_y: Option<(i32, i32)>) -> (i32, i32) {
        let x0 = tx * TILE_CELLS;
        let z0 = tz * TILE_CELLS;
        let mut g_min = i32::MAX;
        let mut g_max = i32::MIN;
        // Sample 3×3 points across the 6.4 m tile to bound baseline terrain elevation quickly.
        // Use terrain ground elevation (`city::ground`), NOT `city::footing` which returns 120-326 m
        // skyscraper rooftops in Bay packs and would blow up `tile_region` to 10-27 MiB per edited nav tile (#544).
        let bay_on = crate::bay::on();
        for iz in 0..3 {
            let wz = z0 + iz * 30 + 2;
            for ix in 0..3 {
                let wx = x0 + ix * 30 + 2;
                let g = city::ground(wx, wz) + 1;
                g_min = g_min.min(g);
                let mut f = g;
                if bay_on {
                    let by = crate::world_source::VoxelWorldSource::bridge_y(
                        &crate::world_source::StreamedPackSource,
                        wx,
                        wz,
                        1,
                    );
                    if by != i32::MIN && by <= g + 180 {
                        f = f.max(by);
                    }
                }
                g_max = g_max.max(f);
            }
        }
        let (sy_lo, sy_hi) = city::span(tx, tz, 0);
        let mut y_lo = (g_min - 14).max(sy_lo * TILE_CELLS).max(-1);
        // Cap untouched tall blocks to 12.8 m above local ground (covers all 2–4 storey houses,
        // roofs, and overpasses), and bound edit expansion to walkable pedestrian elevation (+16 m /
        // -9.6 m craters) so high-altitude skyscraper blasts never force scanning 9–30 vertical sectors.
        let span_hi = (sy_hi + 1) * TILE_CELLS + AGENT_TALL;
        let walk_hi = g_max + 160 + AGENT_TALL;
        let mut y_hi = span_hi.min(g_max + 128 + AGENT_TALL);
        if let Some((ey0, ey1)) = [edit_y, self.column_edit_y(tx, tz)].into_iter().flatten()
            .reduce(|(lo, hi), (y0, y1)| (lo.min(y0), hi.max(y1)))
        {
            y_lo = y_lo.min(ey0.saturating_sub(4)).max(g_min - 96).max(-1);
            y_hi = y_hi.max(ey1.saturating_add(AGENT_TALL + 4).min(walk_hi));
        }
        // Hard vertical span cap (32 m -> at most 2.5 MiB Region) even across steep cliffs or elevated viaducts (#544).
        y_hi = y_hi.min(y_lo + 320);
        if y_hi < y_lo + AGENT_TALL + 4 {
            y_hi = y_lo + AGENT_TALL + 4;
        }
        (y_lo, y_hi)
    }
}

/// Reusable column scanner state for layer-major extraction.
#[derive(Clone, Copy)]
struct ColScan {
    has_floor: bool,
    emitted: bool,
    floor_y: i32,
    floor_mat: u8,
    floor_flags: u8,
    air_run: u16,
    last_span: u16,
}

impl ColScan {
    const EMPTY: Self = Self {
        has_floor: false,
        emitted: false,
        floor_y: 0,
        floor_mat: 0,
        floor_flags: 0,
        air_run: 0,
        last_span: u16::MAX,
    };
}

/// Extracted multi-layer heightfield for one tile (before region & portal attachment).
pub struct RawHeightfield {
    pub tx: i32,
    pub tz: i32,
    /// `(start_index, count)` into `spans` for each column `cz * 16 + cx`.
    pub col_spans: [(u16, u8); TILE_COL_COUNT],
    pub spans: Vec<NavSpan>,
    pub edges: Vec<SpanEdge>,
}

/// Classifies a vertical transition `dy = y_to - y_from` and checks headroom overlap & thin intermediate walls.
///
/// `(wx_a, wz_a)` and `(wx_b, wz_b)` must be adjacent nav column centers (4 cells apart along X or Z).
/// Returns `(move_ab, move_ba)` so a single intermediate wall probe validates both directions.
#[inline]
pub fn classify_transition<S: VoxelSource>(
    src: &mut S,
    wx_a: i32,
    wz_a: i32,
    span_a: &NavSpan,
    wx_b: i32,
    wz_b: i32,
    span_b: &NavSpan,
) -> (u8, u8) {
    classify_transition_with(
        |x, y, z| src.kind(x, y, z) != 0,
        wx_a,
        wz_a,
        span_a,
        wx_b,
        wz_b,
        span_b,
    )
}

/// Dense vertical barrier probe over every cell from `y_hi + 3` through `y_hi + AGENT_TALL - 1`:
/// - `y_hi + 11..=y_hi + AGENT_TALL - 1` -> `3` (head/torso wall -> `MOVE_NONE`)
/// - `y_hi + 7..=y_hi + 10` -> `2` (waist bar -> `MOVE_VAULT`)
/// - `y_hi + 3..=y_hi + 6` -> `1` (knee bar -> `MOVE_VAULT`)
#[inline]
pub(crate) fn probe_barrier_dense(mut is_solid: impl FnMut(i32) -> bool, y_hi: i32) -> u8 {
    for dy in 11..AGENT_TALL {
        if is_solid(y_hi + dy) {
            return 3;
        }
    }
    for dy in 7..=10 {
        if is_solid(y_hi + dy) {
            return 2;
        }
    }
    for dy in 3..=6 {
        if is_solid(y_hi + dy) {
            return 1;
        }
    }
    0
}

#[inline]
fn classify_transition_with(
    mut is_solid: impl FnMut(i32, i32, i32) -> bool,
    wx_a: i32,
    wz_a: i32,
    span_a: &NavSpan,
    wx_b: i32,
    wz_b: i32,
    span_b: &NavSpan,
) -> (u8, u8) {
    classify_transition_barrier(
        |mx, mz, y_hi| probe_barrier_dense(|wy| is_solid(mx, wy, mz), y_hi),
        wx_a,
        wz_a,
        span_a,
        wx_b,
        wz_b,
        span_b,
    )
}

#[inline]
fn classify_transition_barrier(
    mut barrier_at: impl FnMut(i32, i32, i32) -> u8,
    wx_a: i32,
    wz_a: i32,
    span_a: &NavSpan,
    wx_b: i32,
    wz_b: i32,
    span_b: &NavSpan,
) -> (u8, u8) {
    let step_x = (wx_b - wx_a).signum();
    let step_z = (wz_b - wz_a).signum();
    classify_transition_gap(
        |y_hi| {
            let mut max_b = 0u8;
            for s in 1..NAV_STEP {
                let mx = wx_a + step_x * s;
                let mz = wz_a + step_z * s;
                let b = barrier_at(mx, mz, y_hi);
                if b == 3 {
                    return 3;
                }
                if b > max_b {
                    max_b = b;
                }
            }
            max_b
        },
        span_a,
        span_b,
    )
}

#[inline]
fn classify_transition_gap(
    mut gap_barrier: impl FnMut(i32) -> u8,
    span_a: &NavSpan,
    span_b: &NavSpan,
) -> (u8, u8) {
    let dy = span_b.y - span_a.y;
    let mut ab = classify_dy(dy);
    let mut ba = classify_dy(-dy);
    if ab == MOVE_NONE && ba == MOVE_NONE {
        return (MOVE_NONE, MOVE_NONE);
    }

    let ceil_a = span_a.y.saturating_add(span_a.clearance as i32);
    let ceil_b = span_b.y.saturating_add(span_b.clearance as i32);
    let y_hi = span_a.y.max(span_b.y);

    // Headroom check: moving onto or over a higher ledge needs full agent clearance at the shared ceiling.
    if ab != MOVE_NONE {
        let ok = match ab {
            MOVE_WALK => ceil_a.min(ceil_b) >= y_hi + AGENT_TALL,
            MOVE_VAULT | MOVE_CLIMB => ceil_a >= span_b.y + AGENT_TALL,
            MOVE_DROP => ceil_b >= span_a.y + AGENT_TALL,
            _ => false,
        };
        if !ok {
            ab = MOVE_NONE;
        }
    }
    if ba != MOVE_NONE {
        let ok = match ba {
            MOVE_WALK => ceil_a.min(ceil_b) >= y_hi + AGENT_TALL,
            MOVE_VAULT | MOVE_CLIMB => ceil_b >= span_a.y + AGENT_TALL,
            MOVE_DROP => ceil_a >= span_b.y + AGENT_TALL,
            _ => false,
        };
        if !ok {
            ba = MOVE_NONE;
        }
    }
    if ab == MOVE_NONE && ba == MOVE_NONE {
        return (MOVE_NONE, MOVE_NONE);
    }

    // Intermediate thin-wall probe across the 3 fine cells strictly between column centers.
    // Prevents walking or vaulting through 1-cell glass panes, 2-cell walls, or 1-cell horizontal bars.
    let mid_y_top = match gap_barrier(y_hi) {
        3 => return (MOVE_NONE, MOVE_NONE),
        2 => y_hi + 10,
        1 => y_hi + 6,
        _ => return (ab, ba),
    };
    // Low barrier requires vaulting over it; reject if no vault headroom above both sides.
    let can_vault_over = ceil_a.min(ceil_b) >= mid_y_top + AGENT_TALL;
    if !can_vault_over {
        return (MOVE_NONE, MOVE_NONE);
    }
    if ab == MOVE_WALK {
        ab = MOVE_VAULT;
    }
    if ba == MOVE_WALK {
        ba = MOVE_VAULT;
    }

    (ab, ba)
}

#[inline]
const fn classify_dy(dy: i32) -> u8 {
    if dy >= -STEP_MAX && dy <= STEP_MAX {
        MOVE_WALK
    } else if dy > STEP_MAX && dy <= VAULT_MAX {
        MOVE_VAULT
    } else if dy < -STEP_MAX && dy >= -DROP_MAX {
        MOVE_DROP
    } else if dy > VAULT_MAX && dy <= CLIMB_MAX {
        MOVE_CLIMB
    } else {
        MOVE_NONE
    }
}

/// Cells one span pair's gap probe reads at most (3 gap cells × the 15 probed heights).
pub const GAP_PROBE_CELLS: i64 = 3 * (AGENT_TALL as i64 - 3);
/// Cells of one sector (64³): what a unit that may have the world make a sector is charged, so a sliced bake's call
/// does at most one such unit.
pub const SECTOR_CELLS: i64 = 64 * 64 * 64;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ExtractStage {
    Spans,
    Gather,
    Probe,
    Scan,
    Pack,
    Edges,
    Csr,
    Done,
}

/// Ground's edited sectors are gathered one at a time. Keep full kinds only at the 16×16 column
/// centers. Edges need solidity, so retain a bit per cell for their gap probes: what stops someone on foot (`walked`).
#[derive(Default)]
pub(crate) struct TileBuffers {
    slab: Vec<Kind>,
    centers: Vec<Kind>,
    solid_rows: Vec<u64>,
}

/// Bit x records whether the cell at x blocks a gap probe. Classify the row in
/// parallel before packing so the compiler can vectorize the material checks.
#[inline]
fn solid_mask(row: &[Kind; 64]) -> u64 {
    let flags = row.map(|kind| u8::from(walked(kind) != 0));
    let mut mask = [0u8; 8];
    for (byte, group) in mask.iter_mut().zip(flags.as_chunks::<8>().0) {
        // Each byte holds just one bit. The multiply shifts bit 8*i by
        // 7*(8-i) into bit 56+i, with no overlapping terms or carries.
        *byte = (u64::from_le_bytes(*group).wrapping_mul(0x0102_0408_1020_4080) >> 56) as u8;
    }
    u64::from_le_bytes(mask)
}

#[test]
fn solid_mask_matches_walked_for_every_kind_and_bit() {
    for x in 0..64 {
        let mut row = [0; 64];
        row[x] = crate::kinds::ROCK as Kind;
        assert_eq!(solid_mask(&row), 1u64 << x);
    }
    for first in (0..=Kind::MAX).step_by(64) {
        let row = std::array::from_fn(|x| first + x as Kind);
        let mask = solid_mask(&row);
        for (x, &kind) in row.iter().enumerate() {
            assert_eq!((mask >> x) & 1 != 0, walked(kind) != 0, "kind {kind}");
        }
    }
}

impl TileBuffers {
    fn gather(&mut self, region: Region, ly: usize, height: usize) {
        if ly == 0 {
            self.centers.resize(height * TILE_COL_COUNT, 0);
            self.solid_rows.resize(height * TILE_CELLS as usize, 0);
        }
        for (dy, layer) in region.cells.as_chunks::<{ 64 * 64 }>().0.iter().enumerate() {
            let y = ly + dy;
            for (z, row) in layer.as_chunks::<64>().0.iter().enumerate() {
                self.solid_rows[y * 64 + z] = solid_mask(row);
            }
            for cz in 0..TILE_COLS {
                for cx in 0..TILE_COLS {
                    self.centers[y * TILE_COL_COUNT + col_index(cx, cz)] = layer[(cz * 4 + 2) * 64 + cx * 4 + 2];
                }
            }
        }
        self.slab = region.cells;
    }

    pub(crate) fn heap_bytes(&self) -> usize {
        (self.slab.capacity() + self.centers.capacity()) * std::mem::size_of::<Kind>()
            + self.solid_rows.capacity() * std::mem::size_of::<u64>()
    }
}

/// One tile's extraction, resumable (#974): `step` does whole units of work (a sector slab of the edited tile's cells,
/// a row of floor probes, one layer of the column scan, a row of edges) until its budget of cells is spent, so a tile
/// whose bake takes several milliseconds is spread over several frames. `extract_tile` runs the same steps to the end
/// in one call: the sliced and the whole bake are one code path and give the same tile.
pub struct TileExtract {
    pub tx: i32,
    pub tz: i32,
    y_lo: i32,
    y_hi: i32,
    h: usize,
    min_foot: i32,
    stage: ExtractStage,
    used_fast_bay: bool,
    region: Option<Region>,
    buffers: TileBuffers,
    packed: bool,
    gather_y: i32,
    cursor: usize,
    col_state: [ColScan; TILE_COL_COUNT],
    raw_spans: Vec<NavSpan>,
    col_counts: [u8; TILE_COL_COUNT],
    col_spans: [(u16, u8); TILE_COL_COUNT],
    spans: Vec<NavSpan>,
    temp_edges: Vec<(u16, SpanEdge)>,
    edges: Vec<SpanEdge>,
}

impl TileExtract {
    pub fn new<S: VoxelSource>(src: &mut S, tx: i32, tz: i32, edit_y: Option<(i32, i32)>) -> Self {
        Self::new_with_buf(src, tx, tz, edit_y, TileBuffers::default())
    }

    pub(crate) fn new_with_buf<S: VoxelSource>(
        src: &mut S,
        tx: i32,
        tz: i32,
        edit_y: Option<(i32, i32)>,
        buffers: TileBuffers,
    ) -> Self {
        let (y_lo, y_hi) = src.tile_y_bounds(tx, tz, edit_y);
        Self {
            tx,
            tz,
            y_lo,
            y_hi,
            h: (y_hi - y_lo).max(1) as usize,
            min_foot: src.min_foot_y(),
            stage: ExtractStage::Spans,
            used_fast_bay: false,
            region: None,
            buffers,
            packed: false,
            gather_y: y_lo,
            cursor: 0,
            col_state: [ColScan::EMPTY; TILE_COL_COUNT],
            raw_spans: Vec::new(),
            col_counts: [0u8; TILE_COL_COUNT],
            col_spans: [(0u16, 0u8); TILE_COL_COUNT],
            spans: Vec::new(),
            temp_edges: Vec::new(),
            edges: Vec::new(),
        }
    }

    /// Return the packed column, solidity and sector scratch allocations to the tile cache.
    pub(crate) fn take_buffers(&mut self) -> TileBuffers {
        std::mem::take(&mut self.buffers)
    }

    #[inline]
    pub fn done(&self) -> bool {
        self.stage == ExtractStage::Done
    }

    /// Does whole units of work until `budget` (cells examined) is spent or the tile is whole; returns whether it is.
    /// A call with any budget left does at least one unit, so it may overshoot by one unit (`MAX_UNIT_CELLS`).
    pub fn step<S: VoxelSource>(&mut self, src: &mut S, budget: &mut i64) -> bool {
        while self.stage != ExtractStage::Done {
            if *budget <= 0 {
                return false;
            }
            *budget -= self.unit(src);
        }
        true
    }

    /// The extracted tile; call once `step` has returned `true`.
    pub fn finish(self) -> RawHeightfield {
        debug_assert!(self.done());
        RawHeightfield { tx: self.tx, tz: self.tz, col_spans: self.col_spans, spans: self.spans, edges: self.edges }
    }

    /// One unit of work; returns the cells it examined.
    fn unit<S: VoxelSource>(&mut self, src: &mut S) -> i64 {
        let (tx, tz, y_lo, y_hi, h) = (self.tx, self.tz, self.y_lo, self.y_hi, self.h);
        match self.stage {
            ExtractStage::Spans => {
                // Slice fast Bay column extraction into 4-row (64-column) units so dense downtown nav tiles never
                // stall the main thread for 4 ms in a single `nav_fill` call while staying bit-exact (#2855).
                const FAST_BAY_ROWS_PER_UNIT: usize = 4;
                if self.cursor == 0 {
                    self.raw_spans.clear();
                    self.raw_spans.reserve(TILE_COL_COUNT * 2);
                    self.col_counts = [0u8; TILE_COL_COUNT];
                }
                let row_end = (self.cursor + FAST_BAY_ROWS_PER_UNIT).min(TILE_COLS);
                if src.fast_bay_spans_rows(
                    tx,
                    tz,
                    y_lo,
                    y_hi,
                    self.min_foot,
                    self.cursor,
                    row_end,
                    &mut self.raw_spans,
                    &mut self.col_counts,
                ) {
                    self.used_fast_bay = true;
                    let rows_done = row_end - self.cursor;
                    self.cursor = row_end;
                    if self.cursor >= TILE_COLS {
                        self.stage = ExtractStage::Pack;
                        self.cursor = 0;
                    }
                    // Charge one full `UPKEEP_CELLS` slice per 4-row Bay batch (~0.4-0.8 ms) so a tile spreads cleanly across frames.
                    ((rows_done * TILE_COLS * h) as i64).max(16_000)
                } else if self.cursor == 0
                    && let Some((spans, counts)) = src.fast_bay_spans(tx, tz, y_lo, y_hi, self.min_foot)
                {
                    self.used_fast_bay = true;
                    self.raw_spans = spans;
                    self.col_counts = counts;
                    self.stage = ExtractStage::Pack;
                    (TILE_COL_COUNT * h) as i64
                } else {
                    self.raw_spans = Vec::with_capacity(TILE_COL_COUNT * 2);
                    self.col_counts = [0u8; TILE_COL_COUNT];
                    self.used_fast_bay = false;
                    self.cursor = 0;
                    self.stage = ExtractStage::Gather;
                    TILE_COL_COUNT as i64
                }
            }
            ExtractStage::Gather => {
                let y_end = y_lo + h as i32;
                let y0 = self.gather_y;
                // One sector's slab of the tile's box at a time (tiles and sectors share their x and z edges).
                let y1 = ((y0.div_euclid(TILE_CELLS) + 1) * TILE_CELLS).min(y_end);
                let low = [tx * TILE_CELLS, y_lo, tz * TILE_CELLS];
                let size = [TILE_CELLS as usize, h, TILE_CELLS as usize];
                let cells;
                let mut slab = None;
                let slab_low = [low[0], y0, low[2]];
                let slab_size = [size[0], (y1 - y0) as usize, size[2]];
                if src.tile_region_slab_into(tx, tz, y0, y1, slab_low, slab_size, &mut slab, &mut self.buffers.slab) {
                    self.buffers.gather(slab.expect("gathered sector slab"), (y0 - y_lo) as usize, h);
                    self.packed = true;
                    cells = SECTOR_CELLS;
                    self.gather_y = y1;
                } else {
                    let slab = if y0 == y_lo && y1 == y_end { None } else { src.tile_region_slab(tx, tz, y0, y1) };
                    match slab {
                        Some(part) => {
                            let reg = self.region.get_or_insert_with(|| Region::new(low, size));
                            let at = (y0 - y_lo) as usize * 4096;
                            reg.cells[at..at + part.cells.len()].copy_from_slice(&part.cells);
                            cells = SECTOR_CELLS;
                            self.gather_y = y1;
                        }
                        None => {
                            // A source that cannot give slabs (or a box inside one sector) gives the whole box at once.
                            self.region = src.tile_region(tx, tz, y_lo, y_hi);
                            cells = ((4096 * h) as i64).max(SECTOR_CELLS);
                            self.gather_y = y_end;
                        }
                    }
                }
                if self.gather_y >= y_end {
                    self.stage = ExtractStage::Probe;
                    self.cursor = 0;
                }
                cells
            }
            ExtractStage::Probe => {
                let cells = self.probe_row(src, self.cursor);
                self.cursor += 1;
                if self.cursor >= TILE_COLS {
                    self.stage = ExtractStage::Scan;
                    self.cursor = 0;
                }
                cells
            }
            ExtractStage::Scan => {
                self.scan_layer(src, self.cursor);
                self.cursor += 1;
                if self.cursor >= h {
                    // Any span still open to air at the top of the scan window reaches open sky.
                    for st in &self.col_state {
                        if st.emitted && st.last_span != u16::MAX {
                            self.raw_spans[st.last_span as usize].clearance = u16::MAX;
                        }
                    }
                    self.stage = ExtractStage::Pack;
                }
                TILE_COL_COUNT as i64
            }
            ExtractStage::Pack => {
                self.pack_columns();
                self.temp_edges = Vec::with_capacity(self.spans.len() * 4);
                self.stage = ExtractStage::Edges;
                self.cursor = 0;
                (TILE_COL_COUNT + self.spans.len()) as i64
            }
            ExtractStage::Edges => {
                let pairs = self.edges_row(src, self.cursor);
                self.cursor += 1;
                if self.cursor >= TILE_COLS {
                    self.stage = ExtractStage::Csr;
                }
                TILE_COLS as i64 + pairs * GAP_PROBE_CELLS
            }
            ExtractStage::Csr => {
                self.pack_edges();
                self.region = None;
                self.stage = ExtractStage::Done;
                (self.spans.len() + self.edges.len()) as i64
            }
            ExtractStage::Done => 0,
        }
    }

    /// If any column of row `cz` starts in air at `y_lo` (e.g. a deep crater or steep drop), probe down up to 64 cells
    /// once to locate the solid floor directly underneath `y_lo`.
    fn probe_row<S: VoxelSource>(&mut self, src: &mut S, cz: usize) -> i64 {
        let (tx, tz, y_lo, min_foot) = (self.tx, self.tz, self.y_lo, self.min_foot);
        let mut cells = 0i64;
        let wz = col_center(tz, cz);
        let lz = cz * (NAV_STEP as usize) + (NAV_STEP as usize / 2);
        for cx in 0..TILE_COLS {
            let wx = col_center(tx, cx);
            let lx = cx * (NAV_STEP as usize) + (NAV_STEP as usize / 2);
            let cidx = col_index(cx, cz);
            cells += 1;
            let k0 = if self.packed {
                self.buffers.centers[cidx]
            } else if let Some(r) = &self.region {
                r.cells[lx + 64 * lz]
            } else {
                src.kind(wx, y_lo, wz)
            };
            let k0 = walked(k0);
            if k0 == 0 {
                let mut py = y_lo - 1;
                let stop = (y_lo - 64).max(min_foot - 1);
                while py >= stop {
                    cells += 1;
                    let kp = walked(src.kind(wx, py, wz));
                    if kp != 0 {
                        let mat = material(kp);
                        if mat != WATER && py + 1 >= min_foot {
                            let st = &mut self.col_state[cidx];
                            st.has_floor = true;
                            st.floor_y = py + 1;
                            st.floor_mat = mat;
                            st.floor_flags = if rubble(kp) { SPAN_RUBBLE } else { 0 };
                            st.air_run = (y_lo - (py + 1)).min(u16::MAX as i32) as u16;
                            if st.air_run >= AGENT_TALL as u16 {
                                let idx = self.raw_spans.len() as u16;
                                self.raw_spans.push(NavSpan {
                                    y: st.floor_y,
                                    clearance: st.air_run,
                                    material: st.floor_mat,
                                    flags: st.floor_flags,
                                    region: u16::MAX,
                                    edge_start: 0,
                                    edge_count: 0,
                                    col: cidx as u8,
                                });
                                self.col_counts[cidx] = self.col_counts[cidx].saturating_add(1);
                                st.emitted = true;
                                st.last_span = idx;
                            }
                        }
                        break;
                    }
                    py -= 1;
                }
            }
        }
        cells
    }

    /// Layer-major vertical scan of layer `ly`: when `region` is present, reads directly from the flat `Region` slice
    /// with zero HashMap lookups or `Sector::Bits` rebuilds.
    fn scan_layer<S: VoxelSource>(&mut self, src: &mut S, ly: usize) {
        let (tx, tz, min_foot) = (self.tx, self.tz, self.min_foot);
        let y = self.y_lo + ly as i32;
        let y_base = ly * 4096;
        for cz in 0..TILE_COLS {
            let z_base = y_base + (cz * 4 + 2) * 64 + 2;
            let row_base = cz * TILE_COLS;
            let wz = col_center(tz, cz);
            for cx in 0..TILE_COLS {
                let cidx = row_base + cx;
                let k = if self.packed {
                    self.buffers.centers[ly * TILE_COL_COUNT + cidx]
                } else if let Some(reg) = &self.region {
                    reg.cells[z_base + cx * 4]
                } else {
                    src.kind(col_center(tx, cx), y, wz)
                };
                let k = walked(k);
                let st = &mut self.col_state[cidx];
                if k == 0 {
                    if st.has_floor {
                        st.air_run = st.air_run.saturating_add(1);
                        if !st.emitted {
                            if st.air_run >= AGENT_TALL as u16
                                && self.raw_spans.len() < (u16::MAX as usize) - 1
                                && self.col_counts[cidx] < u8::MAX
                            {
                                let idx = self.raw_spans.len() as u16;
                                self.raw_spans.push(NavSpan {
                                    y: st.floor_y,
                                    clearance: st.air_run,
                                    material: st.floor_mat,
                                    flags: st.floor_flags,
                                    region: u16::MAX,
                                    edge_start: 0,
                                    edge_count: 0,
                                    col: cidx as u8,
                                });
                                self.col_counts[cidx] += 1;
                                st.emitted = true;
                                st.last_span = idx;
                            }
                        } else {
                            self.raw_spans[st.last_span as usize].clearance = st.air_run;
                        }
                    }
                } else {
                    st.air_run = 0;
                    st.emitted = false;
                    let mat = material(k);
                    if mat != WATER && y + 1 >= min_foot {
                        st.has_floor = true;
                        st.floor_y = y + 1;
                        st.floor_mat = mat;
                        st.floor_flags = if rubble(k) { SPAN_RUBBLE } else { 0 };
                    } else {
                        st.has_floor = false;
                    }
                }
            }
        }
    }

    /// Packs spans contiguously by column so `col_spans[c]` gives an O(1) slice per column.
    fn pack_columns(&mut self) {
        let mut col_spans = [(0u16, 0u8); TILE_COL_COUNT];
        let mut offset = 0u16;
        for c in 0..TILE_COL_COUNT {
            col_spans[c] = (offset, self.col_counts[c]);
            offset = offset.saturating_add(self.col_counts[c] as u16);
        }
        let mut write_cursor = [0u16; TILE_COL_COUNT];
        for c in 0..TILE_COL_COUNT {
            write_cursor[c] = col_spans[c].0;
        }
        let raw_spans = std::mem::take(&mut self.raw_spans);
        let mut spans = vec![
            NavSpan {
                y: 0,
                clearance: 0,
                material: 0,
                flags: 0,
                region: u16::MAX,
                edge_start: 0,
                edge_count: 0,
                col: 0,
            };
            raw_spans.len()
        ];
        for s in raw_spans {
            let c = s.col as usize;
            let dst = write_cursor[c] as usize;
            spans[dst] = s;
            write_cursor[c] += 1;
        }
        self.col_spans = col_spans;
        self.spans = spans;
    }

    /// Builds row `cz`'s intra-tile directed neighbour edges along +X/-X and +Z/-Z, probing all 3 gap cells together
    /// per vertical layer directly from `region` (or `bay::nav_barrier_column` on Bay). Returns the span pairs probed.
    fn edges_row<S: VoxelSource>(&mut self, src: &mut S, cz: usize) -> i64 {
        let (tx, tz, y_lo, h) = (self.tx, self.tz, self.y_lo, self.h);
        let x0 = tx * TILE_CELLS;
        let z0 = tz * TILE_CELLS;
        let used_fast_bay = self.used_fast_bay;
        let region = &self.region;
        let col_spans = &self.col_spans;
        let spans = &self.spans;
        let temp_edges = &mut self.temp_edges;
        let mut pairs = 0i64;
        let mut probe_barrier = |wx: i32, wz: i32, y_hi: i32| -> u8 {
            if used_fast_bay {
                return crate::bay::nav_barrier_column(wx, wz, y_hi);
            }
            probe_barrier_dense(
                |wy| {
                    let lx = wx - x0;
                    let ly = wy - y_lo;
                    let lz = wz - z0;
                    if (0..TILE_CELLS).contains(&lx)
                        && ly >= 0 && (ly as usize) < h
                        && (0..TILE_CELLS).contains(&lz)
                    {
                        let row = lz as usize + 64 * ly as usize;
                        if self.packed {
                            return self.buffers.solid_rows[row] >> lx & 1 != 0;
                        }
                        if let Some(reg) = region {
                            return walked(reg.cells[lx as usize + 64 * row]) != 0;
                        }
                    }
                    walked(src.kind(wx, wy, wz)) != 0
                },
                y_hi,
            )
        };
        let region_gap_barrier = |base_col: usize, stride: usize, y_hi: i32| -> Option<u8> {
            let reg = region.as_ref()?;
            let ly_start = y_hi + 3 - y_lo;
            let ly_end = y_hi + AGENT_TALL - 1 - y_lo;
            if ly_start < 0 || (ly_end as usize) >= h {
                return None;
            }
            let cells = &reg.cells;
            let s2 = stride * 2;
            let s3 = stride * 3;
            // Leaves in the gap are waded through, as the floor scan reads them (`walked`).
            let shut = |p: usize| walked(cells[p + stride]) != 0 || walked(cells[p + s2]) != 0 || walked(cells[p + s3]) != 0;
            for dy in 11..AGENT_TALL {
                if shut(base_col + (((y_hi + dy - y_lo) as usize) << 12)) {
                    return Some(3);
                }
            }
            for dy in 7..=10 {
                if shut(base_col + (((y_hi + dy - y_lo) as usize) << 12)) {
                    return Some(2);
                }
            }
            for dy in 3..=6 {
                if shut(base_col + (((y_hi + dy - y_lo) as usize) << 12)) {
                    return Some(1);
                }
            }
            Some(0)
        };

        let wz_a = col_center(tz, cz);
        let lz_a = cz * 4 + 2;
        for cx in 0..TILE_COLS {
            let wx_a = col_center(tx, cx);
            let lx_a = cx * 4 + 2;
            let base_col = lx_a + 64 * lz_a;
            let ca = col_index(cx, cz);
            let (sa0, na) = col_spans[ca];
            if na == 0 {
                continue;
            }
            // Pair with +X neighbor.
            if cx + 1 < TILE_COLS {
                let cb = col_index(cx + 1, cz);
                let (sb0, nb) = col_spans[cb];
                for ia in 0..na as u16 {
                    let a_idx = sa0 + ia;
                    let span_a = spans[a_idx as usize];
                    for ib in 0..nb as u16 {
                        let b_idx = sb0 + ib;
                        let span_b = spans[b_idx as usize];
                        pairs += 1;
                        let (ab, ba) = classify_transition_gap(
                            |y_hi| {
                                if let Some(b) = region_gap_barrier(base_col, 1, y_hi) {
                                    return b;
                                }
                                let mut max_b = 0u8;
                                for s in 1..NAV_STEP {
                                    let b = probe_barrier(wx_a + s, wz_a, y_hi);
                                    if b == 3 {
                                        return 3;
                                    }
                                    if b > max_b {
                                        max_b = b;
                                    }
                                }
                                max_b
                            },
                            &span_a,
                            &span_b,
                        );
                        if ab != MOVE_NONE {
                            temp_edges.push((a_idx, SpanEdge { to_span: b_idx, dir: DIR_POS_X, move_kind: ab }));
                        }
                        if ba != MOVE_NONE {
                            temp_edges.push((b_idx, SpanEdge { to_span: a_idx, dir: DIR_NEG_X, move_kind: ba }));
                        }
                    }
                }
            }
            // Pair with +Z neighbor.
            if cz + 1 < TILE_COLS {
                let cb = col_index(cx, cz + 1);
                let (sb0, nb) = col_spans[cb];
                for ia in 0..na as u16 {
                    let a_idx = sa0 + ia;
                    let span_a = spans[a_idx as usize];
                    for ib in 0..nb as u16 {
                        let b_idx = sb0 + ib;
                        let span_b = spans[b_idx as usize];
                        pairs += 1;
                        let (ab, ba) = classify_transition_gap(
                            |y_hi| {
                                if let Some(b) = region_gap_barrier(base_col, 64, y_hi) {
                                    return b;
                                }
                                let mut max_b = 0u8;
                                for s in 1..NAV_STEP {
                                    let b = probe_barrier(wx_a, wz_a + s, y_hi);
                                    if b == 3 {
                                        return 3;
                                    }
                                    if b > max_b {
                                        max_b = b;
                                    }
                                }
                                max_b
                            },
                            &span_a,
                            &span_b,
                        );
                        if ab != MOVE_NONE {
                            temp_edges.push((a_idx, SpanEdge { to_span: b_idx, dir: DIR_POS_Z, move_kind: ab }));
                        }
                        if ba != MOVE_NONE {
                            temp_edges.push((b_idx, SpanEdge { to_span: a_idx, dir: DIR_NEG_Z, move_kind: ba }));
                        }
                    }
                }
            }
        }
        pairs
    }

    /// Packs edges into CSR format per span.
    fn pack_edges(&mut self) {
        let spans = &mut self.spans;
        let temp_edges = std::mem::take(&mut self.temp_edges);
        let mut counts = vec![0u16; spans.len()];
        for &(from, _) in &temp_edges {
            counts[from as usize] = counts[from as usize].saturating_add(1);
        }
        let mut edge_off = 0usize;
        let mut cursors = vec![0usize; spans.len()];
        for (i, sp) in spans.iter_mut().enumerate() {
            let c = counts[i].min(u8::MAX as u16);
            sp.edge_start = edge_off.min(u16::MAX as usize) as u16;
            sp.edge_count = c as u8;
            cursors[i] = edge_off;
            edge_off += c as usize;
        }
        let mut edges = vec![SpanEdge { to_span: 0, dir: 0, move_kind: MOVE_NONE }; edge_off];
        for (from, edge) in temp_edges {
            let f = from as usize;
            let end = spans[f].edge_start as usize + spans[f].edge_count as usize;
            if cursors[f] < end {
                edges[cursors[f]] = edge;
                cursors[f] += 1;
            }
        }
        self.edges = edges;
    }
}

/// Extracts the complete 16×16 multi-layer walkable heightfield and intra-tile edges for tile `(tx, tz)` in one call.
pub fn extract_tile<S: VoxelSource>(
    src: &mut S,
    tx: i32,
    tz: i32,
    edit_y: Option<(i32, i32)>,
) -> RawHeightfield {
    let mut e = TileExtract::new(src, tx, tz, edit_y);
    let mut budget = i64::MAX;
    e.step(src, &mut budget);
    e.finish()
}
