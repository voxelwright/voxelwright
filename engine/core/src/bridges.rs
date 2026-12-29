//! Elevated highway bridges, viaducts, overpass ramps, and untagged overpasses for San Francisco (#228).
//!
//! Loaded once per core from compact `bay/bridges.bin` bytes (`sf/bridges.mjs`, surveyed from 0.25 m USGS LiDAR,
//! 1 m bare-earth DEM, and OSM street graphs by `bay/bridges_survey.py`) into a zero-per-bucket-allocation CSR
//! spatial index. Supports arbitrarily stacked multi-level viaducts (up to 4 decks per column), smooth quarter-cell
//! driving surfaces, built-in lane markings that never bleed onto streets underneath, concrete box-girder decks with
//! cantilevered overhangs, merge-aware Jersey barriers, and road-clear concrete piers + bent caps.

use crate::kinds::*;
use crate::scratch::Run;
use crate::tree::Kind;

const BRIDGE_MAGIC: i32 = 0x4744_5242; // 'BRDG'
const BRIDGE_VERSION: i32 = 1;
/// Spatial bucket size: 256 cells = 25.6 m.
const BUCKET_SHIFT: i32 = 8;
/// Half-width (cells, 512 m) of the GPU bridge deck field centred on the eye (#2839).
pub const BRIDGE_REACH: i32 = 5120;
/// Bin size (cells, 16 m) of the GPU bridge deck spatial grid.
pub const BRIDGE_BIN: i32 = 160;
/// Grid side in bins (64 x 16 m = 1024 m across).
pub const BRIDGE_SIDE: usize = 64;
/// Header floats at the start of one packed bridge field.
pub const BRIDGE_HEAD: usize = 8;
/// Floats per packed bridge segment record.
pub const BRIDGE_SEG: usize = 16;
/// Floats per packed bridge pier record (#2842).
pub const BRIDGE_PIER: usize = 8;
/// Bin list stride (at most 63 segments + piers per 16 m bin).
pub const BRIDGE_SLOTS: usize = 64;
/// Maximum float words in one packed bridge deck & pier field (192 KiB).
pub const BRIDGE_CAPACITY: usize = 49152;
const MAX_SPANS: usize = (1 << 16) - 1;
const MAX_VERTS_PER_SPAN: usize = 4096;
const MAX_TOTAL_VERTS: usize = 500_000;
const MAX_PIERS: usize = 100_000;

pub const FLAG_MOTORWAY: u16 = 1;
pub const FLAG_BARRIER_L: u16 = 2;
pub const FLAG_BARRIER_R: u16 = 4;
pub const FLAG_CAP_START: u16 = 16;
pub const FLAG_CAP_END: u16 = 32;
pub const FLAG_TWO_WAY: u16 = 4096;
/// The span's vertices run against its traffic (sf/bridges.mjs AGAINST_TRAFFIC): its left as driven is the core's
/// `signed >= 0` side, where on a span stored as driven it is the other.
pub const FLAG_AGAINST: u16 = 8192;

const VFLAG_LEFT_OPEN: u8 = 1;
const VFLAG_RIGHT_OPEN: u8 = 2;
const VFLAG_RAMP_IN: u8 = 4;
/// The step (cells) between two overlapping decks of one level at which the higher deck's shut side begins to take
/// the overlap for itself; at twice this it has all of it. Under it the two blend into one cross slope, as a merge.
const WALL_STEP: f32 = 3.0;
/// How far (cells) that shut edge must stand from the lower deck's own line, on the overlap's side of it, before the
/// higher deck takes anything: under it, and where the higher deck lies over the line, the two blend as before. At a
/// fork the two branches part in height while one's deck still covers the other's line; a wall there stood across
/// the lower branch. All of it is the higher deck's from `WALL_CLEAR + 4`.
const WALL_CLEAR: f32 = 10.0;
/// How near (cells) one span's end must come to another span's line for the two to be one junction: a fork, a merge
/// or a ramp leaving its road from a shared node. Linked decks always blend where they overlap (see the split).
const LINK_REACH: f32 = 5.0;
/// The most spans one span keeps as linked; past that it counts as linked to every span (blends with all).
const MAX_LINKS: usize = 8;
const NO_SPAN: u16 = u16::MAX;
/// How far (cells) into a span's grounded ramp-in tail its deck comes fully down onto the ground road under it, from
/// nothing where the tail begins (#2265). Over it the deck's say fades in, so the yield adds no step of its own.
const YIELD_BLEND: f32 = 40.0;
/// A ramp-in deck at most this far (quarter cells, 2.5 m) over the ground surface gives way to it entirely; from there
/// how far it comes down shrinks to nothing at `YIELD_REACH4` (4.5 m), so a deck standing over another road at a real
/// clearance keeps it. The shrink is linear and gentle (`YIELD_LOW4 / (YIELD_REACH4 - YIELD_LOW4)` = 1.25 quarter
/// cells of deck per quarter cell of ground), so ground under the fade moves the deck about as much as it moves itself,
/// never the 1.5x to 3.5x a fade of the clearance's own square gave.
const YIELD_LOW4: f32 = 100.0;
const YIELD_REACH4: f32 = 180.0;
/// How far (cells, 2.4 m) to each side of a column the yield reads the ground to see whether it is an approach road's
/// grade: a central difference over 4.8 m spans a kerb's single step (it reads as a gentle grade) and changes little
/// from one column to the next, so how much say the ground has cannot jump between neighbours.
const YIELD_STENCIL: i32 = 24;
/// The ground's grade (quarter cells per cell, the steeper axis) up to which a tail gives way to it in full (1.0: 25%,
/// steeper than any approach road's grade and bank), fading to not at all at 2.0 (50%). Past it the ground is a bank,
/// not the road the tail lands on (#2265), and the deck keeps its surveyed height.
const YIELD_GRADE_ON4: f32 = 1.0;
const YIELD_GRADE_OFF4: f32 = 2.0;

#[derive(Clone, Copy)]
struct BridgeVert {
    x: i32,
    z: i32,
    /// Deck driving surface top in quarter-cells (2.5 cm), matching ground `road_top4 - 4`.
    y4: i32,
    /// Left half-width in 10 cm cells.
    hl: u8,
    /// Right half-width in 10 cm cells.
    hr: u8,
    vflags: u8,
    /// Cumulative arc length from span start in 10 cm cells (for continuous dashed lane stripes).
    arc: f32,
    /// Signed arc distance (cells) into the span's ramp-in tail: positive inside it, negative outside, 0 midway along
    /// the segment where the flag changes (where `eval_seg_into` switches `ramp_in`). Interpolated along a segment it
    /// is continuous, so the yield to the ground fades in rather than switching.
    ramp: f32,
}

#[derive(Clone, Copy)]
struct BridgeSpan {
    first: u32,
    count: u16,
    flags: u16,
    thick: u8,
    /// Spans whose end comes within `LINK_REACH` of this one's line, or whose line this one's end comes as near
    /// (`NO_SPAN` pads); `links_all` when there were more than `MAX_LINKS`.
    links: [u16; MAX_LINKS],
    links_all: bool,
}

#[derive(Clone, Copy)]
pub struct BridgePier {
    pub x: i32,
    pub z: i32,
    pub y_top: i16,
    pub y_bot: i16,
    pub rad: u8,
    pub nx: i8,
    pub nz: i8,
    pub cap_l: u8,
    pub cap_r: u8,
}

/// Precomputed bridge segment hoisted once per sector column so all 4,096 columns evaluate cheaply.
#[derive(Clone, Copy)]
pub struct BridgeSegEval {
    ax: f32,
    az: f32,
    bx: f32,
    bz: f32,
    len: f32,
    nx: f32,
    nz: f32,
    /// Unit forward bisector normal at vertex A (perpendicular to segment at span start).
    ta_x: f32,
    ta_z: f32,
    /// Unit forward bisector normal at vertex B (perpendicular to segment at span end).
    tb_x: f32,
    tb_z: f32,
    /// Longitudinal overlap past vertex A/B (cells): 0 at grounded abutments, 0.05 at interior bisectors, 10 at elevated junctions.
    ext_start: f32,
    ext_end: f32,
    y4_a: f32,
    y4_b: f32,
    hl_a: f32,
    hr_a: f32,
    hl_b: f32,
    hr_b: f32,
    vf_a: u8,
    vf_b: u8,
    ramp_a: f32,
    ramp_b: f32,
    arc_a: f32,
    flags: u16,
    thick: i32,
    span: u16,
    links: [u16; MAX_LINKS],
    links_all: bool,
    min_x: f32,
    max_x: f32,
    min_z: f32,
    max_z: f32,
}

/// One elevated bridge deck level intersecting a column `(x, z)`.
/// Up to 4 stacked decks can overlap the same `(x, z)` (e.g. 4-level I-280 / US-101 Alemany viaduct).
#[derive(Clone, Copy)]
pub struct BridgeHit {
    /// Driving surface top cell `g` (matches `ground_height` cell convention: cell `top_g` is top solid road cell).
    pub top_g: i32,
    /// Driving surface top in quarter-cells (`(y_cells + 1.0) * 4`, matching `Column::road_top4`).
    pub top4: i32,
    /// Bottom solid cell of box-girder structural soffit (including cantilevered edge chamfer).
    pub soffit: i32,
    /// Structural slab thickness (cells).
    pub thick: i32,
    /// Distance in cells inward from the outer edge of the deck (0 at outer edge).
    pub edge_dist: f32,
    /// Signed lateral offset from road centerline in cells (+ left, - right) for lane markings.
    pub signed: f32,
    /// Left & right half-widths at this column (cells).
    pub hl: f32,
    pub hr: f32,
    /// Cumulative arc length along the span in cells (for dashed lane lines).
    pub along: f32,
    /// True when this column lies on an outer concrete Jersey barrier / parapet.
    pub on_barrier: bool,
    /// True when on the outer sidewalk strip of a non-motorway city street bridge.
    pub on_sidewalk: bool,
    /// True when this column is on a grounded ramp-in transition (barriers taper out, asphalt blends into street).
    pub ramp_in: bool,
    /// Span flags (motorway, lanes, layer, two-way).
    pub flags: u16,
    /// The driving surface in quarter-cells before rounding, and this deck's say in it where decks share a level: how
    /// far inside the deck the column is (cells in from the nearer edge), fading over a junction's end overlap.
    pub y4: f32,
    pub weight: f32,
    /// True when the deck's edge on this column's side carries a barrier (not opened, no ramp-in), however far in from
    /// that edge the column is, and the unit direction from the column to that edge: where that edge lies inside a
    /// lower deck of the same level, this deck keeps the column (see the merge).
    pub walled: bool,
    pub out_x: f32,
    pub out_z: f32,
    /// The span this deck came from (the owner's, or the base's where decks blended).
    pub span: u16,
    /// How much this deck gives way to the ground road it lands on (0..1): 1 a few metres into a grounded ramp-in
    /// tail, 0 off it, blended by weight where decks share a level (see `ColumnBridges::yield_to_ground`).
    pub yields: f32,
}

impl BridgeHit {
    #[inline]
    pub fn top_solid(&self, ground_g: i32) -> i32 {
        if self.on_barrier && !self.ramp_in && self.top_g - ground_g >= 8 {
            self.top_g + 9
        } else if self.on_sidewalk && !self.ramp_in && self.top_g - ground_g >= 6 {
            self.top_g + 1
        } else {
            self.top_g
        }
    }

    #[inline]
    pub fn layer(&self) -> i32 {
        (((self.flags >> 9) & 7) as i32) - 2
    }

    #[inline]
    pub fn lanes(&self) -> i32 {
        (((self.flags >> 6) & 7) as i32).max(1)
    }

    #[inline]
    pub fn is_motorway(&self) -> bool {
        self.flags & FLAG_MOTORWAY != 0
    }

    #[inline]
    pub fn is_two_way(&self) -> bool {
        self.flags & FLAG_TWO_WAY != 0
    }
}

/// One concrete viaduct pier column or bent-cap beam intersecting a column `(x, z)`.
#[derive(Clone, Copy)]
pub struct PierHit {
    pub y_bot: i32,
    pub y_top: i32,
    pub is_cap_only: bool,
}

/// Per-column stack of bridge decks (up to 4 vertically separated levels) and pier hits (up to 2).
#[derive(Clone, Copy)]
pub struct ColumnBridges {
    pub decks: [Option<BridgeHit>; 4],
    pub deck_n: u8,
    pub piers: [Option<PierHit>; 2],
    pub pier_n: u8,
}

impl ColumnBridges {
    pub const EMPTY: Self = Self {
        decks: [None; 4],
        deck_n: 0,
        piers: [None; 2],
        pier_n: 0,
    };

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.deck_n == 0 && self.pier_n == 0
    }

    /// Highest cell emitted by any deck, barrier, or pier in this column.
    #[inline]
    pub fn max_y(&self, ground_g: i32) -> i32 {
        let mut hi = i32::MIN;
        for i in 0..self.deck_n as usize {
            if let Some(d) = self.decks[i] {
                hi = hi.max(d.top_solid(ground_g));
            }
        }
        for i in 0..self.pier_n as usize {
            if let Some(p) = self.piers[i] {
                hi = hi.max(p.y_top);
            }
        }
        hi
    }

    /// Lowest elevated bridge soffit above `ground_g`, if any (used to clip ground trees/fixtures from poking through decks).
    #[inline]
    pub fn lowest_soffit_above(&self, ground_g: i32) -> Option<i32> {
        let mut lo = i32::MAX;
        for i in 0..self.deck_n as usize {
            if let Some(d) = self.decks[i] {
                if d.top_g > ground_g + 8 {
                    lo = lo.min(d.soffit);
                }
            }
        }
        (lo < i32::MAX).then_some(lo)
    }

    /// True if any deck covers this column within `pad` cells vertically above ground (suppresses ground trunks).
    #[inline]
    pub fn has_deck(&self) -> bool {
        self.deck_n > 0
    }

    /// True when a deck here lies on a grounded ramp-in tail and may give way to the ground (`yield_to_ground`).
    #[inline]
    pub fn any_yield(&self) -> bool {
        self.decks[..self.deck_n as usize].iter().flatten().any(|d| d.yields > 0.0)
    }

    /// A grounded ramp-in tail gives way to the ground road it lands on (#2265). The survey carries a deck some 9 to
    /// 12 m past its bridge way's ends at the road's centre-line height, flat across, while the road under it is on
    /// grade and banked: the deck's low side stood 0.2 to 0.6 m over the lanes as a slab. A real approach is an
    /// embankment that meets the road at grade, so where such a deck is close over the ground (`surface4(x, z)`, the
    /// ground's top in quarter cells, as `surface4` in `bay::query`) it comes down onto it, by its `yields` (which
    /// fades in over `YIELD_BLEND` from where the tail begins) and by how near it is (all of it up to 2.5 m over,
    /// shrinking to none at 4.5 m: a deck over another road at a real clearance keeps it). Only an approach road's
    /// continuous grade has that say: the ground is read `YIELD_STENCIL` cells to each side, and where it climbs
    /// steeper than `YIELD_GRADE_ON4` (a bank, not a road) the yield fades out by `YIELD_GRADE_OFF4`, so a steep bank
    /// under a tail does not step the deck. A deck below the ground is left alone.
    pub fn yield_to_ground(&mut self, x: i32, z: i32, surface4: impl Fn(i32, i32) -> i32) {
        if !self.any_yield() {
            return;
        }
        let here = surface4(x, z);
        let grade = |dx: i32, dz: i32| (surface4(x + dx * YIELD_STENCIL, z + dz * YIELD_STENCIL) - surface4(x - dx * YIELD_STENCIL, z - dz * YIELD_STENCIL)).abs() as f32 / (2 * YIELD_STENCIL) as f32;
        let steep = grade(1, 0).max(grade(0, 1));
        let road = ((YIELD_GRADE_OFF4 - steep) / (YIELD_GRADE_OFF4 - YIELD_GRADE_ON4)).clamp(0.0, 1.0);
        if road <= 0.0 {
            return;
        }
        let n = self.deck_n as usize;
        for slot in self.decks[..n].iter_mut() {
            let Some(d) = slot.as_mut() else { continue };
            if d.yields <= 0.0 {
                continue;
            }
            let over4 = d.y4 + 4.0 - here as f32;
            if over4 <= 0.0 {
                continue;
            }
            let reach = if over4 <= YIELD_LOW4 { over4 } else { YIELD_LOW4 * ((YIELD_REACH4 - over4) / (YIELD_REACH4 - YIELD_LOW4)).max(0.0) };
            let drop4 = reach * d.yields * road;
            if drop4 <= 0.0 {
                continue;
            }
            let y4 = d.y4 - drop4;
            let top_g = (y4 * 0.25 + 0.5).floor() as i32;
            d.soffit -= d.top_g - top_g;
            d.top_g = top_g;
            d.top4 = (y4 + 4.0).round() as i32;
            d.y4 = y4;
        }
        // Keep the stack bottom-to-top.
        for i in 1..n {
            let mut k = i;
            while k > 0 && self.decks[k].map_or(0, |d| d.top_g) < self.decks[k - 1].map_or(0, |d| d.top_g) {
                self.decks.swap(k, k - 1);
                k -= 1;
            }
        }
    }

    /// The driving surface cell top (`top_g + 1`) of the deck here matching `layer_hint`, and how many layers off the
    /// hint it is (see `Bridges::deck_for_layer`).
    pub fn deck_for_layer(&self, layer_hint: i32) -> Option<(i32, i32)> {
        let mut best_y = i32::MIN;
        let mut best_diff = i32::MAX;
        for d in self.decks[..self.deck_n as usize].iter().flatten() {
            let dl = d.layer();
            // For ground-level roads (layer_hint == 0), ONLY match layer <= 0 untagged overpasses (never snap up
            // onto a layer >= 1 bridge hanging overhead!).
            if layer_hint <= 0 && dl > 0 {
                continue;
            }
            let diff = (dl - layer_hint).abs();
            if diff < best_diff || (diff == best_diff && d.top_g > best_y) {
                best_diff = diff;
                best_y = d.top_g + 1;
            }
        }
        (best_y != i32::MIN).then_some((best_y, best_diff))
    }
}

/// Fill each vertex's `ramp`: its signed arc distance into the span's ramp-in tail, measured to the nearest point
/// where the flag changes (the middle of the segment between a flagged and an unflagged vertex). A span flagged
/// throughout is deep inside its tail everywhere; one never flagged is far outside it.
fn ramp_depths(verts: &mut [BridgeVert]) {
    let flagged = |v: &BridgeVert| v.vflags & VFLAG_RAMP_IN != 0;
    let mut changes = Vec::new();
    for w in verts.windows(2) {
        if flagged(&w[0]) != flagged(&w[1]) {
            changes.push(0.5 * (w[0].arc + w[1].arc));
        }
    }
    for v in verts.iter_mut() {
        let far = changes.iter().map(|c| (v.arc - c).abs()).fold(1.0e4f32, f32::min);
        v.ramp = if flagged(v) { far } else { -far };
    }
}

#[derive(Default)]
pub struct Bridges {
    verts: Vec<BridgeVert>,
    spans: Vec<BridgeSpan>,
    piers: Vec<BridgePier>,
    bx0: i32,
    bz0: i32,
    bw: i32,
    bh: i32,
    seg_offsets: Vec<u32>,
    /// Packed `(span_idx << 12) | seg_idx`.
    seg_ids: Vec<u32>,
    pier_offsets: Vec<u32>,
    pier_ids: Vec<u32>,
    /// Max bridge top cell (+ barrier) per spatial bucket for O(buckets) `bay::span` height bounds.
    bucket_max_y: Vec<i16>,
    /// 1 if bucket lies within ~150 m of any motorway bridge/viaduct corridor (scopes steep-embankment cleanup).
    bucket_near_motorway: Vec<u8>,
}

impl Bridges {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        if bytes.len() < 20 || bytes.len() > 64 << 20 {
            return None;
        }
        let rd_i32 = |o: usize| i32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
        let rd_u16 = |o: usize| u16::from_le_bytes([bytes[o], bytes[o + 1]]);
        let rd_i16 = |o: usize| i16::from_le_bytes([bytes[o], bytes[o + 1]]);
        if rd_i32(0) != BRIDGE_MAGIC || rd_i32(4) != BRIDGE_VERSION {
            return None;
        }
        let n_spans = usize::try_from(rd_i32(8)).ok()?;
        let n_verts = usize::try_from(rd_i32(12)).ok()?;
        let n_piers = usize::try_from(rd_i32(16)).ok()?;
        if n_spans > MAX_SPANS || n_verts > MAX_TOTAL_VERTS || n_piers > MAX_PIERS {
            return None;
        }
        if n_spans == 0 && n_piers == 0 {
            return Some(Self::default());
        }

        let mut verts = Vec::with_capacity(n_verts);
        let mut spans = Vec::with_capacity(n_spans);
        let mut off = 20usize;
        let (mut min_bx, mut max_bx) = (i32::MAX, i32::MIN);
        let (mut min_bz, mut max_bz) = (i32::MAX, i32::MIN);

        let record_box = |x0: i32, z0: i32, x1: i32, z1: i32, min_bx: &mut i32, max_bx: &mut i32, min_bz: &mut i32, max_bz: &mut i32| {
            *min_bx = (*min_bx).min(x0 >> BUCKET_SHIFT);
            *max_bx = (*max_bx).max(x1 >> BUCKET_SHIFT);
            *min_bz = (*min_bz).min(z0 >> BUCKET_SHIFT);
            *max_bz = (*max_bz).max(z1 >> BUCKET_SHIFT);
        };

        for _ in 0..n_spans {
            if off + 8 > bytes.len() {
                return None;
            }
            let flags = rd_u16(off);
            let thick = bytes[off + 2].clamp(4, 40);
            let m = rd_u16(off + 4) as usize;
            off += 8;
            if !(2..=MAX_VERTS_PER_SPAN).contains(&m) {
                return None;
            }
            let need = off.checked_add(16)?.checked_add((m - 1).checked_mul(10)?)?;
            if need > bytes.len() || verts.len() + m > n_verts {
                return None;
            }
            let first = verts.len() as u32;
            let mut x = rd_i32(off);
            let mut z = rd_i32(off + 4);
            let mut y4 = rd_i32(off + 8);
            let hl0 = bytes[off + 12];
            let hr0 = bytes[off + 13];
            let vf0 = bytes[off + 14];
            off += 16;
            let pad0 = ((hl0.max(hr0) as i32) * 3) / 2 + 24;
            record_box(x - pad0, z - pad0, x + pad0, z + pad0, &mut min_bx, &mut max_bx, &mut min_bz, &mut max_bz);
            let mut arc = 0.0f32;
            verts.push(BridgeVert { x, z, y4, hl: hl0, hr: hr0, vflags: vf0, arc, ramp: 0.0 });
            for _ in 1..m {
                let dx = rd_i16(off) as i32;
                let dz = rd_i16(off + 2) as i32;
                let dy4 = rd_i16(off + 4) as i32;
                let hl = bytes[off + 6];
                let hr = bytes[off + 7];
                let vf = bytes[off + 8];
                off += 10;
                x = x.checked_add(dx)?;
                z = z.checked_add(dz)?;
                y4 = y4.checked_add(dy4)?;
                arc += ((dx * dx + dz * dz) as f32).sqrt();
                let pad = ((hl.max(hr) as i32) * 3) / 2 + 24;
                record_box(x - pad, z - pad, x + pad, z + pad, &mut min_bx, &mut max_bx, &mut min_bz, &mut max_bz);
                verts.push(BridgeVert { x, z, y4, hl, hr, vflags: vf, arc, ramp: 0.0 });
            }
            ramp_depths(&mut verts[first as usize..]);
            spans.push(BridgeSpan { first, count: m as u16, flags, thick, links: [NO_SPAN; MAX_LINKS], links_all: false });
        }

        let pier_need = off.checked_add(n_piers.checked_mul(20)?)?;
        if pier_need != bytes.len() || verts.len() != n_verts {
            return None;
        }
        let mut piers = Vec::with_capacity(n_piers);
        for _ in 0..n_piers {
            let x = rd_i32(off);
            let z = rd_i32(off + 4);
            let y_top = rd_i16(off + 8);
            let y_bot = rd_i16(off + 10);
            let rad = bytes[off + 12];
            let nx = bytes[off + 13] as i8;
            let nz = bytes[off + 14] as i8;
            let cap_l = bytes[off + 16];
            let cap_r = bytes[off + 17];
            off += 20;
            let reach = (rad as i32).max(cap_l.max(cap_r) as i32) + 12;
            record_box(x - reach, z - reach, x + reach, z + reach, &mut min_bx, &mut max_bx, &mut min_bz, &mut max_bz);
            piers.push(BridgePier { x, z, y_top, y_bot, rad, nx, nz, cap_l, cap_r });
        }

        let bw = max_bx.checked_sub(min_bx)?.checked_add(1)?;
        let bh = max_bz.checked_sub(min_bz)?.checked_add(1)?;
        let n_buckets = usize::try_from(bw).ok()?.checked_mul(usize::try_from(bh).ok()?)?;
        if bw <= 0 || bh <= 0 || n_buckets > 4_000_000 {
            return None;
        }

        // 2-pass CSR for segments + bucket max height + motorway corridor mask
        let mut seg_counts = vec![0u32; n_buckets];
        let mut bucket_max_y = vec![i16::MIN; n_buckets];
        let mut bucket_near_motorway = vec![0u8; n_buckets];
        for sp in &spans {
            let start = sp.first as usize;
            let segs = (sp.count as usize).saturating_sub(1);
            let is_mw = (sp.flags & FLAG_MOTORWAY) != 0;
            for si in 0..segs {
                let a = verts[start + si];
                let b = verts[start + si + 1];
                let pad = ((a.hl.max(a.hr).max(b.hl).max(b.hr) as i32) * 3) / 2 + 24;
                let x0 = (((a.x.min(b.x) - pad) >> BUCKET_SHIFT) - min_bx).clamp(0, bw - 1);
                let x1 = (((a.x.max(b.x) + pad) >> BUCKET_SHIFT) - min_bx).clamp(0, bw - 1);
                let z0 = (((a.z.min(b.z) - pad) >> BUCKET_SHIFT) - min_bz).clamp(0, bh - 1);
                let z1 = (((a.z.max(b.z) + pad) >> BUCKET_SHIFT) - min_bz).clamp(0, bh - 1);
                let top_hi = ((a.y4.max(b.y4) >> 2) + 14).clamp(-32767, 32767) as i16;
                for bz in z0..=z1 {
                    let row = (bz * bw) as usize;
                    for bx in x0..=x1 {
                        let idx = row + bx as usize;
                        seg_counts[idx] += 1;
                        if top_hi > bucket_max_y[idx] {
                            bucket_max_y[idx] = top_hi;
                        }
                    }
                }
                if is_mw {
                    let mx0 = (x0 - 6).max(0);
                    let mx1 = (x1 + 6).min(bw - 1);
                    let mz0 = (z0 - 6).max(0);
                    let mz1 = (z1 + 6).min(bh - 1);
                    for bz in mz0..=mz1 {
                        let row = (bz * bw) as usize;
                        for bx in mx0..=mx1 {
                            bucket_near_motorway[row + bx as usize] = 1;
                        }
                    }
                }
            }
        }
        let mut seg_offsets = Vec::with_capacity(n_buckets + 1);
        let mut total_segs = 0u32;
        for &c in &seg_counts {
            seg_offsets.push(total_segs);
            total_segs = total_segs.checked_add(c)?;
        }
        seg_offsets.push(total_segs);
        let mut seg_cursor = seg_offsets[..n_buckets].to_vec();
        let mut seg_ids = vec![0u32; total_segs as usize];
        for (spi, sp) in spans.iter().enumerate() {
            let start = sp.first as usize;
            let segs = (sp.count as usize).saturating_sub(1);
            for si in 0..segs {
                let a = verts[start + si];
                let b = verts[start + si + 1];
                let pad = ((a.hl.max(a.hr).max(b.hl).max(b.hr) as i32) * 3) / 2 + 24;
                let x0 = (((a.x.min(b.x) - pad) >> BUCKET_SHIFT) - min_bx).clamp(0, bw - 1);
                let x1 = (((a.x.max(b.x) + pad) >> BUCKET_SHIFT) - min_bx).clamp(0, bw - 1);
                let z0 = (((a.z.min(b.z) - pad) >> BUCKET_SHIFT) - min_bz).clamp(0, bh - 1);
                let z1 = (((a.z.max(b.z) + pad) >> BUCKET_SHIFT) - min_bz).clamp(0, bh - 1);
                let id = ((spi as u32) << 12) | (si as u32);
                for bz in z0..=z1 {
                    let row = (bz * bw) as usize;
                    for bx in x0..=x1 {
                        let idx = row + bx as usize;
                        let slot = seg_cursor[idx] as usize;
                        seg_ids[slot] = id;
                        seg_cursor[idx] = (slot + 1) as u32;
                    }
                }
            }
        }

        link_spans(&mut spans, &verts, &seg_offsets, &seg_ids, min_bx, min_bz, bw, bh);

        // 2-pass CSR for piers
        let mut pier_counts = vec![0u32; n_buckets];
        for p in &piers {
            let reach = (p.rad as i32).max(p.cap_l.max(p.cap_r) as i32) + 12;
            let x0 = ((p.x - reach) >> BUCKET_SHIFT) - min_bx;
            let x1 = ((p.x + reach) >> BUCKET_SHIFT) - min_bx;
            let z0 = ((p.z - reach) >> BUCKET_SHIFT) - min_bz;
            let z1 = ((p.z + reach) >> BUCKET_SHIFT) - min_bz;
            for bz in z0..=z1 {
                let row = (bz * bw) as usize;
                for bx in x0..=x1 {
                    let idx = row + bx as usize;
                    pier_counts[idx] += 1;
                    if p.y_top > bucket_max_y[idx] {
                        bucket_max_y[idx] = p.y_top;
                    }
                }
            }
        }
        let mut pier_offsets = Vec::with_capacity(n_buckets + 1);
        let mut total_piers = 0u32;
        for &c in &pier_counts {
            pier_offsets.push(total_piers);
            total_piers = total_piers.checked_add(c)?;
        }
        pier_offsets.push(total_piers);
        let mut pier_cursor = pier_offsets[..n_buckets].to_vec();
        let mut pier_ids = vec![0u32; total_piers as usize];
        for (pi, p) in piers.iter().enumerate() {
            let reach = (p.rad as i32).max(p.cap_l.max(p.cap_r) as i32) + 12;
            let x0 = ((p.x - reach) >> BUCKET_SHIFT) - min_bx;
            let x1 = ((p.x + reach) >> BUCKET_SHIFT) - min_bx;
            let z0 = ((p.z - reach) >> BUCKET_SHIFT) - min_bz;
            let z1 = ((p.z + reach) >> BUCKET_SHIFT) - min_bz;
            for bz in z0..=z1 {
                let row = (bz * bw) as usize;
                for bx in x0..=x1 {
                    let idx = row + bx as usize;
                    let slot = pier_cursor[idx] as usize;
                    pier_ids[slot] = pi as u32;
                    pier_cursor[idx] = (slot + 1) as u32;
                }
            }
        }

        Some(Self {
            verts,
            spans,
            piers,
            bx0: min_bx,
            bz0: min_bz,
            bw,
            bh,
            seg_offsets,
            seg_ids,
            pier_offsets,
            pier_ids,
            bucket_max_y,
            bucket_near_motorway,
        })
    }

    pub fn span_count(&self) -> usize {
        self.spans.len()
    }

    /// True if `(x, z)` lies within ~150 m of a surveyed motorway bridge/viaduct corridor.
    #[inline]
    pub fn near_motorway(&self, x: i32, z: i32) -> bool {
        if self.bw <= 0 || self.bh <= 0 {
            return false;
        }
        let bx = (x >> BUCKET_SHIFT) - self.bx0;
        let bz = (z >> BUCKET_SHIFT) - self.bz0;
        if bx < 0 || bx >= self.bw || bz < 0 || bz >= self.bh {
            return false;
        }
        self.bucket_near_motorway[(bz * self.bw + bx) as usize] != 0
    }

    /// True if any part of `[x0, x1] x [z0, z1]` touches a motorway bridge/viaduct corridor.
    pub fn near_motorway_box(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> bool {
        if self.bw <= 0 || self.bh <= 0 {
            return false;
        }
        let bx0 = ((x0 >> BUCKET_SHIFT) - self.bx0).max(0);
        let bx1 = ((x1 >> BUCKET_SHIFT) - self.bx0).min(self.bw - 1);
        let bz0 = ((z0 >> BUCKET_SHIFT) - self.bz0).max(0);
        let bz1 = ((z1 >> BUCKET_SHIFT) - self.bz0).min(self.bh - 1);
        if bx0 > bx1 || bz0 > bz1 {
            return false;
        }
        for bz in bz0..=bz1 {
            let row = (bz * self.bw) as usize;
            for bx in bx0..=bx1 {
                if self.bucket_near_motorway[row + bx as usize] != 0 {
                    return true;
                }
            }
        }
        false
    }

    /// Maximum bridge/pier height within world cell box `[x0, x1) x [z0, z1)` for `bay::span`.
    pub fn max_y_in(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> i32 {
        if self.bw <= 0 || self.bh <= 0 {
            return i32::MIN;
        }
        let bx0 = (x0 >> BUCKET_SHIFT).max(self.bx0);
        let bx1 = ((x1 - 1) >> BUCKET_SHIFT).min(self.bx0 + self.bw - 1);
        let bz0 = (z0 >> BUCKET_SHIFT).max(self.bz0);
        let bz1 = ((z1 - 1) >> BUCKET_SHIFT).min(self.bz0 + self.bh - 1);
        if bx0 > bx1 || bz0 > bz1 {
            return i32::MIN;
        }
        let mut hi = i16::MIN;
        for bz in bz0..=bz1 {
            let row = ((bz - self.bz0) * self.bw) as usize;
            for bx in bx0..=bx1 {
                let v = self.bucket_max_y[row + (bx - self.bx0) as usize];
                if v > hi {
                    hi = v;
                }
            }
        }
        if hi == i16::MIN { i32::MIN } else { hi as i32 }
    }

    fn eval_of(&self, span_idx: usize, seg_idx: usize) -> Option<BridgeSegEval> {
        let sp = self.spans[span_idx];
        let start = sp.first as usize;
        let count = sp.count as usize;
        let a = self.verts[start + seg_idx];
        let b = self.verts[start + seg_idx + 1];
        let ax = a.x as f32;
        let az = a.z as f32;
        let bx = b.x as f32;
        let bz = b.z as f32;
        let dx = bx - ax;
        let dz = bz - az;
        let len2 = dx * dx + dz * dz;
        if len2 <= 1e-4 {
            return None;
        }
        let len = len2.sqrt();
        let inv_len = 1.0 / len;
        let (ux, uz) = (dx * inv_len, dz * inv_len);
        let (nx, nz) = (-uz, ux);

        // Compute exact Voronoi bisector plane normals at interior vertices so consecutive slabs share
        // the exact diagonal cut across the full width: zero pie-slice cracks on curves, zero protruding
        // semicircles past span ends, zero mid-deck ledges, and zero transverse barriers.
        let (ta_x, ta_z) = if seg_idx > 0 {
            let p = self.verts[start + seg_idx - 1];
            let (pdx, pdz) = ((a.x - p.x) as f32, (a.z - p.z) as f32);
            let plen = (pdx * pdx + pdz * pdz).sqrt();
            if plen > 1e-2 {
                let (pux, puz) = (pdx / plen, pdz / plen);
                if pux * ux + puz * uz > 0.25 {
                    let (sx, sz) = (pux + ux, puz + uz);
                    let sl = (sx * sx + sz * sz).sqrt();
                    (sx / sl, sz / sl)
                } else {
                    (ux, uz)
                }
            } else {
                (ux, uz)
            }
        } else {
            (ux, uz)
        };
        let (tb_x, tb_z) = if seg_idx + 2 < count {
            let n = self.verts[start + seg_idx + 2];
            let (ndx, ndz) = ((n.x - b.x) as f32, (n.z - b.z) as f32);
            let nlen = (ndx * ndx + ndz * ndz).sqrt();
            if nlen > 1e-2 {
                let (nux, nuz) = (ndx / nlen, ndz / nlen);
                if ux * nux + uz * nuz > 0.25 {
                    let (sx, sz) = (ux + nux, uz + nuz);
                    let sl = (sx * sx + sz * sz).sqrt();
                    (sx / sl, sz / sl)
                } else {
                    (ux, uz)
                }
            } else {
                (ux, uz)
            }
        } else {
            (ux, uz)
        };

        let ext_start = if seg_idx > 0 {
            0.05
        } else if (sp.flags & FLAG_CAP_START) != 0 {
            10.0
        } else {
            0.0
        };
        let ext_end = if seg_idx + 2 < count {
            0.05
        } else if (sp.flags & FLAG_CAP_END) != 0 {
            10.0
        } else {
            0.0
        };
        let pad = (a.hl.max(a.hr).max(b.hl).max(b.hr) as f32) * 1.45 + 16.0;
        Some(BridgeSegEval {
            ax,
            az,
            bx,
            bz,
            len,
            nx,
            nz,
            ta_x,
            ta_z,
            tb_x,
            tb_z,
            ext_start,
            ext_end,
            y4_a: a.y4 as f32,
            y4_b: b.y4 as f32,
            hl_a: a.hl as f32,
            hr_a: a.hr as f32,
            hl_b: b.hl as f32,
            hr_b: b.hr as f32,
            vf_a: a.vflags,
            vf_b: b.vflags,
            ramp_a: a.ramp,
            ramp_b: b.ramp,
            arc_a: a.arc,
            flags: sp.flags,
            thick: sp.thick as i32,
            span: span_idx as u16,
            links: sp.links,
            links_all: sp.links_all,
            min_x: ax.min(bx) - pad,
            max_x: ax.max(bx) + pad,
            min_z: az.min(bz) - pad,
            max_z: az.max(bz) + pad,
        })
    }

    /// Hoist all bridge segments and piers touching `[x0, x1] x [z0, z1]` for one sector column.
    pub fn for_box(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> (Vec<BridgeSegEval>, Vec<BridgePier>) {
        if self.bw <= 0 || self.bh <= 0 {
            return (Vec::new(), Vec::new());
        }
        let bx0 = (x0 >> BUCKET_SHIFT).max(self.bx0);
        let bx1 = (x1 >> BUCKET_SHIFT).min(self.bx0 + self.bw - 1);
        let bz0 = (z0 >> BUCKET_SHIFT).max(self.bz0);
        let bz1 = (z1 >> BUCKET_SHIFT).min(self.bz0 + self.bh - 1);
        if bx0 > bx1 || bz0 > bz1 {
            return (Vec::new(), Vec::new());
        }
        let mut s_ids = Vec::new();
        let mut p_ids = Vec::new();
        for bz in bz0..=bz1 {
            let row = ((bz - self.bz0) * self.bw) as usize;
            for bx in bx0..=bx1 {
                let idx = row + (bx - self.bx0) as usize;
                let slo = self.seg_offsets[idx] as usize;
                let shi = self.seg_offsets[idx + 1] as usize;
                if slo < shi {
                    s_ids.extend_from_slice(&self.seg_ids[slo..shi]);
                }
                let plo = self.pier_offsets[idx] as usize;
                let phi = self.pier_offsets[idx + 1] as usize;
                if plo < phi {
                    p_ids.extend_from_slice(&self.pier_ids[plo..phi]);
                }
            }
        }
        let (fx0, fz0, fx1, fz1) = (x0 as f32, z0 as f32, x1 as f32, z1 as f32);
        let mut segs = Vec::new();
        if !s_ids.is_empty() {
            s_ids.sort_unstable();
            s_ids.dedup();
            segs.reserve(s_ids.len());
            for packed in s_ids {
                let spi = (packed >> 12) as usize;
                let si = (packed & 0xfff) as usize;
                if let Some(e) = self.eval_of(spi, si) {
                    if e.max_x >= fx0 && e.min_x <= fx1 && e.max_z >= fz0 && e.min_z <= fz1 {
                        segs.push(e);
                    }
                }
            }
        }
        let mut piers = Vec::new();
        if !p_ids.is_empty() {
            p_ids.sort_unstable();
            p_ids.dedup();
            piers.reserve(p_ids.len());
            for pid in p_ids {
                let p = self.piers[pid as usize];
                let reach = (p.rad as i32).max(p.cap_l.max(p.cap_r) as i32) + 10;
                if p.x + reach >= x0 && p.x - reach <= x1 && p.z + reach >= z0 && p.z - reach <= z1 {
                    piers.push(p);
                }
            }
        }
        (segs, piers)
    }

    /// Point query for single-column lookups (`column`, `kind_single`, `solid_single`, `under`, `bridge_y_at`).
    pub fn eval_point(&self, px: f32, pz: f32, size: i32) -> ColumnBridges {
        if self.bw <= 0 || self.bh <= 0 {
            return ColumnBridges::EMPTY;
        }
        let bx = (px.floor() as i32) >> BUCKET_SHIFT;
        let bz = (pz.floor() as i32) >> BUCKET_SHIFT;
        if bx < self.bx0 || bx >= self.bx0 + self.bw || bz < self.bz0 || bz >= self.bz0 + self.bh {
            return ColumnBridges::EMPTY;
        }
        let idx = ((bz - self.bz0) * self.bw + (bx - self.bx0)) as usize;
        let slo = self.seg_offsets[idx] as usize;
        let shi = self.seg_offsets[idx + 1] as usize;
        let plo = self.pier_offsets[idx] as usize;
        let phi = self.pier_offsets[idx + 1] as usize;
        if slo == shi && plo == phi {
            return ColumnBridges::EMPTY;
        }
        let mut out = ColumnBridges::EMPTY;
        for &packed in &self.seg_ids[slo..shi] {
            let spi = (packed >> 12) as usize;
            let si = (packed & 0xfff) as usize;
            if let Some(e) = self.eval_of(spi, si) {
                eval_seg_into(&e, px, pz, size, &mut out);
            }
        }
        if size <= 16 {
            for &pid in &self.pier_ids[plo..phi] {
                eval_pier_into(&self.piers[pid as usize], px, pz, size, &mut out);
            }
        }
        out
    }

    /// Return the bridge driving surface cell top (`top_g + 1`, matching `feet_at`) at `(x, z)` matching `layer_hint`,
    /// or `i32::MIN` when no deck at that layer covers `(x, z)`.
    /// Used by `street.ts` so vehicles on `layer=2` stay on the upper flyover, vehicles on `layer=1` stay on the
    /// lower viaduct, and vehicles on `layer=0` ride over untagged overpasses (`way 31487923`) without snapping up
    /// onto overhead `layer >= 1` bridges!
    pub fn deck_y_for_layer(&self, x: i32, z: i32, layer_hint: i32) -> i32 {
        self.deck_for_layer(x, z, layer_hint).map_or(i32::MIN, |(y, _)| y)
    }

    /// `deck_y_for_layer`'s answer with how many layers off the hint the deck it found is (0: the road's own).
    pub fn deck_for_layer(&self, x: i32, z: i32, layer_hint: i32) -> Option<(i32, i32)> {
        self.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1).deck_for_layer(layer_hint)
    }

    /// Pack all bridge segments and piers within `BRIDGE_REACH` (512 m) of `(x, z)` into a flat `f32` storage buffer
    /// with a `BRIDGE_SIDE x BRIDGE_SIDE` coarse spatial grid (2 words/bin: list descriptor + packed Y bounds)
    /// so the GPU visibility pass draws straight lane lines, barriers, wing soffits, and piers at any bearing (#2839, #2842).
    pub fn pack_field(&self, x: i32, z: i32, out: &mut Vec<f32>) {
        out.clear();
        if self.bw <= 0 || self.bh <= 0 || (self.spans.is_empty() && self.piers.is_empty()) {
            out.resize(4, 0.0);
            return;
        }
        let cx = x - BRIDGE_REACH;
        let cz = z - BRIDGE_REACH;
        let span_w = (BRIDGE_SIDE as i32) * BRIDGE_BIN;
        let x1 = cx + span_w;
        let z1 = cz + span_w;
        let bx0 = (cx >> BUCKET_SHIFT).max(self.bx0);
        let bx1 = (x1 >> BUCKET_SHIFT).min(self.bx0 + self.bw - 1);
        let bz0 = (cz >> BUCKET_SHIFT).max(self.bz0);
        let bz1 = (z1 >> BUCKET_SHIFT).min(self.bz0 + self.bh - 1);
        if bx0 > bx1 || bz0 > bz1 {
            out.resize(4, 0.0);
            return;
        }
        let mut s_ids = Vec::new();
        let mut p_ids = Vec::new();
        for bz in bz0..=bz1 {
            let row = ((bz - self.bz0) * self.bw) as usize;
            for bx in bx0..=bx1 {
                let idx = row + (bx - self.bx0) as usize;
                let slo = self.seg_offsets[idx] as usize;
                let shi = self.seg_offsets[idx + 1] as usize;
                if slo < shi {
                    s_ids.extend_from_slice(&self.seg_ids[slo..shi]);
                }
                let plo = self.pier_offsets[idx] as usize;
                let phi = self.pier_offsets[idx + 1] as usize;
                if plo < phi {
                    p_ids.extend_from_slice(&self.pier_ids[plo..phi]);
                }
            }
        }
        if s_ids.is_empty() && p_ids.is_empty() {
            out.resize(4, 0.0);
            return;
        }
        s_ids.sort_unstable();
        s_ids.dedup();
        p_ids.sort_unstable();
        p_ids.dedup();

        const HEAD: usize = BRIDGE_HEAD;
        const CELLS: usize = BRIDGE_SIDE * BRIDGE_SIDE;
        const GRID_WORDS: usize = CELLS * 2;
        let max_bin = (BRIDGE_SLOTS - 1) as u16;
        let mut counts = vec![0u16; CELLS];
        let mut min_ys = vec![i32::MAX; CELLS];
        let mut max_ys = vec![i32::MIN; CELLS];
        let mut pairs: Vec<(u16, u16)> = Vec::new();
        let mut kept: Vec<[f32; BRIDGE_SEG]> = Vec::new();
        let mut kept_piers: Vec<[f32; BRIDGE_PIER]> = Vec::new();
        let mut words = HEAD + GRID_WORDS;
        let fcx = cx as f32;
        let fcz = cz as f32;
        let fspan = span_w as f32;
        let inv_bin = 1.0 / (BRIDGE_BIN as f32);
        // Reserve room for piers so dense viaduct interchanges never starve pier records.
        let pier_reserve = p_ids.len().min(600) * (BRIDGE_PIER + 4);
        let seg_cap = BRIDGE_CAPACITY.saturating_sub(pier_reserve);

        let ext_code = |ext: f32| -> u32 {
            if ext > 1.0 { 2 } else if ext > 0.01 { 1 } else { 0 }
        };

        for packed in s_ids {
            let spi = (packed >> 12) as usize;
            let si = (packed & 0xfff) as usize;
            let Some(e) = self.eval_of(spi, si) else { continue };
            let ax = e.ax - fcx;
            let az = e.az - fcz;
            let bx = e.bx - fcx;
            let bz = e.bz - fcz;
            let inv_len = 1.0 / e.len;
            let ux = (bx - ax) * inv_len;
            let uz = (bz - az) * inv_len;
            let aex = ax - ux * e.ext_start;
            let aez = az - uz * e.ext_start;
            let bex = bx + ux * e.ext_end;
            let bez = bz + uz * e.ext_end;
            let c0x = aex + e.nx * e.hl_a;
            let c0z = aez + e.nz * e.hl_a;
            let c1x = aex - e.nx * e.hr_a;
            let c1z = aez - e.nz * e.hr_a;
            let c2x = bex + e.nx * e.hl_b;
            let c2z = bez + e.nz * e.hl_b;
            let c3x = bex - e.nx * e.hr_b;
            let c3z = bez - e.nz * e.hr_b;
            let pad = 24.0f32;
            let min_x = c0x.min(c1x).min(c2x).min(c3x) - pad;
            let max_x = c0x.max(c1x).max(c2x).max(c3x) + pad;
            let min_z = c0z.min(c1z).min(c2z).min(c3z) - pad;
            let max_z = c0z.max(c1z).max(c2z).max(c3z) + pad;
            if max_x < 0.0 || min_x >= fspan || max_z < 0.0 || min_z >= fspan {
                continue;
            }
            let gx0 = (min_x * inv_bin).floor().max(0.0) as usize;
            let gx1 = (max_x * inv_bin).floor().min((BRIDGE_SIDE - 1) as f32) as usize;
            let gz0 = (min_z * inv_bin).floor().max(0.0) as usize;
            let gz1 = (max_z * inv_bin).floor().min((BRIDGE_SIDE - 1) as f32) as usize;
            let mut uses = 0usize;
            for gz in gz0..=gz1 {
                let row = gz * BRIDGE_SIDE;
                for gx in gx0..=gx1 {
                    if counts[row + gx] < max_bin {
                        uses += 1;
                    }
                }
            }
            if uses == 0 {
                continue;
            }
            if words + uses + BRIDGE_SEG > seg_cap || kept.len() >= u16::MAX as usize {
                break;
            }
            let ya = e.y4_a * 0.25 + 1.0;
            let yb = e.y4_b * 0.25 + 1.0;
            let seg_min_y = (ya.min(yb).floor() as i32) - e.thick - 4;
            let seg_max_y = (ya.max(yb).ceil() as i32) + 12;
            let id = kept.len() as u16;
            for gz in gz0..=gz1 {
                let row = gz * BRIDGE_SIDE;
                for gx in gx0..=gx1 {
                    let k = row + gx;
                    if counts[k] < max_bin {
                        counts[k] += 1;
                        if seg_min_y < min_ys[k] {
                            min_ys[k] = seg_min_y;
                        }
                        if seg_max_y > max_ys[k] {
                            max_ys[k] = seg_max_y;
                        }
                        pairs.push((k as u16, id));
                        words += 1;
                    }
                }
            }
            let lanes = (((e.flags >> 6) & 7) as u32).max(1);
            let flags_bits = u32::from((e.flags & FLAG_MOTORWAY) != 0)
                | (u32::from((e.flags & FLAG_BARRIER_L) != 0) << 1)
                | (u32::from((e.flags & FLAG_BARRIER_R) != 0) << 2)
                | (u32::from((e.flags & FLAG_TWO_WAY) != 0) << 3)
                | (u32::from((e.flags & FLAG_AGAINST) != 0) << 4)
                | (ext_code(e.ext_start) << 5)
                | (ext_code(e.ext_end) << 7)
                | ((lanes & 7) << 9)
                | ((u32::from(e.vf_a) & 7) << 12)
                | ((u32::from(e.vf_b) & 7) << 15)
                | (((e.thick.clamp(4, 40)) as u32 & 63) << 18);
            kept.push([
                ax, az, bx, bz,
                e.ta_x, e.ta_z, e.tb_x, e.tb_z,
                ya, yb,
                e.hl_a, e.hr_a, e.hl_b, e.hr_b,
                e.arc_a,
                flags_bits as f32,
            ]);
            words += BRIDGE_SEG;
        }

        // Pack piers strictly after segments so every bin list holds all segment IDs (< seg_count) before pier IDs (>= seg_count).
        let seg_count = kept.len();
        for pid in p_ids {
            let p = self.piers[pid as usize];
            let px = p.x as f32 - fcx;
            let pz = p.z as f32 - fcz;
            let reach = f32::from(p.rad).max(f32::from(p.cap_l.max(p.cap_r))) + 16.0;
            let min_x = px - reach;
            let max_x = px + reach;
            let min_z = pz - reach;
            let max_z = pz + reach;
            if max_x < 0.0 || min_x >= fspan || max_z < 0.0 || min_z >= fspan {
                continue;
            }
            let gx0 = (min_x * inv_bin).floor().max(0.0) as usize;
            let gx1 = (max_x * inv_bin).floor().min((BRIDGE_SIDE - 1) as f32) as usize;
            let gz0 = (min_z * inv_bin).floor().max(0.0) as usize;
            let gz1 = (max_z * inv_bin).floor().min((BRIDGE_SIDE - 1) as f32) as usize;
            let mut uses = 0usize;
            for gz in gz0..=gz1 {
                let row = gz * BRIDGE_SIDE;
                for gx in gx0..=gx1 {
                    if counts[row + gx] < max_bin {
                        uses += 1;
                    }
                }
            }
            if uses == 0 {
                continue;
            }
            if words + uses + BRIDGE_PIER > BRIDGE_CAPACITY || seg_count + kept_piers.len() >= u16::MAX as usize {
                break;
            }
            let pier_min_y = i32::from(p.y_bot) - 2;
            let pier_max_y = i32::from(p.y_top) + 2;
            let id = (seg_count + kept_piers.len()) as u16;
            for gz in gz0..=gz1 {
                let row = gz * BRIDGE_SIDE;
                for gx in gx0..=gx1 {
                    let k = row + gx;
                    if counts[k] < max_bin {
                        counts[k] += 1;
                        if pier_min_y < min_ys[k] {
                            min_ys[k] = pier_min_y;
                        }
                        if pier_max_y > max_ys[k] {
                            max_ys[k] = pier_max_y;
                        }
                        pairs.push((k as u16, id));
                        words += 1;
                    }
                }
            }
            let rnx = f32::from(p.nx);
            let rnz = f32::from(p.nz);
            let nlen = (rnx * rnx + rnz * rnz).sqrt();
            let (cnx, cnz) = if nlen > 1e-4 { (rnx / nlen, rnz / nlen) } else { (1.0, 0.0) };
            let cap_lr = (u32::from(p.cap_l) | (u32::from(p.cap_r) << 8)) as f32;
            kept_piers.push([
                px,
                pz,
                f32::from(p.y_top),
                f32::from(p.y_bot),
                f32::from(p.rad),
                cnx,
                cnz,
                cap_lr,
            ]);
            words += BRIDGE_PIER;
        }

        if kept.is_empty() && kept_piers.is_empty() {
            out.resize(4, 0.0);
            return;
        }
        let first_seg = words - kept.len() * BRIDGE_SEG - kept_piers.len() * BRIDGE_PIER;
        let first_pier = first_seg + kept.len() * BRIDGE_SEG;
        out.resize(words, 0.0);
        out[0] = fcx;
        out[1] = fcz;
        out[2] = BRIDGE_SIDE as f32;
        out[3] = first_seg as f32;
        out[4] = first_pier as f32;
        out[5] = kept.len() as f32;
        out[6] = kept_piers.len() as f32;
        out[7] = 0.0;

        let mut offsets = vec![0u32; CELLS];
        let mut at = HEAD + GRID_WORDS;
        for k in 0..CELLS {
            let c = usize::from(counts[k]);
            if c > 0 {
                out[HEAD + k * 2] = (at * BRIDGE_SLOTS + c) as f32;
                let lo = (min_ys[k].div_euclid(2) + 512).clamp(0, 4095) as u32;
                let hi = (max_ys[k].div_euclid(2) + 1 + 512).clamp(0, 4095) as u32;
                out[HEAD + k * 2 + 1] = (lo | (hi << 12)) as f32;
                offsets[k] = at as u32;
                at += c;
            }
        }
        for &(bin, id) in &pairs {
            let dst = offsets[usize::from(bin)] as usize;
            out[dst] = f32::from(id);
            offsets[usize::from(bin)] = (dst + 1) as u32;
        }
        let mut sw = first_seg;
        for rec in &kept {
            out[sw..sw + BRIDGE_SEG].copy_from_slice(rec);
            sw += BRIDGE_SEG;
        }
        for rec in &kept_piers {
            out[sw..sw + BRIDGE_PIER].copy_from_slice(rec);
            sw += BRIDGE_PIER;
        }
    }
}

/// Evaluate hoisted sector bridge segments & piers for one column `(px, pz)`.
#[inline]
pub fn eval_slice(segs: &[BridgeSegEval], piers: &[BridgePier], px: f32, pz: f32, size: i32) -> ColumnBridges {
    if segs.is_empty() && piers.is_empty() {
        return ColumnBridges::EMPTY;
    }
    let mut out = ColumnBridges::EMPTY;
    for e in segs {
        if px >= e.min_x && px <= e.max_x && pz >= e.min_z && pz <= e.max_z {
            eval_seg_into(e, px, pz, size, &mut out);
        }
    }
    if size <= 16 {
        for p in piers {
            eval_pier_into(p, px, pz, size, &mut out);
        }
    }
    out
}

/// Record which spans meet: an end of one within `LINK_REACH` of a segment of the other, found through the bucket
/// grid (every segment is listed in each bucket within its pad, which exceeds the reach).
#[allow(clippy::too_many_arguments)]
fn link_spans(spans: &mut [BridgeSpan], verts: &[BridgeVert], seg_offsets: &[u32], seg_ids: &[u32], bx0: i32, bz0: i32, bw: i32, bh: i32) {
    let mut pairs: Vec<(u16, u16)> = Vec::new();
    for (spi, sp) in spans.iter().enumerate() {
        let first = sp.first as usize;
        for end in [first, first + sp.count as usize - 1] {
            let p = verts[end];
            let (bx, bz) = ((p.x >> BUCKET_SHIFT) - bx0, (p.z >> BUCKET_SHIFT) - bz0);
            if bx < 0 || bx >= bw || bz < 0 || bz >= bh {
                continue;
            }
            let idx = (bz * bw + bx) as usize;
            for &packed in &seg_ids[seg_offsets[idx] as usize..seg_offsets[idx + 1] as usize] {
                let (spj, si) = ((packed >> 12) as usize, (packed & 0xfff) as usize);
                if spj == spi {
                    continue;
                }
                let o = spans[spj].first as usize + si;
                let (a, b) = (verts[o], verts[o + 1]);
                let (dx, dz) = ((b.x - a.x) as f32, (b.z - a.z) as f32);
                let (px, pz) = ((p.x - a.x) as f32, (p.z - a.z) as f32);
                let len2 = dx * dx + dz * dz;
                let t = if len2 > 0.0 { ((px * dx + pz * dz) / len2).clamp(0.0, 1.0) } else { 0.0 };
                let (ex, ez) = (px - dx * t, pz - dz * t);
                if ex * ex + ez * ez <= LINK_REACH * LINK_REACH {
                    pairs.push((spi as u16, spj as u16));
                    pairs.push((spj as u16, spi as u16));
                }
            }
        }
    }
    pairs.sort_unstable();
    pairs.dedup();
    for (spi, spj) in pairs {
        let sp = &mut spans[spi as usize];
        match sp.links.iter_mut().find(|l| **l == NO_SPAN) {
            Some(slot) => *slot = spj,
            None => sp.links_all = true,
        }
    }
}

/// Two decks closer to parallel than this (|cos| of the angle between their lines, 15°) may be two carriageways.
const PARALLEL_COS: f32 = 0.966;
/// Lines further apart than this (cells, 6 m) are two carriageways side by side, not a ramp joining its road.
const PARALLEL_SEP: f32 = 60.0;

/// Whose a column in two overlapping decks of one level is when they are parallel carriageways: `Some(true)` deck
/// `a`'s, `Some(false)` deck `b`'s, `None` when the two are not such a pair and blend or wall as before.
///
/// A pair is two decks within 15° of parallel, their lines more than 6 m apart, one of them reaching over the other's
/// line: a survey that walked out onto the next carriageway (span 217 over Hwy 101 SB, #2265). Merging there laid a
/// wall or a cross slope across the other road's lanes. The overlap is split at the line midway between the two decks'
/// facing edges. A ramp joining its road (lines nearer than 6 m) and a fork are untouched, and so are two roads whose
/// edges only overlap short of both lines (#712), where the higher road's shut side is a wall.
fn parallel_split(a: &BridgeHit, b: &BridgeHit) -> Option<bool> {
    // Each deck's own normal (its `signed >= 0` side), from the outward normal on the column's side.
    let side = |d: &BridgeHit| if d.signed >= 0.0 { 1.0 } else { -1.0 };
    let (nax, naz) = (a.out_x * side(a), a.out_z * side(a));
    let (nbx, nbz) = (b.out_x * side(b), b.out_z * side(b));
    let k = nax * nbx + naz * nbz;
    if k.abs() < PARALLEL_COS {
        return None;
    }
    // Across `a`'s normal: `a`'s line at 0, the column at `a.signed`, `b`'s line at `pos_b`.
    let pos_b = a.signed - b.signed * k;
    let sep = pos_b.abs();
    if sep <= PARALLEL_SEP {
        return None;
    }
    let toward = pos_b.signum();
    // `a`'s edge on `b`'s side, and `b`'s edge on `a`'s side (`a`'s line lies at `-pos_b * k` across `b`'s normal).
    let reach_a = if toward > 0.0 { a.hl } else { a.hr };
    let reach_b = if -pos_b * k >= 0.0 { b.hl } else { b.hr };
    if reach_a <= sep && reach_b <= sep {
        return None;
    }
    let edge_a = toward * reach_a;
    let edge_b = pos_b - toward * reach_b;
    let mid = 0.5 * (edge_a + edge_b);
    Some((a.signed - mid) * toward < 0.0)
}

#[inline]
fn eval_seg_into(e: &BridgeSegEval, px: f32, pz: f32, size: i32, out: &mut ColumnBridges) {
    let ax_dx = px - e.ax;
    let ax_dz = pz - e.az;
    let d_a = ax_dx * e.ta_x + ax_dz * e.ta_z;
    if d_a < -e.ext_start {
        return;
    }
    let d_b = (e.bx - px) * e.tb_x + (e.bz - pz) * e.tb_z;
    if d_b < -e.ext_end {
        return;
    }

    let da_pos = d_a.max(0.0);
    let db_pos = d_b.max(0.0);
    let denom = da_pos + db_pos;
    let t = if denom > 1e-4 { (da_pos / denom).clamp(0.0, 1.0) } else { 0.0 };

    let hl = e.hl_a + (e.hl_b - e.hl_a) * t;
    let hr = e.hr_a + (e.hr_b - e.hr_a) * t;
    let signed = ax_dx * e.nx + ax_dz * e.nz;
    let eff_half = if signed >= 0.0 { hl } else { hr };
    let abs_s = signed.abs();
    // Ensure thin decks stay visible at coarse LODs (size >= 8).
    let lod_pad = if size >= 8 { (size as f32) * 0.35 } else { 0.0 };
    if abs_s > eff_half + lod_pad {
        return;
    }
    let edge_dist = (eff_half - abs_s).max(0.0);

    let y4_f = e.y4_a + (e.y4_b - e.y4_a) * t;
    let top_g = (y4_f * 0.25 + 0.5).floor() as i32;
    let top4 = (y4_f + 4.0).round() as i32;
    // A span's own end at an elevated junction overlaps its neighbour by `ext` each way: its say fades in across
    // that overlap, so two spans that meet end to end share the joint and sum to one deck's worth.
    let fade = |d: f32, ext: f32| if ext > 1.0 { ((d + ext) / (2.0 * ext)).clamp(0.0, 1.0) } else { 1.0 };
    let weight = edge_dist * fade(d_a, e.ext_start) * fade(d_b, e.ext_end);
    let vf = if t < 0.5 { e.vf_a } else { e.vf_b };
    let ramp_in = (vf & VFLAG_RAMP_IN) != 0;
    let depth = e.ramp_a + (e.ramp_b - e.ramp_a) * t;
    let yields = {
        let u = (depth / YIELD_BLEND).clamp(0.0, 1.0);
        u * u * (3.0 - 2.0 * u)
    };
    let left_open = (vf & VFLAG_LEFT_OPEN) != 0 || (e.flags & FLAG_BARRIER_L == 0);
    let right_open = (vf & VFLAG_RIGHT_OPEN) != 0 || (e.flags & FLAG_BARRIER_R == 0);
    let side_open = if signed >= 0.0 { left_open } else { right_open };

    // Cantilevered box-girder wing taper along outer 1.2 m (12 cells) of the soffit
    let wing_lift = if !side_open && edge_dist < 12.0 {
        ((12.0 - edge_dist) * 0.52) as i32
    } else {
        0
    };
    let soffit = top_g - (e.thick - wing_lift).max(4);

    let barrier_w = if size >= 4 { size as f32 } else { 4.2 };
    let on_barrier = !side_open && !ramp_in && edge_dist < barrier_w;
    let is_motorway = (e.flags & FLAG_MOTORWAY) != 0;
    let on_sidewalk = !is_motorway && !side_open && !ramp_in && !on_barrier && edge_dist < 16.0;

    let hit = BridgeHit {
        top_g,
        top4,
        soffit,
        thick: e.thick,
        edge_dist,
        signed,
        hl,
        hr,
        along: e.arc_a + t * e.len,
        on_barrier,
        on_sidewalk,
        ramp_in,
        flags: e.flags,
        y4: y4_f,
        weight,
        walled: !side_open && !ramp_in,
        out_x: if signed >= 0.0 { e.nx } else { -e.nx },
        out_z: if signed >= 0.0 { e.nz } else { -e.nz },
        span: e.span,
        yields,
    };

    // Merge with an existing deck hit at the same vertical level (within 1.8 m = 18 cells) so curved joints and
    // flush ramp merges fuse seamlessly with ZERO internal barriers!
    for i in 0..out.deck_n as usize {
        if let Some(prev) = out.decks[i] {
            if (prev.top_g - hit.top_g).abs() <= 18 {
                // A wall between two roads a step apart (#712). Where the higher deck's shut edge lies inside the
                // lower deck, a real step under it, the column is the higher deck's alone, to its edge and the
                // barrier on it: what two decks more than 1.8 m apart already do. Blending there banked the higher
                // road's outer lane down to the lower one, and its barrier stood 0.2-0.4 m tall on the blend or not
                // at all, the lower deck's side being open. The lower deck's say fades out between `WALL_STEP` and
                // twice it, so the surface does not jump where a ramp comes away from its road. A level merge is
                // untouched, and so is a lower deck's shut edge inside a higher one: no wall in the upper lanes.
                // Two parallel carriageways, one deck surveyed so wide it reaches over the other's line (#2265): the
                // overlap is split at the line midway between their facing edges, each side the deck's own, unblended.
                // Decks of one junction (a fork, a merge, a ramp from a shared node) are never two carriageways: two
                // branches leaving one node can still overlap with their lines 6.8 m apart (spans 71 and 72), and a
                // split there stepped the outer lane by 0.85 m. They keep the blend.
                let linked = e.links_all || prev.span == e.span || e.links.contains(&prev.span);
                if let Some(a_owns) = if linked { None } else { parallel_split(&prev, &hit) } {
                    let owner = if a_owns { prev } else { hit };
                    out.decks[i] = Some(BridgeHit { soffit: prev.soffit.min(hit.soffit), ..owner });
                    return;
                }
                let step = (prev.y4 - hit.y4).abs() * 0.25;
                let (high, low) = if prev.y4 >= hit.y4 { (prev, hit) } else { (hit, prev) };
                // Where the higher deck's edge stands, counted from the lower deck's own line toward this column:
                // the two decks' near edges face each other across the column when the edge lies on this side of
                // that line; else the higher deck covers the line, and takes nothing.
                let facing = high.out_x * low.out_x + high.out_z * low.out_z < 0.0;
                let clear = if facing { low.signed.abs() - high.edge_dist } else { -1.0 };
                let owned = if high.walled {
                    ((step - WALL_STEP) / WALL_STEP).clamp(0.0, 1.0) * ((clear - WALL_CLEAR) / 4.0).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                if owned >= 1.0 || (owned > 0.0 && high.on_barrier) {
                    out.decks[i] = Some(BridgeHit { soffit: high.soffit.min(low.soffit), ..high });
                    return;
                }
                let (prev, hit) = if owned > 0.0 {
                    let fade = |d: BridgeHit| BridgeHit { weight: d.weight * if d.y4 < high.y4 { 1.0 - owned } else { 1.0 }, ..d };
                    (fade(prev), fade(hit))
                } else {
                    (prev, hit)
                };
                let merged_barrier = prev.on_barrier && hit.on_barrier;
                let merged_sidewalk = prev.on_sidewalk && hit.on_sidewalk;
                let merged_edge = prev.edge_dist.max(hit.edge_dist);
                let merged_soffit = prev.soffit.min(hit.soffit);
                let merged_ramp = prev.ramp_in || hit.ramp_in;
                // One driving surface where decks overlap (#712): each deck's height counts by how far inside it the
                // column is, so across an overlap the surface is a straight cross slope from one deck's height at
                // the other's edge to the other's at its own. (Taking the higher deck outright left a lip of up to
                // 0.7 m along a ramp's edge wherever it joined a mainline it had not yet come level with.) The
                // slope is the height between them over the overlap's width: a ramp surveyed 0.55 m over a mainline
                // it overlaps by 3 m still banks 17% there. Two edges at once: the higher.
                let weight = prev.weight + hit.weight;
                let y4 = if weight > 1e-3 { (prev.y4 * prev.weight + hit.y4 * hit.weight) / weight } else { prev.y4.max(hit.y4) };
                // A tail's yield counts as its height does: a mainline beside another span's ramp-in keeps its own.
                let yields = if weight > 1e-3 { (prev.yields * prev.weight + hit.yields * hit.weight) / weight } else { prev.yields.min(hit.yields) };
                // The paint, lanes and arc are the deck's the column is deeper inside (a motorway's over a street's).
                let keep_new = if hit.is_motorway() != prev.is_motorway() { hit.is_motorway() } else { hit.weight > prev.weight };
                let base = if keep_new { hit } else { prev };
                out.decks[i] = Some(BridgeHit {
                    top_g: (y4 * 0.25 + 0.5).floor() as i32,
                    top4: (y4 + 4.0).round() as i32,
                    y4,
                    weight,
                    soffit: merged_soffit,
                    edge_dist: merged_edge,
                    on_barrier: merged_barrier,
                    on_sidewalk: merged_sidewalk && !merged_barrier,
                    ramp_in: merged_ramp,
                    walled: prev.walled && hit.walled,
                    yields,
                    ..base
                });
                return;
            }
        }
    }

    // Distinct vertical level (double-deck viaduct or crossing flyover ramp): insert sorted bottom-to-top
    if (out.deck_n as usize) < 4 {
        let n = out.deck_n as usize;
        out.decks[n] = Some(hit);
        out.deck_n += 1;
        // Bubble into bottom-to-top order
        let mut k = n;
        while k > 0 {
            if out.decks[k].unwrap().top_g < out.decks[k - 1].unwrap().top_g {
                out.decks.swap(k, k - 1);
                k -= 1;
            } else {
                break;
            }
        }
    }
}

#[inline]
fn eval_pier_into(p: &BridgePier, px: f32, pz: f32, size: i32, out: &mut ColumnBridges) {
    let dx = px - p.x as f32;
    let dz = pz - p.z as f32;
    let rad = (p.rad as f32).max(size as f32 * 0.5);
    let ax = dx.abs();
    let az = dz.abs();
    // Octagonal chamfered Caltrans pier column shaft
    let in_shaft = ax <= rad && az <= rad && (ax + az) <= rad * 1.42;
    if in_shaft {
        push_pier(out, PierHit { y_bot: p.y_bot as i32, y_top: p.y_top as i32, is_cap_only: false });
        return;
    }
    // Transverse concrete bent cap directly beneath the box girder (y in [y_top - 8 ..= y_top])
    let nx = p.nx as f32 / 127.0;
    let nz = p.nz as f32 / 127.0;
    let along = dx * nx + dz * nz;
    let across = (dx * (-nz) + dz * nx).abs();
    let cap_half_thick = 7.0f32.max(size as f32 * 0.5);
    if across <= cap_half_thick && along >= -(p.cap_r as f32) && along <= (p.cap_l as f32) {
        let cap_bot = (p.y_top as i32 - 8).max(p.y_bot as i32);
        push_pier(out, PierHit { y_bot: cap_bot, y_top: p.y_top as i32, is_cap_only: true });
    }
}

#[inline]
fn push_pier(out: &mut ColumnBridges, hit: PierHit) {
    if (out.pier_n as usize) < 2 {
        out.piers[out.pier_n as usize] = Some(hit);
        out.pier_n += 1;
    }
}

/// Evaluate bridge decks and concrete viaduct piers at `(x, y, z)` for cell size `size`. Returns 0 (air) if none.
#[inline]
pub fn kind_at(cb: &ColumnBridges, ground_g: i32, mid: i32, size: i32) -> Kind {
    // 1. Check stacked bridge decks (highest priority over pier caps right at the soffit seam)
    for i in 0..cb.deck_n as usize {
        let Some(d) = cb.decks[i] else { continue };
        let top_solid = d.top_solid(ground_g);
        // A coarse cell is what its middle is, and a deck is thinner than one: between two middles the road was not there
        // at all, and a car ahead of the finer boxes drove over open water (#1972). One cell always holds it, the one
        // whose top is nearest the road's. Past 3.2 m it would shut the street beneath.
        let low = if size > 4 && size <= 32 { d.soffit.min(d.top_g - size + 1) } else { d.soffit };
        if mid < low || mid > top_solid {
            continue;
        }
        // Flush abutment ramp-in: only fill above ground (never overwrite ground below)
        let clearance = d.top_g - ground_g;
        if d.ramp_in && mid <= ground_g {
            continue;
        }
        // Outer concrete Jersey barrier / parapet (0.9 m tall): crisp uniform concrete with lighter cap
        if mid > d.top_g {
            if d.on_barrier {
                return if mid >= top_solid {
                    kind(CONCRETE, grey(3))
                } else {
                    kind(CONCRETE, grey(4))
                };
            }
            if d.on_sidewalk {
                return kind(CONCRETE, grey(5));
            }
        }
        // Driving surface top cell (and sub-layer directly underneath for coarse LODs)
        if mid >= d.top_g - (size - 1).max(0) && mid <= d.top_g {
            if clearance < 6 && d.ramp_in {
                // Blend smoothly into ground asphalt at abutment
                return kind(ASPHALT, grey(10));
            }
            // Non-motorway city bridge raised sidewalk edge
            if d.on_sidewalk {
                return kind(CONCRETE, grey(5));
            }
            // Crisp built-in highway/bridge lane markings up to LOD 2 (on CONCRETE so 2D lower-street marks.ts never bleed up!)
            if size <= 4 && !d.on_barrier {
                if let Some(stripe) = deck_marking(&d, size) {
                    return stripe;
                }
            }
            // Paved shoulder strip beside Jersey barrier on motorways
            if d.is_motorway() && !d.on_barrier && d.edge_dist < 10.5 && clearance >= 8 {
                return kind(CONCRETE, grey(8));
            }
            // Weathered Caltrans concrete-asphalt highway deck surface (dark cool grey; distinct from pale white YARD!)
            return kind(CONCRETE, grey(9));
        }
        // Structural prestressed concrete box-girder slab & cantilevered wing soffit
        if mid <= d.soffit + 1 {
            return kind(CONCRETE, grey(7));
        }
        // Crisp light concrete fascia strip along outer girder face
        if d.edge_dist < 4.5 {
            return kind(CONCRETE, grey(5));
        }
        return kind(CONCRETE, grey(6));
    }

    // 2. Concrete viaduct piers & transverse bent caps (only strictly above ground `mid > ground_g`)
    for i in 0..cb.pier_n as usize {
        let Some(p) = cb.piers[i] else { continue };
        if mid >= p.y_bot && mid <= p.y_top {
            if p.is_cap_only {
                return if mid <= p.y_bot + 1 { kind(CONCRETE, grey(6)) } else { kind(CONCRETE, grey(5)) };
            }
            return if mid >= p.y_top - 5 { kind(CONCRETE, grey(6)) } else { kind(CONCRETE, grey(5)) };
        }
    }
    0
}

/// Crisp highway & street bridge lane markings painted directly onto the concrete deck surface:
///   - Motorways/ramps: yellow left edge line, white right edge line, 3 m / 9 m dashed white lane lines
///   - Two-way city street bridges: double yellow center line + dashed white multi-lane dividers
#[inline]
fn deck_marking(d: &BridgeHit, size: i32) -> Option<Kind> {
    let white = kind(CONCRETE, grey(1));
    let yellow = kind(CONCRETE, colour(4, 4));
    let lanes = d.lanes();
    // A line takes the same number of columns in every row of the grid it crosses (#712): two at the finest cells,
    // one coarser. Judged by each column's middle against a band of fixed width, a line at an angle to the grid took
    // one column in some rows and two in others, and its dashes were zig-zags.
    let slant = d.out_x.abs().max(d.out_z.abs());
    let half = 0.5 * slant * if size >= 2 { size as f32 } else { 2.0 };
    let on = |off: f32| off >= -half && off < half;

    if d.is_motorway() {
        // Solid edge lines 1.0 m in from the deck's edge: yellow on the left as driven, white on the right. The core's
        // `signed >= 0` side is the right of a span in the order the survey lists its vertices (#712: yellow stood on
        // the right of 272 of the city's 289 one-way spans).
        if on(d.edge_dist - 9.2 - half) {
            let left = if d.flags & FLAG_AGAINST != 0 { d.signed >= 0.0 } else { d.signed < 0.0 };
            return Some(if left { yellow } else { white });
        }
        // Dashed white lane lines between lanes (3.4 m lane spacing, 3.0 m dash every 9.0 m)
        if lanes >= 2 && d.edge_dist > 14.0 {
            let lane_w = 34.0f32;
            let total_w = lanes as f32 * lane_w;
            let u = d.signed + total_w * 0.5;
            if u > lane_w * 0.5 && u < total_w - lane_w * 0.5 {
                let k = (u / lane_w).round();
                if k >= 1.0 && k < lanes as f32 && on(u - k * lane_w) && d.along.rem_euclid(90.0) < 30.0 {
                    return Some(white);
                }
            }
        }
        return None;
    }

    // Non-motorway city street bridge
    if d.is_two_way() {
        let a = d.signed.abs();
        if a >= 0.4 && a < 0.4 + half * 2.0 {
            return Some(yellow);
        }
        if lanes >= 4 && d.edge_dist > 20.0 {
            let per_dir = lanes / 2;
            for k in 1..per_dir {
                let pos = k as f32 * 33.0;
                if on(a - pos) && d.along.rem_euclid(90.0) < 30.0 {
                    return Some(white);
                }
            }
        }
    } else if lanes >= 2 && d.edge_dist > 18.0 {
        let lane_w = 33.0f32;
        let total_w = lanes as f32 * lane_w;
        let u = d.signed + total_w * 0.5;
        let k = (u / lane_w).round();
        if k >= 1.0 && k < lanes as f32 && on(u - k * lane_w) && d.along.rem_euclid(90.0) < 30.0 {
            return Some(white);
        }
    }
    None
}

/// Emit quarter-cell smooth longitudinal ramp runs (`2.5 cm` vertical resolution) for elevated bridge decks at LOD 0,
/// matching `bay::grade_rows` so cars drive smoothly across curved ramps and viaducts with zero 10 cm stair-steps.
pub fn grade_rows(cb: &ColumnBridges, ground_g: i32, x: i32, z: i32, low_y: i32, rows: &mut Vec<Run>) {
    for i in 0..cb.deck_n as usize {
        let Some(d) = cb.decks[i] else { continue };
        if d.on_barrier || d.on_sidewalk {
            continue;
        }
        let top4 = d.top4;
        let y = top4.div_euclid(4);
        let fill = top4.rem_euclid(4);
        if fill == 0 || y < low_y || y >= low_y + crate::tree::SIDE as i32 {
            continue;
        }
        // Only carve/pad the bridge deck's own top cell (not into an upper overlapping deck or ground)
        if d.ramp_in && y <= ground_g {
            continue;
        }
        let surf_kind = kind_at(cb, ground_g, d.top_g, 1);
        if surf_kind == 0 {
            continue;
        }
        let (lo, hi, k) = if y <= d.top_g { (fill, 4, 0) } else { (0, fill, surf_kind) };
        if kind_at(cb, ground_g, y, 1) != if k == 0 { surf_kind } else { 0 } {
            continue;
        }
        if k == 0 && kind_at(cb, ground_g, y + 1, 1) != 0 {
            continue;
        }
        for sy in lo..hi {
            for sz in 0..4 {
                rows.push(Run { x0: x * 4, x1: x * 4 + 4, y: y * 4 + sy, z: z * 4 + sz, kind: k });
            }
        }
    }
}

/// As `grade_rows`, writing horizontal quarter-cell slabs directly and gating against live post-edit sector cells
/// so a blast or cut through an elevated deck never leaves floating 2.5 cm road wafers (#1418).
#[allow(clippy::too_many_arguments)]
pub fn grade_slabs_live(
    cb: &ColumnBridges,
    ground_g: i32,
    cx: usize,
    cz: usize,
    low_y: i32,
    cells: &[Kind],
    edited: bool,
    below: Option<Kind>,
    above_filled: bool,
    slabs: &mut Vec<crate::scratch::FineSlab>,
) {
    let side = crate::tree::SIDE;
    for i in 0..cb.deck_n as usize {
        let Some(d) = cb.decks[i] else { continue };
        if d.on_barrier || d.on_sidewalk {
            continue;
        }
        let top4 = d.top4;
        let y = top4.div_euclid(4);
        let fill = top4.rem_euclid(4);
        if fill == 0 || y < low_y || y >= low_y + side as i32 {
            continue;
        }
        if d.ramp_in && y <= ground_g {
            continue;
        }
        let surf_kind = kind_at(cb, ground_g, d.top_g, 1);
        if surf_kind == 0 {
            continue;
        }
        let ly = (y - low_y) as usize;
        let cell_idx = crate::tree::at(cx, ly, cz);
        let live = cells[cell_idx];
        if y <= d.top_g {
            if kind_at(cb, ground_g, y, 1) != surf_kind || kind_at(cb, ground_g, y + 1, 1) != 0 {
                continue;
            }
            if live != surf_kind {
                continue;
            }
            if edited {
                if ly + 1 < side {
                    if cells[crate::tree::at(cx, ly + 1, cz)] != 0 {
                        continue;
                    }
                } else if above_filled {
                    continue;
                }
                if ly > 0 {
                    if cells[crate::tree::at(cx, ly - 1, cz)] == 0 {
                        continue;
                    }
                } else if below == Some(0) {
                    continue;
                }
            }
        } else {
            if kind_at(cb, ground_g, y, 1) != 0 || live != 0 {
                continue;
            }
            if edited {
                if ly > 0 {
                    if cells[crate::tree::at(cx, ly - 1, cz)] != surf_kind {
                        continue;
                    }
                } else if below.is_some_and(|kind| kind != surf_kind) {
                    continue;
                }
            }
        }
        slabs.push(crate::scratch::FineSlab { cell: cell_idx as u32, fill: fill as u8, kind: surf_kind });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A column of a five-lane one-way motorway deck, `signed` cells from its line (span normal `n`), `edge` cells in
    /// from its edge, at `along` cells along it.
    fn lane_hit(signed: f32, edge: f32, along: f32, n: (f32, f32), flags: u16) -> BridgeHit {
        let side = if signed >= 0.0 { 1.0 } else { -1.0 };
        BridgeHit {
            top_g: 100, top4: 400, soffit: 88, thick: 12, edge_dist: edge, signed, hl: 120.0, hr: 120.0, along,
            on_barrier: false, on_sidewalk: false, ramp_in: false, flags: FLAG_MOTORWAY | (5 << 6) | flags, y4: 400.0,
            weight: edge, walled: true, out_x: n.0 * side, out_z: n.1 * side, span: 0, yields: 0.0,
        }
    }

    #[test]
    fn repaired_deck_seams_use_final_support_and_clearance() {
        use crate::bay::EditBoundary;
        use crate::scratch::BoxRun;
        use crate::tree::{SIDE, at};
        let mut cb = ColumnBridges::EMPTY;
        cb.deck_n = 1;
        let mut d = lane_hit(15.0, 105.0, 40.0, (1.0, 0.0), 0);
        d.top_g = 63;
        d.soffit = 51;
        let mut cells = vec![0; SIDE * SIDE * SIDE];
        for (top4, floor, y) in [(257, 64, 63), (255, 0, 64)] {
            d.top4 = top4;
            cb.decks[0] = Some(d);
            let surface = kind_at(&cb, 0, 63, 1);
            assert_ne!(surface, 0);
            cells[at(0, 63, 0)] = surface;
            cells[at(0, 62, 0)] = surface;
            let mut edge = EditBoundary::new();
            let mut sector = crate::scratch::Scratch::new();
            sector.start(0, floor / 64, 0, 0);
            let mut slabs = Vec::new();
            let changes = if y == 63 { [0, surface] } else { [surface, 0] };
            for (i, kind) in changes.into_iter().enumerate() {
                edge.boxes(&mut sector, &[BoxRun { x0: 0, x1: 1, y0: y, y1: y + 1, z0: 0, z1: 1, kind }]);
                slabs.clear();
                grade_slabs_live(&cb, 0, 0, 0, floor, &cells, true, edge.below_kind(0, 0),
                    edge.above_filled(0, 0), &mut slabs);
                assert_eq!(slabs.len(), i, "deck at {top4} quarters after write {i}");
            }
        }
    }

    #[test]
    fn a_motorway_deck_is_yellow_on_its_left_as_driven() {
        // (#712: yellow stood on the core's `signed >= 0` side, the right of a span in its stored order.)
        let yellow = kind(CONCRETE, colour(4, 4));
        let white = kind(CONCRETE, grey(1));
        let at = |signed: f32, flags: u16| deck_marking(&lane_hit(signed, 9.7, 0.0, (1.0, 0.0), flags), 1);
        assert_eq!(at(-110.0, 0), Some(yellow), "stored as driven: its left is signed < 0");
        assert_eq!(at(110.0, 0), Some(white));
        assert_eq!(at(110.0, FLAG_AGAINST), Some(yellow), "stored against its traffic");
        assert_eq!(at(-110.0, FLAG_AGAINST), Some(white));
    }

    #[test]
    fn a_lane_line_at_an_angle_takes_as_many_columns_in_every_row() {
        // (#712: a band 1.7 cells wide took one column in some rows and two in others, and dashes were zig-zags.)
        for degrees in [0.0f32, 17.0, 30.0, 44.0, 46.0, 62.0, 90.0] {
            let (sin, cos) = degrees.to_radians().sin_cos();
            // The line's normal, and rows of columns along whichever axis it is nearer.
            let n = (cos, sin);
            let rows_along_x = n.0.abs() >= n.1.abs();
            let mut counts = std::collections::BTreeSet::new();
            for row in 0..60 {
                let mut count = 0;
                // (Where the line crosses this row, and 15 columns either side of it: the next line is 34 or more away.)
                let (major, minor) = if rows_along_x { (n.0, n.1) } else { (n.1, n.0) };
                let mid = (-(row as f32 + 0.5) * minor / major).round() as i32;
                for col in mid - 15..mid + 15 {
                    let (x, z) = if rows_along_x { (col as f32 + 0.5, row as f32 + 0.5) } else { (row as f32 + 0.5, col as f32 + 0.5) };
                    // The first lane line of five lanes of 34 cells is 51 cells from the line.
                    let signed = x * n.0 + z * n.1 - 51.0;
                    if deck_marking(&lane_hit(signed, 60.0, 10.0, n, 0), 1) == Some(kind(CONCRETE, grey(1))) {
                        count += 1;
                    }
                }
                counts.insert(count);
            }
            assert_eq!(counts.into_iter().collect::<Vec<_>>(), vec![2], "at {degrees} degrees");
        }
    }

    fn make_test_bin(spans: &[(u16, u8, &[(i32, i32, i32, u8, u8, u8)])], piers: &[(i32, i32, i16, i16, u8, i8, i8, u8, u8)]) -> Vec<u8> {
        let n_verts: usize = spans.iter().map(|s| s.2.len()).sum();
        let mut b = Vec::new();
        for w in [BRIDGE_MAGIC, BRIDGE_VERSION, spans.len() as i32, n_verts as i32, piers.len() as i32] {
            b.extend(w.to_le_bytes());
        }
        for &(flags, thick, vs) in spans {
            b.extend(flags.to_le_bytes());
            b.push(thick);
            b.push(0);
            b.extend((vs.len() as u16).to_le_bytes());
            b.extend(0u16.to_le_bytes());
            let v0 = vs[0];
            b.extend(v0.0.to_le_bytes());
            b.extend(v0.1.to_le_bytes());
            b.extend(v0.2.to_le_bytes());
            b.extend([v0.3, v0.4, v0.5, 0]);
            for w in vs.windows(2) {
                b.extend(((w[1].0 - w[0].0) as i16).to_le_bytes());
                b.extend(((w[1].1 - w[0].1) as i16).to_le_bytes());
                b.extend(((w[1].2 - w[0].2) as i16).to_le_bytes());
                b.extend([w[1].3, w[1].4, w[1].5, 0]);
            }
        }
        for &(x, z, yt, yb, r, nx, nz, cl, cr) in piers {
            b.extend(x.to_le_bytes());
            b.extend(z.to_le_bytes());
            b.extend(yt.to_le_bytes());
            b.extend(yb.to_le_bytes());
            b.extend([r, nx as u8, nz as u8, 0, cl, cr, 0, 0]);
        }
        b
    }

    /// A five-lane southbound road along z = 500 on a 3% grade, banked 4.3% down toward +z, with its bridge span
    /// along the same line: a grounded ramp-in tail (flagged) from x = 0 to 120 at the road's centre-line height, flat
    /// across, then the deck rising off the road from x = 200. `lift` stands the whole span that far (cells) over the
    /// road; `flag` is the tail's vflags.
    fn banked_landing(lift: i32, flag: u8) -> (Bridges, impl Fn(i32, i32) -> i32) {
        let h = |x: f32, z: f32| 100.0 + 0.03 * x - 0.043 * (z - 500.0);
        let y4 = |x: i32, up: i32| (h(x as f32, 500.0) * 4.0).round() as i32 + up + lift * 4;
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (5 << 6) | (3 << 9);
        let br = Bridges::parse(&make_test_bin(
            &[(f, 14, &[
                (0, 500, y4(0, 0), 90, 90, flag),
                (120, 500, y4(120, 0), 90, 90, flag),
                (200, 500, y4(200, 20), 90, 90, 0),
                (600, 500, y4(600, 400), 90, 90, 0),
            ])],
            &[],
        ))
        .unwrap();
        // The ground's top in quarter cells, as `bay::query::surface4` (deck `y4` matches it less 4).
        (br, move |x: i32, z: i32| ((h(x as f32 + 0.5, z as f32 + 0.5) + 1.0) * 4.0).round() as i32)
    }

    /// The deck surface drawn at `(x, z)` once the ground there has had its say, in quarter cells (`top4`).
    fn landed(br: &Bridges, surface4: &impl Fn(i32, i32) -> i32, x: i32, z: i32) -> Option<i32> {
        let mut cb = br.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1);
        cb.yield_to_ground(x, z, surface4);
        cb.decks[0].map(|d| d.top4)
    }

    const LANE_CENTRES: [i32; 5] = [-70, -35, 0, 35, 70];

    #[test]
    fn a_ramp_in_tail_comes_down_onto_the_banked_road_it_lands_on() {
        // Hwy 101 southbound by Cortland (#2265): the survey's tail sits at the road's centre-line height, flat across,
        // over a road banked 4.3%, so its low side stood 0.2-0.4 m over the outer lanes. The tail must lie on the road.
        let (br, surface4) = banked_landing(0, VFLAG_RAMP_IN);
        for x in (0..=120).step_by(5) {
            for off in LANE_CENTRES {
                let z = 500 + off;
                let ground = surface4(x, z);
                let top4 = landed(&br, &surface4, x, z).expect("the tail covers every lane");
                assert!(top4 - ground <= 1, "the tail stands {} quarter cells over the lane at x {x}, {off} cells across", top4 - ground);
            }
        }
    }

    #[test]
    fn a_ramp_in_tail_comes_down_without_a_step_of_its_own() {
        // Along every lane centre, 10 cm at a time through where the tail begins and the deck rises off the road:
        // the surface a wheel meets (the deck, or the road where the deck is under it) never steps.
        let (br, surface4) = banked_landing(0, VFLAG_RAMP_IN);
        for off in LANE_CENTRES {
            let z = 500 + off;
            let meets = |x: i32| landed(&br, &surface4, x, z).map_or(surface4(x, z), |t| t.max(surface4(x, z)));
            for x in 60..260 {
                let (here, next) = (meets(x), meets(x + 1));
                assert!((next - here).abs() <= 2, "a step of {} quarter cells at x {x}, {off} cells across", next - here);
            }
        }
    }

    /// A flat flagged tail (deck top `y4`, quarter cells) from x = 0 to 400 along z = 500, deep in its tail from x = 40,
    /// over ground `ground(x, z)` (quarter cells, as `surface4`): the drawn `top_g` at `(x, z)` with and without the yield.
    fn tail_over(y4: i32, x: i32, z: i32, ground: &impl Fn(i32, i32) -> i32) -> (i32, i32) {
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (5 << 6) | (3 << 9);
        let br = Bridges::parse(&make_test_bin(
            &[(f, 14, &[(-200, 500, y4, 90, 90, VFLAG_RAMP_IN), (400, 500, y4, 90, 90, VFLAG_RAMP_IN), (800, 500, y4, 90, 90, 0)])],
            &[],
        ))
        .unwrap();
        let raw = br.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1);
        let mut cb = raw;
        cb.yield_to_ground(x, z, ground);
        (cb.decks[0].unwrap().top_g, raw.decks[0].unwrap().top_g)
    }

    #[test]
    fn steep_ground_under_a_tail_never_steps_its_deck() {
        // Way 27183377 (#2265): a tail 3.2 m over a bank falling 7 quarter cells a cell drew (525066, 719710) and its
        // neighbour at 133 and 138, where the deck itself stands at 146 and 146: the fade of the clearance turned the
        // bank into deck steps. A bank is not the road the tail lands on, so it keeps the deck as surveyed.
        let bank = |x: i32, _z: i32| 459 - 7 * (x - 66);
        let (a, a_raw) = tail_over(580, 66, 500, &bank);
        let (b, b_raw) = tail_over(580, 67, 500, &bank);
        assert_eq!((a_raw, b_raw), (145, 145));
        assert!((a - b).abs() <= (a_raw - b_raw).abs(), "the bank stepped the deck: {a} to {b}, surveyed {a_raw} to {b_raw}");
        // And over every grade from a road's to a cliff's, along the tail and across it, through the whole height band
        // the yield reads: neighbouring columns never differ by more than the surveyed deck's own step plus one cell.
        for grade in [0.1f32, 0.3, 0.45, 0.6, 0.75, 0.9, 1.2, 2.0, 4.0, 7.0] {
            for (gx, gz) in [(grade, 0.0), (0.0, grade), (grade * 0.7, grade * 0.7)] {
                let ground = move |x: i32, z: i32| (400.0 - gx * (x - 100) as f32 - gz * (z - 500) as f32).round() as i32;
                for x in 40..360 {
                    for z in (440..=560).step_by(4) {
                        let (here, here_raw) = tail_over(560, x, z, &ground);
                        for (dx, dz) in [(1, 0), (0, 1)] {
                            let (next, next_raw) = tail_over(560, x + dx, z + dz, &ground);
                            assert!(
                                (next - here).abs() <= (next_raw - here_raw).abs() + 1,
                                "grade {gx},{gz}: {here} to {next} at ({x}, {z})+({dx}, {dz}), surveyed {here_raw} to {next_raw}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn a_deck_over_another_road_keeps_its_height() {
        // A deck crossing a different road 5 m beneath it keeps its clearance, flagged as a ramp-in tail or not; and a
        // deck close over the ground but not on a tail (a merge, a fork, the span proper) is left as surveyed.
        for (lift, flag) in [(50, VFLAG_RAMP_IN), (50, 0), (3, 0)] {
            let (br, surface4) = banked_landing(lift, flag);
            for x in (0..=200).step_by(10) {
                for off in LANE_CENTRES {
                    let z = 500 + off;
                    let surveyed = br.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1).decks[0].unwrap().top4;
                    assert_eq!(landed(&br, &surface4, x, z), Some(surveyed), "lift {lift} flag {flag} at x {x}, {off} across");
                }
            }
        }
    }

    #[test]
    fn parses_double_deck_viaduct_with_open_air_and_piers() {
        // Two stacked motorway spans along x=[0..600] at z=200:
        //   lower deck (layer=1): y = 160 cells (16 m), y4 = 640
        //   upper deck (layer=2): y = 240 cells (24 m), y4 = 960
        let f_lo = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (2 << 6) | (3 << 9); // layer 1
        let f_hi = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (3 << 6) | (4 << 9); // layer 2
        let bin = make_test_bin(
            &[
                (f_lo, 14, &[(0, 200, 640, 50, 50, 0), (600, 200, 640, 50, 50, 0)]),
                (f_hi, 16, &[(0, 200, 960, 60, 60, 0), (600, 200, 960, 60, 60, 0)]),
            ],
            &[(300, 200, 147, 90, 9, 0, 127, 40, 40)],
        );
        let br = Bridges::parse(&bin).expect("valid BRDG bytes");
        assert_eq!(br.span_count(), 2);
        assert!(br.max_y_in(0, 0, 640, 640) >= 249);

        // Center of viaduct away from pier: open air below lower deck, solid lower deck, open air between decks, solid upper deck!
        let cb = br.eval_point(150.5, 200.5, 1);
        assert_eq!(cb.deck_n, 2);
        assert_eq!(kind_at(&cb, 100, 120, 1), 0, "open air below lower deck");
        assert_ne!(kind_at(&cb, 100, 160, 1), 0, "lower deck driving surface solid");
        assert_eq!(kind_at(&cb, 100, 195, 1), 0, "open air between lower and upper decks");
        assert_ne!(kind_at(&cb, 100, 240, 1), 0, "upper deck driving surface solid");
        assert_eq!(kind_at(&cb, 100, 242, 1), 0, "open air above driving lanes");

        // Outer edge of upper deck (z = 258, within 4 cells of edge 260) has a 0.9 m concrete Jersey barrier
        let cb_edge = br.eval_point(150.5, 258.5, 1);
        assert_ne!(kind_at(&cb_edge, 100, 245, 1), 0, "Jersey barrier rises above deck edge");
        assert_eq!(material(kind_at(&cb_edge, 100, 245, 1)), CONCRETE);

        // Pier shaft at (300, 200) supports lower soffit down to ground
        let cb_pier = br.eval_point(300.5, 200.5, 1);
        assert_eq!(material(kind_at(&cb_pier, 100, 120, 1)), CONCRETE, "pier shaft solid");

        // Layer-aware height queries separate upper deck, lower deck, and ground street cleanly
        assert_eq!(br.deck_y_for_layer(150, 200, 0), i32::MIN, "ground road does not snap up to layer>=1 bridges");
        assert_eq!(br.deck_y_for_layer(150, 200, 1), 161, "layer 1 hits lower deck");
        assert_eq!(br.deck_y_for_layer(150, 200, 2), 241, "layer 2 hits upper deck");
    }

    #[test]
    fn a_coarse_cell_always_holds_the_road() {
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (2 << 6) | (3 << 9);
        for (size, top) in [8, 16, 32].into_iter().flat_map(|s| (0..32).map(move |t| (s, 100 + t))) {
            let bin = make_test_bin(&[(f, 12, &[(0, 200, top * 4, 60, 60, 0), (600, 200, top * 4, 60, 60, 0)])], &[]);
            let cb = Bridges::parse(&bin).expect("valid BRDG bytes").eval_point(150.5, 200.5, size);
            let road = cb.decks[0].expect("a deck").top_g;
            let held: Vec<i32> = (0..=160 / size).map(|i| i * size).filter(|y| kind_at(&cb, 0, y + size / 2, size) != 0).collect();
            assert!(!held.is_empty(), "no road in cells of {size} at height {road}");
            assert!((held.last().unwrap() + size - 1 - road).abs() <= size / 2, "cells of {size} draw the road at {road} from {held:?}");
            assert!(held[0] >= road - (size * 3 / 2).max(12 + size / 2), "cells of {size} shut the street under a road at {road}: {held:?}");
        }
    }

    #[test]
    fn merge_gore_opens_barrier_between_overlapping_same_level_decks() {
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (2 << 6) | (3 << 9);
        // Mainline along z=200 (half-width 50 -> z in [150..250]); merging ramp along z=248 (half-width 35 -> z in [213..283]) at same height
        let bin = make_test_bin(
            &[
                (f, 14, &[(0, 200, 640, 50, 50, 0), (400, 200, 640, 50, 50, 0)]),
                (f, 14, &[(0, 248, 640, 35, 35, 0), (400, 248, 640, 35, 35, 0)]),
            ],
            &[],
        );
        let br = Bridges::parse(&bin).unwrap();
        // At z=248 (mainline's outer barrier edge, inside the merging ramp!): barrier MUST be open!
        let cb_merge = br.eval_point(200.5, 248.5, 1);
        assert_eq!(cb_merge.deck_n, 1, "same-level overlapping decks merge into 1");
        assert_eq!(kind_at(&cb_merge, 100, 165, 1), 0, "no barrier blocking merge gore");
        // True outer edge at z=281 STILL has its Jersey barrier
        let cb_outer = br.eval_point(200.5, 281.5, 1);
        assert_ne!(kind_at(&cb_outer, 100, 165, 1), 0, "outer ramp edge keeps Jersey barrier");
    }

    #[test]
    fn a_ramp_joining_higher_than_its_mainline_meets_it_without_a_lip() {
        // I-80 West at 5th Street (#712): the on-ramp's deck is surveyed 0.5 m above the mainline's where its edge
        // already lies across the right lanes. Mainline along z=200 (z in [150, 250]) at 16.0 m; the ramp along
        // z=240 (z in [205, 275]) at 16.5 m. Their facing sides are open, as the survey leaves them where decks abut.
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (2 << 6) | (3 << 9);
        let bin = make_test_bin(
            &[
                (f, 14, &[(0, 200, 640, 50, 50, VFLAG_LEFT_OPEN), (400, 200, 640, 50, 50, VFLAG_LEFT_OPEN)]),
                (f, 14, &[(0, 240, 660, 35, 35, VFLAG_RIGHT_OPEN), (400, 240, 660, 35, 35, VFLAG_RIGHT_OPEN)]),
            ],
            &[],
        );
        let br = Bridges::parse(&bin).unwrap();
        let top4 = |z: i32| {
            let cb = br.eval_point(200.5, z as f32 + 0.5, 1);
            assert_eq!(cb.deck_n, 1, "one deck at z {z}");
            cb.decks[0].unwrap().top4
        };
        assert_eq!(top4(180), 644, "the mainline alone keeps its height");
        assert_eq!(top4(204), 644, "and still does at the ramp's edge");
        assert_eq!(top4(260), 664, "the ramp alone keeps its own");
        assert_eq!(top4(251), 664, "and does past the mainline's edge");
        for z in 150..274 {
            let (here, next) = (top4(z), top4(z + 1));
            assert!(next >= here, "the surface only climbs toward the ramp: {here} then {next} at z {z}");
            assert!(next - here <= 2, "a lip of {} quarter cells at z {z}", next - here);
        }
        // Where the ramp's deck starts across a lane, the cars' own height query follows the same surface.
        assert_eq!(br.deck_y_for_layer(200, 204, 1), 161);
        assert_eq!(br.deck_y_for_layer(200, 206, 1), 161);
    }

    #[test]
    fn a_shut_side_over_a_lower_deck_is_a_wall_on_the_higher_road() {
        // I-80 West past Fifth Street (#712): the road and the ramp beside it, 0.9 m lower, each with its side shut.
        // Road along z=200 (z in [150, 250]) at 16.0 m. Blended, the barrier stood on a top 0.2-0.4 m over the road.
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (2 << 6) | (3 << 9);
        let wall = |cb: &ColumnBridges| (1..12).take_while(|up| kind_at(cb, 100, cb.decks[0].unwrap().top_g + up, 1) != 0).count();
        // The ramp's edge all but on the road's (z in [246, 316]).
        let beside = Bridges::parse(&make_test_bin(
            &[(f, 14, &[(0, 200, 640, 50, 50, 0), (400, 200, 640, 50, 50, 0)]), (f, 14, &[(0, 281, 604, 35, 35, 0), (400, 281, 604, 35, 35, 0)])],
            &[],
        ))
        .unwrap();
        for z in 246..250 {
            let cb = beside.eval_point(200.5, z as f32 + 0.5, 1);
            assert_eq!((cb.deck_n, cb.decks[0].unwrap().top4), (1, 644), "the road's own height under its barrier at z {z}");
            assert_eq!(wall(&cb), 9, "a barrier of 0.9 m on the road at z {z}");
        }
        assert_eq!(wall(&beside.eval_point(200.5, 244.5, 1)), 0, "and the lane beside it clear");
        let ramp = beside.eval_point(200.5, 252.5, 1).decks[0].unwrap();
        assert_eq!((ramp.top4, ramp.on_barrier), (608, false), "the ramp at its own height past the wall");

        // The road's edge 3.8 m inside the ramp (z in [212, 324]) and 1.8 m short of its line, as at 4,310 m, with the
        // ramp's side open or shut: one wall, at the road's edge; the road level right up to it; nothing of the ramp's
        // standing in the road's lanes.
        for ramp_side in [VFLAG_RIGHT_OPEN, 0] {
            let br = Bridges::parse(&make_test_bin(
                &[
                    (f, 14, &[(0, 200, 640, 50, 50, 0), (400, 200, 640, 50, 50, 0)]),
                    (f, 14, &[(0, 268, 604, 56, 56, ramp_side), (400, 268, 604, 56, 56, ramp_side)]),
                ],
                &[],
            ))
            .unwrap();
            for z in 150..324 {
                let cb = br.eval_point(200.5, z as f32 + 0.5, 1);
                let d = cb.decks[0].unwrap();
                assert_eq!(cb.deck_n, 1, "one deck at z {z}");
                assert_eq!(d.top4, if z < 250 { 644 } else { 608 }, "the surface at z {z}, ramp side {ramp_side}");
                let stands = if (246..250).contains(&z) || z < 154 || z >= 320 { 9 } else { 0 };
                assert_eq!(wall(&cb).min(9), stands, "what stands on the deck at z {z}, ramp side {ramp_side}");
            }
        }

        // A step too small to be a wall's (0.2 m) is still a merge: no barrier, one cross slope.
        let level = Bridges::parse(&make_test_bin(
            &[(f, 14, &[(0, 200, 640, 50, 50, 0), (400, 200, 640, 50, 50, 0)]), (f, 14, &[(0, 262, 632, 50, 50, 0), (400, 262, 632, 50, 50, 0)])],
            &[],
        ))
        .unwrap();
        for z in 212..250 {
            let (here, next) = (level.eval_point(200.5, z as f32 + 0.5, 1), level.eval_point(200.5, z as f32 + 1.5, 1));
            assert!(!here.decks[0].unwrap().on_barrier, "no barrier in the merge at z {z}");
            let fall = here.decks[0].unwrap().top4 - next.decks[0].unwrap().top4;
            assert!((0..=1).contains(&fall), "a fall of {fall} quarter cells at z {z}");
        }
    }

    #[test]
    fn parallel_carriageways_split_their_overlap_midway_between_their_edges() {
        // Span 217 beside Hwy 101 SB span 218 (#2265): two carriageways 12 m apart, driven opposite ways, sides shut,
        // the first 5.5 cells higher and surveyed 15 m wide on the side of the second, over its line. Road along z=200
        // (z in [84, 350]) at 16.0 m; the other along z=320 (z in [242, 398]) at 15.45 m. Blended or walled, the
        // overlap laid a cross slope or a wall across the lower road's lanes. Each keeps its own height to the line
        // midway between their facing edges (z=296), and nothing stands in either's lanes.
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (5 << 6) | (3 << 9);
        let wall = |cb: &ColumnBridges| (1..12).take_while(|up| kind_at(cb, 100, cb.decks[0].unwrap().top_g + up, 1) != 0).count();
        let br = Bridges::parse(&make_test_bin(
            &[
                (f, 14, &[(0, 200, 640, 150, 116, 0), (400, 200, 640, 150, 116, 0)]),
                (f, 14, &[(400, 320, 618, 78, 78, 0), (0, 320, 618, 78, 78, 0)]),
            ],
            &[],
        ))
        .unwrap();
        for z in 90..392 {
            let cb = br.eval_point(200.5, z as f32 + 0.5, 1);
            assert_eq!(cb.deck_n, 1, "one deck at z {z}");
            let own = if z < 296 { 644 } else { 622 };
            assert_eq!(cb.decks[0].unwrap().top4, own, "each road's own height at z {z}");
            assert_eq!(wall(&cb), 0, "nothing standing in the lanes at z {z}");
        }
        assert_eq!(wall(&br.eval_point(200.5, 85.5, 1)), 9, "the outer barrier still stands on the higher road");
        assert_eq!(wall(&br.eval_point(200.5, 396.5, 1)), 9, "and on the lower one");
    }

    #[test]
    fn a_ramp_converging_on_its_road_still_blends() {
        // A ramp closing on its road at 3° (lines 5.5 m apart at x=0, 3.5 m at x=400), 0.2 m lower: the road's deck
        // reaches over the ramp's line, but the two are nearer than two carriageways, so they blend into one cross
        // slope with no barrier between them, as before #2265.
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (2 << 6) | (3 << 9);
        let br = Bridges::parse(&make_test_bin(
            &[
                (f, 14, &[(0, 200, 640, 50, 50, 0), (400, 200, 640, 50, 50, 0)]),
                (f, 14, &[(0, 255, 632, 50, 50, 0), (400, 235, 632, 50, 50, 0)]),
            ],
            &[],
        ))
        .unwrap();
        for x in [100, 200, 300] {
            for z in 160..285 {
                let (here, next) = (br.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1), br.eval_point(x as f32 + 0.5, z as f32 + 1.5, 1));
                let (h, n) = (here.decks[0].unwrap(), next.decks[0].unwrap());
                assert!(!h.on_barrier, "a barrier in the merge at x {x} z {z}");
                assert!((0..=1).contains(&(h.top4 - n.top4)), "a fall of {} quarter cells at x {x} z {z}", h.top4 - n.top4);
            }
        }
    }

    #[test]
    fn a_fork_s_higher_branch_raises_no_wall_across_the_lower_one() {
        // The 101-to-280 ramp's fork: two branches part in height (0.9 m here) while the higher one's deck (z in
        // [150, 250]) still covers the lower one's own line (z=240, or z=255 with the edge half a metre short of it),
        // sides shut. No wall across the lower branch: its line rides one blended surface, as before the wall rule.
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (2 << 6) | (3 << 9);
        for line in [240, 255] {
            let br = Bridges::parse(&make_test_bin(
                &[
                    (f, 14, &[(0, 200, 640, 50, 50, 0), (400, 200, 640, 50, 50, 0)]),
                    (f, 14, &[(0, line, 604, 50, 50, 0), (400, line, 604, 50, 50, 0)]),
                ],
                &[],
            ))
            .unwrap();
            for z in (line - 45)..(line + 45) {
                let (here, next) = (br.eval_point(200.5, z as f32 + 0.5, 1), br.eval_point(200.5, z as f32 + 1.5, 1));
                assert!(!here.decks[0].unwrap().on_barrier, "a barrier at z {z} with the lower line at {line}");
                let fall = here.decks[0].unwrap().top4 - next.decks[0].unwrap().top4;
                assert!((0..=2).contains(&fall), "a fall of {fall} quarter cells at z {z} with the lower line at {line}");
            }
        }
    }

    #[test]
    fn a_fork_whose_branches_part_past_six_metres_still_blends() {
        // Ways 27614420 and 948053614 (spans 71 and 72 of the bridge bytes, #2265) leave one node and still overlap
        // once their lines are 6.8 m apart, both wide. Split there as two carriageways, the first way's outer lane
        // (segment 5, 1.7 m right of its line) switched back and forth by 34 quarter cells. Connected decks keep the
        // blend. The first ten and nine vertices of each, as packed, about the shared start.
        const A: &[(i32, i32, i32, u8, u8, u8)] = &[
            (0, 0, 515, 62, 44, 3), (54, -67, 512, 62, 44, 3), (136, -167, 498, 62, 44, 3), (163, -200, 493, 62, 44, 2),
            (272, -333, 477, 62, 44, 2), (435, -533, 476, 62, 44, 2), (662, -784, 480, 62, 44, 2),
            (880, -998, 490, 62, 44, 2), (912, -1029, 492, 62, 44, 0), (1223, -1335, 512, 62, 44, 0),
        ];
        const B: &[(i32, i32, i32, u8, u8, u8)] = &[
            (0, 0, 515, 78, 75, 3), (25, -36, 515, 78, 75, 0), (102, -143, 514, 78, 75, 0), (127, -179, 514, 78, 75, 1),
            (610, -859, 512, 78, 75, 1), (793, -1090, 512, 78, 75, 1), (818, -1120, 512, 78, 75, 0),
            (967, -1300, 512, 78, 75, 0), (1321, -1707, 518, 78, 75, 0),
        ];
        let br = Bridges::parse(&make_test_bin(&[(2239, 13, A), (2303, 16, B)], &[])).unwrap();
        let (a, b) = ((A[5].0 as f32, A[5].1 as f32), (A[6].0 as f32, A[6].1 as f32));
        let len = ((b.0 - a.0).powi(2) + (b.1 - a.1).powi(2)).sqrt();
        let (ux, uz) = ((b.0 - a.0) / len, (b.1 - a.1) / len);
        // 1.7 m to the right (`signed < 0`) of the line: the core's normal is (-uz, ux).
        let (ox, oz) = (uz * 17.0, -ux * 17.0);
        let top4 = |s: f32| {
            let cb = br.eval_point(a.0 + ux * s + ox, a.1 + uz * s + oz, 1);
            assert_eq!(cb.deck_n, 1, "one deck {s} cells along segment 5");
            cb.decks[0].unwrap().top4
        };
        let mut worst = 0;
        let mut last = top4(0.0);
        for i in 1..=(len as i32) {
            let here = top4(i as f32);
            worst = worst.max((here - last).abs());
            last = here;
        }
        assert!(worst <= 1, "a step of {worst} quarter cells along the first way's outer lane");
    }

    #[test]
    fn a_wall_comes_in_without_a_lip_as_two_decks_part() {
        // A ramp coming away from its road falls 1 m in 100 m beside it, the road's side shut all the way: along the
        // road's outer lane (z=240, 1 m in from its edge, inside the ramp) the surface never jumps as the road takes
        // the overlap for itself.
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (2 << 6) | (3 << 9);
        let br = Bridges::parse(&make_test_bin(
            &[
                (f, 14, &[(0, 200, 640, 50, 50, 0), (1000, 200, 640, 50, 50, 0)]),
                (f, 14, &[(0, 268, 640, 56, 56, VFLAG_RIGHT_OPEN), (1000, 268, 600, 56, 56, VFLAG_RIGHT_OPEN)]),
            ],
            &[],
        ))
        .unwrap();
        let mut lowest = 644;
        for x in 20..980 {
            let top4 = |x: i32| br.eval_point(x as f32 + 0.5, 240.5, 1).decks[0].unwrap().top4;
            assert!((top4(x + 1) - top4(x)).abs() <= 1, "a lip of {} quarter cells at x {x}", top4(x + 1) - top4(x));
            lowest = lowest.min(top4(x));
        }
        assert!(lowest >= 644 - 12, "the road's outer lane dips {} quarter cells before the wall", 644 - lowest);
        assert_eq!(br.eval_point(900.5, 240.5, 1).decks[0].unwrap().top4, 644, "and is the road's own once the wall stands");
        assert!(br.eval_point(900.5, 248.5, 1).decks[0].unwrap().on_barrier);
    }

    #[test]
    fn spans_that_meet_end_to_end_share_the_joint() {
        // Two spans of one road meet at x=400 a quarter metre apart in height (surveyed separately): the deck crosses
        // the joint as a short grade inside the overlap, not a step, and a ramp beside it does not pull it up there.
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | FLAG_CAP_START | FLAG_CAP_END | (2 << 6) | (3 << 9);
        let bin = make_test_bin(
            &[
                (f, 14, &[(0, 200, 640, 50, 50, 0), (400, 200, 640, 50, 50, 0)]),
                (f, 14, &[(400, 200, 650, 50, 50, 0), (800, 200, 650, 50, 50, 0)]),
            ],
            &[],
        );
        let br = Bridges::parse(&bin).unwrap();
        let top4 = |x: i32| br.eval_point(x as f32 + 0.5, 200.5, 1).decks[0].unwrap().top4;
        assert_eq!((top4(380), top4(420)), (644, 654));
        for x in 380..420 {
            assert!((top4(x + 1) - top4(x)).abs() <= 1, "a step of {} quarter cells at x {x}", top4(x + 1) - top4(x));
        }
    }

    #[test]
    fn multi_segment_sloped_bridge_has_no_protruding_end_cap_or_mid_deck_ledge() {
        // Mirrors I-280 S over Lyell St (wide 24 m deck with a short 4 m grounded ramp-in tail):
        // previously interior segments bulged 12 m past the span end as curved concrete barriers across the freeway
        // and created horizontal elevation ledges across interior vertices.
        let f = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (4 << 6) | (3 << 9);
        let bin = make_test_bin(
            &[(
                f,
                16,
                &[
                    (0, 200, 1940, 120, 120, VFLAG_RAMP_IN),
                    (50, 200, 1930, 120, 120, 0),
                    (300, 200, 1880, 120, 120, 0),
                    (560, 200, 1840, 120, 120, 0),
                    (600, 200, 1832, 120, 120, VFLAG_RAMP_IN),
                ],
            )],
            &[],
        );
        let br = Bridges::parse(&bin).unwrap();
        // 1. 5 cells past the grounded end (x=605): MUST be completely empty (zero semicircular barrier wall!)
        let cb_past = br.eval_point(605.5, 200.5, 1);
        assert_eq!(cb_past.deck_n, 0, "no protruding semicircular end-cap past grounded abutment");
        // 2. Across interior vertices & driving lanes: smooth monotonic elevation with zero mid-deck barriers
        let mut prev_top = i32::MAX;
        for x in (60..=590).step_by(10) {
            let cb = br.eval_point(x as f32 + 0.5, 260.5, 1);
            assert_eq!(cb.deck_n, 1, "driving lane solid at x={x}");
            let d = cb.decks[0].unwrap();
            assert!(!d.on_barrier, "no transverse barrier in driving lane at x={x}");
            if prev_top != i32::MAX {
                assert!((prev_top - d.top_g).abs() <= 2, "no mid-deck step ledge at x={x}: {prev_top} -> {}", d.top_g);
            }
            prev_top = d.top_g;
        }
        // 3. Curved flyover miter continuity: a 25-degree bend has zero pie-slice gap on the outside corner
        let curve_bin = make_test_bin(
            &[(
                f,
                14,
                &[
                    (0, 200, 2000, 60, 60, 0),
                    (200, 200, 2000, 60, 60, 0),
                    (380, 285, 2000, 60, 60, 0),
                ],
            )],
            &[],
        );
        let cbr = Bridges::parse(&curve_bin).unwrap();
        // Outside of the bend at x=200..215, z=142..155 must be continuously covered with no gap
        let cb_corner = cbr.eval_point(210.5, 145.5, 1);
        assert_eq!(cb_corner.deck_n, 1, "outer corner of curved flyover has continuous miter deck");
    }

    #[test]
    fn cross_layer_locked_viaduct_joint_and_straddle_pier_stay_continuous() {
        // Two end-to-end spans with different OSM layers (layer=3 meeting layer=2, like Alemany & I-80/101 split)
        // locked to the same deck elevation (y=240 -> y4=960) with CAP flags: must fuse seamlessly with 0 cliff
        // and 0 transverse barrier, and an outer straddle pier + asymmetric inward cap must not poke above deck (#249).
        let f_l3 = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | FLAG_CAP_END | (3 << 6) | (5 << 9); // layer 3
        let f_l2 = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | FLAG_CAP_START | (3 << 6) | (4 << 9); // layer 2
        let bin = make_test_bin(
            &[
                (f_l3, 16, &[(0, 200, 960, 60, 60, 0), (300, 200, 960, 60, 60, 0)]),
                (f_l2, 16, &[(300, 200, 960, 60, 60, 0), (600, 200, 960, 60, 60, 0)]),
            ],
            // Outer straddle pier on left edge (z=251) with inward bent cap reaching toward deck center (-z)
            &[(450, 251, 225, 100, 9, 0, 127, 10, 42)],
        );
        let br = Bridges::parse(&bin).unwrap();
        // Across the layer=3 -> layer=2 seam at x=290..310: 1 fused deck, exact y=240, zero transverse barrier
        for x in (290..=310).step_by(4) {
            let cb = br.eval_point(x as f32 + 0.5, 200.5, 1);
            assert_eq!(cb.deck_n, 1, "cross-layer locked joint fuses into 1 deck at x={x}");
            assert_eq!(cb.decks[0].unwrap().top_g, 240, "zero vertical cliff across layer seam at x={x}");
            assert_eq!(kind_at(&cb, 100, 245, 1), 0, "zero stray barrier across driving lane at x={x}");
        }
        // Straddle pier supports soffit cleanly under left edge & bent cap, never poking into driving surface
        let cb_pier = br.eval_point(450.5, 251.5, 1);
        assert_eq!(material(kind_at(&cb_pier, 100, 180, 1)), CONCRETE, "straddle pier shaft solid");
        let cb_cap = br.eval_point(450.5, 225.5, 1);
        assert_eq!(material(kind_at(&cb_cap, 100, 220, 1)), CONCRETE, "asymmetric inward bent cap solid beneath soffit");
        assert_eq!(kind_at(&cb_cap, 100, 244, 1), 0, "bent cap never pokes above driving deck");
    }

    #[test]
    fn pack_field_bins_angled_and_stacked_decks_within_capacity() {
        let mut out = Vec::new();
        Bridges::default().pack_field(0, 0, &mut out);
        assert_eq!(out, vec![0.0; 4], "empty bridges emit sentinel header");

        let f_lo = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | FLAG_AGAINST | (3 << 6) | (3 << 9);
        let f_hi = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | FLAG_CAP_START | FLAG_CAP_END | (4 << 6) | (4 << 9);
        let bin = make_test_bin(
            &[
                (f_lo, 14, &[(1000, 1000, 560, 62, 58, VFLAG_LEFT_OPEN), (1500, 1288, 600, 62, 58, 0)]),
                (f_hi, 16, &[(1000, 1000, 960, 70, 70, 0), (1500, 1288, 960, 70, 70, VFLAG_RAMP_IN)]),
            ],
            &[(1250, 1144, 125, 20, 10, -64, 110, 38, 42)],
        );
        let br = Bridges::parse(&bin).unwrap();
        br.pack_field(1250, 1144, &mut out);
        assert!(out.len() <= BRIDGE_CAPACITY && out.len() > BRIDGE_HEAD + BRIDGE_SIDE * BRIDGE_SIDE * 2);
        assert_eq!(out[2], BRIDGE_SIDE as f32);
        let cx = out[0];
        let cz = out[1];
        let first_seg = out[3] as usize;
        let first_pier = out[4] as usize;
        let seg_n = out[5] as usize;
        let pier_n = out[6] as usize;
        assert_eq!(seg_n, 2, "both stacked segments packed");
        assert_eq!(pier_n, 1, "pier packed after segments");
        assert_eq!(first_pier - first_seg, 2 * BRIDGE_SEG);
        assert_eq!(out.len() - first_pier, BRIDGE_PIER);

        // Midpoint bin must list both segments first, then the pier, and span pier foot through upper barrier.
        let gx = ((1250.0 - cx) / BRIDGE_BIN as f32).floor() as usize;
        let gz = ((1144.0 - cz) / BRIDGE_BIN as f32).floor() as usize;
        let bin_idx = gz * BRIDGE_SIDE + gx;
        let list = out[BRIDGE_HEAD + bin_idx * 2] as usize;
        let count = list % BRIDGE_SLOTS;
        let list_at = list / BRIDGE_SLOTS;
        assert_eq!(count, 3, "midpoint bin lists both stacked decks plus pier");
        assert!((out[list_at] as usize) < seg_n && (out[list_at + 1] as usize) < seg_n, "segments precede piers");
        assert_eq!(out[list_at + 2] as usize, seg_n, "pier id follows segments");
        let yr = out[BRIDGE_HEAD + bin_idx * 2 + 1] as u32;
        let lo_y = ((yr & 4095) as i32 - 512) * 2;
        let hi_y = ((yr >> 12) as i32 - 512) * 2;
        assert!(lo_y <= 20 && hi_y >= 241 + 9, "bin Y range [{lo_y}, {hi_y}] covers pier foot through upper barrier");

        // Verify packed pier record round-trip.
        assert!((out[first_pier] - (1250.0 - cx)).abs() < 1e-3);
        assert!((out[first_pier + 1] - (1144.0 - cz)).abs() < 1e-3);
        assert_eq!(out[first_pier + 2], 125.0);
        assert_eq!(out[first_pier + 3], 20.0);
        assert_eq!(out[first_pier + 4], 10.0);
        let nlen = (out[first_pier + 5].powi(2) + out[first_pier + 6].powi(2)).sqrt();
        assert!((nlen - 1.0).abs() < 1e-4, "cap direction normalized");
        let cap_lr = out[first_pier + 7] as u32;
        assert_eq!((cap_lr & 255, (cap_lr >> 8) & 255), (38, 42));

        // Verify exact 24-bit packed flags round-trip for both records.
        let p0 = out[first_seg + 15] as u32;
        assert_eq!(p0 & 1, 1, "motorway");
        assert_eq!((p0 >> 4) & 1, 1, "against");
        assert_eq!((p0 >> 9) & 7, 3, "3 lanes");
        assert_eq!((p0 >> 12) & 7, u32::from(VFLAG_LEFT_OPEN), "vf_a");
        assert_eq!((p0 >> 18) & 63, 14, "thick 14");

        let p1 = out[first_seg + BRIDGE_SEG + 15] as u32;
        assert_eq!((p1 >> 5) & 3, 2, "ext_start 10.0");
        assert_eq!((p1 >> 7) & 3, 2, "ext_end 10.0");
        assert_eq!((p1 >> 9) & 7, 4, "4 lanes");
        assert_eq!((p1 >> 15) & 7, u32::from(VFLAG_RAMP_IN), "vf_b");
        assert_eq!((p1 >> 18) & 63, 16, "thick 16");

        // Pier-only bridges still pack cleanly.
        let pier_only = Bridges::parse(&make_test_bin(&[], &[(1250, 1144, 125, 20, 10, 0, 127, 30, 30)])).unwrap();
        pier_only.pack_field(1250, 1144, &mut out);
        assert_eq!((out[5] as usize, out[6] as usize), (0, 1));
    }
}
