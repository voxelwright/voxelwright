//! The San Francisco Bay Area at true size, from data (#373). Where the town (city.rs) is rules alone, this is
//! rules over packs: a pack holds what was measured of a square of the real place (the ground, what stands on it
//! and how high, what the ground is, a colour for each top, every building's outline, where trees have their
//! trunks: engine/bay/bake.py makes one), and the rules here say what each cell of it is, at any coarseness, the
//! same on every machine that holds the same packs. Nothing is on until a pack is loaded: then the whole world
//! is the Bay's, and what no pack covers is level water.
//!
//! The frame: a cell is 10 cm; x is east and z is south from 500,000 m east, 4,250,000 m north of UTM zone 10N;
//! y is up from the bay's water. Sources and licences: .agents/skills/bay-sources.

mod frontage;
pub mod furniture;
mod park_walks;
mod segments;
use segments::Family;
mod sidewalks;
mod vegetation;
mod walk_widths;
pub(crate) mod street_faces;
pub(crate) mod wall_planes;
#[path = "road.rs"]
pub mod road;

use crate::arch;
use crate::bridges::{self, BridgePier, BridgeSegEval, Bridges, ColumnBridges};
use crate::hash::{hash, hash3};
use crate::heroes;
use crate::kinds::*;
use crate::roofs::{self, FitInput, FittedRoof, RoofBox, RoofEval, RoofFitScratch, RoofKind, FITTED_ROOF_BAYC_BYTES, ROOF_BOX_BAYC_BYTES};
use crate::scratch::{Run, Scratch};
use crate::tree::{Kind, SIDE, at};
use std::cell::{Cell, RefCell};

thread_local! {
    static ON: Cell<bool> = const { Cell::new(false) };
    static PACKS: RefCell<Vec<Pack>> = const { RefCell::new(Vec::new()) };
    static REUSE_PACKS: Cell<bool> = const { Cell::new(false) };
    static SPARE_PACKS: RefCell<Vec<Pack>> = const { RefCell::new(Vec::new()) };
    static PACK_GEN: Cell<u32> = const { Cell::new(1) };
    static ROOM: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static COOKED: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    /// The pack `load` last took, until it is asked after (`came`): where its columns start and end, and its `gstep`.
    static CAME: Cell<Option<([i32; 2], [i32; 2], i32)>> = const { Cell::new(None) };
    static HEROES: RefCell<Vec<Hero>> = const { RefCell::new(Vec::new()) };
    static LANDMARKS: Cell<bool> = const { Cell::new(true) };
    static STYLE_C: Cell<bool> = const { Cell::new(true) };
    static FIT_ROOFS: Cell<bool> = const { Cell::new(true) };
    static MARKS: RefCell<Marks> = RefCell::new(Marks::default());
    static KERBS: RefCell<Kerbs> = RefCell::new(Kerbs::default());
    static BRIDGES: RefCell<Bridges> = RefCell::new(Bridges::default());
    static BRIDGES_LOADED: Cell<bool> = const { Cell::new(false) };
    static SECTOR_COLS: RefCell<SectorColCache> = RefCell::new(SectorColCache::default());
    static SOLID_CACHE: RefCell<Box<[SolidEntry; 2048]>> = RefCell::new(Box::new([SolidEntry::EMPTY; 2048]));
    static FOOTING_CACHE: RefCell<Box<[FootingEntry; 1024]>> = RefCell::new(Box::new([FootingEntry::EMPTY; 1024]));
}

#[derive(Clone, Copy)]
struct FootingEntry {
    x: i32,
    z: i32,
    epoch: u32,
    y: i32,
    paved: bool,
}

impl FootingEntry {
    const EMPTY: Self = Self { x: 0, z: 0, epoch: 0, y: 0, paved: false };
}

#[inline]
fn bump_gen() {
    let next = PACK_GEN.get().wrapping_add(1);
    PACK_GEN.set(if next == 0 { 1 } else { next });
}

/// Monotonic Bay pack / overlay generation counter (`PACK_GEN`), bumped whenever packs or overlays change (#307).
#[inline]
pub(crate) fn pack_gen() -> u32 {
    PACK_GEN.get()
}

#[derive(Clone, Copy)]
struct SolidEntry {
    x: i32,
    z: i32,
    epoch: u32,
    top: i32,
    g: i32,
    ground: Kind,
    /** Lowest fixture cell in this column (`i32::MAX` when none; `i32::MIN` on non-open columns): queries below `ceil` hit the O(1) open-column path. */
    ceil: i32,
    /** Highest cell that could possibly be solid in this column (buildings, roofs, trees, fixtures): any query with `y > air_above` is guaranteed air. */
    air_above: i32,
}

impl SolidEntry {
    const EMPTY: Self = Self { x: 0, z: 0, epoch: 0, top: 0, g: 0, ground: 0, ceil: 0, air_above: i32::MAX };
}

#[derive(Default)]
struct SectorColCache {
    low_x: i32,
    low_z: i32,
    lod: u32,
    epoch: u32,
    cols: Vec<OwnedColumn>,
    kerbs: Vec<KerbEval>,
    bridges: Vec<BridgeSegEval>,
    piers: Vec<BridgePier>,
}

/// Paint and rails on the road, from the street graph (#450, the page's `marks`): lane lines, centre lines, crossings
/// and tracks. The march draws them as lines over the asphalt (page/marks.ts); sector workers only need where they are
/// drawn, for there the bake's own paint and rails (class bits 32 and 64, settled per 50 cm sample from the aerial)
/// are not: they were blocks and bands. Drawn as 10 cm cells here, a line at an angle to the cells was a staircase.
#[derive(Default)]
struct Marks {
    lines: road::Lines,
    covers: Vec<[i32; 4]>,
}

const MAX_MARK_BYTES: usize = 128 << 20;

/// Reserve the optional graph without trapping on memory pressure. Leave
/// the staging buffer usable for the smaller coverage file on refusal.
pub fn marks_room(bytes: usize) -> *mut u8 {
    if bytes < 12 || bytes % 4 != 0 || bytes > MAX_MARK_BYTES {
        return std::ptr::null_mut();
    }
    ROOM.with_borrow_mut(|r| {
        r.clear();
        if r.try_reserve_exact(bytes).is_err() { return std::ptr::null_mut(); }
        r.resize(bytes, 0);
        r.as_mut_ptr()
    })
}

/// Takes the marks in the room (`room`): little-endian words, `MARK`, how many covered squares and how many segments,
/// then the squares (x0, z0, x1, z1) and the segments (x0, z0, x1, z1, style). Returns the segments, or -1.
pub fn marks() -> i32 {
    load_marks(false)
}

#[derive(Debug, PartialEq)]
enum MarkError {
    Invalid,
    Memory,
    Budget,
}

impl From<std::collections::TryReserveError> for MarkError {
    fn from(_: std::collections::TryReserveError) -> Self { Self::Memory }
}

pub fn load_marks(surface_only: bool) -> i32 {
    match decode_marks(ROOM.with_borrow_mut(std::mem::take), surface_only) {
        Ok(n) => n,
        // Retain the original bay_marks ABI for legacy workers.
        Err(MarkError::Memory) if surface_only => -2,
        Err(MarkError::Budget) if surface_only => {
            // Do not retain a previous graph's relief on a live replacement.
            MARKS.with_borrow_mut(|held| held.lines = road::Lines::default());
            bump_gen();
            -3
        }
        Err(_) => -1,
    }
}

fn decode_marks(bytes: Vec<u8>, surface_only: bool) -> Result<i32, MarkError> {
    use MarkError::Invalid;
    if bytes.len() < 12 || bytes.len() % 4 != 0 || bytes.len() > MAX_MARK_BYTES { return Err(Invalid); }
    let mut w = Vec::new();
    w.try_reserve_exact(bytes.len() / 4)?;
    w.extend(bytes.chunks_exact(4).map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]])));
    std::mem::drop(bytes);
    if w[0] != 0x4b52_414d { return Err(Invalid); }
    let nc = usize::try_from(w[1]).map_err(|_| Invalid)?;
    let ns = usize::try_from(w[2]).map_err(|_| Invalid)?;
    let end = nc.checked_mul(4).and_then(|n| n.checked_add(3)).ok_or(Invalid)?;
    if ns.checked_mul(5).and_then(|n| end.checked_add(n)) != Some(w.len()) { return Err(Invalid); }
    let mut covers = Vec::new();
    covers.try_reserve_exact(nc)?;
    covers.extend(w[3..end].chunks_exact(4).map(|c| [c[0], c[1], c[2], c[3]]));
    let lines = road::Lines::index(&w[end..], surface_only)?;
    MARKS.with_borrow_mut(|held| {
        // The page already has the coverage from marks-squares.bin. A
        // compact profile packet must not discard it.
        if !surface_only || !covers.is_empty() { held.covers = covers; }
        held.lines = lines;
    });
    bump_gen();
    Ok(ns as i32)
}

/// Whether the graph's marks are drawn at a column: then the bake's paint and rails are not.
fn marked_place(x: i32, z: i32) -> bool {
    MARKS.with_borrow(|m| m.covers.iter().any(|c| x >= c[0] && z >= c[1] && x < c[2] && z < c[3]))
}

/// Reach in 10 cm cells around a surveyed kerb polyline within which its exact signed distance overrides the
/// 50 cm road/pavement raster (1.8 m, wide enough to straighten every 0.5-1.0 m raster step without crossing a lane).
const KERB_REACH: f32 = 18.0;
/// The palette grey of every measured asphalt (1 white to 15 black): the city's median of the aerial's road brightness
/// (#1114: 70% of measured road samples). The aerial's per-50 cm brightness, stepped to greys 8 to 12 as it was before,
/// laid blotches across every lane from shadows, cars and patching (a grey apart is 40% of the light the road sends
/// back), 8.8% of lane samples off their street's grey (sf/check-streets.mjs). The road's wear is the shading's
/// (page/asphalt-look.ts, #1082), in continuous values, not a cell's colour byte.
const MEASURED_ASPHALT: u8 = 9;
/// Maximum reach (6.5 m) to strip continuous raster ROAD bleed past a surveyed kerb into an adjoining sidewalk.
const KERB_BLEED_REACH: f32 = 65.0;
/// Spatial bucket size for surveyed kerb segments: 512 cells (51.2 m) in a compact CSR grid.
const KERB_BUCKET_SHIFT: i32 = 9;
const KERB_POLY_CLOSED: u32 = 1 << 31;
const KERB_MAX_POLYS: usize = (1 << 17) - 1;
const KERB_MAX_VERTS_PER_POLY: usize = (1 << 15) - 1;

/// Oriented surveyed kerb polylines for San Francisco (`sf/kerbs.mjs`, #150), indexed in a compact CSR bucket grid.
/// Every segment is oriented so LEFT of `a -> b` in `(x east, z south)` is PAVEMENT (`sdf >= 0`) and RIGHT is ROAD (`sdf < 0`).
#[derive(Default)]
struct Kerbs {
    /// Optional DataSF sidewalk width in 10 cm cells for each outgoing edge.
    widths: Vec<u8>,
    /// Quarter-cell coordinates (`x * 4, z * 4`, 2.5 cm precision).
    verts: Vec<[i32; 2]>,
    /// Per polyline: `(first_vert, len | (closed << 31))`.
    polys: Vec<(u32, u32)>,
    bx0: i32,
    bz0: i32,
    bw: i32,
    bh: i32,
    bucket_offsets: Vec<u32>,
    /// Packed `(poly_idx << 15) | seg_idx`.
    bucket_segs: Vec<u32>,
}

/// Precomputed kerb segment hoisted for one sector column so per-column and 8x8 sub-cell SDF queries stay cheap.
#[derive(Clone, Copy)]
struct KerbEval {
    ax: f32,
    az: f32,
    dx: f32,
    dz: f32,
    len2: f32,
    nx: f32,
    nz: f32,
    anx: f32,
    anz: f32,
    bnx: f32,
    bnz: f32,
    open_a: bool,
    open_b: bool,
}

#[derive(Clone, Copy)]
struct KerbHit {
    d2: f32,
    signed: f32,
    cx: f32,
    cz: f32,
    open_end: bool,
}

impl KerbHit {
    const NONE: Self = Self { d2: f32::MAX, signed: 0.0, cx: 0.0, cz: 0.0, open_end: true };
}

#[inline]
fn eval_kerb_seg(e: &KerbEval, px: f32, pz: f32, reach: f32, best: &mut KerbHit) {
    let vx = px - e.ax;
    let vz = pz - e.az;
    let raw_t = (vx * e.dx + vz * e.dz) / e.len2;
    if (e.open_a && raw_t < 0.0) || (e.open_b && raw_t > 1.0) {
        let over = if raw_t < 0.0 { -raw_t } else { raw_t - 1.0 };
        if over * over * e.len2 > 1.0 {
            return;
        }
    }
    let t = raw_t.clamp(0.0, 1.0);
    let cx = e.ax + e.dx * t;
    let cz = e.az + e.dz * t;
    let rx = px - cx;
    let rz = pz - cz;
    let d2 = rx * rx + rz * rz;
    if d2 > reach * reach {
        return;
    }
    let open_end = (e.open_a && raw_t <= 0.0) || (e.open_b && raw_t >= 1.0);
    if best.d2 < f32::MAX {
        if open_end && !best.open_end && d2 >= best.d2 - 0.0625 {
            return;
        }
        if !open_end && best.open_end {
            if d2 > best.d2 + 0.0625 {
                return;
            }
        } else if d2 >= best.d2 - 1e-6 {
            return;
        }
    }
    let (pnx, pnz) = if raw_t <= 0.0 {
        (e.anx, e.anz)
    } else if raw_t >= 1.0 {
        (e.bnx, e.bnz)
    } else {
        (e.nx, e.nz)
    };
    let dot = rx * pnx + rz * pnz;
    let dist = d2.sqrt();
    *best = KerbHit { d2, signed: if dot >= 0.0 { dist } else { -dist }, cx, cz, open_end };
}

#[inline]
fn signed_distance_in_slice_reach(kerbs: &[KerbEval], px: f32, pz: f32, reach: f32) -> Option<KerbHit> {
    if kerbs.is_empty() {
        return None;
    }
    let mut best = KerbHit::NONE;
    for e in kerbs {
        eval_kerb_seg(e, px, pz, reach, &mut best);
    }
    (best.d2 < f32::MAX).then_some(best)
}

#[inline]
fn signed_distance_in_slice(kerbs: &[KerbEval], px: f32, pz: f32) -> Option<f32> {
    signed_distance_in_slice_reach(kerbs, px, pz, KERB_REACH).map(|h| h.signed)
}

impl Kerbs {
    fn seg_normal(&self, a: [i32; 2], b: [i32; 2]) -> Option<(f32, f32)> {
        let dx = (b[0] - a[0]) as f32 * 0.25;
        let dz = (b[1] - a[1]) as f32 * 0.25;
        let len = (dx * dx + dz * dz).sqrt();
        (len > 1e-4).then(|| (-dz / len, dx / len))
    }

    fn eval_of(&self, poly_idx: usize, seg_idx: usize) -> Option<KerbEval> {
        let (first, packed) = self.polys[poly_idx];
        let closed = packed & KERB_POLY_CLOSED != 0;
        let count = (packed & !KERB_POLY_CLOSED) as usize;
        let start = first as usize;
        let a = self.verts[start + seg_idx];
        let next_i = if seg_idx + 1 < count { seg_idx + 1 } else { 0 };
        let b = self.verts[start + next_i];
        let ax = a[0] as f32 * 0.25;
        let az = a[1] as f32 * 0.25;
        let dx = (b[0] - a[0]) as f32 * 0.25;
        let dz = (b[1] - a[1]) as f32 * 0.25;
        let len2 = dx * dx + dz * dz;
        if len2 <= 1e-6 {
            return None;
        }
        let inv_len = 1.0 / len2.sqrt();
        let (nx, nz) = (-dz * inv_len, dx * inv_len);
        let open_a = !closed && seg_idx == 0;
        let open_b = !closed && seg_idx + 1 == count - 1;
        let (anx, anz) = if !open_a {
            let prev_i = if seg_idx > 0 { seg_idx - 1 } else { count - 1 };
            if let Some((pnx, pnz)) = self.seg_normal(self.verts[start + prev_i], a) {
                let (bx, bz) = (pnx + nx, pnz + nz);
                let bl = (bx * bx + bz * bz).sqrt();
                if bl > 1e-4 { (bx / bl, bz / bl) } else { (nx, nz) }
            } else {
                (nx, nz)
            }
        } else {
            (nx, nz)
        };
        let (bnx, bnz) = if !open_b {
            let after_i = if next_i + 1 < count { next_i + 1 } else { 0 };
            if let Some((nnx, nnz)) = self.seg_normal(b, self.verts[start + after_i]) {
                let (bx, bz) = (nx + nnx, nz + nnz);
                let bl = (bx * bx + bz * bz).sqrt();
                if bl > 1e-4 { (bx / bl, bz / bl) } else { (nx, nz) }
            } else {
                (nx, nz)
            }
        } else {
            (nx, nz)
        };
        Some(KerbEval { ax, az, dx, dz, len2, nx, nz, anx, anz, bnx, bnz, open_a, open_b })
    }

    fn nearby_ids(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> Vec<u32> {
        if self.verts.is_empty() || self.bw <= 0 || self.bh <= 0 {
            return Vec::new();
        }
        let m = KERB_BLEED_REACH as i32 + 2;
        let b_x0 = ((x0 - m) >> KERB_BUCKET_SHIFT).max(self.bx0);
        let b_x1 = ((x1 + m) >> KERB_BUCKET_SHIFT).min(self.bx0 + self.bw - 1);
        let b_z0 = ((z0 - m) >> KERB_BUCKET_SHIFT).max(self.bz0);
        let b_z1 = ((z1 + m) >> KERB_BUCKET_SHIFT).min(self.bz0 + self.bh - 1);
        if b_x0 > b_x1 || b_z0 > b_z1 {
            return Vec::new();
        }
        let mut ids = Vec::new();
        for bz in b_z0..=b_z1 {
            let row = ((bz - self.bz0) * self.bw) as usize;
            for bx in b_x0..=b_x1 {
                let idx = row + (bx - self.bx0) as usize;
                let lo = self.bucket_offsets[idx] as usize;
                let hi = self.bucket_offsets[idx + 1] as usize;
                ids.extend_from_slice(&self.bucket_segs[lo..hi]);
            }
        }
        if ids.is_empty() {
            return Vec::new();
        }
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    fn for_box(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> Vec<KerbEval> {
        let ids = self.nearby_ids(x0, z0, x1, z1);
        let m = KERB_BLEED_REACH as i32 + 2;
        let (fx0, fz0, fx1, fz1) = ((x0 - m) as f32, (z0 - m) as f32, (x1 + m) as f32, (z1 + m) as f32);
        let mut out = Vec::with_capacity(ids.len());
        for packed in ids {
            let poly_idx = (packed >> 15) as usize;
            let seg_idx = (packed & 0x7fff) as usize;
            let (first, packed_poly) = self.polys[poly_idx];
            let count = (packed_poly & !KERB_POLY_CLOSED) as usize;
            let start = first as usize;
            let a = self.verts[start + seg_idx];
            let b = self.verts[start + if seg_idx + 1 < count { seg_idx + 1 } else { 0 }];
            let (ax, az) = (a[0] as f32 * 0.25, a[1] as f32 * 0.25);
            let (bx, bz) = (b[0] as f32 * 0.25, b[1] as f32 * 0.25);
            if ax.max(bx) < fx0 || ax.min(bx) > fx1 || az.max(bz) < fz0 || az.min(bz) > fz1 {
                continue;
            }
            if let Some(e) = self.eval_of(poly_idx, seg_idx) {
                out.push(e);
            }
        }
        out
    }

    fn signed_distance(&self, px: f32, pz: f32) -> Option<f32> {
        self.signed_distance_within(px, pz, KERB_REACH).map(|h| h.signed)
    }

    fn signed_distance_within(&self, px: f32, pz: f32, reach: f32) -> Option<KerbHit> {
        if self.verts.is_empty() || self.bw <= 0 || self.bh <= 0 {
            return None;
        }
        let reach2 = reach * reach;
        let m = reach + 1.0;
        let b_x0 = ((px - m).floor() as i32 >> KERB_BUCKET_SHIFT).max(self.bx0);
        let b_x1 = ((px + m).floor() as i32 >> KERB_BUCKET_SHIFT).min(self.bx0 + self.bw - 1);
        let b_z0 = ((pz - m).floor() as i32 >> KERB_BUCKET_SHIFT).max(self.bz0);
        let b_z1 = ((pz + m).floor() as i32 >> KERB_BUCKET_SHIFT).min(self.bz0 + self.bh - 1);
        if b_x0 > b_x1 || b_z0 > b_z1 {
            return None;
        }
        let mut best = KerbHit::NONE;
        for bz in b_z0..=b_z1 {
            let row = ((bz - self.bz0) * self.bw) as usize;
            for bx in b_x0..=b_x1 {
                let idx = row + (bx - self.bx0) as usize;
                let lo = self.bucket_offsets[idx] as usize;
                let hi = self.bucket_offsets[idx + 1] as usize;
                for &packed in &self.bucket_segs[lo..hi] {
                    let poly_idx = (packed >> 15) as usize;
                    let seg_idx = (packed & 0x7fff) as usize;
                    let (first, packed_poly) = self.polys[poly_idx];
                    let closed = packed_poly & KERB_POLY_CLOSED != 0;
                    let count = (packed_poly & !KERB_POLY_CLOSED) as usize;
                    let start = first as usize;
                    let a = self.verts[start + seg_idx];
                    let next_i = if seg_idx + 1 < count { seg_idx + 1 } else { 0 };
                    let b = self.verts[start + next_i];
                    let ax = a[0] as f32 * 0.25;
                    let az = a[1] as f32 * 0.25;
                    let bx = b[0] as f32 * 0.25;
                    let bz = b[1] as f32 * 0.25;
                    if px < ax.min(bx) - reach
                        || px > ax.max(bx) + reach
                        || pz < az.min(bz) - reach
                        || pz > az.max(bz) + reach
                    {
                        continue;
                    }
                    let dx = bx - ax;
                    let dz = bz - az;
                    let len2 = dx * dx + dz * dz;
                    if len2 <= 1e-6 {
                        continue;
                    }
                    let vx = px - ax;
                    let vz = pz - az;
                    let raw_t = (vx * dx + vz * dz) / len2;
                    let open_a = !closed && seg_idx == 0;
                    let open_b = !closed && seg_idx + 1 == count - 1;
                    if (open_a && raw_t < 0.0) || (open_b && raw_t > 1.0) {
                        let over = if raw_t < 0.0 { -raw_t } else { raw_t - 1.0 };
                        if over * over * len2 > 1.0 {
                            continue;
                        }
                    }
                    let t = raw_t.clamp(0.0, 1.0);
                    let cx = ax + dx * t;
                    let cz = az + dz * t;
                    let rx = px - cx;
                    let rz = pz - cz;
                    let d2 = rx * rx + rz * rz;
                    if d2 > reach2 {
                        continue;
                    }
                    let open_end = (open_a && raw_t <= 0.0) || (open_b && raw_t >= 1.0);
                    if best.d2 < f32::MAX {
                        if open_end && !best.open_end && d2 >= best.d2 - 0.0625 {
                            continue;
                        }
                        if !open_end && best.open_end {
                            if d2 > best.d2 + 0.0625 {
                                continue;
                            }
                        } else if d2 >= best.d2 - 1e-6 {
                            continue;
                        }
                    }
                    let inv_len = 1.0 / len2.sqrt();
                    let (nx, nz) = (-dz * inv_len, dx * inv_len);
                    let (pnx, pnz) = if raw_t <= 0.0 {
                        if !open_a {
                            let prev_i = if seg_idx > 0 { seg_idx - 1 } else { count - 1 };
                            if let Some((onx, onz)) = self.seg_normal(self.verts[start + prev_i], a) {
                                let (mx, mz) = (onx + nx, onz + nz);
                                let ml = (mx * mx + mz * mz).sqrt();
                                if ml > 1e-4 { (mx / ml, mz / ml) } else { (nx, nz) }
                            } else {
                                (nx, nz)
                            }
                        } else {
                            (nx, nz)
                        }
                    } else if raw_t >= 1.0 {
                        if !open_b {
                            let after_i = if next_i + 1 < count { next_i + 1 } else { 0 };
                            if let Some((nnx, nnz)) = self.seg_normal(b, self.verts[start + after_i]) {
                                let (mx, mz) = (nx + nnx, nz + nnz);
                                let ml = (mx * mx + mz * mz).sqrt();
                                if ml > 1e-4 { (mx / ml, mz / ml) } else { (nx, nz) }
                            } else {
                                (nx, nz)
                            }
                        } else {
                            (nx, nz)
                        }
                    } else {
                        (nx, nz)
                    };
                    let dot = rx * pnx + rz * pnz;
                    let dist = d2.sqrt();
                    best = KerbHit { d2, signed: if dot >= 0.0 { dist } else { -dist }, cx, cz, open_end };
                }
            }
        }
        (best.d2 < f32::MAX).then_some(best)
    }
}

/// Takes surveyed kerb polylines in the room (`room`; sf/kerbs.mjs): little-endian `KERB`, version 1,
/// polyline count, vertex count, then each polyline as `(flagsAndLen, x0, z0, (m - 1) * (dx_i16, dz_i16))`
/// in quarter-cells (2.5 cm). Returns polyline count, or -1 on invalid bytes (leaving existing kerbs intact).
pub fn kerbs() -> i32 {
    let bytes = ROOM.with_borrow_mut(std::mem::take);
    if bytes.len() < 16 || bytes.len() > 128 << 20 {
        return -1;
    }
    let rd_i32 = |o: usize| i32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
    let rd_u32 = |o: usize| u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
    let rd_i16 = |o: usize| i16::from_le_bytes([bytes[o], bytes[o + 1]]);
    if rd_i32(0) != 0x4252_454b || rd_i32(4) != 1 {
        return -1;
    }
    let (Ok(n_polys), Ok(n_verts)) = (usize::try_from(rd_i32(8)), usize::try_from(rd_i32(12))) else {
        return -1;
    };
    if n_polys > KERB_MAX_POLYS || n_verts > 4_000_000 {
        return -1;
    }
    let mut verts: Vec<[i32; 2]> = Vec::with_capacity(n_verts);
    let mut polys: Vec<(u32, u32)> = Vec::with_capacity(n_polys);
    let mut off = 16usize;
    let (mut min_bx, mut max_bx) = (i32::MAX, i32::MIN);
    let (mut min_bz, mut max_bz) = (i32::MAX, i32::MIN);
    for _ in 0..n_polys {
        if off + 12 > bytes.len() {
            return -1;
        }
        let header = rd_u32(off);
        let closed = header & KERB_POLY_CLOSED != 0;
        let m = (header & !KERB_POLY_CLOSED) as usize;
        if m < if closed { 3 } else { 2 } || m > KERB_MAX_VERTS_PER_POLY {
            return -1;
        }
        let Some(need) = off.checked_add(12).and_then(|o| o.checked_add((m - 1).checked_mul(4)?)) else {
            return -1;
        };
        if need > bytes.len() || verts.len() + m > n_verts {
            return -1;
        }
        let first = verts.len() as u32;
        let mut x = rd_i32(off + 4);
        let mut z = rd_i32(off + 8);
        off += 12;
        let record_pt = |qx: i32, qz: i32, min_bx: &mut i32, max_bx: &mut i32, min_bz: &mut i32, max_bz: &mut i32| {
            let bx = (qx >> 2) >> KERB_BUCKET_SHIFT;
            let bz = (qz >> 2) >> KERB_BUCKET_SHIFT;
            *min_bx = (*min_bx).min(bx);
            *max_bx = (*max_bx).max(bx);
            *min_bz = (*min_bz).min(bz);
            *max_bz = (*max_bz).max(bz);
        };
        verts.push([x, z]);
        record_pt(x, z, &mut min_bx, &mut max_bx, &mut min_bz, &mut max_bz);
        for _ in 1..m {
            let Some(nx) = x.checked_add(rd_i16(off) as i32) else { return -1; };
            let Some(nz) = z.checked_add(rd_i16(off + 2) as i32) else { return -1; };
            x = nx;
            z = nz;
            off += 4;
            verts.push([x, z]);
            record_pt(x, z, &mut min_bx, &mut max_bx, &mut min_bz, &mut max_bz);
        }
        polys.push((first, header));
    }
    if verts.len() != n_verts { return -1; }
    let widths = match &bytes[off..] {
        [] => Vec::new(),
        [b'S', b'W', b'0', b'1', w @ ..] if w.len() == n_verts && w.iter().all(|&n| n <= 122) => w.to_vec(),
        _ => return -1,
    };
    if n_polys == 0 {
        install_kerbs(Kerbs::default());
        bump_gen();
        return 0;
    }
    let Some(bw) = max_bx.checked_sub(min_bx).and_then(|d| d.checked_add(1)) else { return -1; };
    let Some(bh) = max_bz.checked_sub(min_bz).and_then(|d| d.checked_add(1)) else { return -1; };
    let Some(n_buckets) = (bw as usize).checked_mul(bh as usize) else { return -1; };
    if bw <= 0 || bh <= 0 || n_buckets > 4_000_000 {
        return -1;
    }
    // 2-pass CSR bucket index: zero per-bucket Vec allocations so every core holds all of SF in ~4.5 MB.
    let mut counts = vec![0u32; n_buckets];
    for &(first, packed) in &polys {
        let closed = packed & KERB_POLY_CLOSED != 0;
        let m = (packed & !KERB_POLY_CLOSED) as usize;
        let segs = if closed { m } else { m - 1 };
        let start = first as usize;
        for si in 0..segs {
            let a = verts[start + si];
            let b = verts[start + if si + 1 < m { si + 1 } else { 0 }];
            let x0 = ((a[0].min(b[0]) >> 2) >> KERB_BUCKET_SHIFT) - min_bx;
            let x1 = ((a[0].max(b[0]) >> 2) >> KERB_BUCKET_SHIFT) - min_bx;
            let z0 = ((a[1].min(b[1]) >> 2) >> KERB_BUCKET_SHIFT) - min_bz;
            let z1 = ((a[1].max(b[1]) >> 2) >> KERB_BUCKET_SHIFT) - min_bz;
            for bz in z0..=z1 {
                let row = (bz * bw) as usize;
                for bx in x0..=x1 {
                    counts[row + bx as usize] += 1;
                }
            }
        }
    }
    let mut bucket_offsets = Vec::with_capacity(n_buckets + 1);
    let mut total = 0u32;
    for &c in &counts {
        bucket_offsets.push(total);
        let Some(next) = total.checked_add(c) else { return -1; };
        total = next;
    }
    bucket_offsets.push(total);
    let mut cursor = bucket_offsets[..n_buckets].to_vec();
    let mut bucket_segs = vec![0u32; total as usize];
    for (pi, &(first, packed)) in polys.iter().enumerate() {
        let closed = packed & KERB_POLY_CLOSED != 0;
        let m = (packed & !KERB_POLY_CLOSED) as usize;
        let segs = if closed { m } else { m - 1 };
        let start = first as usize;
        for si in 0..segs {
            let a = verts[start + si];
            let b = verts[start + if si + 1 < m { si + 1 } else { 0 }];
            let x0 = ((a[0].min(b[0]) >> 2) >> KERB_BUCKET_SHIFT) - min_bx;
            let x1 = ((a[0].max(b[0]) >> 2) >> KERB_BUCKET_SHIFT) - min_bx;
            let z0 = ((a[1].min(b[1]) >> 2) >> KERB_BUCKET_SHIFT) - min_bz;
            let z1 = ((a[1].max(b[1]) >> 2) >> KERB_BUCKET_SHIFT) - min_bz;
            let id = ((pi as u32) << 15) | (si as u32);
            for bz in z0..=z1 {
                let row = (bz * bw) as usize;
                for bx in x0..=x1 {
                    let idx = row + bx as usize;
                    let slot = cursor[idx] as usize;
                    bucket_segs[slot] = id;
                    cursor[idx] = (slot + 1) as u32;
                }
            }
        }
    }
    install_kerbs(Kerbs { widths, verts, polys, bx0: min_bx, bz0: min_bz, bw, bh, bucket_offsets, bucket_segs });
    bump_gen();
    n_polys as i32
}

// The deferred page survey can settle after the first terrain tiles.
fn install_kerbs(k: Kerbs) {
    PACKS.with_borrow_mut(|packs| {
        for p in packs { walk_widths::apply(p, &k); }
    });
    KERBS.with_borrow_mut(|held| *held = k);
}

/// Takes surveyed elevated bridges, viaducts, ramps and concrete piers in the room (`room`; sf/bridges.mjs, #228).
/// Returns span count, or -1 on invalid bytes (leaving any previously loaded bridges intact).
pub fn bridges() -> i32 {
    let bytes = ROOM.with_borrow_mut(std::mem::take);
    let Some(parsed) = Bridges::parse(&bytes) else {
        return -1;
    };
    let n = parsed.span_count() as i32;
    BRIDGES.with_borrow_mut(|held| *held = parsed);
    BRIDGES_LOADED.set(true);
    bump_gen();
    n
}

/// Elevated bridge deck top cell (`top_g + 1`, matching `feet_at`) at `(x, z)` for OSM `layer`, or `i32::MIN`.
/// Falls back to hero suspension bridge decks (Golden Gate Bridge, Bay Bridge) for `layer >= 1` so traffic rides on
/// the roadway deck instead of dropping onto the shore or water beneath (#228, #249).
pub fn bridge_y(x: i32, z: i32, layer: i32) -> i32 {
    // A surveyed deck of the road's own layer is the answer. One of another layer is the answer only where no hero
    // bridge has a deck: at the Bay Bridge's west end the surveyed lower roadway runs a metre further under the hero's
    // upper one than the surveyed upper roadway reaches, and a road on the upper one must not be given it (#712).
    let surveyed = BRIDGES.with_borrow(|b| b.deck_for_layer(x, z, layer));
    if let Some((by, 0)) = surveyed {
        return by;
    }
    let (heroes, hero_n) = heroes_at(x, z, 1);
    for slot in 0..hero_n as usize {
        if let Some((h, u, w)) = heroes[slot] {
            // Elevated roads (layer >= 1) ride on Golden Gate & Bay Bridge decks; on the Golden Gate Toll Plaza
            // landing (u < -1285 m, well south of Fort Point/Marine Drive), layer 0 highway stubs join the deck too (#249).
            if layer >= 1 || (layer == 0 && h.sort == heroes::GOLDEN_GATE && u < -1285.0) {
                if let Some(deck_m) = heroes::bridge_deck_m(h.sort, u, w, layer) {
                    return h.at[1] + (deck_m * 10.0 + 0.5).floor() as i32;
                }
            }
        }
    }
    surveyed.map_or(i32::MIN, |(by, _)| by)
}

/// Excavated Broadway Tunnel driving-surface top cell (`floor_g + 1`, matching `feet_at` & `bridge_y`)
/// when `(x, z)` lies inside either drivable tunnel bore, or `i32::MIN` outside (#352).
pub fn tunnel_y(x: i32, z: i32) -> i32 {
    if !ON.get() {
        return i32::MIN;
    }
    broadway_tunnel_surface_y(x, z)
}

/// A landmark (#423, heroes.rs) standing in the world: which rule, where its frame's middle and foot are in cells,
/// which way its `u` runs in the world's x and z, and the square of the world's cells it keeps within. The page says
/// where each stands (#450, `hero`), every core alike, so that no tile is cut again for one.
#[derive(Clone, Copy)]
struct Hero {
    sort: u32,
    at: [i32; 3],
    along: [f32; 2],
    low: [i32; 2],
    high: [i32; 2],
}

impl Hero {
    fn local(&self, x: i32, z: i32, half: f32) -> (f32, f32) {
        let (dx, dz) = ((x - self.at[0]) as f32 + half, (z - self.at[2]) as f32 + half);
        ((dx * self.along[0] + dz * self.along[1]) * 0.1, (dz * self.along[0] - dx * self.along[1]) * 0.1)
    }
}

/// A landmark stands at (x, z) in cells, its foot at height `foot`, its `u` turned `turn` millionths of a radian from
/// the world's x towards z. 0 where no rule has that sort.
pub fn hero(sort: u32, x: i32, z: i32, foot: i32, turn: i32) -> i32 {
    let Some(r) = heroes::reach(sort) else { return 0 };
    let t = turn as f32 * 1e-6;
    let along = [t.cos(), t.sin()];
    let (mut low, mut high) = ([i32::MAX; 2], [i32::MIN; 2]);
    for (u, w) in [(r[0], r[2]), (r[3], r[2]), (r[0], r[5]), (r[3], r[5])] {
        let corner = [x + ((u * along[0] - w * along[1]) * 10.0) as i32, z + ((u * along[1] + w * along[0]) * 10.0) as i32];
        for a in 0..2 {
            low[a] = low[a].min(corner[a] - 1);
            high[a] = high[a].max(corner[a] + 1);
        }
    }
    HEROES.with_borrow_mut(|h| h.push(Hero { sort, at: [x, foot, z], along, low, high }));
    bump_gen();
    1
}

/// Whether landmarks are made as the world's cells: off, the place is as the tiles have it (for what they cost).
pub fn landmarks(on: bool) {
    LANDMARKS.set(on);
    bump_gen();
}

/// Whether Style C rules are active in this core instance (reload-time flag, #1435): default on.
pub fn style(on: bool) {
    STYLE_C.set(on);
    bump_gen();
}

/// Whether Style C is active in this core instance (#1042).
#[inline]
pub fn is_style_c() -> bool {
    STYLE_C.get()
}

/// Whether clean parametric roof fitting is active on Bay tile loads (#1108): default on.
pub fn roofs(on: bool) {
    FIT_ROOFS.set(on);
    bump_gen();
}

/// Whether clean parametric roof fitting is active in this core instance (#1108).
#[inline]
pub fn is_fit_roofs() -> bool {
    FIT_ROOFS.get()
}

/// Diagnostic: fitted roof kind code for building `bldg_idx` in loaded pack `pack_idx` (#1108).
pub fn roof_kind(pack_idx: i32, bldg_idx: i32) -> i32 {
    let (Ok(pi), Ok(bi)) = (usize::try_from(pack_idx), usize::try_from(bldg_idx)) else {
        return -1;
    };
    PACKS.with_borrow(|packs| {
        let Some(p) = packs.get(pi) else { return -1 };
        if bi >= p.buildings.len() {
            return -1;
        }
        p.roofs.get(bi).map_or(0, FittedRoof::kind_code)
    })
}

/// Diagnostic: how many cells the parapet of building `bldg_idx`'s fitted flat roof rises (`0` = no ring), or
/// `-1` if it has no fitted flat roof (#1108).
pub fn roof_parapet(pack_idx: i32, bldg_idx: i32) -> i32 {
    let (Ok(pi), Ok(bi)) = (usize::try_from(pack_idx), usize::try_from(bldg_idx)) else {
        return -1;
    };
    PACKS.with_borrow(|packs| match packs.get(pi).and_then(|p| p.roofs.get(bi)).map(|r| r.kind) {
        Some(RoofKind::Flat { parapet_h, .. }) => i32::from(parapet_h),
        _ => -1,
    })
}

/// Diagnostic: count of clean rooftop boxes in loaded pack `pack_idx` (#1108).
pub fn roof_boxes_count(pack_idx: i32) -> i32 {
    let Ok(pi) = usize::try_from(pack_idx) else { return -1 };
    PACKS.with_borrow(|packs| packs.get(pi).map_or(-1, |p| p.roof_boxes.len() as i32))
}

/// Whether the world is the Bay's: a pack has been loaded.
#[inline]
pub fn on() -> bool {
    ON.get()
}

/// Whether a fine (`gstep < least_step(16)`) pack is currently loaded for column `(x, z)`.
/// When `on()` is true and this is false, `solid_single` at `(x, z)` reads either a coarse fallback
/// pack or the unloaded seabed (`BED`), not the 10 cm world a sleeper came to rest on.
#[inline]
pub fn has_fine_pack(x: i32, z: i32) -> bool {
    let coarse = least_step(16);
    PACKS.with_borrow(|packs| packs.iter().any(|p| p.gstep < coarse && p.holds(x, z)))
}

/// No sample: nothing stands here.
const NONE: i16 = i16::MIN;
/// The ground where no pack reaches, and under water: three metres down.
const BED: i32 = -30;
/// How far below the ground a column of sectors is made (as city.rs `DEEP`).
const DEEP: i32 = 192;
/// What the ground is, in a pack's `class` (bake.py): the low three bits, and 8 where leaves stand over it.
const ROAD: u8 = 0;
const PAVEMENT: u8 = 1;
const GRASS_HERE: u8 = 2;
const WATER_HERE: u8 = 5;
const YARD: u8 = 6;
const CANOPY: u8 = 8;
/// In a pack with no outlines (a coarse one, bay/tiles.py): a building stands over this sample.
const BUILT: u8 = 16;
/// Only on the L0 BAY1 wire. Coarse BUILT and CANOPY are mutually exclusive.
/// A planted tree writes this pair only where it raises the stored top.
const PLANTED_CROWN: u8 = CANOPY | BUILT;
/// On a PAVEMENT sample: a flight of OSM's steps (bay/street_detail.py `paths`, #364). Its ground rises steadily and is
/// left unramped, so its 10 cm cells are level treads. (On a ROAD sample the same bit is a rail.)
const STEPS: u8 = 64;
/// Buildings are found by the patch of 12.8 m they reach into, and what stands is summed in patches of 6.4 m.
const PATCH: i32 = 7;
const BLOCK: i32 = 6;
/// How far from its trunk a tree's crown is shaped by it.
const REACH: i32 = 64;
/// Trunk species & style flags packed into `trunks[i][3]` above trunk radius (`0..=255`) and measured crown
/// radius (`(v >> 8) & 255`): bit 16 = palm (0 = broadleaf/untagged), bit 17 = species matched during bake,
/// bit 18 = fan palm (*Washingtonia* / *Trachycarpus*) vs feather/date palm (*Phoenix* / *Syagrus*),
/// bits 19..21 = broadleaf form, bit 22 = explicitly placed by street_detail.plant.
const TRUNK_PALM: i32 = 1 << 16;
const TRUNK_SPECIES_KNOWN: i32 = 1 << 17;
const TRUNK_PALM_FAN: i32 = 1 << 18;
const TRUNK_PLANTED: i32 = 1 << 22;

// Several returns can match one inventory tree. A species label alone
// cannot distinguish a narrow crown from a pole alongside that tree.
fn lidar_pole(flags: i32, height: i32) -> bool {
    let radius = (flags >> 8) & 255;
    flags & (TRUNK_PALM | TRUNK_PLANTED) == 0 && (1..=12).contains(&radius) && height > 75
}

/// How far out of its outline a building may put cells: a bay window, a cornice.
const OUT: i32 = 15;

struct Building {
    first: usize,
    count: usize,
    wall: Kind,
    trim: Kind,
    /// The glass share of its upper walls as its photographs measured it (bay/facade_evidence.py), if they did.
    glass: Option<f32>,
    /// Cells a storey, cells a bay of the front, whether people live in it, and a number of its own.
    storey: i32,
    module: i32,
    home: bool,
    /// Coit Tower (1), Transamerica Pyramid (2), or a tall office lobby/arcade (3).
    special: u32,
    ground_floor: u32,
    seed: u32,
    /// The street's level at its lowest: where its storeys are counted from.
    base: i32,
    /// True when the surveyed footprint already traces bay windows or faceted street projections.
    has_surveyed_bays: bool,
    /// Only the bake's guessed plaster may vary between groups of storefronts.
    guessed_wall: bool,
    /// Clean median eave/wall-top height (in cells) derived from valid roof samples, for uniform roof slopes.
    eave_med: i32,
    low: [i32; 2],
    high: [i32; 2],
}

/// Compact CSR spatial patch index: two flat allocations (`offsets` + `data`) instead of `pw*pw` separate `Vec`s,
/// avoiding thousands of small heap allocations per Bay pack load/drop on `wasm32` (#544).
#[derive(Default)]
struct PatchIndex {
    offsets: Vec<u32>,
    data: Vec<u32>,
}

impl PatchIndex {
    #[inline]
    fn is_empty(&self) -> bool {
        self.data.is_empty()
    }

    #[inline]
    fn get(&self, patch: usize) -> &[u32] {
        if patch.checked_add(1).is_none_or(|n| n >= self.offsets.len()) {
            return &[];
        }
        let a = self.offsets[patch] as usize;
        let b = self.offsets[patch + 1] as usize;
        &self.data[a..b]
    }

    #[inline]
    fn heap_bytes(&self) -> usize {
        self.offsets.capacity() * 4 + self.data.capacity() * 4
    }

    fn build<F>(cells: usize, mut visit: F) -> Self
    where
        F: FnMut(&mut dyn FnMut(usize, u32)),
    {
        if cells == 0 {
            return Self::default();
        }
        let mut offsets = vec![0u32; cells + 1];
        let mut total = 0u32;
        visit(&mut |patch, _| {
            if patch < cells {
                if let Some(next_total) = total.checked_add(1) {
                    offsets[patch + 1] = offsets[patch + 1].saturating_add(1);
                    total = next_total;
                }
            }
        });
        if total == 0 {
            return Self::default();
        }
        for i in 1..=cells {
            offsets[i] = offsets[i].saturating_add(offsets[i - 1]);
        }
        let mut data = vec![0u32; total as usize];
        let mut cursor = offsets[..cells].to_vec();
        visit(&mut |patch, val| {
            if patch < cells {
                let at = cursor[patch] as usize;
                if at < data.len() {
                    data[at] = val;
                    cursor[patch] = cursor[patch].saturating_add(1);
                }
            }
        });
        Self { offsets, data }
    }
}

#[derive(Default)]
struct Pack {
    /// Only the cooked reader refills existing allocations.
    cooked: bool,
    /// The ground: a sample every `gstep` cells, `gw` a side, the first at (`gx0`, `gz0`).
    gstep: i32,
    gw: i32,
    gx0: i32,
    gz0: i32,
    ground: Vec<i16>,
    /// What stands (a roof, a crown), what the ground is and a colour for the top: one every `tstep` cells.
    tstep: i32,
    tw: i32,
    tx0: i32,
    tz0: i32,
    top: Vec<i16>,
    class: Vec<u8>,
    tint: Vec<u8>,
    /// Local asphalt greys for columns whose tint byte belongs to a measured crown.
    under_leaf_road: Vec<u8>,
    /// In a coarse pack: the wall's kind (its material and colour) of what stands over each sample.
    walls: Vec<u16>,
    buildings: Vec<Building>,
    /// Corners: x, z, and what the side from this corner on looks at (1 open air, 2 the street; 4 ends a ring).
    verts: Vec<[i32; 3]>,
    /// Precomputed edge lengths for each vertex in `verts` (avoids per-edge sqrt in `Pack::probe`).
    edge_len: Vec<f32>,
    segments: Vec<segments::Segment>,
    /// Trunks: x, z, the crown's top, how thick.
    trunks: Vec<[i32; 4]>,
    near: PatchIndex,
    stems: PatchIndex,
    fixtures: Vec<[i32; 8]>,
    fixtures_near: PatchIndex,
    skybridges: Vec<Skybridge>,
    /// Bitset over `tw * tw` marking `ROAD` samples restored to `PAVEMENT` along unkerbed wide-street building fronts
    /// so `surface_inner` still yields to surveyed `kerbs.bin` boundaries wherever one exists.
    restored_sidewalk: Vec<u64>,
    /// Reversible land cover changes from the live width survey.
    walk_edits: Vec<(u32, u8)>,
    pw: i32,
    /// The lowest ground and the highest thing in each patch of 6.4 m.
    lows: Vec<i16>,
    highs: Vec<i16>,
    bw: i32,
    /// Per-building fitted parametric roofs (`len() == buildings.len()` when enabled, else empty; #1108).
    roofs: Vec<FittedRoof>,
    /// Flat array of clean building-aligned rooftop boxes indexed by `FittedRoof::box_first..+box_count` (#1108).
    roof_boxes: Vec<RoofBox>,
}

/// An elevated pedestrian skybridge/overpass merged into a 2D building footprint (e.g. Pier 39 over The Embarcadero):
/// kept open underneath up to `SKYBRIDGE_CLEAR` so roads, cars and streetcars pass freely beneath its elevated deck.
#[derive(Clone, Copy)]
struct Skybridge {
    bldg: usize,
    ax: f32,
    az: f32,
    ux: f32,
    uz: f32,
    len: f32,
    half_w: f32,
    low: [i32; 2],
    high: [i32; 2],
}

const SKYBRIDGE_CLEAR: i32 = 48; // 4.8 m clearance over road/plaza
const SKYBRIDGE_MAX_ROAD_GRADE: f32 = 0.4; // generous for a continuous crossing, below a cut between switchback legs

impl Skybridge {
    #[inline]
    fn contains(&self, bldg: usize, x: f32, z: f32, margin: f32) -> bool {
        if self.bldg != bldg {
            return false;
        }
        let m = margin.ceil() as i32;
        let (xi, zi) = (x as i32, z as i32);
        if xi < self.low[0] - m || xi > self.high[0] + m || zi < self.low[1] - m || zi > self.high[1] + m {
            return false;
        }
        let (dx, dz) = (x - self.ax, z - self.az);
        let t = dx * self.ux + dz * self.uz;
        if t < -margin || t > self.len + margin {
            return false;
        }
        let d = (dx * -self.uz + dz * self.ux).abs();
        d <= self.half_w + margin
    }
}

/// Room for a pack's bytes: write them at the address returned, then `load`.
pub fn room(bytes: usize) -> *mut u8 {
    ROOM.with_borrow_mut(|r| {
        r.clear();
        // Reserve exact capacity so 1.3-2.1 MiB Bay tiles never trigger Vec::resize 2x doubling and stay reusable (#544).
        if r.capacity() < bytes {
            r.reserve_exact(bytes);
        }
        r.resize(bytes, 0);
        r.as_mut_ptr()
    })
}

/// Pre-cooks the raw `BAY1` pack in `ROOM` into a flat `BAYC` binary buffer (with all ground, roof, canopy,
/// sidewalk, fixture, skybridge, and CSR patch-index passes already completed), optionally stripping dark catenary
/// wire fixtures (`r <= 3 && mat == 12 | (14 << 8)`). Returns cooked byte length (read via `cooked_ptr`), or -1.
pub fn cook(strip_wires: bool) -> i32 {
    let mut bytes = ROOM.with_borrow_mut(std::mem::take);
    let pack = read_bay1(&bytes, strip_wires);
    if bytes.capacity() <= 4 << 20 {
        bytes.clear();
        ROOM.with_borrow_mut(|r| {
            if r.capacity() < bytes.capacity() {
                *r = bytes;
            }
        });
    }
    let Some(pack) = pack else { return -1 };
    COOKED.with_borrow_mut(|out| {
        if out.capacity() > 4 << 20 {
            *out = Vec::new();
        }
        write_bayc(&pack, out);
        i32::try_from(out.len()).unwrap_or(-1)
    })
}

/// Address of the last `BAYC` buffer produced by `cook`.
pub fn cooked_ptr() -> *const u8 {
    COOKED.with_borrow(|c| c.as_ptr())
}

/// Takes the pack in the room. Returns how many packs are held, or -1 where the bytes are not a pack (nothing changes).
pub fn load() -> i32 {
    let mut bytes = ROOM.with_borrow_mut(std::mem::take);
    let pack = read(&bytes);
    // Keep up to 4 MiB of reusable staging capacity in ROOM so every 1.7-2.2 MiB L0 Bay tile reuses one contiguous
    // slot instead of handing a 2 MiB block to dlmalloc to fragment with NavTile/Ground allocations (#541, #544).
    if bytes.capacity() <= 4 << 20 {
        bytes.clear();
        ROOM.with_borrow_mut(|r| {
            if r.capacity() < bytes.capacity() {
                *r = bytes;
            }
        });
    }
    let Some(mut pack) = pack else { return -1 };
    KERBS.with_borrow(|k| walk_widths::apply(&mut pack, k));
    let held = PACKS.with_borrow_mut(|p| {
        // Replace any existing pack covering the exact same `(gx0, gz0, gstep)` so overlapping fetches can never duplicate it (#255).
        if let Some(at) = p.iter().position(|q| (q.gx0, q.gz0, q.gstep) == (pack.gx0, pack.gz0, pack.gstep)) {
            recycle_pack(p.remove(at));
        }
        let added_key = (pack.gx0, pack.gz0, pack.gstep);
        let wide = (pack.gw - 1) * pack.gstep;
        CAME.set(Some(([pack.gx0, pack.gz0], [pack.gx0 + wide, pack.gz0 + wide], pack.gstep)));
        let is_fine = pack.tstep > 0 && pack.tstep <= 10 && !pack.class.is_empty();
        p.push(pack);
        // The finest first: where two packs cover a place, the one that knows it best answers.
        p.sort_by_key(|p| p.gstep);
        if is_fine {
            refresh_adjacent_skybridges(p, added_key);
        }
        p.len() as i32
    });
    ON.set(true);
    bump_gen();
    held
}

/// The pack `load` last took, once: the columns it holds (from, and up to but not at) and how far apart its samples
/// are. For whoever must know that the ground there is now known better (lib.rs `bay_load`, #370): what sleeps there.
pub fn came() -> Option<([i32; 2], [i32; 2], i32)> {
    CAME.take()
}

impl Pack {
    fn heap_bytes(&self) -> usize {
        self.ground.capacity() * 2
            + self.top.capacity() * 2
            + self.class.capacity()
            + self.tint.capacity()
            + self.under_leaf_road.capacity()
            + self.walls.capacity() * 2
            + self.buildings.capacity() * std::mem::size_of::<Building>()
            + self.verts.capacity() * 12
            + self.edge_len.capacity() * 4
            + self.segments.capacity() * size_of::<segments::Segment>()
            + self.trunks.capacity() * 16
            + self.near.heap_bytes()
            + self.stems.heap_bytes()
            + self.fixtures.capacity() * 32
            + self.fixtures_near.heap_bytes()
            + self.skybridges.capacity() * std::mem::size_of::<Skybridge>()
            + self.restored_sidewalk.capacity() * 8
            + self.walk_edits.capacity() * 8
            + self.lows.capacity() * 2
            + self.highs.capacity() * 2
            + self.roofs.capacity() * std::mem::size_of::<FittedRoof>()
            + self.roof_boxes.capacity() * std::mem::size_of::<RoofBox>()
    }
}

/// Number of packs currently held and their approximate heap footprint in bytes (#255 diagnostics).
pub fn packs_mem() -> (usize, usize) {
    PACKS.with_borrow(|packs| (packs.len(), packs.iter().map(Pack::heap_bytes).sum()))
}

/// Phone page and mover replace their fine and medium tiles in small batches. Reuse their heap allocations
/// in the cooked reader so large rasters never have to find fresh contiguous space between small world objects.
pub fn reuse_packs(on: bool) {
    REUSE_PACKS.set(on);
    if !on {
        SPARE_PACKS.with_borrow_mut(Vec::clear);
    }
}

fn recycle_pack(pack: Pack) {
    if !REUSE_PACKS.get() || !pack.cooked {
        return;
    }
    // Keep up to two recycled packs (6 MiB total) so two ~2.1 MiB downtown SF L0 tiles dropped on a diagonal
    // crossing both stay pooled and reuse their rasters in place instead of fragmenting dlmalloc (#544).
    const MAX_PACKS: usize = 2;
    const MAX_BYTES: usize = 6 << 20;
    SPARE_PACKS.with_borrow_mut(|pool| {
        // A burst on a diagonal crosses two tile edges. Keep the most recent chunks within a fixed allowance.
        let bytes = pack.heap_bytes();
        if bytes > MAX_BYTES {
            return;
        }
        while pool.len() == MAX_PACKS || pool.iter().map(Pack::heap_bytes).sum::<usize>() + bytes > MAX_BYTES {
            pool.remove(0);
        }
        pool.push(pack);
    });
}

fn spare_pack(gstep: i32, gw: i32, tw: i32) -> Pack {
    SPARE_PACKS.with_borrow_mut(|pool| {
        pool.iter().rposition(|p| (p.gstep, p.gw, p.tw) == (gstep, gw, tw))
            .map(|at| pool.swap_remove(at))
            .unwrap_or_default()
    })
}

/// Approximate heap footprint of non-pack Bay state (`ROOM`, `MARKS`, `KERBS`, `HEROES`, `SECTOR_COLS`, caches, #541).
pub fn extra_mem_bytes() -> usize {
    let room = ROOM.with_borrow(|r| r.capacity());
    let cooked = COOKED.with_borrow(|c| c.capacity());
    let heroes = HEROES.with_borrow(|h| h.capacity() * std::mem::size_of::<Hero>());
    let marks = MARKS.with_borrow(|m| m.covers.capacity() * 16 + m.lines.bytes()) + road::field_bytes() + sidewalks::bytes();
    let kerbs = KERBS.with_borrow(|k| {
        k.verts.capacity() * 8 + k.widths.capacity()
            + k.polys.capacity() * 8
            + k.bucket_offsets.capacity() * 4
            + k.bucket_segs.capacity() * 4
    });
    let sector_cols = SECTOR_COLS.with_borrow(|sc| {
        sc.cols.capacity() * std::mem::size_of::<OwnedColumn>()
            + sc.kerbs.capacity() * std::mem::size_of::<KerbEval>()
            + sc.bridges.capacity() * std::mem::size_of::<BridgeSegEval>()
            + sc.piers.capacity() * std::mem::size_of::<BridgePier>()
    });
    let caches = 2048 * std::mem::size_of::<SolidEntry>() + 1024 * std::mem::size_of::<FootingEntry>();
    let spare = SPARE_PACKS.with_borrow(|p| p.iter().map(Pack::heap_bytes).sum::<usize>());
    room + cooked + heroes + marks + kerbs + sector_cols + caches + spare
}

/// Makes the world the Bay's before any pack has come: packs come and go as the eye moves (the page's bay.ts),
/// and where none is held yet there is water.
pub fn begin() {
    ON.set(true);
    bump_gen();
}

/// Lets go of the pack whose ground starts at (`x0`, `z0`) with a sample every `gstep` cells. Returns how many
/// packs are held after. The world stays the Bay's.
pub fn drop(x0: i32, z0: i32, gstep: i32) -> i32 {
    let held = PACKS.with_borrow_mut(|p| {
        if let Some(at) = p.iter().position(|p| (p.gx0, p.gz0, p.gstep) == (x0, z0, gstep)) {
            recycle_pack(p.remove(at));
        }
        p.len() as i32
    });
    bump_gen();
    held
}

/// The pack that answers for a column made of cells `size` wide: the finest that holds it among those no finer
/// than such cells are worth (a far sector is made from a coarse pack, and so is made the same whichever finer
/// packs happen to be held); where there is none of those, the finest that holds it at all.
fn pick(packs: &[Pack], x: i32, z: i32, size: i32) -> Option<&Pack> {
    let least = least_step(size);
    packs.iter().find(|p| p.gstep >= least && p.holds(x, z)).or_else(|| packs.iter().find(|p| p.holds(x, z)))
}

/// The finest sampling worth holding for cells `size` wide: 1 m to cells of 0.8 m, 2 m at 1.6 m (covering the
/// handover to the far model at 500 m), and 16 m past that (where the far model draws the city).
/// The page's bay.ts asks for packs by the same rule.
pub fn least_step(size: i32) -> i32 {
    if size <= 8 { 0 } else if size <= 16 { 20 } else { 160 }
}

/// Lets every pack go: the world is the town's again.
pub fn clear() {
    MARKS.with_borrow_mut(|m| *m = Marks::default());
    PACKS.with_borrow_mut(|p| p.clear());
    SPARE_PACKS.with_borrow_mut(Vec::clear);
    KERBS.with_borrow_mut(|k| *k = Kerbs::default());
    BRIDGES.with_borrow_mut(|b| *b = Bridges::default());
    BRIDGES_LOADED.set(false);
    ON.set(false);
    bump_gen();
}

const MAGIC_BAY1: u32 = 0x3159_4142; // 'BAY1'
const MAGIC_BAYC: u32 = 0x4359_4142; // 'BAYC'
const BAYC_VERSION: u32 = 2;
const WIRE_DARK_KIND: i32 = 12 | (14 << 8);
const WIRE_MAX_RADIUS: i32 = 3;

fn read(b: &[u8]) -> Option<Pack> {
    if b.len() < 4 {
        return None;
    }
    let magic = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    match magic {
        MAGIC_BAYC => read_bayc(b),
        MAGIC_BAY1 => read_bay1(b, false),
        _ => None,
    }
}

fn write_bayc(p: &Pack, out: &mut Vec<u8>) {
    let omit_lows = p.lows.len() > 32_768 && p.trunks.is_empty() && p.fixtures.is_empty();
    let stored_lows = if omit_lows { 0 } else { p.lows.len() };
    let total = 128usize
        + p.restored_sidewalk.len() * 8
        + p.buildings.len() * 56
        + p.skybridges.len() * 44
        + p.verts.len() * 12
        + p.edge_len.len() * 4
        + p.trunks.len() * 16
        + p.fixtures.len() * 32
        + (p.near.offsets.len() + p.near.data.len()
            + p.stems.offsets.len() + p.stems.data.len()
            + p.fixtures_near.offsets.len() + p.fixtures_near.data.len()) * 4
        + (p.ground.len() + p.top.len() + p.walls.len() + stored_lows * 2) * 2
        + p.class.len()
        + p.tint.len()
        + p.under_leaf_road.len()
        + p.roofs.len() * FITTED_ROOF_BAYC_BYTES
        + p.roof_boxes.len() * ROOF_BOX_BAYC_BYTES
        + p.segment_bytes();
    out.clear();
    if out.capacity() < total {
        out.reserve_exact(total - out.capacity());
    }
    let push_u32 = |buf: &mut Vec<u8>, v: u32| buf.extend_from_slice(&v.to_le_bytes());
    let push_i32 = |buf: &mut Vec<u8>, v: i32| buf.extend_from_slice(&v.to_le_bytes());
    let head: [u32; 32] = [
        MAGIC_BAYC,
        BAYC_VERSION,
        p.gstep as u32,
        p.gw as u32,
        p.gx0 as u32,
        p.gz0 as u32,
        p.tstep as u32,
        p.tw as u32,
        p.tx0 as u32,
        p.tz0 as u32,
        p.pw as u32,
        p.bw as u32,
        p.ground.len() as u32,
        p.top.len() as u32,
        p.under_leaf_road.len() as u32,
        p.walls.len() as u32,
        p.buildings.len() as u32,
        p.verts.len() as u32,
        p.trunks.len() as u32,
        p.fixtures.len() as u32,
        p.near.offsets.len() as u32,
        p.near.data.len() as u32,
        p.stems.offsets.len() as u32,
        p.stems.data.len() as u32,
        p.fixtures_near.offsets.len() as u32,
        p.fixtures_near.data.len() as u32,
        p.skybridges.len() as u32,
        p.restored_sidewalk.len() as u32,
        stored_lows as u32,
        p.roofs.len() as u32,
        p.roof_boxes.len() as u32,
        0,
    ];
    for w in head {
        push_u32(out, w);
    }
    for &w in &p.restored_sidewalk {
        out.extend_from_slice(&w.to_le_bytes());
    }
    for b in &p.buildings {
        let flags = u32::from(b.home)
            | (u32::from(b.has_surveyed_bays) << 1)
            | ((b.special & 3) << 2)
            | ((b.ground_floor & 7) << 4)
            | (u32::from(b.glass.is_some()) << 7)
            | (u32::from(b.guessed_wall) << 8);
        push_u32(out, b.first as u32);
        push_u32(out, b.count as u32);
        push_u32(out, (b.wall as u32) | ((b.trim as u32) << 16));
        push_u32(out, b.glass.map_or(0, f32::to_bits));
        push_i32(out, b.storey);
        push_i32(out, b.module);
        push_u32(out, flags);
        push_u32(out, b.seed);
        push_i32(out, b.base);
        push_i32(out, b.eave_med);
        push_i32(out, b.low[0]);
        push_i32(out, b.low[1]);
        push_i32(out, b.high[0]);
        push_i32(out, b.high[1]);
    }
    for s in &p.skybridges {
        push_u32(out, s.bldg as u32);
        push_u32(out, s.ax.to_bits());
        push_u32(out, s.az.to_bits());
        push_u32(out, s.ux.to_bits());
        push_u32(out, s.uz.to_bits());
        push_u32(out, s.len.to_bits());
        push_u32(out, s.half_w.to_bits());
        push_i32(out, s.low[0]);
        push_i32(out, s.low[1]);
        push_i32(out, s.high[0]);
        push_i32(out, s.high[1]);
    }
    for v in &p.verts {
        push_i32(out, v[0]);
        push_i32(out, v[1]);
        push_i32(out, v[2]);
    }
    for &l in &p.edge_len {
        push_u32(out, l.to_bits());
    }
    for t in &p.trunks {
        push_i32(out, t[0]);
        push_i32(out, t[1]);
        push_i32(out, t[2]);
        push_i32(out, t[3]);
    }
    for f in &p.fixtures {
        for &v in f {
            push_i32(out, v);
        }
    }
    for slice in [
        p.near.offsets.as_slice(),
        p.near.data.as_slice(),
        p.stems.offsets.as_slice(),
        p.stems.data.as_slice(),
        p.fixtures_near.offsets.as_slice(),
        p.fixtures_near.data.as_slice(),
    ] {
        for &v in slice {
            push_u32(out, v);
        }
    }
    for &v in &p.ground {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &p.top {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &p.walls {
        out.extend_from_slice(&v.to_le_bytes());
    }
    if !omit_lows {
        for &v in &p.lows {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &p.highs {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    out.extend_from_slice(&p.class);
    out.extend_from_slice(&p.tint);
    out.extend_from_slice(&p.under_leaf_road);
    for r in &p.roofs {
        roofs::write_fitted_roof_bayc(r, out);
    }
    for bx in &p.roof_boxes {
        roofs::write_roof_box_bayc(bx, out);
    }
    p.write_segments(out);
    debug_assert_eq!(out.len(), total);
}

#[inline]
fn reset_vec<T>(v: &mut Vec<T>, len: usize) {
    v.clear();
    v.reserve_exact(len);
}

#[inline]
fn refill<T>(v: &mut Vec<T>, values: impl ExactSizeIterator<Item = T>) {
    reset_vec(v, values.len());
    v.extend(values);
}

fn read_bayc(b: &[u8]) -> Option<Pack> {
    if b.len() < 128 || b.len() > 256 << 20 {
        return None;
    }
    let mut h = [0u32; 32];
    for (i, dst) in h.iter_mut().enumerate() {
        let o = i * 4;
        *dst = u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
    }
    if h[0] != MAGIC_BAYC || h[1] != BAYC_VERSION {
        return None;
    }
    let gstep = h[2] as i32;
    let gw = h[3] as i32;
    let gx0 = h[4] as i32;
    let gz0 = h[5] as i32;
    let tstep = h[6] as i32;
    let tw = h[7] as i32;
    let tx0 = h[8] as i32;
    let tz0 = h[9] as i32;
    let pw = h[10] as i32;
    let bw = h[11] as i32;
    if gstep <= 0 || gw <= 1 || gw > 8192 || tstep < 0 || tw < 0 || tw > 8192 {
        return None;
    }
    if (tstep == 0 && tw != 0) || (tstep > 0 && tw < 2) {
        return None;
    }
    let wide = (gw - 1).checked_mul(gstep)?;
    if wide > 64_000 || gx0.checked_add(wide).is_none() || gz0.checked_add(wide).is_none() {
        return None;
    }
    let top_span = tw.saturating_sub(1).checked_mul(tstep)?;
    tx0.checked_sub(gx0)?.checked_add(top_span)?;
    tz0.checked_sub(gz0)?.checked_add(top_span)?;
    tx0.checked_add(top_span)?;
    tz0.checked_add(top_span)?;
    let exp_pw = (wide >> PATCH) + 1;
    let exp_bw = (wide >> BLOCK) + 1;
    if pw != exp_pw || bw != exp_bw || pw <= 0 || bw <= 0 {
        return None;
    }
    let pcells = (pw as usize).checked_mul(pw as usize)?;
    let bcells = (bw as usize).checked_mul(bw as usize)?;
    let n_ground = h[12] as usize;
    let n_samples = h[13] as usize;
    let n_under_leaf = h[14] as usize;
    let n_walls = h[15] as usize;
    let n_buildings = h[16] as usize;
    let n_verts = h[17] as usize;
    let n_trunks = h[18] as usize;
    let n_fixtures = h[19] as usize;
    let n_near_off = h[20] as usize;
    let n_near_dat = h[21] as usize;
    let n_stems_off = h[22] as usize;
    let n_stems_dat = h[23] as usize;
    let n_fix_off = h[24] as usize;
    let n_fix_dat = h[25] as usize;
    let n_skybridges = h[26] as usize;
    let n_restored = h[27] as usize;
    let n_lows = h[28] as usize;
    let n_roofs = h[29] as usize;
    let n_roof_boxes = h[30] as usize;
    if n_ground != (gw as usize).checked_mul(gw as usize)?
        || n_samples != (tw as usize).checked_mul(tw as usize)?
        || (n_walls != 0 && n_walls != n_samples)
        || (n_lows != 0 && n_lows != bcells)
        || (n_lows == 0 && (n_trunks != 0 || n_fixtures != 0))
        || (n_roofs != 0 && n_roofs != n_buildings)
    {
        return None;
    }
    let exp_under = (tw as usize).div_ceil(16);
    if n_under_leaf != 0 && n_under_leaf != exp_under.checked_mul(exp_under)? {
        return None;
    }
    if n_restored != 0 && n_restored != n_samples / 64 + 1 {
        return None;
    }
    let mut from = 128usize;
    let mut take = |n: usize| -> Option<&[u8]> {
        let end = from.checked_add(n)?;
        let part = b.get(from..end)?;
        from = end;
        Some(part)
    };
    let u32_at = |p: &[u8], o: usize| u32::from_le_bytes([p[o], p[o + 1], p[o + 2], p[o + 3]]);
    let i32_at = |p: &[u8], o: usize| i32::from_le_bytes([p[o], p[o + 1], p[o + 2], p[o + 3]]);
    let mut pack = spare_pack(gstep, gw, tw);
    pack.cooked = true;
    pack.gstep = gstep;
    pack.gw = gw;
    pack.gx0 = gx0;
    pack.gz0 = gz0;
    pack.tstep = tstep;
    pack.tw = tw;
    pack.tx0 = tx0;
    pack.tz0 = tz0;
    pack.pw = pw;
    pack.bw = bw;

    refill(&mut pack.restored_sidewalk, take(n_restored.checked_mul(8)?)?
        .chunks_exact(8)
        .map(|w| u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]])));
    let bldg_bytes = take(n_buildings.checked_mul(56)?)?;
    reset_vec(&mut pack.buildings, n_buildings);
    for c in bldg_bytes.chunks_exact(56) {
        let first = u32_at(c, 0) as usize;
        let count = u32_at(c, 4) as usize;
        if count == 0 || first.checked_add(count)? > n_verts {
            return None;
        }
        let wt = u32_at(c, 8);
        let glass_bits = u32_at(c, 12);
        let storey = i32_at(c, 16);
        let module = i32_at(c, 20);
        let flags = u32_at(c, 24);
        pack.buildings.push(Building {
            first,
            count,
            wall: (wt & 0xffff) as Kind,
            trim: (wt >> 16) as Kind,
            glass: (flags & 128 != 0).then(|| f32::from_bits(glass_bits)),
            storey,
            module,
            home: flags & 1 != 0,
            has_surveyed_bays: flags & 2 != 0,
            guessed_wall: flags & 256 != 0,
            special: (flags >> 2) & 3,
            ground_floor: (flags >> 4) & 7,
            seed: u32_at(c, 28),
            base: i32_at(c, 32),
            eave_med: i32_at(c, 36),
            low: [i32_at(c, 40), i32_at(c, 44)],
            high: [i32_at(c, 48), i32_at(c, 52)],
        });
    }
    let sb_bytes = take(n_skybridges.checked_mul(44)?)?;
    reset_vec(&mut pack.skybridges, n_skybridges);
    for c in sb_bytes.chunks_exact(44) {
        let bldg = u32_at(c, 0) as usize;
        if bldg >= n_buildings {
            return None;
        }
        pack.skybridges.push(Skybridge {
            bldg,
            ax: f32::from_bits(u32_at(c, 4)),
            az: f32::from_bits(u32_at(c, 8)),
            ux: f32::from_bits(u32_at(c, 12)),
            uz: f32::from_bits(u32_at(c, 16)),
            len: f32::from_bits(u32_at(c, 20)),
            half_w: f32::from_bits(u32_at(c, 24)),
            low: [i32_at(c, 28), i32_at(c, 32)],
            high: [i32_at(c, 36), i32_at(c, 40)],
        });
    }
    refill(&mut pack.verts, take(n_verts.checked_mul(12)?)?
        .chunks_exact(12)
        .map(|v| [i32_at(v, 0), i32_at(v, 4), i32_at(v, 8)]));
    refill(&mut pack.edge_len, take(n_verts.checked_mul(4)?)?
        .chunks_exact(4)
        .map(|w| f32::from_bits(u32_at(w, 0))));
    refill(&mut pack.trunks, take(n_trunks.checked_mul(16)?)?
        .chunks_exact(16)
        .map(|v| [i32_at(v, 0), i32_at(v, 4), i32_at(v, 8), i32_at(v, 12)]));
    refill(&mut pack.fixtures, take(n_fixtures.checked_mul(32)?)?
        .chunks_exact(32)
        .map(|v| [
            i32_at(v, 0), i32_at(v, 4), i32_at(v, 8), i32_at(v, 12),
            i32_at(v, 16), i32_at(v, 20), i32_at(v, 24), i32_at(v, 28),
        ]));
    let read_csr = |index: &mut PatchIndex, off_b: &[u8], dat_b: &[u8], max_val: usize| -> Option<()> {
        refill(&mut index.offsets, off_b.chunks_exact(4).map(|w| u32_at(w, 0)));
        refill(&mut index.data, dat_b.chunks_exact(4).map(|w| u32_at(w, 0)));
        let PatchIndex { offsets, data } = index;
        if offsets.is_empty() && data.is_empty() {
            return Some(());
        }
        if offsets.len() != pcells + 1 || offsets[0] != 0 || offsets[pcells] as usize != data.len() {
            return None;
        }
        if offsets.windows(2).any(|w| w[0] > w[1]) || data.iter().any(|&v| v as usize >= max_val) {
            return None;
        }
        Some(())
    };
    read_csr(&mut pack.near, take(n_near_off.checked_mul(4)?)?, take(n_near_dat.checked_mul(4)?)?, n_buildings)?;
    read_csr(&mut pack.stems, take(n_stems_off.checked_mul(4)?)?, take(n_stems_dat.checked_mul(4)?)?, n_trunks)?;
    read_csr(&mut pack.fixtures_near, take(n_fix_off.checked_mul(4)?)?, take(n_fix_dat.checked_mul(4)?)?, n_fixtures)?;
    let read_i16s = |out: &mut Vec<i16>, bytes: &[u8]| {
        refill(out, bytes.chunks_exact(2).map(|w| i16::from_le_bytes([w[0], w[1]])));
    };
    read_i16s(&mut pack.ground, take(n_ground.checked_mul(2)?)?);
    read_i16s(&mut pack.top, take(n_samples.checked_mul(2)?)?);
    let style_c = is_style_c();
    refill(&mut pack.walls, take(n_walls.checked_mul(2)?)?
        .chunks_exact(2)
        .map(|w| {
            let kind = u16::from_le_bytes([w[0], w[1]]);
            if style_c { style_c_boost(kind) } else { kind }
        }));
    if n_lows > 0 {
        read_i16s(&mut pack.lows, take(n_lows.checked_mul(2)?)?);
        read_i16s(&mut pack.highs, take(n_lows.checked_mul(2)?)?);
    }
    pack.walk_edits.clear();
    refill(&mut pack.class, take(n_samples)?.iter().copied());
    refill(&mut pack.tint, take(n_samples)?.iter().copied());
    refill(&mut pack.under_leaf_road, take(n_under_leaf)?.iter().copied());
    let roofs_bytes = take(n_roofs.checked_mul(FITTED_ROOF_BAYC_BYTES)?)?;
    reset_vec(&mut pack.roofs, n_roofs);
    for c in roofs_bytes.chunks_exact(FITTED_ROOF_BAYC_BYTES) {
        pack.roofs.push(roofs::read_fitted_roof_bayc(c, n_roof_boxes)?);
    }
    let boxes_bytes = take(n_roof_boxes.checked_mul(ROOF_BOX_BAYC_BYTES)?)?;
    reset_vec(&mut pack.roof_boxes, n_roof_boxes);
    for c in boxes_bytes.chunks_exact(ROOF_BOX_BAYC_BYTES) {
        pack.roof_boxes.push(roofs::read_roof_box_bayc(c)?);
    }
    pack.read_segments(b.get(from..)?)?;
    pack.fit_segments();
    if n_lows == 0 {
        fill_block_bounds(&mut pack);
    }
    include_frontage_bounds(&mut pack);
    Some(pack)
}

// A projecting bay or canopy can cross a block boundary where the raster only
// sees pavement. Keep the same bounds for freshly decoded and cached packs.
fn include_frontage_bounds(p: &mut Pack) {
    if !is_style_c() || p.bw == 0 { return; }
    let block = |v: i32| (v >> BLOCK).clamp(0, p.bw - 1);
    for (i, b) in p.buildings.iter().enumerate() {
        let eave = b.eave_med.clamp(-32767, 32767) as i16;
        // Without a fitted roof the median can be the longest edge's
        // height. A shorter, higher eave still projects into the next block.
        let edge = p.verts[b.first..b.first + b.count].iter().filter(|v| v[2] & 130 == 130)
            .map(|v| (v[2] >> 8) as i16).max().unwrap_or(eave);
        let mut cap = edge.max(p.roofs.get(i).map_or(eave, |roof| roof.max_h.max(eave)));
        // Unmeasured edges use top() or eave_near(). The farthest sample
        // is hypot(6, 12) cells from the wall, plus one interpolation cell.
        if p.tw > 0 && p.tstep > 0 && p.verts[b.first..b.first + b.count].iter().any(|v| v[2] & 130 == 2) {
            let pad = 14 + p.tstep;
            let sample = |v: i32| (v.div_euclid(p.tstep)).clamp(0, p.tw - 1) as usize;
            let x0 = sample(b.low[0] - pad - p.tx0);
            let x1 = sample(b.high[0] + pad - p.tx0);
            for z in sample(b.low[1] - pad - p.tz0)..=sample(b.high[1] + pad - p.tz0) {
                let row = z * p.tw as usize;
                for &height in &p.top[row+x0..=row+x1] {
                    cap = cap.max(height);
                }
            }
        }
        for bz in block(b.low[1] - p.gz0 - OUT)..=block(b.high[1] - p.gz0 + OUT) {
            for bx in block(b.low[0] - p.gx0 - OUT)..=block(b.high[0] - p.gx0 + OUT) {
                let k = (bz * p.bw + bx) as usize;
                p.highs[k] = p.highs[k].max(cap);
            }
        }
    }
}

/// Computes per-6.4 m-block `[lows, highs]` from `ground` and `top` (shared by `read_bay1` and coarse `read_bayc`).
fn fill_block_bounds(p: &mut Pack) {
    let bcells = (p.bw * p.bw) as usize;
    reset_vec(&mut p.lows, bcells);
    p.lows.resize(bcells, i16::MAX);
    reset_vec(&mut p.highs, bcells);
    p.highs.resize(bcells, i16::MIN);
    for j in 0..p.gw {
        for i in 0..p.gw {
            let g = p.ground[(j * p.gw + i) as usize];
            for (bi, bj) in [(i * p.gstep >> BLOCK, j * p.gstep >> BLOCK), ((i * p.gstep - 1).max(0) >> BLOCK, (j * p.gstep - 1).max(0) >> BLOCK)] {
                let k = (bj.min(p.bw - 1) * p.bw + bi.min(p.bw - 1)) as usize;
                p.lows[k] = p.lows[k].min(g);
                p.highs[k] = p.highs[k].max(g);
            }
        }
    }
    if p.tw > 0 && p.bw > 0 && p.tstep > 0 {
        let bw = p.bw as usize;
        let tw_u = p.tw as usize;
        let block = |v: i32| (v >> BLOCK).clamp(0, p.bw - 1) as usize;
        let tx_off = p.tx0 - p.gx0;
        let tz_off = p.tz0 - p.gz0;
        let mut col_lo = vec![tw_u; bw];
        let mut col_hi = vec![0usize; bw];
        for i in 0..p.tw {
            let start_x = tx_off.saturating_add(i.saturating_mul(p.tstep));
            let x0 = block(start_x);
            let x1 = block(start_x.saturating_add(p.tstep - 1));
            let iu = i as usize;
            for bx in x0..=x1 {
                if iu < col_lo[bx] { col_lo[bx] = iu; }
                col_hi[bx] = iu + 1;
            }
        }
        for j in 0..p.tw {
            let start_z = tz_off.saturating_add(j.saturating_mul(p.tstep));
            let z0 = block(start_z);
            let z1 = block(start_z.saturating_add(p.tstep - 1));
            let top_row = &p.top[(j as usize) * tw_u..(j as usize + 1) * tw_u];
            if z0 == z1 {
                let dst = &mut p.highs[z0 * bw..(z0 + 1) * bw];
                for bx in 0..bw {
                    let lo = col_lo[bx];
                    let hi = col_hi[bx];
                    if lo < hi {
                        let mut m = dst[bx];
                        for &t in &top_row[lo..hi] {
                            m = m.max(t);
                        }
                        dst[bx] = m;
                    }
                }
            } else {
                for bx in 0..bw {
                    let lo = col_lo[bx];
                    let hi = col_hi[bx];
                    if lo < hi {
                        let mut m = NONE;
                        for &t in &top_row[lo..hi] {
                            m = m.max(t);
                        }
                        if m != NONE {
                            for bz in z0..=z1 {
                                let k = bz * bw + bx;
                                p.highs[k] = p.highs[k].max(m);
                            }
                        }
                    }
                }
            }
        }
    }
    if p.bw > 0 && p.roofs.len() == p.buildings.len() {
        let bw = p.bw as usize;
        let block = |v: i32| (v >> BLOCK).clamp(0, p.bw - 1) as usize;
        for (b, rf) in p.buildings.iter().zip(&p.roofs) {
            if !rf.is_fitted() || rf.max_h == NONE {
                continue;
            }
            let x0 = block(b.low[0] - p.gx0);
            let x1 = block(b.high[0] - p.gx0);
            let z0 = block(b.low[1] - p.gz0);
            let z1 = block(b.high[1] - p.gz0);
            for bz in z0..=z1 {
                let row = bz * bw;
                for bx in x0..=x1 {
                    let k = row + bx;
                    p.highs[k] = p.highs[k].max(rf.max_h);
                }
            }
        }
    }
}

// Rings close at their own first vertex, including holes and the final ring.
fn wall_lengths(verts: &[[i32; 3]]) -> impl Iterator<Item = f32> + '_ {
    let mut start = 0;
    verts.iter().enumerate().map(move |(i, a)| {
        let c = if a[2] & 4 != 0 || i + 1 == verts.len() {
            let first = verts[start];
            start = i + 1;
            first
        } else {
            verts[i + 1]
        };
        let (dx, dz) = (c[0].abs_diff(a[0]) as f32, c[1].abs_diff(a[1]) as f32);
        (dx * dx + dz * dz).sqrt()
    })
}

fn read_bay1(b: &[u8], strip_wires: bool) -> Option<Pack> {
    let mut head = [0i32; 16];
    if b.len() < 64 {
        return None;
    }
    for (i, dst) in head.iter_mut().enumerate() {
        let off = i * 4;
        *dst = i32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]]);
    }
    if head[0] != 0x3159_4142 || head[4] <= 0 || head[5] <= 1 || head[8] < 0 || head[9] < 0 || head[12..15].iter().any(|&n| n < 0) {
        return None;
    }
    let gw = usize::try_from(head[5]).ok()?;
    let tw = if head[8] > 0 { usize::try_from(head[9]).ok()? } else { 0 };
    if gw > 8192 || tw > 8192 || (head[8] > 0 && tw < 2) || b.len() > 256 << 20 { return None; }
    let wide = (head[5] - 1).checked_mul(head[4])?;
    if wide > 64_000 || head[6].checked_add(wide).is_none() || head[7].checked_add(wide).is_none() { return None; }
    // The top grid is indexed relative to the ground origin using signed cell coordinates.
    let top_span = head[9].saturating_sub(1).checked_mul(head[8])?;
    for axis in [0, 1] {
        let offset = head[10 + axis].checked_sub(head[6 + axis])?;
        offset.checked_add(top_span)?;
        head[10 + axis].checked_add(top_span)?;
    }
    let samples = tw.checked_mul(tw)?;
    let top_bytes = samples.checked_mul(2)?;
    let (nb, nv, nt) = (usize::try_from(head[12]).ok()?, usize::try_from(head[13]).ok()?, usize::try_from(head[14]).ok()?);
    let mut from: usize = 64;
    let mut take = |n: usize| {
        let part = b.get(from..from.checked_add(n)?)?;
        from += n;
        Some(part)
    };
    let i32_at = |p: &[u8], off: usize| i32::from_le_bytes([p[off], p[off + 1], p[off + 2], p[off + 3]]);
    let shorts = |p: &[u8]| p.chunks_exact(2).map(|w| i16::from_le_bytes([w[0], w[1]])).collect::<Vec<_>>();
    let ground = shorts(take(gw.checked_mul(gw)?.checked_mul(2)?)?);
    let top = shorts(take(top_bytes)?);
    let raw_class = take(samples)?;
    // Decode before terrain repair so an authored crown never looks built.
    let class = if head[8] == 5 {
        raw_class.iter().map(|&c| if c & PLANTED_CROWN == PLANTED_CROWN { c & !BUILT } else { c }).collect()
    } else {
        raw_class.to_vec()
    };
    let tint = take(samples)?.to_vec();
    let mut walls: Vec<u16> = if head[15] & 1 == 1 { take(top_bytes)?.chunks_exact(2).map(|w| u16::from_le_bytes([w[0], w[1]])).collect() } else { Vec::new() };
    if is_style_c() {
        walls.iter_mut().for_each(|w| *w = style_c_boost(*w));
    }
    let rows_bytes = take(nb.checked_mul(24)?)?;
    let mut verts: Vec<[i32; 3]> = take(nv.checked_mul(12)?)?
        .chunks_exact(12)
        .map(|v| [i32_at(v, 0), i32_at(v, 4), i32_at(v, 8)])
        .collect();
    let trunks: Vec<[i32; 4]> = take(nt.checked_mul(16)?)?
        .chunks_exact(16)
        .map(|v| [i32_at(v, 0), i32_at(v, 4), i32_at(v, 8), i32_at(v, 12)])
        .collect();
    let mut fixtures = Vec::new();
    if b.get(from..).is_some_and(|tail| tail.starts_with(b"SFST")) {
        let extra = b.get(from..)?;
        if extra.get(..4)? != b"SFST" { return None; }
        let n = u32::from_le_bytes(extra.get(4..8)?.try_into().ok()?) as usize;
        let end = 8usize.checked_add(n.checked_mul(32)?)?;
        from = from.checked_add(end)?;
        // The rows are there before room is made for them: a count past them asked for gigabytes, and a failed
        // allocation panics, which ends the Wasm instance (#81).
        let body = extra.get(8..end)?;
        fixtures.reserve_exact(n);
        for chunk in body.chunks_exact(32) {
            let r = [
                i32_at(chunk, 0), i32_at(chunk, 4), i32_at(chunk, 8), i32_at(chunk, 12),
                i32_at(chunk, 16), i32_at(chunk, 20), i32_at(chunk, 24), i32_at(chunk, 28),
            ];
            if !(1..=100).contains(&r[6]) || !(1..=65535).contains(&r[7])
                || r[..6].iter().any(|v| v.unsigned_abs() > 10_000_000) { return None; }
            if strip_wires && r[6] <= WIRE_MAX_RADIUS && r[7] == WIRE_DARK_KIND {
                continue;
            }
            fixtures.push(r);
        }
    }
    let mut paint: Vec<Option<&[u8]>> = Vec::new();
    let mut tail = b.get(from..)?;
    if tail.starts_with(b"SFPT") {
        if head[4] != 10 { return None; }
        let n = u32::from_le_bytes(tail.get(4..8)?.try_into().ok()?) as usize;
        if n > nv { return None; }
        tail = tail.get(8..)?;
        if n > 0 {
            paint.resize(nv, None);
        }
        for _ in 0..n {
            let edge = u32::from_le_bytes(tail.get(..4)?.try_into().ok()?) as usize;
            // Bytes 4..8 are the wall's lowest cell: one colour for a building needs no place on its wall.
            let width = u16::from_le_bytes(tail.get(8..10)?.try_into().ok()?) as usize;
            let height = u16::from_le_bytes(tail.get(10..12)?.try_into().ok()?) as usize;
            if edge >= nv || width == 0 || height == 0 { return None; }
            let end = 12usize.checked_add(width.checked_mul(height)?)?;
            if paint[edge].replace(tail.get(12..end)?).is_some() { return None; }
            tail = tail.get(end..)?;
        }
    }
    let mut buildings = Vec::with_capacity(nb);
    let style_c = is_style_c();
    let mut guessed_walls: Vec<bool> = Vec::with_capacity(nb);
    for rb in rows_bytes.chunks_exact(24) {
        let r = [
            i32_at(rb, 0), i32_at(rb, 4), i32_at(rb, 8),
            i32_at(rb, 12), i32_at(rb, 16), i32_at(rb, 20),
        ];
        let (first, count) = (r[0] as usize, r[1] as usize);
        let own = verts.get_mut(first..first.checked_add(count)?)?;
        if own.is_empty() {
            return None;
        }
        join_cornices(own);
        propagate_fronts(own);
        let has_surveyed_bays = ring_has_surveyed_bays(own);
        let style = r[4] as u32;
        let evidence = Evidence::of(r[3]);
        let painted = if evidence.wall || paint.is_empty() {
            None
        } else {
            painted_colour(paint[first..first + count].iter().copied().flatten())
        };
        let wall = match painted {
            Some(tint) => kind(material(r[2] as Kind), tint),
            None => r[2] as Kind,
        };
        // Style C (#1057): whatever colour the wall has, from photographs or the bake's rule, is made more vivid; only
        // the bake's guess (no photographs, no painted cells) moves out of an off-plate hue (#1103).
        let guessed = style_c && !evidence.wall && painted.is_none() && style_c_guessed(wall);
        guessed_walls.push(guessed);
        let (wall, trim) = if style_c {
            let boosted = style_c_wall(wall, guessed);
            (boosted, if boosted == wall { r[3] as Kind } else { style_c_trim(r[3] as Kind, boosted) })
        } else {
            (wall, r[3] as Kind)
        };
        buildings.push(Building {
            first,
            count,
            // Who says what a wall is, first to last: its photographs as evidence (a colour and a material several
            // views agree on), the majority of its painted cells, the bake's rule.
            wall,
            trim,
            glass: evidence.glass,
            storey: (style & 255).max(20) as i32 * if style >> 19 & 1 == 1 { 3 } else { 1 },
            module: (style >> 8 & 255).max(16) as i32,
            home: style >> 16 & 1 == 1,
            special: style >> 17 & 3,
            ground_floor: style >> 20 & 7,
            seed: style >> 24,
            base: r[5],
            has_surveyed_bays,
            guessed_wall: guessed,
            eave_med: r[5] + 2 * ((style & 255).max(20) as i32 * if style >> 19 & 1 == 1 { 3 } else { 1 }),
            low: [own.iter().map(|v| v[0]).min()?, own.iter().map(|v| v[1]).min()?],
            high: [own.iter().map(|v| v[0]).max()?, own.iter().map(|v| v[1]).max()?],
        });
    }
    if style_c {
        style_c_nudge(&mut buildings, &guessed_walls);
    }
    let under_leaf_road = road_greys(&class, &tint, tw);
    let mut edge_len = vec![0.0f32; verts.len()];
    for b in &buildings {
        let own = b.first..b.first + b.count;
        for (slot, len) in edge_len[own.clone()].iter_mut().zip(wall_lengths(&verts[own])) {
            *slot = len;
        }
    }
    let mut p = Pack { cooked: false, gstep: head[4], gw: head[5], gx0: head[6], gz0: head[7], ground, tstep: head[8], tw: tw as i32, tx0: head[10], tz0: head[11], top, class, tint, under_leaf_road, walls, buildings, verts, edge_len, segments: Vec::new(), trunks, near: PatchIndex::default(), stems: PatchIndex::default(), fixtures, fixtures_near: PatchIndex::default(), skybridges: Vec::new(), restored_sidewalk: Vec::new(), walk_edits: Vec::new(), pw: 0, lows: Vec::new(), highs: Vec::new(), bw: 0, roofs: Vec::new(), roof_boxes: Vec::new() };
    p.read_segments(tail)?;
    clean_ground(&mut p);
    // Only run load-time street mound repair when a valid `bridges.bin` survey is installed in this core (#1115).
    // Missing or truncated bridge surveys leave `BRIDGES_LOADED == false`, cleanly disabling repair without blocking
    // fine tile loading or risking unguarded bridge abutments.
    if BRIDGES_LOADED.get() {
        level_street_mounds(&mut p);
    }
    despike_roofs(&mut p.top, &p.class, tw, p.tstep);
    clean_canopy(&mut p, raw_class);
    if p.tstep > 0 {
        for i in 0..p.trunks.len() {
            let tr = p.trunks[i];
            if tr[3] & (TRUNK_PALM | TRUNK_SPECIES_KNOWN) != 0 {
                continue;
            }
            if p.surface(tr[0], tr[1]).0 & 7 == ROAD {
                continue;
            }
            let g = p.ground(tr[0], tr[1]);
            let tall = tr[2] - g;
            if tall < 88 {
                continue;
            }
            let measured = (tr[3] >> 8) & 255;
            let eff_r = if measured > 0 {
                measured
            } else if p.tstep == 5 && p.tw >= 5 {
                p.measured_canopy_radius(tr[0], tr[1])
            } else {
                0
            };
            let is_slender_palm = if eff_r > 0 {
                eff_r <= 26 && tall <= 240 && (eff_r > 12 || tall <= 230) && tall * 10 >= eff_r * 45
            } else {
                tall >= 105 && tall <= 240 && p.tstep == 5 && p.has_canopy_near(tr[0], tr[1], 3)
            };
            if is_slender_palm {
                p.trunks[i][3] |= TRUNK_PALM;
                if tall >= 140 && eff_r <= 18 {
                    p.trunks[i][3] |= TRUNK_PALM_FAN;
                }
            }
        }
    }
    park_walks::fit(&mut p);
    repair_building_roofs(&mut p);
    // Which buildings and trunks reach into each patch (flat CSR to prevent small-Vec heap fragmentation on wasm32, #544).
    p.pw = (wide >> PATCH) + 1;
    let pcells = (p.pw * p.pw) as usize;
    let patch = |v: i32, o: i32, pw: i32| ((v - o) >> PATCH).clamp(0, pw - 1);
    p.near = if p.buildings.is_empty() {
        PatchIndex::default()
    } else {
        PatchIndex::build(pcells, |push| {
            for (i, b) in p.buildings.iter().enumerate() {
                for pz in patch(b.low[1] - OUT, p.gz0, p.pw)..=patch(b.high[1] + OUT, p.gz0, p.pw) {
                    for px in patch(b.low[0] - OUT, p.gx0, p.pw)..=patch(b.high[0] + OUT, p.gx0, p.pw) {
                        push((pz * p.pw + px) as usize, i as u32);
                    }
                }
            }
        })
    };
    p.skybridges = detect_skybridges(&p, &[]);
    let valid_trunks: Vec<u32> = p
        .trunks
        .iter()
        .enumerate()
        .filter_map(|(i, t)| {
            // Reject road roots even for deliberately planted trees.
            if p.tstep > 0 && (p.surface(t[0], t[1]).0 & 7 == ROAD
                || lidar_pole(t[3], t[2] - p.ground(t[0], t[1])))
            {
                None
            } else {
                Some(i as u32)
            }
        })
        .collect();
    p.stems = if valid_trunks.is_empty() {
        PatchIndex::default()
    } else {
        PatchIndex::build(pcells, |push| {
            for &i in &valid_trunks {
                let t = p.trunks[i as usize];
                for pz in patch(t[1] - REACH, p.gz0, p.pw)..=patch(t[1] + REACH, p.gz0, p.pw) {
                    for px in patch(t[0] - REACH, p.gx0, p.pw)..=patch(t[0] + REACH, p.gx0, p.pw) {
                        push((pz * p.pw + px) as usize, i);
                    }
                }
            }
        })
    };
    // The lowest ground and the highest thing in each patch of 6.4 m, for knowing which sectors are worth making.
    p.bw = (wide >> BLOCK) + 1;
    fill_block_bounds(&mut p);
    include_frontage_bounds(&mut p);
    for &i in &valid_trunks {
        let t = p.trunks[i as usize];
        // A trunk can cross a block boundary into a gap in the survey.
        let palm = t[3] & TRUNK_PALM != 0;
        let reach = if palm { palm_reach(t, p.ground(t[0], t[1])) + 5 } else { (t[3] & 255) + 1 };
        let clamp = |v: i32, origin: i32| ((v - origin) >> BLOCK).clamp(0, p.bw - 1);
        let top_cap = (t[2] + if palm { 18 } else { 0 }).clamp(-32767, 32767) as i16;
        for bz in clamp(t[1] - reach, p.gz0)..=clamp(t[1] + reach, p.gz0) {
            for bx in clamp(t[0] - reach, p.gx0)..=clamp(t[0] + reach, p.gx0) {
                let k = (bz * p.bw + bx) as usize;
                p.highs[k] = p.highs[k].max(top_cap);
            }
        }
    }
    if !p.fixtures.is_empty() {
        // Relocate or drop standing street fixtures (street lamps, stop signs, hydrants, utility poles, sensed poles)
        // whose surveyed or OSM base landed on asphalt (ROAD).
        if p.tstep > 0 {
            p.clean_road_fixtures();
        }
        p.fixtures_near = if p.fixtures.is_empty() {
            PatchIndex::default()
        } else {
            PatchIndex::build(pcells, |push| {
                for (i, r) in p.fixtures.iter().enumerate() {
                    let pad = (r[6] + 9) / 10 + 2;
                    let lo = [r[0].min(r[3]) - pad, r[2].min(r[5]) - pad];
                    let hi = [r[0].max(r[3]) + pad, r[2].max(r[5]) + pad];
                    for z in patch(lo[1], p.gz0, p.pw)..=patch(hi[1], p.gz0, p.pw) {
                        for x in patch(lo[0], p.gx0, p.pw)..=patch(hi[0], p.gx0, p.pw) {
                            push((z * p.pw + x) as usize, i as u32);
                        }
                    }
                }
            })
        };
        for r in &p.fixtures {
            let pad = (r[6] + 9) / 10 + 2;
            let lo = [r[0].min(r[3])-pad, r[2].min(r[5])-pad];
            let hi = [r[0].max(r[3])+pad, r[2].max(r[5])+pad];
            let clamp = |v:i32, origin:i32| ((v-origin)>>BLOCK).clamp(0,p.bw-1);
            for z in clamp(lo[1],p.gz0)..=clamp(hi[1],p.gz0) {
                for x in clamp(lo[0],p.gx0)..=clamp(hi[0],p.gx0) {
                    let k=(z*p.bw+x) as usize;
                    p.highs[k]=p.highs[k].max((r[1].max(r[4])+pad).clamp(-32767,32767) as i16);
                }
            }
        }
    }
    clean_sidewalks(&mut p);
    p.fit_segments();
    Some(p)
}

/// Re-run `detect_skybridges` on the newly added fine pack and any neighbouring fine pack whose top-grid
/// bounds sit within 20 m of it, so skybridges straddling a tile seam (e.g. Embarcadero Center over Drumm St
/// or Davis St, Moscone over Howard St) see road classes from both tiles regardless of load order.
fn refresh_adjacent_skybridges(packs: &mut [Pack], added_key: (i32, i32, i32)) {
    let Some(added_idx) = packs.iter().position(|q| (q.gx0, q.gz0, q.gstep) == added_key) else {
        return;
    };
    let bounds = |q: &Pack| -> (i32, i32, i32, i32) {
        let span = q.tw.saturating_mul(q.tstep);
        (q.tx0, q.tz0, q.tx0 + span, q.tz0 + span)
    };
    let (ax0, az0, ax1, az1) = bounds(&packs[added_idx]);
    let mut touch: Vec<usize> = Vec::new();
    for (i, q) in packs.iter().enumerate() {
        if i == added_idx || q.tstep <= 0 || q.tstep > 10 || q.class.is_empty() {
            continue;
        }
        let (bx0, bz0, bx1, bz1) = bounds(q);
        if ax0 <= bx1 + 200 && ax1 + 200 >= bx0 && az0 <= bz1 + 200 && az1 + 200 >= bz0 {
            touch.push(i);
        }
    }
    if touch.is_empty() {
        return;
    }
    touch.push(added_idx);
    let updated: Vec<(usize, Vec<Skybridge>)> = touch
        .into_iter()
        .map(|i| (i, detect_skybridges(&packs[i], packs)))
        .collect();
    for (i, sbs) in updated {
        if !sbs.is_empty() && !packs[i].restored_sidewalk.is_empty() {
            let p = &mut packs[i];
            let tw = p.tw;
            let tstep = p.tstep;
            let half = tstep / 2;
            for s in &sbs {
                let i0 = ((s.low[0] - 28 - p.tx0) / tstep).clamp(0, tw - 1);
                let i1 = ((s.high[0] + 28 - p.tx0) / tstep).clamp(0, tw - 1);
                let j0 = ((s.low[1] - 28 - p.tz0) / tstep).clamp(0, tw - 1);
                let j1 = ((s.high[1] + 28 - p.tz0) / tstep).clamp(0, tw - 1);
                for j in j0..=j1 {
                    let sz = (p.tz0 + j * tstep + half) as f32;
                    for ci in i0..=i1 {
                        let k = (j * tw + ci) as usize;
                        if p.is_restored_sidewalk(k) {
                            let sx = (p.tx0 + ci * tstep + half) as f32;
                            if s.contains(s.bldg, sx, sz, 28.0) {
                                p.class[k] = (p.class[k] & CANOPY) | ROAD;
                                p.restored_sidewalk[k >> 6] &= !(1u64 << (k & 63));
                            }
                        }
                    }
                }
            }
        }
        packs[i].skybridges = sbs;
    }
}

/// Detect elevated pedestrian skybridges and street-spanning plaza bridges merged into 2D building footprints
/// (such as Embarcadero Center over Battery/Front/Davis/Drumm St, Portsmouth Square over Kearny St, Moscone
/// over Howard St, Pier 39 over The Embarcadero, and Japan Center over Webster St).
/// Consecutive collinear outer-ring edges are merged first so split footprint walls match their full span.
/// A span is a pair of antiparallel edges >= 8 m long separated by 1.5..15.0 m with open street/plaza/grass on
/// both sides. A pair of ROAD samples gives crossing evidence only if the ground between them has a
/// plausible road grade. Spans with that evidence and a deck above `SKYBRIDGE_CLEAR` become skybridges,
/// and narrow connected spans (<= 5.5 m, e.g. Pier 39's L-shaped legs) propagate at elbows.
/// A span that joins no building at either end while the road beside it runs on past an end is a house standing
/// between two roads, not a bridge (the Presidio's houses on Sherman Road and Simonds Loop, #425).
fn detect_skybridges(p: &Pack, others: &[Pack]) -> Vec<Skybridge> {
    if p.tstep <= 0 || p.tstep > 10 || p.buildings.is_empty() || p.class.is_empty() {
        return Vec::new();
    }
    let sample_pack_cls = |q: &Pack, x: f32, z: f32| -> u8 {
        let c = (x.floor() as i32 - q.tx0).div_euclid(q.tstep);
        let r = (z.floor() as i32 - q.tz0).div_euclid(q.tstep);
        if c >= 0 && c < q.tw && r >= 0 && r < q.tw {
            let k = (r * q.tw + c) as usize;
            if q.is_restored_sidewalk(k) { ROAD } else { q.class[k] & 7 }
        } else {
            255
        }
    };
    let cls_at = |x: f32, z: f32| -> u8 {
        let c = sample_pack_cls(p, x, z);
        if c != 255 {
            return c;
        }
        for q in others {
            if q.tstep > 0 && q.tstep <= 10 && !q.class.is_empty() {
                let c2 = sample_pack_cls(q, x, z);
                if c2 != 255 {
                    return c2;
                }
            }
        }
        255
    };
    let ground_at = |x: f32, z: f32| -> f32 {
        let (xi, zi) = (x.floor() as i32, z.floor() as i32);
        // The class grid extends past the tile's DEM. Use the tile holding the ground at the probe. Until it is
        // loaded, this tile's edge stands in, so a flat span at a seam still opens.
        std::iter::once(p).chain(others)
            .find(|q| (1..=10).contains(&q.tstep) && q.holds(xi, zi))
            .unwrap_or(p)
            .ground_height(xi, zi)
    };
    let sample_pack_h = |q: &Pack, x: f32, z: f32| -> Option<i32> {
        let xi = x.floor() as i32;
        let zi = z.floor() as i32;
        let c = (xi - q.tx0).div_euclid(q.tstep);
        let r = (zi - q.tz0).div_euclid(q.tstep);
        if c < 0 || c >= q.tw || r < 0 || r >= q.tw {
            return None;
        }
        let tp = q.top[(r * q.tw + c) as usize] as i32;
        if tp <= -30000 {
            return None;
        }
        Some(tp - q.ground(xi, zi))
    };
    let height_at = |x: f32, z: f32| -> Option<i32> {
        if let Some(h) = sample_pack_h(p, x, z) {
            return Some(h);
        }
        for q in others {
            if q.tstep > 0 && q.tstep <= 10 && !q.top.is_empty() {
                if let Some(h) = sample_pack_h(q, x, z) {
                    return Some(h);
                }
            }
        }
        None
    };
    let in_building = |x: f32, z: f32| -> bool {
        let (xi, zi) = (x.floor() as i32, z.floor() as i32);
        let inside = |q: &Pack| q.cell(xi, zi).is_some() && q.building_idx(xi, zi).is_some_and(|(_, pr)| pr.inside);
        if p.cell(xi, zi).is_some() {
            return inside(p);
        }
        others.iter().any(|q| q.tstep > 0 && q.tstep <= 10 && inside(q))
    };
    struct Span {
        bldg: usize,
        ax: f32,
        az: f32,
        ux: f32,
        uz: f32,
        len: f32,
        perp: f32,
        p0: [f32; 2],
        p1: [f32; 2],
        cross: bool,
        alone: bool,
    }
    let mut out = Vec::new();
    let mut merged: Vec<(f32, f32, f32, f32, f32, f32, f32)> = Vec::new();
    let mut edges: Vec<(f32, f32, f32, f32, f32, f32, f32)> = Vec::new();
    for (bi, b) in p.buildings.iter().enumerate() {
        let own = &p.verts[b.first..b.first + b.count];
        // Outer ring: up to and including the first vertex with bit 4 set.
        let ring_end = own.iter().position(|v| v[2] & 4 != 0).map_or(own.len(), |i| i + 1);
        if ring_end < 4 {
            continue;
        }
        let ring = &own[..ring_end];
        // Merge consecutive collinear edges (ignoring degenerate < 1 cell edges) so split skybridge edges
        // such as Two Embarcadero's 26.4 m + 3.0 m north face over Davis St match their full length.
        merged.clear();
        for i in 0..ring.len() {
            let a = ring[i];
            let c = ring[(i + 1) % ring.len()];
            let (dx, dz) = ((c[0] - a[0]) as f32, (c[1] - a[1]) as f32);
            let len = (dx * dx + dz * dz).sqrt();
            if len < 1.0 {
                continue;
            }
            let (ux, uz) = (dx / len, dz / len);
            if let Some(last) = merged.last_mut()
                && last.4 * ux + last.5 * uz > 0.995
            {
                let (dx2, dz2) = (c[0] as f32 - last.0, c[1] as f32 - last.1);
                let len2 = (dx2 * dx2 + dz2 * dz2).sqrt();
                if len2 >= 1.0 {
                    *last = (last.0, last.1, c[0] as f32, c[1] as f32, dx2 / len2, dz2 / len2, len2);
                }
                continue;
            }
            merged.push((a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32, ux, uz, len));
        }
        if merged.len() > 1 {
            let first = merged[0];
            let last = *merged.last().unwrap();
            if first.4 * last.4 + first.5 * last.5 > 0.995 {
                let (dx2, dz2) = (first.2 - last.0, first.3 - last.1);
                let len2 = (dx2 * dx2 + dz2 * dz2).sqrt();
                if len2 >= 1.0 {
                    merged[0] = (last.0, last.1, first.2, first.3, dx2 / len2, dz2 / len2, len2);
                    merged.pop();
                }
            }
        }
        edges.clear();
        edges.extend(merged.iter().copied().filter(|e| e.6 >= 80.0));
        if edges.len() < 2 {
            continue;
        }
        let mut spans: Vec<Span> = Vec::new();
        for ia in 0..edges.len() {
            let (ax, az, _, _, uax, uaz, la) = edges[ia];
            for ib in (ia + 1)..edges.len() {
                let (cx, cz, dx_, dz_, ubx, ubz, _) = edges[ib];
                if uax * ubx + uaz * ubz > -0.95 {
                    continue;
                }
                let nx = -uaz;
                let nz = uax;
                let signed_perp = (cx - ax) * nx + (cz - az) * nz;
                let perp = signed_perp.abs();
                if !(15.0..=150.0).contains(&perp) {
                    continue;
                }
                let t_c = (cx - ax) * uax + (cz - az) * uaz;
                let t_d = (dx_ - ax) * uax + (dz_ - az) * uaz;
                let lo = t_c.min(t_d).max(0.0);
                let hi = t_c.max(t_d).min(la);
                let ov = hi - lo;
                if ov < 80.0 {
                    continue;
                }
                let sign = if signed_perp >= 0.0 { 1.0 } else { -1.0 };
                let (snx, snz) = (sign * nx, sign * nz);
                let samples = ((ov / 20.0) as i32).max(4);
                let mut inb = 0i32;
                let mut road_pairs = 0i32;
                let mut crossings = 0i32;
                let mut street_crossings = 0i32;
                let mut both_open = 0i32;
                let mut max_clear_h = i32::MIN;
                let out_d = perp * 0.5 + 25.0;
                for s in 0..=samples {
                    let t = lo + ov * (s as f32 / samples as f32);
                    let mx = ax + uax * t + snx * (perp * 0.5);
                    let mz = az + uaz * t + snz * (perp * 0.5);
                    let (x1, z1) = (mx - snx * out_d, mz - snz * out_d);
                    let (x2, z2) = (mx + snx * out_d, mz + snz * out_d);
                    let (c1, c2) = (cls_at(x1, z1), cls_at(x2, z2));
                    if c1 == 255 || c2 == 255 {
                        continue;
                    }
                    inb += 1;
                    if matches!(c1, ROAD | PAVEMENT | GRASS_HERE) && matches!(c2, ROAD | PAVEMENT | GRASS_HERE) {
                        both_open += 1;
                    }
                    if c1 != ROAD || c2 != ROAD {
                        continue;
                    }
                    road_pairs += 1;
                    // A switchback can put road on both sides of a building, several metres apart in height.
                    if (ground_at(x2, z2) - ground_at(x1, z1)).abs() > 2.0 * out_d * SKYBRIDGE_MAX_ROAD_GRADE {
                        continue;
                    }
                    crossings += 1;
                    if matches!(cls_at(mx, mz), ROAD | PAVEMENT) {
                        street_crossings += 1;
                    }
                    if let Some(h) = height_at(mx, mz) {
                        max_clear_h = max_clear_h.max(h);
                    }
                }
                if inb >= 3 && both_open * 10 >= inb * 6 {
                    // A genuine elevated skybridge must have a deck above SKYBRIDGE_CLEAR, cross >= 2 road samples
                    // (filtering out single-point corner touches), and for wider spans (> 5.5 m) either sit over public
                    // street right-of-way (PAVEMENT/ROAD) or span a wide arterial (>= 5 road samples).
                    let has_deck = max_clear_h >= SKYBRIDGE_CLEAR + 8;
                    let wide_ok = if perp <= 55.0 {
                        crossings >= 2
                    } else if perp <= 100.0 {
                        crossings >= 2 && (street_crossings >= 2 || crossings >= 5)
                    } else {
                        ring.len() > 4 && road_pairs < inb && (street_crossings >= 2 || crossings >= 5)
                    };
                    // A skybridge joins something: at least one end of the span runs into a building (the rest of its own
                    // footprint, or the next one). A house standing on its own between two roads (the Presidio's, whose
                    // ground is PAVEMENT for want of parcels, #425) joins nothing, and the road beside it runs on past its
                    // ends instead of stopping at them as a street crossing under a bridge does.
                    let beyond = [lo - 25.0, lo - 50.0, hi + 25.0, hi + 50.0];
                    let joined = beyond.iter().any(|&t| in_building(ax + uax * t + snx * perp * 0.5, az + uaz * t + snz * perp * 0.5));
                    let road_past = |side: f32, t: f32| {
                        let d = perp * 0.5 + side * out_d;
                        cls_at(ax + uax * t + snx * d, az + uaz * t + snz * d) == ROAD
                    };
                    let alone = !joined && [-1.0f32, 1.0].iter().any(|&side| beyond.iter().any(|&t| road_past(side, t)));
                    let cross = has_deck && wide_ok && !alone;
                    let p0 = [ax + uax * lo + snx * (perp * 0.5), az + uaz * lo + snz * (perp * 0.5)];
                    let p1 = [ax + uax * hi + snx * (perp * 0.5), az + uaz * hi + snz * (perp * 0.5)];
                    spans.push(Span { bldg: bi, ax: p0[0], az: p0[1], ux: uax, uz: uaz, len: ov, perp, p0, p1, cross, alone });
                }
            }
        }
        // Propagate to connected narrow spans of the same building (e.g. Pier 39's L-shaped skybridge legs
        // meeting at a corner), without spilling into wide main building wings.
        loop {
            let mut changed = false;
            for i in 0..spans.len() {
                if spans[i].cross || spans[i].alone || spans[i].perp > 55.0 {
                    continue;
                }
                let (p0, p1) = (spans[i].p0, spans[i].p1);
                let hits = spans.iter().any(|s| {
                    s.cross && s.perp <= 55.0 && [p0, p1].iter().any(|a| [s.p0, s.p1].iter().any(|b| {
                        let (dx, dz) = (a[0] - b[0], a[1] - b[1]);
                        dx * dx + dz * dz < 65.0 * 65.0
                    }))
                });
                if hits {
                    spans[i].cross = true;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        for i in 0..spans.len() {
            if !spans[i].cross {
                continue;
            }
            let s = &spans[i];
            // Extend any endpoint that meets another narrow skybridge span so L-shaped elbows are seamlessly covered.
            let end_conn = |pt: [f32; 2]| {
                s.perp <= 55.0
                    && spans.iter().enumerate().any(|(j, o)| {
                        j != i && o.cross && o.perp <= 55.0 && [o.p0, o.p1].iter().any(|b| {
                            let (dx, dz) = (pt[0] - b[0], pt[1] - b[1]);
                            dx * dx + dz * dz < 65.0 * 65.0
                        })
                    })
            };
            let ext0 = if end_conn(s.p0) { s.perp } else { 0.0 };
            let ext1 = if end_conn(s.p1) { s.perp } else { 0.0 };
            let ax = s.ax - s.ux * ext0;
            let az = s.az - s.uz * ext0;
            let len = s.len + ext0 + ext1;
            let half_w = s.perp * 0.5 + 3.0;
            let bx = ax + s.ux * len;
            let bz = az + s.uz * len;
            let pad = half_w.ceil() as i32 + 2;
            out.push(Skybridge {
                bldg: s.bldg,
                ax,
                az,
                ux: s.ux,
                uz: s.uz,
                len,
                half_w,
                low: [ax.min(bx).floor() as i32 - pad, az.min(bz).floor() as i32 - pad],
                high: [ax.max(bx).ceil() as i32 + pad, az.max(bz).ceil() as i32 + pad],
            });
        }
    }
    out
}

#[derive(Default)]
struct CleanGroundScratch {
    cls_grid: Vec<u8>,
    src: Vec<i16>,
    h_pad: Vec<i16>,
    h_pref: Vec<i16>,
    h_suff: Vec<i16>,
    v_prev_suff: Vec<i16>,
    v_cur_raw: Vec<i16>,
    v_cur_pref: Vec<i16>,
    v_cur_suff: Vec<i16>,
    v_next_raw: Vec<i16>,
    v_next_pref: Vec<i16>,
    v_next_suff: Vec<i16>,
    changed: Vec<(usize, i32, i32, i16)>,
}

thread_local! {
    static CLEAN_GROUND_SCRATCH: std::cell::RefCell<CleanGroundScratch> = std::cell::RefCell::new(CleanGroundScratch::default());
    static SIDEWALK_SCRATCH: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Heal enclosed DEM sinkholes, BART/subway stairwell pits, and narrow sidewalk/road trenches on `Pack::ground`
/// without flattening real hills, cliffs, highway underpasses/tunnels, or outdoor stairways connecting two grades.
fn clean_ground(p: &mut Pack) {
    let gw = p.gw as usize;
    if p.gstep <= 0 || p.tstep <= 0 || gw < 5 || p.tw < 5 || p.ground.len() != gw * gw {
        return;
    }
    let gwi = gw as i32;
    let gn = gw * gw;
    let is_street = |c: u8| c & BUILT == 0 && matches!(c & 7, ROAD | PAVEMENT);
    let is_pit_fill = |c: u8| c & BUILT == 0 && matches!(c & 7, ROAD | PAVEMENT | GRASS_HERE | YARD);

    const AXES: [(i32, i32); 4] = [(1, 0), (0, 1), (1, 1), (1, -1)];
    const R: usize = 14;
    CLEAN_GROUND_SCRATCH.with(|cell| {
    let mut guard = cell.borrow_mut();
    let CleanGroundScratch {
        cls_grid: cls_grid_vec,
        src: src_vec,
        h_pad,
        h_pref,
        h_suff,
        v_prev_suff,
        v_cur_raw,
        v_cur_pref,
        v_cur_suff,
        v_next_raw,
        v_next_pref,
        v_next_suff,
        changed: changed_list,
    } = &mut *guard;
    if cls_grid_vec.len() < gn { cls_grid_vec.resize(gn, 0); }
    if src_vec.len() < gn { src_vec.resize(gn, 0); }
    let cls_grid = &mut cls_grid_vec[..gn];
    let src = &mut src_vec[..gn];
    if p.gstep % p.tstep == 0 {
        let ratio = p.gstep / p.tstep;
        let ti0 = (p.gx0 - p.tx0).div_euclid(p.tstep);
        let tj0 = (p.gz0 - p.tz0).div_euclid(p.tstep);
        let tw = p.tw;
        let twu = tw as usize;
        for gj in 0..gwi {
            let tj = tj0 + gj * ratio;
            let row = gj as usize * gw;
            if tj < 0 || tj >= tw {
                cls_grid[row..row + gw].fill(GRASS_HERE);
                continue;
            }
            let trow = tj as usize * twu;
            for gi in 0..gwi {
                let ti = ti0 + gi * ratio;
                cls_grid[row + gi as usize] = if ti >= 0 && ti < tw { p.class[trow + ti as usize] } else { GRASS_HERE };
            }
        }
    } else {
        for gj in 0..gwi {
            let z = p.gz0 + gj * p.gstep;
            let row = gj as usize * gw;
            for gi in 0..gwi {
                let x = p.gx0 + gi * p.gstep;
                cls_grid[row + gi as usize] = p.cell(x, z).map_or(GRASS_HERE, |k| p.class[k]);
            }
        }
    }

    // Pass A: Narrow road/sidewalk potholes and slit trenches (radius <= 2 m), skipping stairways (`STEPS`).
    // Border cells (`gi == 0 | gw-1` or `gj == 0 | gw-1`) can bridge at most 1 axis, never >= 2.
    src.copy_from_slice(&p.ground);
    for gj in 1..gwi - 1 {
        let row = gj as usize * gw;
        for gi in 1..gwi - 1 {
            let k = row + gi as usize;
            let c = cls_grid[k];
            let cur = src[k];
            if cur <= 5 || !is_street(c) || c & STEPS != 0 {
                continue;
            }
            let min_need = cur.saturating_add(5);
            let mut bridges = [(cur, 0i32); 4];
            let mut bn = 0usize;
            for (ai, &(dx, dy)) in AXES.iter().enumerate() {
                if bn + (4 - ai) < 2 {
                    break;
                }
                let scan_side = |sx: i32, sy: i32| -> Option<(i16, i32, i32)> {
                    let mut best = i16::MIN;
                    let mut best_d = 1i32;
                    let mut rim = 0i32;
                    let mut prev = cur;
                    for d in 1..=2 {
                        let nx = gi + sx * d;
                        let ny = gj + sy * d;
                        if nx < 0 || nx >= gwi || ny < 0 || ny >= gwi {
                            return None;
                        }
                        let nk = ny as usize * gw + nx as usize;
                        let nc = cls_grid[nk];
                        if nc & 7 == WATER_HERE || src[nk] <= 5 {
                            return None;
                        }
                        if !is_pit_fill(nc) || nc & STEPS != 0 {
                            continue;
                        }
                        let nv = src[nk];
                        rim = rim.max(nv as i32 - prev as i32);
                        prev = nv;
                        if nv > best {
                            best = nv;
                            best_d = d;
                        }
                    }
                    (best >= min_need).then_some((best, best_d, rim))
                };
                if let (Some((ph, pd, pr)), Some((nh, nd, nr))) = (scan_side(dx, dy), scan_side(-dx, -dy)) {
                    let interp = ((ph as i32 * nd + nh as i32 * pd) / (pd + nd)) as i16;
                    bridges[bn] = (interp.min(ph.min(nh)), pr.max(nr));
                    bn += 1;
                }
            }
            if bn >= 2 {
                bridges[..bn].sort_unstable_by(|a, b| b.0.cmp(&a.0));
                let (b2, r2) = bridges[1];
                if b2 as i32 - cur as i32 >= 5 && r2 >= 4 {
                    p.ground[k] = b2;
                }
            }
        }
    }

    // Pass B: Enclosed road craters & BART/subway stairwell pits (up to 14 m radius), requiring all 4 axes
    // to bridge onto surrounding street/sidewalk rims (`street_axes >= 3`). Because road tunnels, highway cuts,
    // and outdoor hill stairways stay open along at least one axis, they never satisfy `bn == 4`.
    // Exact Van Herk / Gil-Werman 14-sample horizontal + 14-row-blocked vertical max filters reject >98% of
    // non-pit cells in O(1) before any ray scan, and iterations 1..3 only re-scan the ±14 halo of changed cells.
    let eval_cell = |gi: i32, gj: i32, src: &[i16], cls_grid: &[u8]| -> Option<i16> {
        let k = gj as usize * gw + gi as usize;
        let cur = src[k];
        let mut targets = [0i16; 4];
        let mut bn = 0usize;
        let mut street_axes = 0usize;
        let mut max_rim = 0i32;
        for &(dx, dy) in &AXES {
            let scan_ray = |sx: i32, sy: i32| -> Option<(i16, i32, i32, bool)> {
                let mut best_h = i16::MIN;
                let mut best_d = 1i32;
                let mut best_street = false;
                let mut rim = 0i32;
                let mut prev = cur;
                for d in 1..=14 {
                    let nx = gi + sx * d;
                    let ny = gj + sy * d;
                    if nx < 0 || nx >= gwi || ny < 0 || ny >= gwi {
                        break;
                    }
                    let nk = ny as usize * gw + nx as usize;
                    let nc = cls_grid[nk];
                    let nv = src[nk];
                    if nc & 7 == WATER_HERE || nv <= 5 {
                        break;
                    }
                    if !is_pit_fill(nc) {
                        continue;
                    }
                    if nc & STEPS == 0 {
                        let step_jump = nv as i32 - prev as i32;
                        let rise = nv as i32 - cur as i32;
                        // Exact equivalence for rise >= 0, d > 0: floor(rise * 10 / d) >= 25 <=> rise * 2 >= 5 * d.
                        let eff_rim = if rise >= 8 && rise * 2 >= 5 * d {
                            step_jump.max(7)
                        } else {
                            step_jump
                        };
                        rim = rim.max(eff_rim);
                        prev = nv;
                        let st = is_street(nc);
                        if st && nv > cur + 5 {
                            best_street = true;
                        }
                        if nv > best_h {
                            best_h = nv;
                            best_d = d;
                        }
                    }
                }
                (best_h > cur + 5).then_some((best_h, best_d, rim, best_street))
            };
            let Some((ph, pd, pr, ps)) = scan_ray(dx, dy) else {
                break;
            };
            let Some((nh, nd, nr, ns)) = scan_ray(-dx, -dy) else {
                break;
            };
            let interp = ((ph as i32 * nd + nh as i32 * pd) / (pd + nd)) as i16;
            targets[bn] = interp;
            bn += 1;
            if ps || ns {
                street_axes += 1;
            }
            max_rim = max_rim.max(pr.min(nr));
        }
        if bn == 4 && street_axes >= 3 && max_rim >= 7 {
            targets.sort_unstable();
            let fill = ((targets[1] as i32 + targets[2] as i32) / 2) as i16;
            if fill as i32 - cur as i32 >= 6 {
                return Some(fill);
            }
        }
        None
    };

    let build_vblock = |block_idx: usize, raw: &mut [i16], pref: &mut [i16], suff: &mut [i16], src: &[i16], cls_grid: &[u8]| {
        let j_start = block_idx * R;
        for o in 0..R {
            let dst = &mut raw[o * gw..(o + 1) * gw];
            let j = j_start + o;
            if j >= gw {
                dst.fill(i16::MIN);
            } else {
                let row = j * gw;
                let s_row = &src[row..row + gw];
                let c_row = &cls_grid[row..row + gw];
                for i in 0..gw {
                    let nc = c_row[i];
                    let nv = s_row[i];
                    dst[i] = if nv > 5 && nc & 7 != WATER_HERE && is_pit_fill(nc) && nc & STEPS == 0 { nv } else { i16::MIN };
                }
            }
        }
        pref[..gw].copy_from_slice(&raw[..gw]);
        for o in 1..R {
            let (prev_part, cur_part) = pref.split_at_mut(o * gw);
            let p_prev = &prev_part[(o - 1) * gw..o * gw];
            let r_cur = &raw[o * gw..(o + 1) * gw];
            let p_cur = &mut cur_part[..gw];
            for i in 0..gw {
                p_cur[i] = p_prev[i].max(r_cur[i]);
            }
        }
        suff[(R - 1) * gw..R * gw].copy_from_slice(&raw[(R - 1) * gw..R * gw]);
        for o in (0..R - 1).rev() {
            let (cur_part, next_part) = suff.split_at_mut((o + 1) * gw);
            let s_cur = &mut cur_part[o * gw..(o + 1) * gw];
            let s_next = &next_part[..gw];
            let r_cur = &raw[o * gw..(o + 1) * gw];
            for i in 0..gw {
                s_cur[i] = s_next[i].max(r_cur[i]);
            }
        }
    };

    let build_h_van_herk = |row_raw: &[i16], pad: &mut [i16], pref: &mut [i16], suff: &mut [i16]| {
        let len = gw + 2 * R;
        pad[..R].fill(i16::MIN);
        pad[R..R + gw].copy_from_slice(row_raw);
        pad[R + gw..len].fill(i16::MIN);
        let mut b = 0usize;
        while b < len {
            let end = (b + R).min(len);
            let mut m = pad[b];
            pref[b] = m;
            for idx in (b + 1)..end {
                m = m.max(pad[idx]);
                pref[idx] = m;
            }
            let mut m = pad[end - 1];
            suff[end - 1] = m;
            for idx in (b..end - 1).rev() {
                m = m.max(pad[idx]);
                suff[idx] = m;
            }
            b = end;
        }
    };

    src.copy_from_slice(&p.ground);
    let pad_len = gw + 2 * R;
    if h_pad.len() < pad_len { h_pad.resize(pad_len, i16::MIN); }
    if h_pref.len() < pad_len { h_pref.resize(pad_len, i16::MIN); }
    if h_suff.len() < pad_len { h_suff.resize(pad_len, i16::MIN); }
    let v_len = R * gw;
    for v in [&mut *v_prev_suff, &mut *v_cur_raw, &mut *v_cur_pref, &mut *v_cur_suff, &mut *v_next_raw, &mut *v_next_pref, &mut *v_next_suff] {
        if v.len() < v_len { v.resize(v_len, i16::MIN); }
    }
    let (mut y_lo, mut y_hi, mut x_lo, mut x_hi) = (1usize, gw - 2, 1usize, gw - 2);
    for iter in 0..4 {
        changed_list.clear();
        let box_cells = (y_hi + 1 - y_lo) * (x_hi + 1 - x_lo);
        if iter > 0 && box_cells * 4 < gn {
            // Small ±14 halo around previous iteration's changes: horizontal Van Herk over full row or direct scan.
            for gj in y_lo..=y_hi {
                let row = gj * gw;
                for gi in x_lo..=x_hi {
                    let k = row + gi;
                    let cur = src[k];
                    if cur <= 5 || !is_pit_fill(cls_grid[k]) {
                        continue;
                    }
                    if let Some(fill) = eval_cell(gi as i32, gj as i32, src, cls_grid) {
                        changed_list.push((k, gi as i32, gj as i32, fill));
                    }
                }
            }
        } else {
            let b_first = y_lo / R;
            let b_last = y_hi / R;
            let n_blocks = gw.div_ceil(R);
            if b_first == 0 {
                v_prev_suff[..v_len].fill(i16::MIN);
            } else {
                build_vblock(b_first - 1, &mut v_cur_raw[..v_len], &mut v_cur_pref[..v_len], &mut v_prev_suff[..v_len], src, cls_grid);
            }
            build_vblock(b_first, &mut v_cur_raw[..v_len], &mut v_cur_pref[..v_len], &mut v_cur_suff[..v_len], src, cls_grid);
            for blk in b_first..=b_last {
                if blk + 1 < n_blocks {
                    build_vblock(blk + 1, &mut v_next_raw[..v_len], &mut v_next_pref[..v_len], &mut v_next_suff[..v_len], src, cls_grid);
                } else {
                    v_next_pref[..v_len].fill(i16::MIN);
                    v_next_suff[..v_len].fill(i16::MIN);
                }
                let j_base = blk * R;
                let o_lo = y_lo.saturating_sub(j_base);
                let o_hi = (y_hi - j_base).min(R - 1);
                for o in o_lo..=o_hi {
                    let gj = j_base + o;
                    let row = gj * gw;
                    build_h_van_herk(&v_cur_raw[o * gw..(o + 1) * gw], &mut h_pad[..pad_len], &mut h_pref[..pad_len], &mut h_suff[..pad_len]);
                    let up_a = &v_prev_suff[o * gw..(o + 1) * gw];
                    let up_b = if o > 0 { &v_cur_pref[(o - 1) * gw..o * gw] } else { up_a };
                    let dn_b = &v_next_pref[o * gw..(o + 1) * gw];
                    let dn_a = if o + 1 < R { &v_cur_suff[(o + 1) * gw..(o + 2) * gw] } else { dn_b };
                    for gi in x_lo..=x_hi {
                        let k = row + gi;
                        let cur = src[k];
                        if cur <= 5 || !is_pit_fill(cls_grid[k]) {
                            continue;
                        }
                        let need = cur.saturating_add(5);
                        if h_suff[gi].max(h_pref[gi + R - 1]) <= need { continue; }
                        if h_suff[gi + R + 1].max(h_pref[gi + 2 * R]) <= need { continue; }
                        if up_a[gi].max(up_b[gi]) <= need { continue; }
                        if dn_a[gi].max(dn_b[gi]) <= need { continue; }
                        if let Some(fill) = eval_cell(gi as i32, gj as i32, src, cls_grid) {
                            changed_list.push((k, gi as i32, gj as i32, fill));
                        }
                    }
                }
                if blk < b_last {
                    std::mem::swap(v_prev_suff, v_cur_suff);
                    std::mem::swap(v_cur_raw, v_next_raw);
                    std::mem::swap(v_cur_pref, v_next_pref);
                    std::mem::swap(v_cur_suff, v_next_suff);
                }
            }
        }
        if changed_list.is_empty() {
            break;
        }
        let (mut ny_lo, mut ny_hi, mut nx_lo, mut nx_hi) = (gw, 0usize, gw, 0usize);
        for &(k, gi, gj, fill) in changed_list.iter() {
            p.ground[k] = fill;
            src[k] = fill;
            let (giu, gju) = (gi as usize, gj as usize);
            if gju < ny_lo { ny_lo = gju; }
            if gju > ny_hi { ny_hi = gju; }
            if giu < nx_lo { nx_lo = giu; }
            if giu > nx_hi { nx_hi = giu; }
        }
        y_lo = ny_lo.saturating_sub(R).max(1);
        y_hi = (ny_hi + R).min(gw - 2);
        x_lo = nx_lo.saturating_sub(R).max(1);
        x_hi = (nx_hi + R).min(gw - 2);
    }
    });
}

#[derive(Default)]
struct MoundScratch {
    flags: Vec<u8>,
    src: Vec<i16>,
    core: Vec<u8>,
    seen: Vec<u8>,
    in_comp: Vec<u8>,
    u_buf: Vec<f32>,
    queue: Vec<usize>,
    comp: Vec<usize>,
    ring: Vec<usize>,
}

thread_local! {
    static MOUND_SCRATCH: RefCell<MoundScratch> = RefCell::new(MoundScratch::default());
}

/// Safe, bounded load-time stopgap for compact lidar mounds left on streets and sidewalks in existing `BAY1` packs (#1115).
///
/// Unlike an unconstrained plane fit or hard skirt cutoff, every accepted mound is lowered solely by discrete harmonic
/// (Laplacian) interpolation from its surrounding lower street boundary (`ground[c] = min(ground[c], round(u[c]))`).
/// By the discrete maximum principle, `u[c]` is strictly bounded between the minimum and maximum of its open street
/// boundary, making it mathematically impossible to dig potholes or overshoot into cliffs.
///
/// Safety gates ensure split-level hillside roads (`196_286`, `212_296`), convex hill crests (`216_283`, `206_290`),
/// one-sided banks (`192_274`, `212_272`), surveyed `STEPS`, buildings, and waterfronts are preserved untouched:
///   - Compact footprint (`<= 64 m²`), never crossing water or `STEPS`.
///   - Opposite-side lower street enclosure along at least one axis + steep drop (`>= 40%/m`), rejecting smooth crests
///     and one-sided retaining walls.
///   - Skirt expanded smoothly down to 0 cm residual before solving the harmonic PDE so no hard rim step remains.
fn level_street_mounds(p: &mut Pack) {
    let gw = p.gw as usize;
    if p.gstep != 10 || p.tstep != 5 || gw < 16 || p.tw < 16 || p.ground.len() != gw * gw {
        return;
    }
    let gwi = gw as i32;
    let gn = gw * gw;
    const FLAG_STREET: u8 = 1;
    const FLAG_LEAFY_SW: u8 = 2;
    const FLAG_BLDG: u8 = 4;
    const FLAG_GUARD: u8 = 8; // water, shallow shore, or surveyed STEPS
    const AXES: [(i32, i32); 4] = [(1, 0), (0, 1), (1, 1), (1, -1)];
    const R_SCAN: i32 = 8;
    const MAX_COMP_CELLS: usize = 96;

    MOUND_SCRATCH.with(|cell| {
        let mut s = cell.borrow_mut();
        let MoundScratch { flags, src, core, seen, in_comp, u_buf, queue, comp, ring } = &mut *s;
        if flags.len() < gn { flags.resize(gn, 0); }
        if src.len() < gn { src.resize(gn, 0); }
        if core.len() < gn { core.resize(gn, 0); }
        if seen.len() < gn { seen.resize(gn, 0); }
        if in_comp.len() < gn { in_comp.resize(gn, 0); }
        if u_buf.len() < gn { u_buf.resize(gn, 0.0); }
        let flags = &mut flags[..gn];
        let src = &mut src[..gn];
        let core = &mut core[..gn];
        let seen = &mut seen[..gn];
        let in_comp = &mut in_comp[..gn];
        let u_buf = &mut u_buf[..gn];
        src.copy_from_slice(&p.ground);
        flags.fill(0);
        core.fill(0);
        seen.fill(0);
        in_comp.fill(0);

        let tw = p.tw;
        let twu = tw as usize;
        let ti0 = (p.gx0 - p.tx0).div_euclid(p.tstep);
        let tj0 = (p.gz0 - p.tz0).div_euclid(p.tstep);
        for gj in 0..gwi {
            let tj = tj0 + gj * 2;
            let row = gj as usize * gw;
            if tj < 0 || tj >= tw {
                continue;
            }
            let trow = tj as usize * twu;
            for gi in 0..gwi {
                let ti = ti0 + gi * 2;
                if ti < 0 || ti >= tw {
                    continue;
                }
                let k = row + gi as usize;
                let tk = trow + ti as usize;
                let c = p.class[tk];
                let gv = src[k];
                let top_v = p.top[tk];
                let sort = c & 7;
                if sort == WATER_HERE || gv <= 5 || (sort == PAVEMENT && c & STEPS != 0) {
                    flags[k] = FLAG_GUARD;
                } else if c & BUILT != 0 || (top_v != NONE && top_v as i32 > gv as i32 + 18 && c & CANOPY == 0) {
                    flags[k] = FLAG_BLDG;
                } else if matches!(sort, ROAD | PAVEMENT) {
                    flags[k] = FLAG_STREET;
                } else if sort == GRASS_HERE && c & CANOPY != 0 {
                    flags[k] = FLAG_LEAFY_SW;
                }
            }
        }
        // Protect surveyed elevated bridges and their 12 m approach abutments (e.g. Williams Ave 212_296).
        let (bsegs, bpiers) = BRIDGES.with_borrow(|b| {
            b.for_box(p.gx0 - 120, p.gz0 - 120, p.gx0 + (gwi - 1) * 10 + 120, p.gz0 + (gwi - 1) * 10 + 120)
        });
        if !bsegs.is_empty() {
            queue.clear();
            for gj in 0..gwi {
                let wz = (p.gz0 + gj * 10) as f32;
                let row = gj as usize * gw;
                for gi in 0..gwi {
                    let wx = (p.gx0 + gi * 10) as f32;
                    let cb = bridges::eval_slice(&bsegs, &bpiers, wx, wz, 1);
                    if cb.has_deck() {
                        let k = row + gi as usize;
                        flags[k] = FLAG_GUARD;
                        queue.push(k);
                    }
                }
            }
            // Dilate bridge guard by 12 m (12 samples) so grounded abutments stay untouched.
            for &bk in queue.iter() {
                let bi = (bk % gw) as i32;
                let bj = (bk / gw) as i32;
                let j_lo = (bj - 12).max(0);
                let j_hi = (bj + 12).min(gwi - 1);
                let i_lo = (bi - 12).max(0);
                let i_hi = (bi + 12).min(gwi - 1);
                for nj in j_lo..=j_hi {
                    let nrow = nj as usize * gw;
                    let dj = nj - bj;
                    for ni in i_lo..=i_hi {
                        let di = ni - bi;
                        if di * di + dj * dj <= 144 {
                            flags[nrow + ni as usize] = FLAG_GUARD;
                        }
                    }
                }
            }
        }
        // Keep FLAG_LEAFY_SW only within 2 m of FLAG_STREET (sidewalk tree crowns baked into DEM, not park interiors).
        for gj in 0..gwi {
            let row = gj as usize * gw;
            for gi in 0..gwi {
                let k = row + gi as usize;
                if flags[k] != FLAG_LEAFY_SW {
                    continue;
                }
                let mut near_street = false;
                'search: for dj in -2..=2i32 {
                    let nj = gj + dj;
                    if nj < 0 || nj >= gwi { continue; }
                    let nrow = nj as usize * gw;
                    for di in -2..=2i32 {
                        let ni = gi + di;
                        if ni >= 0 && ni < gwi && flags[nrow + ni as usize] == FLAG_STREET {
                            near_street = true;
                            break 'search;
                        }
                    }
                }
                if !near_street {
                    flags[k] = 0;
                }
            }
        }

        // Step 1: Identify mound core cells enclosed by lower street anchors along opposite directions with steep drops.
        for gj in 2..gwi - 2 {
            let row = gj as usize * gw;
            for gi in 2..gwi - 2 {
                let k = row + gi as usize;
                let fl = flags[k];
                if fl != FLAG_STREET && fl != FLAG_LEAFY_SW {
                    continue;
                }
                let cur = src[k] as i32;
                let mut chords = [0i32; 4];
                let mut bn = 0usize;
                let mut steep_dirs = 0usize;
                let mut two_sided_steep = false;
                let mut bldg_blocked = 0usize;
                for &(dx, dy) in &AXES {
                    let diag = dx != 0 && dy != 0;
                    let steep_thresh = if diag { 5 } else { 4 };
                    let scan = |sx: i32, sy: i32| -> (Option<(i32, i32)>, bool, bool) {
                        let mut best_h = i32::MAX;
                        let mut best_d = 1i32;
                        let mut prev = cur;
                        let mut prev_street = false;
                        let mut had_steep = false;
                        let mut hit_bldg = false;
                        for d in 1..=R_SCAN {
                            let nx = gi + sx * d;
                            let ny = gj + sy * d;
                            if nx < 0 || nx >= gwi || ny < 0 || ny >= gwi {
                                break;
                            }
                            let nk = ny as usize * gw + nx as usize;
                            let nf = flags[nk];
                            let nv = src[nk] as i32;
                            if nf == FLAG_GUARD {
                                return (None, false, false);
                            }
                            if nf == FLAG_BLDG {
                                hit_bldg = true;
                                // A single lower sidewalk sample right before a building wall whose ground is at or
                                // below that sidewalk (e.g. 48th Ave) is a valid street anchor, not a 1-cell pothole.
                                if prev_street && d >= 2 && nv <= prev + 1 && prev < best_h {
                                    best_h = prev;
                                    best_d = d - 1;
                                }
                                break;
                            }
                            if nf == 0 {
                                // Stop at off-street terrain (both rising banks and downhill cliffs) so rays stay on street.
                                break;
                            }
                            if nv > cur + 1 {
                                // Uphill slope (e.g. convex hill shoulder): stop scanning this direction.
                                break;
                            }
                            let drop = prev - nv;
                            if drop >= steep_thresh {
                                had_steep = true;
                            }
                            // Require two consecutive lower FLAG_STREET samples (anchored at their max) so a single-cell
                            // lidar pothole next to normal asphalt (e.g. 186_292) can never anchor a false mound cut.
                            if nf == FLAG_STREET && prev_street && d >= 2 {
                                let sustained = prev.max(nv);
                                if sustained < best_h {
                                    best_h = sustained;
                                    best_d = d;
                                }
                            }
                            prev = nv;
                            prev_street = nf == FLAG_STREET;
                        }
                        // Require >= 30 cm prominence on each enclosing side so convex hill knees (187_265, 206_290)
                        // that only sit 0-20 cm above the flat side are never flagged.
                        let anchor = (best_h <= cur - 3).then_some((best_h, best_d));
                        (anchor, had_steep, hit_bldg)
                    };
                    let (a_pos, steep_pos, bldg_pos) = scan(dx, dy);
                    let (a_neg, steep_neg, bldg_neg) = scan(-dx, -dy);
                    if steep_pos { steep_dirs += 1; }
                    if steep_neg { steep_dirs += 1; }
                    if bldg_pos || bldg_neg { bldg_blocked += 1; }
                    if let (Some((ph, pd)), Some((nh, nd))) = (a_pos, a_neg) {
                        let interp = (ph * nd + nh * pd) / (pd + nd);
                        if cur - interp >= 3 {
                            chords[bn] = interp;
                            bn += 1;
                            if steep_pos && steep_neg {
                                two_sided_steep = true;
                            }
                        }
                    }
                }
                if steep_dirs < 1 {
                    continue;
                }
                if bn >= 2 || (bn == 1 && bldg_blocked >= 1 && steep_dirs >= 2) {
                    chords[..bn].sort_unstable();
                    let est = chords[bn / 2];
                    if cur - est >= 3 {
                        let prom = (cur - est).min(127) as u8;
                        core[k] = prom | if two_sided_steep { 128 } else { 0 };
                    }
                }
            }
        }

        // Step 2: Connected components + smooth skirt expansion + strict safety gates + discrete harmonic solve.
        let dirs: [(i32, i32); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];
        for gj0 in 2..gwi - 2 {
            for gi0 in 2..gwi - 2 {
                let k0 = gj0 as usize * gw + gi0 as usize;
                if core[k0] == 0 || seen[k0] != 0 {
                    continue;
                }
                comp.clear();
                queue.clear();
                seen[k0] = 1;
                queue.push(k0);
                while let Some(c) = queue.pop() {
                    comp.push(c);
                    let ci = (c % gw) as i32;
                    let cj = (c / gw) as i32;
                    for &(dx, dy) in &dirs {
                        let (ni, nj) = (ci + dx, cj + dy);
                        if ni < 1 || ni >= gwi - 1 || nj < 1 || nj >= gwi - 1 { continue; }
                        let nk = nj as usize * gw + ni as usize;
                        if core[nk] != 0 && seen[nk] == 0 {
                            seen[nk] = 1;
                            queue.push(nk);
                        }
                    }
                }
                if comp.len() > MAX_COMP_CELLS {
                    continue;
                }
                for &c in comp.iter() {
                    in_comp[c] = 1;
                }

                // Expand strictly descending skirt up to 2 rings down to 0 cm residual so no hard rim step remains.
                let mut oversized = false;
                for _ in 0..2 {
                    ring.clear();
                    for &c in comp.iter() {
                        let ci = (c % gw) as i32;
                        let cj = (c / gw) as i32;
                        let gc = src[c] as i32;
                        for &(dx, dy) in &dirs {
                            let (ni, nj) = (ci + dx, cj + dy);
                            if ni < 1 || ni >= gwi - 1 || nj < 1 || nj >= gwi - 1 { continue; }
                            let nk = nj as usize * gw + ni as usize;
                            if in_comp[nk] != 0 { continue; }
                            let nf = flags[nk];
                            if nf != FLAG_STREET && nf != FLAG_LEAFY_SW { continue; }
                            let gn_val = src[nk] as i32;
                            if gn_val >= gc { continue; }
                            let (mut out_sum, mut out_n) = (0i32, 0i32);
                            for &(ox, oy) in &dirs {
                                let (oi, oj) = (ni + ox, nj + oy);
                                if oi < 0 || oi >= gwi || oj < 0 || oj >= gwi { continue; }
                                let ok = oj as usize * gw + oi as usize;
                                if in_comp[ok] == 0
                                    && (flags[ok] == FLAG_STREET
                                        || (flags[ok] == FLAG_BLDG && (src[ok] as i32) <= gn_val - 2))
                                {
                                    out_sum += src[ok] as i32;
                                    out_n += 1;
                                }
                            }
                            if out_n > 0 && gn_val * out_n >= out_sum + out_n {
                                ring.push(nk);
                            }
                        }
                    }
                    if ring.is_empty() {
                        break;
                    }
                    ring.sort_unstable();
                    ring.dedup();
                    if comp.len() + ring.len() > MAX_COMP_CELLS + 24 {
                        oversized = true;
                        break;
                    }
                    for &nk in ring.iter() {
                        in_comp[nk] = 1;
                        comp.push(nk);
                    }
                }

                // Pick the mound peak by maximum local prominence (core[c] & 127), not raw elevation, so on a steep
                // SF hill street (e.g. 48th Ave at 30%) we evaluate enclosure at the actual lump instead of its
                // uphill tail. Require at least one cell with two-sided steep drops so one-sided hill knees
                // (e.g. 187_265) are never shaved.
                let mut peak_prom = 0u8;
                let mut has_two_sided_steep = false;
                let mut peak_h = src[k0] as i32;
                let mut peak_i = gi0;
                let mut peak_j = gj0;
                for &c in comp.iter() {
                    if core[c] & 128 != 0 {
                        has_two_sided_steep = true;
                    }
                    let pr = core[c] & 127;
                    let h = src[c] as i32;
                    if pr > peak_prom || (pr == peak_prom && h > peak_h) {
                        peak_prom = pr;
                        peak_h = h;
                        peak_i = (c % gw) as i32;
                        peak_j = (c / gw) as i32;
                    }
                }
                let mut b_total = 0usize;
                let mut b_street = 0usize;
                let mut b_bldg = 0usize;
                let mut b_bank_high = 0usize;
                let mut touches_guard = false;
                let (mut low_min_x, mut low_max_x) = (i32::MAX, i32::MIN);
                let (mut low_min_z, mut low_max_z) = (i32::MAX, i32::MIN);
                let (mut b_min_x, mut b_max_x) = (i32::MAX, i32::MIN);
                let (mut b_min_z, mut b_max_z) = (i32::MAX, i32::MIN);
                let mut b_min_street = i32::MAX;
                let mut b_max_street = i32::MIN;
                for &c in comp.iter() {
                    let ci = (c % gw) as i32;
                    let cj = (c / gw) as i32;
                    let hc = src[c] as i32;
                    for &(dx, dy) in &dirs {
                        let (ni, nj) = (ci + dx, cj + dy);
                        if ni < 0 || ni >= gwi || nj < 0 || nj >= gwi {
                            touches_guard = true;
                            continue;
                        }
                        let nk = nj as usize * gw + ni as usize;
                        if in_comp[nk] != 0 { continue; }
                        b_total += 1;
                        let nf = flags[nk];
                        let nv = src[nk] as i32;
                        if nf == FLAG_GUARD {
                            touches_guard = true;
                        } else if nf == FLAG_STREET {
                            b_street += 1;
                            b_min_street = b_min_street.min(nv);
                            b_max_street = b_max_street.max(nv);
                            b_min_x = b_min_x.min(ni);
                            b_max_x = b_max_x.max(ni);
                            b_min_z = b_min_z.min(nj);
                            b_max_z = b_max_z.max(nj);
                            // Reject components bordering a plunging embankment / retaining wall (>= 140%/m step
                            // between two untouched FLAG_STREET cells, e.g. 216_283 highway ramp).
                            for &(ox, oy) in &dirs {
                                let (oi, oj) = (ni + ox, nj + oy);
                                if oi < 0 || oi >= gwi || oj < 0 || oj >= gwi { continue; }
                                let ok = oj as usize * gw + oi as usize;
                                if in_comp[ok] == 0 && flags[ok] == FLAG_STREET && (src[ok] as i32 - nv).abs() >= 14 {
                                    touches_guard = true;
                                }
                            }
                            if nv <= peak_h - 3 {
                                low_min_x = low_min_x.min(ni);
                                low_max_x = low_max_x.max(ni);
                                low_min_z = low_min_z.min(nj);
                                low_max_z = low_max_z.max(nj);
                            }
                        } else if nf == FLAG_BLDG {
                            b_bldg += 1;
                            if nv <= peak_h - 4 {
                                low_min_x = low_min_x.min(ni);
                                low_max_x = low_max_x.max(ni);
                                low_min_z = low_min_z.min(nj);
                                low_max_z = low_max_z.max(nj);
                            }
                        } else if nf != FLAG_LEAFY_SW && nv >= hc {
                            b_bank_high += 1;
                        }
                    }
                }

                // San Francisco's steepest paved street is 31.5%: if the surrounding FLAG_STREET boundary spans
                // > 35%/m + 60 cm, this component bridges a split-level retaining wall or cliff (e.g. 202_253, 213_293).
                let b_span = (b_max_x - b_min_x).max(b_max_z - b_min_z).max(1);
                let boundary_is_street_grade = b_min_street < i32::MAX
                    && (b_max_street - b_min_street) * 2 <= b_span * 7 + 12;
                let b_non_bldg = b_total.saturating_sub(b_bldg);
                let enclosed_opposite = (low_min_x < peak_i && low_max_x > peak_i)
                    || (low_min_z < peak_j && low_max_z > peak_j);
                let safe = !oversized
                    && !touches_guard
                    && has_two_sided_steep
                    && b_total >= 4
                    && b_street >= 3
                    && boundary_is_street_grade
                    && b_non_bldg > 0
                    && b_street * 100 >= b_non_bldg * 80
                    && b_bank_high * 100 <= b_total * 10
                    && enclosed_opposite;

                if safe {
                    // Dirichlet ONLY on FLAG_STREET boundary cells; Neumann on FLAG_BLDG and off-street terrain
                    // (flags == 0) so a downhill hillside drop beside a road can never drag the road into a pothole.
                    for &c in comp.iter() {
                        u_buf[c] = src[c] as f32;
                        let ci = (c % gw) as i32;
                        let cj = (c / gw) as i32;
                        for &(dx, dy) in &dirs {
                            let nk = (cj + dy) as usize * gw + (ci + dx) as usize;
                            if in_comp[nk] == 0 && flags[nk] == FLAG_STREET {
                                u_buf[nk] = src[nk] as f32;
                            }
                        }
                    }
                    // 64 Gauss-Seidel iterations of discrete Laplace equation with a Lipschitz non-cliff obstacle
                    // against both untouched FLAG_STREET boundaries and interior neighbors so steep SF slopes
                    // (e.g. 48th Ave at 30%) feather smoothly without interior or boundary rim steps.
                    for _ in 0..64 {
                        for &c in comp.iter() {
                            let ci = (c % gw) as i32;
                            let cj = (c / gw) as i32;
                            let hc = src[c] as i32;
                            let (mut sum, mut w_sum) = (0.0f32, 0.0f32);
                            let mut floor = b_min_street as f32;
                            for &(dx, dy) in &dirs {
                                let nk = (cj + dy) as usize * gw + (ci + dx) as usize;
                                if in_comp[nk] == 0 && flags[nk] != FLAG_STREET {
                                    continue; // Neumann on buildings & off-street slopes
                                }
                                let old_step = (src[nk] as i32 - hc).max(0);
                                let max_step = (old_step + 1).max(3) as f32;
                                floor = floor.max(u_buf[nk] - max_step);
                                sum += u_buf[nk];
                                w_sum += 1.0;
                            }
                            if w_sum > 0.0 {
                                u_buf[c] = (sum / w_sum).max(floor).min(hc as f32);
                            }
                        }
                    }
                    // Pre-commit non-regression guard: abort if no cell dropped meaningfully or if any boundary
                    // step to an untouched adjacent FLAG_STREET cell would become a new >= 40% cliff/pothole
                    // (allowing 30% -> 40% on natural steep SF slopes, while blocking flat-road steps and dips).
                    let mut max_drop = 0i32;
                    for &c in comp.iter() {
                        let hc = src[c] as i32;
                        let new_c = (u_buf[c].round() as i32).max(b_min_street).min(hc);
                        max_drop = max_drop.max(hc - new_c);
                    }
                    let mut skip_repair = max_drop < 3;
                    if !skip_repair {
                        'check_cliff: for &c in comp.iter() {
                            let hc = src[c] as i32;
                            let new_c = (u_buf[c].round() as i32).max(b_min_street).min(hc);
                            let ci = (c % gw) as i32;
                            let cj = (c / gw) as i32;
                            for &(dx, dy) in &dirs {
                                let nk = (cj + dy) as usize * gw + (ci + dx) as usize;
                                if in_comp[nk] == 0 && flags[nk] != FLAG_STREET {
                                    continue;
                                }
                                let nb_old = src[nk] as i32;
                                let nb_new = if in_comp[nk] != 0 {
                                    (u_buf[nk].round() as i32).max(b_min_street).min(nb_old)
                                } else {
                                    nb_old
                                };
                                let old_step = nb_old - hc;
                                let new_step = nb_new - new_c;
                                if new_step >= 4 && new_step >= old_step + 2 {
                                    skip_repair = true;
                                    break 'check_cliff;
                                }
                            }
                        }
                    }
                    if !skip_repair {
                        for &c in comp.iter() {
                            let solved = (u_buf[c].round() as i32).max(b_min_street).min(src[c] as i32);
                            let new_g = solved.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
                            if new_g < p.ground[c] {
                                let lowered = p.ground[c] as i32 - new_g as i32;
                                p.ground[c] = new_g;
                                if lowered >= 2 && flags[c] == FLAG_LEAFY_SW {
                                    let ci = (c % gw) as i32;
                                    let cj = (c / gw) as i32;
                                    let tj_base = tj0 + cj * 2;
                                    let ti_base = ti0 + ci * 2;
                                    for dj in 0..2 {
                                        let tj = tj_base + dj;
                                        if tj < 0 || tj >= tw { continue; }
                                        for di in 0..2 {
                                            let ti = ti_base + di;
                                            if ti < 0 || ti >= tw { continue; }
                                            let tk = tj as usize * twu + ti as usize;
                                            if p.class[tk] & 7 == GRASS_HERE {
                                                p.class[tk] = (p.class[tk] & 248) | PAVEMENT;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                for &c in comp.iter() {
                    in_comp[c] = 0;
                }
            }
        }
    });
}

/// Restore sidewalks (`PAVEMENT`) along street-facing building fronts where `bake.py` flood-filled `ROAD`
/// up to the building wall for lack of a surveyed curb on a wide street (e.g. west side of 7th St at 30 7th St).
/// Preserves narrow alleys (< 9 m across) and lets surveyed `kerbs.bin` boundaries win via `restored_sidewalk`.
fn clean_sidewalks(p: &mut Pack) {
    if p.tstep <= 0 || p.tstep > 10 || p.tw < 5 || p.buildings.is_empty() || p.class.is_empty() {
        return;
    }
    const SIDEWALK_WIDE: f32 = 25.0; // 2.5 m along wide streets (>= 11.5 m road span)
    const SIDEWALK_MED: f32 = 20.0;  // 2.0 m along medium streets (9.0..11.5 m road span)
    const PAD: i32 = 28;
    let tw = p.tw;
    let tstep = p.tstep;
    let half = tstep / 2;
    let mut mark = Vec::new();
    SIDEWALK_SCRATCH.with(|cell| {
    let mut orig_vec = cell.borrow_mut();
    orig_vec.clear();
    orig_vec.extend_from_slice(&p.class);
    let orig_class = orig_vec.as_slice();

    for bi in 0..p.buildings.len() {
        let b = &p.buildings[bi];
        let mut start = 0usize;
        let first = b.first;
        let count = b.count;
        for idx in 0..count {
            let a = p.verts[first + idx];
            let last = a[2] & 4 != 0 || idx + 1 == count;
            let c = if last { p.verts[first + start] } else { p.verts[first + idx + 1] };
            if last {
                start = idx + 1;
            }
            if a[2] & 2 == 0 {
                continue;
            }
            let len = p.edge_len[first + idx];
            if len < 10.0 {
                continue;
            }
            let (ax, az, cx, cz) = (a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32);
            let (dx, dz) = (cx - ax, cz - az);
            let (mx, mz) = ((ax + cx) * 0.5, (az + cz) * 0.5);
            if p.in_skybridge(bi, mx, mz, 4.0) {
                continue;
            }
            let (n1x, n1z) = (-dz / len, dx / len);
            let out1 = !p.point_inside(b, (mx + n1x * 3.0).floor() as i32, (mz + n1z * 3.0).floor() as i32);
            let out2 = !p.point_inside(b, (mx - n1x * 3.0).floor() as i32, (mz - n1z * 3.0).floor() as i32);
            if out1 == out2 {
                continue;
            }
            let (nx, nz) = if out1 { (n1x, n1z) } else { (-n1x, -n1z) };

            let min_x = ax.min(cx).floor() as i32 - PAD;
            let max_x = ax.max(cx).ceil() as i32 + PAD;
            let min_z = az.min(cz).floor() as i32 - PAD;
            let max_z = az.max(cz).ceil() as i32 + PAD;
            let i0 = ((min_x - p.tx0) / tstep).clamp(0, tw - 1);
            let i1 = ((max_x - p.tx0) / tstep).clamp(0, tw - 1);
            let j0 = ((min_z - p.tz0) / tstep).clamp(0, tw - 1);
            let j1 = ((max_z - p.tz0) / tstep).clamp(0, tw - 1);
            let len2 = len * len;

            for j in j0..=j1 {
                let sz = p.tz0 + j * tstep + half;
                let row = (j * tw) as usize;
                for i in i0..=i1 {
                    let k = row + i as usize;
                    let cls = orig_class[k];
                    if cls & 7 != ROAD || cls & 64 != 0 {
                        continue;
                    }
                    if !mark.is_empty() && (mark[k >> 6] & (1u64 << (k & 63))) != 0 {
                        continue;
                    }
                    let sx = p.tx0 + i * tstep + half;
                    let (vx0, vz0) = (sx as f32 - ax, sz as f32 - az);
                    let t = ((vx0 * dx + vz0 * dz) / len2).clamp(0.0, 1.0);
                    let (qx, qz) = (ax + dx * t, az + dz * t);
                    let (vx, vz) = (sx as f32 - qx, sz as f32 - qz);
                    if vx * nx + vz * nz < -3.0 {
                        continue;
                    }
                    let d2 = vx * vx + vz * vz;
                    if d2 > SIDEWALK_WIDE * SIDEWALK_WIDE {
                        continue;
                    }
                    if p.in_skybridge(bi, qx, qz, 4.0) {
                        continue;
                    }
                    let d = d2.sqrt();
                    let (ux, uz) = if d >= 1.0 { (vx / d, vz / d) } else { (nx, nz) };

                    // Walk outward across the street to verify this is a wide street rather than a narrow alley.
                    // Early-exit once road_end proves `d <= target` (`>= 115`, or `>= 90` when `d <= SIDEWALK_MED`).
                    let mut road_end = d.round() as i32;
                    let mut hit_edge = false;
                    let mut r = (d.ceil() as i32).max(5);
                    let stop_at = if d <= SIDEWALK_MED { 90 } else { 115 };
                    while r <= 250 {
                        let rx = (qx + ux * r as f32).floor() as i32 - p.tx0;
                        let rz = (qz + uz * r as f32).floor() as i32 - p.tz0;
                        if rx < 0 || rz < 0 {
                            hit_edge = true;
                            break;
                        }
                        let ci = rx / tstep;
                        let cj = rz / tstep;
                        if ci >= tw || cj >= tw {
                            hit_edge = true;
                            break;
                        }
                        if orig_class[(cj * tw + ci) as usize] & 7 == ROAD {
                            road_end = r;
                            if road_end >= stop_at {
                                break;
                            }
                        } else {
                            break;
                        }
                        r += 5;
                    }
                    let effective_end = if hit_edge && road_end >= 60 { road_end.max(120) } else { road_end };
                    let target = if effective_end >= 115 {
                        SIDEWALK_WIDE
                    } else if effective_end >= 90 {
                        SIDEWALK_MED
                    } else {
                        continue;
                    };
                    if d > target {
                        continue;
                    }
                    if mark.is_empty() {
                        mark.resize((tw * tw) as usize / 64 + 1, 0u64);
                    }
                    p.class[k] = (cls & CANOPY) | PAVEMENT;
                    mark[k >> 6] |= 1u64 << (k & 63);
                }
            }
        }
    }
    });
    p.restored_sidewalk = mark;
}

thread_local! {
    static DESPIKE_SCRATCH: std::cell::RefCell<(Vec<i16>, Vec<i16>, Vec<i16>)> = const {
        std::cell::RefCell::new((Vec::new(), Vec::new(), Vec::new()))
    };
}

/// Remove narrow vertical lidar spikes (rooftop light poles, masts, vents, antennas) from building roofs.
/// At L0 (`tstep == 5`, 0.5 m samples), a separable 5x5 (2.5 m) morphological opening over non-canopy roof
/// samples removes isolated pillars narrower than 2.5 m that rise more than 2.5 m above the surrounding roof,
/// while preserving flat/pitched roofs, parapets <= 2.5 m, step edges between wide buildings, standalone
/// narrow buildings, and tree canopies. At L1 (`tstep == 20`, 2 m samples), a bounded 3-cell connected
/// component filter removes 1- to 3-cell spikes (poles straddling a 2 m grid line) without flattening
/// narrow rowhouses.
fn despike_roofs(top: &mut [i16], class: &[u8], tw: usize, tstep: i32) {
    const THRESH: i32 = 25; // 2.5 m in 10 cm cells
    if tstep == 5 && tw >= 5 {
        let n = tw * tw;
        // Pre-mask roof values once so horizontal and row-major vertical 5-tap filters are branchless and cache-friendly.
        // Reuse thread-local buffers so streaming L0 tiles do not allocate ~1.1 MB per load.
        DESPIKE_SCRATCH.with(|cell| {
        let mut guard = cell.borrow_mut();
        let (buf_a, buf_b, opened_row) = &mut *guard;
        if buf_a.len() < n { buf_a.resize(n, i16::MAX); }
        if buf_b.len() < n { buf_b.resize(n, i16::MAX); }
        if opened_row.len() < tw { opened_row.resize(tw, i16::MIN); }
        let buf_a = &mut buf_a[..n];
        let buf_b = &mut buf_b[..n];
        let opened_row = &mut opened_row[..tw];
        for j in 0..tw {
            let row = j * tw;
            // Masked row values in-place into buf_b, then 5-tap horizontal min into buf_a.
            let src_top = &top[row..row + tw];
            let src_cls = &class[row..row + tw];
            let masked = &mut buf_b[row..row + tw];
            for i in 0..tw {
                let t = src_top[i];
                masked[i] = if t != NONE && src_cls[i] & CANOPY == 0 { t } else { i16::MAX };
            }
            let dst = &mut buf_a[row..row + tw];
            dst[0] = masked[0].min(masked[1]).min(masked[2]);
            dst[1] = dst[0].min(masked[3]);
            for i in 2..tw - 2 {
                dst[i] = masked[i - 2].min(masked[i - 1]).min(masked[i]).min(masked[i + 1]).min(masked[i + 2]);
            }
            dst[tw - 2] = masked[tw - 4].min(masked[tw - 3]).min(masked[tw - 2]).min(masked[tw - 1]);
            dst[tw - 1] = masked[tw - 3].min(masked[tw - 2]).min(masked[tw - 1]);
        }
        // Vertical 5-tap min (row-major for L1 cache locality) into buf_b, masking non-roof cells to i16::MIN for dilation.
        for j in 0..tw {
            let row = j * tw;
            let y0 = j.saturating_sub(2);
            let y1 = (j + 2).min(tw - 1);
            buf_b[row..row + tw].copy_from_slice(&buf_a[y0 * tw..y0 * tw + tw]);
            for y in (y0 + 1)..=y1 {
                let src = &buf_a[y * tw..y * tw + tw];
                let dst = &mut buf_b[row..row + tw];
                for i in 0..tw {
                    dst[i] = dst[i].min(src[i]);
                }
            }
            let src_top = &top[row..row + tw];
            let src_cls = &class[row..row + tw];
            let dst = &mut buf_b[row..row + tw];
            for i in 0..tw {
                if src_top[i] == NONE || src_cls[i] & CANOPY != 0 || dst[i] == i16::MAX {
                    dst[i] = i16::MIN;
                }
            }
        }
        // Horizontal 5-tap max from buf_b into buf_a.
        for j in 0..tw {
            let row = j * tw;
            let src = &buf_b[row..row + tw];
            let dst = &mut buf_a[row..row + tw];
            dst[0] = src[0].max(src[1]).max(src[2]);
            dst[1] = dst[0].max(src[3]);
            for i in 2..tw - 2 {
                dst[i] = src[i - 2].max(src[i - 1]).max(src[i]).max(src[i + 1]).max(src[i + 2]);
            }
            dst[tw - 2] = src[tw - 4].max(src[tw - 3]).max(src[tw - 2]).max(src[tw - 1]);
            dst[tw - 1] = src[tw - 3].max(src[tw - 2]).max(src[tw - 1]);
        }
        // Vertical 5-tap max (row-major) into a single row scratch, then clamp spikes in `top`.
        for j in 0..tw {
            let row = j * tw;
            let y0 = j.saturating_sub(2);
            let y1 = (j + 2).min(tw - 1);
            opened_row.copy_from_slice(&buf_a[y0 * tw..y0 * tw + tw]);
            for y in (y0 + 1)..=y1 {
                let src = &buf_a[y * tw..y * tw + tw];
                for i in 0..tw {
                    opened_row[i] = opened_row[i].max(src[i]);
                }
            }
            let dst_top = &mut top[row..row + tw];
            let src_cls = &class[row..row + tw];
            for i in 0..tw {
                let t = dst_top[i];
                let opened = opened_row[i];
                if t != NONE && src_cls[i] & CANOPY == 0 && opened != i16::MIN && t as i32 - opened as i32 > THRESH {
                    dst_top[i] = opened;
                }
            }
        }
        });
    } else if tstep == 20 && tw >= 3 {
        let is_built = |t: &[i16], i: usize| t[i] != NONE && class[i] & BUILT != 0;
        let tw_i = tw as isize;
        let mut comp = [(0isize, 0isize); 4];
        for j in 0..tw_i {
            for i in 0..tw_i {
                let idx = (j * tw_i + i) as usize;
                if !is_built(top, idx) { continue; }
                let t0 = top[idx] as i32;
                let mut lo = t0;
                for (dy, dx) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
                    let (ny, nx) = (j + dy, i + dx);
                    if ny >= 0 && ny < tw_i && nx >= 0 && nx < tw_i {
                        let nk = (ny * tw_i + nx) as usize;
                        if is_built(top, nk) { lo = lo.min(top[nk] as i32); }
                    }
                }
                if t0 - lo <= THRESH { continue; }
                comp[0] = (j, i);
                let (mut len, mut head, mut too_big) = (1usize, 0usize, false);
                while head < len && !too_big {
                    let (y, x) = comp[head];
                    head += 1;
                    for dy in -1..=1 {
                        for dx in -1..=1 {
                            if dy == 0 && dx == 0 { continue; }
                            let (ny, nx) = (y + dy, x + dx);
                            if ny < 0 || ny >= tw_i || nx < 0 || nx >= tw_i { continue; }
                            let nk = (ny * tw_i + nx) as usize;
                            if !is_built(top, nk) || top[nk] as i32 <= t0 - THRESH { continue; }
                            if comp[..len].contains(&(ny, nx)) { continue; }
                            if len == 3 { too_big = true; break; }
                            comp[len] = (ny, nx);
                            len += 1;
                        }
                        if too_big { break; }
                    }
                }
                if too_big { continue; }
                let mut comp_min = i32::MAX;
                let mut ring_max = i32::MIN;
                let mut ring = [(0isize, 0isize); 24];
                let mut ring_cnt = 0usize;
                for &(y, x) in &comp[..len] {
                    comp_min = comp_min.min(top[(y * tw_i + x) as usize] as i32);
                    for dy in -1..=1 {
                        for dx in -1..=1 {
                            let (ny, nx) = (y + dy, x + dx);
                            if ny < 0 || ny >= tw_i || nx < 0 || nx >= tw_i { continue; }
                            if comp[..len].contains(&(ny, nx)) || ring[..ring_cnt].contains(&(ny, nx)) { continue; }
                            let nk = (ny * tw_i + nx) as usize;
                            if is_built(top, nk) {
                                ring_max = ring_max.max(top[nk] as i32);
                                if ring_cnt < ring.len() {
                                    ring[ring_cnt] = (ny, nx);
                                    ring_cnt += 1;
                                }
                            }
                        }
                    }
                }
                if ring_cnt >= 3 && comp_min > ring_max + THRESH {
                    for &(y, x) in &comp[..len] {
                        top[(y * tw_i + x) as usize] = ring_max as i16;
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct CanopyScratch {
    visited: Vec<u8>,
    queue: Vec<u32>,
    canopy_cells: Vec<u32>,
    large_data: Vec<u32>,
    large_ranges: Vec<(usize, usize)>,
    updates: Vec<(usize, Option<i16>)>,
}

thread_local! {
    static CANOPY_SCRATCH: std::cell::RefCell<CanopyScratch> = std::cell::RefCell::new(CanopyScratch::default());
}

#[inline(always)]
fn sort_small_i16(s: &mut [i16]) {
    for i in 1..s.len() {
        let x = s[i];
        let mut j = i;
        while j > 0 && s[j - 1] > x {
            s[j] = s[j - 1];
            j -= 1;
        }
        s[j] = x;
    }
}

/// Optimal 19-comparator branchless median-of-9 network (Paeth), exact for all `[i16; 9]`.
#[inline(always)]
fn median9(mut v: [i16; 9]) -> i16 {
    macro_rules! sw {
        ($a:expr, $b:expr) => {
            let x = v[$a];
            let y = v[$b];
            v[$a] = x.min(y);
            v[$b] = x.max(y);
        };
    }
    sw!(1, 2); sw!(4, 5); sw!(7, 8);
    sw!(0, 1); sw!(3, 4); sw!(6, 7);
    sw!(1, 2); sw!(4, 5); sw!(7, 8);
    sw!(0, 3); sw!(5, 8); sw!(4, 7);
    sw!(3, 6); sw!(1, 4); sw!(2, 5);
    sw!(4, 7); sw!(2, 4); sw!(4, 6);
    sw!(2, 4);
    v[4]
}

/// Clean L0 (`tstep == 5`, 0.5 m) sidewalk canopy stubs, building-wall lidar spillover spikes,
/// and phantom trunks that stole a street tree's real trunk.
/// - Drops tiny isolated canopy stubs (`<= 6` 4-connected cells, `<= 1.5 m^2`) that rise `>= 1.8 m`
///   above ground or sit on street/pavement/road, while keeping low yard bushes (`< 1.8 m`).
/// - Despikes narrow canopy cells jumping `> 4.5 m` above their 5x5 canopy neighborhood.
/// - Drops phantom trunks whose recorded height no longer matches the cleaned canopy, and restores
///   a grounded trunk at the crown peak of any large tree (`>= 9` cells, `>= 2.8 m` tall) left trunkless.
fn clean_canopy(p: &mut Pack, raw_class: &[u8]) {
    if p.tstep != 5 || p.tw < 5 {
        return;
    }
    let tw = p.tw as usize;
    let n = tw * tw;
    let palms: Vec<(i32, i32)> = p.trunks.iter().filter(|t| t[3] & (TRUNK_PALM | TRUNK_PLANTED) == TRUNK_PALM).map(|t| (t[0], t[1])).collect();
    let near_tagged_palm = |p: &Pack, i: usize, j: usize| -> bool {
        if palms.is_empty() {
            return false;
        }
        let x = p.tx0 + i as i32 * p.tstep + 2;
        let z = p.tz0 + j as i32 * p.tstep + 2;
        palms.iter().any(|&(px, pz)| (x - px).abs() <= 25 && (z - pz).abs() <= 25)
    };
    // Keep planted crowns out of the survey flood, despiking, and measured
    // trunk support. They cannot connect or rescue neighbouring lidar noise.
    let is_survey = |p: &Pack, k: usize| {
        p.top[k] != NONE && p.class[k] & CANOPY != 0 && matches!(p.class[k] & 7, ROAD | PAVEMENT | GRASS_HERE)
            && raw_class[k] & PLANTED_CROWN != PLANTED_CROWN
    };
    let cell_ground = |p: &Pack, i: usize, j: usize| -> i32 {
        let x = p.tx0 + i as i32 * p.tstep + 2;
        let z = p.tz0 + j as i32 * p.tstep + 2;
        p.ground(x, z)
    };
    let pack_xy = |x: usize, y: usize| ((y as u32) << 16) | (x as u32);
    let unpack_xy = |pk: u32| ((pk & 0xffff) as usize, (pk >> 16) as usize);

    // Pass 1: connected components of canopy cells; drop tiny tall/street stubs and record real crowns.
    // Pack (cx, cy) into u32 (tw <= 8192) to avoid wasm32 integer division/modulo inside BFS and Pass 2.
    CANOPY_SCRATCH.with(|cell| {
    let mut sc = cell.borrow_mut();
    if sc.visited.len() < n { sc.visited.resize(n, 0); }
    sc.visited[..n].fill(0);
    sc.queue.clear();
    sc.canopy_cells.clear();
    sc.large_data.clear();
    sc.large_ranges.clear();
    sc.updates.clear();
    let CanopyScratch { visited, queue, canopy_cells, large_data, large_ranges, updates } = &mut *sc;
    let visited = &mut visited[..n];
    for j in 0..tw {
        let row = j * tw;
        for i in 0..tw {
            let start = row + i;
            if visited[start] != 0 || !is_survey(p, start) {
                continue;
            }
            visited[start] = 1;
            queue.clear();
            queue.push(pack_xy(i, j));
            let mut head = 0usize;
            while head < queue.len() {
                let (cx, cy) = unpack_xy(queue[head]);
                let k = cy * tw + cx;
                head += 1;
                if cx > 0 {
                    let nk = k - 1;
                    if visited[nk] == 0 && is_survey(p, nk) {
                        visited[nk] = 1;
                        queue.push(pack_xy(cx - 1, cy));
                    }
                }
                if cx + 1 < tw {
                    let nk = k + 1;
                    if visited[nk] == 0 && is_survey(p, nk) {
                        visited[nk] = 1;
                        queue.push(pack_xy(cx + 1, cy));
                    }
                }
                if cy > 0 {
                    let nk = k - tw;
                    if visited[nk] == 0 && is_survey(p, nk) {
                        visited[nk] = 1;
                        queue.push(pack_xy(cx, cy - 1));
                    }
                }
                if cy + 1 < tw {
                    let nk = k + tw;
                    if visited[nk] == 0 && is_survey(p, nk) {
                        visited[nk] = 1;
                        queue.push(pack_xy(cx, cy + 1));
                    }
                }
            }
            if queue.len() <= 6 {
                let mut max_tall = i32::MIN;
                let mut on_street = false;
                let mut by_palm = false;
                for &pk in queue.iter() {
                    let (cx, cy) = unpack_xy(pk);
                    let k = cy * tw + cx;
                    let tall = p.top[k] as i32 - cell_ground(p, cx, cy);
                    max_tall = max_tall.max(tall);
                    if matches!(p.class[k] & 7, ROAD | PAVEMENT) {
                        on_street = true;
                    }
                    if near_tagged_palm(p, cx, cy) {
                        by_palm = true;
                    }
                }
                if !by_palm && (max_tall >= 18 || on_street) {
                    for &pk in queue.iter() {
                        let (cx, cy) = unpack_xy(pk);
                        let k = cy * tw + cx;
                        p.class[k] &= !CANOPY;
                        p.top[k] = NONE;
                    }
                } else {
                    canopy_cells.extend_from_slice(queue);
                }
            } else {
                canopy_cells.extend_from_slice(queue);
                if queue.len() >= 9 {
                    let off = large_data.len();
                    large_data.extend_from_slice(queue);
                    large_ranges.push((off, queue.len()));
                }
            }
        }
    }

    // Pass 2: despike narrow canopy height spikes (> 4.5 m above 5x5 canopy neighbors with < 6 peers).
    // Scans only surviving real-canopy cells and defers writes so neighbors always read the Pass-1 snapshot without cloning 850 KB.
    // Stop scanning a cell's 5x5 window as soon as peers reaches 6 (the cell is never modified once peers >= 6).
    for &pk in canopy_cells.iter() {
        let (i, j) = unpack_xy(pk);
        if near_tagged_palm(p, i, j) {
            continue;
        }
        let k = j * tw + i;
        let t0 = p.top[k] as i32;
        let peer_min = t0 - 45;
        let mut peers = 0usize;
        let mut lower = [0i16; 25];
        let mut lower_n = 0usize;
        let x0 = i.saturating_sub(2);
        let x1 = (i + 2).min(tw - 1);
        'win: for ny in j.saturating_sub(2)..=(j + 2).min(tw - 1) {
            let row = ny * tw;
            for nx in x0..=x1 {
                let nk = row + nx;
                let tv = p.top[nk];
                if !is_survey(p, nk) {
                    continue;
                }
                if (tv as i32) >= peer_min {
                    peers += 1;
                    if peers >= 6 {
                        break 'win;
                    }
                } else if lower_n < lower.len() {
                    lower[lower_n] = tv;
                    lower_n += 1;
                }
            }
        }
        if peers < 6 {
            if lower_n >= 3 {
                sort_small_i16(&mut lower[..lower_n]);
                updates.push((k, Some(lower[lower_n / 2])));
            } else if t0 - cell_ground(p, i, j) > 60 {
                updates.push((k, None));
            }
        }
    }
    for &(k, next) in updates.iter() {
        match next {
            Some(v) => p.top[k] = v,
            None => {
                p.class[k] &= !CANOPY;
                p.top[k] = NONE;
            }
        }
    }

    // Pass 3: drop phantom trunks disconnected from cleaned canopy, and restore trunks for large crowns.
    let mut kept_trunks: Vec<[i32; 4]> = Vec::with_capacity(p.trunks.len());
    for &tr in &p.trunks {
        let ci = (tr[0] - p.tx0).div_euclid(p.tstep);
        let cj = (tr[1] - p.tz0).div_euclid(p.tstep);
        if ci < 0 || ci >= p.tw || cj < 0 || cj >= p.tw {
            kept_trunks.push(tr);
            continue;
        }
        let (ci, cj) = (ci as usize, cj as usize);
        // Yard returns by themselves may be parts of roofs. Count them only as
        // support for an explicit planting. A nearby species match is insufficient.
        let supports = |k: usize| {
            if tr[3] & TRUNK_PLANTED == 0 {
                return is_survey(p, k);
            }
            p.top[k] != NONE && p.class[k] & CANOPY != 0
                && matches!(p.class[k] & 7, ROAD | PAVEMENT | GRASS_HERE | YARD)
        };
        let need_canopy = if tr[3] & TRUNK_PALM != 0 { 1 } else { 4 };
        let mut near_canopy = 0usize;
        'near: for ny in cj.saturating_sub(3)..=(cj + 3).min(tw - 1) {
            let row = ny * tw;
            for nx in ci.saturating_sub(3)..=(ci + 3).min(tw - 1) {
                let nk = row + nx;
                if supports(nk) {
                    near_canopy += 1;
                    if near_canopy >= need_canopy {
                        break 'near;
                    }
                }
            }
        }
        if near_canopy < need_canopy {
            continue;
        }
        let mut max_top = i32::MIN;
        for ny in cj.saturating_sub(5)..=(cj + 5).min(tw - 1) {
            let row = ny * tw;
            for nx in ci.saturating_sub(5)..=(ci + 5).min(tw - 1) {
                let nk = row + nx;
                if supports(nk) {
                    max_top = max_top.max(p.top[nk] as i32);
                }
            }
        }
        if tr[2] > max_top + if tr[3] & TRUNK_PALM != 0 { 45 } else { 30 } {
            continue;
        }
        kept_trunks.push(tr);
    }

    for &(off, len) in large_ranges.iter() {
        let comp = &large_data[off..off + len];
        let mut live = 0usize;
        let mut best_pk = u32::MAX;
        let mut best_tall = i32::MIN;
        for &pk in comp {
            let (cx, cy) = unpack_xy(pk);
            let k = cy * tw + cx;
            if !is_survey(p, k) {
                continue;
            }
            live += 1;
            if p.class[k] & 7 == ROAD {
                continue;
            }
            let tall = p.top[k] as i32 - cell_ground(p, cx, cy);
            if tall > best_tall {
                best_tall = tall;
                best_pk = pk;
            }
        }
        if live < 9 || best_pk == u32::MAX || best_tall < 28 {
            continue;
        }
        let (bx, by) = unpack_xy(best_pk);
        let px = p.tx0 + bx as i32 * p.tstep + 2;
        let pz = p.tz0 + by as i32 * p.tstep + 2;
        let has_trunk = kept_trunks.iter().any(|tr| {
            let dx = tr[0] - px;
            let dz = tr[1] - pz;
            dx * dx + dz * dz <= 45 * 45
        });
        if !has_trunk {
            kept_trunks.push([px, pz, p.top[by * tw + bx] as i32, 1 + i32::from(best_tall > 90)]);
        }
    }
    p.trunks = kept_trunks;
    });
}

/// What a building's photographs say of it as evidence (bay/facade_evidence.py, written by bay/evidence_tile.py), in
/// the 16 bits over its trim's kind: bit 16, its wall's kind (`r[2]`) is measured; bits 17 to 23, the glass share of
/// its upper walls in hundredths, present when bit 24 is set. A building no photograph spoke for has none of them.
struct Evidence {
    wall: bool,
    glass: Option<f32>,
}

impl Evidence {
    fn of(trim: i32) -> Evidence {
        let bits = trim as u32 >> 16;
        Evidence { wall: bits & 1 == 1, glass: (bits >> 8 & 1 == 1).then(|| (bits >> 1 & 127).min(100) as f32 / 100.0) }
    }
}

/// The hues Style C draws softer (kinds.rs `colour`, 24 round the wheel, 15 degrees apiece): lemon through yellow-green
/// and green to mint (4 to 11: 60 to 165 degrees) and lavender (17 to 19: 255 to 285 degrees). At the mid tone
/// (sRGB before light) these come out lemon (171, 171, 77 at hue 4, the acid yellow the first frames showed), lime
/// (148, 171, 77 at 5), lawn green (77, 171, 77 at 8) and grape (124, 77, 171 at 18); at the soft one (tone 2) they
/// are (171, 171, 106), (157, 171, 113), (134, 171, 134) and (151, 130, 171): butter, sage, mint and lilac, as the
/// plates paint them. Every other hue, gold (3, 171, 148, 77 at mid) and orange and coral, cyan and blue and pink,
/// stays at mid.
fn style_c_loud(hue: u8) -> bool {
    matches!(hue, 4..=11 | 17..=19)
}

/// Style C's roofs: a deck colour and the lighter step its edge takes (the lip, `style_c_deck`, and the roofline trim,
/// `style_c_cap`), one pair per building. Seven of the twelve are mid greys and five are warm (sand, tan, terracotta,
/// brown, red-brown), about the mix the roofs and copings in day plates C-00 and DR-02 show. A flat top under a high
/// sun displays about half again over its palette value, so the decks are the dusty tones; the deep ones drew tomato
/// red beside the plates' soft terracotta. The lip is always lighter than its deck, as the plates' copings are.
const STYLE_C_ROOFS: [(u8, u8); 12] = [
    (grey(8), grey(7)),
    (grey(10), grey(7)),
    (grey(10), grey(8)),
    (colour(3, 8), colour(3, 7)), // sand
    (grey(9), grey(7)),
    (colour(1, 8), colour(1, 7)), // terracotta
    (grey(10), grey(8)),
    (colour(2, 8), colour(2, 7)), // tan
    (grey(9), grey(7)),
    (colour(2, 9), colour(2, 8)), // brown
    (grey(10), grey(7)),
    (colour(1, 9), colour(1, 8)), // red-brown
];

/// The pair of `STYLE_C_ROOFS` a building's key draws.
#[inline]
fn style_c_roof(key: u32) -> (u8, u8) {
    STYLE_C_ROOFS[(hash(key as i32, 0, 0x2007_70e5) % STYLE_C_ROOFS.len() as u32) as usize]
}

/// The colour a roof is drawn in. The bake's roof tints are aerial greys (colour bytes 1 to 11, sRGB 0.86 to 0.29,
/// most of them light: tar and gravel read light from above) plus sky-cast cyan, teal and lilac orthophoto tints
/// (`16..=255` on membrane/metal pier sheds, #1159); a flat roof under a high sun comes out near-white or iridescently
/// mottled (#1101, #1159). Under Style C every non-dark roof tint takes its building's own clean tone (`style_c_roof`),
/// so each roof reads as one sunlit surface and neighbouring roofs can be told apart. Dark charcoal greys (`12..=15`)
/// and the material's own colour (`OWN`) are left (living green roofs branch to `GRASS` before this call). Style off
/// returns the tint as it is, without asking for the key.
#[inline]
fn roof_tint(tint: u8, key: impl FnOnce() -> u32) -> u8 {
    if is_style_c() && style_c_retoned(tint) { style_c_roof(key()).0 } else { tint }
}

/// Whether Style C gives a baked roof tint its building's own tone: every tint but the dark charcoal greys (`12..=15`)
/// and the material's own colour (`OWN`).
#[inline]
fn style_c_retoned(tint: u8) -> bool {
    tint != OWN && !(12..=15).contains(&tint)
}

/// How far in from the wall's face Style C's roof lip reaches, in cells (40 cm).
const STYLE_C_LIP: f32 = 4.0;

/// A building's deck cell under Style C: the lip (the outer `STYLE_C_LIP` of a re-toned roof, a cell and a half of a
/// coarse one) takes the lighter step of the tone, and the rest the deck's. `far` is the cell's distance in from the
/// wall's face. Boxes coarser than 40 cm have no lip: it would be a broad band.
#[inline]
fn style_c_deck(tint: u8, b: &Building, far: f32, size: i32) -> u8 {
    if is_style_c() && style_c_retoned(tint) && size <= 4 && far < STYLE_C_LIP.max(1.5 * size as f32) {
        style_c_roof(style_c_key(b)).1
    } else {
        roof_tint(tint, || style_c_key(b))
    }
}

/// Style C foliage tint (#1159): baked aerial foliage tints are often dusty (`t8`/`t9`, S ~ 0.26) or pastel mint
/// (`t2`, S ~ 0.22) and drift from olive-brown (hue 4) to teal-grey (hue 10). Under Style C, remap leaves into clean,
/// saturated leaf greens (hues 6..=8, tones 5/6 — matching W-01 and C-03 plates) with sunlit upper crowns (`t5`) and
/// deeper shaded undersides (`t6`). Style off returns the tint unchanged.
#[inline]
fn foliage_tint(tint: u8, lower: bool) -> u8 {
    if !is_style_c() {
        return tint;
    }
    if tint < 16 {
        return colour(7, if lower { 6 } else { 5 });
    }
    let raw_hue = (tint - 16) / 10;
    let raw_tone = (tint - 16) % 10;
    // Plates W-01 / C-02 / C-03 sit in H = 85..107 deg (hues 6 and 7); avoid neon-emerald hue 8 (120 deg).
    let hue = if raw_hue <= 6 { 6 } else { 7 };
    let tone = if raw_tone == 6 || (lower && matches!(raw_tone, 5 | 8 | 9)) { 6 } else { 5 };
    colour(hue, tone)
}

/// Style C lawn/grass tint (#1159): replaces muted default grass (`OWN`) with saturated lush green (`colour(6, 5)`),
/// and remaps living-roof aerial tints through `foliage_tint`. Style off returns `tint` unchanged.
#[inline]
fn grass_tint(tint: u8) -> u8 {
    if !is_style_c() {
        return tint;
    }
    if tint >= 16 { foliage_tint(tint, false) } else { colour(6, 5) }
}

/// Style C's roofline cap (#1101): the top course of a cornice or eave trim stands out past the wall, and where it was
/// paper white (the material's own, a pale grey or a palest hue) it drew a broken white line round every dark deck.
/// There it takes the lighter step of the building's roof tone. `dy` is the cell's height from the roof; only the top
/// course changes, and the wall face under it never does.
#[inline]
fn style_c_cap(k: Kind, b: &Building, dy: i32, size: i32) -> Kind {
    if !is_style_c() || dy <= -size {
        return k;
    }
    let c = (k >> 8) as u8;
    let paper = c <= grey(4) || (c >= 16 && (c - 16) % 10 == 0);
    if paper { kind(material(k), style_c_roof(style_c_key(b)).1) } else { k }
}

/// Whether a wall's colour is a pale painted tone, which Style C makes more vivid (`style_c_boost`).
fn style_c_pale(k: Kind) -> bool {
    let c = (k >> 8) as u8;
    material(k) == PLASTER && c >= 16 && matches!((c - 16) % 10, 0 | 1 | 2 | 7)
}

/// The hues and tones the bake's guess gives a plaster wall nothing is known of (bay/bake.py, `hue = [...][seed % 12]`
/// and `tone = [...][(seed >> 8) % 9]`): 8,155 of 8,232 plaster buildings on the 40 densest tiles (#1060). page/far.ts
/// reads both lists to know the same guess on a far face (`farStyleCWall`), and test/style-c-walls.mjs holds all three
/// copies equal.
const STYLE_C_GUESS_HUES: [u8; 12] = [3, 3, 4, 2, 4, 3, 16, 14, 9, 22, 1, 5];
const STYLE_C_GUESS_TONES: [u8; 9] = [0, 0, 7, 0, 1, 7, 0, 7, 1];

/// Whether a wall's kind is one the bake's guess gives (a guessed hue in a guessed tone, on plaster). A surveyed,
/// photographed or landmark wall that happens to be one of these is told apart where its building is known
/// (`read_bay1`: photographs as evidence or painted cells); a coarse pack's sample has only its kind.
fn style_c_guessed(k: Kind) -> bool {
    let c = (k >> 8) as u8;
    material(k) == PLASTER && c >= 16 && STYLE_C_GUESS_HUES.contains(&((c - 16) / 10)) && STYLE_C_GUESS_TONES.contains(&((c - 16) % 10))
}

/// Hues no day plate paints a wall in (#1103): lemon and lime (4, 5: 60 and 75 degrees), azure to indigo (15, 16: 225
/// and 240) and lavender to magenta (17 to 22: 255 to 330). A guessed wall is never drawn in one, nor nudged into one.
#[inline]
fn style_c_off_plate(hue: u8) -> bool {
    matches!(hue, 4 | 5 | 15..=22)
}

/// The hue a guessed wall is drawn in (#1103). The hues of the bake's guess that no plate paints
/// move onto the plates: royal blue (16) to aqua (12; bay blue 14 drew at 230 degrees under a blue sky), magenta (22, and 20 and 21) and lime (5) to strawberry pink
/// (23), lemon (4) to cerulean (13); and the dusty pale third of the gold guesses (hue 3 in tone 7) to coral (1). The
/// bake gives hue 3 to three of its twelve slots and lemon to two (`STYLE_C_GUESS_HUES`), so before this every other
/// guessed wall was gold or orange, and a street of guesses read as one amber (hill-day-car, Wave 7A-1). Now no hue
/// holds more than two slots' worth (a sixth of the guesses): gold, coral, cerulean and pink a sixth each, aqua, bay blue,
/// orange and green a twelfth. Every other hue is its own. The far (page/far.ts `FAR_STYLE_C_WALL_BYTES`) follows by
/// slot, which it knows, and not by tone, which it does not: its gold slots stay gold for the coral third.
#[inline]
fn style_c_in_family(hue: u8, tone: u8) -> u8 {
    match (hue, tone) {
        (16, _) => 12,
        (20..=22 | 5, _) => 23,
        (4, _) => 13,
        (3, 7) => 1,
        (h, _) => h,
    }
}

/// Style C (#1057, #1103): a plaster wall is made more vivid. A pale painted tone (kinds.rs tones 0, 1, 2 and 7: cream,
/// pastel, soft, dusty pale) becomes the mid one (3), or the soft one (2) in a loud hue (`style_c_loud`); the page
/// draws both of those on plaster at the cream's value (march.ts `styleCWall`, far.ts `farStyleCWall`), so a wall gains
/// colour without going darker. A `guessed` wall (the bake's guess, nothing known of it) also moves onto the plates'
/// hues and is spread over them (`style_c_in_family`); any other wall keeps its hue exactly. Mid, vivid, deep, dark and dusty tones
/// are left. Greys and white (a fifth of the guess: the plates' few neutral fronts), a material's own colour and every
/// other material are returned as they are. It reads only the kind and the flag, and it is its own fixed point.
fn style_c_wall(k: Kind, guessed: bool) -> Kind {
    if !style_c_pale(k) {
        return k;
    }
    let (own, tone) = (((k >> 8) as u8 - 16) / 10, ((k >> 8) as u8 - 16) % 10);
    let hue = if guessed { style_c_in_family(own, tone) } else { own };
    kind(PLASTER, colour(hue, if style_c_loud(hue) { 2 } else { 3 }))
}

/// Style C on a wall known only by its kind (a coarse pack's sample, `read_bay1` and `read_bayc`): a kind the bake's
/// guess gives is taken as a guess (`style_c_guessed`), as `read_bay1` takes a building's when nothing else is known
/// of it, so a building is one colour near and far.
fn style_c_boost(k: Kind) -> Kind {
    style_c_wall(k, style_c_guessed(k))
}

/// How near two buildings' outlines (their boxes, in cells) are to be neighbours that must not share a hue: 1 m, so
/// a party wall and a gap down the side both count.
const STYLE_C_NEAR: i32 = 10;
/// The side of a square the neighbour search buckets buildings into, in cells (25.6 m).
const STYLE_C_BUCKET: i32 = 256;
/// How many times the neighbours settle (`style_c_settle`): a building's hue depends on nothing further than this
/// many buildings away.
const STYLE_C_ROUNDS: usize = 3;
/// How far round the 24 hues a building may be nudged from its own (`style_c_settle`).
const STYLE_C_REACH: i32 = 2;

/// A building's own number for Style C's nudge, made only of what both packs of a seam read the same: its outline's
/// box in world cells and its city number's byte. A pack's order or its other buildings never enter it.
fn style_c_key(b: &Building) -> u32 {
    hash(b.low[0] ^ b.high[1].rotate_left(16), b.low[1] ^ b.high[0].rotate_left(16), b.seed ^ 0x1057_c0de)
}

/// The hue each building ends with: its own, or one or two steps round the wheel from it when a neighbour has the
/// same (the owner's rule of 2026-12-09: a street keeps its own colours and no two neighbours share a hue).
///
/// `own` is each building's hue before; `near` lists each one's neighbours. A building that shares its current hue
/// with a neighbour that outranks it (a greater key) takes the first hue of its own, then of its one-step and two-step
/// neighbours (the way is toward orange for gold and toward teal for blue, as the plates do) that no neighbour has.
/// All buildings move at once, three times, so a building's hue depends only on buildings within `STYLE_C_ROUNDS` of
/// it: the same in every pack that holds that many around it, wherever the pack's edge falls. A building is never
/// further than `STYLE_C_REACH` steps from its own hue, never moved into a hue no plate paints (`style_c_off_plate`),
/// and a `fixed` one (a surveyed, photographed or landmark wall, #1103) keeps its own and only counts as a neighbour.
fn style_c_settle(own: &[u8], keys: &[u32], lows: &[[i32; 2]], near: &[Vec<u32>], fixed: &[bool]) -> Vec<u8> {
    let rank = |j: usize| (keys[j], lows[j]);
    let mut hue = own.to_vec();
    for _ in 0..STYLE_C_ROUNDS {
        let was = hue.clone();
        for j in 0..own.len() {
            let around = || near[j].iter().map(|&q| q as usize);
            // A same-hue neighbour that is fixed (it never moves) is a conflict whatever its rank; between two that may
            // move, the one that outranks keeps the hue.
            if fixed[j] || !around().any(|q| was[q] == was[j] && (fixed[q] || rank(q) > rank(j))) {
                continue;
            }
            let h0 = i32::from(own[j]);
            let down = (3..=16).contains(&h0) || keys[j] >> 8 & 1 == 1;
            let steps: [i32; 5] = if down { [0, -1, 1, -2, 2] } else { [0, 1, -1, 2, -2] };
            let free = steps.iter().filter(|s| s.abs() <= STYLE_C_REACH).map(|s| (h0 + s).rem_euclid(24) as u8).find(|&h| {
                !style_c_off_plate(h) && !around().any(|q| was[q] == h)
            });
            if let Some(h) = free {
                hue[j] = h;
            }
        }
    }
    hue
}

/// Style C (#1057): where buildings that touch (or stand within a metre of) one another share a hue, all but one of
/// them are nudged round the wheel (`style_c_settle`), and a trim that matches its wall's new colour goes white. Only a
/// `guessed` wall moves (the bake's guess, `style_c_wall`), taking the tone its new hue is drawn at; a surveyed,
/// photographed or landmark wall keeps its hue exactly and counts as a neighbour (#1103). Only plaster walls with a
/// hue take part; greys, white, own colours and other materials neither move nor count.
fn style_c_nudge(buildings: &mut [Building], guessed: &[bool]) {
    let hued = |b: &Building| material(b.wall) == PLASTER && (b.wall >> 8) as u8 >= 16;
    let open: Vec<usize> = (0..buildings.len()).filter(|&i| hued(&buildings[i])).collect();
    if open.len() < 2 {
        return;
    }
    let bucket = |v: i32| v.div_euclid(STYLE_C_BUCKET);
    let mut buckets: std::collections::HashMap<(i32, i32), Vec<u32>> = std::collections::HashMap::new();
    for (j, &i) in open.iter().enumerate() {
        let b = &buildings[i];
        for bx in bucket(b.low[0] - STYLE_C_NEAR)..=bucket(b.high[0] + STYLE_C_NEAR) {
            for bz in bucket(b.low[1] - STYLE_C_NEAR)..=bucket(b.high[1] + STYLE_C_NEAR) {
                buckets.entry((bx, bz)).or_default().push(j as u32);
            }
        }
    }
    let mut pairs: Vec<(u32, u32)> = Vec::new();
    for list in buckets.values() {
        for (a, &p) in list.iter().enumerate() {
            let bp = &buildings[open[p as usize]];
            for &q in &list[a + 1..] {
                let bq = &buildings[open[q as usize]];
                let touch = bp.low[0] - STYLE_C_NEAR <= bq.high[0]
                    && bq.low[0] - STYLE_C_NEAR <= bp.high[0]
                    && bp.low[1] - STYLE_C_NEAR <= bq.high[1]
                    && bq.low[1] - STYLE_C_NEAR <= bp.high[1];
                if touch {
                    pairs.push((p.min(q), p.max(q)));
                }
            }
        }
    }
    pairs.sort_unstable();
    pairs.dedup();
    let mut near: Vec<Vec<u32>> = vec![Vec::new(); open.len()];
    for &(p, q) in &pairs {
        near[p as usize].push(q);
        near[q as usize].push(p);
    }
    let own: Vec<u8> = open.iter().map(|&i| ((buildings[i].wall >> 8) as u8 - 16) / 10).collect();
    let keys: Vec<u32> = open.iter().map(|&i| style_c_key(&buildings[i])).collect();
    let lows: Vec<[i32; 2]> = open.iter().map(|&i| buildings[i].low).collect();
    let fixed: Vec<bool> = open.iter().map(|&i| !guessed[i]).collect();
    let settled = style_c_settle(&own, &keys, &lows, &near, &fixed);
    for (j, &i) in open.iter().enumerate() {
        if settled[j] == own[j] {
            continue;
        }
        let b = &mut buildings[i];
        b.wall = kind(PLASTER, colour(settled[j], if style_c_loud(settled[j]) { 2 } else { 3 }));
        b.trim = style_c_trim(b.trim, b.wall);
    }
}

/// A trim that the boost would leave the colour of its wall (a pastel trim on a pastel wall of that hue) goes white,
/// as the bake's trim is: it is a trim by being lighter than its wall.
fn style_c_trim(trim: Kind, wall: Kind) -> Kind {
    if trim >> 8 != 0 && trim >> 8 == wall >> 8 { kind(material(trim), WHITE) } else { trim }
}

/// What a building's photographs (bay/facade_paint.py: a colour every 30 cm of a wall it was seen on) say its walls
/// are: the colour most of their light cells agree on. Drawn cell by cell they were a mosaic (#450), each cell keeping
/// whatever stood before the wall that day (leaves, shade, a sign, a passer-by) and the dark of windows the rules did
/// not draw. Dark cells (windows, shade) are not counted; where under three in ten of the rest agree, or there are
/// too few to say, the photographs say nothing and the building keeps the colour its bake gave it. Nor do they where
/// they agree on white: most painted walls are white by that count, cream and ochre fronts among them, a wall
/// blown out by the sun as often as a white one (North Beach), and the bake's colour (appearance.py) stands.
fn painted_colour<'a>(walls: impl Iterator<Item = &'a [u8]>) -> Option<u8> {
    // Greys from the ninth down, and each hue's deep, dark and dusty dark tones (kinds.rs `colour`).
    let dark = |v: u8| if v < 16 { v >= 9 } else { matches!((v - 16) % 10, 5 | 6 | 9) };
    let mut count = [0u32; 256];
    for cells in walls {
        for &c in cells.iter().filter(|&&c| c != 0 && !dark(c)) {
            count[c as usize] += 1;
        }
    }
    let total: u32 = count.iter().sum();
    let (best, &n) = count.iter().enumerate().max_by_key(|&(i, &n)| (n, std::cmp::Reverse(i)))?;
    (total >= 24 && n * 10 >= total * 3 && best > 2).then_some(best as u8)
}

/// A street front surveyed as a chain of bays is many short edges, and the bake (street_detail.py `facades`) gives
/// its details only to edges of 0.7 m or more. The cornice stood on the long edges and not on the short ones between
/// them: blocks with gaps, battlements along every bayed roofline (#450). An edge under 0.7 m whose nearest long
/// edges on either side both face the street with a cornice is part of that front: it takes their facing, their
/// cornice and, where both were surveyed, the mean of their eaves.
fn join_cornices(ring_verts: &mut [[i32; 3]]) {
    const SHORT: f32 = 7.0;
    const CORNICE: i32 = 2 << 24;
    const EAVE: i32 = 0xff_ff00;
    let mut start = 0;
    while start < ring_verts.len() {
        let end = (start..ring_verts.len()).find(|&i| ring_verts[i][2] & 4 != 0).unwrap_or(ring_verts.len() - 1) + 1;
        let ring = &mut ring_verts[start..end];
        let n = ring.len();
        let long: Vec<bool> = (0..n).map(|i| {
            let (a, c) = (ring[i], ring[(i + 1) % n]);
            (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt() >= SHORT
        }).collect();
        if long.iter().any(|&l| l) {
            let looks: Vec<i32> = ring.iter().map(|v| v[2]).collect();
            let corniced = |i: usize| long[i] && looks[i] & 3 == 3 && looks[i] & CORNICE != 0;
            for i in (0..n).filter(|&i| !long[i]) {
                let before = (1..n).map(|k| (i + n - k) % n).find(|&k| long[k]).unwrap();
                let after = (1..n).map(|k| (i + k) % n).find(|&k| long[k]).unwrap();
                if !(corniced(before) && corniced(after)) {
                    continue;
                }
                let mut v = looks[i] | 3 | CORNICE;
                if v & 128 == 0 && looks[before] & looks[after] & 128 != 0 {
                    let eave = |l: i32| (l >> 8) as i16 as i32;
                    v = (v & !EAVE) | 128 | ((eave(looks[before]) + eave(looks[after])) / 2 & 0xffff) << 8;
                }
                ring[i][2] = v;
            }
        }
        start = end;
    }
}

/// Propagates street-facing and open-air flags across recessed porches and faceted bay-window segments that erosion or
/// setback distance left unmarked, and ensures no standalone building outer ring is completely windowless (#60).
fn propagate_fronts(ring_verts: &mut [[i32; 3]]) {
    const FACET_MAX: f32 = 22.0; // 2.2 m (bay facets & recessed porch jogs, never 3+ m side party walls)
    let mut start = 0;
    let mut outer = true;
    while start < ring_verts.len() {
        let end = (start..ring_verts.len()).find(|&i| ring_verts[i][2] & 4 != 0).unwrap_or(ring_verts.len() - 1) + 1;
        let ring = &mut ring_verts[start..end];
        let n = ring.len();
        if n >= 3 {
            let lens: Vec<f32> = (0..n).map(|i| {
                let (a, c) = (ring[i], ring[(i + 1) % n]);
                (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt()
            }).collect();
            let orig: Vec<i32> = ring.iter().map(|v| v[2]).collect();
            // Fill short unmarked chains (<= 6 edges, <= 12 m) bounded on both sides by street-facing edges (bit 1).
            for i in 0..n {
                if orig[i] & 3 == 3 || lens[i] >= FACET_MAX {
                    continue;
                }
                let mut steps_b = 0usize;
                let mut len_sum = lens[i];
                let mut before_street = false;
                for k in 1..=6.min(n - 1) {
                    let j = (i + n - k) % n;
                    if orig[j] & 2 != 0 {
                        before_street = true;
                        break;
                    }
                    if lens[j] >= FACET_MAX {
                        break;
                    }
                    steps_b += 1;
                    len_sum += lens[j];
                }
                if !before_street {
                    continue;
                }
                let mut after_street = false;
                for k in 1..=6.min(n - 1) {
                    let j = (i + k) % n;
                    if orig[j] & 2 != 0 {
                        after_street = true;
                        break;
                    }
                    if lens[j] >= FACET_MAX || steps_b + k > 6 {
                        break;
                    }
                    len_sum += lens[j];
                }
                if after_street && len_sum <= 120.0 {
                    ring[i][2] |= 3;
                }
            }
            // Fallback: if an outer ring has zero open-air edges (erosion swallowed every face), open its longest
            // fronts (>= 2.0 m, or at least its longest edge) so the building is never a blind blank box.
            if outer && !ring.iter().any(|v| v[2] & 1 != 0) {
                let longest = lens.iter().copied().fold(0.0f32, f32::max);
                let thresh = (longest * 0.6).max(20.0).min(longest);
                for (i, &l) in lens.iter().enumerate() {
                    if l >= thresh - 0.1 {
                        ring[i][2] |= 1;
                    }
                }
            }
        }
        outer = false;
        start = end;
    }
}

/// True when a building's outer ring already traces bay windows or stepped/angled street projections, so `What::By`
/// does not glue a second synthetic bay box on top of surveyed bay geometry (#60).
fn ring_has_surveyed_bays(ring_verts: &[[i32; 3]]) -> bool {
    let end = (0..ring_verts.len()).find(|&i| ring_verts[i][2] & 4 != 0).unwrap_or(ring_verts.len().saturating_sub(1)) + 1;
    let ring = &ring_verts[..end.min(ring_verts.len())];
    let n = ring.len();
    if n < 7 {
        return false;
    }
    let mut faceted_street = 0usize;
    let mut angled_bends = 0usize;
    for i in 0..n {
        let (a, b, c) = (ring[i], ring[(i + 1) % n], ring[(i + 2) % n]);
        let (dx1, dz1) = ((b[0] - a[0]) as f32, (b[1] - a[1]) as f32);
        let len1 = (dx1 * dx1 + dz1 * dz1).sqrt();
        if a[2] & 2 != 0 && (5.0..=45.0).contains(&len1) {
            faceted_street += 1;
            let (dx2, dz2) = ((c[0] - b[0]) as f32, (c[1] - b[1]) as f32);
            let len2 = (dx2 * dx2 + dz2 * dz2).sqrt();
            if len1 > 0.5 && len2 > 0.5 {
                let cos_a = (dx1 * dx2 + dz1 * dz2) / (len1 * len2);
                if cos_a.abs() < 0.92 {
                    angled_bends += 1;
                }
            }
        }
    }
    faceted_street >= 3 || (faceted_street >= 2 && angled_bends >= 1)
}

#[derive(Default)]
struct RoofRepairScratch {
    inside: Vec<bool>,
    min_roof: Vec<i16>,
    repaired: Vec<i16>,
    filled: Vec<i16>,
    valid_pad: Vec<i16>,
    med_buf: Vec<i16>,
    closed_buf: Vec<i16>,
    b2_pad: Vec<i16>,
    b2_writes: Vec<(usize, usize, i16)>,
    b3_writes: Vec<(usize, i16)>,
    ring1: Vec<(u16, u16)>,
    ring2: Vec<(u16, u16)>,
    edge_dist: Vec<u8>,
    valid_heights: Vec<i16>,
    xs: Vec<f32>,
    edges: Vec<(f32, f32, f32, f32)>,
    fit: RoofFitScratch,
}

thread_local! {
    static ROOF_SCRATCH: std::cell::RefCell<RoofRepairScratch> = std::cell::RefCell::new(RoofRepairScratch::default());
}

/// Repairs collapsed perimeter/interior ground-level lidar dropouts (relative to local terrain elevation), denoises
/// single-cell rooftop spikes/potholes with a 3x3 building-interior median, runs a ray-bounded 4-axis morphological
/// closing pass to heal narrow downward craters and V-bites without bridging polygon holes or open porches,
/// regularizes razor-thin perimeter wall-hit cliffs and parapet sawtooth teeth, and fills/promotes missing or
/// collapsed street eaves so buildings never render as ruined/crumbled stubs (#60, #868).
fn repair_building_roofs(p: &mut Pack) {
    if p.tstep <= 0 || p.tstep > 10 || p.buildings.is_empty() {
        return;
    }
    let (tw, tstep, tx0, tz0) = (p.tw, p.tstep, p.tx0, p.tz0);
    let nb = p.buildings.len();
    let fit_enabled = is_fit_roofs();
    if fit_enabled {
        p.roofs = vec![FittedRoof::SCAN; nb];
        p.roof_boxes.clear();
    } else {
        p.roofs.clear();
        p.roof_boxes.clear();
    }
    ROOF_SCRATCH.with(|cell| {
    let mut sc = cell.borrow_mut();
    let RoofRepairScratch {
        inside, min_roof, repaired, filled, valid_pad, med_buf, closed_buf, b2_pad, b2_writes,
        b3_writes, ring1, ring2, edge_dist, valid_heights, xs, edges, fit,
    } = &mut *sc;
    for bi in 0..nb {
        if p.buildings[bi].special != 0 {
            continue;
        }
        let b_low = p.buildings[bi].low;
        let b_high = p.buildings[bi].high;
        let b_base = p.buildings[bi].base;
        let b_first = p.buildings[bi].first;
        let b_count = p.buildings[bi].count;
        let i0 = ((b_low[0] - tx0).div_euclid(tstep)).clamp(0, tw - 1);
        let i1 = ((b_high[0] - tx0).div_euclid(tstep)).clamp(0, tw - 1);
        let j0 = ((b_low[1] - tz0).div_euclid(tstep)).clamp(0, tw - 1);
        let j1 = ((b_high[1] - tz0).div_euclid(tstep)).clamp(0, tw - 1);
        let (w, h) = ((i1 - i0 + 1) as usize, (j1 - j0 + 1) as usize);
        if w == 0 || h == 0 || w * h > 163840 {
            continue;
        }
        inside.clear();
        inside.resize(w * h, false);
        min_roof.clear();
        min_roof.resize(w * h, (b_base + 22).clamp(-32767, 32767) as i16);
        repaired.clear();
        repaired.resize(w * h, NONE);
        valid_heights.clear();
        // Pre-extract non-horizontal ring edges once for O(h * edges) exact scanline fill (matches Pack::probe().inside bit-for-bit).
        edges.clear();
        {
            let own = &p.verts[b_first..b_first + b_count];
            let mut start = 0usize;
            for i in 0..own.len() {
                let a = own[i];
                let last = a[2] & 4 != 0 || i == own.len() - 1;
                let c = if last { own[start] } else { own[i + 1] };
                if last { start = i + 1; }
                if a[1] != c[1] {
                    edges.push((a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32));
                }
            }
        }
        let half = tstep / 2;
        let px0 = (tx0 + i0 * tstep + half) as f32 + 0.5;
        let step_f = tstep as f32;
        let base_floor = (b_base + 22).clamp(-32767, 32767) as i16;
        // If every DEM sample covering the footprint bbox is <= b_base + 6, then `p.ground(cx, cz) + 16 <= b_base + 22`
        // everywhere inside this building, skipping per-cell bilinear terrain lookups on flat lots.
        let mut flat_ground = false;
        if p.gstep > 0 && p.gw >= 2 {
            let gstep_f = p.gstep as f32;
            let gx_lo = (((tx0 + i0 * tstep + half - p.gx0) as f32 / gstep_f) as i32).clamp(0, p.gw - 2) as usize;
            let gx_hi = (((tx0 + i1 * tstep + half - p.gx0) as f32 / gstep_f) as i32).clamp(0, p.gw - 2) as usize + 1;
            let gz_lo = (((tz0 + j0 * tstep + half - p.gz0) as f32 / gstep_f) as i32).clamp(0, p.gw - 2) as usize;
            let gz_hi = (((tz0 + j1 * tstep + half - p.gz0) as f32 / gstep_f) as i32).clamp(0, p.gw - 2) as usize + 1;
            let cap_g = b_base + 6;
            let mut g_max = i16::MIN;
            let gwu = p.gw as usize;
            'gchk: for gj in gz_lo..=gz_hi {
                let row = &p.ground[gj * gwu + gx_lo..=gj * gwu + gx_hi];
                for &gv in row {
                    if (gv as i32) > cap_g { g_max = gv; break 'gchk; }
                }
            }
            flat_ground = (g_max as i32) <= cap_g;
        }
        let mut has_dropout = false;
        for lj in 0..h {
            let j = j0 + lj as i32;
            let cz = tz0 + j * tstep + half;
            let pz = cz as f32 + 0.5;
            xs.clear();
            for &(ax, az, cx_v, cz_v) in edges.iter() {
                if (az > pz) != (cz_v > pz) {
                    xs.push(ax + (pz - az) / (cz_v - az) * (cx_v - ax));
                }
            }
            if xs.len() < 2 {
                continue;
            }
            xs.sort_unstable_by(f32::total_cmp);
            let row_top = (j * tw) as usize;
            let row_k = lj * w;
            let mut idx = 0usize;
            while idx + 1 < xs.len() {
                let x_lo = xs[idx];
                let x_hi = xs[idx + 1];
                idx += 2;
                let mut li_start = ((x_lo - px0) / step_f).ceil().max(0.0).min(w as f32) as usize;
                while li_start > 0 && ((tx0 + (i0 + li_start as i32 - 1) * tstep + half) as f32 + 0.5) >= x_lo {
                    li_start -= 1;
                }
                while li_start < w && ((tx0 + (i0 + li_start as i32) * tstep + half) as f32 + 0.5) < x_lo {
                    li_start += 1;
                }
                let mut li_end = ((x_hi - px0) / step_f).ceil().max(0.0).min(w as f32) as usize;
                while li_end > li_start && ((tx0 + (i0 + li_end as i32 - 1) * tstep + half) as f32 + 0.5) >= x_hi {
                    li_end -= 1;
                }
                while li_end < w && ((tx0 + (i0 + li_end as i32) * tstep + half) as f32 + 0.5) < x_hi {
                    li_end += 1;
                }
                if flat_ground {
                    for li in li_start..li_end {
                        let k = row_k + li;
                        inside[k] = true;
                        let v = p.top[row_top + (i0 + li as i32) as usize];
                        repaired[k] = v;
                        if v != NONE && v >= base_floor {
                            valid_heights.push(v);
                        } else {
                            has_dropout = true;
                        }
                    }
                } else {
                    for li in li_start..li_end {
                        let k = row_k + li;
                        let cx = tx0 + (i0 + li as i32) * tstep + half;
                        let floor_y = (b_base + 22).max(p.ground(cx, cz) + 16).clamp(-32767, 32767) as i16;
                        inside[k] = true;
                        min_roof[k] = floor_y;
                        let v = p.top[row_top + (i0 + li as i32) as usize];
                        repaired[k] = v;
                        if v != NONE && v >= floor_y {
                            valid_heights.push(v);
                        } else {
                            has_dropout = true;
                        }
                    }
                }
            }
        }
        if valid_heights.is_empty() {
            continue;
        }
        if fit_enabled {
            // `min_roof` is `ground + 16` held over `b_base + 22`, so it hides ground up to 0.6 m over the base,
            // where rendering's `ground + 22` still lifts a deck under `b_base + 28`. Read such a lot cell by cell.
            let mut ground_clear = i32::MIN;
            if valid_heights.iter().any(|&v| i32::from(v) < b_base + 28) {
                for lj in 0..h {
                    for li in 0..w {
                        if inside[lj * w + li] {
                            let x = tx0 + (i0 + li as i32) * tstep + half;
                            let z = tz0 + (j0 + lj as i32) * tstep + half;
                            ground_clear = ground_clear.max(p.ground(x, z) + 22);
                        }
                    }
                }
            }
            let fitted = roofs::fit_building(
                &FitInput {
                    verts: &p.verts[b_first..b_first + b_count],
                    b_base,
                    w,
                    h,
                    i0,
                    j0,
                    tx0,
                    tz0,
                    tw: tw as usize,
                    tstep,
                    inside,
                    repaired,
                    min_roof,
                    ground_clear,
                    pack_tint: &p.tint,
                    is_living_foliage: living_roof_foliage,
                },
                fit,
                &mut p.roof_boxes,
            );
            if fitted.is_fitted() {
                p.roofs[bi] = fitted;
                // Commit fitted surface heights (base plane + clean rooftop boxes) and uniform median tint to `p.top`/`p.tint`.
                match (fitted.kind, fitted.box_count) {
                    (RoofKind::Flat { height, .. }, 0) => {
                        for lj in 0..h {
                            let row_top = ((j0 + lj as i32) * tw) as usize;
                            let row_k = lj * w;
                            for li in 0..w {
                                if inside[row_k + li] {
                                    let idx = row_top + (i0 + li as i32) as usize;
                                    p.top[idx] = height;
                                    p.tint[idx] = fitted.tint;
                                }
                            }
                        }
                    }
                    _ => {
                        let du_di = step_f * fitted.ux;
                        let dv_di = -step_f * fitted.uz;
                        let du_dj = step_f * fitted.uz;
                        let dv_dj = step_f * fitted.ux;
                        let x_base = px0 - fitted.cx;
                        let z_base = (tz0 + j0 * tstep + half) as f32 + 0.5 - fitted.cz;
                        let u0_g = x_base * fitted.ux + z_base * fitted.uz;
                        let v0_g = -x_base * fitted.uz + z_base * fitted.ux;
                        let b0 = fitted.box_first as usize;
                        let b1 = (b0 + fitted.box_count as usize).min(p.roof_boxes.len());
                        let boxes = &p.roof_boxes[b0..b1];
                        for lj in 0..h {
                            let row_top = ((j0 + lj as i32) * tw) as usize;
                            let row_k = lj * w;
                            let u_row = u0_g + lj as f32 * du_dj;
                            let v_row = v0_g + lj as f32 * dv_dj;
                            for li in 0..w {
                                if !inside[row_k + li] {
                                    continue;
                                }
                                let u = u_row + li as f32 * du_di;
                                let v = v_row + li as f32 * dv_di;
                                if let Some(mut sh) = fitted.eval_base_uv(u, v) {
                                    for bx in boxes {
                                        if u >= bx.u0 && u <= bx.u1 && v >= bx.v0 && v <= bx.v1 {
                                            sh = sh.max(bx.top as i32);
                                        }
                                    }
                                    let idx = row_top + (i0 + li as i32) as usize;
                                    p.top[idx] = sh.clamp(-32767, 32767) as i16;
                                    p.tint[idx] = fitted.tint;
                                }
                            }
                        }
                    }
                }
                // Sync outer-ring eaves and `eave_med` cleanly to the fitted roof so cornices and facades align exactly.
                let ring_end = p.verts[b_first..b_first + b_count]
                    .iter()
                    .position(|v| v[2] & 4 != 0)
                    .map_or(b_count, |idx| idx + 1);
                match fitted.kind {
                    RoofKind::Flat { height, .. } => {
                        let eave = height as i32;
                        for ei in 0..ring_end {
                            let f = p.verts[b_first + ei][2];
                            if f & 2 != 0 || f & 128 != 0 {
                                p.verts[b_first + ei][2] = (f & !0xff_ff00) | 128 | ((eave & 0xffff) << 8);
                            }
                        }
                        p.buildings[bi].eave_med = eave;
                    }
                    RoofKind::Shed { eave_min, .. } => {
                        for ei in 0..ring_end {
                            let a = p.verts[b_first + ei];
                            if a[2] & 2 == 0 && a[2] & 128 == 0 {
                                continue;
                            }
                            let c = p.verts[b_first + (ei + 1) % ring_end];
                            if let (Some(ha), Some(hc)) = (
                                fitted.eval_base_world(a[0] as f32, a[1] as f32),
                                fitted.eval_base_world(c[0] as f32, c[1] as f32),
                            ) {
                                if (ha - hc).abs() <= 4 {
                                    let ev = (ha + hc) / 2;
                                    p.verts[b_first + ei][2] = (a[2] & !0xff_ff00) | 128 | ((ev & 0xffff) << 8);
                                } else {
                                    p.verts[b_first + ei][2] = a[2] & !(128 | 0xff_ff00);
                                }
                            }
                        }
                        p.buildings[bi].eave_med = eave_min as i32;
                    }
                    RoofKind::Gable { eave_h, .. } | RoofKind::Hip { eave_h, .. } => {
                        for ei in 0..ring_end {
                            let a = p.verts[b_first + ei];
                            if a[2] & 2 == 0 && a[2] & 128 == 0 {
                                continue;
                            }
                            let c = p.verts[b_first + (ei + 1) % ring_end];
                            if let (Some(ha), Some(hc)) = (
                                fitted.eval_base_world(a[0] as f32, a[1] as f32),
                                fitted.eval_base_world(c[0] as f32, c[1] as f32),
                            ) {
                                if (ha - hc).abs() <= 4 {
                                    let ev = (ha + hc) / 2;
                                    p.verts[b_first + ei][2] = (a[2] & !0xff_ff00) | 128 | ((ev & 0xffff) << 8);
                                } else {
                                    p.verts[b_first + ei][2] = a[2] & !(128 | 0xff_ff00);
                                }
                            }
                        }
                        p.buildings[bi].eave_med = eave_h.round() as i32;
                    }
                    RoofKind::Scan => {}
                }
                continue;
            }
        }
        // Populate `valid_pad` only for fallback buildings that proceed through legacy Passes A..D.
        let stride = w + 2;
        valid_pad.clear();
        valid_pad.resize(stride * (h + 2), NONE);
        for lj in 0..h {
            let row_k = lj * w;
            let dst_row = (lj + 1) * stride + 1;
            for li in 0..w {
                let k = row_k + li;
                if inside[k] {
                    let v = repaired[k];
                    if v != NONE && v >= min_roof[k] {
                        valid_pad[dst_row + li] = v;
                    }
                }
            }
        }
        let q = valid_heights.len() / 4;
        let (_, &mut roof_lo, _) = valid_heights.select_nth_unstable(q);
        // Pass A: Fill collapsed dropouts (< max(base, local_ground) + 22, i.e. ground/car/missing lidar inside
        // the footprint, including uphill hillside facades and narrow interior dark-roof holes).
        // `valid_pad` was already populated above with a 1-cell border of NONE (`i16::MIN`) so Pass B1
        // has zero bounds checks, zero `inside[]` reads, and a single-branch 9-neighbor fast path while `filled` keeps
        // the exact unpadded `w * h` layout expected by Pass B2 (#868).
        filled.clear();
        filled.extend_from_slice(&repaired);
        if has_dropout {
            for lj in 0..h {
                let j = j0 + lj as i32;
                let cz = tz0 + j * tstep + half;
                let row_k = lj * w;
                let dst_row = (lj + 1) * stride + 1;
                for li in 0..w {
                    let k = row_k + li;
                    if !inside[k] {
                        continue;
                    }
                    let v = repaired[k];
                    let floor_k = min_roof[k];
                    if v != NONE && v >= floor_k {
                        continue;
                    }
                    let i = i0 + li as i32;
                    let cx = tx0 + i * tstep + half;
                    let mut found = None;
                    // Prefer the nearest valid inside roof sample (radius 1..=5) so a corner dropout next to a lower
                    // front eave inherits that front roof instead of jumping up to a taller rear roof (`roof_lo`).
                    let mut near_vals = [0i16; 40];
                    let (wi, hi) = (w as i32, h as i32);
                    let (lii, lji) = (li as i32, lj as i32);
                    for rad in 1i32..=5 {
                        let mut m = 0usize;
                        let mut check_cell = |ni: i32, nj: i32| {
                            if ni >= 0 && ni < wi && nj >= 0 && nj < hi {
                                let nk = nj as usize * w + ni as usize;
                                if inside[nk] && repaired[nk] != NONE && repaired[nk] >= min_roof[nk].saturating_add(2) {
                                    near_vals[m] = repaired[nk];
                                    m += 1;
                                }
                            }
                        };
                        let y_top = lji - rad;
                        if y_top >= 0 && y_top < hi {
                            for di in -rad..=rad { check_cell(lii + di, y_top); }
                        }
                        let y_bot = lji + rad;
                        if y_bot >= 0 && y_bot < hi {
                            for di in -rad..=rad { check_cell(lii + di, y_bot); }
                        }
                        for dj in (-rad + 1)..=(rad - 1) {
                            let nj = lji + dj;
                            if nj < 0 || nj >= hi { continue; }
                            check_cell(lii - rad, nj);
                            check_cell(lii + rad, nj);
                        }
                        if m > 0 {
                            sort_small_i16(&mut near_vals[..m]);
                            found = Some(near_vals[m / 4]);
                            break;
                        }
                    }
                    if found.is_none() {
                        let pr = p.probe(&p.buildings[bi], cx, cz);
                        if pr.far < 24.0 {
                            let far = pr.far.max(0.01);
                            let (ix, iz) = ((cx as f32 + 0.5 - pr.on[0]) / far, (cz as f32 + 0.5 - pr.on[1]) / far);
                            for &d in &[8.0f32, 14.0, 20.0, 26.0] {
                                let sx = ((cx as f32 + 0.5 + ix * d).floor() as i32 - tx0).div_euclid(tstep) - i0;
                                let sz = ((cz as f32 + 0.5 + iz * d).floor() as i32 - tz0).div_euclid(tstep) - j0;
                                if sx >= 0 && sz >= 0 && (sx as usize) < w && (sz as usize) < h {
                                    let sk = sz as usize * w + sx as usize;
                                    if inside[sk] && repaired[sk] != NONE && repaired[sk] >= min_roof[sk].saturating_add(2) {
                                        found = Some(repaired[sk]);
                                        break;
                                    }
                                }
                            }
                            if found.is_none() && pr.looks & 128 != 0 {
                                let eave = (pr.looks >> 8) as i16;
                                if eave >= floor_k.saturating_add(2) {
                                    found = Some(eave);
                                }
                            }
                            if found.is_none() && roof_lo >= floor_k.saturating_add(4) {
                                found = Some(roof_lo);
                            }
                        }
                    }
                    if let Some(fv) = found {
                        filled[k] = fv;
                        if fv != NONE && fv >= floor_k {
                            valid_pad[dst_row + li] = fv;
                        }
                    }
                }
            }
        }
        // Compute 4-connected 3-ring boundary distance (`1` = 0-0.5 m, `2` = 0.5-1.0 m, `3` = 1.0-1.5 m parapet band, `4` = interior)
        // via sparse perimeter rings (`ring1`, `ring2`) so rings 2-3 and Pass B3 touch only boundary cells, never all w*h cells (#868).
        edge_dist.clear();
        edge_dist.resize(w * h, 0);
        ring1.clear();
        ring2.clear();
        for lj in 0..h {
            let row = lj * w;
            let edge_y = lj == 0 || lj + 1 == h;
            for li in 0..w {
                let k = row + li;
                if !inside[k] { continue; }
                let on_edge = edge_y || li == 0 || li + 1 == w
                    || !inside[k - 1] || !inside[k + 1] || !inside[k - w] || !inside[k + w];
                if on_edge {
                    edge_dist[k] = 1;
                    ring1.push((li as u16, lj as u16));
                } else {
                    edge_dist[k] = 4;
                }
            }
        }
        if w >= 3 && h >= 3 {
            for &(xi, yi) in ring1.iter() {
                let (li, lj) = (xi as usize, yi as usize);
                let k = lj * w + li;
                if li > 1 && lj > 0 && lj + 1 < h && edge_dist[k - 1] == 4 { edge_dist[k - 1] = 2; ring2.push(((li - 1) as u16, yi)); }
                if li + 2 < w && lj > 0 && lj + 1 < h && edge_dist[k + 1] == 4 { edge_dist[k + 1] = 2; ring2.push(((li + 1) as u16, yi)); }
                if lj > 1 && li > 0 && li + 1 < w && edge_dist[k - w] == 4 { edge_dist[k - w] = 2; ring2.push((xi, (lj - 1) as u16)); }
                if lj + 2 < h && li > 0 && li + 1 < w && edge_dist[k + w] == 4 { edge_dist[k + w] = 2; ring2.push((xi, (lj + 1) as u16)); }
            }
            for &(xi, yi) in ring2.iter() {
                let (li, lj) = (xi as usize, yi as usize);
                let k = lj * w + li;
                if li > 1 && edge_dist[k - 1] == 4 { edge_dist[k - 1] = 3; }
                if li + 2 < w && edge_dist[k + 1] == 4 { edge_dist[k + 1] = 3; }
                if lj > 1 && edge_dist[k - w] == 4 { edge_dist[k - w] = 3; }
                if lj + 2 < h && edge_dist[k + w] == 4 { edge_dist[k + w] = 3; }
            }
        }
        // Pass B1: 3x3 edge-preserving building-interior median to strip lidar vents, poles, potholes and jagged teeth,
        // plus a perimeter-sliver clamp on residential roofs so 0.5-1.0 m corner fins never protrude above the eave (#60).
        let is_home = p.buildings[bi].home;
        med_buf.clear();
        med_buf.extend_from_slice(&filled);
        let mut nbrs = [0i16; 9];
        let mut wide_nbrs = [0i16; 25];
        let (mut b1_min, mut b1_max) = (i16::MAX, i16::MIN);
        let mut b1_has_drop = false;
        for lj in 0..h {
            let row_k = lj * w;
            let r0 = lj * stride;
            let r1 = r0 + stride;
            let r2 = r1 + stride;
            for li in 0..w {
                let cur = valid_pad[r1 + li + 1];
                if cur == NONE {
                    if inside[row_k + li] {
                        b1_has_drop = true;
                    }
                    continue;
                }
                let k = row_k + li;
                let a0 = valid_pad[r0 + li];
                let a1 = valid_pad[r0 + li + 1];
                let a2 = valid_pad[r0 + li + 2];
                let b0 = valid_pad[r1 + li];
                let b2 = valid_pad[r1 + li + 2];
                let c0 = valid_pad[r2 + li];
                let c1 = valid_pad[r2 + li + 1];
                let c2 = valid_pad[r2 + li + 2];
                let min9 = a0.min(a1).min(a2).min(b0).min(b2).min(c0).min(c1).min(c2);
                let mut out = cur;
                if min9 != NONE {
                    let max9 = a0.max(a1).max(a2).max(b0).max(b2).max(c0).max(c1).max(c2);
                    if min9 != cur || max9 != cur {
                    let med = median9([a0, a1, a2, b0, cur, b2, c0, c1, c2]);
                    if cur != med {
                        let cur_i = cur as i32;
                        let med_i = med as i32;
                        // On perimeter parapet rings (`edge_dist <= 3`, <= 1.5 m), smooth jagged sawtooth teeth; on interior roof
                        // cells (`edge_dist >= 4`), only lower isolated 1-cell lidar spikes (`self_peers == 1`) while still
                        // filling downward potholes (`cur < med`), preserving multi-cell rooftop penthouses/HVAC boxes (#868).
                        let allow = cur < med
                            || edge_dist[k] <= 3
                            || ((a0 as i32 - cur_i).abs() > 6
                                && (a1 as i32 - cur_i).abs() > 6
                                && (a2 as i32 - cur_i).abs() > 6
                                && (b0 as i32 - cur_i).abs() > 6
                                && (b2 as i32 - cur_i).abs() > 6
                                && (c0 as i32 - cur_i).abs() > 6
                                && (c1 as i32 - cur_i).abs() > 6
                                && (c2 as i32 - cur_i).abs() > 6);
                        if allow {
                            if (cur_i - med_i).abs() <= 18 {
                                out = med;
                            } else {
                                let flat = usize::from((a0 as i32 - med_i).abs() <= 8)
                                    + usize::from((a1 as i32 - med_i).abs() <= 8)
                                    + usize::from((a2 as i32 - med_i).abs() <= 8)
                                    + usize::from((b0 as i32 - med_i).abs() <= 8)
                                    + usize::from((cur_i - med_i).abs() <= 8)
                                    + usize::from((b2 as i32 - med_i).abs() <= 8)
                                    + usize::from((c0 as i32 - med_i).abs() <= 8)
                                    + usize::from((c1 as i32 - med_i).abs() <= 8)
                                    + usize::from((c2 as i32 - med_i).abs() <= 8);
                                if flat >= 5 {
                                    out = med;
                                }
                            }
                        }
                    }
                    }
                } else {
                    let mut n = 0usize;
                    for v in [a0, a1, a2, b0, cur, b2, c0, c1, c2] {
                        if v != NONE {
                            nbrs[n] = v;
                            n += 1;
                        }
                    }
                    if n >= 4 {
                        sort_small_i16(&mut nbrs[..n]);
                        let med = nbrs[n / 2];
                        let cur_i = cur as i32;
                        let med_i = med as i32;
                        let self_peers = nbrs[..n].iter().filter(|&&nv| (nv as i32 - cur_i).abs() <= 6).count();
                        let flat_nbrs = nbrs[..n].iter().filter(|&&nv| (nv as i32 - med_i).abs() <= 8).count();
                        let allow_lower = edge_dist[k] <= 3
                            || self_peers == 1
                            || (self_peers <= 2 && flat_nbrs >= 5 && (cur_i - med_i).abs() >= 10);
                        if (cur < med || allow_lower) && ((cur_i - med_i).abs() <= 18 || flat_nbrs >= 5) {
                            out = med;
                        }
                    }
                    if is_home && n <= 4 {
                        let mut wn = 0usize;
                        let ny0 = lj.saturating_sub(2);
                        let ny1 = (lj + 2).min(h - 1);
                        let nx0 = li.saturating_sub(2);
                        let nx1 = (li + 2).min(w - 1);
                        for nj in ny0..=ny1 {
                            let row_p = (nj + 1) * stride + 1;
                            for ni in nx0..=nx1 {
                                let v = valid_pad[row_p + ni];
                                if v != NONE {
                                    wide_nbrs[wn] = v;
                                    wn += 1;
                                }
                            }
                        }
                        if wn >= 6 {
                            sort_small_i16(&mut wide_nbrs[..wn]);
                            let wmed = wide_nbrs[wn / 2];
                            if out > wmed + 6 {
                                out = wmed;
                            }
                        }
                    }
                }
                med_buf[k] = out;
                if out >= min_roof[k] {
                    if out < b1_min { b1_min = out; }
                    if out > b1_max { b1_max = out; }
                } else {
                    b1_has_drop = true;
                }
            }
        }
        // Pass B2 (L0): Ray-bounded 4-axis morphological closing / pit-fill (#868).
        // Uses the 2nd-largest bridge across the 4 axes so 2D craters, potholes, and narrow 1D V-bites/trenches
        // (which bridge on 3–4 axes) are healed up to 3.5 m wide, while L-shaped architectural setbacks (1 diagonal
        // axis only), polygon lightwells, wide courtyards, pitched gable ridges, smooth valleys, and porches stay untouched.
        closed_buf.clear();
        closed_buf.extend_from_slice(&med_buf);
        let b2_needed = b1_has_drop || (b1_max as i32 - b1_min as i32) > 14;
        if tstep == 5 && w >= 3 && h >= 3 && b2_needed {
            const CLOSE_R: usize = 3;
            let (wi, hi) = (w as i32, h as i32);
            // 3-cell sentinel-padded copy (`B2_OUT` outside footprint, `B2_DROP` invalid inside dropout) removes all
            // bounds/inside/min_roof checks from the 4-axis 3-step rays. On flat roofs (the ~99% case), `pmax <= thresh`
            // skips the negative ray and avoids sorting `bridges`, and iteration 2 scans only the +/-3 halo around cells
            // changed in iteration 1.
            const B2_OUT: i16 = i16::MIN;
            const B2_DROP: i16 = i16::MIN + 1;
            let s3 = w + CLOSE_R * 2;
            let s3_i = s3 as isize;
            let axes_d: [isize; 4] = [1, s3_i, s3_i + 1, 1 - s3_i];
            if b_base > -32000 {
                b2_pad.clear();
                b2_pad.resize(s3 * (h + CLOSE_R * 2), B2_OUT);
                for lj in 0..h {
                    let src_row = lj * w;
                    let dst_row = (lj + CLOSE_R) * s3 + CLOSE_R;
                    for li in 0..w {
                        let k = src_row + li;
                        if inside[k] {
                            let v = med_buf[k];
                            b2_pad[dst_row + li] = if v != NONE && v >= min_roof[k] { v } else { B2_DROP };
                        }
                    }
                }
                let (mut y_lo, mut y_hi, mut x_lo, mut x_hi) = (0usize, h - 1, 0usize, w - 1);
                let rim_of = |cur_i: i32, a: i16, b: i16, c: i16| -> i32 {
                    let mut rim = 0i32;
                    let mut prev = cur_i;
                    for nv in [a, b, c] {
                        if nv == B2_OUT { break; }
                        if nv == B2_DROP { continue; }
                        let nvi = nv as i32;
                        let d = nvi - prev;
                        if d > rim { rim = d; }
                        prev = nvi;
                    }
                    rim
                };
                let b1_max_i = b1_max as i32;
                for iter in 0..2 {
                    b2_writes.clear();
                    let (mut ny_lo, mut ny_hi, mut nx_lo, mut nx_hi) = (h, 0usize, w, 0usize);
                    for lj in y_lo..=y_hi {
                        let row_k = lj * w;
                        let row_p = (lj + CLOSE_R) * s3 + CLOSE_R;
                        for li in x_lo..=x_hi {
                            let pk_u = row_p + li;
                            let pv = b2_pad[pk_u];
                            if pv == B2_OUT { continue; }
                            let k = row_k + li;
                            let cur_valid = pv != B2_DROP;
                            let cur_eff = if cur_valid { pv } else { min_roof[k] };
                            let cur_i = cur_eff as i32;
                            let thresh = if cur_valid { cur_i + 14 } else { cur_i };
                            if b1_max_i <= thresh { continue; }
                            let pk = pk_u as isize;
                            let mut bridges = [(cur_eff, 0i32); 4];
                            let mut bn = 0usize;
                            for (ai, &d) in axes_d.iter().enumerate() {
                                if ai == 3 && bn == 0 { break; }
                                let v1 = b2_pad[(pk + d) as usize];
                                if v1 == B2_OUT { continue; }
                                let v2 = b2_pad[(pk + d * 2) as usize];
                                let v3 = if v2 == B2_OUT { B2_OUT } else { b2_pad[(pk + d * 3) as usize] };
                                let pmax = v1.max(v2).max(v3);
                                if (pmax as i32) <= thresh { continue; }
                                let n1 = b2_pad[(pk - d) as usize];
                                if n1 == B2_OUT { continue; }
                                let n2 = b2_pad[(pk - d * 2) as usize];
                                let n3 = if n2 == B2_OUT { B2_OUT } else { b2_pad[(pk - d * 3) as usize] };
                                let nmax = n1.max(n2).max(n3);
                                if (nmax as i32) <= thresh { continue; }
                                let pos_rim = rim_of(cur_i, v1, v2, v3);
                                let neg_rim = rim_of(cur_i, n1, n2, n3);
                                bridges[bn] = (pmax.min(nmax), pos_rim.max(neg_rim));
                                bn += 1;
                            }
                            if bn >= 2 {
                                bridges[..bn].sort_unstable_by(|a, b| b.0.cmp(&a.0));
                                let (bridge2, rim2) = bridges[1];
                                let depth = bridge2 as i32 - cur_i;
                                if (!cur_valid && bridge2 > cur_eff) || (depth > 14 && (rim2 >= 9 || depth >= 20)) {
                                    b2_writes.push((k, pk_u, bridge2));
                                    if iter == 0 {
                                        if lj < ny_lo { ny_lo = lj; }
                                        if lj > ny_hi { ny_hi = lj; }
                                        if li < nx_lo { nx_lo = li; }
                                        if li > nx_hi { nx_hi = li; }
                                    }
                                }
                            }
                        }
                    }
                    if b2_writes.is_empty() {
                        break;
                    }
                    for &(k, pk_u, val) in b2_writes.iter() {
                        closed_buf[k] = val;
                        b2_pad[pk_u] = if val != NONE && val >= min_roof[k] { val } else { B2_DROP };
                    }
                    if iter == 0 {
                        y_lo = ny_lo.saturating_sub(CLOSE_R);
                        y_hi = (ny_hi + CLOSE_R).min(h - 1);
                        x_lo = nx_lo.saturating_sub(CLOSE_R);
                        x_hi = (nx_hi + CLOSE_R).min(w - 1);
                    }
                }
            } else {
                const AXES: [(i32, i32); 4] = [(1, 0), (0, 1), (1, 1), (1, -1)];
                for _iter in 0..2 {
                    med_buf.copy_from_slice(&closed_buf);
                    let mut changed = false;
                    for lj in 0..h {
                        for li in 0..w {
                            let k = lj * w + li;
                            if !inside[k] { continue; }
                            let cur = med_buf[k];
                            let cur_valid = cur != NONE && cur >= min_roof[k];
                            let cur_eff = if cur_valid { cur } else { min_roof[k] };
                            let mut bridges = [(cur_eff, 0i32); 4];
                            let mut bn = 0usize;
                            for &(dx, dy) in &AXES {
                                let mut pos_max = i16::MIN;
                                let mut pos_rim = 0i32;
                                let mut prev = cur_eff;
                                for step in 1..=(CLOSE_R as i32) {
                                    let (nx, ny) = (li as i32 + dx * step, lj as i32 + dy * step);
                                    if nx < 0 || nx >= wi || ny < 0 || ny >= hi { break; }
                                    let nk = ny as usize * w + nx as usize;
                                    if !inside[nk] { break; }
                                    let nv = med_buf[nk];
                                    if nv == NONE || nv < min_roof[nk] { continue; }
                                    pos_rim = pos_rim.max(nv as i32 - prev as i32);
                                    prev = nv;
                                    if nv > pos_max { pos_max = nv; }
                                }
                                if pos_max == i16::MIN { continue; }
                                let mut neg_max = i16::MIN;
                                let mut neg_rim = 0i32;
                                let mut prev = cur_eff;
                                for step in 1..=(CLOSE_R as i32) {
                                    let (nx, ny) = (li as i32 - dx * step, lj as i32 - dy * step);
                                    if nx < 0 || nx >= wi || ny < 0 || ny >= hi { break; }
                                    let nk = ny as usize * w + nx as usize;
                                    if !inside[nk] { break; }
                                    let nv = med_buf[nk];
                                    if nv == NONE || nv < min_roof[nk] { continue; }
                                    neg_rim = neg_rim.max(nv as i32 - prev as i32);
                                    prev = nv;
                                    if nv > neg_max { neg_max = nv; }
                                }
                                if neg_max == i16::MIN { continue; }
                                bridges[bn] = (pos_max.min(neg_max), pos_rim.max(neg_rim));
                                bn += 1;
                            }
                            if bn >= 2 {
                                bridges[..bn].sort_unstable_by(|a, b| b.0.cmp(&a.0));
                                let (bridge2, rim2) = bridges[1];
                                let depth = bridge2 as i32 - cur_eff as i32;
                                if (!cur_valid && bridge2 > cur_eff) || (depth > 14 && (rim2 >= 9 || depth >= 20)) {
                                    closed_buf[k] = bridge2;
                                    changed = true;
                                }
                            }
                        }
                    }
                    if !changed { break; }
                }
            }
            // Pass B3 (L0): Perimeter wall-hit cliff healing + 1D 5-tap perimeter sawtooth regularization (#868).
            // B3a: Regularize razor-thin <= 1.0 m (`edge_dist <= 2`) perimeter wall-hit dropouts (pulling up
            // > 1.5 m drops) AND upward taller-neighbor lidar spillover blades (clamping > 1.8 m fins) where an
            // abrupt >= 1.2 m vertical step meets a sustained >= 1.0 m interior roof plateau.
            // Diagonal scans require both tangential neighbors inside so convex 90-degree corner porches stay untouched.
            b3_writes.clear();
            const DIRS8: [(i32, i32); 8] = [
                (1, 0), (-1, 0), (0, 1), (0, -1),
                (1, 1), (-1, -1), (1, -1), (-1, 1),
            ];
            for (ed, ring) in [(1u8, ring1.as_slice()), (2u8, ring2.as_slice())] {
                for &(xi, yi) in ring {
                    let (li, lj) = (xi as usize, yi as usize);
                    let k = lj * w + li;
                    let cur = closed_buf[k];
                    if cur == NONE || cur < min_roof[k] { continue; }
                    let mut pull_up: Option<i16> = None;
                    let mut clamp_dn: Option<i16> = None;
                    for &(di, dj) in &DIRS8 {
                        let diag = di != 0 && dj != 0;
                        if diag {
                            // Only scan diagonally inward on a straight 45-degree wall (both tangential neighbors
                            // along the diagonal wall are inside; convex 90-degree porch corners fail this check).
                            let t1x = li as i32 + di;
                            let t1y = lj as i32 - dj;
                            let t2x = li as i32 - di;
                            let t2y = lj as i32 + dj;
                            let ok_t1 = t1x >= 0 && t1x < wi && t1y >= 0 && t1y < hi && inside[t1y as usize * w + t1x as usize];
                            let ok_t2 = t2x >= 0 && t2x < wi && t2y >= 0 && t2y < hi && inside[t2y as usize * w + t2x as usize];
                            if !ok_t1 || !ok_t2 { continue; }
                        }
                        let mut near_out = false;
                        for back in 1..=(ed as i32) {
                            let bx = li as i32 - di * back;
                            let by = lj as i32 - dj * back;
                            if bx < 0 || bx >= wi || by < 0 || by >= hi || !inside[by as usize * w + bx as usize] {
                                near_out = true;
                                break;
                            }
                        }
                        if !near_out { continue; }
                        let mut vals = [NONE; 5];
                        vals[0] = cur;
                        let mut valid_steps = 0usize;
                        for step in 1..=4 {
                            let nx = li as i32 + di * step;
                            let ny = lj as i32 + dj * step;
                            if nx < 0 || nx >= wi || ny < 0 || ny >= hi { break; }
                            let nk = ny as usize * w + nx as usize;
                            if !inside[nk] { break; }
                            let nv = closed_buf[nk];
                            if nv == NONE || nv < min_roof[nk] { break; }
                            vals[step as usize] = nv;
                            valid_steps = step as usize;
                        }
                        let max_cliff_step = if ed == 1 { 3 } else { 2 };
                        for s1 in 1..=max_cliff_step {
                            if s1 + 2 > valid_steps { break; }
                            let h_cliff = vals[s1];
                            let step_up = h_cliff as i32 - vals[s1 - 1] as i32;
                            let total_drop = h_cliff as i32 - cur as i32;
                            if step_up >= 12
                                && total_drop > 15
                                && vals[s1 + 1] as i32 >= h_cliff as i32 - 6
                                && vals[s1 + 2] as i32 >= h_cliff as i32 - 6
                            {
                                pull_up = Some(pull_up.map_or(h_cliff, |prev| prev.max(h_cliff)));
                                break;
                            }
                            let step_dn = vals[s1 - 1] as i32 - h_cliff as i32;
                            let total_rise = cur as i32 - h_cliff as i32;
                            if step_dn >= 12
                                && total_rise > 18
                                && vals[s1 + 1] as i32 <= h_cliff as i32 + 6
                                && vals[s1 + 2] as i32 <= h_cliff as i32 + 6
                            {
                                clamp_dn = Some(clamp_dn.map_or(h_cliff, |prev| prev.min(h_cliff)));
                                break;
                            }
                        }
                    }
                    if let Some(h_up) = pull_up {
                        b3_writes.push((k, h_up));
                    } else if let Some(h_dn) = clamp_dn {
                        b3_writes.push((k, h_dn));
                    }
                }
            }
            for &(k, v) in b3_writes.iter() {
                closed_buf[k] = v;
            }
            // B3b: 1D 5-tap perimeter median along `edge_dist == 1` and `2` cells (identity on monotonic gable slopes,
            // clean architectural stoops <= 1.1 m, and >= 1.5 m flat steps; removes >= 1.2 m parapet sawtooth & pull_up spikes).
            for (ring, target_ed) in [(&ring1, 1u8), (&ring2, 2u8)] {
                b3_writes.clear();
                let mut perim_vals = [0i16; 25];
                for &(xi, yi) in ring.iter() {
                    let (li, lj) = (xi as usize, yi as usize);
                    let k = lj * w + li;
                    let cur = closed_buf[k];
                    if cur == NONE || cur < min_roof[k] { continue; }
                    let mut cnt = 0usize;
                    let ny0 = lj.saturating_sub(2);
                    let ny1 = (lj + 2).min(h - 1);
                    let nx0 = li.saturating_sub(2);
                    let nx1 = (li + 2).min(w - 1);
                    for nj in ny0..=ny1 {
                        let nrow = nj * w;
                        for ni in nx0..=nx1 {
                            let nk = nrow + ni;
                            if edge_dist[nk] == target_ed && closed_buf[nk] != NONE && closed_buf[nk] >= min_roof[nk] {
                                perim_vals[cnt] = closed_buf[nk];
                                cnt += 1;
                            }
                        }
                    }
                    if cnt >= 4 {
                        sort_small_i16(&mut perim_vals[..cnt]);
                        let pmed = perim_vals[cnt / 2];
                        if (cur as i32 - pmed as i32).abs() >= 12 {
                            b3_writes.push((k, pmed));
                        }
                    }
                }
                for &(k, v) in b3_writes.iter() {
                    closed_buf[k] = v;
                }
            }
        }
        // Commit repaired roof heights back to `p.top`.
        for lj in 0..h {
            let j = j0 + lj as i32;
            let row_top = (j * tw) as usize;
            let row_k = lj * w;
            for li in 0..w {
                let k = row_k + li;
                if !inside[k] { continue; }
                let out = closed_buf[k];
                if out != NONE && out >= min_roof[k] {
                    p.top[row_top + (i0 + li as i32) as usize] = out;
                }
            }
        }
        // Pass C: Fill missing eaves on street-facing edges, and repair collapsed or taller-neighbor spillover
        // baked eaves (`a[2] & 128 != 0`) on ALL edges so stale side-wall eaves never undo B3a/B2 roof repairs (#868).
        let mut best_street: Option<(f32, i32)> = None;
        let mut ring_start = 0usize;
        for ei in 0..b_count {
            let a = p.verts[b_first + ei];
            let last = a[2] & 4 != 0 || ei == b_count - 1;
            let c = p.verts[b_first + if last { ring_start } else { ei + 1 }];
            if last {
                ring_start = ei + 1;
            }
            let is_street = a[2] & 2 != 0;
            let has_baked = a[2] & 128 != 0;
            if !is_street && !has_baked {
                continue;
            }
            let (dx, dz) = ((c[0] - a[0]) as f32, (c[1] - a[1]) as f32);
            let long = (dx * dx + dz * dz).sqrt();
            if long < 7.0 {
                continue;
            }
            let (mx, mz) = ((a[0] + c[0]) as f32 * 0.5, (a[1] + c[1]) as f32 * 0.5);
            let edge_floor = b_base.max(p.ground(mx as i32, mz as i32)) + 24;
            let has_valid = has_baked && ((a[2] >> 8) as i16 as i32) >= edge_floor;
            let (tx, tz) = (dx / long, dz / long);
            let n1 = (-tz, tx);
            let inward = if p.point_inside(&p.buildings[bi], (mx + n1.0 * 5.0) as i32, (mz + n1.1 * 5.0) as i32) {
                n1
            } else {
                (tz, -tx)
            };
            let mut shallow = [0i32; 5];
            let mut shallow_n = 0usize;
            let mut deep = [0i32; 5];
            let mut deep_n = 0usize;
            let mut max_both = [0i32; 5];
            let mut max_both_n = 0usize;
            for t in [0.15f32, 0.32, 0.50, 0.68, 0.85] {
                let sample = |depth, within_footprint| {
                    let x = (a[0] as f32 + dx * t + inward.0 * depth) as i32;
                    let z = (a[1] as f32 + dz * t + inward.1 * depth) as i32;
                    if within_footprint && !p.point_inside(&p.buildings[bi], x, z) { return None; }
                    let floor_here = b_base.max(p.ground(x, z)) + 24;
                    p.top(x, z).filter(|&height| height >= floor_here)
                };
                let lip = sample(6.0, false);
                let inner = sample(12.0, !has_valid);
                if let Some(v) = lip { shallow[shallow_n] = v; shallow_n += 1; }
                if let Some(v) = inner { deep[deep_n] = v; deep_n += 1; }
                if has_valid {
                    // An existing eave is lowered only if both depths support the lower roof.
                    if let Some(v) = lip.max(inner) { max_both[max_both_n] = v; max_both_n += 1; }
                }
            }
            let median = |samples: &mut [i32]| {
                for i in 1..samples.len() {
                    let x = samples[i];
                    let mut j = i;
                    while j > 0 && samples[j - 1] > x { samples[j] = samples[j - 1]; j -= 1; }
                    samples[j] = x;
                }
                (samples.len() >= 3).then(|| samples[samples.len() / 2])
            };
            let lip_med = median(&mut shallow[..shallow_n]);
            let inner_med = median(&mut deep[..deep_n]);
            let both_med = median(&mut max_both[..max_both_n]);
            let eave = if has_valid {
                let baked = (a[2] >> 8) as i16 as i32;
                if let (Some(lip), Some(roof)) = (lip_med, inner_med)
                    && lip >= baked + 15
                    && roof >= baked + 15
                {
                    // Collapsed baked eave sitting >= 1.5 m below the repaired roof right behind the edge (#868).
                    lip
                } else if let (Some(lip), Some(roof)) = (lip_med, inner_med)
                    && baked >= lip + 18
                    && baked >= roof + 18
                {
                    // Stale taller-neighbor spillover eave sitting >= 1.8 m above the repaired roof (#868).
                    lip
                } else if is_home && is_street {
                    both_med.filter(|height| baked > height + 6).unwrap_or(baked)
                } else {
                    baked
                }
            } else if is_street || has_baked {
                // Missing street eave, or collapsed baked eave below local ground floor.
                match (lip_med, inner_med) {
                    (Some(lip), Some(roof)) if roof >= lip + 18 => roof,
                    (Some(lip), _) => lip,
                    (None, Some(roof)) => roof,
                    (None, None) => continue,
                }
            } else {
                continue;
            };
            p.verts[b_first + ei][2] = (a[2] & !0xff_ff00) | 128 | ((eave & 0xffff) << 8);
            if is_street && best_street.is_none_or(|(bl, _)| long > bl) {
                best_street = Some((long, eave));
            }
        }
        // Pass C2: Smooth isolated collapsed eaves on short collinear segments between matching street-edge neighbors (#868).
        {
            let ring_end = p.verts[b_first..b_first + b_count]
                .iter()
                .position(|v| v[2] & 4 != 0)
                .map_or(b_count, |i| i + 1);
            if ring_end >= 3 {
                let mut fixes: Vec<(usize, i32)> = Vec::new();
                for ei in 0..ring_end {
                    let a = p.verts[b_first + ei];
                    if a[2] & (2 | 128) != (2 | 128) { continue; }
                    let c = p.verts[b_first + (ei + 1) % ring_end];
                    let (dx, dz) = ((c[0] - a[0]) as f32, (c[1] - a[1]) as f32);
                    let len = (dx * dx + dz * dz).sqrt();
                    if !(1.0..=40.0).contains(&len) { continue; }
                    let (ux, uz) = (dx / len, dz / len);
                    let prev_i = if ei == 0 { ring_end - 1 } else { ei - 1 };
                    let next_i = (ei + 1) % ring_end;
                    let pa = p.verts[b_first + prev_i];
                    let na = p.verts[b_first + next_i];
                    let nc = p.verts[b_first + (next_i + 1) % ring_end];
                    if pa[2] & (2 | 128) != (2 | 128) || na[2] & (2 | 128) != (2 | 128) { continue; }
                    let (pdx, pdz) = ((a[0] - pa[0]) as f32, (a[1] - pa[1]) as f32);
                    let plen = (pdx * pdx + pdz * pdz).sqrt();
                    let (ndx, ndz) = ((nc[0] - na[0]) as f32, (nc[1] - na[1]) as f32);
                    let nlen = (ndx * ndx + ndz * ndz).sqrt();
                    if plen < 1.0 || nlen < 1.0 { continue; }
                    if (pdx * ux + pdz * uz) / plen > 0.985 && (ndx * ux + ndz * uz) / nlen > 0.985 {
                        let ev = (a[2] >> 8) as i16 as i32;
                        let pev = (pa[2] >> 8) as i16 as i32;
                        let nev = (na[2] >> 8) as i16 as i32;
                        let target = (pev + nev) / 2;
                        if (pev - nev).abs() <= 6 && (target - ev).abs() >= 15 {
                            fixes.push((ei, target));
                        }
                    }
                }
                for (ei, ev) in fixes {
                    let f = p.verts[b_first + ei][2];
                    p.verts[b_first + ei][2] = (f & !0xff_ff00) | 128 | ((ev & 0xffff) << 8);
                }
                // Clear stale lower eaves on tiny (< 0.5 m) micro-jogs adjoining a much taller street wing
                // so a 10-40 cm step vertex at a party-wall boundary cannot drag the taller corner down (#868).
                for ei in 0..ring_end {
                    let a = p.verts[b_first + ei];
                    if a[2] & 128 == 0 { continue; }
                    let c = p.verts[b_first + (ei + 1) % ring_end];
                    let len = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
                    if len >= 5.0 { continue; }
                    let ev = (a[2] >> 8) as i16 as i32;
                    let prev = p.verts[b_first + if ei == 0 { ring_end - 1 } else { ei - 1 }][2];
                    let next = p.verts[b_first + (ei + 1) % ring_end][2];
                    let taller_street = [prev, next].iter().any(|&nf| {
                        nf & (2 | 128) == (2 | 128) && ((nf >> 8) as i16 as i32) >= ev + 15
                    });
                    if taller_street {
                        p.verts[b_first + ei][2] = a[2] & !(128 | 0xff_ff00);
                    }
                }
            }
            // Pass D (L0): Post-eave street-corner bite healing (#868).
            // Behind a verified flat street cornice, lidar smearing beside an adjacent lower building wing can chew
            // a 1.5–2.5 m triangular corner bite below the street edge's own eave (`cur <= eave - 6`), while both the
            // roof directly behind (inward) and beside (along the street wall) sit on the flat plateau `>= eave - 3`.
            // Real pitched/hipped roofs rise above their eave (`cur >= eave`), and sunken parapet roofs never hit a
            // flat `>= eave - 3` plateau inward, so both remain untouched.
            if tstep == 5 && ring_end >= 3 {
                let (wi, hi) = (w as i32, h as i32);
                let hits_plateau = |cx_f: f32, cz_f: f32, dx_f: f32, dz_f: f32, max_steps: i32, cur: i16, eave: i16| -> bool {
                    let mut high_hits = 0u32;
                    let mut last_k = usize::MAX;
                    for step in 1..=max_steps {
                        let px = cx_f + dx_f * (step as f32 * 5.0);
                        let pz = cz_f + dz_f * (step as f32 * 5.0);
                        let li = (px.floor() as i32 - tx0).div_euclid(5) - i0;
                        let lj = (pz.floor() as i32 - tz0).div_euclid(5) - j0;
                        if li < 0 || li >= wi || lj < 0 || lj >= hi { break; }
                        let nk = lj as usize * w + li as usize;
                        if nk == last_k { continue; }
                        last_k = nk;
                        if !inside[nk] { break; }
                        let nv = closed_buf[nk];
                        if nv == NONE || nv < min_roof[nk] { continue; }
                        if (nv as i32) < (cur as i32) - 25 { break; }
                        if (nv as i32) >= (eave as i32) - 3 {
                            high_hits += 1;
                            if high_hits >= 2 { return true; }
                        }
                    }
                    false
                };
                for ei in 0..ring_end {
                    let a = p.verts[b_first + ei];
                    if a[2] & (2 | 128) != (2 | 128) { continue; }
                    let c = p.verts[b_first + (ei + 1) % ring_end];
                    let (dx, dz) = ((c[0] - a[0]) as f32, (c[1] - a[1]) as f32);
                    let len = (dx * dx + dz * dz).sqrt();
                    if len < 15.0 { continue; }
                    let eave = (a[2] >> 8) as i16;
                    let (tx, tz) = (dx / len, dz / len);
                    let (mx, mz) = ((a[0] + c[0]) as f32 * 0.5, (a[1] + c[1]) as f32 * 0.5);
                    let n1 = (-tz, tx);
                    let (ix, iz) = if p.point_inside(&p.buildings[bi], (mx + n1.0 * 5.0) as i32, (mz + n1.1 * 5.0) as i32) {
                        n1
                    } else {
                        (tz, -tx)
                    };
                    let s_max = (len / 2.5).ceil() as i32;
                    for s in -2..=(s_max + 2) {
                        let along = s as f32 * 2.5;
                        for d in 1..=7 {
                            let dist = d as f32 * 5.0 - 2.5;
                            let px = a[0] as f32 + tx * along + ix * dist;
                            let pz = a[1] as f32 + tz * along + iz * dist;
                            let li = (px.floor() as i32 - tx0).div_euclid(5) - i0;
                            let lj = (pz.floor() as i32 - tz0).div_euclid(5) - j0;
                            if li < 0 || li >= wi || lj < 0 || lj >= hi { continue; }
                            let k = lj as usize * w + li as usize;
                            if !inside[k] { continue; }
                            let cur = closed_buf[k];
                            if cur == NONE || cur < min_roof[k] { continue; }
                            let drop = eave as i32 - cur as i32;
                            if !(4..=40).contains(&drop) { continue; }
                            let cx_f = (tx0 + (i0 + li) * tstep + half) as f32 + 0.5;
                            let cz_f = (tz0 + (j0 + lj) * tstep + half) as f32 + 0.5;
                            if hits_plateau(cx_f, cz_f, ix, iz, 8, cur, eave)
                                && (hits_plateau(cx_f, cz_f, tx, tz, 7, cur, eave)
                                    || hits_plateau(cx_f, cz_f, -tx, -tz, 7, cur, eave))
                            {
                                let gx = (i0 + li) as usize;
                                let gz = (j0 + lj) as usize;
                                p.top[gz * tw as usize + gx] = eave;
                            }
                        }
                    }
                }
            }
        }
        p.buildings[bi].eave_med = best_street.map_or(roof_lo as i32, |(_, ev)| ev);
    }
    });
}

impl Pack {
    /// Evaluates a building's fitted parametric roof at 10 cm cell `(x, z)` when fitted (#1108).
    #[inline]
    fn eval_fitted_roof(&self, bi: usize, x: i32, z: i32, probe_far: f32, size: i32) -> Option<RoofEval> {
        self.roofs.get(bi)?.eval(x, z, probe_far, size, &self.roof_boxes)
    }

    /// Computes `(roof, wall_top, pitched)` near a building's perimeter edge.
    /// Smoothly blends an eave into a flat or pitched roof over `far = 5..15`, but never smears a sheer
    /// `> 2.0 m` vertical setback or awning step into an 80-degree diagonal staircase ramp.
    #[inline]
    fn edge_roof(&self, b: &Building, probe: &Probe, x: i32, z: i32, raster: i32) -> (i32, i32, bool) {
        let blend_eave = |eave: i32, cornice: bool| -> (i32, i32, bool) {
            let diff = raster - eave;
            if diff > 20 {
                // Sheer vertical setback (> 2.0 m higher behind a lower podium/bay): keep a crisp vertical step.
                return (if probe.far < 5.0 { eave } else { raster }, eave, false);
            }
            if diff < -15 {
                // Shallow perimeter awning/dropout sliver behind a full-height eave: hold the eave across the 1.0 m
                // lip so it never carves a trench, and snap cleanly if a genuine lower terrace continues past 1.0 m.
                return (if probe.far < 10.0 { eave } else { raster }, eave, false);
            }
            let blend = ((probe.far - 5.0) / 10.0).clamp(0.0, 1.0);
            let blended = (eave as f32 + diff as f32 * blend).round() as i32;
            let pitched = diff > 6;
            let r = if cornice && !pitched { blended.min(eave + 3) } else { blended };
            (r, eave, pitched)
        };
        if probe.looks & 128 != 0 && probe.far < 15.0 {
            let eave = (probe.looks >> 8) as i16 as i32;
            blend_eave(eave, probe.looks >> 24 & 2 != 0)
        } else if (probe.looks & 2 != 0 || probe.looks >> 24 & 2 != 0) && probe.far < 15.0 {
            let (far, cx, cz) = (probe.far.max(0.01), x as f32 + 0.5, z as f32 + 0.5);
            match self.eave_near(probe.on, [(cx - probe.on[0]) / far, (cz - probe.on[1]) / far]) {
                Some(eave) => blend_eave(eave, probe.looks >> 24 & 2 != 0),
                None => (raster, b.eave_med, false),
            }
        } else {
            let eave = if probe.looks & 128 != 0 { (probe.looks >> 8) as i16 as i32 } else { b.eave_med };
            (raster, eave, false)
        }
    }

    /// Roof height at an interior building cell. When a 10 cm cell near an angled or 45-degree wall falls inside a
    /// `tstep` (50 cm) grid cell whose center lies outside the building polygon (sampling street ground or a neighboring
    /// building's roof instead of this building's repaired roof), or hits a collapsed `< g + 22` / `NONE` sample,
    /// fall back to the nearest valid adjacent interior sample before `b.eave_med` (#868).
    #[inline]
    fn roof_raster(&self, b: &Building, x: i32, z: i32) -> i32 {
        let min_h = b.base.max(self.ground(x, z)) + 22;
        if self.tstep > 0 {
            let s = self.tstep;
            let ci = (x - self.tx0).div_euclid(s);
            let cj = (z - self.tz0).div_euclid(s);
            let cx = self.tx0 + ci * s + s / 2;
            let cz = self.tz0 + cj * s + s / 2;
            if self.point_inside(b, cx, cz) {
                if let Some(v) = self.top(x, z) {
                    if v >= min_h {
                        return v;
                    }
                }
            }
            // Prefer cardinal inside neighbors, then diagonal inside neighbors, choosing the closest valid roof cell
            // to `(x, z)` so 45-degree walls never drop to street level (`g + 22`) or steal a neighbor's roof.
            let mut best = None;
            let mut best_d2 = i32::MAX;
            for (di, dj) in [(-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)] {
                let nx = cx + di * s;
                let nz = cz + dj * s;
                if !self.point_inside(b, nx, nz) {
                    continue;
                }
                if let Some(v) = self.top(nx, nz) {
                    if v >= min_h {
                        let d2 = (nx - x) * (nx - x) + (nz - z) * (nz - z);
                        if d2 < best_d2 {
                            best_d2 = d2;
                            best = Some(v);
                        }
                    }
                }
            }
            if let Some(v) = best {
                return v;
            }
        } else if let Some(v) = self.top(x, z) {
            if v >= min_h {
                return v;
            }
        }
        b.eave_med
    }

    /// Whether the pack knows a column: its samples reach round it.
    fn holds(&self, x: i32, z: i32) -> bool {
        let wide = (self.gw - 1) * self.gstep;
        x >= self.gx0 && z >= self.gz0 && x < self.gx0 + wide && z < self.gz0 + wide
    }

    /// The ground's top cell at a column: between the four samples round it.
    fn ground(&self, x: i32, z: i32) -> i32 {
        (self.ground_height(x, z) + 0.5).floor() as i32
    }

    fn ground_height(&self, x: i32, z: i32) -> f32 {
        let (fx, fz) = ((x - self.gx0) as f32 / self.gstep as f32, (z - self.gz0) as f32 / self.gstep as f32);
        let (i, j) = ((fx as i32).clamp(0, self.gw - 2), (fz as i32).clamp(0, self.gw - 2));
        let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
        let s = |i: i32, j: i32| self.ground[(j * self.gw + i) as usize] as f32;
        let (a, b, c, d) = (s(i, j), s(i + 1, j), s(i, j + 1), s(i + 1, j + 1));
        // Water is level: beside the shore the bed does not climb the bank a sample early.
        if a.min(b).min(c).min(d) <= BED as f32 {
            return s(i + (u > 0.5) as i32, j + (v > 0.5) as i32);
        }
        a + (b - a) * u + (c + (d - c) * u - (a + (b - a) * u)) * v
    }

    /// Local squared terrain slope `(dz/dx)^2 + (dz/dy)^2` from the 1 m bare-earth DEM grid, used to prevent
    /// steep highway cut-slopes & bridge abutment cliffs (>45% grade) from rendering as melted asphalt or bright white yard concrete.
    #[inline]
    fn ground_slope_sq(&self, x: i32, z: i32) -> f32 {
        if self.gstep <= 0 || self.gstep > 20 || self.gw < 3 {
            return 0.0;
        }
        let i = ((x - self.gx0) / self.gstep).clamp(1, self.gw - 2);
        let j = ((z - self.gz0) / self.gstep).clamp(1, self.gw - 2);
        let w = self.gw as usize;
        let idx = j as usize * w + i as usize;
        let l = self.ground[idx - 1] as f32;
        let r = self.ground[idx + 1] as f32;
        let u = self.ground[idx - w] as f32;
        let d = self.ground[idx + w] as f32;
        if l <= BED as f32 || r <= BED as f32 || u <= BED as f32 || d <= BED as f32 {
            return 0.0;
        }
        let span = (2 * self.gstep) as f32;
        let gx = (r - l) / span;
        let gz = (d - u) / span;
        gx * gx + gz * gz
    }

    /// The sample of what stands that a column is in.
    fn cell(&self, x: i32, z: i32) -> Option<usize> {
        if self.tstep == 0 {
            return None;
        }
        let (i, j) = ((x - self.tx0).div_euclid(self.tstep), (z - self.tz0).div_euclid(self.tstep));
        (i >= 0 && j >= 0 && i < self.tw && j < self.tw).then(|| (j * self.tw + i) as usize)
    }

    /// How high what stands at a column is. Between samples that are of one surface (within a metre of each other)
    /// it slopes, so a pitched roof is a slope and not steps half a metre wide; across an edge it is the nearest.
    fn top(&self, x: i32, z: i32) -> Option<i32> {
        let here = self.cell(x, z)?;
        let half = self.tstep as f32 / 2.0;
        let (fx, fz) = (((x - self.tx0) as f32 + 0.5 - half) / self.tstep as f32, ((z - self.tz0) as f32 + 0.5 - half) / self.tstep as f32);
        let (i, j) = (fx.floor() as i32, fz.floor() as i32);
        if i >= 0 && j >= 0 && i < self.tw - 1 && j < self.tw - 1 {
            let s = |i: i32, j: i32| self.top[(j * self.tw + i) as usize];
            let four = [s(i, j), s(i + 1, j), s(i, j + 1), s(i + 1, j + 1)];
            let (lo, hi) = (*four.iter().min().unwrap(), *four.iter().max().unwrap());
            if lo != NONE && hi - lo <= 10 {
                let (u, v) = (fx - i as f32, fz - j as f32);
                let f = four.map(|v| v as f32);
                return Some((f[0] + (f[1] - f[0]) * u + (f[2] + (f[3] - f[2]) * u - (f[0] + (f[1] - f[0]) * u)) * v + 0.5).floor() as i32);
            }
        }
        (self.top[here] != NONE).then(|| self.top[here] as i32)
    }

    fn supports_bush(&self, x: i32, z: i32, class: u8, tall: i32) -> bool {
        if class & (CANOPY | BUILT) != CANOPY || class & 7 == ROAD || self.steps(x, z, class) || !(5..28).contains(&tall) {
            return false;
        }
        let patch = (((z - self.gz0) >> PATCH).clamp(0, self.pw - 1) * self.pw + ((x - self.gx0) >> PATCH).clamp(0, self.pw - 1)) as usize;
        !self.near.get(patch).iter().any(|&i| self.point_inside(&self.buildings[i as usize], x, z))
    }

    /// Lidar classification can change between sample centres as the top and ground slope past each other.
    /// Cap the last few columns against those edges at 10 cm resolution, including where pavement becomes a tread.
    fn bush_edge(&self, x: i32, z: i32, size: i32, g: i32, mut top: i32) -> i32 {
        const RISE: i32 = 3; // cells of foliage a column can rise over its neighbour
        let reach = (top - g - 1) / RISE;
        for d in 1..=reach {
            let rise = RISE * d;
            if g + rise >= top {
                break;
            }
            for dz in -d..=d {
                let side = d - dz.abs();
                let mut check = |dx: i32| {
                    let (nx, nz) = (x + dx, z + dz);
                    let Some(k) = self.cell(nx, nz) else { return };
                    let ground = self.ground_cells(nx, nz, self.ground_height(nx, nz));
                    let class = self.class[k];
                    let ceiling = if class & (CANOPY | BUILT) == CANOPY {
                        let class = if matches!(class & 7, ROAD | PAVEMENT) {
                            let sdf = if size <= 2 {
                                KERBS.with_borrow(|kerbs| kerbs.signed_distance(nx as f32 + 0.5, nz as f32 + 0.5))
                            } else {
                                None
                            };
                            self.surface_with_kerbs(nx, nz, sdf).0
                        } else {
                            class
                        };
                        self.top(nx, nz).filter(|&t| self.supports_bush(nx, nz, class, t - ground))
                            .map_or(ground, |t| t.min(self.top[k] as i32).max(ground))
                    } else {
                        ground
                    };
                    top = top.min(ceiling.max(g) + rise);
                };
                check(-side);
                if side != 0 {
                    check(side);
                }
            }
        }
        top.max(g)
    }

    /// The top of a bush or hedge (trunkless canopy under 2.8 m, `t` its lidar top) at a column `size` cells wide, or
    /// `g` where nothing grows (#425). A bed is a mound: it falls off over its last 0.6 to 1 m to a low skirt on the ground,
    /// with no sheer side, by the distance to the nearest sample that is not bed (a soft minimum, so a convex corner is
    /// lower than a side); a corner or a sample-wide fin, where little of the metre round it is bed, is rounded away;
    /// the heights of the beds round it are blended, so two beds meet without a step; and at the finest sizes it is
    /// broken into plants a metre and a half across that are broader than they are tall. Never above `t`.
    fn bush_top(&self, x: i32, z: i32, g: i32, t: i32, size: i32) -> i32 {
        let here = self.cell(x, z).map_or(t, |k| t.min(self.top[k] as i32)) - g;
        if here <= 0 {
            return g;
        }
        let s = self.tstep;
        if size >= 8 || s > 5 {
            // From 0.8 m a cell is as wide as the falloff, and a coarse pack (picked while the fine one loads) has samples
            // as wide as the blur below: a bed is a mass at the height its middle has.
            return g + ((here as f32 * 0.8).round() as i32).max(1);
        }
        // Samples are of what stands; a bed sample is one the callers grow a bush on: canopy 4 < tall < 28 that is not
        // road, steps, built or in a building. Anything else, a tree's crown included, is air at the ground there, so
        // it is an edge the bed falls off to.
        let bed = |si: i32, sj: i32| -> Option<i32> {
            if si < 0 || sj < 0 || si >= self.tw || sj >= self.tw {
                return Some(here); // off the pack the bed goes on as it is here
            }
            let k = (sj * self.tw + si) as usize;
            let (top, cls) = (self.top[k], self.class[k]);
            if top == NONE || cls & (CANOPY | BUILT) != CANOPY {
                return None;
            }
            let (cx, cz) = (self.tx0 + si * s + s / 2, self.tz0 + sj * s + s / 2);
            let tall = top as i32 - self.ground(cx, cz);
            self.supports_bush(cx, cz, cls, tall).then_some(tall)
        };
        const RAMP: f32 = 2.5; // cells a column a plant may stand over a lower one beside it
        const BLUR: f32 = 7.0; // cells round a column over which the bed's share and height are taken
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        let reach = (BLUR / s as f32).ceil() as i32 + 1;
        let (ci, cj) = (((px - self.tx0 as f32) / s as f32).floor() as i32, ((pz - self.tz0 as f32) / s as f32).floor() as i32);
        let (mut near4, mut all, mut share, mut sum, mut cap) = (0.0f32, 0.0f32, 0.0f32, 0.0f32, f32::MAX);
        for sj in cj - reach..=cj + reach {
            for si in ci - reach..=ci + reach {
                let (x0, z0) = ((self.tx0 + si * s) as f32, (self.tz0 + sj * s) as f32);
                let (mx, mz) = (x0 + s as f32 * 0.5 - px, z0 + s as f32 * 0.5 - pz);
                let r2 = (mx * mx + mz * mz) / (BLUR * BLUR);
                let w = if r2 < 1.0 { (1.0 - r2) * (1.0 - r2) } else { 0.0 };
                // Distance to the sample's square.
                let dx = (x0 - px).max(px - x0 - s as f32).max(0.0);
                let dz = (z0 - pz).max(pz - z0 - s as f32).max(0.0);
                let d2 = dx * dx + dz * dz;
                all += w;
                match bed(si, sj) {
                    Some(tall) => {
                        share += w;
                        sum += w * tall as f32;
                        // A low plant is a dip its neighbours lean down to, not a pit with a step on the grid.
                        cap = cap.min(tall as f32 + RAMP * d2.sqrt());
                    }
                    None => {
                        let d2 = d2.max(0.25);
                        near4 += 1.0 / (d2 * d2);
                    }
                }
            }
        }
        if share <= 0.0 {
            return g;
        }
        let height = (sum / share).min(cap).min(here as f32);
        // Cells over which a side falls off to the ground: 0.6 m, to a metre for a bed 2.5 m tall.
        let fall = (height * 0.4).clamp(6.0, 10.0);
        let occ = share / all.max(1e-6);
        // How far in from the bed's edge (a soft minimum over the samples round it that are not bed).
        let inward = if near4 > 0.0 { 1.0 / near4.sqrt().sqrt() } else { fall };
        let u = (inward / fall).min(1.0);
        // Rising one and a half times as fast at the foot as on average, and level at the top.
        let side = u * (1.5 - 0.5 * u);
        // A corner has under half of the 0.7 m round it in bed: it rounds away there, in plan as in height.
        let c = ((occ - 0.12) / 0.33).clamp(0.0, 1.0);
        let round = c * c * (3.0 - 2.0 * c);
        // Plants: a low dome round each of a jittered grid of centres 1.4 m apart, as wide as the spacing and
        // a fifth of the bed's height high; the tallest over a column is its crown, so plants meet in a shallow crease.
        let plants = if size <= 2 {
            const SPACING: i32 = 14;
            let (gx, gz) = (x.div_euclid(SPACING), z.div_euclid(SPACING));
            let mut best = 0.0f32;
            for dz in -1..=1 {
                for dx in -1..=1 {
                    let r = hash(gx + dx, gz + dz, 425);
                    let cx = ((gx + dx) * SPACING) as f32 + (r & 255) as f32 / 256.0 * SPACING as f32;
                    let cz = ((gz + dz) * SPACING) as f32 + (r >> 8 & 255) as f32 / 256.0 * SPACING as f32;
                    let wide = SPACING as f32 * (0.8 + (r >> 16 & 255) as f32 / 255.0 * 0.3);
                    let (ex, ez) = (px - cx, pz - cz);
                    let d2 = (ex * ex + ez * ez) / (wide * wide);
                    if d2 < 1.0 {
                        best = best.max((0.8 + (r >> 24) as f32 / 255.0 * 0.2) * (1.0 - d2));
                    }
                }
            }
            0.8 + 0.2 * best
        } else {
            0.87
        };
        let crown = height * (0.04 + 0.96 * side) * round * plants;
        if crown < 0.75 {
            g
        } else {
            self.bush_edge(x, z, size, g, g + (crown.round() as i32).clamp(1, here))
        }
    }

    /// Whether a ROAD sample lies within `reach` samples of sample `here` (a square round it).
    fn road_within(&self, here: usize, reach: i32) -> bool {
        let tw = self.tw as usize;
        let (i, j) = ((here % tw) as i32, (here / tw) as i32);
        (-reach..=reach).any(|dj| {
            let nj = j + dj;
            nj >= 0 && nj < self.tw && (-reach..=reach).any(|di| {
                let ni = i + di;
                ni >= 0 && ni < self.tw && self.class[nj as usize * tw + ni as usize] & 7 == ROAD
            })
        })
    }

    /// The top of a column's ground in whole cells: the nearest, or on a flight of steps the nearest tread of two cells
    /// (20 cm), so a flight reads as steps and each riser meets a wheel as a kerb (`living.rs` takes a step of a cell
    /// and a half at once), where risers of one cell let a car crawl up them as up a ramp (#364).
    fn ground_cells(&self, x: i32, z: i32, ground_height: f32) -> i32 {
        if self.cell(x, z).is_some_and(|k| self.tread(k)) {
            (ground_height / 2.0 + 0.5).floor() as i32 * 2
        } else {
            (ground_height + 0.5).floor() as i32
        }
    }

    /// Whether a column settled as pavement (`class`) is on a flight of steps: its own sample must be a pavement's
    /// marked STEPS, since a rail's road sample a kerb turns to pavement keeps the same bit.
    fn steps(&self, x: i32, z: i32, class: u8) -> bool {
        class & 7 == PAVEMENT && self.cell(x, z).is_some_and(|k| self.tread(k))
    }

    /// Whether sample `k` is a tread: a pavement's marked STEPS, among steps, with no road within a metre, so the foot of
    /// every flight is a ramped pavement with its kerb, and a kerb that settles road beside it never meets a tread.
    fn tread(&self, k: usize) -> bool {
        let step = |k: usize| self.class[k] & (7 | STEPS) == PAVEMENT | STEPS;
        let tw = self.tw as usize;
        let (i, j) = (k % tw, k / tw);
        // And steps all round it: a lone sample at a flight's edge is paving, not a slab standing out of it.
        step(k) && i > 0 && j > 0 && i + 1 < tw && j + 1 < tw
            && [k - tw - 1, k - tw, k - tw + 1, k - 1, k + 1, k + tw - 1, k + tw, k + tw + 1].into_iter().all(step)
            && !self.road_within(k, 2)
    }

    /// What the ground is at a column, and the colour of its top. Road against pavement is settled between samples,
    /// so a kerb runs straight and not in steps of half a metre.
    fn surface(&self, x: i32, z: i32) -> (u8, u8) {
        let (c, t, _) = self.surface_inner(x, z, None);
        (c, t)
    }

    #[inline]
    fn is_restored_sidewalk(&self, k: usize) -> bool {
        let word = k >> 6;
        word < self.restored_sidewalk.len() && (self.restored_sidewalk[word] >> (k & 63)) & 1 != 0
    }

    /// Surface classification overridden by surveyed vector kerbs (`sdf < 0` = ROAD, `sdf >= 0` = PAVEMENT)
    /// whenever the tile sample is ROAD or PAVEMENT, leaving grass, water, yards and buildings untouched (#150).
    fn surface_with_kerbs(&self, x: i32, z: i32, kerb_sdf: Option<f32>) -> (u8, u8, Option<f32>) {
        self.surface_inner(x, z, kerb_sdf)
    }

    /// Returns true when a `ROAD` cell lies on the `PAVEMENT` (`signed > 0`) side of a surveyed kerb
    /// with continuous `ROAD` back to that kerb and `PAVEMENT` within `KERB_BLEED_REACH` beyond it (raster bleed).
    fn is_raster_bleed(&self, px: f32, pz: f32, hit: KerbHit) -> bool {
        if hit.signed <= 0.0 || hit.signed > KERB_BLEED_REACH {
            return false;
        }
        let (dx, dz) = (px - hit.cx, pz - hit.cz);
        let dist = hit.signed.max(1e-3);
        let (ux, uz) = (dx / dist, dz / dist);
        let mut d = 5.0f32;
        while d < dist - 2.0 {
            let sx = (hit.cx + ux * d).floor() as i32;
            let sz = (hit.cz + uz * d).floor() as i32;
            if !self.cell(sx, sz).is_some_and(|k| self.class[k] & 7 == ROAD) {
                return false;
            }
            d += 5.0;
        }
        let mut out = dist + 5.0;
        while out <= KERB_BLEED_REACH + 5.0 {
            let sx = (hit.cx + ux * out).floor() as i32;
            let sz = (hit.cz + uz * out).floor() as i32;
            if let Some(k) = self.cell(sx, sz) {
                let s = self.class[k] & 7;
                if s == PAVEMENT {
                    return true;
                }
                if s != ROAD {
                    return false;
                }
            } else {
                return false;
            }
            out += 5.0;
        }
        false
    }

    /// Smoothed 3x3 tent-filtered `ROAD` fraction across `{ROAD, PAVEMENT}` boundaries when no surveyed kerb is present.
    /// Returns `None` if the 2x2 cell contains non-street classes or the 4x4 window has no `ROAD <-> PAVEMENT` transition.
    fn unkerbed_road_at(&self, px: f32, pz: f32) -> Option<f32> {
        if self.tw < 4 {
            return None;
        }
        let half = self.tstep as f32 / 2.0;
        let fx = (px - self.tx0 as f32 - half) / self.tstep as f32;
        let fz = (pz - self.tz0 as f32 - half) / self.tstep as f32;
        let (i, j) = ((fx.floor() as i32).clamp(0, self.tw - 2), (fz.floor() as i32).clamp(0, self.tw - 2));
        let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
        let tw = self.tw as usize;
        let is_street = |c: u8| matches!(c & 7, ROAD | PAVEMENT) && (c & (7 | STEPS) != PAVEMENT | STEPS);
        for dj in 0..=1i32 {
            let row = (j + dj) as usize * tw;
            for di in 0..=1i32 {
                if !is_street(self.class[row + (i + di) as usize]) {
                    return None;
                }
            }
        }
        let (mut any_road, mut any_pave) = (false, false);
        for dj in -1..=2i32 {
            let nj = (j + dj).clamp(0, self.tw - 1) as usize;
            let row = nj * tw;
            for di in -1..=2i32 {
                let ni = (i + di).clamp(0, self.tw - 1) as usize;
                let c = self.class[row + ni];
                if !is_street(c) { continue; }
                if c & 7 == ROAD { any_road = true; } else { any_pave = true; }
            }
        }
        if !any_road || !any_pave {
            return None;
        }
        let smooth_corner = |ci: i32, cj: i32| -> f32 {
            let (mut road_w, mut tot_w) = (0.0f32, 0.0f32);
            for oj in -1..=1i32 {
                let nj = cj + oj;
                if nj < 0 || nj >= self.tw { continue; }
                let wy = if oj == 0 { 2.0 } else { 1.0 };
                let row = nj as usize * tw;
                for oi in -1..=1i32 {
                    let ni = ci + oi;
                    if ni < 0 || ni >= self.tw { continue; }
                    let c = self.class[row + ni as usize];
                    if !is_street(c) { continue; }
                    let w = wy * if oi == 0 { 2.0 } else { 1.0 };
                    tot_w += w;
                    if c & 7 == ROAD { road_w += w; }
                }
            }
            if tot_w > 0.0 { road_w / tot_w } else { 0.0 }
        };
        let s00 = smooth_corner(i, j);
        let s10 = smooth_corner(i + 1, j);
        let s01 = smooth_corner(i, j + 1);
        let s11 = smooth_corner(i + 1, j + 1);
        let r0 = s00 + (s10 - s00) * u;
        let r1 = s01 + (s11 - s01) * u;
        Some(r0 + (r1 - r0) * v)
    }

    // At Hyde and Lombard a surveyed arc runs into the building. Its 1.8 m
    // band cut the walk in two. Keep the raster edge for projections inside
    // a lot or within 1.2 m of a wall on pavement separated from the road
    // by a full raster sample. A surveyed edge beside road still wins.
    #[inline]
    fn accepts_kerb(&self, x: i32, z: i32) -> bool {
        let Some(k) = self.cell(x, z) else { return true };
        let class = self.class[k] & 7;
        class != YARD && !(class == PAVEMENT && !self.road_within(k, 1)
            && self.building_idx(x, z).is_some_and(|(_, p)| p.inside || p.far < 12.0))
    }

    #[inline]
    fn street_edge(&self, hit: KerbHit) -> Option<f32> {
        (hit.signed >= 0.0 || self.accepts_kerb(hit.cx.floor() as i32, hit.cz.floor() as i32))
            .then_some(hit.signed)
    }

    fn resolve_kerb_slice(&self, kerbs: &[KerbEval], x: i32, z: i32) -> Option<f32> {
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        if let Some(hit) = signed_distance_in_slice_reach(kerbs, px, pz, KERB_REACH) {
            return self.street_edge(hit);
        }
        if self.cell(x, z).is_some_and(|k| self.class[k] & 7 == ROAD) {
            if let Some(hit) = signed_distance_in_slice_reach(kerbs, px, pz, KERB_BLEED_REACH) {
                if self.is_raster_bleed(px, pz, hit) {
                    return Some(hit.signed);
                }
            }
        }
        None
    }

    fn resolve_kerb_global(&self, kb: &Kerbs, x: i32, z: i32) -> Option<f32> {
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        if let Some(hit) = kb.signed_distance_within(px, pz, KERB_REACH) {
            return self.street_edge(hit);
        }
        if self.cell(x, z).is_some_and(|k| self.class[k] & 7 == ROAD) {
            if let Some(hit) = kb.signed_distance_within(px, pz, KERB_BLEED_REACH) {
                if self.is_raster_bleed(px, pz, hit) {
                    return Some(hit.signed);
                }
            }
        }
        None
    }

    fn surface_inner(&self, x: i32, z: i32, kerb_sdf: Option<f32>) -> (u8, u8, Option<f32>) {
        let Some(here) = self.cell(x, z) else { return (GRASS_HERE, 0, None) };
        let (c, tint) = (self.class[here], self.tint[here]);
        let sort = c & 7;
        // A kerb settles where road meets pavement. It never lays road where the bake has none within a metre, as along
        // the kerbs of a paper street or a stairway (#364).
        let kerb_sdf = kerb_sdf.filter(|_| sort != PAVEMENT || self.is_restored_sidewalk(here) || self.road_within(here, 2));
        // A sample settled as another surface keeps its leaves, its building and its paint, but not what only its own
        // surface means: a kerb (128), and on pavement the steps (64), which on a road would be a rail.
        let settled = |surface: u8| if surface == sort { c & !7 } else if sort == PAVEMENT { c & !(135 | STEPS) } else { c & !135 };
        // Street kerb override (`ROAD <-> PAVEMENT`) owns the kerb strip (`sdf < 1.0`).
        // Past 1 cell inside the sidewalk (`sdf >= 1.0`) or without a kerb, smooth diagonal
        // `PAVEMENT <-> GRASS_HERE / YARD` plaza/park borders at 10 cm cell precision instead of 50 cm staircases.
        if (sort == ROAD || sort == PAVEMENT) && kerb_sdf.is_some_and(|s| s < 1.0) {
            let sdf = kerb_sdf.unwrap();
            let surface = if sdf < 0.0 { ROAD } else { PAVEMENT };
            let flags = settled(surface);
            return (flags | surface, tint, Some(sdf));
        }
        if matches!(sort, PAVEMENT | GRASS_HERE | YARD) && self.tw >= 2 {
            let half = self.tstep as f32 / 2.0;
            let (fx, fz) = (((x - self.tx0) as f32 + 0.5 - half) / self.tstep as f32, ((z - self.tz0) as f32 + 0.5 - half) / self.tstep as f32);
            let (i, j) = ((fx.floor() as i32).clamp(0, self.tw - 2), (fz.floor() as i32).clamp(0, self.tw - 2));
            let tw = self.tw as usize;
            let k00 = j as usize * tw + i as usize;
            let idxs = [k00, k00 + 1, k00 + tw, k00 + tw + 1];
            let s = [
                self.class[idxs[0]] & 7,
                self.class[idxs[1]] & 7,
                self.class[idxs[2]] & 7,
                self.class[idxs[3]] & 7,
            ];
            let all_soft = s.iter().all(|&v| matches!(v, PAVEMENT | GRASS_HERE | YARD));
            let mixed = s[0] != s[1] || s[0] != s[2] || s[0] != s[3];
            if all_soft && mixed {
                let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
                let w = [(1.0 - u) * (1.0 - v), u * (1.0 - v), (1.0 - u) * v, u * v];
                let (mut wp, mut wg, mut wy) = (0.0f32, 0.0f32, 0.0f32);
                for m in 0..4 {
                    match s[m] {
                        PAVEMENT => wp += w[m],
                        GRASS_HERE => wg += w[m],
                        YARD => wy += w[m],
                        _ => {}
                    }
                }
                let surface = if wp >= wg && wp >= wy {
                    PAVEMENT
                } else if wy >= wg {
                    YARD
                } else {
                    GRASS_HERE
                };
                let flags = settled(surface);
                let out_tint = if surface == YARD && sort != YARD {
                    let (mut best_w, mut best_t) = (-1.0f32, tint);
                    for m in 0..4 {
                        if s[m] == YARD && w[m] > best_w {
                            best_w = w[m];
                            best_t = self.tint[idxs[m]];
                        }
                    }
                    best_t
                } else {
                    tint
                };
                return (flags | surface, out_tint, kerb_sdf.filter(|_| surface == PAVEMENT));
            }
        }
        if sort == ROAD || sort == PAVEMENT {
            if let Some(sdf) = kerb_sdf {
                let surface = if sdf < 0.0 { ROAD } else { PAVEMENT };
                let flags = settled(surface);
                return (flags | surface, tint, Some(sdf));
            }
            if let Some(road) = self.unkerbed_road_at(x as f32 + 0.5, z as f32 + 0.5) {
                let surface = if road > 0.5 { ROAD } else { PAVEMENT };
                let flags = settled(surface);
                return (flags | surface, tint, None);
            }
            let half = self.tstep as f32 / 2.0;
            let (fx, fz) = (((x - self.tx0) as f32 + 0.5 - half) / self.tstep as f32, ((z - self.tz0) as f32 + 0.5 - half) / self.tstep as f32);
            let (i, j) = ((fx.floor() as i32).clamp(0, self.tw - 2), (fz.floor() as i32).clamp(0, self.tw - 2));
            let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
            let tw = self.tw as usize;
            let k00 = j as usize * tw + i as usize;
            let (a, b, d0, d1) = (
                (self.class[k00] & 7 == ROAD) as i32 as f32,
                (self.class[k00 + 1] & 7 == ROAD) as i32 as f32,
                (self.class[k00 + tw] & 7 == ROAD) as i32 as f32,
                (self.class[k00 + tw + 1] & 7 == ROAD) as i32 as f32,
            );
            let road = a + (b - a) * u + (d0 + (d1 - d0) * u - (a + (b - a) * u)) * v;
            let surface = if road > 0.5 { ROAD } else { PAVEMENT };
            let flags = settled(surface);
            return (flags | surface, tint, None);
        }
        (c, tint, None)
    }

    /// Borrow measured road brightness from nearby ROAD samples when a surveyed kerb reclassifies a 50 cm PAVEMENT
    /// pixel back to ROAD (or paints the road half of a kerb-straddling sub-cell column), avoiding dark OWN triangles.
    #[allow(dead_code)]
    fn nearby_asphalt(&self, x: i32, z: i32) -> Option<u8> {
        let here = self.cell(x, z)?;
        let tw = self.tw as usize;
        let (ci, cj) = ((here % tw) as i32, (here / tw) as i32);
        for rad in [1i32, 2] {
            let (mut sum, mut count) = (0u32, 0u32);
            for dj in -rad..=rad {
                let nj = cj + dj;
                if nj < 0 || nj >= self.tw { continue; }
                let row = (nj as usize) * tw;
                for di in -rad..=rad {
                    let ni = ci + di;
                    if ni < 0 || ni >= self.tw { continue; }
                    let k = row + ni as usize;
                    let c = self.class[k];
                    let t = self.tint[k];
                    if c & 159 == 128 && (1..=15).contains(&t) {
                        sum += t as u32;
                        count += 1;
                    }
                }
            }
            if count > 0 {
                return Some(((sum + count / 2) / count) as u8);
            }
        }
        if !self.under_leaf_road.is_empty() {
            return Some(self.under_leaf_road[(here / tw / 16) * tw.div_ceil(16) + (here % tw) / 16]);
        }
        None
    }

    #[inline]
    fn in_skybridge(&self, bldg: usize, x: f32, z: f32, margin: f32) -> bool {
        self.skybridges.iter().any(|s| s.contains(bldg, x, z, margin))
    }

    /// True if `(x, z)` sits inside a skybridge span whose perpendicular neighbours (2.2 m outside both edges
    /// from the span centreline, checking adjacent loaded fine packs across tile seams) are ROAD.
    fn skybridge_over_road(&self, packs: &[Pack], bldg: usize, x: i32, z: i32) -> bool {
        let (fx, fz) = (x as f32 + 0.5, z as f32 + 0.5);
        let cls_at = |px: f32, pz: f32| -> u8 {
            let (xi, zi) = (px.floor() as i32, pz.floor() as i32);
            if let Some(here) = self.cell(xi, zi) {
                return if self.is_restored_sidewalk(here) { ROAD } else { self.class[here] & 7 };
            }
            for q in packs {
                if q.tstep > 0 && q.tstep <= 10 && !q.class.is_empty() {
                    if let Some(here) = q.cell(xi, zi) {
                        return if q.is_restored_sidewalk(here) { ROAD } else { q.class[here] & 7 };
                    }
                }
            }
            self.surface(xi, zi).0 & 7
        };
        for s in &self.skybridges {
            if !s.contains(bldg, fx, fz, 0.0) {
                continue;
            }
            // Project onto the span centreline before stepping perpendicular so wide skybridges (up to 15 m)
            // always sample outside both opposite faces instead of stepping back inside the span.
            let t = (fx - s.ax) * s.ux + (fz - s.az) * s.uz;
            let (mx, mz) = (s.ax + s.ux * t, s.az + s.uz * t);
            let out_d = s.half_w + 22.0;
            let (nx, nz) = (-s.uz, s.ux);
            let c1 = cls_at(mx - nx * out_d, mz - nz * out_d);
            let c2 = cls_at(mx + nx * out_d, mz + nz * out_d);
            if c1 == ROAD && c2 == ROAD {
                return true;
            }
        }
        false
    }

    /// The building a column is in, or the nearest one it is just outside of, with where on its outline.
    #[allow(dead_code)]
    fn building(&self, x: i32, z: i32) -> Option<(&Building, Probe)> {
        self.building_idx(x, z).map(|(i, p)| (&self.buildings[i], p))
    }

    // Only cell construction needs the storefront. Keep collision broad-phase
    // queries and distant massing free of the extra ground sample.
    fn facade_idx(&self, x: i32, z: i32, size: i32) -> Option<(usize, Probe)> {
        let (i, mut p) = self.building_idx(x, z)?;
        if size <= 2 && is_style_c() && (!p.inside || p.far < frontage::Shop::depth(size)) {
            frontage::fit(self, &self.buildings[i], &mut p);
            p.escape_min = frontage::escape_min(self, &self.buildings[i], &p);
        } else if size <= 2 && is_style_c() && p.looks >> 24 & 8 != 0 && p.far < 6.5 {
            // The back of a recessed stoop can be deeper than the shop cut.
            frontage::fit(self, &self.buildings[i], &mut p);
        }
        Some((i, p))
    }

    fn building_idx(&self, x: i32, z: i32) -> Option<(usize, Probe)> {
        let patch = (((z - self.gz0) >> PATCH).clamp(0, self.pw - 1) * self.pw + ((x - self.gx0) >> PATCH).clamp(0, self.pw - 1)) as usize;
        let mut best: Option<(usize, Probe)> = None;
        for &i in self.near.get(patch) {
            let bi = i as usize;
            let b = &self.buildings[bi];
            if x < b.low[0] - OUT || z < b.low[1] - OUT || x > b.high[0] + OUT || z > b.high[1] + OUT {
                continue;
            }
            let p = self.probe(b, x, z);
            if p.inside {
                return Some((bi, p));
            }
            if p.far < (if p.looks >> 24 != 0 || (is_style_c() && b.home && p.looks & 2 != 0) { OUT } else { 8 }) as f32 && best.as_ref().is_none_or(|(_, q)| p.far < q.far) {
                best = Some((bi, p));
            }
        }
        best
    }

    /// Fast point-in-polygon check against a building's rings (no edge projection or sqrt).
    #[inline]
    fn point_inside(&self, b: &Building, x: i32, z: i32) -> bool {
        if x < b.low[0] || z < b.low[1] || x > b.high[0] || z > b.high[1] {
            return false;
        }
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        let own = &self.verts[b.first..b.first + b.count];
        let mut inside = false;
        let mut start = 0usize;
        for i in 0..own.len() {
            let a = own[i];
            let last = a[2] & 4 != 0 || i == own.len() - 1;
            let c = if last { own[start] } else { own[i + 1] };
            let (ax, az, cx, cz) = (a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32);
            if (az > pz) != (cz > pz) && px < ax + (pz - az) / (cz - az) * (cx - ax) {
                inside = !inside;
            }
            if last {
                start = i + 1;
            }
        }
        inside
    }

    /// Returns the building containing `(x, z)` and its full `Probe`, skipping edge distance calculations on non-containing buildings.
    fn building_inside(&self, x: i32, z: i32) -> Option<(usize, Probe)> {
        let patch = (((z - self.gz0) >> PATCH).clamp(0, self.pw - 1) * self.pw + ((x - self.gx0) >> PATCH).clamp(0, self.pw - 1)) as usize;
        for &i in self.near.get(patch) {
            let bi = i as usize;
            let b = &self.buildings[bi];
            if self.point_inside(b, x, z) {
                return Some((bi, self.probe(b, x, z)));
            }
        }
        None
    }

    /// Where a column is against a building's outline: in it or not (a ring inside a ring is a yard), how far from
    /// its nearest side, how far along that side, how long the side is, what it looks at, and the nearest point of it.
    fn probe(&self, b: &Building, x: i32, z: i32) -> Probe {
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        let own = &self.verts[b.first..b.first + b.count];
        let lens = &self.edge_len[b.first..b.first + b.count];
        let mut p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: f32::MAX, along: 0.0, round: 0.0, long: 0.0, looks: 0, side: 0, on: [0.0; 2] };
        let mut best_far2 = f32::MAX;
        let (mut start, mut run) = (0, 0.0f32);
        for i in 0..own.len() {
            let a = own[i];
            let last = a[2] & 4 != 0 || i == own.len() - 1;
            let c = if last { own[start] } else { own[i + 1] };
            let before = run;
            let (ax, az, cx, cz) = (a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32);
            if (az > pz) != (cz > pz) && px < ax + (pz - az) / (cz - az) * (cx - ax) {
                p.inside = !p.inside;
            }
            let long = lens[i];
            run = if last { 0.0 } else { run + long };
            if last {
                start = i + 1;
            }
            if long < 0.5 {
                continue;
            }
            let (dx, dz) = (cx - ax, cz - az);
            let t = (((px - ax) * dx + (pz - az) * dz) / (long * long)).clamp(0.0, 1.0);
            let (qx, qz) = (ax + dx * t, az + dz * t);
            let far2 = (px - qx) * (px - qx) + (pz - qz) * (pz - qz);
            if far2 < best_far2 {
                best_far2 = far2;
                p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: p.inside, far: far2, along: t * long, round: before + t * long, long, looks: a[2], side: (b.first + i) as u32, on: [qx, qz] };
            }
        }
        if best_far2 < f32::MAX {
            p.far = best_far2.sqrt();
        }
        p
    }

    /// Vertical intervals cut by visible street furniture in one column. Sample
    /// a narrow wire across the cell width so a diagonal remains connected.
    fn fixture_spans(&self, x: i32, z: i32, size: i32) -> Vec<FixtureSpan> {
        let mut spans = Vec::new();
        if size > 8 || self.fixtures_near.is_empty() { return spans; }
        let px = ((x-self.gx0)>>PATCH).clamp(0,self.pw-1);
        let pz = ((z-self.gz0)>>PATCH).clamp(0,self.pw-1);
        for &i in self.fixtures_near.get((pz * self.pw + px) as usize) {
            let r = self.fixtures[i as usize];
            if furniture::left_out(&r) { continue; }
            spans.extend(rod_span(r, x, z, size));
        }
        spans
    }

    /// Sample just inside the street edge. Both sector generation and
    /// individual queries use the same wall and stepped-roof decision.
    fn projection_roof(&self, bi: usize, probe: &Probe, x: i32, z: i32) -> Option<(i32, bool)> {
        if self.in_skybridge(bi, probe.on[0], probe.on[1], 4.0) { return None; }
        let far = probe.far.max(0.01);
        let ux = (probe.on[0] - (x as f32 + 0.5)) / far;
        let uz = (probe.on[1] - (z as f32 + 0.5)) / far;
        let near = || self.top((probe.on[0] + ux * 4.0) as i32, (probe.on[1] + uz * 4.0) as i32);
        let roof = if probe.looks & 128 != 0 {
            (probe.looks >> 8) as i16 as i32
        } else if probe.looks >> 24 & 2 != 0 {
            self.eave_near(probe.on, [ux, uz]).or_else(near)?
        } else {
            near()?
        };
        // A cell projecting past a vertex can catch a sliver of clear roof
        // between steps and leave a detached cap. Project the half-cell onto
        // the wall tangent (-uz, ux). Street rails mitre compatible returns.
        let past_end = probe.house.family != Family::Legacy
            && probe.along.min(probe.long - probe.along) < 0.5 * (ux.abs() + uz.abs());
        Some((roof, past_end || self.stepped_eave(&self.buildings[bi], probe.on, [ux, uz], roof)))
    }

    // Avoid floating cornices when a gable or upper storey rises behind
    // the street eave. Probe 1.6 m and 3.6 m behind the wall (#60).
    fn stepped_eave(&self, b: &Building, on: [f32; 2], inward: [f32; 2], roof: i32) -> bool {
        roof - b.base < 44 || [16.0, 36.0].into_iter().any(|d| {
            self.top((on[0] + inward[0] * d) as i32, (on[1] + inward[1] * d) as i32)
                .is_some_and(|h| h > roof + 8)
        })
    }

    /// How high a front's wall stands near where a column meets it (`on`, with `inward` a unit step into the
    /// building), where no eave was surveyed: the middle of five readings of the roof 0.4 m in from the outline,
    /// 0.6 m apart along it. Read once a column, a corniced front's cornice followed the lidar's returns up and
    /// down in teeth (#450); 17% of the corniced street edges in the panel's tiles have no surveyed eave.
    fn eave_near(&self, on: [f32; 2], inward: [f32; 2]) -> Option<i32> {
        let mut seen: Vec<i32> = [-12.0f32, -6.0, 0.0, 6.0, 12.0].iter().filter_map(|&k| {
            self.top((on[0] + inward[0] * 6.0 - inward[1] * k) as i32, (on[1] + inward[1] * 6.0 + inward[0] * k) as i32)
        }).collect();
        if seen.len() < 3 {
            return None;
        }
        seen.sort_unstable();
        Some(seen[seen.len() / 2])
    }

    /// The trunk nearest a column, if one stands within reach: how far off it is, and the trunk.
    #[allow(dead_code)]
    fn trunk(&self, x: i32, z: i32) -> Option<(f32, [i32; 4])> {
        let patch = (((z - self.gz0) >> PATCH).clamp(0, self.pw - 1) * self.pw + ((x - self.gx0) >> PATCH).clamp(0, self.pw - 1)) as usize;
        let far = |t: &[i32; 4]| (x - t[0]) * (x - t[0]) + (z - t[1]) * (z - t[1]);
        self.stems.get(patch).iter().map(|&i| self.trunks[i as usize]).min_by_key(far).filter(|t| far(t) <= REACH * REACH).map(|t| ((far(&t) as f32).sqrt(), t))
    }

    /// Median canopy radius (in 10 cm cells) around `(x, z)` along 8 compass rays on the 0.5 m grid.
    fn measured_canopy_radius(&self, x: i32, z: i32) -> i32 {
        if self.tstep <= 0 || self.tw <= 0 {
            return 0;
        }
        let ci = (x - self.tx0).div_euclid(self.tstep);
        let cj = (z - self.tz0).div_euclid(self.tstep);
        if ci < 0 || cj < 0 || ci >= self.tw || cj >= self.tw {
            return 0;
        }
        const DIRS8: [(i32, i32); 8] = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)];
        let tw = self.tw as usize;
        let mut radii = [0i32; 8];
        for (d, &(dx, dz)) in DIRS8.iter().enumerate() {
            let mut r = 0;
            for step in 1..=8 {
                let ni = ci + dx * step;
                let nj = cj + dz * step;
                if ni < 0 || nj < 0 || ni >= self.tw || nj >= self.tw {
                    break;
                }
                let k = nj as usize * tw + ni as usize;
                if self.class[k] & CANOPY == 0 || self.top[k] == NONE {
                    break;
                }
                r = step;
            }
            let dist = if dx != 0 && dz != 0 { (r as f32 * 1.4142 * self.tstep as f32).round() as i32 } else { r * self.tstep };
            radii[d] = dist;
        }
        radii.sort_unstable();
        (radii[3] + radii[4]) / 2
    }

    /// True if `(x, z)` has at least 4 `CANOPY` samples in a `(2*rad+1)` square on the top grid.
    fn has_canopy_near(&self, x: i32, z: i32, rad: i32) -> bool {
        if self.tstep <= 0 || self.tw <= 0 {
            return false;
        }
        let ci = (x - self.tx0).div_euclid(self.tstep);
        let cj = (z - self.tz0).div_euclid(self.tstep);
        if ci < 0 || cj < 0 || ci >= self.tw || cj >= self.tw {
            return false;
        }
        let tw = self.tw as usize;
        let mut cnt = 0;
        for dj in -rad..=rad {
            let nj = cj + dj;
            if nj < 0 || nj >= self.tw { continue; }
            for di in -rad..=rad {
                let ni = ci + di;
                if ni < 0 || ni >= self.tw { continue; }
                let k = nj as usize * tw + ni as usize;
                if self.class[k] & CANOPY != 0 && self.top[k] != NONE {
                    cnt += 1;
                    if cnt >= 4 { return true; }
                }
            }
        }
        false
    }

    /// Palms and grounded stems can occupy columns without a canopy return.
    #[inline]
    fn has_stem_near(&self, x: i32, z: i32, y: i32) -> bool {
        let patch = (((z - self.gz0) >> PATCH).clamp(0, self.pw - 1) * self.pw + ((x - self.gx0) >> PATCH).clamp(0, self.pw - 1)) as usize;
        for &i in self.stems.get(patch) {
            let t = self.trunks[i as usize];
            if y > t[2] + 8 {
                continue;
            }
            let dx = x - t[0];
            let dz = z - t[1];
            let reach = if t[3] & TRUNK_PALM != 0 { REACH } else { (t[3] & 255) + 1 };
            if dx * dx + dz * dz <= reach * reach {
                return true;
            }
        }
        false
    }

    /// Unified tree/bush/palm column classifier shared between `owned_column` and `column_for_min_y`.
    fn tree_what(
        &self,
        heroes: &[Option<(Hero, f32, f32)>; 2],
        x: i32,
        z: i32,
        g: i32,
        size: i32,
        class: u8,
        tint: u8,
    ) -> Option<TreeWhat> {
        if self.stems.is_empty() && class & CANOPY == 0 {
            return None;
        }
        let on_road = class & 7 == ROAD || self.steps(x, z, class);
        let patch = if !self.stems.is_empty() {
            (((z - self.gz0) >> PATCH).clamp(0, self.pw - 1) * self.pw + ((x - self.gx0) >> PATCH).clamp(0, self.pw - 1)) as usize
        } else {
            0
        };
        let mut best_palm: Option<(i32, [i32; 4])> = None;
        let mut best_broad: Option<(i32, [i32; 4])> = None;
        if !self.stems.is_empty() {
            for &i in self.stems.get(patch) {
                let tr = self.trunks[i as usize];
                let d2 = (x - tr[0]) * (x - tr[0]) + (z - tr[1]) * (z - tr[1]);
                if d2 > REACH * REACH {
                    continue;
                }
                if tr[3] & TRUNK_PALM != 0 {
                    if best_palm.is_none_or(|(b, _)| d2 < b) {
                        best_palm = Some((d2, tr));
                    }
                } else if best_broad.is_none_or(|(b, _)| d2 < b) {
                    best_broad = Some((d2, tr));
                }
            }
        }
        let nearest = match (best_palm, best_broad) {
            (Some((pd, p)), Some((bd, b))) => Some(if pd <= bd { p } else { b }),
            (Some((_, p)), None) => Some(p),
            (None, Some((_, b))) => Some(b),
            (None, None) => None,
        };
        if let Some(stem) = nearest {
            if heroes.iter().flatten().any(|(h, _, _)| {
                h.sort == heroes::CONSERVATORY && {
                    let (u, w) = h.local(stem[0], stem[1], 0.0);
                    heroes::valley_palm_stem(u, w)
                }
            }) {
                return None;
            }
        }
        if let Some((pd2, palm_tr)) = best_palm {
            let p_base_g = self.ground(palm_tr[0], palm_tr[1]);
            let p_tall = palm_tr[2] - p_base_g;
            if p_tall >= 28 {
                let p_reach = palm_reach(palm_tr, p_base_g);
                let broad_closer = best_broad.is_some_and(|(bd2, b_tr)| {
                    if bd2 >= pd2 {
                        return false;
                    }
                    let b_high = (b_tr[2] - g).max(28);
                    let b_meas = (b_tr[3] >> 8) & 255;
                    let b_rim = if b_meas > 0 { b_meas.min(REACH) } else { (b_high as f32 * 0.4).clamp(14.0, REACH as f32).round() as i32 };
                    bd2 <= (b_rim + 2) * (b_rim + 2)
                });
                if !broad_closer {
                    let max_r = (p_reach as f32 * 1.16).ceil() as i32 + 2;
                    if pd2 <= max_r * max_r {
                        return palm_column(palm_tr, p_base_g, x, z, g, size, on_road, tint).map(TreeWhat::Palm);
                    }
                    if pd2 <= (max_r + 8) * (max_r + 8) {
                        // Suppress raw lidar fringe wafers just outside a palm's radiating frond reach.
                        return None;
                    }
                }
            }
        }
        // Suppress broadleaf crowns whose trunk base is erased by an owning landmark so no landmark
        // boundary ever leaves an orphaned floating half-bush overhanging its edge.
        let erased = |tr: [i32; 4]| {
            let (th, th_n) = heroes_at(tr[0], tr[1], size);
            th[..th_n as usize].iter().flatten().any(|&(h, u, w)| {
                let up = (self.ground(tr[0], tr[1]) + 15 - h.at[1]) as f32 * 0.1;
                heroes::owns_world(h.sort, u, up, 1.5, w)
            })
        };
        if best_broad.is_some_and(|(_, tr)| erased(tr)) {
            best_broad = None;
        }
        // A low or missing return limits foliage, but does not interrupt
        // the stem. Use the same wood profile as a complete survey.
        let survey = (class & CANOPY != 0).then(|| self.top(x, z)).flatten();
        let t = survey.unwrap_or(g);
        if t < g + 28 && !on_road {
            if let Some((d2, tr)) = best_broad {
                let stem_r = ((tr[3] & 255) as f32 + 0.5).max(size as f32 * 0.72);
                if d2 as f32 <= stem_r * stem_r {
                    let base = self.ground(tr[0], tr[1]);
                    if tr[2] >= base + 28 {
                        return vegetation::crown(tr, base, x, z, g, g, false, size, tint);
                    }
                }
            }
        }
        if t <= g + 4 { return None; }
        if t >= g + 28 {
            let (_, trunk) = best_broad?;
            let sample = |tr: [i32; 4]| vegetation::crown(tr, self.ground(tr[0], tr[1]), x, z, g, t, on_road, size, tint);
            let near = sample(trunk);
            // The raster records the highest return. When it exceeds the nearest
            // tree, keep its grounded wood and look for an overhanging crown.
            if t > trunk[2] {
                let mut upper: Option<TreeWhat> = None;
                for &i in self.stems.get(patch) {
                    let tr = self.trunks[i as usize];
                    if tr[2] < t || tr[3] & TRUNK_PALM != 0 { continue; }
                    let radius = ((tr[3] >> 8) & 255).min(REACH);
                    if radius != 0 && (tr[0] - x).pow(2) + (tr[1] - z).pow(2) > (radius + 2).pow(2) { continue; }
                    if erased(tr) { continue; }
                    if let Some(crown @ TreeWhat::Crown { foot, top, .. }) = sample(tr) {
                        if foot <= top && top > trunk[2] && upper.is_none_or(|old| top > old.top()) {
                            upper = Some(crown);
                        }
                    }
                }
                if let Some(TreeWhat::Crown { foot, top, tint, edge, trunk: upper_wood, .. }) = upper {
                    let (lower, wood) = match near {
                        Some(TreeWhat::Crown { foot: a, top: b, trunk, .. }) => ((a <= b).then_some([a, b]), trunk),
                        _ => (None, None),
                    };
                    let wood = vegetation::combine_wood(wood, upper_wood, g);
                    return Some(TreeWhat::Crown { foot, top, lower, trunk: wood, tint, edge });
                }
            }
            near
        } else if !on_road {
            Some(TreeWhat::Crown {
                foot: g + 1,
                lower: None,
                top: self.bush_top(x, z, g, t, size),
                trunk: None,
                tint,
                edge: 0.6,
            })
        } else {
            None
        }
    }

    /// Whether `(x, z)` lies inside a surveyed building footprint or within `clear` cells of its exterior wall.
    fn in_building(&self, x: i32, z: i32, clear: f32) -> bool {
        self.building(x, z).is_some_and(|(_, q)| q.inside || q.far < clear)
    }

    /// Nearest off-road spot at street grade, clear of buildings, for relocating a road-standing fixture.
    /// Prefers PAVEMENT (up to 7.2 m); falls back to roadside GRASS/YARD (up to 4.8 m) for park roads without
    /// sidewalks. Insets 40 cm behind the edge so the mast clears the carriageway.
    fn off_road_spot(&self, ox: i32, oz: i32, base_y: i32) -> Option<(i32, i32, i32)> {
        // Exact 16-compass unit directions (no trig calls so wasm and native stay bit-identical).
        const DIRS: [(f32, f32); 16] = [
            (1.0, 0.0), (0.9238795, 0.38268343), (0.70710677, 0.70710677), (0.38268343, 0.9238795),
            (0.0, 1.0), (-0.38268343, 0.9238795), (-0.70710677, 0.70710677), (-0.9238795, 0.38268343),
            (-1.0, 0.0), (-0.9238795, -0.38268343), (-0.70710677, -0.70710677), (-0.38268343, -0.9238795),
            (0.0, -1.0), (0.38268343, -0.9238795), (0.70710677, -0.70710677), (0.9238795, -0.38268343),
        ];
        let valid = |x: i32, z: i32, want_pav: bool| -> bool {
            if self.cell(x, z).is_none() {
                return false;
            }
            let s = self.surface(x, z).0 & 7;
            let ok_surf = if want_pav { s == PAVEMENT } else { s == GRASS_HERE || s == YARD };
            ok_surf && (self.ground(x, z) - base_y).abs() <= 15 && !self.in_building(x, z, 4.0)
        };
        let mut best_pav: Option<(i32, i32, i32, f32, f32)> = None;
        let mut best_verge: Option<(i32, i32, i32, f32, f32)> = None;
        for rad in (4..=72).step_by(4) {
            for &(ux, uz) in &DIRS {
                let nx = ox + (ux * rad as f32).round() as i32;
                let nz = oz + (uz * rad as f32).round() as i32;
                if best_pav.is_none() && valid(nx, nz, true) {
                    best_pav = Some((rad, nx, nz, ux, uz));
                } else if best_verge.is_none() && rad <= 48 && valid(nx, nz, false) {
                    best_verge = Some((rad, nx, nz, ux, uz));
                }
            }
            if best_pav.is_some() {
                break;
            }
        }
        let (nx, nz, ux, uz, want_pav) = match (best_pav, best_verge) {
            (Some(p), Some(v)) if p.0 <= v.0 + 12 => (p.1, p.2, p.3, p.4, true),
            (_, Some(v)) => (v.1, v.2, v.3, v.4, false),
            (Some(p), None) => (p.1, p.2, p.3, p.4, true),
            (None, None) => return None,
        };
        let sx = nx + (ux * 4.0).round() as i32;
        let sz = nz + (uz * 4.0).round() as i32;
        let (fx, fz) = if valid(sx, sz, want_pav) { (sx, sz) } else { (nx, nz) };
        Some((fx, self.ground(fx, fz), fz))
    }

    /// Relocate or remove standing street fixtures whose surveyed/OSM base landed on asphalt (ROAD).
    /// Handles street lamps (mast + bracket arm + luminaire head), stop signs (post + octagon bars),
    /// fire hydrants (body + nozzles + cap), utility poles (mast + crossarm), and sensed poles (mast + span wires).
    fn clean_road_fixtures(&mut self) {
        let orig = self.fixtures.clone();
        let n = orig.len();
        let mut keep = vec![true; n];

        let is_lamp_mast = |r: &[i32; 8]| {
            r[0] == r[3] && r[2] == r[5] && r[6] == 12 && material(r[7] as Kind) == STEEL && r[4] - r[1] >= 60
        };
        // Track already-off-road lamps so a snapped road lamp never stacks on top of an existing corner lamp.
        let mut kept_lamps: Vec<(i32, i32)> = orig
            .iter()
            .filter(|r| is_lamp_mast(r) && self.surface(r[0], r[2]).0 & 7 != ROAD)
            .map(|r| (r[0], r[2]))
            .collect();

        let shift_seg = |seg: &mut [i32; 8], dx: i32, dy: i32, dz: i32| {
            seg[0] += dx; seg[3] += dx;
            seg[1] += dy; seg[4] += dy;
            seg[2] += dz; seg[5] += dz;
        };

        for (i, r) in orig.iter().enumerate() {
            if r[0] != r[3] || r[2] != r[5] {
                continue;
            }
            let (ox, oy, oz) = (r[0], r[1], r[2]);
            let dh = r[4] - r[1];
            if dh < 6 || self.surface(ox, oz).0 & 7 != ROAD {
                continue;
            }

            if is_lamp_mast(r) {
                // Street lamp: mast (r=12, STEEL) + arm (r=5 from oy+79) + luminaire head (r=12, LAMP from arm tip).
                let arms: Vec<usize> = (0..n)
                    .filter(|&j| j != i && orig[j][6] == 5 && orig[j][0] == ox && orig[j][1] == oy + 79 && orig[j][2] == oz)
                    .collect();
                let mut heads: Vec<(usize, usize)> = Vec::new();
                for &j in &arms {
                    let a = orig[j];
                    for k in 0..n {
                        if orig[k][6] == 12 && material(orig[k][7] as Kind) == LAMP
                            && orig[k][0] == a[3] && orig[k][1] == a[4] && orig[k][2] == a[5]
                        {
                            heads.push((j, k));
                        }
                    }
                }
                let spot = self.off_road_spot(ox, oz, oy).filter(|&(fx, _, fz)| {
                    !kept_lamps.iter().any(|&(lx, lz)| (lx - fx) * (lx - fx) + (lz - fz) * (lz - fz) <= 25 * 25)
                });
                if let Some((fx, fy, fz)) = spot {
                    kept_lamps.push((fx, fz));
                    self.fixtures[i] = [fx, fy, fz, fx, fy + dh, fz, r[6], r[7]];
                    // Re-aim arm and luminaire back over the carriageway instead of into a building behind the sidewalk.
                    let (vx, vz) = ((ox - fx) as f32, (oz - fz) as f32);
                    let len = (vx * vx + vz * vz).sqrt().max(1.0);
                    let (ux, uz) = (vx / len, vz / len);
                    let (ax2, ay2, az2) = (fx + (13.0 * ux).round() as i32, fy + 85, fz + (13.0 * uz).round() as i32);
                    let (hx2, hz2) = (fx + (18.0 * ux).round() as i32, fz + (18.0 * uz).round() as i32);
                    for &j in &arms {
                        self.fixtures[j] = [fx, fy + 79, fz, ax2, ay2, az2, orig[j][6], orig[j][7]];
                    }
                    for &(_, k) in &heads {
                        self.fixtures[k] = [ax2, ay2, az2, hx2, ay2, hz2, orig[k][6], orig[k][7]];
                    }
                } else {
                    keep[i] = false;
                    for &j in &arms { keep[j] = false; }
                    for &(_, k) in &heads { keep[k] = false; }
                }
            } else if r[6] == 5 && dh >= 20 {
                // Stop sign: post (r=5) + horizontal octagon bars (r=5) around its top.
                let bars: Vec<usize> = (0..n)
                    .filter(|&j| {
                        j != i && orig[j][6] == 5
                            && (orig[j][0] != orig[j][3] || orig[j][2] != orig[j][5])
                            && ((orig[j][0] + orig[j][3]) / 2 - ox).abs() <= 4
                            && ((orig[j][2] + orig[j][5]) / 2 - oz).abs() <= 4
                            && orig[j][1] >= oy && orig[j][1] <= r[4] + 4
                    })
                    .collect();
                if let Some((fx, fy, fz)) = self.off_road_spot(ox, oz, oy) {
                    let (dx, dy, dz) = (fx - ox, fy - oy, fz - oz);
                    shift_seg(&mut self.fixtures[i], dx, dy, dz);
                    for j in bars { shift_seg(&mut self.fixtures[j], dx, dy, dz); }
                } else {
                    keep[i] = false;
                    for j in bars { keep[j] = false; }
                }
            } else if r[6] == 15 && dh == 7 {
                // Fire hydrant: body (r=15, dh=7) + cross nozzles (r=10 at oy+4) + cap (r=12 at oy+7..oy+8).
                let parts: Vec<usize> = (0..n)
                    .filter(|&j| {
                        j != i && (
                            (orig[j][6] == 10 && orig[j][1] == oy + 4 && orig[j][4] == oy + 4
                                && (orig[j][0] + orig[j][3]) / 2 == ox && orig[j][2] == oz && orig[j][5] == oz)
                            || (orig[j][6] == 12 && orig[j][0] == ox && orig[j][3] == ox
                                && orig[j][2] == oz && orig[j][5] == oz && orig[j][1] == oy + 7 && orig[j][4] == oy + 8)
                        )
                    })
                    .collect();
                if let Some((fx, fy, fz)) = self.off_road_spot(ox, oz, oy) {
                    let (dx, dy, dz) = (fx - ox, fy - oy, fz - oz);
                    shift_seg(&mut self.fixtures[i], dx, dy, dz);
                    for j in parts { shift_seg(&mut self.fixtures[j], dx, dy, dz); }
                } else {
                    keep[i] = false;
                    for j in parts { keep[j] = false; }
                }
            } else if r[6] == 16 && dh >= 60 {
                // Utility pole (OSM pole / metalPole): mast (r=16, dh=96) + crossarm (r=8 at oy+88).
                let cross: Vec<usize> = (0..n)
                    .filter(|&j| {
                        j != i && orig[j][6] == 8 && orig[j][1] == oy + 88 && orig[j][4] == oy + 88
                            && ((orig[j][0] + orig[j][3]) / 2 - ox).abs() <= 1
                            && ((orig[j][2] + orig[j][5]) / 2 - oz).abs() <= 1
                    })
                    .collect();
                if let Some((fx, fy, fz)) = self.off_road_spot(ox, oz, oy) {
                    let (dx, dy, dz) = (fx - ox, fy - oy, fz - oz);
                    shift_seg(&mut self.fixtures[i], dx, dy, dz);
                    for j in cross { shift_seg(&mut self.fixtures[j], dx, dy, dz); }
                } else {
                    keep[i] = false;
                    for j in cross { keep[j] = false; }
                }
            } else if r[6] == 14 && material(r[7] as Kind) == WOOD && dh >= 40 {
                // Sensed pole (r=14, WOOD) + attached overhead span wire endpoints (r=3 at top-4).
                let attach = (ox, r[4] - 4, oz);
                if let Some((fx, fy, fz)) = self.off_road_spot(ox, oz, oy) {
                    let (dx, dy, dz) = (fx - ox, fy - oy, fz - oz);
                    shift_seg(&mut self.fixtures[i], dx, dy, dz);
                    for j in 0..n {
                        if orig[j][6] == 3 {
                            if (orig[j][0], orig[j][1], orig[j][2]) == attach {
                                self.fixtures[j][0] += dx;
                                self.fixtures[j][1] += dy;
                                self.fixtures[j][2] += dz;
                            }
                            if (orig[j][3], orig[j][4], orig[j][5]) == attach {
                                self.fixtures[j][3] += dx;
                                self.fixtures[j][4] += dy;
                                self.fixtures[j][5] += dz;
                            }
                        }
                    }
                } else {
                    keep[i] = false;
                    for j in 0..n {
                        if orig[j][6] == 3
                            && ((orig[j][0], orig[j][1], orig[j][2]) == attach
                                || (orig[j][3], orig[j][4], orig[j][5]) == attach)
                        {
                            keep[j] = false;
                        }
                    }
                }
            }
        }

        let mut idx = 0usize;
        self.fixtures.retain(|_| {
            let k = keep[idx];
            idx += 1;
            k
        });
    }
}

#[derive(Clone, Copy, Default)]
struct Probe {
    shop: Option<frontage::Shop>,
    escape_min: i32,
    house: frontage::House,
    inside: bool,
    far: f32,
    along: f32,
    /// How far round its ring from the ring's first corner.
    round: f32,
    long: f32,
    looks: i32,
    side: u32,
    on: [f32; 2],
}

/// Per-window night lighting state encoded in `GLASS` colour indices `248..=255` (#352).
/// Daytime `paint()` and `glassTint()` treat `ci >= 248` on `GLASS` identically to `OWN`, while
/// nighttime shading (`windowGlow()` in `march-shade.ts` and `gi-world.ts`) lights or darkens
/// every cell of the same `(building, side, floor, bay)` coherently instead of slicing windows
/// across an arbitrary world grid.
const WINDOW_UNLIT: u8 = 248;

#[inline]
fn window_glass(seed: u32, side: u32, floor: i32, bay: i32, storefront: bool) -> Kind {
    let h = hash3(bay, floor, side as i32, seed ^ 0x517c_c1b7);
    let pct = h % 100;
    let lit_chance = if storefront { 48 } else { 32 };
    if pct >= lit_chance {
        return kind(GLASS, WINDOW_UNLIT);
    }
    let style = (h >> 8) % 100;
    let ci = if storefront {
        if style < 55 { 254 } else { 255 }
    } else if style < 28 {
        249 // dim warm amber
    } else if style < 62 {
        250 // mid warm tungsten
    } else if style < 82 {
        251 // bright warm gold
    } else if style < 93 {
        252 // soft warm white
    } else {
        253 // cool blue-white (TV / daylight lamp)
    };
    kind(GLASS, ci)
}

/// Geometry of a 1-storey recessed residential entry stoop alcove on a street front (#834).
#[derive(Clone, Copy)]
struct StoopSpec {
    center: f32,
    half_w: f32,
    depth: f32,
    portal_h: i32,
    landing_y: i32,
}

/// Computes the Voronoi-safe recessed entry stoop geometry for a residential `detail & 8` street front.
/// Keeping `depth < min(left_margin, right_margin) - 0.5` ensures every carved cell inside `What::In`
/// still probes to this street edge rather than clipping an adjacent party wall or garage bay.
#[inline]
fn stoop_spec(b: &Building, p: &Probe, wall_h_over_ground: i32) -> Option<StoopSpec> {
    let detail = p.looks >> 24;
    if !b.home || b.special != 0 || p.looks & 2 == 0 || detail & 8 == 0 || p.long < 25.0 || b.storey < 26 || wall_h_over_ground < frontage::STOOP_CLEARANCE {
        return None;
    }
    let has_garage = detail & 4 != 0;
    let center = if has_garage {
        frontage::paired_entry(p.long)
    } else if p.long < 40.0 {
        p.long * 0.5
    } else {
        (p.long * 0.28).clamp(11.0, 20.0)
    };
    let half_w = if is_style_c() && p.long >= 52.0 && !has_garage { 7.5f32 } else if !has_garage && p.long >= 26.0 { 5.5f32 } else { 5.0f32 };
    let gar_left = if has_garage {
        let (u, half) = frontage::garage_span(p.long);
        u - half - 2.0
    } else {
        p.long
    };
    let left_margin = center - half_w;
    let right_margin = (gar_left - (center + half_w)).min(p.long - (center + half_w));
    // Cap alcove depth at 5.0 cells (50 cm) for a classic ~2:1 SF vestibule aspect ratio so oblique street views
    // (35–55°) keep the dark recessed door clearly visible instead of looking into a narrow 1:1 wall tunnel.
    let safe_depth = (left_margin.min(right_margin) - 0.5).clamp(0.0, 5.0);
    let depth = safe_depth.clamp(2.5, if is_style_c() { 4.0 } else { 5.0 });
    let portal_h = (b.storey - 4).clamp(26, 29);
    let landing_y = if p.house.steps.is_some() { 8 } else if depth >= 4.0 { 4 } else { 2 };
    Some(StoopSpec { center, half_w, depth, portal_h, landing_y })
}

/// Dark heritage Victorian front door palette keyed by building seed (always high-contrast dark wood/paint
/// so recessed doors never blend into sunlit yellow or cream walls).
#[inline]
fn victorian_door_kind(seed: u32) -> Kind {
    match seed % 6 {
        0 => kind(WOOD, colour(1, 9)),  // deep walnut
        1 => kind(WOOD, colour(0, 9)),  // deep oxblood mahogany
        2 => kind(WOOD, colour(8, 9)),  // dark heritage forest
        3 => kind(WOOD, colour(14, 9)), // deep Victorian navy
        4 => kind(WOOD, grey(11)),      // dark espresso wood
        _ => kind(WOOD, grey(10)),      // charcoal painted wood
    }
}

/// Interior recessed entry alcove and stepped stoop carved inside `What::In` so terraced SF residential
/// fronts gain deep shadow-casting entries without intruding into sidewalks or road carriageways (#834).
fn stoop_alcove(b: &Building, p: &Probe, wall_h_over_ground: i32, over_ground: i32, deep: f32, size: i32) -> Option<Kind> {
    if size > 2 || over_ground < 0 || over_ground > 32 {
        return None;
    }
    let spec = stoop_spec(b, p, wall_h_over_ground)?;
    if over_ground > spec.portal_h + 2 || deep >= spec.depth + 2.5 {
        return None;
    }
    let dx = (p.along - spec.center).abs();
    if dx > spec.half_w + 1.8 {
        return None;
    }
    // Outer portal trim frame (flanking pilasters + entablature lintel).
    if deep < 1.5 {
        if over_ground >= spec.portal_h && over_ground <= spec.portal_h + 2 {
            return Some(b.trim);
        }
        if dx >= spec.half_w - 0.5 && dx <= spec.half_w + 1.5 && over_ground >= 1 && over_ground < spec.portal_h {
            return Some(b.trim);
        }
    }
    if dx > spec.half_w + 0.8 || over_ground >= spec.portal_h {
        return None;
    }
    // Interior side wall lining of the recessed alcove: dark panelled vestibule wood so oblique sunlight never
    // washes an inner cheek out into the exterior facade wall colour.
    if dx >= spec.half_w - 0.5 {
        if deep < spec.depth + 1.0 {
            return Some(if over_ground <= spec.landing_y + 1 { b.trim } else { kind(WOOD, grey(11)) });
        }
        return None;
    }
    // Stepped concrete stoop treads rising inward to the raised landing before the recessed door.
    let n_steps = (spec.landing_y / 2).max(1);
    let tread_top = if p.house.steps.is_some() { spec.landing_y } else if spec.depth >= 4.0 {
        let step_span = (spec.depth - 1.8).max(2.0);
        let step_idx = ((deep / step_span) * n_steps as f32).floor() as i32;
        ((step_idx + 1).clamp(1, n_steps) * 2).min(spec.landing_y)
    } else {
        spec.landing_y
    };
    if over_ground <= tread_top {
        let on_top_landing = deep >= spec.depth - 1.8;
        return Some(kind(CONCRETE, if on_top_landing { grey(3) } else { grey(4) }));
    }
    // Low stepped cheek trim hugging the inside walls beside the stoop steps.
    if dx >= spec.half_w - 1.2 && over_ground <= tread_top + 2 && deep < spec.depth - 0.2 {
        return Some(b.trim);
    }
    // Carved open-air porch chamber in front of the recessed door.
    if deep < spec.depth - 0.2 {
        return Some(0);
    }
    // Recessed front door & transom window at the back of the alcove.
    let door_half = (spec.half_w - 1.4).max(3.0);
    let transom_bar = spec.portal_h - 6;
    if dx >= door_half || over_ground == spec.portal_h - 1 {
        return Some(b.trim);
    }
    if over_ground == transom_bar {
        return Some(b.trim);
    }
    if over_ground > transom_bar {
        if deep < spec.depth + 0.9 {
            return Some(if size == 1 && dx < 0.55 { b.trim } else { window_glass(b.seed, p.side, 0, -1, false) });
        }
        return Some(kind(PLASTER, grey(13)));
    }
    let door_k = if is_style_c() { kind(WOOD, colour([1, 9, 14, 0][b.seed as usize % 4], 3)) } else { victorian_door_kind(b.seed) };
    if size == 1 && deep < spec.depth + 0.8 {
        // Subtle panelled door stile/rail relief.
        let panel_x = (dx - 1.5).abs() < 0.8;
        let panel_y = (over_ground >= spec.landing_y + 3 && over_ground <= spec.landing_y + 7)
            || (over_ground >= spec.landing_y + 10 && over_ground <= transom_bar - 3);
        if panel_x && panel_y {
            return Some(kind(WOOD, grey(11)));
        }
    }
    Some(door_k)
}

/// Shared window-bay layout read by both `front()` (`What::In`) and `window_surround_at()` (`What::By`)
/// so interior recessed glazing and exterior 3D trim mouldings share one owner and stay aligned (#834).
#[derive(Clone, Copy)]
struct WindowBay {
    floor: i32,
    fy: i32,
    bay: i32,
    mu: f32,
    half: f32,
    bay_half_cap: f32,
    eff_foot: i32,
    eff_head: i32,
    door: u8,
    window_side: u32,
    has_opening: bool,
}

/// Half the width of the slimmest window Style C cuts, on a narrow surveyed facet. The fitted joinery
/// (`street_faces.rs`) covers every window from here up: one it skips shows its stepped voxel trim (#1440).
const SLIMMEST_SASH: f32 = 2.0;

#[inline]
fn bay_window_layout(b: &Building, p: &Probe, up: i32, top: i32, over_ground: i32) -> Option<WindowBay> {
    let (storey, module) = (b.storey, b.module as f32);
    if p.looks & 1 == 0 || (p.long < module && p.looks & 2 == 0) {
        return None;
    }
    let (floor, fy) = (up.div_euclid(storey), up.rem_euclid(storey));
    // A surveyed faceted bay edge (0.8 m to 1 module wide on a street front) centers one sash window cleanly on that
    // facet rather than risking falling entirely inside a solid pier between continuous ring bays (#60).
    // Very short returns separate the windows of a surveyed bay. A sash
    // squeezed onto the return is almost entirely casing.
    if is_style_c() && p.looks & 2 != 0 && p.long < 10.0 && b.special == 0 && b.storey <= 60 {
        return None;
    }
    let facet = p.looks & 2 != 0 && p.long >= 8.0 && p.long < module;
    let count = (p.long / module).floor().max(1.0);
    let (bay, mu, bay_half_cap, window_side) = if facet {
        (0, p.along - p.long * 0.5, (p.long * 0.5 - 2.0).max(2.0), p.side)
    } else if p.long < module {
        // A curved wall made of tiny < 0.8 m chords continues its spacing around the ring; key window lighting
        // by ring-bay index with a shared side id so chord seams never split a single window (#352).
        let within = p.round.rem_euclid(module);
        (p.round.div_euclid(module) as i32, within - module / 2.0, module / 2.0 - 2.0, 0)
    } else {
        let within = p.along - (p.long - count * module) / 2.0;
        if within < 0.0 || within >= count * module {
            return None;
        }
        ((within / module) as i32, within % module - module / 2.0, module / 2.0 - 2.0, p.side)
    };
    let window_side = if floor > 0 && p.looks & 2 != 0 {
        p.house.family.light_side(b, window_side)
    } else {
        window_side
    };
    let chance = hash(bay, window_side as i32, b.seed);
    let (half, foot, head, door) = if floor == 0 && p.looks & 2 != 0 && over_ground < storey && storey <= 60 {
        if b.ground_floor == 2 || b.ground_floor == 3 {
            (module / 2.0 - 2.0, 0, if b.ground_floor == 3 { storey - 3 } else { 24 }, 2u8)
        } else if b.ground_floor == 4 {
            (module / 2.0 - 4.0, 0, storey - 4, 3)
        } else if b.ground_floor == 5 {
            (module / 2.0 - 2.0, 0, storey - 3, 4)
        } else if b.ground_floor == 1 || !b.home {
            (module / 2.0 - 3.0, 5, storey - 7, 0) // a shop's window
        } else if facet {
            (bay_half_cap, 9, storey - 6, 0) // ground-level bay facet gets a clean window, not a cut-off garage
        } else if chance % 3 == 0 {
            (module / 2.0 - 4.0, 0, 23, 2) // a garage
        } else if chance % 3 == 1 {
            (5.0, 0, 22, 1) // the way in
        } else {
            (6.0, 10, storey - 6, 0)
        }
    } else if b.home {
        // A home's front is mostly glass: its window spans the bay but for a pier of 0.6 m, in sashes (#450).
        (measured_half(b, 8, storey - 5).unwrap_or((module / 2.0 - 3.0).max(6.0)), 8, storey - 5, 0)
    } else if storey > 60 {
        (4.5, 14, storey - 12, 0) // a church's windows: tall and narrow
    } else {
        (measured_half(b, 8, storey - 6).unwrap_or((module / 2.0 - 5.0).min(8.0)), 8, storey - 6, 0)
    };
    let (mut half, foot, head, door) = if floor > 0 && p.looks & 2 != 0
        && let Some((width, sill, lintel)) = p.house.family.opening(b, bay_half_cap)
    {
        (width, sill, lintel, 0)
    } else { (half, foot, head, door) };
    // Where the grade leaves too little headroom for a generated door,
    // fit a garden-level light above the high end of the same module.
    let (foot, head, door) = if p.house.family != Family::Legacy && b.home
        && b.ground_floor == 0 && door != 0 && p.house.sill > 0
        && head < p.house.sill - 5 + 18
    {
        half = bay_half_cap.min(7.);
        (p.house.sill, storey - 5, 0)
    } else { (foot, head, door) };
    if p.house.family == Family::Legacy && is_style_c() && floor > 0 && b.special == 0 && p.looks & 2 != 0 && b.glass.is_none() && storey <= 60 {
        // One tall sash on a narrow facet, a pair on a wider front. Leave painted
        // piers between openings and preserve measured glass shares.
        half = if facet {
            (bay_half_cap - 0.5).clamp(SLIMMEST_SASH, 6.0)
        } else if b.home && module >= 32.0 && (b.seed + bay as u32) % 3 == 0 {
            10.0
        } else {
            6.0
        };
    }
    if facet {
        half = half.min(bay_half_cap);
    }
    // Clamp the top floor's window head cleanly below the cornice instead of deleting the entire floor of windows
    // whenever a 2-story house sits slightly under `2 * storey` tall (#60: fixed blank 2nd floors across Outer Sunset).
    // On an unsurveyed/dipping roofline (`looks & 128 == 0`), refuse to force-shift the sill down and carve a
    // half-sliced partial window under a dropping parapet (#868).
    let max_fy = top - 4 - floor * storey;
    // Spend part of the header on daylight above a raised shop fascia,
    // leaving at least three cells for the lintel and the floor above.
    // A trial fascia can cross a module boundary. Only the storey whose
    // opening it actually shortens needs extra headroom, across the whole bay.
    let lintel = p.house.lintel.filter(|_| floor > 0).or_else(|| p.shop.map(|shop| shop.belt));
    let raised = if p.house.lintel.is_some() {
        lintel.is_some_and(|belt| belt + 4 > floor * storey + foot)
    } else {
        p.shop.is_some()
    };
    let eff_head = if raised && floor > 0 && head - foot >= 12 && b.glass.is_none() {
        (storey - 3).min(max_fy)
    } else { head.min(max_fy) };
    let eff_foot = if door == 0 && floor > 0 && eff_head < foot + 10 {
        if p.looks & 128 != 0 {
            (eff_head - 14).max(3)
        } else {
            foot
        }
    } else {
        foot
    };
    let eff_foot = lintel.map_or(eff_foot, |belt| eff_foot.max(belt + 4 - floor * storey));
    let eff_foot = if door == 0 && p.house.sill > 0 {
        eff_foot.max(p.house.sill - floor * storey)
    } else { eff_foot };
    if raised && floor > 0 && b.glass.is_none() && eff_head - eff_foot < 15 {
        // A raised display cuts into this storey. Use one upright sash, not a
        // double-length rail squeezed into the gap over a shop sign.
        half = half.min(((eff_head - eff_foot) as f32 * 0.36).max(3.0));
    }
    // A basement cut into a hill is not an entrance if less than 1.8 m
    // of door clears the uphill edge. The house sill is five cells above it.
    if door != 0 && b.ground_floor == 0 && p.house.sill > 0 && eff_head < p.house.sill - 5 + 18 {
        return None;
    }
    let has_opening = eff_head - eff_foot >= if door == 0 {
        if p.looks & 128 == 0 && floor > 0 { 10 } else { 8 }
    } else {
        14
    } && !(door == 0 && floor > 0 && p.looks & 128 == 0 && (eff_head - eff_foot < 12 || (p.looks & 2 == 0 && eff_head < head - 4)));
    Some(WindowBay { floor, fy, bay, mu, half, bay_half_cap, eff_foot, eff_head, door, window_side, has_opening })
}

/// Multi-step roofline cornice and eave trim in `What::By` (#834), preserving all #60 guards against
/// floating mid-wall slabs on pitched gables, stepped garages, unsurveyed eaves, and uneven parapet jogs.
/// Residential corniced fronts use `arch::ornate_cornice` for 10 cm dentil teeth, paired corbel brackets,
/// and contrasting heritage frieze bands across San Francisco.
#[inline]
fn cornice_at(b: &Building, p: &Probe, up: i32, top: i32, stepped: bool, size: i32) -> Option<Kind> {
    if stepped || up < top - 4 || up > top + 1 {
        return None;
    }
    let detail = p.looks >> 24;
    let flat_eave = p.looks & 128 != 0;
    let eave_level = flat_eave && ((p.looks >> 8) as i16 as i32 - b.eave_med).abs() <= 2;
    let min_len = if b.has_surveyed_bays && eave_level { 7.0 } else { 18.0 };
    if p.house.family != Family::Legacy {
        if !flat_eave || p.long < min_len || top < 44 { return None; }
        return p.house.family.coping(b, p, top - up);
    }
    if is_style_c() && flat_eave && p.long >= min_len && top >= 50 && b.special == 0
        && (b.home || p.shop.is_some()) && b.storey <= 60
    {
        return frontage::cornice(b, p, top - up);
    }
    if detail & 2 != 0 && flat_eave && p.long >= min_len && top >= 44 {
        if (b.home || p.shop.is_some()) && b.special == 0 {
            let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
            return arch::ornate_cornice(up - top, p.along, p.far, pal, b.seed, size);
        }
        let dy = up - top;
        let reach = match dy {
            1 => 3.6,
            0 => 3.2,
            -1 => 2.2,
            -2 => 1.4,
            _ => 0.0,
        };
        if reach > 0.0 && p.far <= reach {
            return Some(kind(PLASTER, (b.trim >> 8) as u8));
        }
        return None;
    }
    // Slim stepped eave trim on non-corniced flat fronts (never protrude on stepped mid-wall garage/porch eaves).
    let dy = up - top;
    if (-2..=0).contains(&dy) {
        let reach = if dy == 0 {
            if flat_eave && top >= 44 { 2.0 } else { 1.5 }
        } else {
            1.2
        };
        if p.far < reach {
            return Some(b.trim);
        }
    }
    None
}

fn projected_module(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32) -> Option<(i32, f32, f32, bool, bool)> {
    let detail = p.looks >> 24;
    let base = p.shop.map_or(b.storey.max(p.house.bay_base), |shop| shop.bay_base);
    // An outline can have bay facets on one side and a long, flat wall on
    // another. Only use that wall if there is room for complete modules.
    if !matches!(p.house.family, Family::Legacy | Family::Victorian)
        || (p.house.family == Family::Victorian && (b.has_surveyed_bays || b.module < 25 || b.glass.is_some()))
    {
        return None;
    }
    let canted = is_style_c() && b.glass.is_none() && b.module >= 25 && b.storey <= 60;
    let long_wall = canted && p.long >= (if b.ground_floor == 0 { 2.0 } else { 3.0 }) * b.module as f32;
    if (b.has_surveyed_bays && !long_wall)
        || b.special != 0
        || !b.home
        || p.looks & 2 == 0
        || up < base
        || ((canted || p.shop.is_some()) && !frontage::fits_sash(b.storey, base, top, canted))
        || up > top - 3
        || street_y < 26
    {
        return None;
    }
    // Avoid colliding with centered exterior fire-escape balconies.
    if !canted && detail & 32 != 0 && (p.along - p.long * 0.5).abs() <= 13.0 {
        return None;
    }
    let module = b.module as f32;
    let wide_front = p.long >= (module * 1.4).max(40.0);
    let eligible = if p.house.family == Family::Victorian {
        p.long >= b.module as f32 && p.long >= 32.0
    } else if detail != 0 {
        detail & 1 != 0 || (!wide_front && p.long >= 26.0 && b.ground_floor != 1)
    } else {
        b.seed % 5 != 0 && p.long >= 26.0
    };
    if !eligible && !(long_wall && detail & 2 != 0) {
        return None;
    }
    let (bay, centre, half) = frontage::bay_module(b, p)?;
    if canted {
        if detail & 32 != 0 && (centre - p.long * 0.5).abs() < 15.0 + half.min(18.0) {
            return None;
        }
    }
    Some((bay, centre, half, canted, wide_front))
}

/// Synthetic 3D Victorian bay-window projection in `What::By` for flat-fronted residential street walls
/// (#834, #1407). Style C uses deep canted bays on long flat walls. The original 36–40 cm bays have a stepped base,
/// projecting sill/header trim, dentil crown cap, framed spandrel aprons, stained transoms, slim sash mullions,
/// and 3D interior curtains/shutters behind glass.
fn synthetic_bay_at(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32, size: i32) -> Option<Kind> {
    let (bay, centre, half, canted, wide_front) = projected_module(b, p, up, top, street_y)?;
    let base = p.shop.map_or(b.storey.max(p.house.bay_base), |shop| shop.bay_base);
    let mu = p.along - centre;
    if canted {
        return frontage::bay(b, p, up, top, size, bay, mu, half);
    }
    let bay_half_w = if wide_front { (half - 2.5).clamp(7.5, 11.5) } else { (half - 3.5).clamp(7.0, 11.0) };
    let (proj, front_half) = (4.0f32, (bay_half_w - 3.8).clamp(4.5, 6.5));
    let base_out = (proj - (mu.abs() - front_half).max(0.0)).max(0.0);
    if base_out <= 0.1 {
        return None;
    }
    let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
    let fy = up.rem_euclid(b.storey);
    let floor = up.div_euclid(b.storey);
    // Stepped corbel support at the foot of the lowest bay storey so the bay never floats flat off the wall.
    let corbel_sub = if up == base { 2.0 } else if up == base + 1 { 1.0 } else { 0.0 };
    let eff_foot = 8.max(base + 3 - floor * b.storey);
    let max_fy = top - 5 - floor * b.storey;
    let eff_head = (b.storey - 5).min(max_fy);
    let has_win = eff_head - eff_foot >= 8;
    // Stepped bay crown cap with dentils/frieze at top of bay and projecting window sill/header mouldings.
    let (out, trim_band) = if up >= top - 4 {
        let add = if up == top - 3 { 0.8 } else { 0.3 };
        (base_out + add, true)
    } else if up == base + 2 {
        (base_out + 0.3, true)
    } else if has_win && fy == eff_head {
        (base_out + 0.6, true)
    } else if has_win && fy == eff_foot - 1 {
        (base_out + 0.5, true)
    } else {
        ((base_out - corbel_sub).max(0.0), false)
    };
    if out <= 0.1 || p.far >= out {
        return None;
    }
    if up == top - 4 {
        let dentil = (p.along.floor() as i32).rem_euclid(2) == 0;
        return Some(if dentil && p.far >= base_out - 0.5 { pal.trim } else { pal.accent });
    }
    if trim_band || up < base + 2 {
        return Some(if up == base { b.wall } else if up == base + 1 { pal.accent } else { pal.trim });
    }
    // Framed spandrel apron panel beneath each bay window sill.
    if has_win && fy >= 2 && fy < eff_foot - 1 && p.far >= out - 1.2 {
        if let Some(k) = arch::spandrel_panel(mu, front_half - 0.4, eff_foot - 1 - fy, eff_foot - 3, pal) {
            return Some(k);
        }
    }
    // Window opening with 1-cell recessed glazing, stained transom, slim sash mullions, and 3D interior backing.
    if has_win && fy >= eff_foot && fy < eff_head {
        let on_front_pane = mu.abs() < front_half - 0.8;
        let on_cheek_pane = mu.abs() > front_half + 0.6 && base_out >= 1.6;
        if on_front_pane || on_cheek_pane {
            let recess = if size == 1 { 1.0 } else { 0.0 };
            let glass_depth = if size == 1 { 2.0 } else { 1.9 };
            if recess > 0.0 && p.far >= out - recess {
                return Some(0);
            }
            let win_h = (eff_head - eff_foot).max(1) as f32;
            let v_rel = (fy - eff_foot) as f32 / win_h;
            let u_rel = if on_front_pane {
                (mu / (front_half - 0.8).max(1.0)).clamp(-1.0, 1.0)
            } else {
                0.0
            };
            if p.far >= out - glass_depth {
                let mid_y = (eff_head - eff_foot) / 2;
                let meeting_rail = size == 1 && (fy - eff_foot) == mid_y;
                let center_mullion = size == 1 && on_front_pane && front_half >= 4.8 && mu.abs() < 0.55;
                let transom_bar = size == 1 && b.seed % 3 == 0 && (fy - eff_foot) == ((eff_head - eff_foot) * 4) / 5;
                if meeting_rail || center_mullion || transom_bar {
                    return Some(b.trim);
                }
                if size == 1 && b.seed % 3 == 0 && v_rel > 0.82 {
                    return Some(arch::stained_transom_glass(b.seed, u_rel, v_rel));
                }
                return Some(window_glass(b.seed, p.side, floor, bay, false));
            }
            let style = arch::InteriorStyle::for_window(b.seed, p.side, floor, bay);
            return Some(arch::window_interior(style, b.seed, floor, bay, u_rel, v_rel, None));
        }
    }
    Some(b.wall)
}

/// 3D projecting window hood, sill ledge, corner capitals, and ground-to-upper floor-belt stringcourse
/// in `What::By` for surveyed-bay and non-bay residential street windows (#834).
fn window_surround_at(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32, _size: i32) -> Option<Kind> {
    let detail = p.looks >> 24;
    if matches!(p.house.family, Family::Masonry | Family::Modern) {
        if p.looks & 3 != 3 || up < b.storey || up >= top - 4 || street_y < 26
            || p.far >= 2.5 || p.house.lintel.is_some_and(|h| up <= h + 2) { return None; }
        let w = bay_window_layout(b, p, up, top, street_y)?;
        if p.house.family == Family::Modern {
            return (w.fy <= 1 && p.far < 1.6).then_some(kind(CONCRETE, grey(4)));
        }
        if w.mu.abs() >= w.bay_half_cap - 0.5 { return Some(b.wall); }
        return (w.has_opening && (w.fy == w.eff_head || w.fy == w.eff_foot - 1) && p.far < 1.5)
            .then_some(kind(CONCRETE, grey(4)));
    }
    if (!b.home && p.shop.is_none()) || b.special != 0 || p.looks & 2 == 0 || p.long < 8.0 || up >= top - 3 || street_y < 24 || p.far >= 3.0 {
        return None;
    }
    if detail & 16 != 0 && street_y < 36 {
        return None;
    }
    if up < b.storey && detail & 12 != 0 {
        return None;
    }
    if is_style_c() && b.storey <= 60 && up >= b.storey && up < top - 6 && p.shop.is_none_or(|shop| up > shop.belt + 5) {
        // Run the stringcourse even through the margins left at each end of a wall.
        let fy = up.rem_euclid(b.storey);
        if (fy == 0 && p.far <= 2.4) || (fy == 1 && p.far <= 1.4) {
            return Some(b.trim);
        }
    }
    if p.house.garage.is_some_and(|g| up < g + 28) { return None; }
    let wb = bay_window_layout(b, p, up, top, street_y)?;
    if is_style_c() && street_y < b.storey && detail & 8 != 0 {
        if let Some(spec) = stoop_spec(b, p, top - up + street_y) {
            if (p.along - wb.mu - spec.center).abs() < spec.half_w + wb.half + 3.5 {
                return None;
            }
        }
    }
    let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
    // Classic SF water-table / belt stringcourse with heritage frieze band dividing Floor 0 from upper storeys.
    if p.shop.is_none() && wb.fy == 0 && wb.floor == 1 && up < top - 5 && p.far < 1.8 {
        return Some(pal.trim);
    }
    if p.shop.is_none() && wb.floor == 0 && wb.fy == b.storey - 1 && up < top - 6 && p.far < 1.1 {
        return Some(pal.accent);
    }
    if !wb.has_opening || wb.door != 0 || (street_y - (wb.fy - wb.eff_foot) < 3) {
        return None;
    }
    if is_style_c() && wb.floor > 0 && street_y - (wb.fy - wb.eff_foot) >= 24 && p.far < 0.85 && wb.fy >= wb.eff_foot && wb.fy < wb.eff_head
        && (wb.half..wb.half + 1.65).contains(&wb.mu.abs())
    {
        return Some(pal.trim);
    }
    // Projecting window header / cornice hood with corner capital ears.
    if !is_style_c() && wb.fy == wb.eff_head + 1 && b.storey >= 34 && wb.mu.abs() <= wb.half + 1.5 && p.far < 2.8 {
        return Some(pal.trim);
    }
    if wb.fy == wb.eff_head && wb.mu.abs() <= wb.half + 1.3 && p.far < (if is_style_c() { 1.25 } else { 2.4 }) {
        let ear = !is_style_c() && b.seed % 2 == 0 && wb.mu.abs() >= wb.half + 0.3 && p.far >= 1.3;
        return Some(if ear { pal.highlight } else { pal.trim });
    }
    // Projecting window sill ledge casting shadow beneath each bay/window opening.
    if wb.fy == wb.eff_foot - 1 && wb.mu.abs() <= wb.half + 1.1 && p.far < (if is_style_c() { 1.25 } else { 2.0 }) {
        return Some(pal.trim);
    }
    None
}

/// What a front is at one place on it: how its storeys, windows and doors go. `up` is cells above the building's
/// base, `top` where its wall ends, `deep` how many cells in from the outline, `size` the cell's size.
fn front(b: &Building, p: &Probe, up: i32, top: i32, over_ground: i32, deep: f32, size: i32, pitched: bool) -> Kind {
    let dark = kind(PLASTER, grey(13));
    let storey = b.storey;
    if b.special == 1 {
        // The tower: flutes up its shaft, and under its top an arcade of open arches with the dark behind.
        let round = p.round as i32;
        return if up > top - 62 && up < top - 24 && round % 21 < 11 && (up < top - 30 || (round % 21 - 5).abs() < top - 24 - up) {
            if deep < 3.0 * size as f32 { 0 } else { kind(PLASTER, grey(13)) }
        } else if size == 1 && deep < 1.0 && up < top - 70 && up > 60 && round % 9 < 2 {
            0
        } else {
            b.wall
        };
    }
    if let Some(shop) = p.shop {
        if up <= shop.belt && up < top - 3 {
            return shop.front(b, p, up, over_ground, deep, size);
        }
    }
    let detail = p.looks >> 24;
    if let Some(grade) = p.house.garage {
        let dy = up - grade;
        let dx = (p.along - frontage::garage_center(b, p)).abs();
        if dy <= 24 {
            if dx > 14.0 || dy >= 23 { return b.trim; }
            if dy < 1 { return kind(CONCRETE, grey(6)); }
            if deep < 0.85 && size == 1 { return 0; }
            if (18..21).contains(&dy) && dx % 7.0 > 0.9 && dx % 7.0 < 6.1 {
                return window_glass(b.seed, p.side, 0, -2, false);
            }
            return if dy % 5 == 1 { kind(WOOD, grey(10)) } else { victorian_door_kind(b.seed) };
        }
        if dy < 28 { return b.wall; }
    }
    let over_ground = p.house.threshold.map_or(over_ground, |g| up - g);
    let wall_h_over_ground = top - up + over_ground;
    if let Some(k) = stoop_alcove(b, p, wall_h_over_ground, over_ground, deep, size) {
        return k;
    }
    // Place the entry beside the garage, recessed cleanly inside trim jambs & lintels; never fall through to cut a
    // Floor-0 window straight across the top of a garage door or front entry door (#60).
    if detail != 0 && over_ground < storey {
        let spec = stoop_spec(b, p, wall_h_over_ground);
        let entry = spec.map_or_else(|| frontage::paired_entry(p.long), |s| s.center);
        let entry_half = spec.map_or(5.0, |s| s.half_w);
        let entry_top = spec.map_or(27, |s| s.portal_h);
        if detail & 8 != 0 && (p.along - entry).abs() <= frontage::ENTRY_HALF {
            if (4..=entry_top).contains(&over_ground) && (size > 2 || spec.is_none()) {
                let jamb = (p.along - entry).abs() > entry_half - 0.8;
                if over_ground >= entry_top - 1 || jamb {
                    return b.trim;
                }
                if deep < 1.1 && size == 1 {
                    return 0;
                }
                return if over_ground > entry_top - 6 { window_glass(b.seed, p.side, 0, -1, false) } else { victorian_door_kind(b.seed) };
            }
            return b.wall;
        }
        let (garage, half_g) = frontage::garage_span(p.long);
        if detail & 4 != 0 && (p.along - garage).abs() <= half_g {
            if over_ground <= 23 {
                let jamb = (p.along - garage).abs() > half_g - 1.2;
                if over_ground == 23 || jamb {
                    return b.trim;
                }
                if deep < 1.0 && size == 1 {
                    return 0;
                }
                return if over_ground % 5 == 0 { b.trim } else { kind(WOOD, grey(5)) };
            }
            return b.wall;
        }
        // On a residential garage+entry ground floor, never squeeze a broken narrow window sliver into the small
        // pier between the entry door and garage door (or beside them when < 1.2 m of wall remains) (#60).
        if detail & 12 == 12 {
            let lo = (entry - 6.8).min(garage - half_g) - 4.0;
            let hi = (entry + 6.8).max(garage + half_g) + 4.0;
            if p.along >= lo && p.along <= hi {
                return b.wall;
            }
        }
    }
    // The cornice: the wall's last cells are trim (slim 1-cell verge on pitched gables so gable slopes stay clean).
    if size <= 2 && up >= top - if pitched { 1 } else { 3 } {
        return b.trim;
    }
    let Some(wb) = bay_window_layout(b, p, up, top, over_ground) else {
        return b.wall;
    };
    let chance = hash(wb.bay, wb.window_side as i32, b.seed);
    let crafted = is_style_c() && b.special == 0 && p.looks & 2 != 0 && p.long >= 8.0 && storey <= 60;
    if crafted && detail & 8 != 0 && over_ground < storey && wb.door == 0 {
        if let Some(spec) = stoop_spec(b, p, wall_h_over_ground) {
            if (p.along - wb.mu - spec.center).abs() < spec.half_w + wb.half + 3.5 {
                return b.wall;
            }
        }
    }
    let pal = if b.home && b.special == 0 {
        Some(arch::VictorianPalette::from_building(b.wall, b.trim, b.seed))
    } else {
        None
    };
    // Floor belt, sill, header lintel, framed spandrel apron, and flush jamb casing on the outer wall skin.
    // Preserved at size <= 2 (20 cm) so residential houses retain crisp architectural trim from 50-100 m away.
    if size <= 2 && deep < size as f32 {
        if wb.fy == 0 && wb.floor > 0 && (crafted || !b.home || (wb.floor == 1 && p.looks & 2 != 0 && p.long >= 8.0))
            && p.shop.is_none_or(|shop| up > shop.belt + 5)
        {
            return b.trim;
        }
        if wb.has_opening && wb.door == 0 && over_ground - (wb.fy - wb.eff_foot) >= 3 {
            if wb.fy == wb.eff_foot - 1 && wb.mu.abs() < wb.half + 1.0 {
                return b.trim;
            }
            if let Some(pal) = pal {
                if !crafted && size == 1 && p.looks & 2 != 0 && p.long >= 8.0 && wb.fy >= 2 && wb.fy < wb.eff_foot - 1 {
                    if let Some(sp) = arch::spandrel_panel(wb.mu, wb.half, wb.eff_foot - 1 - wb.fy, wb.eff_foot - 3, pal) {
                        return sp;
                    }
                }
            }
            if (b.home || crafted) && p.looks & 2 != 0 && p.long >= 8.0 {
                if wb.fy == wb.eff_head && wb.mu.abs() < wb.half + 1.2 {
                    return b.trim;
                }
                if size == 1
                    && wb.fy >= wb.eff_foot
                    && wb.fy < wb.eff_head
                    && wb.mu.abs() >= wb.half
                    && wb.mu.abs() < wb.half + 1.0
                    && wb.half + 1.0 <= wb.bay_half_cap + 1.2
                {
                    return b.trim;
                }
            }
        }
    }
    if !wb.has_opening || wb.mu.abs() >= wb.half || wb.fy < wb.eff_foot || wb.fy >= wb.eff_head || (over_ground - (wb.fy - wb.eff_foot) < 3 && wb.door == 0) {
        return b.wall;
    }
    let storefront = wb.floor == 0 && p.looks & 2 != 0 && over_ground < storey && (b.ground_floor == 1 || b.ground_floor == 4 || !b.home);
    let glass = window_glass(b.seed, wb.window_side, wb.floor, wb.bay, storefront);
    let win_h = (wb.eff_head - wb.eff_foot).max(1) as f32;
    let v_rel = (wb.fy - wb.eff_foot) as f32 / win_h;
    let u_rel = (wb.mu / wb.half.max(1.0)).clamp(-1.0, 1.0);
    let room_backing = if b.home && !storefront {
        let style = arch::InteriorStyle::for_window(b.seed, wb.window_side, wb.floor, wb.bay);
        arch::window_interior(style, b.seed, wb.floor, wb.bay, u_rel, v_rel, None)
    } else {
        dark
    };
    let sash_kind = b.trim;
    match wb.door {
        4 => if deep < 2.0 * size as f32 { 0 } else { dark },
        3 => if deep < 1.0 { 0 } else { glass },
        2 => if deep < 1.0 && size == 1 { 0 } else { kind(WOOD, grey(4 + (chance >> 4) as u8 % 6)) },
        1 => if deep < 1.0 && size == 1 { 0 } else if wb.fy >= wb.eff_head - 4 { glass } else { kind(WOOD, colour((chance >> 6) as u8 % 24, 5 + (chance >> 12) as u8 % 2)) },
        // A window sits a cell back in its wall, with 3D curtains/shutters or dark interior behind it.
        _ if size > 1 => if deep < size as f32 { glass } else { room_backing },
        _ => if deep < 1.0 { 0 } else if deep < 2.0 {
            if wb.floor > 0 && p.looks & 2 != 0
                && let Some(pane) = p.house.family.glazing(&wb, glass, sash_kind) {
                return pane;
            }
            // Sashes of about 0.9 m: a narrow window is two, divided in the middle.
            let sashes = if crafted {
                (2.0 * wb.half / 11.0).round().max(1.0)
            } else {
                (2.0 * wb.half / 9.0).round().max(2.0)
            };
            let across = (wb.mu + wb.half) / (2.0 * wb.half) * sashes;
            let mullion = (across - across.round()).abs() * 2.0 * wb.half / sashes < 0.6 && across.round() > 0.0 && across.round() < sashes;
            let transom_y = ((wb.eff_head - wb.eff_foot) * 4) / 5;
            let has_transom = !crafted && b.home && !storefront && b.seed % 3 == 0 && wb.eff_head - wb.eff_foot >= 16;
            if mullion || (wb.fy - wb.eff_foot) == (wb.eff_head - wb.eff_foot) / 2 || (has_transom && (wb.fy - wb.eff_foot) == transom_y) {
                sash_kind
            } else if has_transom && v_rel > 0.82 {
                arch::stained_transom_glass(b.seed, u_rel, v_rel)
            } else {
                glass
            }
        } else { room_backing },
    }
}

/// An upper window's half width where the photographs measured the building's glass share: the bay's glass over a
/// storey of `foot` to `head` is that share of the bay's wall, with a pier of at least 0.3 m either side.
fn measured_half(b: &Building, foot: i32, head: i32) -> Option<f32> {
    let share = b.glass?;
    let module = b.module as f32;
    Some((share * module * b.storey as f32 / (2.0 * (head - foot).max(1) as f32)).clamp(SLIMMEST_SASH, module / 2.0 - 3.0))
}

/// What a column of the Bay holds, in one pack's knowledge: asked cell by cell with `kind_at`.
#[derive(Clone, Copy)]
struct FixtureSpan {
    low: i32,
    high: i32,
    rod: [i32; 8],
}

/// How high over the ground under it an aerial cable is drawn at the least (cells): every wire the bake lays is 5.4 m
/// up or more (`street_furniture.py`: trolley 5.7 m, utility 8.6 m, a span from a pole's top), so lower is a span
/// between poles whose measured tops were short, or a straight stretch cut by the hill it crosses. (#255: a trolley
/// wire on Columbus Ave came down to 1.8 m and read as running into the street.)
const CABLE_CLEAR: i32 = 45;

/// The cells a rod fills in one column of a world made of cells `size` wide, if it passes through it.
fn rod_span(r: [i32; 8], x: i32, z: i32, size: i32) -> Option<FixtureSpan> {
    let cable = r[6] <= 3;
    // Thin aerial cables stop at L2 (size <= 4); lamp masts/poles (r[6] > 3) stay visible through L3 (size = 8).
    if size > 4 && cable { return None; }
    let (dx,dz) = ((r[3]-r[0]) as f32,(r[5]-r[2]) as f32);
    let middle = if size == 1 { 0.5 } else { 0.0 };
    let (ux,uz) = ((x-r[0]) as f32 + middle,(z-r[2]) as f32 + middle);
    let length = dx*dx+dz*dz;
    let t = if length > 0.0 { ((ux*dx+uz*dz)/length).clamp(0.0,1.0) } else { 0.0 };
    // Thin aerial cables (<= 3 cm radius) are rasterized into fine subcell blocks at L0..L2 (size <= 4):
    // 2.5 cm subcells at L0 (shift 2) and L1 (shift 3), and 5 cm subcells at L2 (shift 3), so overhead
    // trolley/utility wires continue down the street instead of vanishing at the L0 boundary (#154).
    let cable_step = if size == 1 { 0.25 } else { size as f32 / 8.0 };
    let cable_rad = (r[6] as f32 / 10.0).min(0.18).max(cable_step * 0.72);
    // A cell is in a rod when its middle is within the rod's radius, and never less than the 0.71 of a cell
    // that keeps a thin one whole at any slant. Added to the radius, it made a stop sign's plate a red box
    // 1 m across and 24 cm deep and every lamp's mast 38 cm thick (#450).
    let rad = if cable { cable_rad + size as f32 * 0.71 } else { (r[6] as f32 / 10.0).max(size as f32 * 0.71) };
    let far = (ux-dx*t).powi(2)+(uz-dz*t).powi(2);
    if far > rad*rad { return None; }
    let height = |v:f32| r[1] as f32 + v*(r[4]-r[1]) as f32;
    let reach = if length>0.0 { ((rad*rad-far)/length).sqrt() } else { 1.0 };
    let a = height((t-reach).max(0.0));
    let b = height((t+reach).min(1.0));
    Some(FixtureSpan { low: (a.min(b)-rad).floor() as i32, high: (a.max(b)+rad).floor() as i32, rod: r })
}

/// Leaves out of a column's thin cables whatever of them is under `CABLE_CLEAR` over its ground `g`.
fn clear_cables(fixtures: &mut Vec<FixtureSpan>, g: i32) {
    fixtures.retain_mut(|f| {
        if f.rod[6] > 3 {
            return true;
        }
        f.low = f.low.max(g + CABLE_CLEAR);
        f.low <= f.high
    });
}

impl FixtureSpan {
    // Rasterize a cable at 2.5 cm inside one L0 column (thin wrapper over `cable_rows_lod`).
    #[cfg(test)]
    fn cable_rows(&self, x: i32, z: i32, floor: i32, rows: &mut Vec<Run>) {
        self.cable_rows_lod(x, z, floor, 0, rows);
    }

    // Rasterize a cable into fine subcell runs in sector-cell coordinates for LOD `k` (0..=2):
    // L0 uses 4^3 subcells (2.5 cm), L1 uses 8^3 subcells (2.5 cm), and L2 uses 8^3 subcells (5.0 cm).
    // Relative coordinates retain sub-centimetre precision far from the engine origin (#129, #154).
    fn cable_rows_lod(&self, cell_x: i32, cell_z: i32, sector_low_y: i32, k: u32, rows: &mut Vec<Run>) {
        let r = self.rod;
        let dx = (r[3] - r[0]) as f32;
        let dy = (r[4] - r[1]) as f32;
        let dz = (r[5] - r[2]) as f32;
        let shift = if k == 0 { 2u32 } else { 3u32 };
        let per = 1i32 << shift;
        let step = (1 << k) as f32 / per as f32;
        // One subcell thick: in each slice of subcells across the cable's main axis, the one subcell the cable's
        // line passes through, and no other. Every slice has exactly one, so the line is whole (each subcell meets
        // the next at a face, an edge or a corner) at any slant, and 2.5 cm wide at L0/L1 (5 cm at L2). (#255: every
        // subcell within 1.8 cm of the line drew a trolley wire two subcells thick, a black rope over the street.)
        let d = [dx, dy, dz];
        let main = if dx.abs() >= dy.abs() && dx.abs() >= dz.abs() { 0 } else if dy.abs() >= dz.abs() { 1 } else { 2 };
        if d[main].abs() < 1e-6 {
            return;
        }
        let half = step * 0.5;
        let reach = half / d[main].abs();
        let seg_y_min = r[1].min(r[4]) as f32 - step;
        let seg_y_max = r[1].max(r[4]) as f32 + step;
        let cy_start = ((self.low >> k) - sector_low_y).max(0);
        let cy_end = ((self.high >> k) - sector_low_y).min(SIDE as i32 - 1);
        let wx = cell_x << k;
        let wz = cell_z << k;
        for cy in cy_start..=cy_end {
            let cell_y = sector_low_y + cy;
            let wy = cell_y << k;
            for sy in 0..per {
                let wy_s = wy as f32 + (sy as f32 + 0.5) * step;
                if wy_s < seg_y_min || wy_s > seg_y_max {
                    continue;
                }
                let uy = wy_s - r[1] as f32;
                for sz in 0..per {
                    let uz = (wz - r[2]) as f32 + (sz as f32 + 0.5) * step;
                    let (mut first, mut end) = (per, 0);
                    for sx in 0..per {
                        let ux = (wx - r[0]) as f32 + (sx as f32 + 0.5) * step;
                        let u = [ux, uy, uz];
                        let t = u[main] / d[main];
                        if t < -reach || t > 1.0 + reach {
                            continue;
                        }
                        let off = |a: usize| u[a] - t * d[a];
                        if (0..3).all(|a| a == main || (off(a) > -half && off(a) <= half)) {
                            first = first.min(sx);
                            end = sx + 1;
                        }
                    }
                    if first < end {
                        rows.push(Run {
                            x0: cell_x * per + first,
                            x1: cell_x * per + end,
                            y: cell_y * per + sy,
                            z: cell_z * per + sz,
                            kind: r[7] as Kind,
                        });
                    }
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
struct CurbCarve {
    base_top4: i32,
    road_kind: Kind,
    pave_kind: Kind,
    pack_idx: Option<u16>,
}

struct OwnedColumn {
    g: i32,
    road_top4: Option<i32>,
    ground: Kind,
    kerb: i32,
    curb: Option<CurbCarve>,
    /// L1 keeps the heights of the four corresponding L0 columns, in 5 cm units.
    graded: Option<[i32; 4]>,
    what: OwnedWhat,
    fixtures: Vec<FixtureSpan>,
    heroes: [Option<(Hero, f32, f32)>; 2],
    hero_n: u8,
    bridges: ColumnBridges,
}

#[derive(Clone, Copy)]
struct PalmFrondHit {
    lo: i16,
    hi: i16,
    colour: u8,
}

#[derive(Clone, Copy)]
struct PalmColumn {
    top: i32,
    base_g: i32,
    trunk_lo: i16,
    trunk_hi: i16,
    shaft_lo: i16,
    fronds: [PalmFrondHit; 3],
    frond_n: u8,
    is_fan: bool,
}

impl PalmColumn {
    #[inline]
    fn clip_below(mut self, cap: i32) -> Option<Self> {
        if cap <= self.base_g + 6 {
            return None;
        }
        let mut foot = if self.trunk_hi >= self.trunk_lo { self.trunk_lo as i32 } else { i32::MAX };
        for f in &self.fronds[..self.frond_n as usize] {
            foot = foot.min(f.lo as i32);
        }
        if foot >= cap {
            return None;
        }
        if self.trunk_hi >= self.trunk_lo && self.trunk_hi as i32 > cap {
            self.trunk_hi = cap as i16;
        }
        let mut kept = 0usize;
        for idx in 0..self.frond_n as usize {
            let mut f = self.fronds[idx];
            if (f.lo as i32) <= cap {
                f.hi = (f.hi as i32).min(cap) as i16;
                self.fronds[kept] = f;
                kept += 1;
            }
        }
        self.frond_n = kept as u8;
        if self.trunk_hi < self.trunk_lo && self.frond_n == 0 {
            return None;
        }
        self.top = self.top.min(cap);
        Some(self)
    }
}

#[derive(Clone, Copy)]
enum TreeWhat {
    Crown { foot: i32, top: i32, lower: Option<[i32; 2]>, trunk: Option<[i32; 2]>, tint: u8, edge: f32 },
    Palm(PalmColumn),
}

/// After clipping, a stem can outlast the upper crown. Keep the remaining
/// leaf interval separate from the highest occupied cell.
#[inline]
fn crown_top(leaf_top: i32, trunk: Option<[i32; 2]>) -> i32 {
    trunk.map_or(leaf_top, |[_, end]| leaf_top.max(end))
}

impl TreeWhat {
    fn top(self) -> i32 {
        match self { Self::Crown { top, trunk, .. } => crown_top(top, trunk), Self::Palm(p) => p.top }
    }

    // The same bridge clearance applies to trees beside a bay and in open space.
    fn clipped(self, bridges: &ColumnBridges, g: i32) -> Option<Self> {
        if !bridges.has_deck() { return Some(self); }
        let cap = bridges.lowest_soffit_above(g)? - 4;
        match self {
            Self::Palm(p) => p.clip_below(cap).map(Self::Palm),
            Self::Crown { foot, top, lower, trunk, tint, edge } => {
                let clip = |[a, b]: [i32; 2]| (a <= b.min(cap)).then_some([a, b.min(cap)]);
                let trunk = trunk.and_then(clip);
                let lower = lower.and_then(clip);
                let (foot, top, lower) = if let Some([a, b]) = clip([foot, top]) {
                    (a, b, lower)
                } else if let Some([a, b]) = lower {
                    (a, b, None)
                } else {
                    let end = trunk?[1];
                    (end + 1, end, None)
                };
                Some(Self::Crown { foot, top, lower, trunk, tint, edge })
            }
        }
    }
}

enum OwnedWhat {
    Open,
    In(usize, usize, Probe, i32, u8, bool, i32, i32, f32, bool),
    By(usize, usize, Probe, i32, bool, Option<TreeWhat>),
    Crown { foot: i32, top: i32, lower: Option<[i32; 2]>, trunk: Option<[i32; 2]>, tint: u8, edge: f32 },
    Palm(PalmColumn),
    Mass(i32, u8, Kind),
}

impl OwnedColumn {
    #[inline]
    fn as_column<'a>(&'a self, packs: &'a [Pack]) -> Column<'a> {
        let what = match self.what {
            OwnedWhat::Open => What::Open,
            OwnedWhat::In(pi, bi, probe, roof, tint, pitched, wall_top, step_below, step_far, skybridge) =>
                What::In(&packs[pi].buildings[bi], probe, roof, tint, pitched, wall_top, step_below, step_far, skybridge),
            OwnedWhat::By(pi, bi, probe, roof, stepped, tree) => What::By(&packs[pi].buildings[bi], probe, roof, stepped, tree),
            OwnedWhat::Crown { foot, top, lower, trunk, tint, edge } => What::Crown { foot, top, lower, trunk, tint, edge },
            OwnedWhat::Palm(palm) => What::Palm(palm),
            OwnedWhat::Mass(roof, tint, wall) => What::Mass(roof, tint, wall),
        };
        Column {
            g: self.g,
            road_top4: self.road_top4,
            ground: self.ground,
            kerb: self.kerb,
            what,
            fixtures: Vec::new(),
            heroes: self.heroes,
            hero_n: self.hero_n,
            bridges: self.bridges,
        }
    }
}

#[inline]
fn heroes_from_slice(heroes: &[Hero], x: i32, z: i32, size: i32) -> ([Option<(Hero, f32, f32)>; 2], u8) {
    if heroes.is_empty() {
        return ([None, None], 0);
    }
    let mut out = [None, None];
    let mut n = 0u8;
    let half = if size == 1 { 0.5 } else { size as f32 * 0.5 };
    for h in heroes {
        if x < h.low[0] || z < h.low[1] || x > h.high[0] || z > h.high[1] {
            continue;
        }
        let (u, w) = h.local(x, z, half);
        let Some(r) = heroes::reach(h.sort) else { continue };
        if u >= r[0] && u < r[3] && w >= r[2] && w < r[5] {
            out[n as usize] = Some((*h, u, w));
            n += 1;
            if n == 2 {
                break;
            }
        }
    }
    (out, n)
}

/// Reclassify steep unpaved ground slopes so:
/// - Within motorway viaduct corridors (`near_motorway`), sheer cut-slopes (>45% DEM slope) render as weathered
///   architectural concrete retaining walls instead of melted asphalt or glaring white yard concrete (#228).
/// - On residential / park-border steep bare `YARD` lots (>19% DEM slope, `slope_sq > 0.0361`, unkerbed),
///   sloped unpaved hillside parcels render as vegetated San Francisco hillside turf (`GRASS`) — or sheer natural
///   stone (`ROCK`) above 110% grade — instead of bare grey concrete rubble piles (#868), while flat courtyards,
///   plazas, sidewalks, stairs, and streets remain untouched.
#[inline]
fn apply_steep_slope(p: &Pack, x: i32, z: i32, class: u8, kerb_sdf: Option<f32>, near_motorway: bool, ground: &mut Kind, kerb: &mut i32) {
    let slope_sq = p.ground_slope_sq(x, z);
    if !near_motorway {
        if (class & 7) == YARD && kerb_sdf.is_none() && slope_sq > 0.0361 {
            *ground = if slope_sq > 1.21 {
                kind(ROCK, grey(9))
            } else {
                kind(GRASS, grass_tint(OWN))
            };
            *kerb = 0;
        }
        return;
    }
    if slope_sq > 0.2025 {
        match class & 7 {
            ROAD if kerb_sdf.is_none() => {
                *ground = kind(CONCRETE, grey(7));
                *kerb = 0;
                return;
            }
            YARD | PAVEMENT if kerb_sdf.is_none() && slope_sq > 0.2304 => {
                *ground = kind(CONCRETE, grey(6));
                *kerb = 0;
                return;
            }
            _ => {}
        }
    }
    // Unkerbed `YARD` strips directly abutting `ROAD` in motorway corridors (e.g. grounded I-280/US-101 shoulders & medians):
    // tone raw bright aerial tint down to weathered highway shoulder concrete (`grey(8)`), leaving courtyards & plazas untouched.
    if (class & 7) == YARD && kerb_sdf.is_none() && p.tstep > 0 && p.tstep <= 10 {
        let mut adj_road = false;
        let mut adj_pave = false;
        for (ox, oz) in [(35, 0), (-35, 0), (0, 35), (0, -35), (70, 0), (-70, 0), (0, 70), (0, -70)] {
            let c = p.surface(x + ox, z + oz).0 & 7;
            if c == ROAD { adj_road = true; }
            else if c == PAVEMENT { adj_pave = true; }
        }
        if adj_road && !adj_pave {
            *ground = kind(CONCRETE, grey(8));
        } else if slope_sq > 0.0361 {
            *ground = kind(GRASS, grass_tint(OWN));
            *kerb = 0;
        }
    }
}

// Constrain the four edges of the footprint, sharing each correction
// between both samples. A one-sided clamp shifts a survey jump into the
// next cell. Ordinary grades keep all four measured heights.
fn grade_samples([nw, n, w, c]: [f32; 4]) -> [f32; 4] {
    let limit = |a: f32, b: f32| {
        let d = b - a;
        let shift = (d - d.clamp(-0.4, 0.4)) * 0.5;
        (a + shift, b - shift)
    };
    let (nw, n) = limit(nw, n);
    let (w, se) = limit(w, c);
    let (nw, w) = limit(nw, w);
    let (n, se) = limit(n, se);
    // Never move the footprint out of its supported vertical band.
    let offset = (se - c).clamp(-0.4, 0.4) - (se - c);
    [nw + offset, n + offset, w + offset, se + offset]
}

fn owned_column(packs: &[Pack], pack_indices: &[usize], heroes_slice: &[Hero], marks: &[[i32; 4]], kerbs: &[KerbEval], bridges_slice: &[BridgeSegEval], piers_slice: &[BridgePier], near_motorway: bool, x: i32, z: i32, size: i32, least: i32) -> OwnedColumn {
    let (heroes, hero_n) = heroes_from_slice(heroes_slice, x, z, size);
    let half = if size == 1 { 0.5 } else { size as f32 * 0.5 };
    let bridges = bridges::eval_slice(bridges_slice, piers_slice, x as f32 + half, z as f32 + half, size);
    let picked = pack_indices.iter().copied().find(|&pi| packs[pi].gstep >= least && packs[pi].holds(x, z))
        .or_else(|| pack_indices.iter().copied().find(|&pi| packs[pi].holds(x, z)));
    let Some(pi) = picked else {
        return OwnedColumn { g: BED, road_top4: None, ground: kind(SAND, OWN), kerb: 0, curb: None, graded: None, fixtures: Vec::new(), what: OwnedWhat::Open, heroes, hero_n, bridges };
    };
    let p = &packs[pi];
    let tread = tread_ground(&heroes[..hero_n as usize]);
    let ground_height = tread.unwrap_or_else(|| p.ground_height(x, z));
    let g = p.ground_cells(x, z, ground_height);
    let raw_sdf = p.resolve_kerb_slice(kerbs, x, z);
    let (mut class, tint, kerb_sdf) = p.surface_with_kerbs(x, z, raw_sdf);
    if class & 7 == ROAD && heroes[..hero_n as usize].iter().flatten().any(|(h, u, w)| {
        h.sort == heroes::GOLDEN_GATE && heroes::draped_north_highway(*u, *w, ground_height * 0.1)
    }) {
        class = GRASS_HERE;
    }
    let graphed = class & 7 == ROAD && marks.iter().any(|c| x >= c[0] && z >= c[1] && x < c[2] && z < c[3]);
    if graphed { class &= !96; }
    // Every road cell uses the city's single asphalt grey (`MEASURED_ASPHALT`), including unmeasured aerial cells
    // under cars/shadows/foliage that previously fell back to dark `OWN` and left dark blotches across lanes (#1114).
    let (mut ground, mut kerb) = match class & 7 {
        _ if tread.is_some() => (kind(CONCRETE, colour(2, 7)), 0),
        ROAD if class & 64 != 0 => (kind(STEEL, grey(8)), 0),
        ROAD if class & 32 != 0 => (kind(CONCRETE, grey(1)), 0),
        ROAD => (kind(ASPHALT, MEASURED_ASPHALT), 0),
        // Uniform 10 cm kerb height: raw 50 cm flush-cutout (bit 32) and 20 cm DEM spike (bit 128) flags punched jagged notches into corners (#150).
        PAVEMENT => (kind(CONCRETE, grey(5)), 1),
        GRASS_HERE => (kind(GRASS, grass_tint(OWN)), 0),
        WATER_HERE if g > 4 => (kind(WATER, colour(13, 5)), 0),
        WATER_HERE => (kind(SAND, OWN), 0),
        YARD => (kind(CONCRETE, tint), 0),
        _ => (kind(EARTH, OWN), 0),
    };
    if tread.is_none() && hero_n == 0 {
        apply_steep_slope(p, x, z, class, kerb_sdf, near_motorway, &mut ground, &mut kerb);
    }
    let tree = || p.tree_what(&heroes, x, z, g, size, class, tint).and_then(|t| t.clipped(&bridges, g));
    let vegetation = |tree| match tree {
        Some(TreeWhat::Crown { foot, top, lower, trunk, tint, edge }) => OwnedWhat::Crown { foot, top, lower, trunk, tint, edge },
        Some(TreeWhat::Palm(palm)) => OwnedWhat::Palm(palm),
        None => OwnedWhat::Open,
    };
    let what = match p.facade_idx(x, z, size) {
        Some((bi, probe)) if probe.inside => {
            let b = &p.buildings[bi];
            let (roof, wall_top, pitched, roof_tint_byte, is_fitted) =
                if let Some(ev) = p.eval_fitted_roof(bi, x, z, probe.far, size) {
                    (ev.roof.max(g + 22), ev.wall_top, ev.pitched, ev.tint, true)
                } else {
                    let raster = p.roof_raster(b, x, z);
                    let (roof, wall_top, pitched) = p.edge_roof(b, &probe, x, z, raster);
                    (roof.max(g + 22), wall_top, pitched, tint, false)
                };
            let (mut step_below, mut step_far) = (i32::MAX, 1e9f32);
            if !is_fitted && probe.far >= 3.0 * size as f32 && size <= 4 && probe.looks & 2 != 0 && !(probe.far < 15.0 && wall_top >= roof - 14) {
                let (cx, cz) = (x as f32 + 0.5, z as f32 + 0.5);
                let far = probe.far.max(0.01);
                let (ox, oz) = ((probe.on[0] - cx) / far, (probe.on[1] - cz) / far);
                let d1 = 1.4 * size as f32;
                let d2 = 2.6 * size as f32;
                let d3 = 3.8 * size as f32;
                let f1 = p.top((cx + ox * d1).floor() as i32, (cz + oz * d1).floor() as i32);
                let f2 = p.top((cx + ox * d2).floor() as i32, (cz + oz * d2).floor() as i32);
                let f3 = p.top((cx + ox * d3).floor() as i32, (cz + oz * d3).floor() as i32);
                if let Some(low) = f1.filter(|&fr| roof > fr + 14) {
                    step_below = low;
                    step_far = if size == 1 { 0.5 } else { 1.5 };
                } else if let Some(low) = f2.filter(|&fr| roof > fr + 14) {
                    step_below = low;
                    step_far = 1.6;
                } else if let Some(low) = f3.filter(|&fr| roof > fr + 14) {
                    step_below = low;
                    step_far = 2.5;
                }
            }
            let skybridge = p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0);
            if skybridge && class & 7 != ROAD && kerb_sdf.is_none() && p.skybridge_over_road(packs, bi, x, z) {
                ground = kind(ASPHALT, MEASURED_ASPHALT);
                kerb = 0;
            }
            OwnedWhat::In(pi, bi, probe, roof, roof_tint_byte, pitched, wall_top, step_below, step_far, skybridge)
        }
        Some((bi, probe)) if size <= 2 && probe.looks & 2 != 0 => {
            // Only Style C extends plain street edges past the old 8-cell
            // limit. Preserve vegetation there, including a missing eave.
            let foliage = if probe.far >= 8.0 && probe.looks >> 24 == 0 { tree() } else { None };
            match p.projection_roof(bi, &probe, x, z) {
                Some((roof, stepped)) => OwnedWhat::By(pi, bi, probe, roof, stepped, foliage),
                None => vegetation(foliage),
            }
        }
        _ if class & BUILT != 0 => match (p.top(x, z), p.cell(x, z)) {
            (Some(roof), Some(here)) if roof > g => OwnedWhat::Mass(roof, tint, match p.walls.get(here) { Some(&w) if w != 0 => w as Kind, _ => kind(PLASTER, OWN) }),
            _ => OwnedWhat::Open,
        },
        _ => vegetation(tree()),
    };
    let what = match what {
        OwnedWhat::Mass(roof, _, _) if bridges.has_deck() && bridges.lowest_soffit_above(g).map_or(true, |s| roof >= s - 12) => {
            OwnedWhat::Open
        }
        other => other,
    };
    let ramped = size == 1 && tread.is_none() && class & 7 != WATER_HERE && !p.steps(x, z, class) && !matches!(what, OwnedWhat::In(.., false) | OwnedWhat::Mass(..));
    let road_top4 = ramped.then(|| ((ground_height + 1.0 + kerb as f32) * 4.0).round() as i32);
    // Coarse cells snap a street's top to whole cells of 20 cm: a graded street is drawn as terraces from 51 m
    // (#1114). Its top cell is graded instead, as `road_top4` grades a 10 cm one — including under overhanging tree
    // crowns, palms, and building eaves (`What::Crown`, `What::Palm`, `What::By`), keeping the 10 cm kerb height at L1.
    let graded = (size > 1 && size <= GRADED_MOST && tread.is_none() && matches!(class & 7, ROAD | PAVEMENT) && !p.steps(x, z, class)
        && !matches!(what, OwnedWhat::In(.., false) | OwnedWhat::Mass(..))).then(|| {
        // L0 samples at integer coordinates. Evaluating a tangent plane at
        // subcell centres shifts that survey by half a cell and can reverse
        // a small rise at a knot. Match the four L0 footprints instead.
        // Keep the existing slope limit at abrupt lidar discontinuities.
        let height = |h: f32| ((h + 1.0 + kerb as f32) * 2.0).round() as i32;
        grade_samples([p.ground_height(x - 1, z - 1), p.ground_height(x, z - 1),
            p.ground_height(x - 1, z), ground_height]).map(height)
    });
    let curb = if ramped && !bridges.has_deck() {
        let base_top4 = ((ground_height + 1.0) * 4.0).round() as i32;
        let road_kind = kind(ASPHALT, MEASURED_ASPHALT);
        let pave_kind = kind(CONCRETE, grey(5));
        if kerb_sdf.is_some_and(|d| d.abs() < 0.78) {
            Some(CurbCarve { base_top4, road_kind, pave_kind, pack_idx: None })
        } else if kerb_sdf.is_none() && p.unkerbed_road_at(x as f32 + 0.5, z as f32 + 0.5).is_some_and(|r| (r - 0.5).abs() < 0.28) {
            Some(CurbCarve { base_top4, road_kind, pave_kind, pack_idx: Some(pi as u16) })
        } else {
            None
        }
    } else {
        None
    };
    let mut fixtures = p.fixture_spans(x, z, size);
    clear_cables(&mut fixtures, g);
    if let Some(soffit) = bridges.lowest_soffit_above(g) {
        fixtures.retain(|f| f.high < soffit - 2);
    }
    OwnedColumn { g, road_top4, ground, kerb, curb, graded, fixtures, what, heroes, hero_n, bridges }
}

/// Zero-allocation fast solidity/air check for `(x, y, z)` in unedited Bay packs:
/// - Returns `Some(true)` immediately when `y <= p.ground(x, z)` (ground/earth is always solid).
/// - Returns `Some(false)` immediately when `y` is strictly above ground, lidar DSM/roofs, buildings, and fixtures.
/// - Returns `None` on hero/bridge columns or in the thin surface/wall band where full `column()` detail is required.
#[inline]
fn fast_solid_check(packs: &[Pack], x: i32, y: i32, z: i32) -> Option<bool> {
    if near_broadway_tunnel(x, z) {
        return None;
    }
    let (_, hero_n) = heroes_at(x, z, 1);
    if hero_n > 0 || BRIDGES.with_borrow(|b| !b.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1).is_empty()) {
        return None;
    }
    let Some(p) = pick(packs, x, z, 1) else {
        return Some(y <= BED);
    };
    let bx = ((x - p.gx0) >> BLOCK).clamp(0, p.bw - 1);
    let bz = ((z - p.gz0) >> BLOCK).clamp(0, p.bw - 1);
    if y > p.highs[(bz * p.bw + bx) as usize] as i32 + 4 {
        return Some(false);
    }
    let g = p.ground(x, z);
    if y <= g {
        return Some(true);
    }
    if y <= g + 4 {
        return None;
    }
    if !p.fixtures_near.is_empty() {
        let px = ((x - p.gx0) >> PATCH).clamp(0, p.pw - 1);
        let pz = ((z - p.gz0) >> PATCH).clamp(0, p.pw - 1);
        for &fi in p.fixtures_near.get((pz * p.pw + px) as usize) {
            let r = p.fixtures[fi as usize];
            let pad = (r[6].max(0) + 9) / 10 + 2;
            let y_pad = pad.max(4);
            if y <= r[1].max(r[4]) + y_pad
                && y >= r[1].min(r[4]) - y_pad
                && x >= r[0].min(r[3]) - pad
                && x <= r[0].max(r[3]) + pad
                && z >= r[2].min(r[5]) - pad
                && z <= r[2].max(r[5]) + pad
            {
                return None;
            }
        }
    }
    if let Some(t) = p.top(x, z) {
        if y <= t + 8 {
            return None;
        }
    }
    if !p.stems.is_empty() && p.has_stem_near(x, z, y) {
        return None;
    }
    match p.building_idx(x, z) {
        None => Some(false),
        Some((bi, probe)) => {
            let b = &p.buildings[bi];
            let edge_eave = if probe.looks & 128 != 0 { (probe.looks >> 8) as i16 as i32 } else { b.eave_med };
            let roof_h = p.eval_fitted_roof(bi, x, z, probe.far, 1)
                .map_or_else(|| p.roof_raster(b, x, z), |ev| ev.roof);
            if y > g + 26 && y > b.eave_med + 16 && y > edge_eave + 8 && y > roof_h + 8 {
                Some(false)
            } else {
                None
            }
        }
    }
}

/// Fast single-cell kind query for unedited Bay columns (#73). Uses a 2048-entry direct-mapped cache for open columns
/// and upper-air bounds across non-bridge columns, skips kerb SDF above ground+kerb, and fast-checks open air above roofs/fixtures.
pub fn kind_single(x: i32, y: i32, z: i32) -> Kind {
    let in_tunnel = near_broadway_tunnel(x, z);
    if in_tunnel {
        let g = PACKS.with_borrow(|packs| pick(packs, x, z, 1).map(|p| p.ground_height(x, z)));
        if let Some(tk) = broadway_tunnel_at(x, y, z, 1, g) {
            return tk;
        }
    }
    let epoch = PACK_GEN.get();
    let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & 2047;
    let cached = if in_tunnel {
        None
    } else {
        SOLID_CACHE.with_borrow(|cache| {
            let e = cache[idx];
            (e.epoch == epoch && e.x == x && e.z == z).then_some(e)
        })
    };
    if let Some(e) = cached {
        if y > e.air_above {
            return 0;
        }
        if y < e.ceil {
            return if y <= e.g {
                if y >= e.g - 6 { e.ground } else { kind(EARTH, OWN) }
            } else if y <= e.top {
                e.ground
            } else {
                0
            };
        }
    }
    PACKS.with_borrow(|packs| {
        if matches!(fast_solid_check(packs, x, y, z), Some(false)) {
            return 0;
        }
        let (c, skipped_kerbs) = column_for_min_y(packs, x, z, 1, Some(y));
        if !skipped_kerbs && !in_tunnel && c.hero_n == 0 && c.bridges.is_empty() {
            let max_fix = c.fixtures.iter().map(|f| f.high).max().unwrap_or(i32::MIN);
            let (ceil, col_top) = match c.what {
                What::Open => (c.fixtures.iter().map(|f| f.low).min().unwrap_or(i32::MAX), c.g + c.kerb),
                What::By(_, _, roof, _, Some(t)) => (i32::MIN, t.top().max(roof + 4).max(c.g + c.kerb)),
                What::In(_, _, roof, ..) | What::By(_, _, roof, ..) | What::Mass(roof, ..) => (i32::MIN, (roof + 4).max(c.g + c.kerb)),
                What::Crown { top, trunk, .. } => (i32::MIN, crown_top(top, trunk).max(c.g + c.kerb)),
                What::Palm(PalmColumn { top, .. }) => (i32::MIN, top.max(c.g + c.kerb)),
            };
            let air_above = col_top.max(max_fix);
            SOLID_CACHE.with_borrow_mut(|cache| {
                cache[idx] = SolidEntry { x, z, epoch, top: c.g + c.kerb, g: c.g, ground: c.ground, ceil, air_above };
            });
        }
        kind_at(&c, x, y, z, 1)
    })
}

/// Fast single-column intermediate barrier classifier for `nav::heightfield::classify_transition`.
/// Builds column `(x, z)` once and probes every cell from the knee to the head on it, as
/// `nav::heightfield::probe_barrier_dense` does on a region (skips `Kerbs` when `y_hi + 3 > g + 1` with no
/// overhead canopy). Returns:
/// - `0`: clear
/// - `1`: knee barrier (a solid cell in `y_hi + 3..=y_hi + 6`)
/// - `2`: waist barrier (a solid cell in `y_hi + 7..=y_hi + 10`)
/// - `3`: head/torso wall (a solid cell in `y_hi + 11..y_hi + AGENT_TALL`)
pub(crate) fn nav_barrier_column(x: i32, z: i32, y_hi: i32) -> u8 {
    use crate::nav::heightfield::AGENT_TALL;
    let y_head = y_hi + AGENT_TALL - 1;
    let epoch = PACK_GEN.get();
    let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & 2047;
    let in_tunnel = near_broadway_tunnel(x, z);
    let cached = if in_tunnel {
        None
    } else {
        SOLID_CACHE.with_borrow(|cache| {
            let e = cache[idx];
            (e.epoch == epoch && e.x == x && e.z == z && y_head < e.ceil).then_some(e)
        })
    };
    if let Some(e) = cached {
        return if y_hi + 11 <= e.top {
            3
        } else if y_hi + 7 <= e.top {
            2
        } else if y_hi + 3 <= e.top {
            1
        } else {
            0
        };
    }
    PACKS.with_borrow(|packs| {
        let (c, skipped_kerbs) = column_for_min_y(packs, x, z, 1, Some(y_hi + 3));
        if !in_tunnel && matches!(c.what, What::Open) && c.hero_n == 0 && c.bridges.is_empty() {
            let ceil = c.fixtures.iter().map(|f| f.low).min().unwrap_or(i32::MAX);
            let max_fix = c.fixtures.iter().map(|f| f.high).max().unwrap_or(i32::MIN);
            let top = c.g + c.kerb;
            let air_above = top.max(max_fix);
            if !skipped_kerbs {
                SOLID_CACHE.with_borrow_mut(|cache| {
                    cache[idx] = SolidEntry { x, z, epoch, top, g: c.g, ground: c.ground, ceil, air_above };
                });
            }
            if y_head < ceil {
                return if y_hi + 11 <= top {
                    3
                } else if y_hi + 7 <= top {
                    2
                } else if y_hi + 3 <= top {
                    1
                } else {
                    0
                };
            }
        }
        // Every cell from knee to head, as the heightfield probes a region (#401): a thin rail or deck between the old
        // five sample heights is a barrier here too.
        crate::nav::heightfield::probe_barrier_dense(|wy| crate::nav::heightfield::walked(kind_at(&c, x, wy, z, 1)) != 0, y_hi)
    })
}

/// Fast single-cell solidity query for unedited Bay columns (#73), used by `Ground::solid` so moving cars and falling
/// debris never build 262k-cell sectors or pay full `column()` cost in open air or underground.
#[inline]
pub fn solid_single(x: i32, y: i32, z: i32) -> bool {
    let in_tunnel = near_broadway_tunnel(x, z);
    if in_tunnel {
        let g = PACKS.with_borrow(|packs| pick(packs, x, z, 1).map(|p| p.ground_height(x, z)));
        if let Some(tk) = broadway_tunnel_at(x, y, z, 1, g) {
            return tk != 0;
        }
    }
    let epoch = PACK_GEN.get();
    let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & 2047;
    let cached = if in_tunnel {
        None
    } else {
        SOLID_CACHE.with_borrow(|cache| {
            let e = cache[idx];
            (e.epoch == epoch && e.x == x && e.z == z).then_some(e)
        })
    };
    if let Some(e) = cached {
        if y > e.air_above {
            return false;
        }
        if y <= e.g {
            return true;
        }
        if y < e.ceil {
            return y <= e.top;
        }
    }
    if let Some(hit) = PACKS.with_borrow(|packs| fast_solid_check(packs, x, y, z)) {
        return hit;
    }
    kind_single(x, y, z) != 0
}

/// How an unedited Bay cell gives way to a body in it (kinds.rs `gives_way`, `Ground::yields`): 0 for air and for
/// what stops a body. The ground and the kerb, which every wheel touches every step, and the open air over them are
/// answered from the column cache without building the column; only a cell in what stands on it asks what it is.
#[inline]
pub fn yields_single(x: i32, y: i32, z: i32) -> f32 {
    if !near_broadway_tunnel(x, z) {
        let epoch = PACK_GEN.get();
        let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & 2047;
        let cached = SOLID_CACHE.with_borrow(|cache| {
            let e = cache[idx];
            (e.epoch == epoch && e.x == x && e.z == z).then_some(e)
        });
        if let Some(e) = cached {
            if y > e.air_above || y <= e.g || y < e.ceil {
                return 0.0;
            }
        }
    }
    crate::kinds::gives_way(crate::kinds::material(kind_single(x, y, z)))
}

/// Fast single-column top solid cell + 1 at or below `y` within `depth` cells (#73), or `i32::MIN` if none.
pub fn under(x: i32, y: i32, z: i32, depth: i32) -> i32 {
    let epoch = PACK_GEN.get();
    let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & 2047;
    let in_tunnel = near_broadway_tunnel(x, z);
    let cached = if in_tunnel {
        None
    } else {
        SOLID_CACHE.with_borrow(|cache| {
            let e = cache[idx];
            (e.epoch == epoch && e.x == x && e.z == z && y < e.ceil).then_some(e)
        })
    };
    if let Some(e) = cached {
        return if y <= e.top {
            y + 1
        } else if e.top > y - depth {
            e.top + 1
        } else {
            i32::MIN
        };
    }
    PACKS.with_borrow(|packs| {
        let c = column(packs, x, z, 1);
        if !in_tunnel && c.hero_n == 0 && c.bridges.is_empty() {
            let max_fix = c.fixtures.iter().map(|f| f.high).max().unwrap_or(i32::MIN);
            if matches!(c.what, What::Open) {
                let top = c.g + c.kerb;
                let ceil = c.fixtures.iter().map(|f| f.low).min().unwrap_or(i32::MAX);
                let air_above = top.max(max_fix);
                SOLID_CACHE.with_borrow_mut(|cache| {
                    cache[idx] = SolidEntry { x, z, epoch, top, g: c.g, ground: c.ground, ceil, air_above };
                });
                if y < ceil {
                    return if y <= top { y + 1 } else if top > y - depth { top + 1 } else { i32::MIN };
                }
            } else {
                let col_top = match c.what {
                    What::By(_, _, roof, _, Some(t)) => t.top().max(roof + 4).max(c.g + c.kerb),
                    What::In(_, _, roof, ..) | What::By(_, _, roof, ..) | What::Mass(roof, ..) => (roof + 4).max(c.g + c.kerb),
                    What::Crown { top, trunk, .. } => crown_top(top, trunk).max(c.g + c.kerb),
                    What::Palm(PalmColumn { top, .. }) => top.max(c.g + c.kerb),
                    What::Open => unreachable!(),
                };
                let air_above = col_top.max(max_fix);
                SOLID_CACHE.with_borrow_mut(|cache| {
                    cache[idx] = SolidEntry { x, z, epoch, top: c.g + c.kerb, g: c.g, ground: c.ground, ceil: i32::MIN, air_above };
                });
            }
        }
        let end = y - depth;
        let mut at = y;
        while at > end {
            if kind_at(&c, x, at, z, 1) != 0 {
                return at + 1;
            }
            at -= 1;
        }
        i32::MIN
    })
}

/// What a column of the Bay holds, in one pack's knowledge: asked cell by cell with `kind_at`.
struct Column<'a> {
    g: i32,
    road_top4: Option<i32>,
    /// The ground's top cell's kind, and how many cells of it stand over the ground (a pavement's kerb).
    ground: Kind,
    kerb: i32,
    what: What<'a>,
    fixtures: Vec<FixtureSpan>,
    /// Up to two overlapping landmarks this column is in (e.g. Fort Point under the Golden Gate arch), and each
    /// column's middle in its frame (u, w, in metres).
    heroes: [Option<(Hero, f32, f32)>; 2],
    hero_n: u8,
    bridges: ColumnBridges,
}

enum What<'a> {
    Open,
    /// In a building: its roof's cell, colour, whether its roof rises into a pitched gable behind the front,
    /// its clean wall-top eave height (above which interior roof slopes are painted `ROOFING` rather than stucco),
    /// (for stepped-back upper walls behind a lower wing) the lower roof height and depth into the step,
    /// and whether this column sits inside an elevated skybridge span.
    In(&'a Building, Probe, i32, u8, bool, i32, i32, f32, bool),
    /// Just outside one, where its bays and cornice stand: how high its wall is there, and whether a pitched gable
    /// or taller upper wall rises directly behind it.
    By(&'a Building, Probe, i32, bool, Option<TreeWhat>),
    /// Leaves from foot to top, with an optional inclusive wood span for the trunk or a limb.
    Crown { foot: i32, top: i32, lower: Option<[i32; 2]>, trunk: Option<[i32; 2]>, tint: u8, edge: f32 },
    /// A species-aware palm column (slender curved ringed trunk, crownshaft, and radiating arched fronds).
    Palm(PalmColumn),
    /// A building seen from far, from a pack with no outlines: its roof's cell and colour, and its wall.
    Mass(i32, u8, Kind),
}

/// The landmarks a column is in (up to two overlapping), where the world's cells are fine enough to show them.
fn heroes_at(x: i32, z: i32, size: i32) -> ([Option<(Hero, f32, f32)>; 2], u8) {
    if size > heroes::REALM_MOST || !LANDMARKS.get() {
        return ([None, None], 0);
    }
    HEROES.with_borrow(|all| {
        let mut out = [None, None];
        let mut n = 0u8;
        let half = if size == 1 { 0.5 } else { size as f32 * 0.5 };
        for h in all.iter().filter(|h| x >= h.low[0] && z >= h.low[1] && x <= h.high[0] && z <= h.high[1]) {
            let (u, w) = h.local(x, z, half);
            if let Some(r) = heroes::reach(h.sort) {
                if u >= r[0] && u < r[3] && w >= r[2] && w < r[5] {
                    out[n as usize] = Some((*h, u, w));
                    n += 1;
                    if n == 2 {
                        break;
                    }
                }
            }
        }
        (out, n)
    })
}

/// The top solid cell of a measured stair tread. Its upper face is the walking height.
fn tread_ground(places: &[Option<(Hero, f32, f32)>]) -> Option<f32> {
    places.iter().flatten().find_map(|(h, u, w)| {
        if h.sort != heroes::CONSERVATORY { return None; }
        heroes::conservatory_stairs(*u, *w).map(|height| h.at[1] as f32 + height * 10.0 - 1.0)
    })
}

fn column<'a>(packs: &'a [Pack], x: i32, z: i32, size: i32) -> Column<'a> {
    column_for_min_y(packs, x, z, size, None).0
}

fn column_for_min_y<'a>(packs: &'a [Pack], x: i32, z: i32, size: i32, min_y: Option<i32>) -> (Column<'a>, bool) {
    let (heroes, hero_n) = heroes_at(x, z, size);
    let half = if size == 1 { 0.5 } else { size as f32 * 0.5 };
    let (bridges, near_motorway) = BRIDGES.with_borrow(|b| (b.eval_point(x as f32 + half, z as f32 + half, size), b.near_motorway(x, z)));
    let Some(p) = pick(packs, x, z, size) else {
        return (Column { g: BED, road_top4: None, ground: kind(SAND, OWN), kerb: 0, fixtures: Vec::new(), what: What::Open, heroes, hero_n, bridges }, false);
    };
    let tread = tread_ground(&heroes[..hero_n as usize]);
    let ground_height = tread.unwrap_or_else(|| p.ground_height(x, z));
    let g = p.ground_cells(x, z, ground_height);
    let raw_class = p.cell(x, z).map_or(GRASS_HERE, |here| p.class[here]);
    let kerb_eligible = size <= 4 && matches!(raw_class & 7, ROAD | PAVEMENT);
    let facade = p.facade_idx(x, z, size);
    // Projecting walls also depend on the surveyed roadway above kerb height.
    let by_wall = size <= 2 && facade.is_some_and(|(_, q)| !q.inside && q.looks & 2 != 0);
    let need_kerbs = kerb_eligible && (raw_class & CANOPY != 0 || by_wall
        || min_y.is_none_or(|y| y <= g + 1 || (!p.stems.is_empty() && p.has_stem_near(x, z, y))));
    let skipped_kerbs = kerb_eligible && !need_kerbs;
    let raw_sdf = if need_kerbs {
        KERBS.with_borrow(|kb| p.resolve_kerb_global(kb, x, z))
    } else {
        None
    };
    let (mut class, tint, kerb_sdf) = p.surface_with_kerbs(x, z, raw_sdf);
    if class & 7 == ROAD && heroes[..hero_n as usize].iter().flatten().any(|(h, u, w)| {
        h.sort == heroes::GOLDEN_GATE && heroes::draped_north_highway(*u, *w, ground_height * 0.1)
    }) {
        class = GRASS_HERE;
    }
    // Where the graph's marks are drawn, the bake's paint and rails are not (`Marks`).
    let graphed = class & 7 == ROAD && marked_place(x, z);
    if graphed { class &= !96; }
    // Every road cell uses the city's single asphalt grey (`MEASURED_ASPHALT`), darker than pavement as in street
    // photographs (#450) and free of both aerial-tint blotches and dark `OWN` fallbacks under shadows/cars (#1114).
    let (mut ground, mut kerb) = match class & 7 {
        _ if tread.is_some() => (kind(CONCRETE, colour(2, 7)), 0),
        ROAD if class & 64 != 0 => (kind(STEEL, grey(8)), 0),
        ROAD if class & 32 != 0 => (kind(CONCRETE, grey(1)), 0),
        ROAD => (kind(ASPHALT, MEASURED_ASPHALT), 0),
        // Pavement a grey step under the concrete's own: in sun it read brighter than the street photographs' (#450).
        // Uniform 10 cm kerb height: raw 50 cm flush-cutout (bit 32) and 20 cm DEM spike (bit 128) flags punched jagged notches into corners (#150).
        PAVEMENT => (kind(CONCRETE, grey(5)), 1),
        GRASS_HERE => (kind(GRASS, grass_tint(OWN)), 0),
        // Elevated inland water (park ponds, lagoons, lakes, rivers): render as real water so it ripples and reflects (#60).
        WATER_HERE if g > 4 => (kind(WATER, colour(13, 5)), 0),
        WATER_HERE => (kind(SAND, OWN), 0),
        YARD => (kind(CONCRETE, tint), 0),
        _ => (kind(EARTH, OWN), 0),
    };
    if tread.is_none() && hero_n == 0 {
        apply_steep_slope(p, x, z, class, kerb_sdf, near_motorway, &mut ground, &mut kerb);
    }
    let tree = || p.tree_what(&heroes, x, z, g, size, class, tint).and_then(|t| t.clipped(&bridges, g));
    let vegetation = |tree| match tree {
        Some(TreeWhat::Crown { foot, top, lower, trunk, tint, edge }) => What::Crown { foot, top, lower, trunk, tint, edge },
        Some(TreeWhat::Palm(palm)) => What::Palm(palm),
        None => What::Open,
    };
    let what = match facade {
        Some((bi, probe)) if probe.inside => {
            let b = &p.buildings[bi];
            let (roof, wall_top, pitched, roof_tint_byte, is_fitted) =
                if let Some(ev) = p.eval_fitted_roof(bi, x, z, probe.far, size) {
                    (ev.roof.max(g + 22), ev.wall_top, ev.pitched, ev.tint, true)
                } else {
                    let raster = p.roof_raster(b, x, z);
                    // Glass and the vertical wall can be the highest lidar return at its edge.
                    // Give a surveyed plane one eave; blend into the roof over the next metre.
                    // On pitched gables where lidar rises > 0.6 m above the eave, keep the gable slope intact instead of
                    // decapitating it flat at `eave + 3` (#60), while never smearing > 2.0 m vertical setbacks into ramps.
                    let (roof, wall_top, pitched) = p.edge_roof(b, &probe, x, z, raster);
                    (roof.max(g + 22), wall_top, pitched, tint, false)
                };
            // Exposed stepped-back upper walls (e.g. a genuine upper storey >= 2.4 m tall rising behind a lower wing,
            // backed by a plateau >= 1.5 m deep so 1 m lidar spikes never sprout sliced half-windows) sit past `probe.far >= 3*size`.
            let (mut step_below, mut step_far) = (i32::MAX, 1e9f32);
            if !is_fitted && probe.far >= 3.0 * size as f32 && size <= 4 && probe.looks & 2 != 0 && !(probe.far < 15.0 && wall_top >= roof - 14) {
                let (cx, cz) = (x as f32 + 0.5, z as f32 + 0.5);
                let far = probe.far.max(0.01);
                let (ox, oz) = ((probe.on[0] - cx) / far, (probe.on[1] - cz) / far);
                let d1 = 1.4 * size as f32;
                let d2 = 2.6 * size as f32;
                let d3 = 3.8 * size as f32;
                let f1 = p.top((cx + ox * d1).floor() as i32, (cz + oz * d1).floor() as i32);
                let f2 = p.top((cx + ox * d2).floor() as i32, (cz + oz * d2).floor() as i32);
                let f3 = p.top((cx + ox * d3).floor() as i32, (cz + oz * d3).floor() as i32);
                let back = p.top((cx - ox * 15.0).floor() as i32, (cz - oz * 15.0).floor() as i32);
                let accept = |fr: i32| roof > fr + 24 && back.is_some_and(|bh| (bh - roof).abs() <= 10);
                if let Some(low) = f1.filter(|&fr| accept(fr)) {
                    step_below = low;
                    step_far = if size == 1 { 0.5 } else { 1.5 };
                } else if let Some(low) = f2.filter(|&fr| accept(fr)) {
                    step_below = low;
                    step_far = 1.6;
                } else if let Some(low) = f3.filter(|&fr| accept(fr)) {
                    step_below = low;
                    step_far = 2.5;
                }
            }
            let skybridge = p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0);
            if skybridge && class & 7 != ROAD && kerb_sdf.is_none() && p.skybridge_over_road(packs, bi, x, z) {
                ground = kind(ASPHALT, MEASURED_ASPHALT);
                kerb = 0;
            }
            What::In(b, probe, roof, roof_tint_byte, pitched, wall_top, step_below, step_far, skybridge)
        }
        Some((bi, probe)) if size <= 2 && probe.looks & 2 != 0 => {
            // Only Style C extends plain street edges past the old 8-cell
            // limit. Preserve vegetation there, including a missing eave.
            let foliage = if probe.far >= 8.0 && probe.looks >> 24 == 0 { tree() } else { None };
            match p.projection_roof(bi, &probe, x, z) {
                Some((roof, stepped)) => What::By(&p.buildings[bi], probe, roof, stepped, foliage),
                None => vegetation(foliage),
            }
        }
        _ if class & BUILT != 0 => match (p.top(x, z), p.cell(x, z)) {
            (Some(roof), Some(here)) if roof > g => What::Mass(roof, tint, match p.walls.get(here) { Some(&w) if w != 0 => w as Kind, _ => kind(PLASTER, OWN) }),
            _ => What::Open,
        },
        _ => vegetation(tree()),
    };
    let what = match what {
        What::Mass(roof, _, _) if bridges.has_deck() && bridges.lowest_soffit_above(g).map_or(true, |s| roof >= s - 12) => {
            What::Open
        }
        other => other,
    };
    // The ground's top in quarter cells, for the finest cells' ramp (`grade_rows`): a road's, a pavement's (over its
    // kerb, so the kerb keeps its height up a hill) and a bank's, wherever the ground is open to the sky. Only the
    // measured asphalt had it, and every pavement and bank up Nob Hill and Telegraph Hill was a stair of 10 cm (#450).
    // A flight of steps is that stair on purpose (#364).
    let ramped = size == 1 && tread.is_none() && class & 7 != WATER_HERE && !p.steps(x, z, class) && !matches!(what, What::In(.., false) | What::Mass(..));
    let road_top4 = ramped.then(|| ((ground_height + 1.0 + kerb as f32) * 4.0).round() as i32);
    let mut fixtures = p.fixture_spans(x, z, size);
    clear_cables(&mut fixtures, g);
    if let Some(soffit) = bridges.lowest_soffit_above(g) {
        fixtures.retain(|f| f.high < soffit - 2);
    }
    (Column { g, road_top4, ground, kerb, fixtures, what, heroes, hero_n, bridges }, skipped_kerbs)
}

/// Pure-arithmetic `(cos, sin)` of `turns` (where `1.0` = 2pi), deterministic across wasm32 and native.
#[inline]
fn cos_sin_turns(turns: f32) -> (f32, f32) {
    let f = turns.rem_euclid(1.0) * 4.0;
    let q = f.round() as i32;
    let x = (f - q as f32) * std::f32::consts::FRAC_PI_2;
    let x2 = x * x;
    let s = x * (1.0 + x2 * (-1.0 / 6.0 + x2 * (1.0 / 120.0 - x2 / 5040.0)));
    let c = 1.0 + x2 * (-0.5 + x2 * (1.0 / 24.0 - x2 / 720.0));
    match q & 3 {
        0 => (c, s),
        1 => (-s, c),
        2 => (-c, -s),
        _ => (s, -c),
    }
}

/// Horizontal frond reach in 10 cm cells for a palm trunk `[tx, tz, top_y, flags]`.
#[inline]
fn palm_reach(trunk: [i32; 4], base_g: i32) -> i32 {
    let tall = (trunk[2] - base_g).max(28) as f32;
    let measured = ((trunk[3] >> 8) & 255) as f32;
    let is_fan = trunk[3] & TRUNK_PALM_FAN != 0;
    let base_r = if is_fan {
        (tall * 0.24).clamp(24.0, 36.0)
    } else {
        (tall * 0.34).clamp(32.0, 48.0)
    };
    let r = if measured > 0.0 {
        let cap = if is_fan { 36.0 } else { 48.0 };
        base_r * 0.68 + measured.clamp(20.0, cap) * 0.32
    } else {
        base_r
    };
    r.round() as i32
}

/// Build the palm trunk, crownshaft, and radiating arched frond spans at `(x, z)` for `size`-cell voxels.
fn palm_column(
    trunk: [i32; 4],
    base_g: i32,
    x: i32,
    z: i32,
    g: i32,
    size: i32,
    on_road: bool,
    tint: u8,
) -> Option<PalmColumn> {
    let tall = (trunk[2] - base_g).max(28);
    let is_fan = trunk[3] & TRUNK_PALM_FAN != 0;
    let bud_rise = if is_fan {
        (tall as f32 * 0.11).clamp(9.0, 16.0)
    } else {
        (tall as f32 * 0.14).clamp(11.0, 22.0)
    };
    let head_y = (trunk[2] - bud_rise.round() as i32).max(base_g + 22);
    let reach = palm_reach(trunk, base_g) as f32;
    let h0 = hash(trunk[0], trunk[1], 837);
    let (lx, lz) = cos_sin_turns((h0 & 255) as f32 / 256.0);
    let lean_mag = (1.2 + ((h0 >> 8) & 7) as f32 * 0.35) * (tall as f32 / 120.0).clamp(0.5, 1.35);
    let tx0 = trunk[0] as f32 + 0.5;
    let tz0 = trunk[1] as f32 + 0.5;
    let (cx, cz) = (tx0 + lx * lean_mag, tz0 + lz * lean_mag);

    let fx = x as f32 + if size == 1 { 0.5 } else { 0.0 };
    let fz = z as f32 + if size == 1 { 0.5 } else { 0.0 };
    let min_clear = if on_road { g + 32 } else { g + 18 };

    // 1. Slightly curved, tapered trunk + crownshaft collar near the bud.
    let mut trunk_lo = i32::MAX;
    let mut trunk_hi = i32::MIN;
    let half_cell = size as f32 * 0.49;
    let trunk_pad = if size == 1 { 0.0 } else { size as f32 * 0.5 };
    let max_lean_dist = lean_mag + 3.0 + trunk_pad + 0.5;
    if (fx - tx0).abs() <= max_lean_dist && (fz - tz0).abs() <= max_lean_dist {
        let r_base = if is_fan { 1.45 } else { 1.70 };
        let r_top = if is_fan { 1.10 } else { 1.25 };
        let y_start = base_g;
        let y_end = head_y;
        let span = (y_end - y_start).max(1) as f32;
        let step = if size >= 4 { 4 } else { 2 };
        let mut y = y_start;
        while y <= y_end {
            let u = ((y - y_start) as f32 / span).clamp(0.0, 1.0);
            let px = tx0 + lx * lean_mag * u * u;
            let pz = tz0 + lz * lean_mag * u * u;
            let mut rad = r_base + (r_top - r_base) * u;
            if y >= head_y - 6 {
                let su = ((y - (head_y - 6)) as f32 / 7.0).clamp(0.0, 1.0);
                rad += 0.50 * 4.0 * su * (1.0 - su);
            }
            // Box-circle overlap ensures coarse columns (`size >= 2`) never miss a leaning trunk between cell centers.
            let dx = ((fx - px).abs() - trunk_pad).max(0.0);
            let dz = ((fz - pz).abs() - trunk_pad).max(0.0);
            if dx * dx + dz * dz <= rad * rad {
                trunk_lo = trunk_lo.min(y);
                trunk_hi = trunk_hi.max((y + step - 1).min(y_end));
            }
            if y == y_end {
                break;
            }
            y = (y + step).min(y_end);
        }
        if trunk_lo <= base_g + 2 && !on_road {
            trunk_lo = trunk_lo.min(g);
        }
    }
    let shaft_lo = (head_y - 6).max(trunk_lo);

    // 2. Radiating arching frond arcs (upper upright whorl + main sweeping whorl).
    let mut fronds = [PalmFrondHit { lo: 0, hi: -1, colour: 0 }; 3];
    let mut frond_n = 0u8;
    let mut top = if trunk_hi >= trunk_lo { trunk_hi } else { i32::MIN };

    let mut push_frond = |lo: i32, hi: i32, col: u8| {
        if lo > hi {
            return;
        }
        top = top.max(hi);
        let hit = PalmFrondHit {
            lo: lo.clamp(-32767, 32767) as i16,
            hi: hi.clamp(-32767, 32767) as i16,
            colour: col,
        };
        if (frond_n as usize) < fronds.len() {
            fronds[frond_n as usize] = hit;
            frond_n += 1;
        } else {
            let mut min_idx = 0usize;
            for idx in 1..fronds.len() {
                if fronds[idx].hi < fronds[min_idx].hi {
                    min_idx = idx;
                }
            }
            if hit.hi > fronds[min_idx].hi {
                fronds[min_idx] = hit;
            }
        }
    };

    let (dcx, dcz) = (fx - cx, fz - cz);
    let r2 = dcx * dcx + dcz * dcz;
    let r_lim = reach * 1.16 + 2.0 + half_cell;
    if r2 <= r_lim * r_lim {
        if size >= 8 {
            // Coarse LOD (>=0.8 m): widened palm crown (~0.92 * reach) with a stepped arch profile matching L2's canopy.
            let r_coarse = reach * 0.92 + half_cell;
            if r2 <= r_coarse * r_coarse {
                let u = (r2.sqrt() / r_coarse.max(1.0)).clamp(0.0, 1.0);
                let lo = (head_y - 2 - (bud_rise * 0.25 * u).round() as i32).max(min_clear);
                let hi = (head_y + (bud_rise * (0.98 - 0.48 * u * u)).round() as i32).max(lo + size / 2);
                let col = if measured_foliage(tint) { foliage_tint(tint, u >= 0.5) } else if u < 0.5 { colour(6, 5) } else { colour(6, 6) };
                push_frond(lo, hi, col);
            }
        } else {
            let base_turn = ((h0 >> 12) & 255) as f32 / 256.0;
            let main_count = if is_fan { 9usize } else { 11usize };
            let drop_main = if is_fan { bud_rise * 0.92 } else { bud_rise * 1.13 };
            // Upright spears, arching live leaves, then shorter old fronds hanging
            // below the bud. Stagger them so daylight separates the three tiers.
            let whorls = [
                (0usize, 6usize, 0.60f32, bud_rise * 1.25, bud_rise * 0.32, 0.0f32),
                (1usize, main_count, 1.06f32, bud_rise * 0.82, drop_main, 0.5 / main_count as f32),
                (2usize, 7usize, 0.67f32, bud_rise * 0.24, bud_rise * 1.02, 0.073),
            ];
            let droop = if is_fan { 0.18 } else { 0.28 };
            // Spine half-width >= 0.85 (> 1/sqrt(2)) and overlapping spans keep arching fronds 6-connected at L0+.
            let min_half_w = if size == 1 { 1.02 } else { size as f32 * 0.74 };
            let spine_thick = 1.05 + 0.55 * (size as f32 - 1.0).max(0.0);

            for &(whorl, count, r_mul, lift, drop, phase) in &whorls {
                for k in 0..count {
                    let hk = hash(trunk[0] ^ (k as i32 * 37), trunk[1] ^ (whorl as i32 * 91), 837);
                    let jitter = (((hk & 15) as f32 / 15.0) - 0.5) * (0.20 / count as f32);
                    let ang = base_turn + phase + k as f32 / count as f32 + jitter;
                    let (ux, uz) = cos_sin_turns(ang);
                    let along = dcx * ux + dcz * uz;
                    let len_mul = 0.90 + ((hk >> 4) & 7) as f32 * 0.026;
                    let frond_len = reach * r_mul * len_mul;
                    if along < -0.5 || along > frond_len {
                        continue;
                    }
                    let across = (dcx * (-uz) + dcz * ux).abs();
                    let t = (along.max(0.0) / frond_len).clamp(0.0, 1.0);
                    let on_spine = across <= min_half_w;
                    let midrib = head_y as f32 + lift * (2.0 * t - t * t) - drop * t * t * (0.35 + 0.65 * t);

                    let (lo, hi, col) = if on_spine {
                        let y_center = midrib - droop * across;
                        let lo = ((y_center - spine_thick).floor() as i32).max(min_clear);
                        let hi = (y_center + spine_thick).ceil() as i32;
                        let col = if t < 0.22 { colour(7, 5) } else if whorl == 0 || t > 0.52 { colour(6, 5) } else { colour(7, 3) };
                        (lo, hi, col)
                    } else if !is_fan && size <= 2 {
                        // Anchor each comb leaflet cleanly onto a discrete spine node L_m with full face contact.
                        let pitch = 3.2f32;
                        let l_m = (along / pitch).round() * pitch;
                        let tm = (l_m / frond_len).clamp(0.0, 1.0);
                        if !(0.22..=0.90).contains(&tm) || (along - l_m).abs() > 1.25 {
                            continue;
                        }
                        let leaf_w = (min_half_w + 1.65 * (4.0 * tm * (1.0 - tm))).max(min_half_w);
                        if across > leaf_w {
                            continue;
                        }
                        let hang = 1.45 * (across / leaf_w);
                        let mid_m = head_y as f32 + lift * (2.0 * tm - tm * tm) - drop * tm * tm * (0.35 + 0.65 * tm);
                        let y_center = mid_m - droop * across;
                        let spine_edge = midrib - droop * across;
                        let lo = ((y_center - spine_thick - hang).min(spine_edge - spine_thick).floor() as i32).max(min_clear);
                        let hi = (y_center + spine_thick).max(spine_edge + spine_thick).ceil() as i32;
                        let col = if whorl == 0 || tm > 0.52 { colour(6, 5) } else { colour(6, 3) };
                        (lo, hi, col)
                    } else {
                        if t < 0.36 || t > 0.90 {
                            continue;
                        }
                        let leaf_w = if is_fan {
                            let ft = (t - 0.36) / 0.54;
                            min_half_w + 4.2 * ft * (1.15 - 0.35 * ft)
                        } else {
                            min_half_w + 1.50 * (4.0 * t * (1.0 - t))
                        };
                        if across > leaf_w {
                            continue;
                        }
                        let y_center = midrib - droop * across;
                        let lo = ((y_center - spine_thick).floor() as i32).max(min_clear);
                        let hi = (y_center + spine_thick).ceil() as i32;
                        let col = if whorl == 0 || t > 0.52 { colour(6, 5) } else { colour(7, 3) };
                        (lo, hi, col)
                    };
                    let shade = if whorl == 2 { colour(6, 5) }
                        else if whorl == 1 && hk & 1 == 0 { colour(7, 5) }
                        else { col };
                    push_frond(lo, hi, shade);
                }
            }
        }
    }

    if trunk_hi < trunk_lo && frond_n == 0 {
        return None;
    }
    Some(PalmColumn {
        top,
        base_g,
        trunk_lo: if trunk_hi >= trunk_lo { trunk_lo.clamp(-32767, 32767) as i16 } else { 1 },
        trunk_hi: if trunk_hi >= trunk_lo { trunk_hi.clamp(-32767, 32767) as i16 } else { 0 },
        shaft_lo: shaft_lo.clamp(-32767, 32767) as i16,
        fronds,
        frond_n,
        is_fan,
    })
}

fn measured_foliage(tint: u8) -> bool {
    tint >= 16 && (3..=10).contains(&((tint-16)/10)) && matches!((tint-16)%10, 2 | 5 | 6 | 8 | 9)
}

/// True when a building roof's aerial tint is genuine green meadow/foliage (living green roofs).
fn living_roof_foliage(tint: u8) -> bool {
    tint >= 16 && (5..=10).contains(&((tint - 16) / 10)) && matches!((tint - 16) % 10, 2 | 3 | 4 | 5 | 6 | 8 | 9)
}

/// A crown and the asphalt underneath share one column. Carry nearby open-road
/// reflectance under the leaves once at load time. An old pack has no survey greys.
fn road_greys(class: &[u8], tint: &[u8], width: usize) -> Vec<u8> {
    let n = width.div_ceil(16);
    let mut bins = vec![(0u32, 0u32); n * n];
    let (mut sum, mut count) = (0u32, 0u32);
    for j in 0..width {
        let row = j * width;
        let brow = (j >> 4) * n;
        for i in 0..width {
            let k = row + i;
            let c = class[k];
            let t = tint[k];
            if c == 128 && (1..=15).contains(&t) {
                let bin = &mut bins[brow + (i >> 4)];
                bin.0 += t as u32;
                bin.1 += 1;
                sum += t as u32;
                count += 1;
            }
        }
    }
    if count == 0 { return Vec::new(); }
    let average = |s: u32, k: u32| ((s+k/2)/k) as u8;
    let mut greys = Vec::with_capacity(n*n);
    for j in 0..n {
        for i in 0..n {
            let (mut s, mut k) = bins[j*n+i];
            if k == 0 {
                for z in j.saturating_sub(1)..=(j+1).min(n-1) {
                    for x in i.saturating_sub(1)..=(i+1).min(n-1) {
                        let bin = bins[z*n+x];
                        s += bin.0;
                        k += bin.1;
                    }
                }
            }
            greys.push(if k == 0 { average(sum, count) } else { average(s,k) });
        }
    }
    greys
}

/// Open loggias have depth. Keep glass and doors on their inner plane. The
/// Pyramid's perimeter truss sits between its second and fifth floors (USGS).
fn tower_base(b: &Building, p: &Probe, rise: i32, size: i32) -> Option<Kind> {
    if size > 8 || !(2..=3).contains(&b.special) { return None; }
    let pyramid = b.special == 2;
    let (height, recess, spacing) = if pyramid { (163, 42.0, 109.0) } else { (55, 22.0, 56.0) };
    if rise < 0 || rise > height || p.far >= recess + 6.0 || (!pyramid && p.looks & 2 == 0) {
        return None;
    }
    let along = p.round.rem_euclid(spacing);
    let edge = along.min(spacing - along);
    let stone = if pyramid { kind(CONCRETE, grey(2)) } else { b.trim };
    if p.far < 8.0 {
        let diagonal = ((rise - 32) as f32 / 125.0 * spacing * 0.5).clamp(0.0, spacing*0.5);
        if rise > height-5 || (pyramid && ((rise - 36).abs() < 4 || (edge-diagonal).abs() < 4.0))
            || (!pyramid && edge < 2.8) {
            return Some(stone);
        }
    }
    if p.far < recess { return Some(0); }
    let jamb = along.rem_euclid(18.0);
    Some(if jamb < 1.6 || (rise-24).abs() < 2 { kind(STEEL, grey(10)) }
        else { kind(GLASS, colour(13,9)) })
}

/// Full 583.8 m twin-bore Robert C. Levy Broadway Tunnel beneath Russian Hill (#352).
/// Connects the East Portal under 1490 Mason St (Chinatown Public Health Center, 0/207_266) to the
/// West Portal under 1200 Broadway (0/205_266) with a C1 piecewise Hermite roadbed keeping positive
/// cover under Mason St and Russian Hill, glazed ceramic tile dado, structural concrete arch ribs,
/// raised pedestrian service walkways with galvanized handrails, overhead linear luminaires,
/// emergency cross-passage doors, and 1952 architectural concrete portals.
const BW_PX_I: i32 = 518_304;
const BW_PZ_I: i32 = 665_182;
const BW_PX_F: f32 = 0.0;
const BW_PZ_F: f32 = 0.6;
const BW_UX: f32 = -0.985_988_7; // East -> West unit axis
const BW_UZ: f32 = 0.166_812_2;
const BW_VX: f32 = 0.166_812_2;  // North (-w) -> South (+w) unit lateral
const BW_VZ: f32 = 0.985_988_7;
const BW_LEN: f32 = 5_838.302;
const BW_CROWN: i32 = 48;  // 4.8 m clear arch/ceiling height above floor_g
const BW_EAST_H: i32 = 69; // 395 + 69 = 464 (1490 Mason St 2nd-floor cornice beltline)
const BW_WEST_H: i32 = 87; // 545 + 87 = 632 (1200 Broadway 2nd-floor cornice beltline)
// World-space bounding box of the full corridor + East/West approach plazas for O(1) rejection across SF.
const BW_X0: i32 = 512_180;
const BW_X1: i32 = 518_600;
const BW_Z0: i32 = 664_935;
const BW_Z1: i32 = 666_435;

#[inline]
fn broadway_local_f(xf: f32, zf: f32) -> (f32, f32) {
    let dx = xf - BW_PX_F;
    let dz = zf - BW_PZ_F;
    (dx * BW_UX + dz * BW_UZ, dx * BW_VX + dz * BW_VZ)
}

#[inline]
fn broadway_local(x: i32, z: i32) -> (f32, f32) {
    broadway_local_f((x - BW_PX_I) as f32 + 0.5, (z - BW_PZ_I) as f32 + 0.5)
}

#[inline]
fn hermite(t: f32, y0: f32, y1: f32, m0: f32, m1: f32, span: f32) -> f32 {
    let t2 = t * t;
    let t3 = t2 * t;
    (2.0 * t3 - 3.0 * t2 + 1.0) * y0
        + (t3 - 2.0 * t2 + t) * (m0 * span)
        + (-2.0 * t3 + 3.0 * t2) * y1
        + (t3 - t2) * (m1 * span)
}

/// Continuous roadbed height in 10 cm cells along the Broadway Tunnel axis `d` (0 = East Portal, `BW_LEN` = West Portal).
/// C1 smooth with <= 3.17% grade, flush with East (395) and West (545) Broadway approaches, and keeping
/// >= 0.68 m solid deck cover beneath Mason St (d = 45..65 m, elevation 45.2 m) and up to 39 m under Russian Hill.
#[inline]
fn broadway_floor_y(d: f32) -> f32 {
    if d <= 0.0 {
        395.0
    } else if d < 550.0 {
        hermite(d / 550.0, 395.0, 393.0, 0.0, 0.0, 550.0)
    } else if d < 1100.0 {
        hermite((d - 550.0) / 550.0, 393.0, 405.0, 0.0, 0.0315, 550.0)
    } else if d < 5250.0 {
        405.0 + (d - 1100.0) * 0.0315
    } else if d < BW_LEN {
        let span = BW_LEN - 5250.0;
        hermite((d - 5250.0) / span, 535.725, 545.0, 0.0315, 0.0, span)
    } else {
        545.0
    }
}

#[inline]
fn broadway_bore_dims(d: f32) -> (f32, f32) {
    let t = (d / BW_LEN).clamp(0.0, 1.0);
    // Real SF Broadway Tunnel scale: 8.0 m East / 7.8 m West wall-to-wall bores over a 1.6 m central pier,
    // yielding 7.0 m / 6.8 m curb-to-curb roadways (~3.4-3.5 m / 11+ ft per lane) cleanly inside both portal buildings.
    (48.0 - 1.0 * t, 40.0 - 1.0 * t)
}

#[inline]
fn near_broadway_tunnel(x: i32, z: i32) -> bool {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return false;
    }
    let (d, w) = broadway_local(x, z);
    (-210.0..=BW_LEN + 260.0).contains(&d) && (-122.0..=138.0).contains(&w)
}

#[inline]
fn sector_near_broadway_tunnel(x_min: i32, z_min: i32, x_max: i32, z_max: i32) -> bool {
    if x_max < BW_X0 || x_min > BW_X1 || z_max < BW_Z0 || z_min > BW_Z1 {
        return false;
    }
    let (mut d_lo, mut d_hi) = (f32::INFINITY, f32::NEG_INFINITY);
    let (mut w_lo, mut w_hi) = (f32::INFINITY, f32::NEG_INFINITY);
    for (cx, cz) in [(x_min, z_min), (x_max, z_min), (x_min, z_max), (x_max, z_max)] {
        let (d, w) = broadway_local(cx, cz);
        d_lo = d_lo.min(d);
        d_hi = d_hi.max(d);
        w_lo = w_lo.min(w);
        w_hi = w_hi.max(w);
    }
    d_hi >= -210.0 && d_lo <= BW_LEN + 260.0 && w_hi >= -122.0 && w_lo <= 138.0
}

/// Half-width of the raised concrete central median island extending 13.5 m outside each Broadway portal.
#[inline]
fn broadway_median_half(dist_out: f32, base_half: f32) -> f32 {
    if dist_out < 0.0 || dist_out > 135.0 {
        return -1.0;
    }
    if dist_out <= 110.0 {
        base_half
    } else {
        base_half * ((135.0 - dist_out) / 25.0).sqrt()
    }
}

#[inline]
fn broadway_tunnel_surface_y(x: i32, z: i32) -> i32 {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return i32::MIN;
    }
    let (d, w) = broadway_local(x, z);
    if !(-2.0..=BW_LEN + 2.0).contains(&d) {
        return i32::MIN;
    }
    let (bore_off, bore_half) = broadway_bore_dims(d);
    let lw = (w.abs() - bore_off).abs();
    if lw >= bore_half {
        return i32::MIN;
    }
    (broadway_floor_y(d) + 0.5).floor() as i32 + 1
}

/// Bare dark concrete roadbed inside the Broadway Tunnel (immune to 2D surface `marks.ts` bleed; crisp
/// anti-aliased lane markings, yellow/white edge stripes, and tire tracks are shaded analytically in `march-shade.ts`).
#[inline]
fn broadway_road_kind(d: f32, u_bore: f32, bore_half: f32, size: i32) -> Kind {
    if size == 1 && (4.0..=BW_LEN - 4.0).contains(&d)
        && u_bore >= bore_half - 8.0 && u_bore < bore_half - 6.8
        && (d as i32).rem_euclid(120) < 6
    {
        return kind(STEEL, grey(11));
    }
    kind(CONCRETE, grey(10))
}

/// Smooth blended roadway elevation across the Broadway Tunnel and both approach plazas:
/// flush at 395 / 545 near the portals and C1-blended into the continuous bilinear street height `ground_f`
/// at the outer East (-200..-30) and West (+170..+245, road only) edges so there is never a cliff step.
#[inline]
fn broadway_approach_y(d: f32, w: f32, ground_f: Option<f32>) -> f32 {
    if d < 0.0 {
        if let Some(g) = ground_f {
            let t = ((-d - 30.0) / 170.0).clamp(0.0, 1.0);
            let s = t * t * (3.0 - 2.0 * t);
            return 395.0 * (1.0 - s) + g * s;
        }
        return 395.0;
    }
    if d > BW_LEN {
        if w.abs() < 79.0 {
            if let Some(g) = ground_f {
                let t = (((d - BW_LEN) - 170.0) / 75.0).clamp(0.0, 1.0);
                let s = t * t * (3.0 - 2.0 * t);
                return 545.0 * (1.0 - s) + g * s;
            }
        }
        return 545.0;
    }
    broadway_floor_y(d)
}

/// Quarter-cell (2.5 cm) smooth roadbed & curb grading + razor-straight diagonal curbs, walls, cornice haunches,
/// transverse ceiling beams, overhead luminaires, portal arches, approach medians, wing-walls, and retaining walls (#352).
fn tunnel_fine_rows(x: i32, z: i32, low_y: i32, ground_f: f32, rows: &mut Vec<Run>) {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return;
    }
    let (d, w) = broadway_local(x, z);
    if !(-205.0..=BW_LEN + 250.0).contains(&d) || !(-116.0..=132.0).contains(&w) {
        return;
    }
    let y_hi = low_y + SIDE as i32;
    let fy = broadway_approach_y(d, w, Some(ground_f));
    let floor_g = (fy + 0.5).floor() as i32;
    if floor_g - 2 >= y_hi || floor_g + 112 < low_y {
        return;
    }
    let (bore_off, bore_half) = broadway_bore_dims(d);
    let u_bore = w.abs() - bore_off;
    let lw = u_bore.abs();
    let bx = (x - BW_PX_I) as f32;
    let bz = (z - BW_PZ_I) as f32;

    // Helper: emit a quarter-cell (2.5 cm) vertical ramp cell so sloped roadbeds, curbs, and walkways climb smoothly without 10 cm jumps.
    let emit_ramp = |rows: &mut Vec<Run>, top_f: f32, coarse_top: i32, surf_kind: Kind| {
        let top4 = ((top_f + 1.0) * 4.0).round() as i32;
        let y = top4.div_euclid(4);
        let fill = top4.rem_euclid(4);
        if fill != 0 && y >= low_y && y < y_hi {
            let (lo, hi, k) = if y <= coarse_top { (fill, 4, 0) } else { (0, fill, surf_kind) };
            for sy in lo..hi {
                for sz in 0..4 {
                    rows.push(Run { x0: x * 4, x1: x * 4 + 4, y: y * 4 + sy, z: z * 4 + sz, kind: k });
                }
            }
        }
    };

    // 1. Quarter-cell vertical roadbed & curb/walkway ramps (2.5 cm continuous grade inside bores & on blended approaches).
    let in_bore_road = (0.0..=BW_LEN).contains(&d) && u_bore > -bore_half + 3.0 && u_bore < bore_half - 7.0;
    let in_east_road = (-205.0..-3.0).contains(&d) && w.abs() < 88.0 && w.abs() > broadway_median_half(-d, 8.0) + 0.5;
    let in_west_road = (BW_LEN + 3.0..=BW_LEN + 250.0).contains(&d) && w.abs() < 79.0 && w.abs() > broadway_median_half(d - BW_LEN, 8.0) + 0.5;
    if in_bore_road {
        emit_ramp(rows, fy, floor_g, broadway_road_kind(d, u_bore, bore_half, 1));
    } else if in_east_road || in_west_road {
        emit_ramp(rows, fy, floor_g, kind(ASPHALT, OWN));
    } else if (14.5..=BW_LEN - 14.5).contains(&d) {
        if u_bore > -bore_half + 0.8 && u_bore <= -bore_half + 2.2 {
            let k = if u_bore >= -bore_half + 1.8 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(4)) };
            emit_ramp(rows, fy + 3.0, floor_g + 3, k);
        } else if u_bore >= bore_half - 6.2 && u_bore < bore_half - 0.8 {
            let k = if u_bore <= bore_half - 5.6 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(3)) };
            emit_ramp(rows, fy + 5.0, floor_g + 5, k);
        }
    }

    // Helper: emit 4x4 XZ sub-cell column runs over y_a..=y_b where mask bit selects kind_in vs kind_out.
    let emit_xz_mask = |rows: &mut Vec<Run>, mask: [u8; 4], y_a: i32, y_b: i32, kind_at_y: &dyn Fn(i32) -> (Kind, Kind, Kind)| {
        let ya = y_a.max(low_y);
        let yb = y_b.min(y_hi - 1);
        if ya > yb {
            return;
        }
        let all0 = mask.iter().all(|&m| m == 0);
        let all1 = mask.iter().all(|&m| m == 0x0f);
        if all0 || all1 {
            return;
        }
        for y in ya..=yb {
            let (k_in, k_out, coarse) = kind_at_y(y);
            if k_in == k_out {
                continue;
            }
            for sz in 0..4usize {
                let bits = mask[sz];
                let mut sx = 0usize;
                while sx < 4 {
                    let inside = (bits >> sx) & 1 != 0;
                    let want = if inside { k_in } else { k_out };
                    let start = sx;
                    sx += 1;
                    while sx < 4 && (((bits >> sx) & 1 != 0) == inside) {
                        sx += 1;
                    }
                    if want == coarse {
                        continue;
                    }
                    for sy in 0..4 {
                        rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y * 4 + sy, z: z * 4 + sz as i32, kind: want });
                    }
                }
            }
        }
    };

    // 2. Interior diagonal boundaries at 2.5 cm precision (inner curb, outer walkway, walls, cornice haunch, beams, luminaires).
    if (14.5..=BW_LEN - 14.5).contains(&d) {
        let on_inner_curb = (u_bore - (-bore_half + 3.0)).abs() < 0.78;
        let on_outer_walk = (u_bore - (bore_half - 7.0)).abs() < 0.78;
        let on_wall = (lw - bore_half).abs() < 0.78;
        let on_cornice = (lw - (bore_half - 4.0)).abs() < 0.78;
        let dm60 = d.rem_euclid(60.0);
        let on_beam = (24.0..=BW_LEN - 24.0).contains(&d) && lw < bore_half - 4.5 && (dm60 < 1.2 || (dm60 - 4.0).abs() < 1.0 || dm60 > 59.0);
        let threshold = d <= 360.0 || d >= BW_LEN - 360.0;
        let (l_per, l_a, l_b) = if threshold { (36.0f32, 0.0f32, 24.0f32) } else { (60.0f32, 18.0f32, 42.0f32) };
        let ldm = d.rem_euclid(l_per);
        let on_lamp_d = (ldm >= l_a - 0.9 && ldm <= l_b + 0.9) || (l_a == 0.0 && ldm >= l_per - 0.9);
        let on_lamp = on_lamp_d && lw <= 4.3 && ((lw - 2.2).abs() < 0.78 || (lw - 3.4).abs() < 0.78 || (ldm - l_a).abs() < 0.9 || (ldm - l_b).abs() < 0.9 || (l_a == 0.0 && ldm >= l_per - 0.9));

        if on_inner_curb || on_outer_walk || on_wall || on_cornice {
            let mut m_ic = [0u8; 4];
            let mut m_ow = [0u8; 4];
            let mut m_wl = [0u8; 4];
            let mut m_cn = [0u8; 4];
            for sz in 0..4usize {
                let zf = bz + (sz as f32 + 0.5) * 0.25;
                for sx in 0..4usize {
                    let xf = bx + (sx as f32 + 0.5) * 0.25;
                    let (ds, ws) = broadway_local_f(xf, zf);
                    let (bo, bh) = broadway_bore_dims(ds);
                    let ub = ws.abs() - bo;
                    if ub <= -bh + 3.0 { m_ic[sz] |= 1 << sx; }
                    if ub >= bh - 7.0 { m_ow[sz] |= 1 << sx; }
                    if ub.abs() >= bh { m_wl[sz] |= 1 << sx; }
                    if ub.abs() >= bh - 4.0 { m_cn[sz] |= 1 << sx; }
                }
            }
            if on_inner_curb {
                // Continuous 2.5 cm vertical curb top + crisp 2.5 cm diagonal curb face.
                let top4 = ((fy + 4.0) * 4.0).round() as i32;
                let y_top = (top4 - 1).div_euclid(4);
                let ya = (floor_g + 1).max(low_y);
                let yb = y_top.max(floor_g + 3).min(y_hi - 1);
                for y in ya..=yb {
                    let coarse = broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
                    let top_sub = (top4 - y * 4).clamp(0, 4);
                    for sy in 0..4i32 {
                        let k_in = if sy >= top_sub {
                            0
                        } else if y * 4 + sy >= top4 - 4 {
                            kind(CONCRETE, colour(4, 3))
                        } else {
                            kind(CONCRETE, grey(6))
                        };
                        for sz in 0..4usize {
                            let bits = m_ic[sz];
                            let mut sx = 0usize;
                            while sx < 4 {
                                let inside = (bits >> sx) & 1 != 0;
                                let want = if inside { k_in } else { 0 };
                                let start = sx;
                                sx += 1;
                                while sx < 4 && (((bits >> sx) & 1 != 0) == inside) { sx += 1; }
                                if want == coarse { continue; }
                                rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y * 4 + sy, z: z * 4 + sz as i32, kind: want });
                            }
                        }
                    }
                }
            }
            if on_outer_walk {
                let top4 = ((fy + 6.0) * 4.0).round() as i32;
                let y_top = (top4 - 1).div_euclid(4);
                let ya = (floor_g + 1).max(low_y);
                let yb = y_top.max(floor_g + 5).min(y_hi - 1);
                for y in ya..=yb {
                    let coarse = broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
                    let top_sub = (top4 - y * 4).clamp(0, 4);
                    for sy in 0..4i32 {
                        let k_in = if sy >= top_sub {
                            0
                        } else if y * 4 + sy >= top4 - 4 {
                            kind(CONCRETE, colour(4, 3))
                        } else {
                            kind(CONCRETE, grey(6))
                        };
                        for sz in 0..4usize {
                            let bits = m_ow[sz];
                            let mut sx = 0usize;
                            while sx < 4 {
                                let inside = (bits >> sx) & 1 != 0;
                                let want = if inside { k_in } else { 0 };
                                let start = sx;
                                sx += 1;
                                while sx < 4 && (((bits >> sx) & 1 != 0) == inside) { sx += 1; }
                                if want == coarse { continue; }
                                rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y * 4 + sy, z: z * 4 + sz as i32, kind: want });
                            }
                        }
                    }
                }
            }
            if on_wall {
                let cd = ((d + 450.0) / 900.0).floor() * 900.0;
                let near_door = (600.0..=BW_LEN - 600.0).contains(&d) && u_bore < 0.0 && (d - cd).abs() <= 13.5;
                if !near_door {
                    let seam = (d as i32).rem_euclid(60) == 0;
                    let dy_lo = if u_bore > 0.0 { 5 } else { 3 };
                    emit_xz_mask(rows, m_wl, floor_g + dy_lo, floor_g + 43, &|y| {
                        let dy = y - floor_g;
                        let k_in = if dy <= 36 {
                            if seam && dy >= 5 { kind(CONCRETE, grey(6)) }
                            else if dy == 35 || dy == 36 { kind(CONCRETE, grey(7)) }
                            else if (u_bore > 0.0 && dy <= 6) || (u_bore <= 0.0 && dy <= 4) { kind(CONCRETE, grey(9)) }
                            else { kind(PLASTER, colour(3, 0)) }
                        } else {
                            kind(CONCRETE, grey(3))
                        };
                        (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                    });
                }
            }
            if on_cornice {
                let beam = (24.0..=BW_LEN - 24.0).contains(&d) && (d as i32).rem_euclid(60) < 4;
                let dy_top = if beam { 45 } else { 47 };
                emit_xz_mask(rows, m_cn, floor_g + 44, floor_g + dy_top, &|y| {
                    (kind(CONCRETE, grey(5)), 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                });
            }
        }

        // Crisp 2.5 cm straight transverse 6 m concrete ceiling beams perpendicular to the tunnel axis.
        if on_beam {
            let mut m_bm = [0u8; 4];
            for sz in 0..4usize {
                let zf = bz + (sz as f32 + 0.5) * 0.25;
                for sx in 0..4usize {
                    let xf = bx + (sx as f32 + 0.5) * 0.25;
                    let (ds, _) = broadway_local_f(xf, zf);
                    if ds.rem_euclid(60.0) < 4.0 { m_bm[sz] |= 1 << sx; }
                }
            }
            emit_xz_mask(rows, m_bm, floor_g + BW_CROWN - 2, floor_g + BW_CROWN - 1, &|y| {
                (kind(CONCRETE, grey(5)), 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
            });
        }

        // Laser-straight 2.5 cm overhead linear luminaire tubes & anodized bezels (both lateral edges & start/end caps).
        let y_lamp = floor_g + BW_CROWN - 1;
        if on_lamp && y_lamp >= low_y && y_lamp < y_hi {
            let coarse = broadway_tunnel_at(x, y_lamp, z, 1, Some(ground_f)).unwrap_or(0);
            let mut any_diff = false;
            let mut grid = [[0u16; 4]; 4];
            for sz in 0..4usize {
                let zf = bz + (sz as f32 + 0.5) * 0.25;
                for sx in 0..4usize {
                    let xf = bx + (sx as f32 + 0.5) * 0.25;
                    let (ds, ws) = broadway_local_f(xf, zf);
                    let (bo, _) = broadway_bore_dims(ds);
                    let lws = (ws.abs() - bo).abs();
                    let dms = ds.rem_euclid(l_per);
                    let in_f = dms >= l_a && dms < l_b;
                    let k = if in_f && lws <= 2.2 {
                        kind(LAMP, 46)
                    } else if in_f && lws <= 3.4 {
                        kind(STEEL, grey(11))
                    } else {
                        0
                    };
                    grid[sz][sx] = k;
                    if k != coarse { any_diff = true; }
                }
            }
            if any_diff {
                for sz in 0..4usize {
                    let mut sx = 0usize;
                    while sx < 4 {
                        let k = grid[sz][sx];
                        let start = sx;
                        sx += 1;
                        while sx < 4 && grid[sz][sx] == k { sx += 1; }
                        if k == coarse { continue; }
                        for sy in 0..4 {
                            rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y_lamp * 4 + sy, z: z * 4 + sz as i32, kind: k });
                        }
                    }
                }
            }
        }
    }

    // 3. Smooth 2.5 cm curved portal arch rings on East & West portal openings (d_face in -2.2..14).
    let in_east_arch = (-2.4..=14.0).contains(&d);
    let in_west_arch = (BW_LEN - 14.0..=BW_LEN + 2.4).contains(&d);
    if in_east_arch || in_west_arch {
        for y in (floor_g + 26).max(low_y)..=(floor_g + 54).min(y_hi - 1) {
            let dy = y - floor_g;
            let rx = lw / bore_half;
            let ry = ((dy - 28).max(0)) as f32 / 20.0;
            let r2 = rx * rx + ry * ry;
            if !(0.76..=1.36).contains(&r2) {
                continue;
            }
            let coarse = broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
            for sy in 0..4i32 {
                let dyf = (dy as f32) + (sy as f32 + 0.5) * 0.25 - 0.5;
                let rys = (dyf - 28.0).max(0.0) / 20.0;
                let rys2 = rys * rys;
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    let mut row_k = [0u16; 4];
                    let mut diff = false;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (ds, ws) = broadway_local_f(xf, zf);
                        let df_s = if in_east_arch { ds } else { BW_LEN - ds };
                        let (bo, bh) = broadway_bore_dims(ds);
                        let rxs = ((ws.abs() - bo).abs()) / bh;
                        let r2s = rxs * rxs + rys2;
                        let k = if r2s < 1.0 {
                            0
                        } else if r2s <= 1.24 && dyf < 54.0 && df_s >= -2.0 {
                            if df_s <= 4.0 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) }
                        } else if df_s >= -1.2 {
                            kind(CONCRETE, grey(4))
                        } else {
                            0
                        };
                        row_k[sx] = k;
                        if k != coarse { diff = true; }
                    }
                    if !diff { continue; }
                    let mut sx = 0usize;
                    while sx < 4 {
                        let k = row_k[sx];
                        let start = sx;
                        sx += 1;
                        while sx < 4 && row_k[sx] == k { sx += 1; }
                        if k == coarse { continue; }
                        rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y * 4 + sy, z: z * 4 + sz as i32, kind: k });
                    }
                }
            }
        }
    }

    // 4. Smooth 2.5 cm exterior median island edges, East Portal stepped wing-walls, & West Portal concrete retaining walls.
    if d < 0.0 || d > BW_LEN {
        let dist_out = if d < 0.0 { -d } else { d - BW_LEN };
        let med_base = 8.0;
        let med_h = broadway_median_half(dist_out, med_base);
        if med_h > 0.0 && (w.abs() - med_h).abs() < 0.9 {
            let mut m = [0u8; 4];
            for sz in 0..4usize {
                let zf = bz + (sz as f32 + 0.5) * 0.25;
                for sx in 0..4usize {
                    let xf = bx + (sx as f32 + 0.5) * 0.25;
                    let (ds, ws) = broadway_local_f(xf, zf);
                    let do_s = if ds < 0.0 { -ds } else { ds - BW_LEN };
                    let mh = broadway_median_half(do_s, med_base);
                    if mh > 0.0 && ws.abs() <= mh { m[sz] |= 1 << sx; }
                }
            }
            emit_xz_mask(rows, m, floor_g + 1, floor_g + 3, &|y| {
                let dy = y - floor_g;
                let k_in = if dy == 3 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(6)) };
                (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
            });
        }
        // Smooth 2.5 cm East Portal concrete wing-walls & outer sidewalk curbs.
        if d < -3.0 && dist_out <= 116.0 && (87.0..=107.0).contains(&w.abs()) {
            let wall_h_f = 5.0 + (1.0 - dist_out / 115.0).clamp(0.0, 1.0) * 13.0;
            let on_curb_edge = (w.abs() - 88.0).abs() < 0.8;
            let on_wall_in = (w.abs() - 96.0).abs() < 0.8;
            let on_wall_out = (w.abs() - 106.0).abs() < 0.8;
            if on_curb_edge || on_wall_in || on_wall_out {
                let mut m_c = [0u8; 4];
                let mut m_w = [0u8; 4];
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (ds, ws) = broadway_local_f(xf, zf);
                        if -ds <= 115.0 {
                            if ws.abs() >= 88.0 && ws.abs() < 96.0 { m_c[sz] |= 1 << sx; }
                            if ws.abs() >= 96.0 && ws.abs() <= 106.0 { m_w[sz] |= 1 << sx; }
                        }
                    }
                }
                if on_curb_edge {
                    emit_xz_mask(rows, m_c, floor_g + 1, floor_g + 5, &|y| {
                        let dy = y - floor_g;
                        let k_in = if dy == 5 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(6)) };
                        (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                    });
                }
                if on_wall_in || on_wall_out {
                    let wh = wall_h_f.floor() as i32;
                    emit_xz_mask(rows, m_w, floor_g + 6, floor_g + wh, &|y| {
                        let dy = y - floor_g;
                        let k_in = if dy >= wh - 1 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) };
                        (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                    });
                }
            }
            // Smooth 2.5 cm sloped coping top along the wing-wall balustrade.
            if (96.0..=106.0).contains(&w.abs()) && dist_out <= 115.0 {
                let wh = wall_h_f.floor() as i32;
                emit_ramp(rows, fy + wall_h_f, floor_g + wh, kind(CONCRETE, grey(2)));
            }
        }
        // Smooth 2.5 cm West Portal concrete retaining walls (skip pilasters so fine runs never carve behind pilasters).
        if d > BW_LEN + 3.0 && d <= BW_LEN + 245.0 && (w.abs() - 86.0).abs() < 0.8 {
            let dw = d - BW_LEN;
            let pilaster = dw <= 210.0 && (dw as i32).rem_euclid(60) < 5;
            if !pilaster {
                let wall_top = if dw <= 190.0 { 108 } else { 108 - (((dw - 190.0) / 55.0) * 60.0) as i32 };
                let mut m = [0u8; 4];
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (_, ws) = broadway_local_f(xf, zf);
                        if ws.abs() >= 86.0 { m[sz] |= 1 << sx; }
                    }
                }
                emit_xz_mask(rows, m, floor_g + 6, floor_g + wall_top, &|y| {
                    let dy = y - floor_g;
                    let k_in = if dy >= wall_top - 4 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) };
                    (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                });
            }
        }
    }
}

/// 1.25 cm (8x8x8, shift 3) continuous sloped 5 cm galvanized tubular steel pedestrian handrails along both tunnel walkways (#352).
fn tunnel_rail_rows(x: i32, z: i32, low_y: i32, rows: &mut Vec<Run>) {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return;
    }
    let (d, w) = broadway_local(x, z);
    if !(6.0..=BW_LEN - 6.0).contains(&d) {
        return;
    }
    let (bore_off, bore_half) = broadway_bore_dims(d);
    let u_bore = w.abs() - bore_off;
    let target = bore_half - 6.45;
    if (u_bore - target).abs() > 0.85 {
        return;
    }
    let fy = broadway_floor_y(d);
    let fy8 = ((fy + 1.0) * 8.0).round() as i32;
    let y8_lo = low_y * 8;
    let y8_hi = (low_y + SIDE as i32) * 8;
    let post_lo = (fy8 + 40).max(y8_lo);
    let top_hi = (fy8 + 112).min(y8_hi);
    if post_lo >= top_hi {
        return;
    }
    let bx = (x - BW_PX_I) as f32;
    let bz = (z - BW_PZ_I) as f32;
    let rail_k = kind(STEEL, grey(3));
    let mut rail_mask = [0u8; 8];
    let mut post_mask = [0u8; 8];
    let mut any_rail = false;
    let mut any_post = false;
    for sz in 0..8usize {
        let zf = bz + (sz as f32 + 0.5) * 0.125;
        for sx in 0..8usize {
            let xf = bx + (sx as f32 + 0.5) * 0.125;
            let (ds, ws) = broadway_local_f(xf, zf);
            let (bo, bh) = broadway_bore_dims(ds);
            let ub = ws.abs() - bo;
            if (ub - (bh - 6.45)).abs() <= 0.26 {
                rail_mask[sz] |= 1 << sx;
                any_rail = true;
                if ds.rem_euclid(24.0) <= 0.65 {
                    post_mask[sz] |= 1 << sx;
                    any_post = true;
                }
            }
        }
    }
    if !any_rail && !any_post {
        return;
    }
    let emit_span = |rows: &mut Vec<Run>, mask: [u8; 8], a8: i32, b8: i32| {
        let lo = a8.max(y8_lo);
        let hi = b8.min(y8_hi);
        if lo >= hi { return; }
        for sz in 0..8usize {
            let bits = mask[sz];
            if bits == 0 { continue; }
            let mut sx = 0usize;
            while sx < 8 {
                if (bits >> sx) & 1 == 0 { sx += 1; continue; }
                let start = sx;
                sx += 1;
                while sx < 8 && (bits >> sx) & 1 != 0 { sx += 1; }
                for y8 in lo..hi {
                    rows.push(Run { x0: x * 8 + start as i32, x1: x * 8 + sx as i32, y: y8, z: z * 8 + sz as i32, kind: rail_k });
                }
            }
        }
    };
    if any_rail {
        // Continuous 5 cm top rail & mid rail smoothly following the 3.15% tunnel slope at 1.25 cm vertical resolution.
        emit_span(rows, rail_mask, fy8 + 107, fy8 + 111);
        emit_span(rows, rail_mask, fy8 + 75, fy8 + 79);
    }
    if any_post {
        emit_span(rows, post_mask, fy8 + 40, fy8 + 111);
    }
}

fn broadway_tunnel_at(x: i32, mid: i32, z: i32, size: i32, ground_f: Option<f32>) -> Option<Kind> {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return None;
    }
    let (d, w) = broadway_local(x, z);
    if !(-205.0..=BW_LEN + 250.0).contains(&d) {
        return None;
    }
    if !(-116.0..=132.0).contains(&w) {
        return None;
    }

    let fy = broadway_approach_y(d, w, ground_f);
    let floor_g = (fy + 0.5).floor() as i32;
    let dy = mid - floor_g;

    // Exterior East Portal approach plaza (d in -205..-3): C1-blended elevation into real Broadway/Stockton,
    // raised central median island leading into the dividing pier, architectural concrete wing-walls, and clean asphalt.
    if d < -3.0 {
        let dist_out = -d;
        if dy < -3 || dy > 22 {
            return None;
        }
        let med_h = broadway_median_half(dist_out, 8.0);
        if med_h > 0.0 && w.abs() <= med_h {
            if dy <= 0 {
                return Some(kind(CONCRETE, grey(8)));
            }
            if dy <= 3 {
                if dy == 3 && w.abs() >= med_h - 1.3 {
                    return Some(kind(CONCRETE, colour(4, 3)));
                }
                return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
            }
            if dist_out >= 122.0 && dist_out <= 134.0 && w.abs() <= (med_h - 1.0).max(1.2) && dy <= 8 {
                return Some(if dy == 6 { kind(STEEL, grey(12)) } else { kind(CONCRETE, colour(4, 4)) });
            }
            if dist_out >= 117.0 && dist_out <= 121.0 && w.abs() <= 1.2 && dy <= 14 {
                return Some(if dy >= 11 { kind(CONCRETE, colour(4, 4)) } else { kind(STEEL, grey(3)) });
            }
            return None;
        }
        // Architectural stepped concrete portal wing-walls & outer sidewalks framing the widened tunnel approach.
        if dist_out <= 115.0 && (88.0..=106.0).contains(&w.abs()) {
            let wall_h = 5 + ((1.0 - dist_out / 115.0).clamp(0.0, 1.0) * 13.0) as i32;
            if w.abs() < 96.0 {
                if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
                if dy <= 5 {
                    if dy == 5 && w.abs() <= 89.4 { return Some(kind(CONCRETE, colour(4, 3))); }
                    return Some(if dy == 5 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
                }
                return Some(0);
            }
            if dy <= 0 { return Some(kind(CONCRETE, grey(6))); }
            if dy <= wall_h {
                return Some(if dy >= wall_h - 1 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) });
            }
            return None;
        }
        // Clean gently-blended asphalt approach plaza across both lanes (2-cell asphalt depth so ramp steps never expose dark sub-slab).
        if w.abs() < 88.0 {
            if (-1..=0).contains(&dy) { return Some(kind(ASPHALT, OWN)); }
            if (-3..-1).contains(&dy) { return Some(kind(CONCRETE, grey(8))); }
            if (1..=4).contains(&dy) { return Some(0); }
        }
        return None;
    }

    // Exterior West Portal open cut (d in BW_LEN+3..BW_LEN+250): C1-blended elevation, raised central median island,
    // clean full-width asphalt roadway, and 1952 poured-concrete cut retaining walls.
    if d > BW_LEN + 3.0 {
        let dw = d - BW_LEN;
        if dy < -3 || dy > 112 {
            return None;
        }
        let med_h = broadway_median_half(dw, 8.0);
        if med_h > 0.0 && w.abs() <= med_h {
            if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
            if dy <= 3 {
                if dy == 3 && w.abs() >= med_h - 1.3 { return Some(kind(CONCRETE, colour(4, 3))); }
                return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
            }
            if dw >= 122.0 && dw <= 134.0 && w.abs() <= (med_h - 1.0).max(1.2) && dy <= 8 {
                return Some(if dy == 6 { kind(STEEL, grey(12)) } else { kind(CONCRETE, colour(4, 4)) });
            }
            if dw >= 117.0 && dw <= 121.0 && w.abs() <= 1.2 && dy <= 14 {
                return Some(if dy >= 11 { kind(CONCRETE, colour(4, 4)) } else { kind(STEEL, grey(3)) });
            }
            return None;
        }
        if w.abs() < 79.0 {
            if (-1..=0).contains(&dy) { return Some(kind(ASPHALT, OWN)); }
            if (-3..-1).contains(&dy) { return Some(kind(CONCRETE, grey(8))); }
            if (1..=14).contains(&dy) { return Some(0); }
            return None;
        }
        if (79.0..=108.0).contains(&w.abs()) {
            let wall_top = if dw <= 190.0 { 108 } else { 108 - (((dw - 190.0) / 55.0) * 60.0) as i32 };
            let pilaster = dw <= 210.0 && (dw as i32).rem_euclid(60) < 5;
            let wall_inner = if pilaster { 83.5 } else { 86.0 };
            if w.abs() < wall_inner {
                if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
                if dy <= 5 {
                    if dy == 5 && w.abs() <= 80.4 { return Some(kind(CONCRETE, colour(4, 3))); }
                    return Some(if dy == 5 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
                }
                if dy <= wall_top { return Some(0); }
                return None;
            }
            if dy <= 0 { return Some(kind(CONCRETE, grey(6))); }
            if dy <= wall_top {
                if dy >= wall_top - 4 { return Some(kind(CONCRETE, grey(2))); }
                if pilaster { return Some(kind(CONCRETE, grey(3))); }
                return Some(kind(CONCRETE, grey(4)));
            }
        }
        return None;
    }

    let in_east_portal = d <= 14.0;
    let in_west_portal = d >= BW_LEN - 14.0;
    let in_portal = in_east_portal || in_west_portal;
    if in_west_portal && !(-108.0..=108.0).contains(&w) {
        return None;
    }

    let (bore_off, bore_half) = broadway_bore_dims(d);
    let outer_limit = bore_off + bore_half + 10.0;
    if !in_portal && w.abs() > outer_limit {
        return None;
    }

    let p_h = if in_east_portal { BW_EAST_H } else { BW_WEST_H };
    let max_dy = if in_portal { p_h } else { BW_CROWN + 3 };
    if dy < -4 || dy > max_dy {
        return None;
    }

    let u_bore = w.abs() - bore_off;
    let lw = u_bore.abs();
    let d_face = if in_east_portal { d } else { BW_LEN - d };

    // Portal arches (d_face <= 14) use classic semi-elliptical 1952 concrete arches;
    // the 584 m interior uses the real Broadway Tunnel flat suspended ventilation ceiling + crisp 40 cm cornice haunch.
    let arch_r2 = if dy <= 28 {
        let rx = lw / bore_half;
        rx * rx
    } else {
        let rx = lw / bore_half;
        let ry = (dy - 28) as f32 / 20.0;
        rx * rx + ry * ry
    };
    let in_bore = if d_face <= 14.0 {
        dy >= 1 && dy <= BW_CROWN && arch_r2 < 1.0
    } else {
        let clear_half = if dy <= 43 { bore_half } else { bore_half - 4.0 };
        dy >= 1 && dy < BW_CROWN && lw < clear_half
    };

    // Proud architectural portal relief just outside the East (d in -3..0) or West (d in BW_LEN..BW_LEN+3) face.
    if in_portal && d_face < 0.0 {
        if dy <= 0 {
            if u_bore > -bore_half + 3.0 && u_bore < bore_half - 7.0 && dy == 0 {
                return Some(kind(ASPHALT, OWN));
            }
            if (-3..0).contains(&dy) && w.abs() <= outer_limit {
                return Some(kind(CONCRETE, grey(8)));
            }
            return None;
        }
        // Central median curb runs right up to the central dividing pier face.
        let med_base = 8.0;
        if w.abs() <= med_base && dy <= 3 && d_face < -1.2 {
            if dy == 3 && w.abs() >= med_base - 1.3 { return Some(kind(CONCRETE, colour(4, 3))); }
            return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
        }
        // Explicitly clear any protruding facade bay/wall (`What::By`) across the arched portal mouths.
        if in_bore {
            return Some(0);
        }
        if dy >= p_h - 6 && d_face >= -2.5 {
            return Some(kind(CONCRETE, grey(2)));
        }
        if dy < 54 && arch_r2 >= 1.0 && arch_r2 <= 1.24 && d_face >= -2.0 {
            return Some(kind(CONCRETE, grey(2)));
        }
        // Centered highway green portal sign over the twin bores (crisp `BROADWAY TUNNEL` lettering shaded in march-shade.ts).
        if w.abs() <= 26.0 && (53..=60).contains(&dy) && d_face >= -1.8 {
            return Some(kind(STEEL, colour(9, 5)));
        }
        // East Portal patinated-bronze frieze band flanking the sign (smooth sculptural relief shaded in march-shade.ts).
        if in_east_portal && (31.0..=90.0).contains(&w.abs()) && (55..=60).contains(&dy) && d_face >= -1.6 {
            return Some(kind(CONCRETE, colour(3, 6)));
        }
        // West Portal proud concrete louver fins on the 1952 ventilation headhouse.
        if in_west_portal && w.abs() <= 86.0 && (64..=77).contains(&dy) && d_face >= -1.4
            && !(26.0..=30.0).contains(&w.abs())
        {
            return Some(if dy % 3 == 0 { kind(STEEL, grey(12)) } else { kind(CONCRETE, grey(3)) });
        }
        // Solid concrete portal skin to -1.2 so slightly skewed straddling building faces never poke through.
        if d_face >= -1.2 {
            if size == 1 && dy % 8 == 0 {
                return Some(kind(CONCRETE, grey(6)));
            }
            return Some(kind(CONCRETE, grey(4)));
        }
        // Clear any protruding building bay windows or facade skins directly in front of the portal sign, frieze, and arch face.
        if w.abs() <= 88.0 && dy > 3 && dy < p_h - 6 {
            return Some(0);
        }
        return None;
    }

    // Watertight concrete roadbed and sub-slab across both bores and tunnel walls.
    if dy <= 0 {
        if lw < bore_half {
            return Some(if dy == 0 {
                broadway_road_kind(d, u_bore, bore_half, size)
            } else {
                kind(CONCRETE, grey(8))
            });
        }
        if w.abs() <= outer_limit || in_portal {
            return Some(kind(CONCRETE, grey(6)));
        }
        return None;
    }

    // Open tunnel bores with pedestrian walkways, transverse ceiling beams, and overhead luminaires.
    // (Galvanized steel tubular handrails are carved at 1.25 cm via `tunnel_rail_rows` at L0 so they stay sleek and straight.)
    if in_bore {
        // Raised outer pedestrian service walkway (70 cm wide, 50 cm high) with yellow safety curb lip.
        if u_bore >= bore_half - 7.0 && dy <= 5 {
            if dy == 5 {
                return Some(if u_bore <= bore_half - 5.6 {
                    kind(CONCRETE, colour(4, 3))
                } else {
                    kind(CONCRETE, grey(3))
                });
            }
            return Some(kind(CONCRETE, grey(6)));
        }
        // Raised inner safety curb along the central dividing pier (30 cm wide, 30 cm high).
        if u_bore <= -bore_half + 3.0 && dy <= 3 {
            if dy == 3 {
                return Some(if u_bore >= -bore_half + 1.8 {
                    kind(CONCRETE, colour(4, 3))
                } else {
                    kind(CONCRETE, grey(4))
                });
            }
            return Some(kind(CONCRETE, grey(6)));
        }
        // Overhead linear luminaires mounted along the flat ceiling center (denser threshold zone inside first/last 36 m).
        if (10.0..=BW_LEN - 10.0).contains(&d) && lw <= 3.6 && dy >= BW_CROWN - 2 {
            let di = d as i32;
            let threshold = d <= 360.0 || d >= BW_LEN - 360.0;
            let in_fixture = if threshold {
                di.rem_euclid(36) < 24
            } else {
                let dm = di.rem_euclid(60);
                (18..42).contains(&dm)
            };
            if in_fixture {
                if lw <= 2.2 && dy == BW_CROWN - 1 {
                    return Some(kind(LAMP, 46));
                }
                if dy == BW_CROWN - 1 {
                    return Some(kind(STEEL, grey(11)));
                }
            }
        }
        // Crisp transverse concrete ceiling beams every 6.0 m across the flat ceiling for clean depth & speed rhythm.
        if (24.0..=BW_LEN - 24.0).contains(&d) && dy >= BW_CROWN - 2 && (d as i32).rem_euclid(60) < 4 {
            return Some(kind(CONCRETE, grey(6)));
        }
        return Some(0);
    }

    // 1952 architectural concrete portal facades beneath 1490 Mason St and 1200 Broadway.
    if in_portal && d_face <= 8.0 {
        if dy >= p_h - 6 {
            return Some(kind(CONCRETE, grey(2)));
        }
        if dy < 54 && arch_r2 >= 1.0 && arch_r2 <= 1.24 && d_face <= 4.0 {
            return Some(kind(CONCRETE, grey(2)));
        }
        if in_west_portal && d_face <= 3.0 && w.abs() <= 78.0 && (64..=77).contains(&dy)
            && !(26.0..=30.0).contains(&w.abs())
        {
            return Some(if dy % 3 == 0 { kind(STEEL, grey(12)) } else { kind(CONCRETE, grey(3)) });
        }
        if size == 1 && d_face < 1.2 && dy % 8 == 0 {
            return Some(kind(CONCRETE, grey(6)));
        }
        return Some(kind(CONCRETE, grey(4)));
    }

    // Tunnel lining: classic warm cream ceramic tile lower walls, coved concrete haunches, flat ventilation ceiling.
    let in_central_pier = w.abs() <= bore_off - bore_half + 1.0;
    let in_vault_shell = in_central_pier
        || (d_face <= 14.0 && arch_r2 <= 1.35)
        || (d_face > 14.0 && dy <= BW_CROWN + 3 && w.abs() <= outer_limit);
    if !in_vault_shell {
        return None;
    }

    // Emergency cross-passage steel doors, illuminated green EXIT signs, and single red fire cabinet every 90 m.
    if (600.0..=BW_LEN - 600.0).contains(&d) && in_central_pier && u_bore >= -bore_half - 3.0 {
        let cd = ((d + 450.0) / 900.0).floor() * 900.0;
        let ds = d - cd;
        let dd = ds.abs();
        if dd <= 13.0 {
            if dd <= 5.2 && (4..=24).contains(&dy) {
                if u_bore >= -bore_half - 1.2 {
                    return Some(0);
                }
                if dy == 13 && dd <= 4.2 {
                    return Some(kind(STEEL, colour(4, 3)));
                }
                return Some(kind(STEEL, colour(10, 8)));
            }
            if ((dd > 5.2 && dd <= 6.8 && (4..=25).contains(&dy)) || (dd <= 6.8 && dy == 25))
                && u_bore >= -bore_half - 1.5
            {
                return Some(kind(STEEL, grey(11)));
            }
            if dd <= 3.2 && (dy == 26 || dy == 27) && u_bore >= -bore_half - 1.2 {
                return Some(kind(LAMP, colour(8, 3)));
            }
            if (8.0..=12.2).contains(&ds) && (8..=18).contains(&dy) && u_bore >= -bore_half - 1.2 {
                return Some(kind(STEEL, colour(0, 4)));
            }
        }
    }

    // Classic warm cream ceramic tile dado (dy = 4..36) on exposed bore walls (matte satin, no mirror sky-bleed).
    let near_wall_face = lw <= bore_half + 3.0 || (in_central_pier && u_bore >= -bore_half - 2.5);
    if dy <= 36 && near_wall_face {
        if size == 1 && (d as i32).rem_euclid(60) == 0 && dy >= 5 {
            return Some(kind(CONCRETE, grey(6)));
        }
        if dy == 35 || dy == 36 {
            return Some(kind(CONCRETE, grey(7)));
        }
        if (u_bore > 0.0 && dy == 6) || (u_bore <= 0.0 && dy == 4) {
            return Some(kind(CONCRETE, grey(9)));
        }
        if dy >= 4 {
            return Some(kind(PLASTER, colour(3, 0)));
        }
        return Some(kind(CONCRETE, grey(5)));
    }

    // Smooth flat suspended concrete ventilation ceiling (dy >= 48), concrete upper frieze (dy = 37..43), and cornice haunch (dy = 44..47).
    if dy >= BW_CROWN {
        if lw <= 2.2 && (10.0..=BW_LEN - 10.0).contains(&d) {
            let di = d as i32;
            let threshold = d <= 360.0 || d >= BW_LEN - 360.0;
            let in_fixture = if threshold { di.rem_euclid(36) < 24 } else { (18..42).contains(&di.rem_euclid(60)) };
            if in_fixture && dy == BW_CROWN {
                return Some(kind(STEEL, grey(11)));
            }
        }
        if lw < 12.0 && dy == BW_CROWN {
            return Some(kind(CONCRETE, grey(5)));
        }
        return Some(kind(CONCRETE, grey(4)));
    }
    if dy >= 44 {
        return Some(kind(CONCRETE, grey(5)));
    }
    Some(kind(CONCRETE, grey(3)))
}

/// The kind of the cell whose low corner is at height `y` in a column (cells of `size`: `y` is a multiple of it).
fn kind_at(c: &Column, x: i32, y: i32, z: i32, size: i32) -> Kind {
    // A coarse cell is what its middle is.
    let mid = y + size / 2;
    let gf = c.road_top4.map(|t4| (t4 - c.kerb * 4) as f32 * 0.25 - 1.0).unwrap_or(c.g as f32);
    if let Some(tunnel) = broadway_tunnel_at(x, mid, z, size, Some(gf)) {
        return tunnel;
    }
    let s_m = size as f32 * 0.1;
    if mid <= c.g {
        if mid >= c.g - 3 * size.max(2) {
            for slot in 0..c.hero_n as usize {
                if let Some((h, u, w)) = c.heroes[slot] {
                    if let Some(surf) = heroes::surface_at(h.sort, u, w, c.g as f32 * 0.1, s_m) {
                        return surf;
                    }
                }
            }
            return c.ground;
        }
        return kind(EARTH, OWN);
    }
    // Landmarks (#423, #450, #60): check all overlapping rules; what a rule says wins, and where a rule owns its
    // place, its air clears underlying lidar clutter.
    let over_g = (y - c.g) as f32 * 0.1 + size as f32 * 0.05;
    let mut owned_air = false;
    for slot in 0..c.hero_n as usize {
        if let Some((h, u, w)) = c.heroes[slot] {
            let up = (y - h.at[1]) as f32 * 0.1 + size as f32 * 0.05;
            let made = heroes::kind_at_world_on(h.sort, u, up, over_g, w, s_m, h.along[0].abs().max(h.along[1].abs()));
            if made != 0 {
                return made;
            }
            if heroes::owns_world(h.sort, u, up, over_g, w) {
                owned_air = true;
            }
        }
    }
    if owned_air {
        return 0;
    }
    // Surveyed elevated highway bridges, viaducts, overpass ramps, and concrete piers (#228).
    if !c.bridges.is_empty() {
        let br = bridges::kind_at(&c.bridges, c.g, mid, size);
        if br != 0 {
            return br;
        }
    }
    for fixture in &c.fixtures {
        if mid >= fixture.low && mid <= fixture.high { return fixture.rod[7] as Kind; }
    }
    match &c.what {
        What::Open => if size == 1 && mid <= c.g + c.kerb { c.ground } else { 0 },
        What::In(b, p, roof, tint, _, _, _, _, true) => {
            if size == 1 && mid <= c.g + c.kerb {
                return c.ground;
            }
            let clear_y = c.g + SKYBRIDGE_CLEAR;
            if mid > *roof || *roof < clear_y + 4 || mid < clear_y {
                0
            } else if mid > *roof - size {
                if living_roof_foliage(*tint) {
                    kind(GRASS, grass_tint(*tint))
                } else {
                    kind(ROOFING, roof_tint(*tint, || style_c_key(b)))
                }
            } else if mid < clear_y + 4 {
                kind(CONCRETE, grey(5))
            } else if p.far < 3.0 * size as f32 && size <= 8 {
                let deck_y = mid - clear_y;
                let deck_h = (*roof - clear_y).max(12);
                if deck_y < 11 || deck_y >= deck_h - 4 {
                    kind(CONCRETE, grey(4))
                } else if (p.along as i32).rem_euclid(18) < 2 {
                    kind(STEEL, grey(11))
                } else {
                    kind(GLASS, colour(13, 8))
                }
            } else {
                let _ = b;
                kind(CONCRETE, grey(5))
            }
        }
        What::In(b, p, roof, tint, pitched, wall_top, step_below, step_far, false) => {
            let is_house = b.home && (b.high[0] - b.low[0]).max(b.high[1] - b.low[1]) <= 400;
            let max_slope_h = if *pitched { 48 } else if is_house { 20 } else { 4 };
            let on_roof_slope = (p.far >= 3.0 * size as f32 || (is_house && p.looks & 2 == 0))
                && *roof - *wall_top <= max_slope_h && mid > *wall_top && mid <= *step_below;
            let cell = if mid > *roof {
                0
            } else if mid > *roof - size || on_roof_slope {
                if material(b.wall) == GLASS {
                    kind(GLASS, colour(14, 7))
                } else if living_roof_foliage(*tint) {
                    kind(GRASS, grass_tint(*tint))
                } else {
                    kind(ROOFING, style_c_deck(*tint, b, p.far, size))
                }
            } else if let Some(form) = tower_base(b, p, mid - c.g, size) {
                form
            } else if size <= 2 && p.shop.is_none() && p.far < 12.0 && mid - c.g <= 32 && (p.looks >> 24) & 8 != 0 {
                let entry_y = p.house.steps.or(p.house.threshold).map_or(c.g, |grade| b.base + grade);
                if let Some(alc) = stoop_alcove(b, p, *roof - entry_y, mid - entry_y, p.far, size) {
                    alc
                } else if p.far < 3.0 * size as f32 {
                    front(b, p, mid - b.base, *roof - b.base, mid - c.g, p.far, size, *pitched)
                } else {
                    b.wall
                }
            } else if (p.far < 3.0 * size as f32 && size <= 8) || p.shop.is_some_and(|shop| mid - b.base <= shop.belt) {
                front(b, p, mid - b.base, *roof - b.base, mid - c.g, p.far, size, *pitched)
            } else if mid >= b.base + b.storey && mid > step_below.saturating_add(4) && *step_far < 3.0 * size as f32 && size <= 4 {
                front(b, p, mid - b.base, *roof - b.base, (mid - c.g).max(32), *step_far, size, *pitched)
            } else {
                b.wall
            };
            // Vallejo at Prescott Court (#1186): the exposed wall above the lower podium
            // carries the podium's green siding. Keep the upper wall neutral at this setback.
            if cell == b.wall && mid > 226 && *roof >= 280
                && (525_578..525_640).contains(&x) && (662_950..663_000).contains(&z)
                && b.low == [525_578, 662_858] && b.high == [526_063, 663_342]
            {
                kind(material(cell), grey(4))
            } else if cell == b.wall && p.far < 5.0 && p.long >= 235.0 && is_style_c() {
                frontage::paint(b, p)
            } else {
                cell
            }
        }
        What::Mass(roof, tint, wall) => if mid > *roof { 0 } else if mid > *roof - size {
            if material(*wall) == GLASS { kind(GLASS, colour(14, 7)) } else if living_roof_foliage(*tint) { kind(GRASS, grass_tint(*tint)) } else { kind(ROOFING, roof_tint(*tint, || u32::from(*wall))) }
        } else { *wall },
        What::By(b, p, roof, stepped, tree) => {
            let foliage = || tree.as_ref().map_or(0, |t| tree_cell(t, c, x, z, mid, size));
            if size == 1 && mid <= c.g + c.kerb {
                return c.ground;
            }
            let (up, top) = (mid - b.base, *roof - b.base);
            let detail = p.looks >> 24;
            let street_y = mid - c.g;
            let on_road = material(c.ground) == ASPHALT || (c.kerb == 0 && material(c.ground) == STEEL);
            // Recessed residential entry portal surround (overhead portico hood + flanking pilasters + flush
            // 20 cm doorstep threshold — never intruding into navigable sidewalks or road carriageways, #834).
            if size <= 2 && detail & 8 != 0 && !on_road {
                // A fitted threshold already includes any stair landing.
                // Test clearance from that same datum across the jambs.
                let entry_y = p.house.threshold.map_or(c.g, |grade| b.base + grade);
                if let Some(spec) = stoop_spec(b, p, *roof - entry_y) {
                    let dx = (p.along - spec.center).abs();
                    let street_y = p.house.steps.map_or(mid - entry_y, |grade| up - grade);
                    if p.house.steps.is_some() {
                        if let Some(k) = frontage::stair(b, p, dx, street_y) { return k; }
                    }
                    let dy = street_y - spec.portal_h;
                    if is_style_c() && (-3..0).contains(&dy) && dx >= spec.half_w - 0.5
                        && dx <= spec.half_w + 2.2 && p.far <= (5 + dy) as f32
                    {
                        return b.trim;
                    }
                    if (0..=2).contains(&dy) && dx <= spec.half_w + 2.2 {
                        let hood_out = match dy {
                            _ if is_style_c() => 4.0 + dy as f32,
                            0 => 2.0,
                            1 => 3.2,
                            _ => 2.4,
                        };
                        if p.far <= hood_out {
                            if street_y == spec.portal_h && p.far <= 1.5 {
                                let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
                                return pal.accent;
                            }
                            return b.trim;
                        }
                    }
                    if street_y >= 1 && street_y < spec.portal_h && dx >= spec.half_w - 0.2 && dx <= spec.half_w + 1.4 && p.far <= 1.8 {
                        return b.trim;
                    }
                    if street_y <= 1 && dx <= spec.half_w + 1.2 && p.far <= 2.0 {
                        return kind(CONCRETE, grey(4));
                    }
                }
            }
            if let Some(shop) = p.shop {
                if up <= shop.belt {
                    return if on_road || shop.belt >= top - 3 { foliage() } else { shop.outside(b, p, up, street_y).unwrap_or_else(foliage) };
                }
            } else if detail & 16 != 0 && !on_road && p.along > 2.0 && p.along < p.long - 2.0 && p.far < 14.0 {
                // Anchor awnings horizontally to the building's solid floor belt between storeys so a sloped hill
                // never drags a diagonal tent across upper-floor windows, and ensure 2.3 m+ sidewalk headroom.
                let storey = b.storey.max(20);
                let floor_idx = (c.g + 26 - b.base + storey - 1).div_euclid(storey).max(1);
                let canopy_wall = b.base + floor_idx * storey + 2;
                if canopy_wall >= c.g + 28 && canopy_wall <= c.g + 44 && canopy_wall <= *roof - 6 {
                    let canopy = canopy_wall - (p.far * 0.42) as i32;
                    if (canopy - 1..=canopy).contains(&mid) || (p.far > 12.0 && (canopy - 4..canopy).contains(&mid)) {
                        let stripe = p.along as i32 / 4 % 2 == 0;
                        let aw = match b.seed % 7 {
                            0 => if stripe { grey(2) } else { colour(0, 8) },    // burgundy & cream stripe
                            1 => if stripe { grey(2) } else { colour(14, 8) },   // navy & cream stripe
                            2 => if stripe { grey(2) } else { colour(8, 8) },    // forest green & cream stripe
                            3 => if stripe { grey(2) } else { colour(2, 7) },    // terracotta & cream stripe
                            4 => grey(11),                                       // charcoal canvas
                            5 => colour(14, 9),                                  // deep navy canvas
                            _ => colour(1, 8),                                   // dark rust canvas
                        };
                        return kind(PLASTER, aw);
                    }
                }
            }
            if detail & 32 != 0 && up >= b.storey - 2 && up < top - 5 {
                if is_style_c() {
                    if !on_road && street_y >= 23 {
                        if let Some(iron) = frontage::fire_escape(b, p, up, top, size) {
                            return iron;
                        }
                    }
                } else if p.far <= 10.0 {
                    let along = p.along - p.long * 0.5;
                    let fy = (up + 2).rem_euclid(b.storey);
                    if along.abs() <= 12.0 && (fy < 2 || ((fy == 11 || (along as i32 % 5 == 0 && fy < 11)) && p.far >= 9.0))
                        || (along + 8.0).abs() < 3.0 && p.far >= 7.0 && ((along + 8.0).abs() >= 2.0 || fy % 4 == 0) {
                        return kind(STEEL, grey(13));
                    }
                }
            }
            // Multi-step classical roofline cornice & eave trim (preserving all #60 stepped/pitched/short guards).
            if let Some(k) = cornice_at(b, p, up, top, *stepped, size) {
                return style_c_cap(k, b, up - top, size);
            }
            // Keep the road clear of low projecting bays, even on a steep cross slope.
            if is_style_c() && on_road && street_y < SKYBRIDGE_CLEAR {
                return foliage();
            }
            // Rich 3D bay-window projections on flat-fronted residential street fronts.
            if let Some(k) = synthetic_bay_at(b, p, up, top, street_y, size) {
                return if k == b.wall && p.long >= 235.0 && is_style_c() { frontage::paint(b, p) } else { k };
            }
            // 3D projecting window hoods, sills, pilasters, and belt courses on surveyed-bay & flat residential windows.
            if let Some(k) = window_surround_at(b, p, up, top, street_y, size) {
                return k;
            }
            foliage()
        }
        What::Crown { foot, top, lower, trunk, tint, edge } => tree_cell(&TreeWhat::Crown {
            foot: *foot, top: *top, lower: *lower, trunk: *trunk, tint: *tint, edge: *edge,
        }, c, x, z, mid, size),
        What::Palm(palm) => tree_cell(&TreeWhat::Palm(*palm), c, x, z, mid, size),
    }
}

fn tree_cell(tree: &TreeWhat, c: &Column, x: i32, z: i32, mid: i32, size: i32) -> Kind {
    match tree {
        TreeWhat::Crown { foot, top, lower, trunk, tint, edge } => {
            let (foot, top) = match lower {
                Some([a, b]) if mid < *foot => (a, b),
                _ => (foot, top),
            };
            let grounded_bush = trunk.is_none() && *foot == c.g + 1;
            if trunk.is_some_and(|[a, b]| mid >= a && mid <= b) {
                kind(WOOD, colour(2, 9))
            } else if size == 1 && mid <= c.g + c.kerb {
                c.ground
            } else if mid < *foot || mid > *top {
                0
            } else {
                // Keep the outer sprays continuous from tip to base. Cutting holes
                // through a thin edge can leave a few leaf cells hanging in midair.
                let spray = hash3((x + z) >> 2, mid >> 2, (x - z) >> 2, 91);
                if !grounded_bush && size <= 2 && trunk.is_none()
                    && mid >= *foot + 5 && mid <= *top - 5 && *top - *foot >= 27
                    && spray & 15 < if *edge > 0.58 { 3 } else { 2 } {
                    return 0;
                }
                let lower = mid < *foot + (*top - *foot) * 2 / 5;
                let leaf_col = if is_style_c() {
                    // Warm new growth in small sprays above the cooler interior.
                    // Vary the skirt of a shrub without cutting holes in its base.
                    match (lower, (spray >> 4) & 7) {
                        (true, 0..=4) => colour(7, 6),
                        (false, 0) if mid >= *top - 4 => colour(6, 3),
                        (_, 1..=3) => colour(7, 5),
                        _ => foliage_tint(if measured_foliage(*tint) { *tint } else { colour(6, 5) }, lower),
                    }
                } else if measured_foliage(*tint) {
                    *tint
                } else if spray & 3 == 0 {
                    colour(7, 5)
                } else {
                    OWN
                };
                kind(LEAVES, leaf_col)
            }
        }
        TreeWhat::Palm(palm) => {
            if mid >= palm.trunk_lo as i32 && mid <= palm.trunk_hi as i32 {
                if mid >= palm.shaft_lo as i32 {
                    kind(LEAVES, if palm.is_fan { colour(6, 5) } else { colour(7, 5) })
                } else {
                    // Scars from shed leaf bases wrap the stem in broken bands.
                    let band = (mid - palm.base_g + (hash(x, z, 14) & 1) as i32) & 3;
                    kind(WOOD, if band == 0 { colour(2, 9) } else { colour(3, 9) })
                }
            } else if size == 1 && mid <= c.g + c.kerb {
                c.ground
            } else {
                for f in &palm.fronds[..palm.frond_n as usize] {
                    if mid >= f.lo as i32 && mid <= f.hi as i32 {
                        return kind(LEAVES, f.colour);
                    }
                }
                0
            }
        }
    }
}

/// How high the ground is at a column: its top cell.
pub fn ground(x: i32, z: i32) -> i32 {
    PACKS.with_borrow(|packs| packs.iter().find(|p| p.holds(x, z)).map_or(BED, |p| {
        let (places, n) = heroes_at(x, z, 1);
        tread_ground(&places[..n as usize]).map_or_else(|| p.ground(x, z), |height| height.round() as i32)
    }))
}

/// Where someone on foot stands at a column, whether it is paved, and the sort of place (always 0: the town's
/// blocks are not the Bay's). On a roof where a building stands. Fast direct path with 1024-entry cache (avoids
/// `fixture_spans` Vec allocations, `trunk`, `nearby_asphalt`, and `What::By` work done by full `column()`).
pub fn footing(x: i32, z: i32) -> (i32, bool, i32) {
    let epoch = PACK_GEN.get();
    let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & 1023;
    let cached = FOOTING_CACHE.with_borrow(|cache| {
        let e = cache[idx];
        (e.epoch == epoch && e.x == x && e.z == z).then_some((e.y, e.paved))
    });
    if let Some((y, paved)) = cached {
        return (y, paved, 0);
    }
    let (y, paved) = PACKS.with_borrow(|packs| footing_uncached(packs, x, z));
    FOOTING_CACHE.with_borrow_mut(|cache| {
        cache[idx] = FootingEntry { x, z, epoch, y, paved };
    });
    (y, paved, 0)
}

fn footing_uncached(packs: &[Pack], x: i32, z: i32) -> (i32, bool) {
    let (heroes, hero_n) = heroes_at(x, z, 1);
    let Some(p) = pick(packs, x, z, 1) else {
        return (BED + 1, false);
    };
    let tread = tread_ground(&heroes[..hero_n as usize]);
    let ground_height = tread.unwrap_or_else(|| p.ground_height(x, z));
    let g = p.ground_cells(x, z, ground_height);
    let mut skybridge_bi: Option<usize> = None;
    if let Some((bi, probe)) = p.building_inside(x, z) {
        let b = &p.buildings[bi];
        let skybridge = p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0);
        if skybridge {
            skybridge_bi = Some(bi);
        } else if tower_base(b, &probe, 16, 1) != Some(0) {
            let roof = if let Some(ev) = p.eval_fitted_roof(bi, x, z, probe.far, 1) {
                ev.roof
            } else {
                let raster = p.roof_raster(b, x, z);
                p.edge_roof(b, &probe, x, z, raster).0
            };
            return (roof.max(g + 22) + 1, false);
        }
    }
    if tread.is_some() {
        return (g + 1, true);
    }
    let raw_sdf = if p.cell(x, z).is_some_and(|here| matches!(p.class[here] & 7, ROAD | PAVEMENT)) {
        KERBS.with_borrow(|kb| p.resolve_kerb_global(kb, x, z))
    } else {
        None
    };
    let (mut class, _, kerb_sdf) = p.surface_with_kerbs(x, z, raw_sdf);
    if class & 7 == ROAD && heroes[..hero_n as usize].iter().flatten().any(|(h, u, w)| {
        h.sort == heroes::GOLDEN_GATE && heroes::draped_north_highway(*u, *w, ground_height * 0.1)
    }) {
        class = GRASS_HERE;
    }
    if let Some(bi) = skybridge_bi {
        if class & 7 != ROAD && kerb_sdf.is_none() && p.skybridge_over_road(packs, bi, x, z) {
            return (g + 1, true);
        }
    }
    let sort = class & 7;
    let (mut ground, mut kerb) = match sort {
        ROAD if class & 64 != 0 && !marked_place(x, z) => (kind(STEEL, grey(8)), 0),
        ROAD => (kind(ASPHALT, OWN), 0),
        PAVEMENT => (kind(CONCRETE, grey(5)), 1),
        YARD => (kind(CONCRETE, OWN), 0),
        _ => (kind(EARTH, OWN), 0),
    };
    if hero_n == 0 {
        let near_motorway = BRIDGES.with_borrow(|b| b.near_motorway(x, z));
        apply_steep_slope(p, x, z, class, kerb_sdf, near_motorway, &mut ground, &mut kerb);
    }
    (g + 1 + kerb, matches!(material(ground), CONCRETE | ASPHALT))
}

/// Fast direct 16×16 walkable heightfield span extraction for an unedited Bay nav tile `(tx, tz)`.
/// Evaluates only the 256 nav columns (skipping `Ground::keep()` and 16× wasted columns), fast-pathing
/// simple `What::Open` street/plaza/park columns in O(1) without scanning `y_lo..y_hi`.
pub(crate) fn extract_nav_spans(
    tx: i32,
    tz: i32,
    y_lo: i32,
    y_hi: i32,
    min_foot: i32,
) -> (Vec<crate::nav::heightfield::NavSpan>, [u8; crate::nav::heightfield::TILE_COL_COUNT]) {
    use crate::nav::heightfield::{AGENT_TALL, NavSpan, SPAN_RUBBLE, TILE_COL_COUNT, TILE_COLS, col_center, col_index};
    let mut raw_spans: Vec<NavSpan> = Vec::with_capacity(TILE_COL_COUNT * 2);
    let mut col_counts = [0u8; TILE_COL_COUNT];
    let stop_down = (y_lo - 64).max(min_foot - 1);
    PACKS.with_borrow(|packs| {
        for cz in 0..TILE_COLS {
            let wz = col_center(tz, cz);
            for cx in 0..TILE_COLS {
                let wx = col_center(tx, cx);
                let cidx = col_index(cx, cz);
                let c = column(packs, wx, wz, 1);
                if c.hero_n == 0 && c.fixtures.is_empty() && c.bridges.is_empty() && !near_broadway_tunnel(wx, wz) {
                    let solid_top: Option<(i32, Kind)> = match &c.what {
                        What::Open => Some((c.g + c.kerb, c.ground)),
                        What::In(b, p, roof, _, _, _, step_below, _, false)
                            if !(2..=3).contains(&b.special)
                                && p.far >= if (p.looks >> 24) & 8 != 0 { 12.0 } else { 3.0 }
                                && *step_below == i32::MAX =>
                        {
                            Some((*roof, kind_at(&c, wx, *roof, wz, 1)))
                        }
                        What::Mass(roof, _, _) => Some((*roof, kind_at(&c, wx, *roof, wz, 1))),
                        _ => None,
                    };
                    if let Some((top, floor_k)) = solid_top {
                        let foot_y = top + 1;
                        let mat = material(floor_k);
                        if floor_k != 0
                            && top >= stop_down
                            && top < y_hi
                            && mat != WATER
                            && foot_y >= min_foot
                            && y_hi - foot_y >= AGENT_TALL
                            && raw_spans.len() < (u16::MAX as usize) - 1
                        {
                            raw_spans.push(NavSpan {
                                y: foot_y,
                                clearance: u16::MAX,
                                material: mat,
                                flags: if rubble(floor_k) { SPAN_RUBBLE } else { 0 },
                                region: u16::MAX,
                                edge_start: 0,
                                edge_count: 0,
                                col: cidx as u8,
                            });
                            col_counts[cidx] = 1;
                        }
                        continue;
                    }
                }
                let mut has_floor = false;
                let mut emitted = false;
                let mut floor_y = 0i32;
                let mut floor_mat = 0u8;
                let mut floor_flags = 0u8;
                let mut air_run = 0u16;
                let mut last_span = u16::MAX;
                let k0 = crate::nav::heightfield::walked(kind_at(&c, wx, y_lo, wz, 1));
                if k0 == 0 {
                    let mut py = y_lo - 1;
                    while py >= stop_down {
                        let kp = crate::nav::heightfield::walked(kind_at(&c, wx, py, wz, 1));
                        if kp != 0 {
                            let mat = material(kp);
                            if mat != WATER && py + 1 >= min_foot {
                                has_floor = true;
                                floor_y = py + 1;
                                floor_mat = mat;
                                floor_flags = if rubble(kp) { SPAN_RUBBLE } else { 0 };
                                air_run = (y_lo - (py + 1)).min(u16::MAX as i32) as u16;
                                if air_run >= AGENT_TALL as u16 && raw_spans.len() < (u16::MAX as usize) - 1 {
                                    let idx = raw_spans.len() as u16;
                                    raw_spans.push(NavSpan {
                                        y: floor_y,
                                        clearance: air_run,
                                        material: floor_mat,
                                        flags: floor_flags,
                                        region: u16::MAX,
                                        edge_start: 0,
                                        edge_count: 0,
                                        col: cidx as u8,
                                    });
                                    col_counts[cidx] = col_counts[cidx].saturating_add(1);
                                    emitted = true;
                                    last_span = idx;
                                }
                            }
                            break;
                        }
                        py -= 1;
                    }
                }
                for y in y_lo..y_hi {
                    let k = crate::nav::heightfield::walked(kind_at(&c, wx, y, wz, 1));
                    if k == 0 {
                        if has_floor {
                            air_run = air_run.saturating_add(1);
                            if !emitted {
                                if air_run >= AGENT_TALL as u16
                                    && raw_spans.len() < (u16::MAX as usize) - 1
                                    && col_counts[cidx] < u8::MAX
                                {
                                    let idx = raw_spans.len() as u16;
                                    raw_spans.push(NavSpan {
                                        y: floor_y,
                                        clearance: air_run,
                                        material: floor_mat,
                                        flags: floor_flags,
                                        region: u16::MAX,
                                        edge_start: 0,
                                        edge_count: 0,
                                        col: cidx as u8,
                                    });
                                    col_counts[cidx] += 1;
                                    emitted = true;
                                    last_span = idx;
                                }
                            } else {
                                raw_spans[last_span as usize].clearance = air_run;
                            }
                        }
                    } else {
                        air_run = 0;
                        emitted = false;
                        let mat = material(k);
                        if mat != WATER && y + 1 >= min_foot {
                            has_floor = true;
                            floor_y = y + 1;
                            floor_mat = mat;
                            floor_flags = if rubble(k) { SPAN_RUBBLE } else { 0 };
                        } else {
                            has_floor = false;
                        }
                    }
                }
                if emitted && last_span != u16::MAX {
                    raw_spans[last_span as usize].clearance = u16::MAX;
                }
            }
        }
    });
    (raw_spans, col_counts)
}

/// What the ground's top is made of at a column.
pub fn top(x: i32, z: i32) -> Kind {
    if near_broadway_tunnel(x, z) {
        let (d, w) = broadway_local(x, z);
        if (-205.0..=BW_LEN + 250.0).contains(&d) && w.abs() <= 112.0 {
            return kind(ASPHALT, OWN);
        }
    }
    PACKS.with_borrow(|packs| column(packs, x, z, 1).ground)
}

/// Where the ground's surface is at a column, in quarter cells (2.5 cm): its graded top (`road_top4`, what a wheel or
/// a foot meets) where it is graded, else the top of its top cell. What sf/check-carriageway.mjs reads a road's grade
/// from (#364).
pub fn surface4(x: i32, z: i32) -> i32 {
    PACKS.with_borrow(|packs| {
        let c = column(packs, x, z, 1);
        c.road_top4.unwrap_or((c.g + 1 + c.kerb) * 4)
    })
}

/// What a street check (sf/check-street-mounds.mjs, #1115) needs of one column: the bake's class there before kerbs,
/// the drawn class (after the surveyed kerbs), the ground's top cell, what stands on it (0 open, 1 in a building, 2 by one, 3 a crown, 4 a palm,
/// 5 a mass with no outline) and how high that reaches (its roof or crown top; the ground where open), and whether a
/// trunk stands in this column (6th), whether a surveyed tree's trunk is within a crown's reach (7th), and the kind
/// the ground's top is drawn in (8th: its material, asphalt or concrete on a street).
pub fn street_probe(x: i32, z: i32) -> [i32; 8] {
    PACKS.with_borrow(|packs| {
        let Some(p) = pick(packs, x, z, 1) else { return [-1, -1, BED, 0, BED, 0, 0, 0] };
        let raw = p.cell(x, z).map_or(-1, |k| p.class[k] as i32);
        let c = column(packs, x, z, 1);
        let sdf = if matches!(raw & 7, 0 | 1) { KERBS.with_borrow(|kb| p.resolve_kerb_global(kb, x, z)) } else { None };
        let drawn = p.surface_with_kerbs(x, z, sdf).0 as i32;
        let (tag, high, trunk) = match &c.what {
            What::Open => (0, c.g, 0),
            What::In(_, _, roof, ..) => (1, *roof, 0),
            What::By(_, _, roof, ..) => (2, *roof, 0),
            What::Crown { top, trunk, .. } => (3, crown_top(*top, *trunk), trunk.is_some_and(|[a, _]| a <= c.g) as i32),
            What::Palm(palm) => (4, palm.top, (palm.trunk_hi >= palm.trunk_lo) as i32),
            What::Mass(roof, ..) => (5, *roof, 0),
        };
        let stem = if p.stems.is_empty() {
            0
        } else {
            let patch = (((z - p.gz0) >> PATCH).clamp(0, p.pw - 1) * p.pw + ((x - p.gx0) >> PATCH).clamp(0, p.pw - 1)) as usize;
            p.stems.get(patch).iter().any(|&i| {
                let t = p.trunks[i as usize];
                (x - t[0]).pow(2) + (z - t[1]).pow(2) <= REACH * REACH
            }) as i32
        };
        [raw, drawn, c.g, tag, high, trunk, stem, c.ground as i32]
    })
}

/// Which building a column is in, as a number the same in every pack that holds it (its footprint's corners), or
/// `None` outside every building: so that a Cleave cuts through the one building it was drawn across and stops at
/// the party wall of the next (bodies.rs `cleave_targets`).
pub fn building_at(x: i32, z: i32) -> Option<u64> {
    PACKS.with_borrow(|packs| {
        let p = pick(packs, x, z, 1)?;
        let (bi, probe) = p.building_idx(x, z)?;
        if !probe.inside {
            return None;
        }
        let b = &p.buildings[bi];
        let h = |v: i32| v as u32 as u64;
        Some(h(b.low[0]) ^ h(b.low[1]).rotate_left(16) ^ h(b.high[0]).rotate_left(32) ^ h(b.high[1]).rotate_left(48))
    })
}

/// Fast zero-allocation unedited column summary `(ground_y, built_top_y, built_kind)` for coarse 8-cell skyscraper
/// block sampling. Skips kerb SDF, surface texturing, fixture spans, and eave blending (~15x faster than `column`).
/// Returns `built_top_y <= ground_y` when the column has no building mass (open street, park, or tree canopy).
pub fn column_built(x: i32, z: i32) -> (i32, i32, Kind) {
    PACKS.with_borrow(|packs| {
        let (heroes, hero_n) = heroes_at(x, z, 1);
        let Some(p) = pick(packs, x, z, 1) else {
            return (BED, BED, 0 as Kind);
        };
        let g = p.ground(x, z);
        let (mut top, mut wall_kind) = match p.building_idx(x, z) {
            Some((bi, probe)) if probe.inside => {
                if p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0) {
                    (g, 0 as Kind)
                } else {
                    let b = &p.buildings[bi];
                    let roof = if let Some(ev) = p.eval_fitted_roof(bi, x, z, probe.far, 1) {
                        ev.roof
                    } else {
                        let mut r = p.roof_raster(b, x, z);
                        if probe.looks & 128 != 0 && probe.far < 15.0 {
                            let eave = (probe.looks >> 8) as i16 as i32;
                            r = r.max(eave + 3);
                        }
                        r
                    };
                    (roof.max(g + 22), b.wall)
                }
            }
            _ => {
                if let Some(here) = p.cell(x, z) {
                    if p.class[here] & BUILT != 0 {
                        if let Some(roof) = p.top(x, z) {
                            if roof > g {
                                let w = match p.walls.get(here) {
                                    Some(&w) if w != 0 => w as Kind,
                                    _ => kind(PLASTER, OWN),
                                };
                                (roof, w)
                            } else {
                                (g, 0 as Kind)
                            }
                        } else {
                            (g, 0 as Kind)
                        }
                    } else {
                        (g, 0 as Kind)
                    }
                } else {
                    (g, 0 as Kind)
                }
            }
        };
        if hero_n > 0 {
            for slot in heroes.iter().take(hero_n as usize) {
                if let Some((h, _, _)) = slot {
                    if let Some(r) = heroes::reach(h.sort) {
                        let hi = h.at[1] + (r[4] * 10.0) as i32;
                        if hi > top {
                            top = hi;
                            wall_kind = kind(CONCRETE, WHITE);
                        }
                    }
                }
            }
        }
        (g, top, wall_kind)
    })
}

/// Fills an `n * n` grid of analytical Bay columns `(x0 + i * step, z0 + j * step)` for GPU rubble floor tiles (#332),
/// borrowing `PACKS`, `BRIDGES` and `HEROES` once per tile and building zero 64³ sectors.
pub(crate) fn rubble_tile_cols(x0: i32, z0: i32, step: i32, n: usize, out: &mut [crate::RubbleCol]) {
    let x1 = x0 + (n.saturating_sub(1) as i32) * step;
    let z1 = z0 + (n.saturating_sub(1) as i32) * step;
    let has_bridges = BRIDGES.with_borrow(|br| {
        let (segs, piers) = br.for_box(x0, z0, x1 + 1, z1 + 1);
        !segs.is_empty() || !piers.is_empty()
    });
    let has_heroes = LANDMARKS.get()
        && HEROES.with_borrow(|all| all.iter().any(|h| h.high[0] >= x0 && h.low[0] <= x1 && h.high[1] >= z0 && h.low[1] <= z1));
    PACKS.with_borrow(|packs| {
        for j in 0..n {
            let z = z0 + (j as i32) * step;
            let row = j * n;
            for i in 0..n {
                let x = x0 + (i as i32) * step;
                let mut col = crate::RubbleCol {
                    ground_top: BED + 1,
                    ground_kind: kind(SAND, OWN),
                    build_lo: 0,
                    build_hi: 0,
                    build_kind: 0,
                    deck_lo: 0,
                    deck_hi: 0,
                };
                if let Some(p) = pick(packs, x, z, 1) {
                    let g = p.ground(x, z);
                    let (mut kerb, mut gk) = (0i32, kind(ASPHALT, OWN));
                    if let Some(here) = p.cell(x, z) {
                        let cls = p.class[here] & 7;
                        if cls == PAVEMENT {
                            kerb = 1;
                            gk = kind(CONCRETE, grey(3));
                        } else if cls == GRASS_HERE {
                            gk = kind(GRASS, grass_tint(OWN));
                        } else if cls == WATER_HERE {
                            gk = kind(SAND, OWN);
                        }
                    }
                    col.ground_top = g + 1 + kerb;
                    col.ground_kind = gk;
                    match p.building_idx(x, z) {
                        Some((bi, probe)) if probe.inside && !p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0) => {
                            let b = &p.buildings[bi];
                            let roof = if let Some(ev) = p.eval_fitted_roof(bi, x, z, probe.far, 1) {
                                ev.roof
                            } else {
                                let mut r = p.roof_raster(b, x, z);
                                if probe.looks & 128 != 0 && probe.far < 15.0 {
                                    let eave = (probe.looks >> 8) as i16 as i32;
                                    r = r.max(eave + 3);
                                }
                                r
                            };
                            let top = roof.max(g + 22);
                            col.build_lo = g;
                            col.build_hi = top + 1;
                            col.build_kind = b.wall;
                        }
                        _ => {
                            if let Some(here) = p.cell(x, z) {
                                if p.class[here] & BUILT != 0 {
                                    if let Some(roof) = p.top(x, z) {
                                        if roof > g {
                                            let w = match p.walls.get(here) {
                                                Some(&w) if w != 0 => w as Kind,
                                                _ => kind(PLASTER, OWN),
                                            };
                                            col.build_lo = g;
                                            col.build_hi = roof + 1;
                                            col.build_kind = w;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if has_bridges {
                        let cb = BRIDGES.with_borrow(|b| b.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1));
                        for di in 0..cb.deck_n as usize {
                            if let Some(d) = cb.decks[di] {
                                let hi = d.top_solid(g) + 1;
                                if hi > col.deck_hi {
                                    col.deck_lo = d.soffit;
                                    col.deck_hi = hi;
                                }
                            }
                        }
                        for pi in 0..cb.pier_n as usize {
                            if let Some(pr) = cb.piers[pi] {
                                if pr.y_top + 1 > col.build_hi {
                                    col.build_lo = if col.build_lo < col.build_hi { col.build_lo.min(pr.y_bot) } else { pr.y_bot };
                                    col.build_hi = pr.y_top + 1;
                                    col.build_kind = kind(CONCRETE, grey(5));
                                }
                            }
                        }
                    }
                    if has_heroes {
                        let (heroes, hero_n) = heroes_at(x, z, 1);
                        if hero_n > 0 {
                            if let Some(tg) = tread_ground(&heroes[..hero_n as usize]) {
                                col.ground_top = (tg + 0.5).floor() as i32 + 1;
                            }
                            for slot in heroes.iter().take(hero_n as usize) {
                                if let Some((h, _, _)) = slot {
                                    if let Some(r) = heroes::reach(h.sort) {
                                        let hi = h.at[1] + (r[4] * 10.0) as i32 + 1;
                                        let lo = h.at[1] + (r[1] * 10.0) as i32;
                                        if hi > col.build_hi {
                                            col.build_lo = lo;
                                            col.build_hi = hi;
                                            col.build_kind = kind(CONCRETE, WHITE);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                out[row + i] = col;
            }
        }
    });
}

/// Which sectors of a column of sectors are worth making: below the first is all earth, above the last all air.
pub fn span(sx: i32, sz: i32, lod: u32) -> (i32, i32) {
    let size = (SIDE as i32) << lod;
    let (x0, z0, x1, z1) = (sx * size, sz * size, (sx + 1) * size, (sz + 1) * size);
    let (lo, hi) = PACKS.with_borrow(|packs| {
        let (mut lo, mut hi) = (BED, 0);
        for p in packs {
            let wide = (p.gw - 1) * p.gstep;
            if x1 <= p.gx0 || z1 <= p.gz0 || x0 >= p.gx0 + wide || z0 >= p.gz0 + wide {
                continue;
            }
            for bz in ((z0 - p.gz0) >> BLOCK).max(0)..=((z1 - 1 - p.gz0) >> BLOCK).min(p.bw - 1) {
                for bx in ((x0 - p.gx0) >> BLOCK).max(0)..=((x1 - 1 - p.gx0) >> BLOCK).min(p.bw - 1) {
                    let k = (bz * p.bw + bx) as usize;
                    lo = lo.min(p.lows[k] as i32);
                    hi = hi.max(p.highs[k] as i32);
                }
            }
        }
        // A landmark stands higher than what the map has under it: its sectors are worth making too.
        HEROES.with_borrow(|all| {
            for h in all.iter().filter(|h| x1 > h.low[0] && z1 > h.low[1] && x0 <= h.high[0] && z0 <= h.high[1]) {
                if let Some(r) = heroes::reach(h.sort) {
                    lo = lo.min(h.at[1] + (r[1] * 10.0) as i32);
                    hi = hi.max(h.at[1] + (r[4] * 10.0) as i32);
                }
            }
        });
        // Elevated highway viaducts & flyover ramps rise well above the bare-earth DEM (#228).
        BRIDGES.with_borrow(|br| {
            let b_hi = br.max_y_in(x0, z0, x1, z1);
            if b_hi > hi {
                hi = b_hi;
            }
        });
        if sector_near_broadway_tunnel(x0, z0, x1 - 1, z1 - 1) {
            let (mut d_lo, mut d_hi) = (f32::INFINITY, f32::NEG_INFINITY);
            for (cx, cz) in [(x0, z0), (x1 - 1, z0), (x0, z1 - 1), (x1 - 1, z1 - 1)] {
                let (d, _) = broadway_local(cx, cz);
                d_lo = d_lo.min(d);
                d_hi = d_hi.max(d);
            }
            let d0 = d_lo.clamp(0.0, BW_LEN);
            let d1 = d_hi.clamp(0.0, BW_LEN);
            let mut y_lo = broadway_floor_y(d0).min(broadway_floor_y(d1));
            let y_hi = broadway_floor_y(d0).max(broadway_floor_y(d1));
            if d0 <= 550.0 && d1 >= 550.0 {
                y_lo = y_lo.min(393.0);
            }
            let top_add = if d_hi >= BW_LEN + 2.0 {
                112
            } else if d_hi >= BW_LEN - 14.0 {
                BW_WEST_H
            } else if d_lo <= 14.0 {
                BW_EAST_H
            } else {
                BW_CROWN + 4
            };
            lo = lo.min(y_lo.floor() as i32 - 4);
            hi = hi.max(y_hi.ceil() as i32 + top_add);
        }
        (lo, hi)
    });
    ((lo - DEEP).div_euclid(size), (hi + 4).div_euclid(size))
}

/// At eye level, carry the interpolated grade of the ground (a road's, a pavement's, a bank's) into its top 10 cm cell.
#[cfg(test)]
fn grade_rows(c: &Column, x: i32, z: i32, low_y: i32, rows: &mut Vec<Run>) {
    let Some(top4) = c.road_top4 else { return };
    let y = top4.div_euclid(4);
    let fill = top4.rem_euclid(4);
    if fill == 0 || y < low_y || y >= low_y + SIDE as i32 ||
        c.fixtures.iter().any(|s| s.low <= y && y <= s.high) { return; }
    // Do not carve or pad raw terrain grade over a landscape hero's pond, plaza or floral parterre (#60).
    for slot in 0..c.hero_n as usize {
        if let Some((h, u, w)) = c.heroes[slot] {
            if heroes::surface_at(h.sort, u, w, c.g as f32 * 0.1, 0.1).is_some() {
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
const GRADED_MOST: i32 = 2;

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

    fn owns(&self, i: usize) -> bool {
        self.authored.get(i / SIDE).is_some_and(|bits| (bits >> (i % SIDE)) & 1 != 0)
    }

    fn claim(&mut self, i: usize, width: usize, owned: bool) {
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
    fn below_cut(&self, cx: usize, cz: usize) -> bool {
        self.below_kind(cx, cz) == Some(0)
    }

    #[inline]
    fn lost_base(&self, cx: usize, cz: usize, ground: Kind) -> bool {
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

    fn write(&mut self, x0: usize, x1: usize, y: i64, z: usize, kind: Kind, stroke: bool) {
        if (0..SIDE as i64).contains(&y) {
            self.claim(at(x0, y as usize, z), x1 - x0, stroke || crate::scratch::plain(kind) == 0);
        } else {
            self.write_plane(x0, x1, y, z, crate::scratch::plain(kind));
        }
    }

    fn write_plane(&mut self, x0: usize, x1: usize, y: i64, z: usize, kind: Kind) {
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
    fn cap_hit(&self, x: i32, y: i32, z: i32, kind: Kind) -> bool {
        let pos = [x as i64, y as i64, z as i64];
        self.blasts.iter().any(|&(centre, r, seed)| crate::scratch::blown(pos, kind, centre, r, seed))
    }

    fn original_neighbour(oc: &OwnedColumn, packs: &[Pack], x: i32, y: i32, z: i32, size: i32) -> Kind {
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
        PACKS.with_borrow(|packs| SECTOR_COLS.with_borrow(|cache| {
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
                                was = Self::original_neighbour(&cache.cols[i], packs, wx as i32, (wy - half) as i32, wz as i32, size);
                            }
                            if was == 0 || !bb.hits(wx, wy, wz, d2, was) { continue; }
                        }
                        if plane.is_empty() { plane.resize(SIDE * SIDE, FINE); }
                        plane[i] = crate::scratch::plain(kind);
                    }
                }
            }
        }));
    }
}

/// Reproduce four near street columns in a 20 cm cell, to the nearest 5 cm.
/// Only grade ground or air. Leave trunks, steps, fixtures and landmarks intact.
/// `cx`, `cz` count the sector's cells; the rows are in quarters of them (`sector_fine_runs`, shift 2).
/// When `live` is provided (edited sector), skips any cell altered or undermined by coarse edits (#1418).
#[allow(clippy::too_many_arguments)]
fn coarse_grade_rows(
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
            if heroes::surface_at(h.sort, u, w, c.g as f32 * 0.1, size as f32 * 0.1).is_some() {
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
                    rows.push(Run { x0: cx * 4 + start as i32, x1: cx * 4 + qx as i32, y: y * 4 + qy as i32, z: cz * 4 + qz as i32, kind });
                }
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CurbOutcome {
    None,
    Carved,
    Edited,
}

/// Carve a kerb-straddling 10 cm column at 1.25 cm (8x8x8, shift 3) so diagonal block edges and rounded corners
/// run straight and smooth instead of 10 cm staircases (#150).
/// When `live` is provided (edited sector), skips columns whose coarse cells were altered by edits (#1418).
#[allow(clippy::too_many_arguments)]
fn curb_rows(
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
            if heroes::surface_at(h.sort, u, w, c.g as f32 * 0.1, 0.1).is_some() {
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
fn under_the_sea(g: i32, size: i32) -> i32 {
    if size > 1 && g < 0 { g.min(-(size / 2) - 1) } else { g }
}

/// Makes the coarse (10 cm at L0, `1 << lod` coarser) cells of one Bay sector plus breakable fine trim (overhead
/// cables and Broadway tunnel trim). Procedural ground/curb/bridge/L1 grading is applied separately by [`apply_fine`]
/// so edited sectors can run coarse edits first and avoid allocating fine caps on destroyed road columns (#1418).
pub fn make_base(s: &mut Scratch) {
    let (k, size) = (s.lod, 1i32 << s.lod);
    let side = SIDE as i32;
    let mut cables = Vec::new();
    let mut tunnel_road = Vec::new();
    let mut tunnel_curbs = Vec::new();
    let epoch = PACK_GEN.get();
    let x_min = (s.low[0] << k) + size / 2;
    let z_min = (s.low[2] << k) + size / 2;
    let x_max = ((s.low[0] + side - 1) << k) + size / 2;
    let z_max = ((s.low[2] + side - 1) << k) + size / 2;
    let least = least_step(size);
    let low_y = s.low[1] << k;
    let fine_l0 = s.finer && s.fine_detail && k == 0;
    let fine_cables = s.finer && s.fine_detail && k <= 2;
    // Never rasterize thin cables into coarse solid voxels (at L1/L2 they use fine blocks when `s.finer`, or are omitted).
    let skip_cables = fine_cables || k > 0;

    PACKS.with_borrow(|packs| {
        SECTOR_COLS.with_borrow_mut(|cache| {
            if cache.epoch != epoch || cache.low_x != s.low[0] || cache.low_z != s.low[2] || cache.lod != k || cache.cols.len() != SIDE * SIDE {
                let sector_packs: Vec<usize> = packs.iter().enumerate().filter_map(|(i, p)| {
                    let wide = (p.gw - 1) * p.gstep;
                    (x_max >= p.gx0 && z_max >= p.gz0 && x_min < p.gx0 + wide && z_min < p.gz0 + wide).then_some(i)
                }).collect();
                let sector_heroes: Vec<Hero> = if size <= heroes::REALM_MOST && LANDMARKS.get() {
                    HEROES.with_borrow(|all| {
                        all.iter().copied().filter(|h| x_max >= h.low[0] && z_max >= h.low[1] && x_min <= h.high[0] && z_min <= h.high[1]).collect()
                    })
                } else {
                    Vec::new()
                };
                let sector_marks: Vec<[i32; 4]> = MARKS.with_borrow(|m| {
                    m.covers.iter().copied().filter(|c| x_max >= c[0] && z_max >= c[1] && x_min < c[2] && z_min < c[3]).collect()
                });
                cache.kerbs = if size <= 4 {
                    KERBS.with_borrow(|kb| kb.for_box(x_min, z_min, x_max, z_max))
                } else {
                    Vec::new()
                };
                let ((b_segs, b_piers), near_mw) = BRIDGES.with_borrow(|br| (br.for_box(x_min, z_min, x_max, z_max), br.near_motorway_box(x_min, z_min, x_max, z_max)));
                cache.bridges = b_segs;
                cache.piers = b_piers;
                cache.cols.clear();
                cache.cols.reserve(SIDE * SIDE);
                for cz in 0..side {
                    let z = ((s.low[2] + cz) << k) + size / 2;
                    for cx in 0..side {
                        let x = ((s.low[0] + cx) << k) + size / 2;
                        let mut oc = owned_column(packs, &sector_packs, &sector_heroes, &sector_marks, &cache.kerbs, &cache.bridges, &cache.piers, near_mw, x, z, size, least);
                        oc.g = under_the_sea(oc.g, size);
                        cache.cols.push(oc);
                    }
                }
                cache.low_x = s.low[0];
                cache.low_z = s.low[2];
                cache.lod = k;
                cache.epoch = epoch;
            }

            let half = size / 2;
            let ground_band = 3 * size.max(2);
            let sector_tunnel = sector_near_broadway_tunnel(x_min, z_min, x_max, z_max);
            for cz in 0..side {
                let z = ((s.low[2] + cz) << k) + half;
                let row_base = (cz as usize) * SIDE;
                for cx in 0..side {
                    let x = ((s.low[0] + cx) << k) + half;
                    let oc = &cache.cols[row_base + cx as usize];
                    let has_fixtures = !oc.fixtures.is_empty();
                    if fine_l0 && sector_tunnel {
                        let oc_gf = oc.road_top4.map(|t4| (t4 - oc.kerb * 4) as f32 * 0.25 - 1.0).unwrap_or(oc.g as f32);
                        tunnel_fine_rows(x, z, s.low[1], oc_gf, &mut tunnel_road);
                        tunnel_rail_rows(x, z, s.low[1], &mut tunnel_curbs);
                    }
                    if fine_cables && has_fixtures {
                        for fixture in &oc.fixtures {
                            if fixture.rod[6] <= 3 {
                                fixture.cable_rows_lod(s.low[0] + cx, s.low[2] + cz, s.low[1], k, &mut cables);
                            }
                        }
                    }
                    let has_solid_fixture = if skip_cables {
                        oc.fixtures.iter().any(|f| f.rod[6] > 3)
                    } else {
                        has_fixtures
                    };
                    if matches!(oc.what, OwnedWhat::Open) && oc.hero_n == 0 && !has_solid_fixture && oc.bridges.is_empty() && !sector_tunnel {
                        let top = if size == 1 { oc.g + oc.kerb } else { oc.g };
                        let min_mid = low_y + half;
                        if min_mid > top {
                            continue;
                        }
                        let cy_end = (((top - min_mid) >> k) + 1).min(side);
                        let earth_cut = oc.g - ground_band;
                        for cy in 0..cy_end {
                            let mid = low_y + (cy << k) + half;
                            let v = if mid <= oc.g {
                                if mid >= earth_cut { oc.ground } else { kind(EARTH, OWN) }
                            } else {
                                oc.ground
                            };
                            if v != 0 {
                                s.cells[at(cx as usize, cy as usize, cz as usize)] = v;
                            }
                        }
                        continue;
                    }
                    let cy_end = if oc.hero_n == 0 && !has_solid_fixture && !sector_tunnel {
                        let mut max_mid = match oc.what {
                            OwnedWhat::Open => if size == 1 { oc.g + oc.kerb } else { oc.g },
                            OwnedWhat::In(_, _, _, roof, ..) | OwnedWhat::Mass(roof, _, _) => roof.max(oc.g),
                            OwnedWhat::By(_, _, _, roof, _, tree) => tree.map_or(roof + 3, |t| t.top().max(roof + 3)).max(oc.g + oc.kerb),
                            OwnedWhat::Crown { top, trunk, .. } => crown_top(top, trunk).max(oc.g + oc.kerb),
                            OwnedWhat::Palm(PalmColumn { top, .. }) => top.max(oc.g + oc.kerb),
                        };
                        if !oc.bridges.is_empty() {
                            max_mid = max_mid.max(oc.bridges.max_y(oc.g));
                        }
                        let min_mid = low_y + half;
                        if min_mid > max_mid { continue; }
                        (((max_mid - min_mid) >> k) + 1).min(side)
                    } else {
                        side
                    };
                    let mut c = oc.as_column(packs);
                    if has_solid_fixture {
                        if skip_cables {
                            c.fixtures.extend(oc.fixtures.iter().copied().filter(|f| f.rod[6] > 3));
                        } else {
                            c.fixtures.extend_from_slice(&oc.fixtures);
                        }
                    }
                    for cy in 0..cy_end {
                        let v = kind_at(&c, x, low_y + (cy << k), z, size);
                        if v != 0 {
                            s.cells[at(cx as usize, cy as usize, cz as usize)] = v;
                        }
                    }
                }
            }
        });
    });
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
    grade_columns(s, boundary, None);
}

fn grade_columns(s: &mut Scratch, boundary: Option<&EditBoundary>, columns: Option<&[u64; SIDE]>) {
    let (k, size) = (s.lod, 1i32 << s.lod);
    let fine_l0 = s.finer && s.fine_detail && k == 0;
    let graded_lod = s.finer && s.fine_detail && k > 0 && size <= GRADED_MOST;
    if !fine_l0 && !graded_lod {
        return;
    }
    let side = SIDE as i32;
    let epoch = PACK_GEN.get();
    let x_min = (s.low[0] << k) + size / 2;
    let z_min = (s.low[2] << k) + size / 2;
    let x_max = ((s.low[0] + side - 1) << k) + size / 2;
    let z_max = ((s.low[2] + side - 1) << k) + size / 2;
    let half = size / 2;
    let low_y = s.low[1];
    let edited = boundary.is_some();
    let mut slabs = Vec::new();
    let mut curbs = Vec::new();
    let mut graded_rows = Vec::new();

    PACKS.with_borrow(|packs| {
        SECTOR_COLS.with_borrow(|cache| {
            debug_assert!(cache.epoch == epoch && cache.low_x == s.low[0] && cache.low_z == s.low[2] && cache.lod == k && cache.cols.len() == SIDE * SIDE);
            if cache.epoch != epoch || cache.low_x != s.low[0] || cache.low_z != s.low[2] || cache.lod != k || cache.cols.len() != SIDE * SIDE {
                return;
            }
            let sector_tunnel = fine_l0 && sector_near_broadway_tunnel(x_min, z_min, x_max, z_max);
            for cz in 0..side {
                let row = columns.map_or(u64::MAX, |c| c[cz as usize]);
                if row == 0 { continue; }
                let z = ((s.low[2] + cz) << k) + half;
                let row_base = (cz as usize) * SIDE;
                let ucz = cz as usize;
                for cx in 0..side {
                    if row & (1 << cx) == 0 { continue; }
                    let x = ((s.low[0] + cx) << k) + half;
                    let ucx = cx as usize;
                    let oc = &cache.cols[row_base + ucx];
                    let has_fixtures = !oc.fixtures.is_empty();
                    if fine_l0 {
                        let on_tunnel_surf = sector_tunnel && {
                            let (td, tw) = broadway_local(x, z);
                            (-205.0..=BW_LEN + 250.0).contains(&td) && tw.abs() <= 112.0
                        };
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
                                                if heroes::surface_at(h.sort, u, w, oc.g as f32 * 0.1, 0.1).is_some() {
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
        });
    });
    if let Some(b) = boundary {
        slabs.retain(|slab| {
            let i = slab.cell as usize;
            if b.owns(i) { return false; }
            if s.cells[i] != 0 || b.blasts.is_empty() { return true; }
            !b.cap_hit(s.low[0] + (i % SIDE) as i32, low_y + (i / (SIDE * SIDE)) as i32,
                s.low[2] + (i / SIDE % SIDE) as i32, slab.kind)
        });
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

#[cfg(test)]
mod tests {
    mod period;
    use super::*;

    #[test]
    fn grade_samples_keep_cross_slope_flat_at_a_cliff() {
        let [nw, n, w, c] = grade_samples([100.0, 100.7, 100.0, 100.7]);
        assert_eq!([nw, n], [w, c]);
        assert!((c - w - 0.4).abs() < 1e-5);
        assert!((c + w - 200.7).abs() < 2e-5, "a sharp rise shifted into the next cell");
        let [nw, n, w, c] = grade_samples([100.0, 100.0, 100.7, 100.7]);
        assert_eq!([nw, w], [n, c]);
        let ordinary = [100.0, 100.2, 100.1, 100.25];
        assert_eq!(grade_samples(ordinary), ordinary);
    }

    #[test]
    fn raised_pavement_needs_support_under_both_layers() {
        let c = Column {
            g: 21, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 1, what: What::Open,
            fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
        };
        let mut cells = vec![0; SIDE * SIDE * SIDE];
        let boundary = EditBoundary::new();
        let mut rows = Vec::new();
        cells[at(0, 9, 0)] = c.ground;
        for support in [c.ground, 0] {
            cells[at(0, 10, 0)] = support;
            rows.clear();
            coarse_grade_rows(&c, &[], [49, 48, 48, 47], 1, 1, 2, 0, 0, 0,
                Some((&cells, 0, 0, &boundary)), &mut rows);
            assert_eq!(rows.iter().any(|r| r.y >= 48), support != 0, "upper kerb cap must follow the lower layer");
        }
        let mut edge = EditBoundary::new();
        for kind in [0, kind(crate::kinds::WOOD, OWN), c.ground] {
            edge.mark_run([0, 12, 0], 1, &Run { x0: 0, x1: 2, y: 21, z: 1, kind });
            rows.clear();
            coarse_grade_rows(&c, &[], [49, 48, 48, 47], 1, 1, 2, 0, 0, 12,
                Some((&cells, 0, 0, &edge)), &mut rows);
            assert_eq!(!rows.is_empty(), kind == c.ground, "two-layer kerb over {kind}");
        }
    }

    /// A pack of the bake's own shape, made here: a slope, a road and a pavement, one house.
    fn pack() -> Vec<u8> {
        let (gw, tw) = (65i32, 128i32);
        let mut b: Vec<u8> = Vec::new();
        for v in [0x3159_4142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 1, 4, 1, 0] {
            b.extend((v as i32).to_le_bytes());
        }
        for _ in 0..gw {
            for i in 0..gw {
                b.extend(((100 + i * 2) as i16).to_le_bytes());
            }
        }
        let inside = |i: i32, j: i32| (40..80).contains(&i) && (40..80).contains(&j);
        for j in 0..tw {
            for i in 0..tw {
                b.extend((if inside(i, j) { 260i16 } else { NONE }).to_le_bytes());
            }
        }
        for j in 0..tw {
            b.extend(std::iter::repeat_n(if j < 20 { ROAD } else if j < 30 { PAVEMENT } else { YARD }, tw as usize));
        }
        b.extend(std::iter::repeat_n(3u8, (tw * tw) as usize));
        for v in [0, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, 32 | 30 << 8 | 1 << 16 | 7 << 24, 140] {
            b.extend(v.to_le_bytes());
        }
        for v in [[200, 200, 3], [400, 200, 1], [400, 400, 1], [200, 400, 1 | 4]] {
            for n in v {
                b.extend((n as i32).to_le_bytes());
            }
        }
        for n in [500, 500, 300, 1] {
            b.extend((n as i32).to_le_bytes());
        }
        b
    }

    #[test]
    fn recycle_pack_holds_two_downtown_l0_packs() {
        reuse_packs(false);
        reuse_packs(true);
        let make_l0 = || {
            let mut p = Pack::default();
            p.cooked = true;
            p.gstep = 10;
            p.gw = 251;
            p.tw = 532;
            // ~2.15 MiB cooked L0 pack (matching real downtown SF L0 rasters + building verts)
            p.ground = vec![0i16; 251 * 251];
            p.top = vec![0i16; 532 * 532];
            p.class = vec![0u8; 532 * 532];
            p.tint = vec![0u8; 532 * 532];
            p.under_leaf_road = vec![0u8; 532 * 532];
            p.walls = vec![0u16; 532 * 532];
            p.verts = vec![[0i32; 3]; 12_000];
            p
        };
        let p1 = make_l0();
        let p2 = make_l0();
        assert!(p1.heap_bytes() > 2 * 1024 * 1024, "expected >2 MiB L0 pack, got {}", p1.heap_bytes());
        recycle_pack(p1);
        recycle_pack(p2);
        let pooled = SPARE_PACKS.with_borrow(|pool| pool.len());
        assert_eq!(pooled, 2, "6 MiB recycle pool must keep both ~2.15 MiB downtown L0 packs");
        let got1 = spare_pack(10, 251, 532);
        let got2 = spare_pack(10, 251, 532);
        assert!(got1.top.capacity() >= 532 * 532 && got2.top.capacity() >= 532 * 532);
        reuse_packs(false);
    }

    fn with_pack(f: impl FnOnce()) {
        let bytes = pack();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
        f();
        clear();
    }

    /// A coarse pack of the same place: a sample every 16 m, flat ground at 300, nothing standing.
    fn coarse() -> Vec<u8> {
        let mut b: Vec<u8> = Vec::new();
        for v in [0x3159_4142, 0, 0, 640, 160, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] {
            b.extend((v as i32).to_le_bytes());
        }
        b.extend(std::iter::repeat_n(300i16.to_le_bytes(), 25).flatten());
        b
    }

    /// Marks as the page hands them over (sf/marks.mjs): one covered square and the segments given.
    fn take_marks(segs: &[[i32; 5]]) -> i32 {
        let mut words = vec![0x4b52_414d, 1, segs.len() as i32, 0, 0, 1000, 1000];
        for s in segs { words.extend(s); }
        let bytes: Vec<u8> = words.iter().flat_map(|w| w.to_le_bytes()).collect();
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
        marks()
    }

    #[test]
    fn a_kerb_inside_a_lot_cannot_cut_the_walk() {
        let mut b = pack();
        let class = 64 + 65 * 65 * 2 + 128 * 128 * 2;
        b[class + 22 * 128..class + 30 * 128].fill(YARD);
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), room(b.len()), b.len()); }
        assert_eq!(load(), 1);
        assert_eq!(take_kerbs(&[(false, vec![[0, 113], [600, 113]])]), 1);
        let mut s = Scratch::new();
        s.start(0, 1, 1, 0);
        make(&mut s);
        for z in 100..110 {
            assert_eq!(material(top(30, z)), CONCRETE);
            assert_eq!(material(s.cells[at(30, 107 - 64, (z - 64) as usize)]), CONCRETE);
        }
        assert_eq!(material(top(30, 96)), ASPHALT);
        clear();
    }

    #[test]
    fn a_kerb_lays_road_only_beside_road() {
        // The pack's road ends at z 100 and its pavement runs to z 150. A kerb along z 102 settles the road's edge; one
        // along z 145, as along a paper street, has the bake's road 4.5 m away and lays none (#364).
        with_pack(|| {
            assert_eq!(take_kerbs(&[(false, vec![[0, 102], [600, 102]]), (false, vec![[0, 145], [600, 145]])]), 2);
            let asphalt = |z: i32| (0..600).filter(|&x| material(top(x, z)) == ASPHALT).count();
            let (edge, paper) = (asphalt(101), (138..145).map(asphalt).sum::<usize>());
            println!("asphalt columns on pavement: {edge} beside the road's kerb, {paper} beside the far one");
            assert!(edge > 500, "the kerb along the road's edge lays its road");
            assert_eq!(paper, 0, "a kerb with no road beside it laid asphalt on the pavement");
        });
        KERBS.with_borrow_mut(|k| *k = Kerbs::default());
    }

    #[test]
    fn a_flight_of_steps_rises_in_level_treads_of_two_cells() {
        // The pack's pavement (z 100 to 150) climbs two cells a metre along x. Marked as steps west of x 320, its top goes
        // up two cells at a time with level treads a metre deep between; east of it the pavement is ramped (#364).
        let mut b = pack();
        let class = 64 + 65 * 65 * 2 + 128 * 128 * 2;
        for j in 20..30 {
            for i in 0..64 {
                b[class + j * 128 + i] |= STEPS;
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), room(b.len()), b.len()); }
        assert_eq!(load(), 1);
        let flight: Vec<i32> = (5..315).map(|x| surface4(x, 125)).collect();
        assert!(flight.iter().all(|&y| y % 8 == 0), "a tread between whole pairs of cells");
        assert!(flight.windows(2).all(|w| w[1] == w[0] || w[1] == w[0] + 8), "each riser two cells up");
        let risers = flight.windows(2).filter(|w| w[1] != w[0]).count();
        assert!((29..=32).contains(&risers), "a rise of 62 cells over 31 m makes about 31 risers, not {risers}");
        assert!((330..600).any(|x| surface4(x, 125) % 4 != 0), "the pavement beyond the flight is ramped");
        // A kerb 4 cells into the flight settles its first samples as road: road, not a rail of steel.
        assert_eq!(take_kerbs(&[(false, vec![[0, 104], [600, 104]])]), 1);
        let settled = (0..315).flat_map(|x| (100..104).map(move |z| (x, z)));
        let (road, steel) = settled.clone().fold((0, 0), |(r, s), (x, z)| match material(top(x, z)) {
            ASPHALT => (r + 1, s),
            STEEL => (r, s + 1),
            _ => (r, s),
        });
        KERBS.with_borrow_mut(|k| *k = Kerbs::default());
        assert!(road > 1000, "the kerb settles the flight's first samples as road ({road})");
        assert_eq!(steel, 0, "a step settled as road kept its mark and became a rail");
        clear();
    }

    #[test]
    fn marks_say_where_the_bakes_paint_is_not_drawn() {
        // A dashed lane line along x at z = 100 in a square from 0 to 1000: the square is covered, nothing else is.
        assert_eq!(take_marks(&[[0, 100, 400, 100, 2]]), 1);
        assert!(marked_place(10, 10) && marked_place(999, 999));
        assert!(!marked_place(-1, 10) && !marked_place(10, 1000));
        // Bytes that are not marks are refused, and leave what was held.
        ROOM.with_borrow_mut(|r| *r = vec![1, 2, 3, 4]);
        assert_eq!(marks(), -1);
        take_marks(&[]);
    }

    #[test]
    fn bay_diagonal_edge_cleared_by_center_run() {
        use crate::scratch::tests::{ghosts, lifted};
        // The pack's house, square and then with its south wall slanted (its second corner moved from z 200 to 237),
        // lifted whole over a cut at y 200 as `Bodies::take` lifts it: nothing a far copy shows may stay in the air.
        let verts = 64 + 65 * 65 * 2 + 128 * 128 * 2 + 128 * 128 + 128 * 128 + 24;
        let mut all = 0;
        for slant in [None, Some(237i32)] {
            let mut b = pack();
            if let Some(z) = slant {
                b[verts + 16..verts + 20].copy_from_slice(&z.to_le_bytes());
            }
            let at = room(b.len());
            unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
            assert_eq!(load(), 1);
            let take = lifted([190, 200, 190], [410, 300, 410]);
            assert!(take.len() > 1000, "the house stands over the cut ({} rows)", take.len());
            for lod in 1..=2u32 {
                let t = ghosts(lod, &take);
                println!("{lod} times coarser, slant {slant:?}: the house lifted leaves {} of the {} cells it reached standing, {} holes, {} specks", t.ghosts, t.reached, t.holes, t.specks);
                all += t.ghosts + t.specks;
            }
            clear();
        }
        assert_eq!(all, 0, "cells of a far copy of the Bay stand in the air where everything they cover was lifted away");
    }

    #[test]
    fn a_cell_chipped_from_a_bay_wall_leaves_far_copies_whole() {
        use crate::scratch::tests::finest;
        use crate::{Edit, fill, scratch::Run, tree::SIDE};
        with_pack(|| {
            // Cells of the pack house's walls and roof, well over the ground: the first solid cell along a few lines.
            let mut chips = Vec::new();
            for (y, z) in [(220, 300), (240, 260), (230, 330)] {
                let mut first = None;
                finest([190, y, z], [300, y + 1, z + 1], &[], |c| first = first.or(Some(c)));
                chips.extend(first);
            }
            let mut top = None;
            finest([300, 200, 300], [301, 300, 301], &[], |c| top = Some(c));
            chips.extend(top);
            assert!(chips.len() >= 3, "the pack house stands where it is looked for: {chips:?}");
            for c in chips {
                for lod in 1..=3u32 {
                    let side = (SIDE as i32) << lod;
                    let key = c.map(|v| v.div_euclid(side));
                    let (mut chipped, mut whole) = (Scratch::new(), Scratch::new());
                    fill(&mut whole, key[0], key[1], key[2], lod, &[]);
                    fill(&mut chipped, key[0], key[1], key[2], lod, &[Edit::Runs(vec![Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }])]);
                    let differ = whole.cells.iter().zip(&chipped.cells).filter(|(a, b)| a != b).count();
                    assert_eq!(differ, 0, "{lod} times coarser: one cell chipped from the Bay house at {c:?} changed {differ} cells");
                }
            }
        });
    }

    #[test]
    fn measured_asphalt_reads_darker_than_pavement() {
        // The aerial's brightest road (4) and its darkest (11), as the column and the sector draw them (#450, #1114):
        // both the city's one asphalt grey, 9, which is 0.86 - 8/14 * 0.8 = 0.40 of white, darker than the 0.66 of a
        // pavement's concrete (#a9a69f, march.ts); read as its own colour the aerial made streets as pale as that, and
        // stepped from 8 to 12 by the aerial it laid blotches across the lanes.
        let mut bytes = pack();
        let classes = 64 + 65 * 65 * 2 + 128 * 128 * 2;
        let tints = classes + 128 * 128;
        // The pack's road (z under 100) measured: its tint is 4 west of x 320 and 11 east of it.
        for j in 0..20 {
            for i in 0..128 {
                bytes[classes + j * 128 + i] = ROAD | 128;
                bytes[tints + j * 128 + i] = if i < 64 { 4 } else { 11 };
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);
        let drawn = |x: i32, z: i32| {
            let g = ground(x, z);
            let mut s = Scratch::new();
            s.start(x.div_euclid(64), g.div_euclid(64), z.div_euclid(64), 0);
            make(&mut s);
            (top(x, z), s.cells[at(x.rem_euclid(64) as usize, g.rem_euclid(64) as usize, z.rem_euclid(64) as usize)])
        };
        for (x, grey) in [(100, MEASURED_ASPHALT), (500, MEASURED_ASPHALT)] {
            let (column, sector) = drawn(x, 50);
            assert_eq!((material(column), (column >> 8) as u8), (ASPHALT, grey), "the column's road at x {x}");
            assert_eq!((material(sector), (sector >> 8) as u8), (ASPHALT, grey), "the sector's road at x {x}");
        }
        clear();
    }

    #[test]
    fn a_graded_road_is_no_terrace_in_cells_of_20_cm() {
        // The pack's road (z under 100) climbs 20% along x. In cells of 20 cm a coarse cell is what its middle is, so
        // the road's top snapped to whole cells and was drawn as terraces 20 cm high every metre (#1114): its top cell
        // is now graded, a quarter of the cell (5 cm) at a time, to the ground's plane.
        with_pack(|| {
            let mut s = Scratch::new();
            s.finer = true;
            s.start(2, 1, 0, 1);
            make(&mut s);
            // The drawn top of a sub-column (in eighths of a 20 cm cell from the world's floor), finer cells included.
            let top8 = |cx: usize, cz: usize, sx: usize, sz: usize| -> i32 {
                for y in (0..SIDE).rev() {
                    let n = at(cx, y, cz);
                    let cell = s.cells[n];
                    if cell == 0 {
                        continue;
                    }
                    let Some(&b) = s.fine_of.get(&(n as u32)).filter(|_| cell & crate::kinds::FINE != 0) else {
                        return (64 + y as i32) * 8 + 8;
                    };
                    for sy in (0..8).rev() {
                        if s.fine[b as usize][sx + 8 * sz + 64 * sy] != 0 {
                            return (64 + y as i32) * 8 + sy as i32 + 1;
                        }
                    }
                }
                panic!("air at column {cx}");
            };
            let mut worst = 0;
            let mut prev = None;
            for cx in 4..60 {
                for sx in 0..8 {
                    let t = top8(cx, 25, sx, 4);
                    let x = (256 + cx * 2) as f32 + (sx as f32 + 0.5) / 4.0;
                    let near = surface4(x.floor() as i32, 51);
                    assert!((t - near).abs() <= 1, "L1 lost its L0 column at x {x}: {t} vs {near}");
                    let truth = (100.0 + x * 0.2 + 1.0) * 4.0; // eighths of 20 cm are quarters of 10 cm
                    assert!((t as f32 - truth).abs() <= 3.0, "the drawn top at x {x} is {t} eighths, the ground's {truth}");
                    if let Some(p) = prev {
                        worst = worst.max(t - p);
                    }
                    prev = Some(t);
                }
            }
            println!("the largest step along the road: {worst} eighths of 20 cm");
            assert!(worst <= 2, "a step of {worst} eighths (2.5 cm each) across a graded road in cells of 20 cm");
        });
    }

    #[test]
    fn unmeasured_road_uses_measured_asphalt_not_own() {
        // An unmeasured ROAD sample (no bit 128, e.g. under a car or shadow in aerial imagery) must still use
        // MEASURED_ASPHALT instead of falling back to dark OWN (`col=0`), which left dark square blotches (#1114).
        let mut bytes = pack();
        let classes = 64 + 65 * 65 * 2 + 128 * 128 * 2;
        let tints = classes + 128 * 128;
        for j in 0..20 {
            for i in 0..128 {
                bytes[classes + j * 128 + i] = ROAD;
                bytes[tints + j * 128 + i] = 0;
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);
        let g = ground(100, 50);
        let col = top(100, 50);
        assert_eq!((material(col), (col >> 8) as u8), (ASPHALT, MEASURED_ASPHALT));
        let mut s = Scratch::new();
        s.start(100i32.div_euclid(64), g.div_euclid(64), 50i32.div_euclid(64), 0);
        make(&mut s);
        let sec = s.cells[at(100i32.rem_euclid(64) as usize, g.rem_euclid(64) as usize, 50i32.rem_euclid(64) as usize)];
        assert_eq!((material(sec), (sec >> 8) as u8), (ASPHALT, MEASURED_ASPHALT));
        clear();
    }

    #[test]
    fn a_graded_road_under_a_tree_crown_stays_graded_at_20_cm() {
        // An overhanging tree crown (`What::Crown`) several metres above a sloped road must not disable L1 grading
        // and punch a 20 cm terrace drop under the canopy (#1114).
        let mut bytes = pack();
        let tops = 64 + 65 * 65 * 2;
        let classes = tops + 128 * 128 * 2;
        for z in 12..24 {
            for x in 56..68 {
                let i = z * 128 + x;
                bytes[tops + 2 * i..tops + 2 * i + 2].copy_from_slice(&280_i16.to_le_bytes());
                bytes[classes + i] = if z < 20 { ROAD | CANOPY } else { PAVEMENT | CANOPY };
            }
        }
        // Move pack()'s trunk from (500, 500) to (300, 105) on the pavement beside the road (23 cells from z=82)
        // so `tree_what` actually produces `TreeWhat::Crown` over the road strip at z=82 (cz=41).
        let trunk_at = bytes.len() - 16;
        for (k, v) in [300i32, 105, 280, (48 << 8) | 2 | TRUNK_SPECIES_KNOWN].into_iter().enumerate() {
            bytes[trunk_at + k * 4..trunk_at + (k + 1) * 4].copy_from_slice(&v.to_le_bytes());
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);
        assert_eq!(street_probe(300, 82)[3], 3, "road column (300, 82) must be under What::Crown (tag 3)");
        let mut s = Scratch::new();
        s.finer = true;
        s.start(2, 1, 0, 1);
        make(&mut s);
        // x = 300 (cx = 22), z = 82 (cz = 41) lies inside the canopy-marked strip (x/5 = 60, z/5 = 16).
        let top8 = |cx: usize, cz: usize, sx: usize, sz: usize| -> i32 {
            // Read under the crown (y < 32 in this sector, road is around y = 16).
            for y in (0..32).rev() {
                let n = at(cx, y, cz);
                let cell = s.cells[n];
                if cell == 0 { continue; }
                let Some(&b) = s.fine_of.get(&(n as u32)).filter(|_| cell & crate::kinds::FINE != 0) else {
                    return (64 + y as i32) * 8 + 8;
                };
                for sy in (0..8).rev() {
                    if s.fine[b as usize][sx + 8 * sz + 64 * sy] != 0 {
                        return (64 + y as i32) * 8 + sy as i32 + 1;
                    }
                }
            }
            panic!("air under crown at cx {cx}");
        };
        let mut worst: i32 = 0;
        let mut prev: Option<i32> = None;
        for cx in 18..30 {
            for sx in 0..8 {
                let t = top8(cx, 41, sx, 4);
                if let Some(p) = prev { worst = worst.max((t - p).abs()); }
                prev = Some(t);
            }
        }
        clear();
        assert!(worst <= 2, "a step of {worst} eighths under a tree crown at 20 cm");
    }

    #[test]
    fn surveyed_kerbs_hold_at_40_cm_lod2() {
        // Surveyed kerbs must still override the raster ROAD/PAVEMENT boundary at LOD 2 (40 cm cells, 102-205 m) so
        // distant diagonal kerbs do not revert to 50 cm raster staircases (#1114).
        with_pack(|| {
            // Pack raster has ROAD for z < 100 and PAVEMENT for z >= 100. Shift the kerb south to z = 112.
            assert_eq!(take_kerbs(&[(false, vec![[0, 112], [600, 112]])]), 1);
            let mut s = Scratch::new();
            s.start(0, 0, 0, 2);
            make(&mut s);
            // Column cz = 26 covers z in [104, 108) (middle z = 106): raster is PAVEMENT, kerb settles it as ROAD.
            let cx = 25usize; // x = 102
            let cz = 26usize; // z = 106
            let mut found = 0u16;
            for y in (0..SIDE).rev() {
                let c = s.cells[at(cx, y, cz)];
                if c != 0 { found = c; break; }
            }
            assert_eq!(material(found), ASPHALT, "LOD 2 column inside surveyed kerb should be ROAD asphalt, got {}", material(found));
        });
    }

    #[test]
    fn a_road_below_foliage_uses_nearby_measured_asphalt() {
        let mut class = vec![CANOPY; 32*32];
        let mut tint = vec![colour(6,5); 32*32];
        assert!(road_greys(&class,&tint,32).is_empty());
        for (i,grey) in [(0,5),(1,7),(31,10)] {
            class[i] = 128;
            tint[i] = grey;
        }
        assert_eq!(road_greys(&class,&tint,32), [6,10,7,7]);
    }

    #[test]
    fn conservatory_replaces_the_whole_surveyed_crown_of_a_matched_trunk() {
        // Reproduce the western stem in 190_277: lidar merges the two mapped
        // palms and gives it a 6.4 m radius. Its east rim is outside both new crowns.
        let mut bytes = pack();
        let tops = 64 + 65 * 65 * 2;
        let classes = tops + 128 * 128 * 2;
        for z in 96..104 {
            for x in 96..114 {
                let i = z * 128 + x;
                bytes[tops + 2 * i..tops + 2 * i + 2].copy_from_slice(&415_i16.to_le_bytes());
                bytes[classes + i] = CANOPY | GRASS_HERE;
            }
        }
        let end = bytes.len();
        bytes[end - 8..end - 4].copy_from_slice(&415_i32.to_le_bytes());
        bytes[end - 4..].copy_from_slice(&((64_i32 << 8) | 4).to_le_bytes());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);
        let rim = || {
            let mut sector = Scratch::new();
            sector.start(8, 6, 7, 0);
            make(&mut sector);
            let mut leaves = 0;
            for x in 560..565 {
                for z in 496..506 {
                    for y in 384..410 {
                        if material(sector.cells[at(x - 512, y - 384, z - 448)]) == LEAVES { leaves += 1; }
                    }
                }
            }
            leaves
        };
        assert!(rim() > 0, "fixture must emit a raw crown at its rim");
        hero(heroes::CONSERVATORY, 624, 153, 200, 0);
        assert_eq!(rim(), 0, "the displaced lidar stem still has a second crown");
        clear();
    }

    #[test]
    fn measured_crowns_have_openings_and_keep_the_trunk() {
        style(false);
        let tint = colour(6, 5);
        let mut c = Column { g: 0, road_top4: None, ground: kind(EARTH, OWN), kerb: 0,
            what: What::Crown { foot: 25, top: 70, lower: None, trunk: None, tint, edge: 0.9 }, fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY };
        let mut gaps = 0;
        let mut leaves = 0;
        for x in 0..90 {
            for y in 25..70 {
                match kind_at(&c, x, y, 35, 1) {
                    0 => gaps += 1,
                    value if value == kind(LEAVES, tint) => leaves += 1,
                    _ => panic!("unexpected crown material"),
                }
            }
        }
        assert!(gaps > 300 && leaves > 300);
        c.what = What::Crown { foot: 25, top: 70, lower: None, trunk: Some([0, 62]), tint, edge: 0.0 };
        assert!((1..=62).all(|y| kind_at(&c, 0, y, 35, 1) == kind(WOOD, colour(2, 9))));
    }

    #[test]
    fn a_surveyed_grade_has_quarter_cell_risers_on_both_sides_of_zero() {
        let ground = kind(ASPHALT, grey(5));
        let mut c = Column { g: 3, road_top4: Some(17), ground, kerb: 0,
            what: What::Open, fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY };
        let mut rows = Vec::new();
        grade_rows(&c, 4, 2, 0, &mut rows);
        assert_eq!(rows.len(), 4);
        assert!(rows.iter().all(|r| r.y == 16 && r.kind == ground && r.x0 == 16 && r.x1 == 20));
        c.g = -2;
        c.road_top4 = Some(-5);
        rows.clear();
        grade_rows(&c, 4, 2, -64, &mut rows);
        assert_eq!(rows.len(), 4);
        assert!(rows.iter().all(|r| r.y == -5 && r.kind == 0));
        // A pavement a cell over the ground: its ramp is over its kerb, carved from the kerb's top cell when the grade
        // is under it and laid on it when over.
        c.g = 3;
        c.kerb = 1;
        c.road_top4 = Some(4 * 4 + 1);
        rows.clear();
        grade_rows(&c, 4, 2, 0, &mut rows);
        assert_eq!(rows.len(), 12);
        assert!(rows.iter().all(|r| r.y >= 17 && r.y < 20 && r.kind == 0));
        c.road_top4 = Some(5 * 4 + 2);
        rows.clear();
        grade_rows(&c, 4, 2, 0, &mut rows);
        assert_eq!(rows.len(), 8);
        assert!(rows.iter().all(|r| (r.y == 20 || r.y == 21) && r.kind == ground));
        // A tree's trunk stands in the kerb's top cell: the grade is not carved through it, nor laid over a trunk. A bush
        // standing on the ground's top cell keeps its foot too.
        c.what = What::Crown { foot: 25, top: 70, lower: None, trunk: Some([3, 40]), tint: 0, edge: 0.0 };
        for top4 in [4 * 4 + 2, 5 * 4 + 2] {
            c.road_top4 = Some(top4);
            rows.clear();
            grade_rows(&c, 4, 2, 0, &mut rows);
            assert!(rows.is_empty(), "{top4}: {} rows", rows.len());
        }
        c.kerb = 0;
        c.what = What::Crown { foot: 4, top: 20, lower: None, trunk: None, tint: 0, edge: 0.6 };
        c.road_top4 = Some(3 * 4 + 2);
        rows.clear();
        grade_rows(&c, 4, 2, 0, &mut rows);
        assert!(rows.is_empty(), "a bush's foot: {} rows", rows.len());
    }

    #[test]
    fn a_far_sector_is_made_from_the_coarse_pack_and_a_pack_let_go_is_gone() {
        clear();
        for bytes in [pack(), coarse()] {
            let at = room(bytes.len());
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
            assert!(load() > 0);
        }
        // Near, the fine pack answers; in cells of 12.8 m the coarse one does, though the fine one is held.
        assert_eq!(ground(320, 320), 164);
        PACKS.with_borrow(|p| {
            assert_eq!(column(p, 320, 320, 1).g, 164);
            assert_eq!(column(p, 320, 320, 128).g, 300);
        });
        // The fine pack let go: the coarse one answers near too. Both let go: water, and the world is still the Bay's.
        assert_eq!(drop(0, 0, 10), 1);
        assert_eq!(ground(320, 320), 300);
        assert_eq!(drop(0, 0, 160), 0);
        assert_eq!(ground(320, 320), BED);
        assert!(on());
        clear();
    }

    #[test]
    fn a_pack_is_read_and_bad_bytes_are_not() {
        assert!(read(&pack()).is_some());
        assert!(read(&pack()[..5000]).is_none());
        assert!(read(&[0u8; 64]).is_none());
        let mut wrong = pack();
        // A building that says it has more corners than there are.
        let rows = 64 + 65 * 65 * 2 + 128 * 128 * 4;
        wrong[rows + 4..rows + 8].copy_from_slice(&900i32.to_le_bytes());
        assert!(read(&wrong).is_none());
    }

    /// A pack with one painted wall on the house's first side: `cells` 6 wide, 5 high.
    fn painted(cells: &[u8; 30]) -> Vec<u8> {
        let mut bytes = pack();
        bytes.extend(b"SFPT");
        bytes.extend(1u32.to_le_bytes());
        bytes.extend(0u32.to_le_bytes());
        bytes.extend(40i32.to_le_bytes());
        bytes.extend(6u16.to_le_bytes());
        bytes.extend(5u16.to_le_bytes());
        bytes.extend(cells);
        bytes
    }

    const SHOP_ROW: [i32; 12] = [0, 77, 12, 62, 34, 154, 1, 8, 1911, 2, 110, 1];

    fn sff1(mut bytes: Vec<u8>, rows: &[[i32; 12]]) -> Vec<u8> {
        bytes.extend(b"SFF1");
        bytes.extend((rows.len() as u32).to_le_bytes());
        for word in rows.iter().flatten() {
            bytes.extend(word.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn sff1_optional_after_fixtures_and_paint_survives_cooking() {
        let mut both = pack();
        both.extend(b"SFST");
        both.extend(1u32.to_le_bytes());
        for word in [20i32, 100, 10, 20, 100, 30, 1, WIRE_DARK_KIND] {
            both.extend(word.to_le_bytes());
        }
        both.extend(&painted(&[colour(4, 7); 30])[pack().len()..]);
        let rows = [SHOP_ROW, [0, 77, 62, 98, -1, 158, 5, 0, 1911, 2, 110, 2],
            [3, 77, 0, 200, -1, 140, 0, 0, 1911, 2, 110, 0]];
        for raw in [pack(), painted(&[WHITE; 30]), both] {
            let mut plain = vec![];
            write_bayc(&read_bay1(&raw, true).unwrap(), &mut plain);
            let local = sff1(raw.clone(), &rows);
            ROOM.with_borrow_mut(|r| *r = local);
            let len = cook(true);
            assert!(len > 0, "cook rejected local L0");
            let cooked = COOKED.with_borrow(Clone::clone);
            assert_eq!(cooked, sff1(plain.clone(), &rows));
            let mut replay = vec![];
            let p = read(&cooked).unwrap();
            write_bayc(&p, &mut replay);
            assert_eq!(replay, cooked);
            reuse_packs(true);
            recycle_pack(p);
            write_bayc(&read(&plain).unwrap(), &mut replay);
            reuse_packs(false);
            assert_eq!(replay, plain, "segments leaked from a recycled tile");
            assert!(read(&sff1(raw, &[])).is_none(), "empty trial uses no trailer");
        }
    }

    #[test]
    fn sff1_rejects_bad_rows_and_trailing_bytes_raw_and_cooked() {
        let mut cooked = vec![];
        write_bayc(&read(&pack()).unwrap(), &mut cooked);
        for bytes in [pack(), cooked] {
            let mut good = sff1(bytes.clone(), &[SHOP_ROW]);
            assert!(read(&good).is_some());
            for end in bytes.len()+1..good.len() {
                assert!(read(&good[..end]).is_none(), "partial trailer {end}");
            }
            good.push(0);
            assert!(read(&good).is_none());
            good[bytes.len()+4..bytes.len()+8].copy_from_slice(&u32::MAX.to_le_bytes());
            assert!(read(&good).is_none());
            for (at, val) in [(0,-1),(0,4),(1,0),(2,-1),(3,12),(3,201),(4,-2),(4,11),(4,62),
                              (5,i32::MIN),(6,6),(7,23),(8,-1),(9,6),(10,i32::MAX),(11,3)] {
                let mut bad = SHOP_ROW;
                bad[at] = val;
                assert!(read(&sff1(bytes.clone(), &[bad])).is_none(), "{bad:?}");
            }
            for bad in [SHOP_ROW, [0,77,61,70,67,150,1,1,1911,2,110,1],
                        [0,77,1,5,-1,150,0,0,1911,2,110,1], [1,78,0,20,-1,150,0,0,1911,2,110,1]] {
                assert!(read(&sff1(bytes.clone(), &[SHOP_ROW, bad])).is_none(), "{bad:?}");
            }
        }
        let mut coarse = pack();
        coarse[16..20].copy_from_slice(&20i32.to_le_bytes());
        assert!(read(&sff1(coarse, &[SHOP_ROW])).is_none());
    }

    #[test]
    fn photographs_give_a_house_one_wall_colour_not_a_mosaic() {
        style(false);
        let (cream, sky, window) = (colour(4, 7), colour(16, 1), colour(16, 6));
        // Mostly cream, windows dark, a few cells of whatever stood before the wall: the house is cream throughout.
        let mut cells = [cream; 30];
        cells[..3].copy_from_slice(&[window; 3]);
        cells[3..6].copy_from_slice(&[sky, colour(8, 2), 0]);
        let p = read(&painted(&cells)).unwrap();
        assert_eq!(p.buildings[0].wall, kind(PLASTER, cream));
        // Cells that do not agree (under three in ten of the light ones on any colour) say nothing.
        let mosaic: [u8; 30] = std::array::from_fn(|i| colour(i as u8 % 24, [0, 1, 2, 3, 7][i / 6]));
        assert_eq!(read(&painted(&mosaic)).unwrap().buildings[0].wall, kind(PLASTER, WHITE));
        // White, or dark cells alone (windows, shade), say nothing either.
        let mut white = [WHITE; 30];
        white[..6].copy_from_slice(&[cream; 6]);
        assert_eq!(painted_colour([&white[..]].into_iter()), None);
        assert_eq!(painted_colour([&cells[..]].into_iter()), Some(cream));
        assert_eq!(read(&painted(&[window; 30])).unwrap().buildings[0].wall, kind(PLASTER, WHITE));
        let bytes = painted(&cells);
        assert!(read(&bytes[..bytes.len() - 1]).is_none());
    }

    #[test]
    fn photographs_as_evidence_name_the_wall_and_the_glass_and_an_unmarked_row_reads_as_before() {
        style(false);
        let cream = colour(4, 7);
        let cells = [cream; 30];
        // The trim's kind is the row's fourth number; the 16 bits over it are the evidence.
        let trim_at = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 12;
        let with = |bits: u32| {
            let mut bytes = painted(&cells);
            let trim = kind(PLASTER, grey(3)) as u32 | bits << 16;
            bytes[trim_at..trim_at + 4].copy_from_slice(&trim.to_le_bytes());
            read(&bytes).unwrap()
        };
        // No evidence: the paint's majority stands, as it did, and the windows keep their rule.
        let plain = read(&painted(&cells)).unwrap();
        assert_eq!((plain.buildings[0].wall, plain.buildings[0].trim, plain.buildings[0].glass), (kind(PLASTER, cream), kind(PLASTER, grey(3)), None));
        assert_eq!(with(0).buildings[0].wall, plain.buildings[0].wall);
        // A measured wall is the row's own kind (the bake wrote the photographs' colour there), over the paint's.
        let measured = with(1);
        assert_eq!((measured.buildings[0].wall, measured.buildings[0].trim), (kind(PLASTER, WHITE), kind(PLASTER, grey(3))));
        // A measured glass share of 0.35 makes the upper windows that share of the bay's wall (the pack's house: a
        // storey of 32 cells and a bay of 30); none at all keeps the rule's, and the pier never goes under 0.3 m.
        let glassy = with(1 << 8 | 35 << 1);
        let b = &glassy.buildings[0];
        assert_eq!(b.glass, Some(0.35));
        assert!((measured_half(b, 8, b.storey - 5).unwrap() - 0.35 * 30.0 * 32.0 / 38.0).abs() < 1e-4);
        assert_eq!(measured_half(&plain.buildings[0], 8, 27), None);
        assert_eq!(measured_half(&with(1 << 8 | 100 << 1).buildings[0], 8, 27), Some(12.0));
    }

    #[test]
    fn an_unsurveyed_eave_is_the_middle_of_five_readings_not_one_spike() {
        let mut p = read(&pack()).unwrap();
        // The house's roof is 260 throughout; one reading of it 0.4 m in from its north side stands at 300.
        assert_eq!(p.top(300, 204), Some(260));
        p.top[40 * 128 + 60] = 300;
        assert_eq!(p.top(300, 204), Some(300));
        assert_eq!(p.eave_near([300.0, 200.0], [0.0, 1.0]), Some(260));
    }

    #[test]
    fn short_edges_between_corniced_bays_carry_the_cornice() {
        // A front of three bays, 1.2 m each, joined by 0.4 m edges the bake gave no detail; and a 0.4 m edge turning
        // the corner onto a side with no cornice keeps none.
        let corniced = |eave: i32| 3 | 2 << 24 | 128 | eave << 8;
        let mut ring = [[0, 0, corniced(300)], [12, 0, 0], [16, 0, corniced(320)], [28, 0, 0], [32, 0, corniced(300)],
            [44, 0, 0], [48, 0, 1], [48, 40, 1], [0, 40, 4 | 1]];
        join_cornices(&mut ring);
        for i in [1, 3] {
            assert_eq!(ring[i][2] & (3 | 2 << 24 | 128), 3 | 2 << 24 | 128, "edge {i}");
        }
        assert_eq!(ring[1][2] >> 8 & 0xffff, 310);
        assert_eq!(ring[5][2], 0);
        assert_eq!(ring[8][2], 4 | 1);
    }

    #[test]
    fn a_street_fixture_spans_its_cells_and_rejects_a_truncated_record() {
        let mut bytes = pack();
        bytes.extend(b"SFST");
        bytes.extend(1u32.to_le_bytes());
        for n in [120, 180, 120, 120, 265, 120, 12, kind(STEEL, OWN) as i32] {
            bytes.extend(n.to_le_bytes());
        }
        let p = read(&bytes).unwrap();
        assert!(p.fixture_spans(120,120,1).iter().any(|s| s.low <= 180 && s.high >= 265 && s.rod[7] == kind(STEEL,OWN) as i32));
        assert!(p.fixture_spans(125,120,1).is_empty());
        assert!(p.highs.iter().copied().max().unwrap() >= 265);
        bytes.pop();
        assert!(read(&bytes).is_none());
    }

    #[test]
    fn a_cable_occupies_only_the_subcells_its_radius_reaches() {
        let span = FixtureSpan { low: 31, high: 33, rod: [10,32,20, 30,32,20, 3, STEEL as i32] };
        let mut runs = Vec::new();
        span.cable_rows(15,20,0,&mut runs);
        let count: i32 = runs.iter().map(|r| r.x1-r.x0).sum();
        assert!(count > 0 && count < 64);
        assert!(runs.iter().all(|r| r.z == 80 && (127..=128).contains(&r.y)));
        runs.clear();
        span.cable_rows(15,22,0,&mut runs);
        assert!(runs.is_empty());
    }

    #[test]
    fn the_ground_follows_the_samples_and_what_no_pack_holds_is_water() {
        with_pack(|| {
            assert!(on());
            assert_eq!(ground(0, 0), 100);
            assert_eq!(ground(100, 300), 120);
            assert_eq!(ground(105, 300), 121);
            assert_eq!(ground(-50, 0), BED);
            assert_eq!(ground(5000, 5000), BED);
        });
        assert!(!on());
    }

    #[test]
    fn a_house_stands_where_its_outline_is_with_a_roof_and_windows() {
        with_pack(|| {
            // On its roof inside, on the ground outside; the pavement is a kerb over the road.
            assert_eq!(footing(300, 300).0, 261);
            assert_eq!(footing(100, 50).0, ground(100, 50) + 1);
            assert_eq!(footing(100, 120).0, ground(100, 120) + 2);
            let mut s = Scratch::new();
            let mut kinds = std::collections::HashMap::new();
            for sy in 1..5 {
                for (sx, sz) in [(3, 3), (4, 3), (3, 4), (4, 4), (5, 5), (6, 6), (3, 2), (2, 3)] {
                    s.start(sx, sy, sz, 0);
                    make(&mut s);
                    for &c in &s.cells {
                        *kinds.entry(material(c)).or_insert(0) += 1;
                    }
                }
            }
            for m in [PLASTER, GLASS, ROOFING, CONCRETE] {
                assert!(kinds.get(&m).copied().unwrap_or(0) > 50, "material {m}: {kinds:?}");
            }
            // Every sector with something in it is within the span, at every coarseness.
            for lod in 0..6 {
                let size = 64 << lod;
                for sx in -1..=640 / size {
                    for sz in -1..=640 / size {
                        let (lo, hi) = span(sx, sz, lod);
                        for sy in [lo - 1, hi + 1] {
                            s.start(sx, sy, sz, lod);
                            make(&mut s);
                            let full = s.cells.iter().filter(|&&c| c != 0).count();
                            assert!(if sy < lo { full == s.cells.len() } else { full == 0 }, "lod {lod} sector {sx} {sy} {sz}: {full} cells, span {lo} to {hi}");
                        }
                    }
                }
            }
        });
    }

    #[test]
    fn road_trunks_floating_canopy_and_road_stop_signs_are_cleaned() {
        let mut bytes = Vec::new();
        let (gw, tw) = (5i32, 32i32);
        // Header: 64 bytes; gstep=80, gw=5 (320 cells), tstep=10, tw=32 (320 cells), 0 buildings, 0 verts, 1 trunk on road
        let head = [0x3159_4142i32, 1, 0, 0, 80, gw, 0, 0, 10, tw, 0, 0, 0, 0, 1, 0];
        for w in head { bytes.extend(w.to_le_bytes()); }
        for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
        let mut top = vec![100i16; (tw * tw) as usize];
        let mut cls = vec![ROAD; (tw * tw) as usize];
        // Right half (x >= 160) is pavement; left half (x < 160) is road.
        for j in 0..tw {
            for i in 16..tw { cls[(j * tw + i) as usize] = PAVEMENT; }
        }
        // Put floating canopy (tall=60, no trunk nearby) on pavement at (280, 280), and a trunk on road at (100, 100).
        cls[(28 * tw + 28) as usize] = PAVEMENT | CANOPY;
        top[(28 * tw + 28) as usize] = 160;
        cls[(10 * tw + 10) as usize] = ROAD | CANOPY;
        top[(10 * tw + 10) as usize] = 220;
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![0u8; (tw * tw) as usize]);
        // 1 trunk standing on road at (100, 100)
        for v in [100i32, 100, 220, 2] { bytes.extend(v.to_le_bytes()); }
        // SFST: 1 stop sign post + 1 octagon bar standing on road at (140, 140), 2 m from pavement at x=160
        bytes.extend(b"SFST");
        bytes.extend(2u32.to_le_bytes());
        for v in [140i32, 100, 140, 140, 127, 140, 5, kind(STEEL, grey(9)) as i32] { bytes.extend(v.to_le_bytes()); }
        for v in [136i32, 124, 140, 144, 124, 140, 5, kind(STEEL, colour(0, 4)) as i32] { bytes.extend(v.to_le_bytes()); }

        let pack = read(&bytes).expect("valid pack");
        // Road trunk was not added to stems.
        assert!(pack.stems.is_empty(), "road trunk should be skipped");
        // Stop sign moved off ROAD onto PAVEMENT (x >= 160).
        assert_eq!(pack.fixtures.len(), 2);
        assert!(pack.fixtures[0][0] >= 160 && pack.surface(pack.fixtures[0][0], pack.fixtures[0][2]).0 & 7 == PAVEMENT);
        assert_eq!((pack.fixtures[1][0] + pack.fixtures[1][3]) / 2, pack.fixtures[0][0]);
        // Trunkless tall floating canopy at (285, 285) becomes Open.
        let packs = [pack];
        let c = column(&packs, 285, 285, 1);
        assert!(matches!(c.what, What::Open), "trunkless tall canopy should not float");
    }

    #[test]
    fn faceted_bays_get_windows_without_double_bays_or_floating_cornices() {
        style(false);
        // An 8-vertex house with a surveyed 3-sided bay front whose angled facets were left unmarked by erosion.
        let mut ring = [
            [0, 0, 3], [20, 0, 0], [32, -8, 0], [44, 0, 0], [64, 0, 3],
            [64, 80, 1], [0, 80, 1], [0, 40, 4 | 1],
        ];
        propagate_fronts(&mut ring);
        assert!(ring[1][2] & 3 == 3 && ring[2][2] & 3 == 3 && ring[3][2] & 3 == 3, "bay facets inherit street facing");
        assert!(ring_has_surveyed_bays(&ring), "surveyed bay geometry detected to prevent double bay extrusion");
        // An outer ring with zero open faces gets its longest edge opened so no house is a blind concrete box.
        let mut blind = [[0, 0, 0], [50, 0, 0], [50, 30, 0], [0, 30, 4]];
        propagate_fronts(&mut blind);
        assert!(blind[0][2] & 1 != 0 && blind[2][2] & 1 != 0, "blind building opens longest walls");
        // Narrow 1.4 m street-facing bay facet centers a real glass sash window (mullion at centre, glass on either pane).
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, grey(2)), glass: None,
            storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 1, base: 100,
            has_surveyed_bays: true, guessed_wall: false, eave_med: 180, low: [0, 0], high: [100, 100],
        };
        let p_pane = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 5.0, round: 23.0, long: 14.0, looks: 3, side: 1, on: [5.0, 0.0] };
        assert_eq!(material(front(&b, &p_pane, 48, 96, 48, 1.5, 1, false)), GLASS);
        let p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 7.0, round: 25.0, long: 14.0, looks: 3, side: 1, on: [7.0, 0.0] };
        assert_eq!(front(&b, &p, 48, 96, 48, 1.5, 1, false), b.trim);
        // Stepped/pitched What::By suppresses protruding 40 cm white cornice slabs that would float mid-wall.
        let p_by = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 3.0, along: 10.0, round: 10.0, long: 20.0, looks: 3 | (2 << 24), side: 1, on: [10.0, 0.0] };
        let c_stepped = Column {
            g: 100, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 0,
            what: What::By(&b, p_by, 140, true, None), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
        };
        assert_eq!(kind_at(&c_stepped, 10, 141, -3, 1), 0, "stepped roof must not float cornice mid-wall");
        // Living green roofs and glass roofs render as GRASS / GLASS rather than grey ROOFING shingles.
        let c_green = Column {
            g: 100, road_top4: None, ground: kind(GRASS, OWN), kerb: 0,
            what: What::In(&b, p, 180, colour(8, 5), false, 180, i32::MAX, 1e9, false), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
        };
        assert_eq!(material(kind_at(&c_green, 10, 180, 10, 1)), GRASS);
        // 2-story Outer Sunset house (5.9 m tall, storey 34): floor 1 must get real GLASS windows below its cornice,
        // never an orphan white sill on a blank wall (#60).
        let sunset = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(6, 7)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 34, module: 30, home: true, special: 0, ground_floor: 0, seed: 2, base: 585,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 643, low: [0, 0], high: [100, 100],
        };
        let p_sun = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 22.0, round: 22.0, long: 48.0, looks: 3, side: 1, on: [22.0, 0.0] };
        let glass_cells = (34..58).filter(|&up| material(front(&sunset, &p_sun, up, 58, up, 1.5, 1, false)) == GLASS).count();
        assert!(glass_cells >= 8, "2-story 5.8 m house floor 1 should have real windows, got {glass_cells}");
        // Stepped-back 2nd-floor wall behind a lower wing (probe.far = 18.0 >= 3.0) still gets windows on floor >= 1!
        let p_setback = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 18.0, along: 22.0, round: 22.0, long: 48.0, looks: 3, side: 1, on: [22.0, 0.0] };
        let c_setback = Column {
            g: 585, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 0,
            what: What::In(&sunset, p_setback, 643, 0, false, 643, 611, 1.6, false), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
        };
        let setback_glass = (619..643).filter(|&y| material(kind_at(&c_setback, 22, y, 18, 1)) == GLASS).count();
        assert!(setback_glass >= 8, "stepped-back 2nd floor behind wing should have windows, got {setback_glass}");
    }

    #[test]
    fn collapsed_front_lidar_and_garage_overlap_are_repaired() {
        // Reproduces the exact Outer Sunset fault (owner feedback on IMG_6768.png, #60):
        // (1) Front 1.0 m of building footprint has ground-level lidar dropouts (base+6) while interior is base+56..68,
        // (2) Single-cell +3.0 m rooftop spike, (3) Sloped roof rising from eave+0 to eave+14, (4) Garage+entry front.
        let mut bytes = Vec::new();
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        for v in [0x31594142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        // Building spans x=60..180, z=60..140 (base=100, storey=32); west front at x=60 faces street.
        for j in 12..28 {
            for i in 12..36 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                if i < 14 {
                    // Front 1.0 m lidar dropout: ground-level returns (base + 6) that collapsed the front wall to 2.2 m!
                    top[k] = 106;
                } else {
                    // Sloped hip roof rising cleanly from 154 at front to 168 at ridge.
                    top[k] = (154 + ((i - 14) * 4).min(14)) as i16;
                }
            }
        }
        // Single-cell rooftop antenna/vent spike (+3.0 m above surrounding roof).
        top[(20 * tw + 24) as usize] = 198;
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![grey(9); (tw * tw) as usize]);
        // Building record: first=0, count=4, wall=cream plaster, trim=white, storey=32, mod=28, home=1, base=100
        let style = 32 | (28 << 8) | (1 << 16);
        for v in [0i32, 4, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, style, 100] {
            bytes.extend(v.to_le_bytes());
        }
        // 4 corners: west front (60,140)->(60,60) has street + garage + entry + cornice (0xf << 24), NO eave bit!
        let front_looks: i32 = 3 | (0xf << 24);
        for [x, z, l] in [[60i32, 140, front_looks], [60, 60, 1], [180, 60, 1], [180, 140, 4 | 1]] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }
        let pack = read(&bytes).expect("valid pack");
        let packs = [pack];
        // 1. Collapsed front 1.0 m wall is restored up to the real ~5.4 m eave, never left as a 2.2 m stub!
        let c_front = column(&packs, 62, 100, 1);
        match c_front.what {
            What::In(_, _, roof, _, _, _, _, _, _) => assert!(roof >= 150, "front wall collapsed to {roof}"),
            _ => panic!("expected What::In at front wall"),
        }
        // 2. Single-cell +3.0 m rooftop spike at (122, 102) is denoised down to the roof plane (~168).
        assert!(packs[0].top(122, 102).unwrap() <= 172, "rooftop spike survived: {:?}", packs[0].top(122, 102));
        // 3. Interior sloped roof voxels above the eave render as ROOFING, never flashing bright stucco risers!
        let c_slope = column(&packs, 92, 100, 1);
        assert_eq!(material(kind_at(&c_slope, 92, 158, 100, 1)), ROOFING, "sloped roof step flashed wall stucco");
        // 4. Garage header (over_ground = 23..30) directly above the garage door must NEVER cut a Floor-0 glass window!
        let p_gar = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 52.0, round: 52.0, long: 80.0, looks: front_looks, side: 0, on: [60.0, 88.0] };
        let b0 = &packs[0].buildings[0];
        let clipped_glass = (23..31).filter(|&y| material(front(b0, &p_gar, y, 56, y, 1.5, 1, false)) == GLASS).count();
        assert_eq!(clipped_glass, 0, "window clipped straight into top of garage door ({clipped_glass} cells)");
    }

    #[test]
    fn residential_roof_end_corner_fins_are_flattened() {
        // Reproduces the 36th Ave corner fin artifact (#60): a residential front corner beside a side lightwell has a
        // ground-level dropout next to a 5.2 m front eave while the rear roof is 6.6 m, plus a 1-sample corner spike.
        let mut bytes = Vec::new();
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        for v in [0x31594142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 6, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        // L-shaped front corner: x=60..160, z=60..120 plus a narrow front corner stub x=60..70, z=120..125 (alley behind x=70..160)
        for j in 12..25 {
            for i in 12..32 {
                if j == 24 && i >= 14 { continue; }
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                top[k] = if i < 16 { 152 } else { 166 };
            }
        }
        // Front-right corner dropout (104) + adjacent 1-sample perimeter fin (168) sticking +1.6 m above the 152 eave.
        top[(24 * tw + 12) as usize] = 104;
        top[(24 * tw + 13) as usize] = 168;
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![grey(9); (tw * tw) as usize]);
        let style = 32 | (28 << 8) | (1 << 16);
        for v in [0i32, 6, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, style, 100] {
            bytes.extend(v.to_le_bytes());
        }
        for [x, z, l] in [
            [60i32, 125, 3], [60, 60, 1], [160, 60, 1], [160, 120, 1], [70, 120, 1], [70, 125, 4 | 1],
        ] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }
        let pack = read(&bytes).expect("valid pack");
        let corner_drop = pack.top(62, 122).expect("repaired corner");
        let corner_fin = pack.top(67, 122).expect("flattened fin");
        assert!(corner_drop <= 156, "corner dropout jumped to rear roof height: {corner_drop}");
        assert!(corner_fin <= 156, "1-sample perimeter roof-end fin survived: {corner_fin}");

        // A valid baked two-storey eave (160) behind a shallow 0.6 m lower bay shelf (137, rising to 160 at 1.2 m in)
        // must keep its 160 eave and never collapse to the 137 shelf.
        let mut bytes2 = Vec::new();
        for v in [0x31594142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
            bytes2.extend(v.to_le_bytes());
        }
        bytes2.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        let mut top2 = vec![NONE; (tw * tw) as usize];
        let mut cls2 = vec![PAVEMENT; (tw * tw) as usize];
        for j in 12..24 {
            for i in 12..28 {
                let k = (j * tw + i) as usize;
                cls2[k] = BUILT | PAVEMENT;
                top2[k] = if i < 14 { 137 } else { 160 };
            }
        }
        for t in top2 { bytes2.extend(t.to_le_bytes()); }
        bytes2.extend(&cls2);
        bytes2.extend(vec![grey(9); (tw * tw) as usize]);
        for v in [0i32, 4, kind(PLASTER, colour(6, 7)) as i32, kind(PLASTER, WHITE) as i32, style, 100] {
            bytes2.extend(v.to_le_bytes());
        }
        let baked_160: i32 = 3 | 128 | (160 << 8) | (15 << 24);
        for [x, z, l] in [[60i32, 120, baked_160], [60, 60, 1], [140, 60, 1], [140, 120, 4 | 1]] {
            for v in [x, z, l] { bytes2.extend(v.to_le_bytes()); }
        }
        let pack2 = read(&bytes2).expect("valid pack2");
        let kept_eave = (pack2.verts[0][2] >> 8) as i16 as i32;
        assert_eq!(kept_eave, 160, "shallow 0.6 m bay shelf collapsed valid 2-storey eave to {kept_eave}");
    }

    #[test]
    fn road_standing_lamps_hydrants_and_poles_are_snapped_or_dropped_cleanly() {
        let mut bytes = Vec::new();
        let (gw, tw) = (5i32, 32i32);
        // Header: gstep=80, gw=5 (320 cells), tstep=10, tw=32 (320 cells), 1 building, 4 verts, 0 trunks
        let head = [0x3159_4142i32, 1, 0, 0, 80, gw, 0, 0, 10, tw, 0, 0, 1, 4, 0, 0];
        for w in head { bytes.extend(w.to_le_bytes()); }
        for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
        let top = vec![100i16; (tw * tw) as usize];
        // x < 220 is ROAD; x >= 220 is PAVEMENT (except z < 80, x >= 220 is GRASS_HERE for park road test).
        let mut cls = vec![ROAD; (tw * tw) as usize];
        for j in 0..tw {
            for i in 22..tw {
                cls[(j * tw + i) as usize] = if j < 8 { GRASS_HERE } else { PAVEMENT };
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![0u8; (tw * tw) as usize]);
        // Building sitting on pavement at x in [220, 290], z in [250, 310]: fixtures must not snap inside it.
        for w in [0i32, 4, kind(BRICK, OWN) as i32, kind(CONCRETE, OWN) as i32, 30, 100] {
            bytes.extend(w.to_le_bytes());
        }
        for v in [[220i32, 250, 3], [290, 250, 3], [290, 310, 3], [220, 310, 7]] {
            for w in v { bytes.extend(w.to_le_bytes()); }
        }

        let steel = kind(STEEL, grey(9)) as i32;
        let dark = kind(STEEL, grey(14)) as i32;
        let wood = kind(WOOD, colour(3, 0)) as i32;
        let white = kind(CONCRETE, grey(1)) as i32;
        let lamp = kind(LAMP, colour(3, 0)) as i32;

        let fixtures: Vec<[i32; 8]> = vec![
            // 1. Road-standing lamp at (185, 100, 140), 3.5 m west of pavement -> snaps to x >= 220, arm aims west (-x).
            [185, 100, 140, 185, 183, 140, 12, steel],
            [185, 179, 140, 198, 185, 140, 5, steel],  // originally aimed east (into sidewalk!)
            [198, 185, 140, 203, 185, 140, 12, lamp],
            // 2. Mid-intersection lamp at (50, 100, 140), 17 m from pavement -> mast, arm, head all dropped.
            [50, 100, 140, 50, 183, 140, 12, steel],
            [50, 179, 140, 50, 185, 153, 5, steel],
            [50, 185, 153, 50, 185, 158, 12, lamp],
            // 3. Existing sidewalk lamp at (224, 100, 200) + duplicate road lamp at (195, 100, 200) -> road one dropped.
            [224, 100, 200, 224, 183, 200, 12, steel],
            [224, 179, 200, 211, 185, 200, 5, steel],
            [211, 185, 200, 206, 185, 200, 12, lamp],
            [195, 100, 200, 195, 183, 200, 12, steel],
            [195, 179, 200, 182, 185, 200, 5, steel],
            [182, 185, 200, 177, 185, 200, 12, lamp],
            // 4. Fire hydrant on road at (200, 100, 100) -> body, nozzles, cap all snap to pavement.
            [200, 100, 100, 200, 107, 100, 15, white],
            [198, 104, 100, 202, 104, 100, 10, white],
            [200, 107, 100, 200, 108, 100, 12, white],
            // 5. Utility pole on road at (205, 100, 170) -> mast + crossarm snap to pavement.
            [205, 100, 170, 205, 196, 170, 16, wood],
            [205, 188, 162, 205, 188, 178, 8, wood],
            // 6. Sensed pole on road at (205, 100, 225) + span wire -> pole snaps & wire endpoint follows it.
            [205, 100, 225, 205, 190, 225, 14, wood],
            [205, 186, 225, 260, 180, 225, 3, dark],
            // 7. Park-road lamp at (200, 100, 40), 2 m west of GRASS_HERE -> snaps onto GRASS_HERE.
            [200, 100, 40, 200, 183, 40, 12, steel],
            [200, 179, 40, 213, 185, 40, 5, steel],
            [213, 185, 40, 218, 185, 40, 12, lamp],
            // 8. Road lamp right beside the building wall at (205, 100, 280) -> must NOT snap inside building [220..290, 250..310].
            [205, 100, 280, 205, 183, 280, 12, steel],
            [205, 179, 280, 192, 185, 280, 5, steel],
            [192, 185, 280, 187, 185, 280, 12, lamp],
        ];
        bytes.extend(b"SFST");
        bytes.extend((fixtures.len() as u32).to_le_bytes());
        for f in &fixtures {
            for w in f { bytes.extend(w.to_le_bytes()); }
        }

        let pack = read(&bytes).expect("valid pack");
        // No standing vertical mast/body may remain on ROAD or inside the building.
        let masts: Vec<_> = pack.fixtures.iter()
            .filter(|r| r[0] == r[3] && r[2] == r[5] && (r[4] - r[1]) >= 6)
            .collect();
        for m in &masts {
            assert_ne!(pack.surface(m[0], m[2]).0 & 7, ROAD, "fixture mast stayed on ROAD: {m:?}");
            assert!(!pack.in_building(m[0], m[2], 0.0), "fixture mast snapped into building: {m:?}");
        }
        // Kept street lamps: #1 (snapped to pavement), #3a (already on pavement), #7 (snapped to grass).
        // Dropped: #2 (mid-road), #3b (duplicate), #8 (blocked by building within 4 m).
        // Wait: #8 at (205, 280) is 3.5 m north of z=246 pavement outside the building, so check count is 3 or 4 and none inside building.
        let lamp_masts: Vec<_> = masts.iter().filter(|r| r[6] == 12 && r[4] - r[1] == 83).copied().collect();
        assert!(lamp_masts.len() >= 3 && lamp_masts.len() <= 4, "unexpected lamp mast count: {lamp_masts:?}");
        // Every luminaire head must correspond to a kept lamp mast (zero orphaned floating lamp heads).
        let lamp_heads: Vec<_> = pack.fixtures.iter().filter(|r| r[6] == 12 && material(r[7] as Kind) == LAMP).collect();
        assert_eq!(lamp_heads.len(), lamp_masts.len(), "lamp head/mast mismatch: heads={lamp_heads:?} masts={lamp_masts:?}");
        // Lamp #1 snapped to pavement near z=140 and its arm now points west (-x) back over the road.
        let l1 = lamp_masts.iter().find(|r| (r[2] - 140).abs() <= 4).expect("lamp #1 snapped");
        assert!(l1[0] >= 220);
        let a1 = pack.fixtures.iter().find(|r| r[6] == 5 && r[0] == l1[0] && r[1] == l1[1] + 79 && r[2] == l1[2]).expect("lamp #1 arm");
        assert!(a1[3] < a1[0], "snapped lamp arm should reach west over carriageway: {a1:?}");
        // Hydrant #4: all 3 segments moved off ROAD onto pavement.
        let h4 = masts.iter().find(|r| r[6] == 15).expect("hydrant #4 snapped");
        assert!(h4[0] >= 220);
        assert!(pack.fixtures.iter().any(|r| r[6] == 10 && (r[0] + r[3]) / 2 == h4[0] && r[2] == h4[2]));
        assert!(pack.fixtures.iter().any(|r| r[6] == 12 && r[0] == h4[0] && r[2] == h4[2] && r[4] - r[1] == 1));
        // Utility pole #5: mast + crossarm moved off ROAD onto pavement.
        let p5 = masts.iter().find(|r| r[6] == 16).expect("pole #5 snapped");
        assert!(p5[0] >= 220);
        assert!(pack.fixtures.iter().any(|r| r[6] == 8 && ((r[0] + r[3]) / 2 - p5[0]).abs() <= 1 && ((r[2] + r[5]) / 2 - p5[2]).abs() <= 1));
        // Sensed pole #6: mast moved off ROAD and span wire endpoint followed it.
        let s6 = masts.iter().find(|r| r[6] == 14).expect("sensed pole #6 snapped");
        assert!(s6[0] >= 220);
        assert!(pack.fixtures.iter().any(|r| r[6] == 3 && r[0] == s6[0] && r[1] == s6[4] - 4 && r[2] == s6[2]));
    }

    #[test]
    fn the_far_bay_is_sea_not_its_bed() {
        // Open water (no tile: the Bay's bed, 3 m down) at every coarseness: the cell just under the sea's top is
        // empty, so the page's sea plane is met first, and the bed is a cell under it. (From 6.4 m cells on, the cell
        // under zero was the bed's sand up to the sea's level: a flat beige band over the far Bay, #710.)
        clear();
        for k in 1..=8u32 {
            let mut s = Scratch::new();
            s.start(0, -1, 0, k);
            make(&mut s);
            for (cx, cz) in [(0usize, 0usize), (17, 40), (63, 63)] {
                assert_eq!(s.cells[at(cx, 63, cz)], 0, "the cell under the sea's top at lod {k} is the sea's");
                if k >= 5 { assert_ne!(s.cells[at(cx, 62, cz)], 0, "the bed is a cell under it at lod {k}"); }
            }
        }
        assert_eq!(under_the_sea(BED, 1), BED, "the finest cells keep the bed where it is");
        assert_eq!(under_the_sea(40, 64), 40, "land keeps its ground");
    }

    #[test]
    fn fast_column_queries_and_cached_make_match_reference() {
        with_pack(|| {
            let mut s = Scratch::new();
            // Build sectors across sy = 1..5 in one column (exercising SECTOR_COLS reuse) and compare
            // every cell against kind_single, solid_single, and under.
            let (sx, sz) = (4, 4);
            let mut cached = Vec::new();
            for sy in 1..5 {
                s.start(sx, sy, sz, 0);
                make(&mut s);
                cached.push(s.cells.clone());
            }
            // Invalidate SECTOR_COLS by bumping epoch and rebuild each sy fresh.
            PACK_GEN.with(|g| g.set(g.get().wrapping_add(1)));
            for (idx, sy) in (1..5).enumerate() {
                PACK_GEN.with(|g| g.set(g.get().wrapping_add(1)));
                s.start(sx, sy, sz, 0);
                make(&mut s);
                assert_eq!(s.cells, cached[idx], "cached make drifted at sy={sy}");
                // Spot-check kind_single / solid_single across the sector (building wall, windows, roof, open road).
                let x0 = sx * 64;
                let y0 = sy * 64;
                let z0 = sz * 64;
                for lz in (0..64).step_by(7) {
                    for lx in (0..64).step_by(7) {
                        for ly in (0..64).step_by(5) {
                            let expected = s.cells[(lx + 64 * (lz + 64 * ly)) as usize];
                            let got = kind_single(x0 + lx, y0 + ly, z0 + lz);
                            assert_eq!(got, expected, "kind_single mismatch at ({},{},{})", x0 + lx, y0 + ly, z0 + lz);
                            assert_eq!(solid_single(x0 + lx, y0 + ly, z0 + lz), expected != 0);
                        }
                    }
                }
            }
            // Verify under(x, y, z, 40) matches a downward scan of kind_single across road, pavement, and roof.
            for (x, z, y) in [(100, 50, 130), (100, 120, 130), (300, 300, 290), (300, 300, 200), (100, 50, 105)] {
                let mut expected = i32::MIN;
                for at in ((y - 39)..=y).rev() {
                    if kind_single(x, at, z) != 0 {
                        expected = at + 1;
                        break;
                    }
                }
                assert_eq!(under(x, y, z, 40), expected, "under mismatch at ({x},{y},{z})");
            }
        });
    }

    #[test]
    fn rooftop_narrow_pillars_are_despiked_in_fine_and_coarse_packs() {
        // L0 (tstep=5, 0.5 m samples): a flat roof at 150 with a 2.0 m x 1.5 m (4x3) light-pole pillar at 220,
        // a 1.5 m parapet at 165, a 4 m x 4 m (8x8) real penthouse at 200, and a tree canopy spike at 240.
        let (gw, tw) = (5i32, 32i32);
        let mut b0 = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 160, 40, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0] { b0.extend(w.to_le_bytes()); }
        for _ in 0..(gw * gw) { b0.extend(20i16.to_le_bytes()); }
        let mut top0 = vec![150i16; (tw * tw) as usize];
        let mut cls0 = vec![YARD; (tw * tw) as usize];
        for j in 6..9 { for i in 6..10 { top0[(j * tw + i) as usize] = 220; } } // 2.0 m x 1.5 m pillar
        for i in 4..20 { top0[(12 * tw + i) as usize] = 165; } // 1.5 m parapet
        for j in 18..26 { for i in 18..26 { top0[(j * tw + i) as usize] = 200; } } // 4 m x 4 m penthouse
        top0[(3 * tw + 27) as usize] = 240;
        cls0[(3 * tw + 27) as usize] = YARD | CANOPY; // tree crown must stay untouched
        for t in &top0 { b0.extend(t.to_le_bytes()); }
        b0.extend(&cls0);
        b0.extend(vec![0u8; (tw * tw) as usize]);
        let p0 = read(&b0).expect("valid L0 pack");
        for j in 6..9 {
            for i in 6..10 {
                assert_eq!(p0.top[(j * tw + i) as usize], 150, "L0 pillar at ({i},{j}) should be removed");
            }
        }
        assert_eq!(p0.top[(12 * tw + 10) as usize], 165, "1.5 m parapet must stay");
        assert_eq!(p0.top[(21 * tw + 21) as usize], 200, "4 m x 4 m penthouse must stay");
        assert_eq!(p0.top[(3 * tw + 27) as usize], 240, "canopy spike must stay");

        // L1 (tstep=20, 2.0 m samples): flat BUILT roof at 150 with a 1-cell spike (220), a 2-cell straddling
        // spike (216), and a 2x5 (4 m x 10 m) taller rowhouse (220).
        let mut b1 = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 640, 160, gw, 0, 0, 20, tw, 0, 0, 0, 0, 0, 0] { b1.extend(w.to_le_bytes()); }
        for _ in 0..(gw * gw) { b1.extend(20i16.to_le_bytes()); }
        let mut top1 = vec![150i16; (tw * tw) as usize];
        let cls1 = vec![YARD | BUILT; (tw * tw) as usize];
        top1[(5 * tw + 5) as usize] = 220; // 1-cell spike
        top1[(10 * tw + 10) as usize] = 216;
        top1[(10 * tw + 11) as usize] = 216; // 2-cell straddling spike
        for j in 16..21 { for i in 16..18 { top1[(j * tw + i) as usize] = 220; } } // 4 m x 10 m rowhouse
        for t in &top1 { b1.extend(t.to_le_bytes()); }
        b1.extend(&cls1);
        b1.extend(vec![0u8; (tw * tw) as usize]);
        let p1 = read(&b1).expect("valid L1 pack");
        assert_eq!(p1.top[(5 * tw + 5) as usize], 150, "L1 1-cell spike should be removed");
        assert_eq!(p1.top[(10 * tw + 10) as usize], 150, "L1 2-cell spike should be removed");
        assert_eq!(p1.top[(10 * tw + 11) as usize], 150, "L1 2-cell spike should be removed");
        assert_eq!(p1.top[(18 * tw + 16) as usize], 220, "4 m x 10 m rowhouse must stay");
    }

    #[test]
    fn aerial_cables_rasterize_slim_and_open_columns_below_them_hit_cache() {
        let mut b = pack();
        // Add a horizontal trolley wire (rad=3 cm in tile format, steel dark) at y=170 (5 m over the road's 120, over
        // `CABLE_CLEAR`) spanning x=60..140, z=50 (over road).
        let wire: [i32; 8] = [60, 170, 50, 140, 170, 50, 3, kind(STEEL, grey(14)) as i32];
        b.extend_from_slice(b"SFST");
        b.extend_from_slice(&1u32.to_le_bytes());
        for w in wire { b.extend_from_slice(&w.to_le_bytes()); }
        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);
        // Check cable_rows emits slim 1-2 fine subcells per cross-section (never 3x3 bloated pipes) and zero gaps.
        let p = PACKS.with_borrow(|ps| ps[0].fixture_spans(100, 50, 1));
        assert_eq!(p.len(), 1);
        let mut rows = Vec::new();
        p[0].cable_rows(100, 50, 138, &mut rows);
        assert!(!rows.is_empty(), "cable must emit fine subcell runs");
        let min_y = rows.iter().map(|r| r.y).min().unwrap();
        let max_y = rows.iter().map(|r| r.y).max().unwrap();
        assert!(max_y - min_y <= 1, "aerial cable vertical thickness must be <= 2 fine subcells (got {})", max_y - min_y + 1);
        // Check kind_single & under return exact road ground below wire (hitting SolidEntry.ceil cache) AND wire at y=160.
        let g = ground(100, 50);
        assert_eq!(material(kind_single(100, g, 50)), ASPHALT);
        assert_eq!(kind_single(100, g + 10, 50), 0);
        assert_eq!(under(100, g + 20, 50, 40), g + 1);
        assert_eq!(material(kind_single(100, 170, 50)), STEEL, "wire remains visible at wire height");
        clear();
    }

    #[test]
    fn aerial_cables_stay_overhead() {
        // #255: a wire that the data brings down near the street is left out under 4.5 m over the ground; over that
        // it is drawn as it was.
        let mut b = pack();
        // (The test pack's road is at 120: the wire comes down from 11 m over it to 1.8 m.)
        let wire: [i32; 8] = [60, 230, 50, 140, 138, 50, 3, kind(STEEL, grey(14)) as i32];
        b.extend_from_slice(b"SFST");
        b.extend_from_slice(&1u32.to_le_bytes());
        for w in wire { b.extend_from_slice(&w.to_le_bytes()); }
        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);
        for x in [70, 100, 130, 138] {
            let g = ground(x, 50);
            let low = (g + 1..g + 200).find(|&y| material(kind_single(x, y, 50)) == STEEL);
            assert!(low.is_some_and(|y| y >= g + CABLE_CLEAR) || low.is_none(), "at x {x} the wire is {low:?}, ground {g}");
            if x == 70 { assert!(low.is_some(), "high up, the wire is still drawn"); }
        }
        let g = ground(138, 50);
        let spans = PACKS.with_borrow(|ps| ps[0].fixture_spans(138, 50, 1));
        let mut spans = spans;
        clear_cables(&mut spans, g);
        assert!(spans.iter().all(|f| f.low >= g + CABLE_CLEAR), "no span starts under the clearance");
        clear();
    }

    #[test]
    fn aerial_cables_are_one_subcell_thick_and_whole() {
        // #255: a trolley wire was drawn two 2.5 cm subcells thick, a black rope across the view. Along a slanted,
        // rising wire every slice of subcells across its main axis holds exactly one of it: none missing (a gap),
        // none doubled (a rope).
        for rod in [[60, 160, 40, 180, 172, 100, 3, 0], [60, 160, 40, 75, 166, 180, 3, 0], [100, 150, 100, 101, 160, 100, 3, 0]] {
            let span = FixtureSpan { low: rod[1].min(rod[4]) - 1, high: rod[1].max(rod[4]) + 1, rod };
            let main = { let d = [(rod[3] - rod[0]).abs(), (rod[4] - rod[1]).abs(), (rod[5] - rod[2]).abs()]; if d[0] >= d[1] && d[0] >= d[2] { 0 } else if d[1] >= d[2] { 1 } else { 2 } };
            let mut count = std::collections::HashMap::<i32, u32>::new();
            for x in rod[0].min(rod[3]) - 1..=rod[0].max(rod[3]) + 1 {
                for z in rod[2].min(rod[5]) - 1..=rod[2].max(rod[5]) + 1 {
                    let mut rows = Vec::new();
                    span.cable_rows(x, z, rod[1].min(rod[4]) - 8, &mut rows);
                    for r in rows {
                        for sx in r.x0..r.x1 {
                            *count.entry([sx, r.y, r.z][main]).or_default() += 1;
                        }
                    }
                }
            }
            let (from, to) = (rod[main].min(rod[main + 3]) * 4, rod[main].max(rod[main + 3]) * 4);
            for slice in from..to {
                assert_eq!(count.get(&slice).copied().unwrap_or(0), 1, "wire {rod:?}: slice {slice} across its main axis must hold one subcell");
            }
        }
    }

    #[test]
    fn aerial_cables_continue_seamlessly_across_l0_l1_l2() {
        use crate::kinds::FINE;
        let mut b = pack();
        // Diagonal trolley wire over open road at y=170 (5 m up) spanning (60, 170, 40) -> (180, 170, 100).
        let wire: [i32; 8] = [60, 170, 40, 180, 170, 100, 3, kind(STEEL, grey(14)) as i32];
        b.extend_from_slice(b"SFST");
        b.extend_from_slice(&1u32.to_le_bytes());
        for w in wire { b.extend_from_slice(&w.to_le_bytes()); }
        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);

        let mut s = Scratch::new();
        s.finer = true;
        // L0 (k=0, 10 cm cells), L1 (k=1, 20 cm cells), L2 (k=2, 40 cm cells) must all carry FINE | STEEL wire blocks.
        for (lod, (sx, sy, sz)) in [(0u32, (1, 2, 0)), (1u32, (0, 1, 0)), (2u32, (0, 0, 0))] {
            s.start(sx, sy, sz, lod);
            make(&mut s);
            let wire_cells: Vec<usize> = s.cells.iter().enumerate()
                .filter(|&(_, &k)| k & FINE != 0 && material(k) == STEEL)
                .map(|(i, _)| i)
                .collect();
            assert!(!wire_cells.is_empty(), "L{lod} must emit fine aerial cable cells (#154)");
            for &i in &wire_cells {
                assert!(s.fine_of.contains_key(&(i as u32)), "L{lod} fine wire cell must have a fine block");
            }
            // Verify tree::encode_fine succeeds cleanly for every LOD carrying fine wire blocks.
            let mut tree = Vec::new();
            let whole = crate::tree::encode_fine(&s.cells, &s.fine_of, &s.fine, &mut tree);
            assert!(matches!(whole, crate::tree::Whole::Tree(_)), "L{lod} sector with fine wires must encode to a tree");
        }

        // L3 (k=3, 80 cm cells) omits aerial cables (r[6] <= 3) while keeping lamp masts/poles (r[6] > 3).
        s.start(0, 0, 0, 3);
        make(&mut s);
        assert!(s.fine_of.is_empty(), "L3 must not emit fine cable blocks");
        assert!(s.cells.iter().all(|&k| material(k) != STEEL), "L3 must not emit coarse solid cable beams");

        // With finer disabled, L1 and L2 must not bloat cables into coarse solid steel beams.
        s.finer = false;
        for (lod, (sx, sy, sz)) in [(1u32, (0, 1, 0)), (2u32, (0, 0, 0))] {
            s.start(sx, sy, sz, lod);
            make(&mut s);
            assert!(s.cells.iter().all(|&k| material(k) != STEEL), "L{lod} without finer must not emit coarse solid cable beams");
        }
        clear();
    }

    #[test]
    fn lamp_masts_emit_at_l3_and_palm_coarse_crown_widens_past_old_radius() {
        let mut b = pack();
        let mast: [i32; 8] = [120, 160, 120, 120, 265, 120, 12, kind(STEEL, grey(12)) as i32];
        b.extend_from_slice(b"SFST");
        b.extend_from_slice(&1u32.to_le_bytes());
        for w in mast { b.extend_from_slice(&w.to_le_bytes()); }
        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);
        let spans_l3 = PACKS.with_borrow(|ps| ps[0].fixture_spans(120, 120, 8));
        assert!(
            spans_l3.iter().any(|s| s.low <= 180 && s.high >= 265 && material(s.rod[7] as Kind) == STEEL),
            "fixture_spans at size=8 (L3) must emit lamp mast spans (count={})",
            spans_l3.len()
        );
        clear();

        // L3 palm crown at size=8 must cover ~0.92 * reach rather than popping down to 0.68 * reach.
        let trunk = [100, 100, 240, 1 | TRUNK_PALM];
        let reach = palm_reach(trunk, 100) as f32;
        let outer_dx = (reach * 0.82).round() as i32;
        let col = palm_column(trunk, 100, 100 + outer_dx, 100, 100, 8, false, colour(6, 5));
        assert!(col.is_some_and(|pc| pc.frond_n > 0), "L3 palm_column at 0.82*reach ({outer_dx}) must still emit coarse crown fronds");
    }

    #[test]
    fn unsurveyed_corniced_facade_blends_perimeter_lidar_dropouts() {
        // Unsurveyed corniced building (detail=2, eave=0) with flat roof at y=260 and a perimeter lidar dropout to y=210
        // right along the street edge z=200 (x=280..320). Blending from eave_near must keep the facade unbroken up to 260.
        let mut b = pack();
        // Patch vertex 0 of the house at (200,200) to carry detail=2 (cornice, unsurveyed eave) and street front flag 0x3.
        // Header=64, ground=65*65*2=8450, top=128*128*2=32768, class=16384, tint=16384, bld=24 -> verts at 74074.
        let top_off = 64 + 65 * 65 * 2;
        let verts_off = top_off + 128 * 128 * 2 + 128 * 128 + 128 * 128 + 24;
        // Drop lidar top right on the front lip j=40 (z=200..204), i=56..64 (x=280..319) down to 210 while j>=41 stays 260.
        for i in 56..64 {
            let k = top_off + (40 * 128 + i) * 2;
            b[k..k + 2].copy_from_slice(&210i16.to_le_bytes());
        }
        // Set v0 looks = 0x3 | (2 << 24) (cornice, unsurveyed eave).
        let v0_looks = (3i32 | (2 << 24)).to_le_bytes();
        b[verts_off + 8..verts_off + 12].copy_from_slice(&v0_looks);
        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);
        // At x=300, z=201 (far=1.5 inside front lip), y=208..212 must NOT be air, ROOFING, or floating mid-wall cornice trim.
        for y in 207..=214 {
            let k = kind_single(300, y, 201);
            assert_ne!(k, 0, "perimeter lidar dropout must not carve air notch at y={y}");
            assert_ne!(material(k), ROOFING, "perimeter lidar dropout must not emit mid-wall roofing at y={y}");
        }
        // Wall continues cleanly up near the eave (260).
        assert_ne!(kind_single(300, 250, 201), 0, "wall must continue unbroken up to eave");
        clear();
    }

    #[test]
    fn sidewalk_canopy_stubs_and_phantom_roof_trunks_are_cleaned() {
        // Reproduces Market & Buchanan (1998 Market St):
        // - 2x2 (4-cell) 2.7..3.5 m sidewalk canopy stub on GRASS_HERE surrounded by PAVEMENT
        // - 5-cell 26.2 m building-wall lidar spillover sliver + phantom 26.2 m trunk
        // - Real 6.2 m (6x5 = 30-cell) street tree right next door whose trunk was stolen by the phantom spike
        // - Real 18 m (7x7 = 49-cell) park tree with its own trunk
        // - Low 1.2 m (2x2) yard bush surrounded by YARD (must stay intact)
        let (gw, tw) = (33i32, 64i32); // gstep=10 (1 m), tstep=5 (0.5 m) => 320 x 320 cells (32 m)
        let g = 100i16;
        let mut b = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 2, 0] { b.extend(w.to_le_bytes()); }
        for _ in 0..(gw * gw) { b.extend(g.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        let mut tint = vec![124u8; (tw * tw) as usize];

        // 1. Jagged 2x2 sidewalk canopy stub (2.7..3.5 m tall) at cells i=10..12, j=10..12 (x=50..60, z=50..60).
        for (di, dj, h) in [(0, 0, 27), (1, 0, 28), (0, 1, 29), (1, 1, 35)] {
            let k = ((10 + dj) * tw + (10 + di)) as usize;
            cls[k] = GRASS_HERE | CANOPY;
            top[k] = g + h;
            tint[k] = 84;
        }
        // 2. 5-cell 26.2 m building-wall spillover sliver at i=18..20, j=14..17 (x=90..100, z=70..85).
        for (i, j, h) in [(18, 14, 262), (19, 14, 261), (18, 15, 262), (19, 15, 261), (18, 16, 102)] {
            let k = (j * tw + i) as usize;
            cls[k] = PAVEMENT | CANOPY;
            top[k] = g + h;
        }
        // 3. Real 6.2 m street tree (6x5 = 30 cells) at i=22..28, j=14..19 (x=110..140, z=70..95), peak at (25, 16).
        for j in 14..19 {
            for i in 22..28 {
                let k = (j * tw + i) as usize;
                cls[k] = GRASS_HERE | CANOPY;
                top[k] = g + if i == 25 && j == 16 { 62 } else { 48 };
            }
        }
        // 4. Real 18 m broad park tree (7x7 = 49 cells) at i=42..49, j=42..49 (x=210..245, z=210..245).
        for j in 42..49 {
            for i in 42..49 {
                let k = (j * tw + i) as usize;
                cls[k] = GRASS_HERE | CANOPY;
                top[k] = g + if i == 45 && j == 45 { 180 } else { 165 };
            }
        }
        // 5. Low 1.2 m yard bush (2x2) at i=4..6, j=44..46 surrounded by YARD.
        for j in 42..48 { for i in 2..8 { cls[(j * tw + i) as usize] = YARD; } }
        for j in 44..46 {
            for i in 4..6 {
                let k = (j * tw + i) as usize;
                cls[k] = GRASS_HERE | CANOPY;
                top[k] = g + 12;
            }
        }
        for t in &top { b.extend(t.to_le_bytes()); }
        b.extend(&cls);
        b.extend(&tint);
        // Trunks: [0] phantom 26.2 m trunk at spillover (92, 72); [1] real 18 m park trunk at (227, 227).
        for tr in [[92i32, 72, g as i32 + 262, 2], [227, 227, g as i32 + 180, 2 | (35 << 8)]] {
            for w in tr { b.extend(w.to_le_bytes()); }
        }

        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);

        // Sidewalk stub must be completely gone above ground.
        for y in (g as i32 + 2)..=(g as i32 + 40) {
            assert_eq!(kind_single(52, y, 52), 0, "sidewalk canopy stub must be cleared at y={y}");
            assert_eq!(kind_single(57, y, 57), 0, "sidewalk canopy stub must be cleared at y={y}");
        }
        // Phantom 26.2 m roof spillover must be completely gone.
        for y in (g as i32 + 2)..=(g as i32 + 265) {
            assert_eq!(kind_single(92, y, 72), 0, "phantom roof canopy spillover must be cleared at y={y}");
        }
        // Real 6.2 m street tree must have a grounded WOOD trunk at its peak (127, 82) and thick leafy crown (not a 30 cm wafer).
        assert_eq!(material(kind_single(127, g as i32 + 10, 82)), WOOD, "real street tree must receive a grounded trunk");
        let leaf_span = ((g as i32 + 20)..=(g as i32 + 60)).filter(|&y| material(kind_single(122, y, 82)) == LEAVES).count();
        assert!(leaf_span >= 12, "real street tree crown must be thick, not a thin floating crust (got {leaf_span} cells)");
        // Real 18 m park tree and low 1.2 m yard bush must remain intact.
        assert_eq!(material(kind_single(227, g as i32 + 30, 227)), WOOD, "real 18 m park tree trunk must stay");
        assert!(((g as i32 + 120)..=(g as i32 + 178)).any(|y| material(kind_single(220, y, 227)) == LEAVES), "real 18 m park tree crown must stay");
        // A mound since #425, so look for it round its middle and not at its corner.
        assert!((24..27).any(|x| (224..227).any(|z| ((g as i32 + 6)..=(g as i32 + 12)).any(|y| material(kind_single(x, y, z)) == LEAVES))), "low 1.2 m yard bush must stay");
        clear();
    }

    /// A bed's top at a column as drawn, in cells over the ground (100), 0 where nothing grows: the top of the crown both
    /// callers build (`column_for_min_y` and `owned_column`, which must agree), checked against the solid leaves
    /// `kind_single` draws for grounded bushes.
    fn shape(x: i32, z: i32) -> i32 {
        let g = 100;
        let (a, b, tree) = PACKS.with_borrow(|packs| {
            let (a, tree) = match column(packs, x, z, 1).what {
                What::Crown { foot, top, trunk: None, .. } if foot == g + 1 => (top - g, false),
                What::Crown { .. } => (0, true), // a tree's crown, standing on its trunk or over air
                _ => (0, false),
            };
            let b = match owned_column(packs, &[0], &[], &[], &[], &[], &[], false, x, z, 1, 0).what {
                OwnedWhat::Crown { foot, top, trunk: None, .. } if foot == g + 1 => top - g,
                _ => 0,
            };
            (a.max(0), b.max(0), tree)
        });
        assert_eq!(a, b, "the two callers build different bushes at ({x}, {z})");
        if tree {
            return 0; // a tree's crown, which is no bed
        }
        let leaf = ((g + 1)..=(g + 60)).rev().find(|&y| material(kind_single(x, y, z)) == LEAVES).map_or(0, |y| y - g);
        assert_eq!(leaf, a, "drawn leaves reach {leaf} where the column's top is {a} at ({x}, {z})");
        a
    }

    /// Loads a 3 m x 1 m bed of equal-height (1.2 m) trunkless canopy in a yard, the Greenwich Street steps' hedge
    /// (#425): samples i=14..20, j=30..32, so x=70..100, z=150..160, inside one of `highs`' 6.4 m blocks, on ground 100.
    fn hedge_bed() {
        bed_of(&|i, j| (j >= 30 && j < 32 && i >= 14 && i < 20).then_some(12));
    }

    /// Loads a pack on ground 100 whose samples (0.5 m) are canopy `tall` cells tall where `tall(i, j)` says so.
    fn bed_of(tall: &dyn Fn(i32, i32) -> Option<i16>) {
        bed_at(5, tall);
    }

    /// `bed_of` with samples `step` cells wide over the same 32 m.
    fn bed_at(step: i32, tall: &dyn Fn(i32, i32) -> Option<i16>) {
        let (gw, tw) = (33i32, 320 / step);
        let g = 100i16;
        let mut b = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, step, tw, 0, 0, 0, 0, 0, 0] { b.extend(w.to_le_bytes()); }
        for _ in 0..(gw * gw) { b.extend(g.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![YARD; (tw * tw) as usize];
        let tint = vec![84u8; (tw * tw) as usize];
        for j in 0..tw {
            for i in 0..tw {
                if let Some(h) = tall(i, j) {
                    let k = (j * tw + i) as usize;
                    cls[k] = GRASS_HERE | CANOPY;
                    top[k] = g + h;
                }
            }
        }
        for t in &top { b.extend(t.to_le_bytes()); }
        b.extend(&cls);
        b.extend(&tint);
        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);
    }

    #[test]
    fn a_tall_hedge_with_a_low_plant_in_it_has_no_wall_and_no_pit() {
        // A 2.5 m bed 3 m square with one 1.2 m sample in it (#425): its sides fall off, and the low plant is a dip that
        // the tall ones lean down to, not a square pit with a step on the 0.5 m grid.
        bed_of(&|i, j| ((14..20).contains(&i) && (30..36).contains(&j)).then_some(if (i, j) == (16, 32) { 12 } else { 25 }));
        let g = 100i32;
        let crown = |x: i32, z: i32| ((g + 1)..=(g + 50)).rev().find(|&y| material(kind_single(x, y, z)) == LEAVES).map_or(0, |y| y - g);
        let h: Vec<Vec<i32>> = (148..182).map(|z| (68..102).map(|x| shape(x, z)).collect()).collect();
        let map: String = h.iter().map(|r| r.iter().map(|v| format!("{v:3}")).collect::<String>() + "\n").collect();
        eprintln!("{map}");
        let at = |x: i32, z: i32| h[(z - 148) as usize][(x - 68) as usize];
        for z in 148..181 {
            for x in 68..101 {
                for (a, b) in [(at(x, z), at(x + 1, z)), (at(x, z), at(x, z + 1))] {
                    assert!((a - b).abs() <= 3, "a wall of {} cells at ({x}, {z})\n{map}", (a - b).abs());
                }
                assert!(at(x, z) <= 25 && crown(x, z) <= 25, "over the lidar at ({x}, {z})\n{map}");
            }
        }
        let most = (166..176).flat_map(|z| (86..96).map(move |x| (x, z))).map(|(x, z)| at(x, z)).max().unwrap();
        assert!(most >= 18, "the tall bed is all but gone: {most}\n{map}");
        // The low plant is a dip: under its tall neighbours, and nothing in it over its own 1.2 m.
        assert!((81..84).all(|x| (161..164).all(|z| at(x, z) <= 12 && at(x, z) + 4 <= most)), "no dip at the low plant\n{map}");
        clear();
    }

    /// Every wall between two columns of a map (rows z0.., columns x0..), with nothing growing beyond it.
    fn walls(h: &[Vec<i32>], most: i32) -> Option<(usize, usize, i32)> {
        let at = |i: isize, j: isize| if i < 0 || j < 0 || j as usize >= h.len() || i as usize >= h[0].len() { 0 } else { h[j as usize][i as usize] };
        for j in -1..=h.len() as isize {
            for i in -1..=h[0].len() as isize {
                for (a, b) in [(at(i, j), at(i + 1, j)), (at(i, j), at(i, j + 1))] {
                    if (a - b).abs() > most {
                        return Some((i.max(0) as usize, j.max(0) as usize, (a - b).abs()));
                    }
                }
            }
        }
        None
    }

    #[test]
    fn a_hedge_beside_a_tree_crown_falls_off_to_it() {
        // Greenwich Street steps (#425): round 2 took canopy 2.8 m and over (a tree's crown, or trunkless canopy the
        // callers do not draw) as more of the bed, so a 1.2 m hedge met the air under the crown in a sheer face.
        // Here a 3 m x 3 m bed has a 3.5 m crown along its front and over one corner.
        bed_of(&|i, j| {
            let crown = (j == 36 && (12..22).contains(&i)) || ((18..20).contains(&i) && (30..32).contains(&j));
            ((12..22).contains(&i) && (28..37).contains(&j)).then_some(if crown { 35 } else { 12 })
        });
        let h: Vec<Vec<i32>> = (136..190).map(|z| (56..114).map(|x| shape(x, z)).collect()).collect();
        let map: String = h.iter().map(|r| r.iter().map(|v| format!("{v:3}")).collect::<String>() + "\n").collect();
        if let Some((i, j, d)) = walls(&h, 3) {
            panic!("a wall of {d} cells at ({}, {})\n{map}", 56 + i, 136 + j);
        }
        let most = h.iter().flatten().copied().max().unwrap();
        assert!((7..=12).contains(&most), "the bed is gone or over the lidar: {most}\n{map}");
        // At the front, a row in from the crown, the bed is a low skirt and not its full height.
        for x in 66..104 {
            assert!(h[(179 - 136) as usize][(x - 56) as usize] * 10 <= most * 5, "a face at the crown at x={x}\n{map}");
        }
        clear();
    }

    #[test]
    fn a_hedge_tapers_where_the_tree_cutoff_crosses_a_sample() {
        // Interpolation puts some columns over the crown cutoff before they leave the last short sample.
        bed_of(&|i, j| ((12..22).contains(&i) && (28..39).contains(&j)).then_some(if i < 18 { 27 } else { 34 }));
        let h: Vec<Vec<i32>> = (138..197).map(|z| (58..112).map(|x| shape(x, z)).collect()).collect();
        if let Some((i, j, d)) = walls(&h, 5) {
            panic!("a wall of {d} cells at ({}, {})", 58 + i, 138 + j);
        }
        assert!(h.iter().flatten().any(|&v| v >= 15), "the tall hedge should still have a full middle");
        clear();
    }

    #[test]
    fn a_hedge_from_a_coarse_pack_has_no_holes() {
        // While the fine pack loads, a fine column may be drawn from a pack of 2 m samples (#425): round 2's 0.7 m blur
        // met none of them and the hedge was full of holes.
        bed_at(20, &|i, j| ((4..7).contains(&i) && j == 8).then_some(12));
        for z in 162..178 {
            for x in 82..138 {
                assert!(shape(x, z) > 0, "a hole in the hedge at ({x}, {z})");
            }
        }
        clear();
    }

    /// What a hedge costs: `cargo test --release --lib hedge_cost -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn hedge_cost() {
        hedge_bed();
        let n = 400;
        let t0 = std::time::Instant::now();
        for i in 0..n {
            let mut sector = Scratch::new();
            sector.start(1, 1, 2 - (i & 1), 0);
            make(&mut sector);
        }
        let sector_ms = t0.elapsed().as_secs_f64() * 1e3 / n as f64;
        let (mut sum, t1) = (0i64, std::time::Instant::now());
        let reps = 2000;
        PACKS.with_borrow(|packs| {
            for _ in 0..reps {
                for z in 150..160 {
                    for x in 70..100 {
                        sum += packs[0].bush_top(x, z, 100, 112, 1) as i64;
                    }
                }
            }
        });
        let ns = t1.elapsed().as_secs_f64() * 1e9 / (reps * 300) as f64;
        println!("hedge_cost: a sector with the bed (alternating with its neighbour) {sector_ms:.3} ms; bush_top {ns:.0} ns a column ({sum})");
        clear();
    }

    #[test]
    fn a_hedge_bed_is_rounded_plants_and_not_a_flat_topped_box() {
        // Greenwich Street steps (#425): a bed of equal-height trunkless canopy came out as a box of half-metre prisms,
        // every column's top the lidar's, and then (round 1) as sheer walls under spires.
        hedge_bed();
        let g = 100i32;
        // The highest leaf over a column (looked for well above the lidar's top), 0 where nothing grows.
        let crown = |x: i32, z: i32| ((g + 1)..=(g + 40)).rev().find(|&y| material(kind_single(x, y, z)) == LEAVES).map_or(0, |y| y - g);
        let h: Vec<Vec<i32>> = (150..160).map(|z| (70..100).map(|x| shape(x, z)).collect()).collect();
        let at = |x: i32, z: i32| if (70..100).contains(&x) && (150..160).contains(&z) { h[(z - 150) as usize][(x - 70) as usize] } else { 0 };
        let map: String = h.iter().map(|r| r.iter().map(|v| format!("{v:3}")).collect::<String>() + "\n").collect();
        let middle = (153..157).flat_map(|z| (73..97).map(move |x| (x, z))).map(|(x, z)| at(x, z)).max().unwrap();
        assert!(middle >= 6, "the bed is all but gone: middle {middle}\n{map}");
        for z in 150..160 {
            for x in 70..100 {
                let t = at(x, z);
                // Draw the whole skirt and keep its top within the lidar height.
                assert_eq!(crown(x, z), t, "the drawn skirt is clipped at ({x}, {z})\n{map}");
                assert!(t <= 12, "a bush grows no taller than the lidar: {t} at ({x}, {z})\n{map}");
                // Stands on the ground: leaves from just over the ground up, with no floating blob.
                assert!(t == 0 || ((g + 1)..=(g + 2)).any(|y| material(kind_single(x, y, z)) == LEAVES), "bush foot at ({x}, {z})");
                // No spire: a column stands no more than two cells over the highest of its four neighbours.
                let round = [at(x - 1, z), at(x + 1, z), at(x, z - 1), at(x, z + 1)].into_iter().max().unwrap();
                assert!(t <= round + 2, "a spike of {t} at ({x}, {z})\n{map}");
            }
        }
        // Not a flat-topped box: many heights, well apart.
        let mut heights: Vec<i32> = h.iter().flatten().copied().filter(|&t| t > 0).collect();
        heights.sort_unstable();
        heights.dedup();
        assert!(heights.len() >= 6 && heights[heights.len() - 1] - heights[0] >= 6, "a flat-topped bed: tops {heights:?}");
        // No sheer wall: along each long side the edge row is a low skirt on the ground, well under the middle, and
        // across the bed it rises a few cells a column, never in a curtain.
        for x in 74..96 {
            for z in [150, 159] {
                let rim = at(x, z);
                assert!(rim >= 1 && rim * 10 <= middle * 4, "the edge at ({x}, {z}) is {rim} against a middle of {middle}\n{map}");
            }
            for z in 149..160 {
                let (a, b) = (at(x, z), at(x, z + 1));
                assert!((a - b).abs() <= 3, "a wall of {} cells between z={z} and z={} at x={x}\n{map}", (a - b).abs(), z + 1);
            }
        }
        // The ends fall off too, and its corners are rounded: a corner is no higher than the side beside it.
        for z in 152..158 {
            for x in 69..100 {
                let (a, b) = (at(x, z), at(x + 1, z));
                assert!((a - b).abs() <= 3, "a wall of {} cells between x={x} and x={} at z={z}\n{map}", (a - b).abs(), x + 1);
            }
        }
        for (x, z, side) in [(70, 150, (85, 150)), (99, 150, (85, 150)), (70, 159, (85, 159)), (99, 159, (85, 159))] {
            assert!(at(x, z) < at(side.0, side.1), "a square corner at ({x}, {z})\n{map}");
        }
        // No vertical seam at the 0.5 m sample edges: along the middle of the bed, a neighbour is never 3+ cells off.
        for x in 72..97 {
            let (a, b) = (at(x, 155), at(x + 1, 155));
            assert!((a - b).abs() <= 2, "a step of {} cells between x={x} and x={}\n{map}", (a - b).abs(), x + 1);
        }
        eprintln!("{map}");
        clear();
    }

    fn take_kerbs(polys: &[(bool, Vec<[i32; 2]>)]) -> i32 {
        let total_verts: i32 = polys.iter().map(|(_, pts)| pts.len() as i32).sum();
        let mut bytes = Vec::new();
        for w in [0x4252_454bi32, 1, polys.len() as i32, total_verts] {
            bytes.extend(w.to_le_bytes());
        }
        for (closed, pts) in polys {
            let head = (pts.len() as u32) | if *closed { KERB_POLY_CLOSED } else { 0 };
            bytes.extend(head.to_le_bytes());
            bytes.extend((pts[0][0] * 4).to_le_bytes());
            bytes.extend((pts[0][1] * 4).to_le_bytes());
            for w in pts.windows(2) {
                bytes.extend((((w[1][0] - w[0][0]) * 4) as i16).to_le_bytes());
                bytes.extend((((w[1][1] - w[0][1]) * 4) as i16).to_le_bytes());
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
        kerbs()
    }

    #[test]
    fn surveyed_kerbs_carve_straight_diagonal_edges_at_subcell_precision() {
        // Diagonal kerb from (70, 90) -> (120, 120): LEFT normal points (+z, -x) = PAVEMENT, RIGHT (-z, +x) = ROAD.
        // Pack has road at z < 100, pavement at 100 <= z < 150, and yard at z >= 150 (road tint 7: measured asphalt, `MEASURED_ASPHALT`).
        let mut bytes = pack();
        let tops = 64 + 65 * 65 * 2;
        let classes = tops + 128 * 128 * 2;
        let tints = classes + 128 * 128;
        for j in 0..20 {
            for i in 0..128 {
                let k = j * 128 + i;
                bytes[classes + k] = ROAD | 128;
                bytes[tints + k] = 7;
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
        assert_eq!(load(), 1);
        assert_eq!(take_kerbs(&[(false, vec![[70, 90], [120, 120]])]), 1);

        // Point (100, 102) was PAVEMENT in raster (z >= 100), but lies on the RIGHT (ROAD) side of (70,90)->(120,120).
        // Vector kerb reclassifies it to ROAD and borrows the measured asphalt's grey, never dark OWN.
        assert_eq!(material(top(100, 102)), ASPHALT);
        assert_eq!((top(100, 102) >> 8) as u8, MEASURED_ASPHALT);
        assert_eq!(footing(100, 102).0, ground(100, 102) + 1);

        // Point (80, 99) was ROAD in raster (z < 100), but lies on the LEFT (PAVEMENT) side of the diagonal kerb.
        assert_eq!(material(top(80, 99)), CONCRETE);
        assert_eq!(footing(80, 99).0, ground(80, 99) + 2);

        // Build sector (1, 1, 1) covering x=64..128, y=64..128, z=64..128 with finer cells enabled:
        // kerb-straddling columns along the diagonal must be carved into 1.25 cm (8x8x8) fine cells.
        let mut s = Scratch::new();
        s.finer = true;
        s.start(1, 1, 1, 0);
        make(&mut s);
        let fine_curb_cells = s.cells.iter().filter(|&&c| c & FINE != 0 && (material(c) == CONCRETE || material(c) == ASPHALT)).count();
        assert!(fine_curb_cells >= 20, "expected sub-cell carved diagonal kerb columns, got {fine_curb_cells}");
        // Single-cell queries match sector coarse cells on both sides of the kerb.
        for (x, z) in [(100, 102), (80, 99), (90, 115)] {
            let gy = ground(x, z);
            assert_eq!(kind_single(x, gy, z), s.cells[at((x - 64) as usize, (gy - 64) as usize, (z - 64) as usize)] & !FINE);
        }
        clear();
    }

    #[test]
    fn unkerbed_diagonal_road_carves_smooth_subcells() {
        let mut bytes = pack();
        let tops = 64 + 65 * 65 * 2;
        let classes = tops + 128 * 128 * 2;
        let tints = classes + 128 * 128;
        for j in 0..128usize {
            for i in 0..128usize {
                let k = j * 128 + i;
                if i + j < 44 {
                    bytes[classes + k] = ROAD | 128;
                    bytes[tints + k] = 7;
                }
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
        assert_eq!(load(), 1);

        let mut s = Scratch::new();
        s.finer = true;
        s.start(1, 1, 1, 0);
        make(&mut s);
        let fine_curb_cells = s.cells.iter().filter(|&&c| c & FINE != 0 && (material(c) == CONCRETE || material(c) == ASPHALT)).count();
        assert!(fine_curb_cells >= 20, "expected sub-cell carved unkerbed diagonal kerb columns, got {fine_curb_cells}");
        for (x, z) in [(75, 75), (115, 115), (120, 120)] {
            let gy = ground(x, z);
            assert_eq!(kind_single(x, gy, z), s.cells[at((x - 64) as usize, (gy - 64) as usize, (z - 64) as usize)] & !FINE);
        }
        clear();
    }

    #[test]
    fn surveyed_kerb_strips_raster_bleed_only_when_continuous() {
        // Kerb along x = 100 running south -> north: LEFT (+x) = PAVEMENT, RIGHT (-x) = ROAD.
        // Raster has continuous ROAD bleed to x < 140 (4.0 m past kerb), then PAVEMENT for x >= 140.
        let mut bytes = pack();
        let tops = 64 + 65 * 65 * 2;
        let classes = tops + 128 * 128 * 2;
        let tints = classes + 128 * 128;
        for j in 0..128usize {
            for i in 0..28usize {
                let k = j * 128 + i;
                bytes[classes + k] = ROAD | 128;
                bytes[tints + k] = 7;
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
        assert_eq!(load(), 1);
        assert_eq!(take_kerbs(&[(false, vec![[100, 200], [100, 60]])]), 1);

        // Continuous bleed at x = 125 (2.5 m past kerb, > 1.8 m KERB_REACH) must be stripped to CONCRETE.
        assert_eq!(material(top(125, 110)), CONCRETE);
        // If a PAVEMENT median exists at x = 105..120 before another ROAD at x = 125..150, keep the far ROAD.
        clear();
        for j in 0..128usize {
            for i in 0..128usize {
                let k = j * 128 + i;
                let x = i * 5;
                if x < 105 || (120..160).contains(&x) {
                    bytes[classes + k] = ROAD | 128;
                    bytes[tints + k] = 7;
                } else {
                    bytes[classes + k] = PAVEMENT;
                }
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
        assert_eq!(load(), 1);
        assert_eq!(take_kerbs(&[(false, vec![[100, 200], [100, 60]])]), 1);
        assert_eq!(material(top(130, 110)), ASPHALT);
        clear();
    }

    /// With `fine_cells(1)` enabled, `world_kind` on an unedited sloped Bay cell must not flip from air (`kind_single`)
    /// to a padded `FINE` surface cell once an unrelated edit enters the same 64³ sector (#431), while user `Edit::Fine`
    /// runs in `Ground` and visual `make_sector` grade/kerb bevels both continue to work.
    #[test]
    fn ground_kind_matches_kind_single_with_finer_and_edits() {
        use crate::kinds::{FINE, WOOD};
        let mut bytes = pack();
        // Slope the pack's ground grid along x so `road_top4` produces fractional quarter-cell pads above `c.g`.
        for j in 0..65usize {
            for i in 0..65usize {
                let h = 100i16 + (i as i16) * 2;
                let off = 64 + (j * 65 + i) * 2;
                bytes[off..off + 2].copy_from_slice(&h.to_le_bytes());
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
        crate::world_forget();
        assert_eq!(load(), 1);

        // Find a cell in sector (1, 1, 1) (64..128) where visual `make` pads `FINE` into an air cell above `kind_single`.
        let mut s = Scratch::new();
        s.finer = true;
        s.start(1, 1, 1, 0);
        make(&mut s);
        let mut probe = None;
        'find: for z in 70..95i32 {
            for x in 70..120i32 {
                let y = ground(x, z) + 1;
                if !(64..128).contains(&y) { continue; }
                let visual = s.cells[at((x - 64) as usize, (y - 64) as usize, (z - 64) as usize)];
                if visual & FINE != 0 && kind_single(x, y, z) == 0 {
                    probe = Some((x, y, z));
                    break 'find;
                }
            }
        }
        let (px, py, pz) = probe.expect("sloped Bay pack should have a visual FINE grade cell above kind_single");
        assert_eq!(crate::world_kind(px, py, pz), 0, "before any edit, world_kind matches kind_single");
        // Enable `fine_cells(1)` after `Ground` exists (matching `world.onFine()` when a grain-4 thing is made).
        crate::fine_cells(1);

        // Lay and remove an edit in the same 64³ sector (away from probe), then query the edited column so `Ground::keep`
        // materializes sector (1, 1, 1) into `Ground::kept`.
        let ex = 66;
        let ez = 66;
        let ey = ground(ex, ez) + 2;
        let lay_words = [1, 1, ex, ex + 2, ey, ez, kind(WOOD, OWN) as i32];
        unsafe { std::ptr::copy_nonoverlapping(lay_words.as_ptr(), crate::edits_room(lay_words.len()), lay_words.len()); }
        crate::world_edit(-1);
        let clear_words = [1, 1, ex, ex + 2, ey, ez, 0];
        unsafe { std::ptr::copy_nonoverlapping(clear_words.as_ptr(), crate::edits_room(clear_words.len()), clear_words.len()); }
        crate::world_edit(-1);
        assert_eq!(crate::world_kind(ex, ey, ez), 0, "querying the edited column materializes sector (1,1,1) in Ground::kept");

        assert_eq!(
            crate::world_kind(px, py, pz),
            0,
            "after Ground::keep runs on the sector with fine_cells(1), unedited cell ({px},{py},{pz}) must still match kind_single (0)"
        );

        // User `Edit::Fine` (tag 3, grain 4) still applies in `Ground` and is readable via `world_kind`, without perturbing probe.
        let fx = 68;
        let fz = 68;
        let fy = ground(fx, fz) + 2;
        let fine_words = [3, 1, fx * 4, fx * 4 + 4, fy * 4, fz * 4, kind(WOOD, OWN) as i32];
        unsafe { std::ptr::copy_nonoverlapping(fine_words.as_ptr(), crate::edits_room(fine_words.len()), fine_words.len()); }
        crate::world_edit(-1);
        assert_eq!(
            material(crate::world_kind(fx, fy, fz) as Kind),
            WOOD,
            "user Edit::Fine must still be visible in world_kind"
        );
        assert_eq!(
            crate::world_kind(px, py, pz),
            0,
            "after Edit::Fine in the same sector, unedited cell ({px},{py},{pz}) must remain air"
        );

        crate::fine_cells(0);
        crate::world_forget();
        clear();
    }

    // Same 20% survey in both edit decoders. The street crosses the y=128
    // sector seam at both 10 and 20 cm resolution.
    fn replay_road(lod: u32, pos: [i32; 3], words: &[i32]) -> Kind {
        replay_road_block(lod, pos, words).0
    }

    fn replay_road_block(lod: u32, pos: [i32; 3], words: &[i32]) -> (Kind, Option<[Kind; 512]>) {
        let [x, y, z] = pos.map(|v| v >> lod);
        let [sx, sy, sz] = [x, y, z].map(|v| v / 64);
        let i = at((x % 64) as usize, (y % 64) as usize, (z % 64) as usize);
        let mut s = Scratch::new();
        s.finer = true;
        crate::fill(&mut s, sx, sy, sz, lod, &crate::read_edits(words));
        let read = |s: &Scratch| (s.cells[i], s.fine_of.get(&(i as u32)).map(|&slot| s.fine[slot as usize]));
        let expected = read(&s);
        crate::fill_encoded(&mut s, sx, sy, sz, lod, words, &mut vec![], &mut vec![]);
        assert_eq!(read(&s), expected, "decoder disagreement at {pos:?} L{lod}");
        expected
    }

    fn sloped_road() {
        let bytes = pack();
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);
    }

    #[test]
    fn road_replay_partial_boxes_agree_with_l1_cuts_across_the_floor() {
        sloped_road();
        let cap = [137, 128, 11];
        let support = [137, 127, 11];
        let intact = replay_road(1, cap, &[]);
        assert_ne!(intact & FINE, 0);
        for y in [127, 129] {
            let eighth = [5, 1, 136, 137, y, y + 1, 10, 11, 0];
            assert_ne!(replay_road(1, support, &eighth), 0);
            assert_eq!(replay_road(1, cap, &eighth), intact, "partial air box at {y}");
            let whole = [5, 1, 136, 138, y - 1, y + 1, 10, 12, 0];
            assert_eq!(replay_road(1, cap, &whole), 0, "explicit clear at {y}");
        }
        // Coverage accumulates inside an edit. Both sectors must agree at
        // every threshold, including the survey's ground-band adjustment.
        let mut boxes = vec![5, 0];
        for y in 126..128 {
            for z in 10..12 {
                boxes.extend([136, 138, y, y + 1, z, z + 1, 0]);
                boxes[1] += 1;
                assert_eq!(replay_road(1, cap, &boxes) != 0, replay_road(1, support, &boxes) != 0);
            }
        }
        clear();
    }

    #[test]
    fn road_replay_direct_blast_on_cap_can_miss_its_support() {
        sloped_road();
        for (z, hit) in [(20, false), (26, true)] {
            let blast = [0, 137, 130, z, 2, 0];
            let cap = [137, 128, z];
            let intact = replay_road(0, cap, &[]);
            assert_ne!(intact & FINE, 0);
            assert_ne!(replay_road(0, [137, 127, z], &blast), 0);
            assert_eq!(replay_road(0, cap, &blast), if hit { 0 } else { intact });
        }
        clear();
    }

    #[test]
    fn road_replay_a_prior_cut_two_sectors_away_changes_the_budget() {
        // Two roads one sector apart vertically, both crossing the same column.
        let mut bytes = pack();
        for z in 4..65 {
            for x in 0..65 {
                let at = 64 + 2 * (65 * z + x);
                bytes[at..at + 2].copy_from_slice(&(36 + 2 * x as i16).to_le_bytes());
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);
        let low = [137, 64, 55];
        let high = [137, 128, 10];
        assert_ne!(replay_road(0, low, &[]) & FINE, 0);
        assert_ne!(replay_road(0, high, &[]) & FINE, 0);
        let clear_cell = |words: &mut Vec<i32>, y: i32, z: i32| {
            for dy in 0..4 {
                for dz in 0..4 { words.extend([548, 552, 4 * y + dy, 4 * z + dz, 0]); }
            }
        };
        let mut earlier = vec![3, 16];
        clear_cell(&mut earlier, 63, low[2]);
        assert_eq!(replay_road(0, low, &earlier), 0);
        // 16,383 complete wooden cells and the high support fit. Counting
        // the lower road's now-absent cap would make this stroke too large.
        let mut stroke = vec![3, 0];
        let wood = kind(crate::kinds::WOOD, OWN) as i32;
        for y in 76 * 4..80 * 4 {
            for z in 0..64 * 4 {
                let skip = y / 4 == 79 && z / 4 == 63;
                stroke.extend([128 * 4, (192 - skip as i32) * 4, y, z, wood]);
            }
        }
        clear_cell(&mut stroke, 64, low[2]);
        clear_cell(&mut stroke, 127, high[2]);
        stroke[1] = (stroke.len() as i32 - 2) / 5;
        assert_ne!(replay_road(0, high, &stroke) & FINE, 0);
        earlier.extend(stroke);
        assert_eq!(replay_road(0, [137, 127, high[2]], &earlier), 0, "owner refused");
        assert_eq!(replay_road(0, high, &earlier), 0, "peer refused");
        clear();
    }

    #[test]
    fn road_replay_only_committed_neighbour_strokes_change_a_seam() {
        sloped_road();
        let support = [137, 127, 20];
        let cap = [137, 128, 20];
        let asphalt = replay_road_block(0, support, &[]);
        let intact = replay_road_block(0, cap, &[]);
        assert_ne!(intact.0 & FINE, 0);
        let wood = kind(crate::kinds::WOOD, OWN) as i32;
        // The first stroke reaches 20,480 cells. The second reaches only
        // 2,048 but each mixed 8³ block costs 273 words. Either limit must
        // reject the whole stroke, including the last rows at the seam.
        for (shift, layers, width) in [(2, 5, 64), (3, 1, 32)] {
            let n = 1 << shift;
            let mut words = vec![shift + 1, layers * 64 + n * n];
            for y in 64..64 + layers {
                for z in 0..64 { words.extend([128 * n, (128 + width) * n, y * n, z * n, wood]); }
            }
            let cut = words.len();
            for y in 127 * n..128 * n {
                for z in 20 * n..21 * n { words.extend([137 * n, 138 * n, y, z, 0]); }
            }
            assert_eq!(replay_road_block(0, support, &words), asphalt, "owner accepted shift {shift}");
            assert_eq!(replay_road_block(0, cap, &words), intact, "refused stroke changed the cap at shift {shift}");
            if shift == 3 {
                // Each half fits alone. In order, the first half has already
                // spent the words needed by the stroke reaching the seam.
                let split = 2 + 32 * 5;
                let first = [vec![4, 32], words[2..split].to_vec()].concat();
                let last = [vec![4, 32 + n * n], words[split..].to_vec()].concat();
                assert_eq!(replay_road_block(0, cap, &last), (0, None));
                let both = [first, last].concat();
                assert_ne!(replay_road(0, [128, 64, 0], &both) & FINE, 0);
                assert_eq!(replay_road_block(0, support, &both), asphalt);
                assert_eq!(replay_road_block(0, cap, &both), intact);
            }
            let accepted = [vec![shift + 1, n * n], words[cut..].to_vec()].concat();
            words.extend(accepted);
            assert_eq!(replay_road_block(0, support, &words), (0, None));
            assert_eq!(replay_road_block(0, cap, &words), (0, None));
        }
        clear();
    }

    #[test]
    fn road_replay_fine_support_across_the_floor() {
        sloped_road();
        let cap = [137, 128, 20];
        let support = [137, 127, 20];
        let intact = replay_road_block(0, cap, &[]);
        assert_ne!(intact.0 & FINE, 0);
        let asphalt = replay_road(0, support, &[]) as i32;
        for shift in [2, 3] {
            let n = 1 << shift;
            let mut words = Vec::new();
            for material in [0, asphalt] {
                for y in 127 * n..128 * n {
                    words.extend([shift + 1, n]);
                    for z in 20 * n..21 * n {
                        words.extend([137 * n, 138 * n, y, z, material]);
                    }
                }
                assert_eq!(replay_road(0, support, &words), material as Kind);
                assert_eq!(replay_road_block(0, cap, &words), if material == 0 { (0, None) } else { intact });
            }
        }
        clear();
    }

    #[test]
    fn road_replay_last_fine_stroke_can_remove_support() {
        sloped_road();
        let cap = [142, 129, 20];
        let support = [142, 128, 20];
        let intact = replay_road_block(0, cap, &[]);
        assert_ne!(intact.0 & FINE, 0);
        for shift in [2, 3] {
            let n = 1 << shift;
            for mut words in [vec![], vec![1, 1, 160, 161, 150, 20, 0]] {
                words.extend([shift + 1, n * n]);
                for y in 128 * n..129 * n {
                    for z in 20 * n..21 * n {
                        words.extend([142 * n, 143 * n, y, z, 0]);
                    }
                }
                assert_eq!(replay_road_block(0, support, &words), (0, None));
                assert_eq!(replay_road_block(0, cap, &words), (0, None), "floating cap at shift {shift}");
                // Another stroke must start from the cleared column. Only
                // the explicitly painted subcells should survive.
                let wood = kind(crate::kinds::WOOD, OWN);
                words.extend([shift + 1, 1, 142 * n, 142 * n + 1, 129 * n, 20 * n, wood as i32]);
                let block = replay_road_block(0, cap, &words).1.unwrap();
                assert_eq!(block[0], wood);
                assert_eq!(block.iter().filter(|&&k| k != 0).count(), (8 / n).pow(3) as usize);
            }
        }
        clear();
    }

    #[test]
    fn road_replay_rebuilds_the_grade_before_the_next_stroke() {
        sloped_road();
        let wood = kind(crate::kinds::WOOD, OWN) as i32;
        let first = [3, 1, 160 * 4, 160 * 4 + 1, 120 * 4, 80, wood];
        let fill = [1, 1, 133, 134, 128, 20, wood];
        let cut = [3, 1, 133 * 4, 133 * 4 + 1, 127 * 4, 80, 0];
        let cell = [133, 127, 20];
        let mixed = [first, fill, cut].concat();
        let expected = replay_road_block(0, cell, &[fill, cut].concat()).1.unwrap();
        let got = replay_road_block(0, cell, &mixed).1.unwrap();
        assert_eq!(expected.iter().filter(|&&k| k == 0).count(), 8);
        assert!(got == expected, "a stale provisional carving survived under the fill");
        assert_eq!(replay_road_block(0, [160, 120, 20], &mixed).1.unwrap()[0], wood as Kind);
        clear();
    }

    #[test]
    fn road_replay_seam_follows_last_write() {
        sloped_road();
        let cap = [137, 128, 20];
        let intact = replay_road(0, cap, &[]);
        assert_ne!(intact & FINE, 0);
        let asphalt = replay_road(0, [137, 127, 20], &[]) as i32;
        for tag in [1, 2, 5] {
            let write = |y, k| if tag == 5 { vec![5, 1, 137, 138, y, y + 1, 20, 21, k] }
                else { vec![tag, 1, 137, 138, y, 20, k] };
            let mut words = write(127, 0);
            assert_eq!(replay_road(0, cap, &words), 0);
            words.extend(write(127, kind(crate::kinds::WOOD, OWN) as i32));
            assert_eq!(replay_road(0, cap, &words), 0, "wood cannot support an asphalt cap");
            words.extend(write(127, asphalt));
            assert_eq!(replay_road(0, cap, &words), intact, "restored support, tag {tag}");
            words.extend(write(128, 0));
            assert_eq!(replay_road(0, cap, &words), 0, "explicit cap cut, tag {tag}");
        }
        // A fill above the ceiling blocks carving only while it is still there.
        let road_cell = [133, 127, 20];
        let carved = replay_road(0, road_cell, &[]);
        assert_ne!(carved & FINE, 0);
        let mut words = vec![1, 1, 133, 134, 128, 20, asphalt];
        assert_eq!(replay_road(0, road_cell, &words) & FINE, 0);
        words.extend([1, 1, 133, 134, 128, 20, 0]);
        assert_eq!(replay_road(0, road_cell, &words), carved);
        clear();
    }

    #[test]
    fn road_replay_blast_agrees_with_support_material() {
        sloped_road();
        for distance in [18, 2] {
            let blast = [0, 137, 127, 20 + distance, 16, 0];
            let support = replay_road(0, [137, 127, 20], &blast);
            assert_eq!(support != 0, distance == 18);
            assert_eq!(replay_road(0, [137, 128, 20], &blast) != 0, support != 0);
        }
        clear();
    }

    #[test]
    fn road_replay_l1_stroke_through_centre_across_floor() {
        sloped_road();
        let cap = [137, 128, 11];
        let intact = replay_road(1, cap, &[]);
        assert_ne!(intact & FINE, 0);
        for shift in [2, 3] {
            for offset in [0, 1] {
                let x = 137 << shift;
                let stroke = [shift + 1, 1, x, x + 1, (127 << shift) + offset, 11 << shift, 0];
                assert_eq!(replay_road(1, [137, 127, 11], &stroke) == 0, offset == 0);
                assert_eq!(replay_road(1, cap, &stroke), if offset == 0 { 0 } else { intact });
            }
        }
        clear();
    }

    #[test]
    fn road_replay_mixed_strokes_preserve_owned_cells_and_recheck_carvings() {
        sloped_road();
        let wood = kind(crate::kinds::WOOD, OWN) as i32;
        let first = [3, 1, 160 * 4, 160 * 4 + 1, 140 * 4, 80, wood];
        let mut words = first.to_vec();
        words.extend([5, 1, 137, 138, 127, 129, 20, 21, 0]);
        words.extend([3, 1, 137 * 4, 137 * 4 + 1, 128 * 4, 80, wood]);
        assert_eq!(material(replay_road(0, [137, 128, 20], &words)), crate::kinds::WOOD);
        let road_cell = [143, 129, 20];
        assert_ne!(replay_road(0, road_cell, &[]) & FINE, 0);
        let fill = [1, 1, 143, 144, 130, 20, wood];
        assert_eq!(replay_road(0, road_cell, &[first, fill].concat()), replay_road(0, road_cell, &fill));
        clear();
    }

    /// Broad 10 cm road cuts (`Edit::Runs`, `Edit::Boxes`, and `Edit::Ball` blasts) at L0 and L1 must skip fine
    /// asphalt grading on cut columns, leave zero floating sub-cell wafers above emptied 10 cm road cells (including
    /// across a sector Y boundary `g == low_y - 1` and beneath settled rubble), skip fine kerb slivers on cut kerbs,
    /// and preserve smooth grading on adjacent uncut roads, pavements, and user `Edit::Fine` (#1418).
    #[test]
    fn broad_road_cuts_skip_fine_caps_and_preserve_intact_grading() {
        use crate::kinds::{BRICK, FINE, RUBBLE, WOOD};
        use crate::scratch::{BoxRun, Run};
        use crate::tree::Whole;
        use crate::{Edit, fill};

        let mut bytes = pack();
        // Steep 20% slope along x (`100 + i * 2` per 10-cell grid step => +0.2 cell/cell) so road_top4 alternates
        // between carving `g` and padding `g + 1`, and crosses the sector Y boundary `y = 128` around x = 140.
        for j in 0..65usize {
            for i in 0..65usize {
                let h = 100i16 + (i as i16) * 2;
                let off = 64 + (j * 65 + i) * 2;
                bytes[off..off + 2].copy_from_slice(&h.to_le_bytes());
            }
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);
        // Diagonal kerb across sector (1, 1, 1) (x=64..128, z=64..128) to test cut vs intact kerbs too.
        assert_eq!(take_kerbs(&[(false, vec![[70, 90], [120, 120]])]), 1);

        // 1. L0 exact 10 cm cut (`Edit::Runs` clearing y <= g) over road strip x in 72..108, z in 68..86.
        let mut runs = Vec::new();
        for z in 68..86i32 {
            for x in 72..108i32 {
                let g = ground(x, z);
                for y in g - 6..=g {
                    runs.push(Run { x0: x, x1: x + 1, y, z, kind: 0 });
                }
            }
        }
        let mut intact = Scratch::new();
        intact.finer = true;
        fill(&mut intact, 1, 1, 1, 0, &[]);

        let mut cut = Scratch::new();
        cut.finer = true;
        fill(&mut cut, 1, 1, 1, 0, &[Edit::Runs(runs.clone())]);

        let mut checked_padded = 0usize;
        for z in 68..86i32 {
            for x in 72..108i32 {
                let g = ground(x, z);
                let (cx, cz) = ((x - 64) as usize, (z - 64) as usize);
                let lgy = (g - 64) as usize;
                let lcap = (g + 1 - 64) as usize;
                assert_eq!(cut.cells[at(cx, lgy, cz)], 0, "cut road cell ({x},{g},{z}) must be air");
                assert_eq!(cut.cells[at(cx, lcap, cz)], 0, "no floating fine cap above cut road ({x},{},{z})", g + 1);
                assert!(!cut.fine_of.contains_key(&(at(cx, lgy, cz) as u32)), "cut road cell must not hold a fine block");
                assert!(!cut.fine_of.contains_key(&(at(cx, lcap, cz) as u32)), "cell above cut road must not hold a fine block");
                if surface4(x, z) > (g + 1) * 4 {
                    assert_ne!(intact.cells[at(cx, lcap, cz)] & FINE, 0, "intact sloped road keeps padded grade cap");
                    checked_padded += 1;
                }
            }
        }
        assert!(checked_padded > 100, "expected sloped road columns with padded caps, got {checked_padded}");
        assert!(
            cut.fine_of.len() + checked_padded <= intact.fine_of.len(),
            "broad cut must avoid allocating fine blocks on cut road columns (cut={}, intact={})",
            cut.fine_of.len(),
            intact.fine_of.len()
        );

        // Adjacent uncut road columns & uncut pavement columns retain full fine grading.
        let mut intact_road_fine = 0usize;
        let mut intact_pave_fine = 0usize;
        for z in 64..128i32 {
            for x in 112..126i32 {
                let g = ground(x, z);
                let top_mat = material(top(x, z));
                let (cx, cz) = ((x - 64) as usize, (z - 64) as usize);
                let has_fine = (g..=g + 2)
                    .filter(|&y| (64..128).contains(&y))
                    .any(|y| cut.cells[at(cx, (y - 64) as usize, cz)] & FINE != 0);
                if has_fine {
                    if top_mat == ASPHALT { intact_road_fine += 1; }
                    if top_mat == CONCRETE { intact_pave_fine += 1; }
                }
            }
        }
        assert!(intact_road_fine > 20, "uncut road columns must keep smooth fine grading ({intact_road_fine})");
        assert!(intact_pave_fine > 20, "non-asphalt pavement columns must keep smooth fine grading ({intact_pave_fine})");

        // 2. L0 `Edit::Boxes` cut through the diagonal kerb (x in 80..92, z in 94..106) leaves zero floating kerb slivers.
        let kerb_box = BoxRun { x0: 80, x1: 92, y0: 110, y1: 120, z0: 94, z1: 106, kind: 0 };
        let mut kerb_cut = Scratch::new();
        kerb_cut.finer = true;
        fill(&mut kerb_cut, 1, 1, 1, 0, &[Edit::Boxes(vec![kerb_box])]);
        for z in 94..106i32 {
            for x in 80..92i32 {
                let g = ground(x, z);
                let (cx, cz) = ((x - 64) as usize, (z - 64) as usize);
                for y in g..=g + 2 {
                    if (64..128).contains(&y) {
                        assert_eq!(kerb_cut.cells[at(cx, (y - 64) as usize, cz)], 0, "cut kerb ({x},{y},{z}) must leave no fine sliver");
                    }
                }
            }
        }

        // 3. Sector Y-boundary cut (`g == 127`, padded cap would land at `y == 128` = `cy == 0` of sector `sy = 2`):
        // find a road column where `ground(x, z) == 127` and `surface4(x, z) > 128 * 4`.
        let mut seam_col = None;
        'seam: for z in 10..60i32 {
            for x in 128..190i32 {
                if ground(x, z) == 127 && surface4(x, z) > 128 * 4 {
                    seam_col = Some((x, z));
                    break 'seam;
                }
            }
        }
        let (sx_col, sz_col) = seam_col.expect("20% sloped pack must cross y=127->128 with a padded grade cap");
        let mut seam_intact = Scratch::new();
        seam_intact.finer = true;
        fill(&mut seam_intact, 2, 2, 0, 0, &[]);
        assert_ne!(
            seam_intact.cells[at((sx_col - 128) as usize, 0, sz_col as usize)] & FINE,
            0,
            "intact sector (2,2,0) must have padded grade cap at cy=0"
        );
        // Cut stops at y1 = 128 (clears y = 120..128, i.e., up to g = 127, not entering sy = 2's y >= 128).
        let seam_box = BoxRun { x0: sx_col - 2, x1: sx_col + 3, y0: 120, y1: 128, z0: sz_col - 2, z1: sz_col + 3, kind: 0 };
        let mut seam_cut = Scratch::new();
        seam_cut.finer = true;
        fill(&mut seam_cut, 2, 2, 0, 0, &[Edit::Boxes(vec![seam_box])]);
        assert_eq!(
            seam_cut.cells[at((sx_col - 128) as usize, 0, sz_col as usize)],
            0,
            "sector Y-boundary cut clearing y=127 must suppress floating cap at y=128 (cy=0)"
        );

        // 4. Rubble landed on a carved road cell (`y == g`, `surface4 < (g + 1) * 4`) suppresses under-rubble carving.
        let mut carved_col = None;
        'carved: for z in 68..86i32 {
            for x in 72..108i32 {
                let g = ground(x, z);
                if surface4(x, z) < (g + 1) * 4 {
                    carved_col = Some((x, g, z));
                    break 'carved;
                }
            }
        }
        let (rx, rg, rz) = carved_col.expect("sloped road must have carved top columns");
        let check_rubble = |encoded: bool| {
            let words = [3, 1, 0, 1, 0, 0, kind(WOOD, OWN) as i32,
                1, 1, rx, rx + 1, rg + 1, rz, (kind(BRICK, grey(4)) | RUBBLE) as i32];
            let mut s = Scratch::new();
            s.finer = true;
            if encoded {
                crate::fill_encoded(&mut s, 1, 1, 1, 0, &words, &mut vec![], &mut vec![]);
            } else {
                fill(&mut s, 1, 1, 1, 0, &crate::read_edits(&words));
            }
            s.cells[at((rx - 64) as usize, (rg - 64) as usize, (rz - 64) as usize)]
        };
        assert_eq!(check_rubble(false), check_rubble(true), "out-of-sector stroke prematurely graded the road");
        let rubble = Edit::Runs(vec![Run { x0: rx, x1: rx + 1, y: rg + 1, z: rz, kind: kind(BRICK, grey(4)) | RUBBLE }]);
        let mut with_rubble = Scratch::new();
        with_rubble.finer = true;
        fill(&mut with_rubble, 1, 1, 1, 0, &[rubble]);
        assert_eq!(
            with_rubble.cells[at((rx - 64) as usize, (rg - 64) as usize, (rz - 64) as usize)] & FINE,
            0,
            "carved road cell under settled rubble must stay solid 10 cm with no air gap"
        );

        // 5. Blast (`Edit::Ball`) + user `Edit::Fine` in the same sector: blast leaves no floating cap, user Fine survives.
        let (bx, bz) = (90i32, 76i32);
        let bg = ground(bx, bz);
        let ufx = 112i32;
        let ufy = ground(ufx, 76) + 3;
        let user_fine = Edit::Fine(
            vec![Run { x0: ufx * 4, x1: ufx * 4 + 2, y: ufy * 4, z: 76 * 4, kind: kind(WOOD, OWN) }],
            2,
        );
        let mut blast_and_fine = Scratch::new();
        blast_and_fine.finer = true;
        fill(&mut blast_and_fine, 1, 1, 1, 0, &[Edit::Ball { centre: [bx, bg, bz], radius: 14, kind: 0 }, user_fine]);
        for z in (bz - 18).max(64)..=(bz + 18).min(127) {
            for x in (bx - 18).max(64)..=(bx + 18).min(127) {
                let g = ground(x, z);
                if !(64..127).contains(&g) { continue; }
                let (cx, cz) = ((x - 64) as usize, (z - 64) as usize);
                if blast_and_fine.cells[at(cx, (g - 64) as usize, cz)] == 0 && surface4(x, z) > (g + 1) * 4 {
                    assert_eq!(
                        blast_and_fine.cells[at(cx, (g + 1 - 64) as usize, cz)],
                        0,
                        "blast crater rim ({x},{g},{z}) must not leave floating fine cap"
                    );
                }
            }
        }
        assert_eq!(
            material(blast_and_fine.cells[at((ufx - 64) as usize, (ufy - 64) as usize, 76 - 64)]),
            WOOD,
            "user Edit::Fine must still apply alongside road blast"
        );

        // 6. L1 (`lod == 1`, 20 cm cells) road cut must also skip coarse_grade_rows caps over emptied coarse road cells.
        let l1_box = BoxRun { x0: 280, x1: 340, y0: 130, y1: 185, z0: 20, z1: 80, kind: 0 };
        let mut l1_cut = Scratch::new();
        l1_cut.finer = true;
        fill(&mut l1_cut, 2, 1, 0, 1, &[Edit::Boxes(vec![l1_box])]);
        for cz in 12..38usize {
            for cx in 14..40usize {
                for cy in 1..60usize {
                    let wy = (64 + cy as i32) * 2;
                    if wy >= 134 && wy < 180 {
                        assert_eq!(l1_cut.cells[at(cx, cy, cz)], 0, "L1 cut ({cx},{cy},{cz}) must not leave floating grade cap");
                    }
                }
            }
        }

        // Unrelated edits must leave *every* graded kerb, road and raised pavement unchanged.
        for (sx, sy, sz, lod) in [(1, 1, 1, 0), (0, 0, 0, 1), (0, 1, 0, 1)] {
            let mut before = Scratch::new();
            before.finer = true;
            fill(&mut before, sx, sy, sz, lod, &[]);
            let mut after = Scratch::new();
            after.finer = true;
            let far = Run { x0: 64, x1: 65, y: 300, z: 70, kind: 0 };
            fill(&mut after, sx, sy, sz, lod, &[Edit::Runs(vec![far])]);
            let changed = before.cells.iter().zip(&after.cells).filter(|(a, b)| a != b).count();
            assert_eq!(changed, 0, "unrelated edit altered {changed} cells at L{lod}, sy={sy}");
            for (i, slot) in &before.fine_of {
                assert_eq!(before.fine[*slot as usize], after.fine[after.fine_of[i] as usize]);
            }
            if lod == 1 && sy == 0 {
                // At L1 a fine stroke through the cell centre replaces the entire graded cell.
                let i = *before.fine_of.keys().min().unwrap() as usize;
                let [x, y, z] = [(i % SIDE) as i32, (i / SIDE / SIDE) as i32, (i / SIDE % SIDE) as i32].map(|a| a * 8 + 4);
                let wood = kind(WOOD, OWN);
                let stroke = Run { x0: x, x1: x + 1, y, z, kind: wood };
                fill(&mut after, sx, sy, sz, lod, &[Edit::Fine(vec![stroke], 2)]);
                assert_eq!(after.cells[i], wood, "L1 stroke replaced by grading");
                crate::fill_encoded(&mut after, sx, sy, sz, lod, &[3, 1, x, x + 1, y, z, wood as i32], &mut vec![], &mut vec![]);
                assert_eq!(after.cells[i], wood, "encoded L1 stroke replaced by grading");
                let mut base = Scratch::new();
                base.finer = true;
                base.start(sx, sy, sz, lod);
                make_base(&mut base);
                // The author's value can match the ungraded cell. A deliberate
                // empty cell must stay empty even where grading would raise it.
                for empty in [true, false] {
                    let i = before.fine_of.keys().map(|&v| v as usize).filter(|&i| (base.cells[i] == 0) == empty).min().unwrap();
                    let [x, y, z] = [(i % SIDE) as i32, (i / SIDE / SIDE) as i32, (i / SIDE % SIDE) as i32].map(|a| a * 8 + 4);
                    let words = [3, 1, x, x + 1, y, z, base.cells[i] as i32];
                    for encoded in [false, true] {
                        if encoded {
                            crate::fill_encoded(&mut after, sx, sy, sz, lod, &words, &mut vec![], &mut vec![]);
                        } else {
                            fill(&mut after, sx, sy, sz, lod, &crate::read_edits(&words));
                        }
                        assert_eq!(after.cells[i], base.cells[i], "same-kind L1 stroke replaced by grading, encoded={encoded}");
                    }
                }
            }
        }

        // Reversing independent authored fine and coarse edits cannot resurrect a procedural cap.
        let paint = [ufx * 4, ufx * 4 + 2, ufy * 4, 76 * 4, kind(WOOD, OWN) as i32];
        let mut mixed = vec![3, 1];
        mixed.extend(paint);
        mixed.extend([1, runs.len() as i32]);
        for r in &runs { mixed.extend([r.x0, r.x1, r.y, r.z, r.kind as i32]); }
        for encoded in [false, true] {
            let mut result = Scratch::new();
            result.finer = true;
            if encoded {
                crate::fill_encoded(&mut result, 1, 1, 1, 0, &mixed, &mut vec![], &mut vec![]);
            } else {
                fill(&mut result, 1, 1, 1, 0, &crate::read_edits(&mixed));
            }
            assert_eq!(material(result.cells[at((ufx - 64) as usize, (ufy - 64) as usize, 12)]), WOOD);
            for z in 68..86 {
                for x in 72..108 {
                    let i = at((x - 64) as usize, (ground(x, z) - 63) as usize, (z - 64) as usize);
                    assert_eq!(result.cells[i], 0, "cap above later cut at {x},{z}, encoded={encoded}");
                    assert!(!result.fine_of.contains_key(&(i as u32)));
                }
            }
        }
        let mut edge = EditBoundary::new();
        let mut coarse = Scratch::new();
        coarse.start(0, 0, 0, 1);
        let mut b = BoxRun { x0: 0, x1: 2, y0: -1, y1: -1, z0: 0, z1: 2, kind: 0 };
        edge.boxes(&mut coarse, &[b]);
        assert!(!edge.below_cut(0, 0));
        b.y1 = 0;
        b.kind = kind(WOOD, OWN);
        edge.boxes(&mut coarse, &[b]);
        assert!(!edge.below_cut(0, 0));
        b.kind = 0;
        // At the survey edge this half-box covers air above the ground
        // band. The guard must make the same decision as the owning sector.
        let mut owner = Scratch::new();
        owner.start(0, -1, 0, 1);
        owner.cells[at(0, 63, 0)] = kind(WOOD, OWN);
        owner.boxes(&[b]);
        edge.boxes(&mut coarse, &[b]);
        assert_eq!(edge.below_kind(0, 0), Some(owner.cells[at(0, 63, 0)]));
        b.y0 = -2;
        edge.boxes(&mut coarse, &[b]);
        assert!(edge.below_cut(0, 0));

        // 7. Wire-encoded `make_sector` (`fill_encoded`) must match `fill` bit-for-bit on broad cuts.
        let mut words = vec![1i32, runs.len() as i32];
        for r in &runs {
            words.extend([r.x0, r.x1, r.y, r.z, r.kind as i32]);
        }
        crate::fine_cells(1);
        unsafe { std::ptr::copy_nonoverlapping(words.as_ptr(), crate::edits_room(words.len()), words.len()) };
        let enc_words = crate::make_sector(1, 1, 1, 0);
        assert!(enc_words > 1);
        let enc_tree = unsafe { std::slice::from_raw_parts(crate::tree_words(), enc_words) }.to_vec();
        let mut dir_tree = Vec::new();
        let Whole::Tree(dir_words) = crate::tree::encode_fine(&cut.cells, &cut.fine_of, &cut.fine, &mut dir_tree) else {
            panic!("expected tree");
        };
        assert_eq!(enc_words, dir_words);
        assert_eq!(enc_tree, dir_tree, "fill_encoded and fill must produce identical trees on broad road cuts");
        crate::edits_room(0);
        crate::fine_cells(0);
        KERBS.with_borrow_mut(|k| *k = Kerbs::default());
        clear();
    }

    #[test]
    fn kerbs_reject_bad_bytes() {
        assert_eq!(take_kerbs(&[(false, vec![[0, 0], [50, 0]])]), 1);
        for bad in [
            vec![1, 2, 3, 4],
            [0x4252_454bi32, 2, 0, 0].into_iter().flat_map(i32::to_le_bytes).collect(),
            [0x4252_454bi32, 1, -1, 0].into_iter().flat_map(i32::to_le_bytes).collect(),
            [0x4252_454bi32, 1, 1, 2].into_iter().flat_map(i32::to_le_bytes).collect(),
        ] {
            ROOM.with_borrow_mut(|r| *r = bad);
            assert_eq!(kerbs(), -1);
        }
        // Previous valid kerb stayed loaded after rejections.
        assert!(KERBS.with_borrow(|k| k.signed_distance(25.0, 2.0).is_some_and(|d| d > 1.5)));
        clear();
    }

    #[test]
    fn skybridges_over_roads_stay_open_underneath_and_keep_normal_houses_solid() {
        // Pack spanning 0..400 in x and z (40 m x 40 m), ground at y = 20, roof at y = 90 (7 m above ground).
        // Road runs east-west across z in 150..250 (tstep=5 -> row 30..50).
        // Building 0: Pier-39-like L-shaped narrow skybridge (3 m wide) crossing north-south across the road
        //   from (100..130, 40..280) and turning east along (130..250, 250..280) over pavement.
        // Building 1: Normal 5 m wide corner-lot house at (300..350, 40..145), ROAD only on its south side,
        //   YARD on its east and west sides -> must NOT be treated as a skybridge.
        let (gw, gstep, tw, tstep) = (41i32, 10i32, 80i32, 5i32);
        let mut bytes = Vec::new();
        let b0_verts: &[[i32; 3]] = &[
            [100, 40, (18 << 24) | 3],
            [130, 40, (18 << 24) | 3],
            [130, 250, (18 << 24) | 3],
            [250, 250, (18 << 24) | 3],
            [250, 280, (18 << 24) | 3],
            [100, 280, (18 << 24) | 3 | 4],
        ];
        let b1_verts: &[[i32; 3]] = &[
            [300, 40, 3],
            [350, 40, 3],
            [350, 145, 3],
            [300, 145, 3 | 4],
        ];
        let nb = 2i32;
        let nv = (b0_verts.len() + b1_verts.len()) as i32;
        for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, nb, nv, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(20i16.to_le_bytes()); }
        for _ in 0..(tw * tw) { bytes.extend(90i16.to_le_bytes()); }
        for r in 0..tw {
            for c in 0..tw {
                let z = r * tstep;
                let x = c * tstep;
                let cls = if (150..250).contains(&z) {
                    ROAD
                } else if x >= 270 {
                    YARD
                } else {
                    PAVEMENT
                };
                bytes.push(cls);
            }
        }
        bytes.extend(vec![1u8; (tw * tw) as usize]); // tint
        let wall = kind(PLASTER, grey(2)) as u32;
        let trim = kind(PLASTER, grey(1)) as u32;
        let style = 30u32 | (30u32 << 8);
        // Building 0
        for w in [0i32, b0_verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
        // Building 1
        for w in [b0_verts.len() as i32, b1_verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
        for v in b0_verts.iter().chain(b1_verts.iter()) {
            for c in v { bytes.extend(c.to_le_bytes()); }
        }
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
        // 1. Over the road under the N-S skybridge leg (115, 200): open air up to g+47, bridge deck from g+48..90, footing at ground.
        assert_eq!(kind_single(115, 35, 200), 0, "roadway under skybridge must be open air at car height");
        assert_eq!(kind_single(115, 67, 200), 0, "roadway under skybridge must stay clear up to 4.7 m");
        assert_ne!(kind_single(115, 70, 200), 0, "elevated skybridge deck must exist at 5.0 m");
        assert_eq!(footing(115, 200).0, 21, "footing under skybridge must be the road surface, not the roof");
        // 2. Connected E-W skybridge leg over pavement (200, 265): also elevated and clear underneath.
        assert_eq!(kind_single(200, 35, 265), 0, "connected L-leg of skybridge must be open underneath");
        assert_ne!(kind_single(200, 70, 265), 0, "connected L-leg deck must exist overhead");
        // 3. Just outside the skybridge edge (135, 200): no storefront awning on skybridge side.
        assert_eq!(kind_single(135, 52, 200), 0, "no storefront awning on skybridge side");
        // 4. Normal 5 m wide house beside road (325, 90): solid down to ground, footing on roof.
        assert_ne!(kind_single(325, 35, 90), 0, "normal narrow house must remain solid at ground floor");
        assert_eq!(footing(325, 90).0, 91, "normal narrow house footing must stay on roof");
        clear();
    }

    #[test]
    fn a_house_alone_between_two_roads_along_it_is_not_a_skybridge() {
        // The Presidio's houses on Sherman Road and Simonds Loop (#425): no parcels, so the ground under and round
        // them is PAVEMENT, and each stands alone (a ring of four corners) 22 m long and 8.8 m deep, 9 m tall, between
        // two roads that run along its long walls and on past both its ends. Detected as a skybridge, it hung on
        // pillars over asphalt.
        let (gw, gstep, tw, tstep) = (41i32, 10i32, 80i32, 5i32);
        let verts: &[[i32; 3]] = &[[90, 160, 3], [310, 160, 3], [310, 248, 3], [90, 248, 3 | 4]];
        let mut bytes = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, verts.len() as i32, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(20i16.to_le_bytes()); }
        for _ in 0..(tw * tw) { bytes.extend(110i16.to_le_bytes()); }
        for r in 0..tw {
            let z = r * tstep;
            for _ in 0..tw {
                bytes.push(if !(140..270).contains(&z) { ROAD } else { PAVEMENT });
            }
        }
        bytes.extend(vec![1u8; (tw * tw) as usize]);
        let wall = kind(PLASTER, grey(2)) as u32;
        let trim = kind(PLASTER, grey(1)) as u32;
        let style = 30u32 | (30u32 << 8);
        for w in [0i32, verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
        for v in verts { for c in v { bytes.extend(c.to_le_bytes()); } }
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
        assert!(PACKS.with_borrow(|p| p[0].skybridges.is_empty()), "a house alone between two roads must not be a skybridge");
        for &(x, z) in &[(200, 204), (120, 180), (290, 230)] {
            assert_ne!(kind_single(x, 35, z), 0, "the house must stand solid on the ground at ({x}, {z}), not on pillars");
            assert_ne!(material(top(x, z)), ASPHALT, "no asphalt in the house at ({x}, {z})");
            assert_eq!(footing(x, z).0, 111, "footing on the house is its roof at ({x}, {z})");
        }
        clear();
    }

    fn wide_skybridge_tile(rise_per_metre: i16, gw: i32) -> Vec<u8> {
        // Reproduces Two Embarcadero Center's 9.5 m wide landscaped pedestrian skybridge over Davis St:
        // - Road runs N-S across x in 120..280 (16 m wide), ground at y = 25.
        // - Skybridge spans E-W across x in 60..355 (29.5 m long), z in 150..245 (9.5 m wide),
        //   with a collinear split + duplicate vertex on the north edge (60 -> 325 -> 325 -> 355).
        // - Middle walkway slab sits at y = 81 (5.6 m above ground) between 8.0 m (y = 105) planter edges.
        // `gw` is the ground grid's samples a side, 10 cells apart; 41 covers the whole class grid.
        let (gstep, tw, tstep) = (10i32, 80i32, 5i32);
        let verts: &[[i32; 3]] = &[
            [60, 150, 3],
            [325, 150, 3],
            [325, 150, 3],
            [355, 150, 3],
            [355, 245, 3],
            [60, 245, 3 | 4],
        ];
        let mut bytes = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, verts.len() as i32, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for r in 0..gw {
            for _ in 0..gw {
                bytes.extend((25 + r as i16 * rise_per_metre).to_le_bytes());
            }
        }
        for r in 0..tw {
            let z = r * tstep;
            let roof_y: i16 = if (185..215).contains(&z) { 81 } else { 105 };
            for _ in 0..tw { bytes.extend((roof_y + (z as i16 + 5) * rise_per_metre / 10).to_le_bytes()); }
        }
        for r in 0..tw {
            let z = r * tstep;
            for c in 0..tw {
                let x = c * tstep;
                let inside_bridge = (60..355).contains(&x) && (150..245).contains(&z);
                let cls = if (120..280).contains(&x) && !inside_bridge {
                    ROAD
                } else if (80..320).contains(&x) {
                    PAVEMENT
                } else {
                    YARD
                };
                bytes.push(cls);
            }
        }
        bytes.extend(vec![4u8; (tw * tw) as usize]);
        let wall = kind(CONCRETE, grey(5)) as u32;
        let trim = kind(CONCRETE, grey(4)) as u32;
        let style = 34u32 | (34u32 << 8);
        for w in [0i32, verts.len() as i32, wall as i32, trim as i32, style as i32, 25] { bytes.extend(w.to_le_bytes()); }
        for v in verts { for c in v { bytes.extend(c.to_le_bytes()); } }

        bytes
    }

    #[test]
    fn a_building_between_two_legs_of_a_steep_switchback_stays_solid() {
        // The opposing road samples differ by 8.7 m over 14.5 m. The high roof of the
        // building between them gives clearance, so the old detector accepted the road pair.
        let bytes = wide_skybridge_tile(6, 41);
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
        assert_ne!(material(top(200, 195)), ASPHALT, "the slope between the roads keeps its own surface");
        assert_ne!(kind_single(200, 155, 195), 0, "the building stays solid at ground level");
        clear();
    }

    #[test]
    fn a_flat_skybridge_whose_far_road_is_past_the_loaded_ground_still_opens() {
        // The ground stops at z = 260, short of the south road probes at z = 270, as at a tile seam
        // before the neighbour loads. The class grid still says road there.
        let bytes = wide_skybridge_tile(0, 27);
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
        assert_eq!(kind_single(200, 40, 198), 0, "open air at car height under the bridge");
        clear();
    }

    #[test]
    fn wide_skybridge_with_split_edge_stays_open_and_paints_asphalt_across_full_width() {
        let bytes = wide_skybridge_tile(0, 41);
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        // 1. Open air at car/truck height across the entire 9.5 m width, including near edges and the split 3 m tail.
        for &(x, z) in &[(200, 160), (200, 198), (200, 235), (340, 198)] {
            assert_eq!(kind_single(x, 40, z), 0, "must be open air at car height at ({x}, {z})");
            assert_eq!(kind_single(x, 70, z), 0, "must stay clear up to 4.5 m at ({x}, {z})");
            assert_eq!(footing(x, z).0, 26, "footing under wide skybridge must be road level at ({x}, {z})");
        }
        // 2. Both the 5.6 m middle pedestrian walkway deck and the 8.0 m planter edges remain solid overhead.
        assert_ne!(kind_single(200, 76, 198), 0, "5.6 m pedestrian walkway deck must stay solid (no center slot)");
        assert_ne!(kind_single(200, 95, 165), 0, "8.0 m raised planter side wall must exist overhead");
        // 3. Asphalt continues beneath the entire 9.5 m width (including near north/south edges, proving centerline projection).
        for &z in &[160, 198, 235] {
            assert_eq!(material(kind_single(200, 25, z)), ASPHALT, "ground under wide skybridge must stay asphalt at z={z}");
        }
        clear();
    }

    #[test]
    fn skybridge_straddling_tile_seam_opens_in_both_load_orders() {
        // Two adjacent 20 m tiles split at z = 200 (tile A: z=0..200 with margin to 220; tile B: z=200..400 with margin to 180).
        // An 8.4 m wide skybridge spans x=30..250, z=185..269 (crossing a N-S road at x=60..220).
        // Tile A alone cannot see the road south of z=269 (its raster ends at z=220), so cross-pack refresh must open
        // tile A's northernmost 1.5 m regardless of whether A or B loads first.
        let make_tile = |gz0: i32, tz0: i32| -> Vec<u8> {
            let (gw, gstep, tw, tstep) = (21i32, 10i32, 48i32, 5i32); // 200 cells ground, 240 cells top (20 cell margin each side)
            let verts: &[[i32; 3]] = &[
                [30, 185, 3],
                [250, 185, 3],
                [250, 269, 3],
                [30, 269, 3 | 4],
            ];
            let mut bytes = Vec::new();
            for w in [0x3159_4142i32, 0, gz0, 200, gstep, gw, 0, gz0, tstep, tw, 0, tz0, 1, verts.len() as i32, 0, 0] {
                bytes.extend(w.to_le_bytes());
            }
            for _ in 0..(gw * gw) { bytes.extend(25i16.to_le_bytes()); }
            for _ in 0..(tw * tw) { bytes.extend(105i16.to_le_bytes()); }
            for r in 0..tw {
                let z = tz0 + r * tstep;
                for c in 0..tw {
                    let x = c * tstep;
                    let inside = (30..250).contains(&x) && (185..269).contains(&z);
                    let cls = if (60..220).contains(&x) && !inside { ROAD } else { PAVEMENT };
                    bytes.push(cls);
                }
            }
            bytes.extend(vec![4u8; (tw * tw) as usize]);
            let wall = kind(CONCRETE, grey(5)) as u32;
            let trim = kind(CONCRETE, grey(4)) as u32;
            let style = 34u32 | (34u32 << 8);
            for w in [0i32, verts.len() as i32, wall as i32, trim as i32, style as i32, 25] { bytes.extend(w.to_le_bytes()); }
            for v in verts { for c in v { bytes.extend(c.to_le_bytes()); } }
            bytes
        };
        let tile_a = make_tile(0, -20);
        let tile_b = make_tile(200, 180);

        for order in [[&tile_a, &tile_b], [&tile_b, &tile_a]] {
            clear();
            for tile in order {
                let at = room(tile.len());
                unsafe { std::ptr::copy_nonoverlapping(tile.as_ptr(), at, tile.len()) };
                assert!(load() > 0);
            }
            // Both sides of the z = 200 tile seam (z = 192 inside tile A, z = 208 inside tile B) stay open and paved.
            for &z in &[192, 199, 201, 230] {
                assert_eq!(kind_single(140, 40, z), 0, "seam curtain wall at z={z}");
                assert_ne!(kind_single(140, 80, z), 0, "elevated deck missing at z={z}");
                assert_eq!(material(kind_single(140, 25, z)), ASPHALT, "road asphalt missing at z={z}");
            }
        }
        clear();
    }

    #[test]
    fn wide_skybridge_detector_keeps_private_lot_and_short_buildings_solid() {
        // Building 0: 12 m wide private-lot building (YARD underneath) sitting between two parallel roads
        //   (roads on north & south, touching only at corners/edges) -> must stay solid.
        // Building 1: Short 4.5 m tall 1-story park clubhouse (10 m wide) flanked by two parallel roads
        //   -> roof < g + SKYBRIDGE_CLEAR + 8, must stay solid (never evaporate).
        let (gw, gstep, tw, tstep) = (41i32, 10i32, 80i32, 5i32);
        let b0_verts: &[[i32; 3]] = &[
            [40, 100, 3],
            [180, 100, 3],
            [180, 220, 3],
            [40, 220, 3 | 4],
        ];
        let b1_verts: &[[i32; 3]] = &[
            [240, 100, 3],
            [360, 100, 3],
            [360, 200, 3],
            [240, 200, 3 | 4],
        ];
        let nv = (b0_verts.len() + b1_verts.len()) as i32;
        let mut bytes = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 2, nv, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(20i16.to_le_bytes()); }
        for _r in 0..tw {
            for c in 0..tw {
                let x = c * tstep;
                // Building 0 is 10 m tall (y=120); Building 1 is 4.5 m tall (y=65, below skybridge deck minimum).
                let roof_y: i16 = if x < 210 { 120 } else { 65 };
                bytes.extend(roof_y.to_le_bytes());
            }
        }
        for r in 0..tw {
            let z = r * tstep;
            for c in 0..tw {
                let x = c * tstep;
                let cls = if x < 210 {
                    // Building 0 sits on a private YARD lot; narrow road touches only near x=40..55 on both sides.
                    if (40..55).contains(&x) && !(100..220).contains(&z) {
                        ROAD
                    } else if (100..220).contains(&z) {
                        YARD
                    } else {
                        PAVEMENT
                    }
                } else {
                    // Building 1 is flanked by parallel roads on both z < 100 and z >= 200.
                    if !(100..200).contains(&z) { ROAD } else { PAVEMENT }
                };
                bytes.push(cls);
            }
        }
        bytes.extend(vec![1u8; (tw * tw) as usize]);
        let wall = kind(PLASTER, grey(2)) as u32;
        let trim = kind(PLASTER, grey(1)) as u32;
        let style = 30u32 | (30u32 << 8);
        for w in [0i32, b0_verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
        for w in [b0_verts.len() as i32, b1_verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
        for v in b0_verts.iter().chain(b1_verts.iter()) { for c in v { bytes.extend(c.to_le_bytes()); } }

        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
        assert_ne!(kind_single(110, 40, 160), 0, "private-lot building must stay solid at ground floor");
        assert_ne!(kind_single(300, 40, 150), 0, "short 4.5 m park building must stay solid and never vanish");
        clear();
    }

    #[test]
    fn elevated_bridge_supports_vehicles_above_and_underneath_and_reclassifies_steep_cliffs() {
        // Build a pack with flat ground at y=100 on left half and a sheer 120% embankment cliff on right half (x=400..500)
        let mut bytes = Vec::new();
        let (gw, tw, gstep, tstep) = (65i32, 128i32, 10i32, 5i32);
        for v in [0x3159_4142i32, 0, 0, 640, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        for _ in 0..gw {
            for i in 0..gw {
                // Flat y=100 for i<=40, then sheer 12 cells/m (120% slope) cliff rising to y=220 for i=40..50
                let h = if i <= 40 { 100 } else if i <= 50 { 100 + (i - 40) * 12 } else { 220 };
                bytes.extend((h as i16).to_le_bytes());
            }
        }
        bytes.extend(vec![NONE; (tw * tw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        bytes.extend(vec![ROAD; (tw * tw) as usize]);
        bytes.extend(vec![8u8; (tw * tw) as usize]);
        clear();
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);

        // 1. Without any motorway bridge nearby, even a steep city hill street stays smooth ASPHALT (never regressing Telegraph Hill!)
        assert_eq!(material(kind_single(450, 160, 200)), ASPHALT, "steep non-motorway city hill stays asphalt");
        assert_eq!(material(kind_single(200, 100, 200)), ASPHALT, "flat street stays asphalt");

        // 2. Load a 1-span elevated motorway viaduct along x=[80..360], z=200 at y=200 (10 m above ground y=100)
        let flags: u16 = bridges::FLAG_MOTORWAY | bridges::FLAG_BARRIER_L | bridges::FLAG_BARRIER_R | (3 << 6) | (3 << 9); // layer=1
        let mut br = Vec::new();
        for w in [0x4744_5242i32, 1, 1, 2, 1] { br.extend(w.to_le_bytes()); }
        br.extend(flags.to_le_bytes());
        br.push(14); br.push(0);
        br.extend(2u16.to_le_bytes()); br.extend(0u16.to_le_bytes());
        // v0: (80, 200, y4=800 -> y=200), hl=50, hr=50
        for w in [80i32, 200, 800] { br.extend(w.to_le_bytes()); }
        br.extend([50u8, 50, 0, 0]);
        // v1: dx=280, dz=0, dy4=0
        for w in [280i16, 0, 0] { br.extend(w.to_le_bytes()); }
        br.extend([50u8, 50, 0, 0]);
        // 1 pier at (260, 200), y_top=187, y_bot=90, rad=9
        for w in [260i32, 200] { br.extend(w.to_le_bytes()); }
        for w in [187i16, 90] { br.extend(w.to_le_bytes()); }
        br.extend([9u8, 0, 127, 0, 35, 35, 0, 0]);
        unsafe { std::ptr::copy_nonoverlapping(br.as_ptr(), room(br.len()), br.len()) };
        assert_eq!(bridges(), 1);

        // 3. Inside the motorway corridor, the sheer 120% embankment cliff at x=450 becomes CONCRETE retaining wall!
        assert_eq!(material(kind_single(450, 160, 200)), CONCRETE, "sheer highway cliff near motorway becomes concrete retaining wall");
        assert_eq!(material(kind_single(200, 100, 200)), ASPHALT, "flat road under motorway stays asphalt");

        // Sector span reaches up above the bridge barrier (y >= 209)
        let (_, hi_s) = span(3, 3, 0);
        assert!(hi_s >= 3, "sector span must include elevated bridge deck at y=200 (sector sy=3)");

        // Car driving ON TOP of bridge: `under` from y=215 hits deck top (201)
        assert_eq!(under(180, 215, 200, 40), 201, "wheel ray above bridge must land on bridge deck");
        // Car driving UNDERNEATH bridge: open air at y=140, `under` from y=140 hits ground street (101)
        assert!(!solid_single(180, 140, 200), "open air underneath bridge deck");
        assert_eq!(under(180, 140, 200, 60), 101, "wheel ray under bridge must land on lower road");
        // Sector make matches kind_single across deck, barrier, and open air
        let mut s = Scratch::new();
        s.start(2, 3, 3, 0); // x=[128..192), y=[192..256), z=[192..256)
        make(&mut s);
        for ly in [0usize, 8, 12, 20] {
            let expected = s.cells[at(52, ly, 8)]; // x=180, z=200
            assert_eq!(kind_single(180, 192 + ly as i32, 200), expected, "sector/single mismatch at ly={ly}");
        }
        assert_eq!(bridge_y(180, 200, 1), 201);
        assert_eq!(bridge_y(180, 200, 0), i32::MIN);
        clear();
    }

    #[test]
    fn hero_bridge_y_matches_golden_gate_deck_and_viaduct_clears_raw_lidar_mass() {
        // 1. Hero bridge deck height supports elevated traffic on Golden Gate Bridge (layer >= 1) while leaving
        //    ground-level Marine Drive / Fort Point (layer == 0) untouched (#249).
        clear();
        let mut bytes = Vec::new();
        let (gw, tw, gstep, tstep) = (65i32, 128i32, 10i32, 5i32);
        for v in [0x3159_4142i32, 0, 0, 640, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        // Flat ground at y=100; unattributed raw LiDAR BUILT mass extruded to y=200 across the whole pack.
        bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        bytes.extend(vec![200i16; (tw * tw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        bytes.extend(vec![ROAD | BUILT; (tw * tw) as usize]);
        bytes.extend(vec![8u8; (tw * tw) as usize]);
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
        assert_eq!(load(), 1);

        // Before loading a bridge, raw BUILT mass makes y=140 solid.
        assert!(solid_single(180, 140, 200), "raw BUILT mass starts solid without an elevated bridge");

        // Load a viaduct at y=200 (soffit ~186): raw BUILT mass curtain beneath the deck must be cleared to open air!
        let flags: u16 = bridges::FLAG_MOTORWAY | bridges::FLAG_BARRIER_L | bridges::FLAG_BARRIER_R | (3 << 6) | (3 << 9);
        let mut br = Vec::new();
        for w in [0x4744_5242i32, 1, 1, 2, 0] { br.extend(w.to_le_bytes()); }
        br.extend(flags.to_le_bytes());
        br.push(14); br.push(0);
        br.extend(2u16.to_le_bytes()); br.extend(0u16.to_le_bytes());
        for w in [80i32, 200, 800] { br.extend(w.to_le_bytes()); }
        br.extend([50u8, 50, 0, 0]);
        for w in [280i16, 0, 0] { br.extend(w.to_le_bytes()); }
        br.extend([50u8, 50, 0, 0]);
        unsafe { std::ptr::copy_nonoverlapping(br.as_ptr(), room(br.len()), br.len()) };
        assert_eq!(bridges(), 1);
        assert!(!solid_single(180, 140, 200), "raw LiDAR Mass curtain beneath viaduct deck must be open air");
        assert!(solid_single(180, 200, 200), "elevated viaduct driving deck stays solid");

        // Place Golden Gate Bridge centered at (10000, 10000), foot=0, heading +x (turn=0):
        // at u = -1260 m (curved south approach, centerline w = +33.9 m, driving lane at w = +38.5 m off the 0.78 m zipper median)
        HEROES.with_borrow_mut(|h| h.clear());
        assert_eq!(hero(heroes::GOLDEN_GATE, 10000, 10000, 0, 0), 1);
        let gx = 10000 - 12600; // u = -1260 m
        let gz = 10000 + 385;   // driving lane ~4 m east of curved centerline (clear of center median barrier)
        let by = bridge_y(gx, gz, 1);
        assert!(by > 550 && by < 650, "Golden Gate curved south approach returns elevated deck cell, got {by}");
        assert_eq!(bridge_y(gx, gz, 0), i32::MIN, "ground layer 0 under Golden Gate does not snap up to bridge");
        assert_eq!(under(gx, by + 15, gz, 30), by, "wheel ray onto Golden Gate south approach lane matches bridge_y exactly");
        assert_eq!(bridge_y(gx, 10000, 1), i32::MIN, "old straight south axis w=0 has no deck");
        // At the Toll Plaza abutment (u = -1300 m, centerline w = +56.3 m), layer 0 highway stubs join the south landing cleanly.
        let abut_by = bridge_y(10000 - 13000, 10000 + 563, 0);
        assert!(abut_by > 540 && abut_by < 580, "Toll Plaza layer 0 abutment snaps to south landing deck, got {abut_by}");
        HEROES.with_borrow_mut(|h| h.clear());
        clear();
    }

    #[test]
    fn tall_tree_crowns_have_no_floating_lower_wafers_or_detached_fringe_islands() {
        // Reproduces Marini Plaza Tree #77 / #90 (24.6 m tall, crownR=32, measured_foliage tint):
        // upper crown at y=440..486 around trunk (160, 160), plus lower outer lidar returns at y=390 and y=318
        // that previously produced floating 3-voxel wafers 5..10 m below the crown and shredded detached 0.9 m cubes.
        let (gw, tw) = (33i32, 64i32); // 320x320 cells, tstep=5
        let g = 240i16;
        let mut b = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 1, 0] {
            b.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { b.extend(g.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![GRASS_HERE; (tw * tw) as usize];
        let tint = vec![colour(6, 5); (tw * tw) as usize]; // measured_foliage == true
        let (tx, tz) = (160i32, 160i32);
        for j in 0..tw {
            for i in 0..tw {
                let wx = i * 5 + 2;
                let wz = j * 5 + 2;
                let d2 = (wx - tx) * (wx - tx) + (wz - tz) * (wz - tz);
                let k = (j * tw + i) as usize;
                if d2 <= 22 * 22 {
                    cls[k] = GRASS_HERE | CANOPY;
                    top[k] = (486 - (d2 * 40 / (22 * 22))) as i16;
                } else if d2 <= 32 * 32 {
                    // Outer lower lidar returns (e.g. 390 and 318) that must NOT form detached lower wafers!
                    cls[k] = GRASS_HERE | CANOPY;
                    top[k] = if wx < tx { 390 } else { 318 };
                }
            }
        }
        for t in &top { b.extend(t.to_le_bytes()); }
        b.extend(&cls);
        b.extend(&tint);
        // Trunk at (160, 160), top=486, stemR=2, crownR=32
        for w in [tx, tz, 486i32, 2 | (32 << 8)] { b.extend(w.to_le_bytes()); }

        clear();
        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);

        // 1. Zero floating leaf voxels below y=395 in the outer ring (far >= 24).
        let mut low_outer_leaves = 0usize;
        for wz in (tz - 34)..=(tz + 34) {
            for wx in (tx - 34)..=(tx + 34) {
                let d2 = (wx - tx) * (wx - tx) + (wz - tz) * (wz - tz);
                if d2 < 24 * 24 || d2 > 34 * 34 { continue; }
                for y in 260..395 {
                    if material(kind_single(wx, y, wz)) == LEAVES {
                        low_outer_leaves += 1;
                    }
                }
            }
        }
        assert_eq!(low_outer_leaves, 0, "outer lower lidar returns created {low_outer_leaves} floating wafer voxels");

        // 2. 3D 6-connected component check: >= 97% of all leaves+wood voxels connect to the trunk.
        let (x0, y0, z0) = (tx - 36, 241, tz - 36);
        let (nx, ny, nz) = (73usize, 250usize, 73usize);
        let idx3 = |x: usize, y: usize, z: usize| (y * nz + z) * nx + x;
        let mut solid = vec![false; nx * ny * nz];
        let mut total = 0usize;
        for z in 0..nz {
            for x in 0..nx {
                for y in 0..ny {
                    let m = material(kind_single(x0 + x as i32, y0 + y as i32, z0 + z as i32));
                    if m == LEAVES || m == WOOD {
                        solid[idx3(x, y, z)] = true;
                        total += 1;
                    }
                }
            }
        }
        assert!(total > 5000, "expected full tree crown + trunk, got {total} voxels");
        // Seed BFS from trunk base at (tx, y0+5, tz).
        let mut vis = vec![false; nx * ny * nz];
        let mut q = Vec::new();
        let seed = idx3((tx - x0) as usize, 5, (tz - z0) as usize);
        assert!(solid[seed], "trunk base must be solid");
        vis[seed] = true;
        q.push((tx - x0, 5i32, tz - z0));
        let mut head = 0usize;
        while head < q.len() {
            let (cx, cy, cz) = q[head];
            head += 1;
            for (dx, dy, dz) in [(1,0,0),(-1,0,0),(0,1,0),(0,-1,0),(0,0,1),(0,0,-1)] {
                let (ux, uy, uz) = (cx + dx, cy + dy, cz + dz);
                if ux < 0 || uy < 0 || uz < 0 || ux >= nx as i32 || uy >= ny as i32 || uz >= nz as i32 { continue; }
                let id = idx3(ux as usize, uy as usize, uz as usize);
                if solid[id] && !vis[id] {
                    vis[id] = true;
                    q.push((ux, uy, uz));
                }
            }
        }
        let connected_ratio = q.len() as f32 / total as f32;
        assert!(
            connected_ratio >= 0.97,
            "tree crown shattered into detached floating islands: only {:.1}% connected ({}/{})",
            connected_ratio * 100.0, q.len(), total
        );
        clear();
    }

    #[test]
    fn diagonal_pavement_grass_border_is_smooth_at_cell_resolution() {
        // 45-degree diagonal boundary between PAVEMENT (i + j < 32) and GRASS_HERE (i + j >= 32) at tstep=5 (50 cm).
        let (gw, tw) = (33i32, 64i32);
        let mut b = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0] {
            b.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { b.extend(100i16.to_le_bytes()); }
        for _ in 0..(tw * tw) { b.extend(NONE.to_le_bytes()); }
        for j in 0..tw {
            for i in 0..tw {
                b.push(if i + j < 32 { PAVEMENT } else { GRASS_HERE });
            }
        }
        b.extend(vec![0u8; (tw * tw) as usize]);
        let p = read(&b).expect("valid pack");
        // Along each row z in 60..100, find the x transition from PAVEMENT to GRASS_HERE.
        // Without bilinear smoothing, transitions jump in 5-cell (50 cm) staircase steps; smoothed transitions step by <= 2 cells.
        let mut prev_x: Option<i32> = None;
        let mut max_step = 0i32;
        for z in 60..100 {
            let mut trans: Option<i32> = None;
            for x in 40..120 {
                if p.surface(x, z).0 & 7 == GRASS_HERE {
                    trans = Some(x);
                    break;
                }
            }
            let tx = trans.expect("diagonal transition");
            if let Some(px) = prev_x {
                max_step = max_step.max((tx - px).abs());
            }
            prev_x = Some(tx);
        }
        assert!(max_step <= 2, "diagonal pavement/grass border stepped by {max_step} cells (expected <= 2)");

        // Same check for 45-degree diagonal PAVEMENT <-> YARD border (Marini Plaza), including with kerb_sdf >= 1.0.
        let mut by = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0] {
            by.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { by.extend(100i16.to_le_bytes()); }
        for _ in 0..(tw * tw) { by.extend(NONE.to_le_bytes()); }
        for j in 0..tw {
            for i in 0..tw {
                by.push(if i + j < 32 { PAVEMENT } else { YARD });
            }
        }
        for j in 0..tw {
            for i in 0..tw {
                by.push(if i + j < 32 { 0xae } else { 0x09 });
            }
        }
        let py = read(&by).expect("valid yard pack");
        for sdf in [None, Some(2.5f32)] {
            let mut prev_x: Option<i32> = None;
            let mut max_step = 0i32;
            for z in 60..100 {
                let mut trans: Option<i32> = None;
                for x in 40..120 {
                    let (cls, tint, _) = py.surface_with_kerbs(x, z, sdf);
                    if cls & 7 == YARD {
                        assert_eq!(tint, 0x09, "smoothed YARD cell must inherit YARD tint");
                        trans = Some(x);
                        break;
                    }
                }
                let tx = trans.expect("diagonal yard transition");
                if let Some(px) = prev_x {
                    max_step = max_step.max((tx - px).abs());
                }
                prev_x = Some(tx);
            }
            assert!(max_step <= 2, "diagonal pavement/yard border (sdf={sdf:?}) stepped by {max_step} cells (expected <= 2)");
        }
        // Near the street kerb (`sdf = 0.25 < 1.0`), street kerb still strictly owns PAVEMENT.
        assert_eq!(py.surface_with_kerbs(80, 80, Some(0.25)).0 & 7, PAVEMENT);
    }

    #[test]
    fn fast_kerbs_signed_distance_matches_eval_of_reference() {
        // Build one closed block kerb and one open L-shaped kerb segment, load via `kerbs()`, and check exact parity.
        let mut raw: Vec<u8> = Vec::new();
        let polys: &[(bool, &[(i32, i32)])] = &[
            (true, &[(40, 40), (200, 40), (220, 180), (60, 200)]),
            (false, &[(260, 60), (340, 120), (320, 220)]),
        ];
        let total_verts: i32 = polys.iter().map(|(_, v)| v.len() as i32).sum();
        for w in [0x4252_454bi32, 1, polys.len() as i32, total_verts] {
            raw.extend(w.to_le_bytes());
        }
        for &(closed, pts) in polys {
            let header = (pts.len() as u32) | if closed { KERB_POLY_CLOSED } else { 0 };
            raw.extend(header.to_le_bytes());
            raw.extend(pts[0].0.to_le_bytes());
            raw.extend(pts[0].1.to_le_bytes());
            for w in pts.windows(2) {
                raw.extend(((w[1].0 - w[0].0) as i16).to_le_bytes());
                raw.extend(((w[1].1 - w[0].1) as i16).to_le_bytes());
            }
        }
        ROOM.with_borrow_mut(|r| *r = raw);
        assert_eq!(kerbs(), 2);
        KERBS.with_borrow(|kb| {
            let all = kb.for_box(-40, -40, 120, 120);
            for z in (0..90).step_by(3) {
                for x in (0..95).step_by(3) {
                    let px = x as f32 + 0.5;
                    let pz = z as f32 + 0.5;
                    let fast = kb.signed_distance(px, pz);
                    let ref_val = signed_distance_in_slice(&all, px, pz);
                    match (fast, ref_val) {
                        (None, None) => {}
                        (Some(a), Some(b)) => assert!((a - b).abs() < 1e-4, "mismatch at ({px},{pz}): fast={a} ref={b}"),
                        _ => panic!("mismatch at ({px},{pz}): fast={fast:?} ref={ref_val:?}"),
                    }
                }
            }
        });
        KERBS.with_borrow_mut(|kb| *kb = Kerbs::default());
    }

    #[test]
    fn nav_barrier_column_probes_every_cell_from_knee_to_head_like_the_heightfield() {
        // Flat pavement at 100 with one steel arm running along x at y 113: standing at 100 it is a bar at the chest,
        // between the old probe heights (+11, +15, the head), so the agent must not walk under it (#401).
        let mut bytes = Vec::new();
        let (gw, tw) = (5i32, 32i32);
        for w in [0x3159_4142i32, 1, 0, 0, 80, gw, 0, 0, 10, tw, 0, 0, 0, 0, 0, 0] { bytes.extend(w.to_le_bytes()); }
        for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
        for _ in 0..(tw * tw) { bytes.extend(100i16.to_le_bytes()); }
        bytes.extend(vec![PAVEMENT; (tw * tw) as usize]);
        bytes.extend(vec![0u8; (tw * tw) as usize]);
        bytes.extend(b"SFST");
        bytes.extend(1u32.to_le_bytes());
        for w in [40i32, 113, 160, 280, 113, 160, 5, kind(STEEL, grey(9)) as i32] { bytes.extend(w.to_le_bytes()); }
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
        let solid = |y: i32| PACKS.with_borrow(|packs| kind_at(&column(packs, 160, 160, 1), 160, y, 160, 1) != 0);
        let bar: Vec<i32> = (104..130).filter(|&y| solid(y)).collect();
        assert!(!bar.is_empty() && bar.iter().all(|y| (112..=114).contains(y)), "the arm stands at 113: {bar:?}");
        for y_hi in 90..130 {
            let expected = crate::nav::heightfield::probe_barrier_dense(solid, y_hi);
            assert_eq!(nav_barrier_column(160, 160, y_hi), expected, "barrier under the arm standing at {y_hi}");
        }
        assert_eq!(nav_barrier_column(160, 160, 100), 3, "a bar at the chest blocks walking under it");
        clear();
    }

    #[test]
    fn fast_footing_matches_column_across_roads_pavements_buildings_and_skybridges() {
        with_pack(|| {
            PACKS.with_borrow(|packs| {
                for z in (10..550).step_by(17) {
                    for x in (10..550).step_by(17) {
                        let c = column(packs, x, z, 1);
                        let expected = match c.what {
                            What::In(b, ref probe, _, _, _, _, _, _, skybridge) if skybridge || tower_base(b, probe, 16, 1) == Some(0) =>
                                (c.g + 1 + c.kerb, material(c.ground) == CONCRETE || material(c.ground) == ASPHALT, 0),
                            What::In(_, _, roof, _, _, _, _, _, false) => (roof + 1, false, 0),
                            _ => (c.g + 1 + c.kerb, material(c.ground) == CONCRETE || material(c.ground) == ASPHALT, 0),
                        };
                        let got = footing(x, z);
                        assert_eq!(got, expected, "footing mismatch at ({x}, {z})");
                        // Second call hits FOOTING_CACHE and must stay identical.
                        assert_eq!(footing(x, z), expected, "cached footing mismatch at ({x}, {z})");
                    }
                }
            });
        });
    }

    #[test]
    fn procedural_window_panes_keep_coherent_night_lighting_across_every_cell_of_each_window() {
        let b = Building {
            first: 0,
            count: 4,
            wall: kind(PLASTER, grey(2)),
            trim: kind(PLASTER, grey(1)),
            glass: None,
            storey: 35,
            module: 42,
            home: false,
            special: 0,
            ground_floor: 0,
            seed: 210,
            base: 394,
            has_surveyed_bays: false, guessed_wall: false,
            eave_med: 590,
            low: [0, 0],
            high: [230, 230],
        };
        let top = 196;
        let long = 229.0;
        let mut lit_windows = 0;
        let mut unlit_windows = 0;
        for floor in 0..5 {
            for bay in 0..5 {
                let mut seen: Option<Kind> = None;
                let bay_start = (long - 5.0 * 42.0) * 0.5 + bay as f32 * 42.0;
                for dx in 1..41 {
                    let along = bay_start + dx as f32;
                    let p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, side: 7, along, long, round: along, looks: 3, on: [0.0, 0.0] };
                    for dy in 0..35 {
                        let up = floor * 35 + dy;
                        let k = front(&b, &p, up, top, up, 1.5, 1, false);
                        if material(k) == GLASS {
                            let ci = (k >> 8) as u8;
                            assert!((248..=255).contains(&ci), "procedural window glass must use coherent ci 248..=255, got {ci}");
                            match seen {
                                None => seen = Some(k),
                                Some(prev) => assert_eq!(k, prev, "window ({floor},{bay}) split across cells: {prev} vs {k}"),
                            }
                        }
                    }
                }
                let k = seen.expect("expected glass cells in window");
                if (k >> 8) as u8 == WINDOW_UNLIT { unlit_windows += 1; } else { lit_windows += 1; }
            }
        }
        assert!(lit_windows > 0 && unlit_windows > 0, "expected mix of lit ({lit_windows}) and unlit ({unlit_windows}) windows");
    }

    #[test]
    fn broadway_tunnel_is_continuous_drivable_and_architecturally_detailed() {
        let at_world = |d: f32, w: f32, dy: i32| {
            let x = BW_PX_I + (BW_PX_F + d * BW_UX + w * BW_VX).floor() as i32;
            let z = BW_PZ_I + (BW_PZ_F + d * BW_UZ + w * BW_VZ).floor() as i32;
            let floor_g = (broadway_floor_y(d) + 0.5).floor() as i32;
            broadway_tunnel_at(x, floor_g + dy, z, 1, None)
        };
        // Smooth C1 Hermite grade: flush at both portals, <= 3.3% grade, and strictly below Mason St (y = 452) at d = 450..800.
        assert!((broadway_floor_y(0.0) - 395.0).abs() < 1e-4);
        assert!((broadway_floor_y(BW_LEN) - 545.0).abs() < 1e-4);
        let mut prev_y = broadway_floor_y(0.0);
        for d in (10..=5830).step_by(10) {
            let y = broadway_floor_y(d as f32);
            let grade = (y - prev_y).abs() / 10.0;
            assert!(grade <= 0.033, "grade {grade:.4} too steep at d={d}");
            if (450..=800).contains(&d) {
                assert!(y + (BW_CROWN + 3) as f32 <= 451.5, "tunnel shell breaches Mason St at d={d}: y={y}");
            }
            prev_y = y;
        }
        // Continuous end-to-end drivable cavity across all 583.8 m in both North and South bores.
        for d in (15..=5820).step_by(60) {
            let df = d as f32;
            let (bore_off, _) = broadway_bore_dims(df);
            for &w_bore in &[-bore_off, bore_off] {
                assert_eq!(at_world(df, w_bore, 0).map(material), Some(CONCRETE), "roadbed must be dark concrete at d={d}");
                for dy in [8, 22, 42] {
                    assert_eq!(at_world(df, w_bore, dy), Some(0), "bore must stay open at d={d} dy={dy}");
                }
            }
            // Central dividing pier separates the two bores along the full length.
            assert_eq!(at_world(df, 0.0, 20).map(material), Some(CONCRETE), "central pier must be solid at d={d}");
        }
        // Interior lifelike details: warm cream ceramic tile dado, outer walkway + steel handrail, ceiling beam, overhead lamp, cross-passage.
        let mid_d = 2700.0f32;
        let (mid_off, mid_half) = broadway_bore_dims(mid_d);
        let dado = at_world(mid_d + 25.0, mid_off + mid_half + 1.0, 16).expect("tile dado");
        assert_eq!(material(dado), PLASTER);
        assert_eq!(dado & POLISHED, 0, "ceramic tile dado stays matte/satin without mirror sky-bleed");
        assert_eq!(at_world(mid_d + 25.0, mid_off + mid_half - 3.0, 5).map(material), Some(CONCRETE), "raised outer walkway");
        assert_eq!(at_world(mid_d + 1.0, mid_off, BW_CROWN - 1).map(material), Some(CONCRETE), "6 m concrete ceiling beam");
        assert_eq!(at_world(mid_d + 28.0, mid_off, BW_CROWN - 1), Some(kind(LAMP, 46)), "overhead linear luminaire");
        assert_eq!(at_world(2700.0, mid_off - mid_half - 0.5, 26), Some(kind(LAMP, colour(8, 3))), "green EXIT sign at 90 m cross-passage");
        assert_eq!(at_world(2710.0, mid_off - mid_half - 0.5, 14).map(material), Some(STEEL), "single red fire cabinet beside cross-passage");
        assert_eq!(at_world(2690.0, mid_off - mid_half - 0.5, 14).map(material), Some(PLASTER), "opposite side of cross-passage stays cream tile");

        // 2.5 cm fine grading/walls/curbs/arches and 1.25 cm tubular galvanized handrails emit fine runs.
        let mut fine = Vec::new();
        let mut rails = Vec::new();
        for dd in 0..24 {
            let d = 2500.0 + dd as f32;
            let (off, half) = broadway_bore_dims(d);
            let low_y = (broadway_floor_y(d).floor() as i32).div_euclid(SIDE as i32) * SIDE as i32;
            for w in [off, off + half, off + half - 6.45] {
                let x = BW_PX_I + (BW_PX_F + d * BW_UX + w * BW_VX).floor() as i32;
                let z = BW_PZ_I + (BW_PZ_F + d * BW_UZ + w * BW_VZ).floor() as i32;
                let g = broadway_floor_y(d);
                tunnel_fine_rows(x, z, low_y, g, &mut fine);
                tunnel_rail_rows(x, z, low_y, &mut rails);
            }
        }
        assert!(!fine.is_empty(), "expected 2.5 cm fine runs on tunnel slope/walls/curbs");
        assert!(!rails.is_empty(), "expected 1.25 cm galvanized handrail runs on outer walkway");
        // bay::top() reports asphalt on West Portal approach (suppressing stray grass tufts on the road).
        let wx_p = BW_PX_I + (BW_PX_F + (BW_LEN + 100.0) * BW_UX).floor() as i32;
        let wz_p = BW_PZ_I + (BW_PZ_F + (BW_LEN + 100.0) * BW_UZ).floor() as i32;
        assert_eq!(material(top(wx_p, wz_p)), ASPHALT, "West Portal approach top() must report asphalt");

        // Portals & approach layout: raised central medians, wing-walls, retaining walls, cornice, green sign, bronze frieze, louvers.
        assert_eq!(at_world(-60.0, 0.0, 2).map(material), Some(CONCRETE), "East portal raised central median island");
        assert_eq!(at_world(-50.0, 100.0, 8).map(material), Some(CONCRETE), "East portal stepped concrete wing-wall");
        assert_eq!(at_world(-60.0, 48.0, 0).map(material), Some(ASPHALT), "East portal clean asphalt approach lane");
        assert_eq!(at_world(BW_LEN + 60.0, 0.0, 2).map(material), Some(CONCRETE), "West portal raised central median island");
        assert_eq!(at_world(BW_LEN + 80.0, 46.0, 0).map(material), Some(ASPHALT), "West portal full-width asphalt approach");
        assert_eq!(at_world(BW_LEN + 80.0, 95.0, 40).map(material), Some(CONCRETE), "West portal 1952 concrete cut retaining wall");
        assert_eq!(at_world(2.0, 0.0, BW_EAST_H - 2).map(material), Some(CONCRETE));
        assert_eq!(at_world(-2.0, 0.0, BW_EAST_H - 2).map(material), Some(CONCRETE));
        assert_eq!(at_world(-1.0, 0.0, 56).map(material), Some(STEEL), "centered green highway sign on East portal");
        assert_eq!(at_world(-1.0, 54.0, 57).map(material), Some(CONCRETE), "East portal bronze relief frieze band");
        assert_eq!(at_world(4.0, 0.0, BW_EAST_H + 5), None, "upper floors of 1490 Mason St stay untouched");
        assert_eq!(at_world(BW_LEN - 2.0, 0.0, BW_WEST_H - 2).map(material), Some(CONCRETE));
        assert_eq!(at_world(BW_LEN + 1.0, 41.0, 20), Some(0), "West portal arch mouth clears any protruding building bay");
        assert_eq!(at_world(BW_LEN - 1.5, 50.0, 66).map(material), Some(STEEL), "West portal ventilation louver slot");
        assert_eq!(at_world(BW_LEN - 4.0, 0.0, BW_WEST_H + 5), None, "upper floors of 1200 Broadway stay untouched");

        // bay::tunnel_y reports exact bore road surface when Bay mode is active and i32::MIN outside.
        clear();
        let mx = BW_PX_I + (BW_PX_F + mid_d * BW_UX - mid_off * BW_VX).floor() as i32;
        let mz = BW_PZ_I + (BW_PZ_F + mid_d * BW_UZ - mid_off * BW_VZ).floor() as i32;
        assert_eq!(tunnel_y(mx, mz), i32::MIN, "tunnel_y disabled when Bay mode is off");
        begin();
        let expected_y = (broadway_floor_y(mid_d) + 0.5).floor() as i32 + 1;
        assert!((tunnel_y(mx, mz) - expected_y).abs() <= 1, "tunnel_y must match North bore surface");
        assert_eq!(tunnel_y(mx, mz + 500), i32::MIN, "tunnel_y must return i32::MIN outside bores");
        // solid_single / kind_single see open bore air even underground (never fooled by surface ground cache).
        assert!(!solid_single(mx, expected_y + 15, mz), "bore interior must be non-solid in solid_single");
        assert_eq!(kind_single(mx, expected_y + 15, mz), 0, "bore interior must be air in kind_single");
        assert!(solid_single(mx, expected_y - 1, mz), "bore roadbed must be solid in solid_single");
        // span() includes underground tunnel sectors across Russian Hill.
        let (sy_lo, sy_hi) = span(mx.div_euclid(SIDE as i32), mz.div_euclid(SIDE as i32), 0);
        let floor_sy = (expected_y - 1).div_euclid(SIDE as i32);
        let ceil_sy = (expected_y + BW_CROWN).div_euclid(SIDE as i32);
        assert!(sy_lo <= floor_sy && sy_hi >= ceil_sy, "span ({sy_lo}..={sy_hi}) must cover tunnel ({floor_sy}..={ceil_sy})");
        // Sector fine budget check: East Portal, mid-tunnel, West Portal, and West Cut L0 sectors accept every 2.5 cm and 1.25 cm run with zero refusals.
        let mut s = Scratch::new();
        s.finer = true;
        let wx_cut = BW_PX_I + (BW_PX_F + (BW_LEN + 90.0) * BW_UX + 86.0 * BW_VX).floor() as i32;
        let wz_cut = BW_PZ_I + (BW_PZ_F + (BW_LEN + 90.0) * BW_UZ + 86.0 * BW_VZ).floor() as i32;
        let wx_port = BW_PX_I + (BW_PX_F + BW_LEN * BW_UX).floor() as i32;
        let wz_port = BW_PZ_I + (BW_PZ_F + BW_LEN * BW_UZ).floor() as i32;
        for (sx, sy, sz) in [
            (mx.div_euclid(SIDE as i32), floor_sy, mz.div_euclid(SIDE as i32)),
            (BW_PX_I.div_euclid(SIDE as i32), 395i32.div_euclid(SIDE as i32), BW_PZ_I.div_euclid(SIDE as i32)),
            (wx_port.div_euclid(SIDE as i32), 545i32.div_euclid(SIDE as i32), wz_port.div_euclid(SIDE as i32)),
            (wx_cut.div_euclid(SIDE as i32), 545i32.div_euclid(SIDE as i32), wz_cut.div_euclid(SIDE as i32)),
            (wx_cut.div_euclid(SIDE as i32), 609i32.div_euclid(SIDE as i32), wz_cut.div_euclid(SIDE as i32)),
        ] {
            s.start(sx, sy, sz, 0);
            make(&mut s);
            assert_eq!(s.refused, 0, "tunnel sector ({sx},{sy},{sz}) must not exceed FINE_BLOCKS or TREE_WORDS");
        }
        clear();
    }

    #[test]
    fn diagonal_awning_shelf_and_sheer_setback_never_smear_into_striped_ramp() {
        // Reproduces 480 Columbus Ave (tile 208_265.bay, bldg 48 edge 1102):
        // 1. A 42-degree diagonal street-facing edge with no surveyed eave bit (128), a shallow 0.8 m awning/canopy
        //    shelf (top=313) inside the footprint, a 3-storey roof (top=380) right behind it (d >= 0.9 m), and a
        //    longer 1-storey side apron so `eave_med` stays low (~313).
        // 2. A diagonal street edge with a deeper 1.3 m 1-storey podium (top=316, d < 13) stepping sheer to 386 at
        //    d = 13..14 (inside `far < 15.0`).
        // 3. A pitched roof (154 at d=6 -> 160 at d=12) whose eave must remain 154.
        let build_diag_pack = |shelf_depth: f32, shelf_h: i16, main_h: i16| -> Vec<u8> {
            let (gw, gstep, tw, tstep) = (41i32, 10i32, 80i32, 5i32);
            // Diagonal SW edge 0: (200, 200) -> (127, 135), length ~97.7, inward normal NE = (+0.665, -0.747).
            // West corner return edge 1: (127, 135) -> (127, 103), baked 1-storey eave 311.
            // Longer NW edge 2: (127, 103) -> (340, 68), length ~216, has low 1-storey apron so eave_med ~ shelf_h.
            let verts: &[[i32; 3]] = &[
                [200, 200, 3 | (16 << 24)],
                [127, 135, 3 | 128 | (311 << 8)],
                [127, 103, 3],
                [340, 68, 1],
                [340, 260, 1 | 4],
            ];
            let mut bytes = Vec::new();
            for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, verts.len() as i32, 0, 0] {
                bytes.extend(w.to_le_bytes());
            }
            for _ in 0..(gw * gw) {
                bytes.extend(265i16.to_le_bytes());
            }
            let (ax, az) = (200.0f32, 200.0f32);
            let (dx, dz) = (127.0f32 - ax, 135.0f32 - az);
            let len = dx.hypot(dz);
            let (inx, inz) = (-dz / len, dx / len);
            // NW edge (127,103)->(340,68) inward normal SE
            let (n2x, n2z) = (-(68.0f32 - 103.0), 340.0f32 - 127.0);
            let n2l = n2x.hypot(n2z);
            let (in2x, in2z) = (n2x / n2l, n2z / n2l);
            // SE edge (340,260)->(200,200) inward normal NE
            let (n4x, n4z) = (-(200.0f32 - 260.0), 200.0f32 - 340.0);
            let n4l = n4x.hypot(n4z);
            let (in4x, in4z) = (n4x / n4l, n4z / n4l);
            let mut cls_vec = Vec::with_capacity((tw * tw) as usize);
            for r in 0..tw {
                let z = (r * tstep + 2) as f32 + 0.5;
                for c in 0..tw {
                    let x = (c * tstep + 2) as f32 + 0.5;
                    let d0 = (x - ax) * inx + (z - az) * inz;
                    let d2 = (x - 127.0) * in2x + (z - 103.0) * in2z;
                    let d4 = (x - 340.0) * in4x + (z - 260.0) * in4z;
                    let inside_poly = d0 >= 0.0 && x >= 127.0 && d2 >= 0.0 && x <= 340.0 && d4 >= 0.0;
                    let h = if !inside_poly {
                        NONE
                    } else if d0 < shelf_depth || d2 < 18.0 || x < 143.0 {
                        shelf_h
                    } else {
                        main_h
                    };
                    bytes.extend(h.to_le_bytes());
                    cls_vec.push(if inside_poly { BUILT | PAVEMENT } else { PAVEMENT });
                }
            }
            bytes.extend(&cls_vec);
            bytes.extend(vec![grey(9); (tw * tw) as usize]);
            let wall = kind(PLASTER, colour(3, 1)) as u32;
            let trim = kind(PLASTER, WHITE) as u32;
            let style = 35u32 | (42u32 << 8) | (1u32 << 16);
            for w in [0i32, verts.len() as i32, wall as i32, trim as i32, style as i32, 265] {
                bytes.extend(w.to_le_bytes());
            }
            for v in verts {
                for c in v {
                    bytes.extend(c.to_le_bytes());
                }
            }
            bytes
        };

        // Part 1: Shallow 0.8 m awning shelf (313) in front of 3-storey roof (380).
        let bytes1 = build_diag_pack(8.5, 313, 380);
        clear();
        let dst1 = room(bytes1.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes1.as_ptr(), dst1, bytes1.len()) };
        assert_eq!(load(), 1);
        let eave0 = PACKS.with_borrow(|p| (p[0].verts[0][2] >> 8) as i16 as i32);
        assert!(eave0 >= 376, "Pass C collapsed diagonal edge eave to shallow awning shelf: {eave0}");

        let (ax, az) = (200.0f32, 200.0f32);
        let (dx, dz) = (127.0f32 - ax, 135.0f32 - az);
        let len = dx.hypot(dz);
        let (tx, tz) = (dx / len, dz / len);
        let (inx, inz) = (-dz / len, dx / len);
        let mut roofing_on_facade = 0usize;
        let mut solid_upper = 0usize;
        for s in (25..=70).step_by(5) {
            for d in 1..=12 {
                let x = (ax + tx * s as f32 + inx * d as f32).floor() as i32;
                let z = (az + tz * s as f32 + inz * d as f32).floor() as i32;
                for y in 320..=374 {
                    let k = kind_single(x, y, z);
                    if material(k) == ROOFING {
                        roofing_on_facade += 1;
                    }
                    if d >= 5 && d <= 8 && y == 350 {
                        assert_ne!(k, 0, "phantom hollow or air cutout inside wall at s={s} d={d} y={y}");
                    }
                }
                if d == 2 && kind_single(x, 368, z) != 0 {
                    solid_upper += 1;
                }
            }
        }
        assert_eq!(roofing_on_facade, 0, "diagonal facade emitted {roofing_on_facade} ROOFING ramp voxels");
        assert!(solid_upper >= 8, "3rd-floor facade missing/collapsed at d=2 (only {solid_upper}/10 solid)");
        // Verify sector builder (`make`) agrees with `kind_single` along the repaired facade.
        let mut sc = Scratch::new();
        let px = (ax + tx * 50.0 + inx * 2.0).floor() as i32;
        let pz = (az + tz * 50.0 + inz * 2.0).floor() as i32;
        sc.start(px.div_euclid(SIDE as i32), 350i32.div_euclid(SIDE as i32), pz.div_euclid(SIDE as i32), 0);
        make(&mut sc);
        let lx = px.rem_euclid(SIDE as i32) as usize;
        let ly = 350i32.rem_euclid(SIDE as i32) as usize;
        let lz = pz.rem_euclid(SIDE as i32) as usize;
        let sec_k = sc.cells[at(lx, ly, lz)];
        assert_eq!(sec_k, kind_single(px, 350, pz), "sector build must match kind_single on repaired facade");
        assert_ne!(sec_k, 0, "sector build must keep repaired 3rd-floor facade solid");

        // Part 2: Deeper 1.3 m 1-storey podium (316) stepping sheer to 386 inside far < 15.0.
        let bytes2 = build_diag_pack(13.0, 316, 386);
        clear();
        let at2 = room(bytes2.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes2.as_ptr(), at2, bytes2.len()) };
        assert_eq!(load(), 1);
        let mut ramp_roofing = 0usize;
        let mut checked_upper_in_blend = 0usize;
        for s in (25..=65).step_by(5) {
            for d in 10..=14 {
                let x = (ax + tx * s as f32 + inx * d as f32).floor() as i32;
                let z = (az + tz * s as f32 + inz * d as f32).floor() as i32;
                let is_upper = PACKS.with_borrow(|p| p[0].top(x, z) == Some(386));
                if is_upper {
                    checked_upper_in_blend += 1;
                    assert!(
                        footing(x, z).0 >= 385,
                        "sheer setback at s={s} d={d} smeared down to {}",
                        footing(x, z).0
                    );
                }
                for y in 325..=380 {
                    if material(kind_single(x, y, z)) == ROOFING {
                        ramp_roofing += 1;
                    }
                }
            }
        }
        assert!(checked_upper_in_blend >= 5, "expected upper-wall columns inside far < 15.0, got {checked_upper_in_blend}");
        assert_eq!(ramp_roofing, 0, "sheer 1.3 m setback smeared {ramp_roofing} ROOFING ramp voxels on upper wall");

        // Part 3: Normal pitched roof (154 at d=6 -> 160 at d=12, +6 < 20) keeps eave at 154.
        let mut bytes3 = Vec::new();
        let (gw, tw) = (33i32, 64i32);
        for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 1, 4, 0, 0] {
            bytes3.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes3.extend(100i16.to_le_bytes()); }
        for r in 0..tw {
            for c in 0..tw {
                let x = c * 5 + 2;
                let h = if (60..180).contains(&x) && (60..140).contains(&(r * 5 + 2)) {
                    (154 + ((x - 60).max(0) / 2).min(24)) as i16
                } else {
                    NONE
                };
                bytes3.extend(h.to_le_bytes());
            }
        }
        bytes3.extend(vec![BUILT | PAVEMENT; (tw * tw) as usize]);
        bytes3.extend(vec![grey(9); (tw * tw) as usize]);
        let style = 32u32 | (28u32 << 8) | (1u32 << 16);
        for w in [0i32, 4, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, style as i32, 100] {
            bytes3.extend(w.to_le_bytes());
        }
        for [x, z, l] in [[60i32, 140, 3], [60, 60, 1], [180, 60, 1], [180, 140, 4 | 1]] {
            for v in [x, z, l] { bytes3.extend(v.to_le_bytes()); }
        }
        clear();
        let at3 = room(bytes3.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes3.as_ptr(), at3, bytes3.len()) };
        assert_eq!(load(), 1);
        let pitched_eave = PACKS.with_borrow(|p| (p[0].verts[0][2] >> 8) as i16 as i32);
        assert!(pitched_eave <= 158, "pitched roof eave was wrongly promoted to {pitched_eave}");
        clear();
    }

    fn palm_test_pack(trunks: &[[i32; 4]], road_x_below: i32) -> Vec<u8> {
        let (gw, tw) = (41i32, 80i32); // 400 x 400 cells (40 m x 40 m)
        let g = 100i16;
        let mut b = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 400, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, trunks.len() as i32, 0] {
            b.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { b.extend(g.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        for j in 0..tw {
            for i in 0..tw {
                let x = i * 5 + 2;
                if x < road_x_below {
                    cls[(j * tw + i) as usize] = ROAD;
                }
            }
        }
        for tr in trunks {
            let ci = (tr[0] / 5).clamp(2, tw - 3);
            let cj = (tr[1] / 5).clamp(2, tw - 3);
            for dj in -2..=2 {
                for di in -2..=2 {
                    let k = ((cj + dj) * tw + (ci + di)) as usize;
                    if cls[k] & 7 != ROAD {
                        cls[k] |= CANOPY;
                        top[k] = tr[2] as i16;
                    }
                }
            }
        }
        for t in top { b.extend(t.to_le_bytes()); }
        b.extend(&cls);
        b.extend(vec![colour(6, 7); (tw * tw) as usize]);
        for tr in trunks {
            for w in tr { b.extend(w.to_le_bytes()); }
        }
        b
    }

    /// Whether a cell gives way (`yields_single`, #1447) is what the cell is, whether the column cache is warm or cold:
    /// the cache answers the ground and the air over it, and a street tree's or a palm's leaves must not be taken for
    /// either. Read over a broadleaf, a feather palm and a fan palm, every cell from the ground to over the crowns.
    #[test]
    fn what_gives_way_is_what_the_cell_is_in_tree_columns() {
        let g = 100i32;
        let broadleaf = [162, 162, 190, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN];
        let feather = [280, 160, g + 140, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
        let fan = [160, 300, g + 160, 1 | (14 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN | TRUNK_PALM_FAN];
        let bytes = palm_test_pack(&[broadleaf, feather, fan], 0);
        for warm in [false, true] {
            clear();
            ROOM.with_borrow_mut(|b| *b = bytes.clone());
            assert_eq!(load(), 1);
            let (mut leaves, mut cells) = (0, 0);
            for &(cx, cz) in &[(162, 162), (280, 160), (160, 300)] {
                for z in (cz - 40..=cz + 40).step_by(3) {
                    for x in (cx - 40..=cx + 40).step_by(3) {
                        for y in g - 4..g + 200 {
                            if warm {
                                solid_single(x, y, z);
                            }
                            let want = crate::kinds::gives_way(crate::kinds::material(kind_single(x, y, z)));
                            assert_eq!(yields_single(x, y, z), want, "({x}, {y}, {z}), cache {}", if warm { "warm" } else { "cold" });
                            cells += 1;
                            leaves += (want > 0.0) as usize;
                        }
                    }
                }
            }
            assert!(leaves > 1000, "the crowns were read: {leaves} leaf cells of {cells}");
        }
    }

    #[test]
    fn street_tree_has_forks_and_a_broken_outline() {
        let tr = [162, 162, 190, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN];
        let mut bytes = palm_test_pack(&[tr], 0);
        let tops = 64 + 41 * 41 * 2;
        for j in 27..=37 {
            for i in 27..=37 {
                let k = j * 80 + i;
                bytes[tops + 2 * k..tops + 2 * k + 2].copy_from_slice(&190_i16.to_le_bytes());
                bytes[tops + 80 * 80 * 2 + k] |= CANOPY;
            }
        }
        clear();
        ROOM.with_borrow_mut(|b| *b = bytes);
        assert_eq!(load(), 1);
        PACKS.with_borrow(|packs| {
            for size in [1, 2] {
                let mut arms = [false; 4];
                let mut heights = std::collections::BTreeSet::new();
                let mut outline = 0;
                let mut profile = [None; 92];
                let first = -25 + size / 2;
                for dx in (first..=25).step_by(size as usize) {
                    for dz in (first..=25).step_by(size as usize) {
                        let (x, z) = (162 + dx, 162 + dz);
                        let col = column(packs, x, z, size);
                        let mut tip = None;
                        for y in (100..=190).step_by(size as usize) {
                            match material(kind_at(&col, x, y, z, size)) {
                                WOOD if dx * dx + dz * dz >= 64 => {
                                    assert!(y > 118, "limb at walking height");
                                    arms[usize::from(dx > 0) * 2 + usize::from(dz > 0)] = true;
                                }
                                LEAVES => {
                                    tip = Some(y);
                                    let p = &mut profile[(y + size / 2 - 100) as usize];
                                    *p = Some(p.map_or(dx, |right: i32| right.max(dx)));
                                }
                                _ => {}
                            }
                        }
                        if let Some(t) = tip {
                            heights.insert(t);
                            if dx * dx + dz * dz >= 20 * 20 {
                                outline += 1;
                            }
                        }
                    }
                }
                let (mut last, mut run) = (None, 0);
                for &right in profile.iter().skip(1).step_by(size as usize) {
                    run = if right.is_some() && last == right {
                        run + size
                    } else {
                        0
                    };
                    assert!(run < 20, "two-metre vertical slab at {right:?}");
                    last = right;
                }
                assert!(
                    arms.iter().filter(|&&a| a).count() >= 3,
                    "bare pole at {size}: {arms:?}"
                );
                assert!(heights.len() >= 8, "flat lid at {size}: {heights:?}");
                assert!(
                    (25..650).contains(&(outline * size * size)),
                    "closed or absent fringe: {outline} at {size}"
                );
            }
        });
        clear();
    }

    #[test]
    fn a_species_match_cannot_use_yard_spillover_to_support_a_measured_stem() {
        let tr = [162, 162, 190, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN | (1 << 19)];
        for fringe in [0, 4] {
            let mut bytes = palm_test_pack(&[tr], 0);
            let tops = 64 + 41 * 41 * 2;
            let classes = tops + 80 * 80 * 2;
            for cls in &mut bytes[classes..classes + 80 * 80] {
                *cls = (*cls & CANOPY) | YARD;
            }
            let root = 32 * 80 + 32;
            bytes[classes + root] = YARD;
            bytes[tops + 2*root..tops + 2*root + 2].copy_from_slice(&NONE.to_le_bytes());
            // A small grass fringe would also be discarded without the label.
            let start = 31 * 80 + 30;
            bytes[classes + start..classes + start + fringe].fill(GRASS_HERE | CANOPY);
            let p = read(&bytes).unwrap();
            assert!(p.trunks.is_empty(), "phantom stem with {fringe} grass returns");
            assert!(p.top[start..start + fringe].iter().all(|&t| t == NONE));
        }
    }

    #[test]
    fn a_planted_yard_tree_survives_without_seeding_other_yard_returns() {
        let tr = [
            162,
            162,
            190,
            2 | (25 << 8) | TRUNK_PLANTED | TRUNK_SPECIES_KNOWN | (1 << 19),
        ];
        let mut bytes = palm_test_pack(&[tr], 0);
        let start = 64 + 41 * 41 * 2 + 80 * 80 * 2;
        for cls in &mut bytes[start..start + 80 * 80] {
            *cls = (*cls & CANOPY) | YARD;
        }
        let p = read(&bytes).unwrap();
        assert_eq!(p.trunks, vec![tr]);
        assert!(matches!(
            p.tree_what(&[None, None], 162, 162, 100, 1, YARD | CANOPY, 0),
            Some(TreeWhat::Crown { trunk: Some(_), .. })
        ));
    }

    #[test]
    fn palm_trunk_crownshaft_and_radiating_fronds_silhouette() {
        let g = 100i32;
        let feather = [160, 160, g + 140, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
        let fan = [280, 160, g + 160, 1 | (14 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN | TRUNK_PALM_FAN];
        let bytes = palm_test_pack(&[feather, fan], 0);
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        // Verify slender trunk (2-3 cells wide per height slice), crownshaft, and radiating fronds at L0 & L1.
        for (px, pz, top_y, label) in [(160, 160, g + 140, "feather"), (280, 160, g + 160, "fan")] {
            let mut wood_rows = 0;
            let mut shaft_rows = 0;
            for y in (g + 10)..=(top_y - 10) {
                let mut w_count = 0;
                let mut l_count = 0;
                for dz in -6..=6 {
                    for dx in -6..=6 {
                        let m = material(kind_single(px + dx, y, pz + dz));
                        if m == WOOD { w_count += 1; }
                        if m == LEAVES { l_count += 1; }
                    }
                }
                if y <= top_y - 30 {
                    assert!((2..=12).contains(&w_count), "{label} trunk cross-section at y={y} should be slender (2-3 cells wide), got {w_count} cells");
                    wood_rows += 1;
                } else if l_count > 0 && w_count == 0 {
                    shaft_rows += 1;
                }
            }
            assert!(wood_rows >= 80, "{label} trunk height too short: {wood_rows}");
            assert!(shaft_rows >= 4, "{label} crownshaft collar missing: {shaft_rows}");

            // Radial frond coverage: check 8 compass octants at radius 10..32 cells around crown.
            let mut octants_hit = [false; 8];
            let mut crown_leaf_cells = 0usize;
            let mut crown_total_cells = 0usize;
            for dz in -32..=32 {
                for dx in -32..=32 {
                    let r2 = dx * dx + dz * dz;
                    if !(100..=1024).contains(&r2) { continue; }
                    let ang = (dz as f32).atan2(dx as f32).rem_euclid(std::f32::consts::TAU);
                    let oct = ((ang / std::f32::consts::TAU) * 8.0).floor() as usize % 8;
                    for y in (top_y - 30)..=(top_y + 4) {
                        crown_total_cells += 1;
                        if material(kind_single(px + dx, y, pz + dz)) == LEAVES {
                            octants_hit[oct] = true;
                            crown_leaf_cells += 1;
                        }
                    }
                }
            }
            let covered = octants_hit.iter().filter(|&&v| v).count();
            assert!(covered >= 7, "{label} radiating fronds must cover >= 7/8 octants, got {covered}");
            // Must not collapse into a solid green cube (< 25% volumetric density in outer frond annulus).
            assert!(crown_leaf_cells * 4 < crown_total_cells, "{label} palm crown too dense/blocky: {crown_leaf_cells}/{crown_total_cells}");

            // Every frond cell at L0 must be 6-connected back to the palm trunk (zero floating specks in sky).
            let mut visited = std::collections::HashSet::new();
            let mut queue = std::collections::VecDeque::new();
            let seed = (px, g + 40, pz);
            assert!(matches!(material(kind_single(seed.0, seed.1, seed.2)), WOOD | LEAVES));
            visited.insert(seed);
            queue.push_back(seed);
            let mut all_palm = std::collections::HashSet::new();
            for y in (g + 20)..=(top_y + 20) {
                for dz in -52..=52 {
                    for dx in -52..=52 {
                        let m = material(kind_single(px + dx, y, pz + dz));
                        if m == WOOD || m == LEAVES {
                            all_palm.insert((px + dx, y, pz + dz));
                        }
                    }
                }
            }
            while let Some((cx, cy, cz)) = queue.pop_front() {
                for (ax, ay, az) in [(1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)] {
                    let nb = (cx + ax, cy + ay, cz + az);
                    if all_palm.contains(&nb) && visited.insert(nb) {
                        queue.push_back(nb);
                    }
                }
            }
            let disconnected: Vec<_> = all_palm.difference(&visited).collect();
            assert!(disconnected.is_empty(), "{label} has {} disconnected frond/trunk voxels, sample: {:?}", disconnected.len(), &disconnected[..disconnected.len().min(6)]);

            // L1 (size = 2, 20 cm cells) must also preserve palm trunk & fronds cleanly via `owned_column`.
            PACKS.with_borrow(|packs| {
                let mut l1_wood = 0;
                let mut l1_leaves = 0;
                for dz in (-28..=28).step_by(2) {
                    for dx in (-28..=28).step_by(2) {
                        let oc = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, px + dx, pz + dz, 2, 0);
                        let c = oc.as_column(packs);
                        for y in ((g + 10)..=(top_y + 4)).step_by(2) {
                            let m = material(kind_at(&c, px + dx, y, pz + dz, 2));
                            if m == WOOD { l1_wood += 1; }
                            if m == LEAVES { l1_leaves += 1; }
                        }
                    }
                }
                assert!(l1_wood >= 20, "{label} L1 trunk missing ({l1_wood})");
                assert!(l1_leaves >= 40, "{label} L1 fronds missing ({l1_leaves})");
            });
        }
        clear();
    }

    #[test]
    fn narrow_tree_missing_root_sample_is_solid_before_any_kind_query() {
        let tr = [162, 162, 190, 2 | (10 << 8) | TRUNK_SPECIES_KNOWN | TRUNK_PLANTED | (1 << 19)];
        let mut bytes = palm_test_pack(&[tr], 0);
        let tops = 64 + 41 * 41 * 2;
        let k = 32 * 80 + 32;
        bytes[tops + 2 * k..tops + 2 * k + 2].copy_from_slice(&NONE.to_le_bytes());
        bytes[tops + 80 * 80 * 2 + k] &= !CANOPY;
        clear();
        ROOM.with_borrow_mut(|b| *b = bytes);
        assert_eq!(load(), 1);
        let solid = solid_single(162, 110, 162);
        let generated = PACKS.with_borrow(|packs| {
            let oc = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, 162, 162, 1, 0);
            kind_at(&oc.as_column(packs), 162, 110, 162, 1)
        });
        assert_eq!(material(generated), WOOD);
        assert_eq!(kind_single(162, 110, 162), generated);
        assert!(solid);
        clear();
    }

    #[test]
    fn a_low_survey_return_does_not_shorten_a_grounded_stem() {
        let tr = [162, 162, 220, 2 | (36 << 8) | TRUNK_SPECIES_KNOWN | (1 << 19)];
        let mut bytes = palm_test_pack(&[tr], 0);
        let root = 64 + 41 * 41 * 2 + 2 * (32 * 80 + 32);
        bytes[root..root + 2].copy_from_slice(&130_i16.to_le_bytes());
        clear();
        ROOM.with_borrow_mut(|b| *b = bytes);
        assert_eq!(load(), 1);
        assert_eq!(under(162, 140, 162, 1), 141);
        assert_eq!(material(kind_single(162, 140, 162)), WOOD);
        assert!(solid_single(162, 140, 162));
        assert!(street_probe(162, 162)[4] > 140);
        clear();
    }

    #[test]
    fn an_overlapping_taller_stem_keeps_its_grounded_edge() {
        let short = [162, 162, 140, 1 | (25 << 8) | TRUNK_SPECIES_KNOWN];
        let tall = [166, 162, 220, 3 | (58 << 8) | TRUNK_SPECIES_KNOWN | (4 << 19)];
        let packs = [read(&palm_test_pack(&[short, tall], 0)).unwrap()];
        for x in 162..=168 {
            let c = column(&packs, x, 162, 1);
            assert_eq!(material(kind_at(&c, x, 110, 162, 1)), WOOD, "stem at {x}");
        }
    }

    #[test]
    fn a_planted_fringe_neither_preserves_survey_noise_nor_supports_a_measured_stem() {
        let placed = [162, 162, 190, 2 | (36 << 8) | TRUNK_PLANTED | TRUNK_SPECIES_KNOWN];
        let measured = [192, 162, 180, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN];
        let mut bytes = palm_test_pack(&[placed, measured], 0);
        let tops = 64 + 41 * 41 * 2;
        let classes = tops + 80 * 80 * 2;
        for cls in &mut bytes[classes..classes + 80 * 80] {
            *cls = (*cls & CANOPY) | YARD;
        }
        let root = 32 * 80 + 38;
        bytes[classes + root] = YARD;
        bytes[tops + 2*root..tops + 2*root + 2].copy_from_slice(&NONE.to_le_bytes());
        // Four planted grass samples beside four lower, unplanted grass
        // samples within the same radius. Only the latter enter lidar cleanup.
        for j in 30..34 {
            bytes[classes + j*80 + 36] = GRASS_HERE | PLANTED_CROWN;
            bytes[classes + j*80 + 37] = GRASS_HERE | CANOPY;
        }
        let p = read(&bytes).unwrap();
        assert_eq!(p.trunks, vec![placed]);
        for j in 30..34 {
            assert_eq!(p.top[j*80 + 36], 180);
            assert_eq!(p.class[j*80 + 36], GRASS_HERE | CANOPY);
            assert_eq!(p.top[j*80 + 37], NONE);
        }
        assert_eq!(p.trunk(192, 162).unwrap().1, placed);
    }

    #[test]
    fn planted_yard_crown_crosses_a_single_grass_return_but_lidar_noise_does_not() {
        let tr = [162, 162, 190, 2 | (36 << 8) | TRUNK_PLANTED | TRUNK_SPECIES_KNOWN | (1 << 19)];
        let mut bytes = palm_test_pack(&[tr], 0);
        let tops = 64 + 41 * 41 * 2;
        let classes = tops + 80 * 80 * 2;
        for cls in &mut bytes[classes..classes + 80 * 80] {
            *cls = (*cls & CANOPY) | YARD;
        }
        let edge = 32 * 80 + 33;
        let stray = 32 * 80 + 57;
        for k in [edge, stray] {
            bytes[classes + k] = GRASS_HERE | CANOPY;
            bytes[tops + 2*k..tops + 2*k + 2].copy_from_slice(&190_i16.to_le_bytes());
        }
        bytes[classes + edge] = GRASS_HERE | PLANTED_CROWN;
        let p = read(&bytes).unwrap();
        assert_eq!(p.top[stray], NONE);
        assert_eq!(p.top[edge], 190);
    }

    #[test]
    fn a_missing_root_return_still_respects_the_surveyed_road_edge() {
        let tr = [162, 162, 190, 2 | (10 << 8) | TRUNK_SPECIES_KNOWN | TRUNK_PLANTED | (1 << 19)];
        let mut bytes = palm_test_pack(&[tr], 160);
        let tops = 64 + 41 * 41 * 2;
        let k = 32 * 80 + 32;
        bytes[tops + 2*k..tops + 2*k + 2].copy_from_slice(&NONE.to_le_bytes());
        bytes[tops + 80 * 80 * 2 + k] &= !CANOPY;
        clear();
        ROOM.with_borrow_mut(|b| *b = bytes);
        assert_eq!(load(), 1);
        assert_eq!(take_kerbs(&[(false, vec![[164, 210], [164, 110]])]), 1);
        let solid = solid_single(162, 110, 162);
        let cold = kind_single(162, 110, 162);
        assert_eq!(street_probe(162, 162)[1] & 7, ROAD as i32);
        assert_eq!(under(162, 110, 162, 1), i32::MIN);
        assert_eq!(cold, 0);
        assert!(!solid);
        assert_eq!(kind_single(162, 110, 162), cold);
        clear();
    }

    #[test]
    fn overlapping_crowns_keep_the_short_tree_and_the_air_below_the_cypress() {
        for tag in [TRUNK_SPECIES_KNOWN, 0] {
            let short = [182, 162, 140, 1 | (25 << 8) | tag];
            let tall = [162, 162, 220, 3 | (58 << 8) | TRUNK_SPECIES_KNOWN | (4 << 19)];
            let mut bytes = palm_test_pack(&[short, tall], 0);
            let tops = 64 + 41 * 41 * 2;
            for j in 30..=34 {
                for i in 34..=38 {
                    let k = j * 80 + i;
                    bytes[tops + 2 * k..tops + 2 * k + 2].copy_from_slice(&217_i16.to_le_bytes());
                }
            }
            let packs = [read(&bytes).unwrap()];
            let col = column(&packs, 182, 162, 1);
            let at = |y| material(kind_at(&col, 182, y, 162, 1));
            assert_eq!(at(110), WOOD);
            assert!((130..=140).any(|y| at(y) == LEAVES));
            assert_eq!(at(160), 0);
            assert!((180..=217).any(|y| at(y) == LEAVES));
            assert_eq!(at(218), 0);
        }
    }

    #[test]
    fn bridge_clips_grounded_wood_even_when_all_leaves_are_above_the_deck() {
        let mut bridges = ColumnBridges::EMPTY;
        bridges.deck_n = 1;
        bridges.decks[0] = Some(bridges::BridgeHit {
            top_g: 180, soffit: 170, thick: 10, top4: 724, edge_dist: 5.0, signed: 0.0,
            hl: 5.0, hr: 5.0, along: 0.0, on_barrier: false, on_sidewalk: false,
            ramp_in: false, flags: 0, y4: 724.0, weight: 1.0, walled: false, out_x: 0.0, out_z: 0.0,
        });
        let tr = [162, 162, 220, 3 | (58 << 8) | TRUNK_SPECIES_KNOWN | (4 << 19)];
        let tree = vegetation::crown(tr, 100, 162, 162, 100, 220, false, 1, 0).unwrap();
        assert!(matches!(tree.clipped(&bridges, 100),
            Some(TreeWhat::Crown { top: 166, trunk: Some([100, 166]), foot, .. }) if foot > 166));

        // At the meeting point the short tree supplies the remaining leaves,
        // but the taller tree's stem reaches the bridge clearance.
        let short = [162, 162, 140, 1 | (25 << 8) | TRUNK_SPECIES_KNOWN];
        let tall = [166, 162, 220, 3 | (58 << 8) | TRUNK_SPECIES_KNOWN | (4 << 19)];
        let packs = [read(&palm_test_pack(&[short, tall], 0)).unwrap()];
        let p = &packs[0];
        let (class, tint) = p.surface(164, 162);
        let clipped = p.tree_what(&[None, None], 164, 162, 100, 1, class, tint)
            .and_then(|tree| tree.clipped(&bridges, 100)).unwrap();
        let col = column(&packs, 164, 162, 1);
        let at = |y| material(tree_cell(&clipped, &col, 164, 162, y, 1));
        assert!(matches!(clipped, TreeWhat::Crown { foot, top, .. } if foot <= top && top <= 140));
        assert_eq!(at(166), WOOD);
        assert_eq!(at(167), 0);
        assert_eq!(clipped.top(), 166);
    }

    #[test]
    fn a_nearby_inventory_match_cannot_turn_a_lidar_pole_into_solid_wood() {
        // Both survey returns match the same plane within 3.5 m. The
        // narrow return has nearby canopy but no leaves over its base.
        let species = TRUNK_SPECIES_KNOWN | (1 << 19);
        let plane = [162, 162, 190, 2 | (25 << 8) | species];
        let pole = [192, 162, 190, 2 | (10 << 8) | species];
        let mut bytes = palm_test_pack(&[plane, pole], 0);
        let tops = 64 + 41 * 41 * 2;
        let k = 32 * 80 + 38;
        bytes[tops + 2*k..tops + 2*k + 2].copy_from_slice(&NONE.to_le_bytes());
        bytes[tops + 80 * 80 * 2 + k] &= !CANOPY;
        clear();
        ROOM.with_borrow_mut(|b| *b = bytes);
        assert_eq!(load(), 1);
        assert_eq!(material(kind_single(162, 110, 162)), WOOD);
        assert!(!solid_single(192, 110, 162));
        assert_eq!(kind_single(192, 110, 162), 0);
        PACKS.with_borrow(|packs| assert_eq!(packs[0].trunk(192, 162).unwrap().1, plane));
        clear();
    }

    #[test]
    fn narrow_plane_keeps_its_trunk_but_lidar_poles_and_road_roots_do_not() {
        // plant(..., "plane", radius_m=1.0) on flat ground, with a 9 m leader.
        let flags = 2 | (10 << 8) | TRUNK_SPECIES_KNOWN | TRUNK_PLANTED | (1 << 19);
        let plane = [162, 162, 190, flags];
        let pole = [282, 162, 180, 2 | (10 << 8)]; // below the legacy palm height threshold
        let road = [77, 162, 190, flags]; // canopy overlaps the kerb at x=80
        let packs = [read(&palm_test_pack(&[plane, pole, road], 80)).unwrap()];
        assert_eq!(packs[0].trunk(162, 162), Some((0.0, plane)));
        assert!(packs[0].trunk(282, 162).is_none());
        assert!(packs[0].trunk(77, 162).is_none());
        for size in [1, 2] {
            let trunk = column(&packs, 162, 162, size);
            assert_eq!(material(kind_at(&trunk, 162, 110, 162, size)), WOOD);
            assert!((170..=190).any(|y| material(kind_at(&trunk, 162, y, 162, size)) == LEAVES));
        }
    }

    #[test]
    fn palm_legacy_fallback_and_broadleaf_preservation() {
        let g = 100i32;
        // [0] Legacy tall slender palm (no species bits: tall=140, mr=15 -> 9.3x ratio -> activates palm).
        let legacy_palm = [120, 160, g + 140, 2 | (15 << 8)];
        // [1] Confirmed broadleaf (TRUNK_SPECIES_KNOWN without TRUNK_PALM -> stays rounded Crown even if tall/narrow).
        let confirmed_broad = [220, 160, g + 140, 2 | (15 << 8) | TRUNK_SPECIES_KNOWN];
        // [2] Wide untagged broadleaf (tall=120, mr=35 -> stays rounded Crown).
        let wide_broad = [320, 160, g + 120, 2 | (35 << 8)];
        // [3] Untagged skinny lidar spire (>23 m tall with mr <= 1.2 m): must NOT turn into a tall rooftop palm.
        let tall_spire = [120, 280, g + 316, 2 | (10 << 8)];
        // [4] Embarcadero-scale untagged median palm (tall=134, mr=25 -> 5.36x ratio -> activates palm).
        let median_palm = [260, 280, g + 134, 2 | (25 << 8)];
        let bytes = palm_test_pack(&[legacy_palm, confirmed_broad, wide_broad, tall_spire, median_palm], 0);
        let pack = read(&bytes).expect("valid pack");
        let packs = [pack];

        assert!(matches!(column(&packs, 120, 160, 1).what, What::Palm(_)), "tall slender legacy tree should activate palm");
        assert!(matches!(column(&packs, 220, 160, 1).what, What::Crown { .. }), "confirmed broadleaf must stay broadleaf Crown");
        assert!(matches!(column(&packs, 320, 160, 1).what, What::Crown { .. }), "wide untagged tree must stay broadleaf Crown");
        assert!(!matches!(column(&packs, 120, 280, 1).what, What::Palm(_)), "untagged >23 m skinny lidar spire must stay filtered");
        assert!(matches!(column(&packs, 260, 280, 1).what, What::Palm(_)), "tall 2.5 m radius untagged palm should activate palm");
    }

    #[test]
    fn palm_leaning_trunk_has_no_gaps_across_lods() {
        let g = 100i32;
        // Tall leaning palm (31.6 m) whose curved trunk crosses coarse LOD cell centers.
        let palm = [200, 200, g + 316, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
        let bytes = palm_test_pack(&[palm], 0);
        let pack = read(&bytes).expect("valid pack");
        let packs = [pack];
        for size in [1, 2, 4, 8] {
            let half = size / 2;
            let mut y = g + 2 + half;
            while y < g + 280 {
                let mut found = false;
                for z in (190i32..=210).step_by(size as usize) {
                    let cz = z - (z.rem_euclid(size)) + half;
                    for x in (190i32..=210).step_by(size as usize) {
                        let cx = x - (x.rem_euclid(size)) + half;
                        let col = column(&packs, cx, cz, size);
                        if matches!(col.what, What::Palm(_)) {
                            let m = material(kind_at(&col, cx, y, cz, size));
                            if m == WOOD || m == LEAVES {
                                found = true;
                                break;
                            }
                        }
                    }
                    if found {
                        break;
                    }
                }
                assert!(found, "leaning palm trunk dropped out at size={size} y={y}");
                y += size;
            }
        }
    }

    #[test]
    fn palm_never_plants_on_road_and_preserves_carriageway_clearance() {
        let g = 100i32;
        // Road is x < 180; palm [0] sits directly on ROAD (x=100), palm [1] sits on PAVEMENT near kerb (x=196).
        let road_palm = [100, 200, g + 140, 2 | (16 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
        let kerb_palm = [196, 200, g + 140, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
        let bytes = palm_test_pack(&[road_palm, kerb_palm], 180);
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        // Road-planted palm trunk is rejected: zero WOOD/LEAVES above road at (100, 200).
        for y in (g + 1)..=(g + 150) {
            assert_eq!(kind_single(100, y, 200), 0, "road-planted palm should be suppressed at y={y}");
        }
        // Pavement palm near kerb never intrudes below 3.2 m (g + 32) over adjacent ROAD cells (x < 180).
        for x in 150..180 {
            for dz in -30..=30 {
                for y in (g + 1)..(g + 32) {
                    let m = material(kind_single(x, y, 200 + dz));
                    assert!(m != WOOD && m != LEAVES, "palm intruded into road clearance at ({x}, {y}, {})", 200 + dz);
                }
            }
        }
        clear();
    }

    #[test]
    fn style_c_stone_base_leaves_unsurveyed_secondary_doors_clear() {
        // A level side street marked for windows but with no explicit stoop
        // or garage bit. The ordinary ground floor still chooses timber doors.
        let mut bytes = pack();
        for g in bytes[64..64 + 65 * 65 * 2].chunks_exact_mut(2) {
            g.copy_from_slice(&140i16.to_le_bytes());
        }
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = bytes);
        assert_eq!(load(), 1);
        let ptr = street_faces::bay_street_faces_local(300, 160);
        // Copy before making any other call into the world.
        let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) }.to_vec();
        let stone: Vec<_> = faces.iter().filter(|f| f.form == 24.0 && f.z == 40.0).collect();
        assert!(!stone.is_empty());
        let mut openings = 0;
        for x in 210..390 {
            if material(kind_single(x, 145, 201)) == WOOD {
                openings += 1;
                assert!(stone.iter().all(|f| (f.x - ((x - 300) as f32 + 0.5)).abs() >= f.width * 0.5), "blocked door at {x}");
            }
        }
        assert!(openings > 0);
        style(false);
        clear();
    }

    #[test]
    fn style_c_shops_step_with_the_street_without_losing_the_display_or_cutting_the_awning() {
        // The test street climbs 4 m along 20 m of frontage. Counting from the lowest corner
        // buried the first floor's windows and left the wall under the shop signs blank.
        let mut bytes = pack();
        let row = bytes.len() - (4 * 4 + 4 * 12 + 24);
        let flags = 32u32 | 30 << 8 | 1 << 16 | 1 << 20 | 7 << 24;
        bytes[row + 16..row + 20].copy_from_slice(&flags.to_le_bytes());
        bytes[row + 32..row + 36].copy_from_slice(&(3i32 | 16 << 24).to_le_bytes());
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = bytes);
        assert_eq!(load(), 1);
        for lo in [200, 250, 300, 350] {
            let mut glass = 0;
            let mut doors = 0;
            let mut canvas = Vec::new();
            let paint = PACKS.with_borrow(|packs| packs[0].buildings[0].wall);
            for x in lo..lo + 50 {
                let g = ground(x, 200);
                let pane = |dy| (200..203).any(|z| material(kind_single(x, g + dy, z)) == GLASS);
                if pane(13) {
                    glass += 1;
                    // At a diagonal a ray can pass the stepped edge of a one-cell backing.
                    for z in [202, 203] {
                        assert_ne!(kind_single(x, g + 13, z), paint, "exposed facade behind display at {x},{z}");
                    }
                    if (200..203).any(|z| material(kind_single(x, g + 4, z)) == WOOD) {
                        doors += 1;
                    }
                }
                for y in g + 1..=g + 45 {
                    if kind_single(x, y, 190) != 0 {
                        assert!(y >= ground(x, 190) + 23, "canopy obstructs the sidewalk at {x}");
                        canvas.push(y);
                    }
                }
            }
            assert!(glass >= 28, "a majority of the shop at {lo} should be display glass, got {glass}/50");
            assert!(doors >= 5, "missing glazed door at {lo}");
            assert!(canvas.len() >= 80, "awning gone at {lo}");
            let shop = PACKS.with_borrow(|packs| packs[0].facade_idx(lo + 25, 190, 1).unwrap().1.shop.unwrap());
            let belt = 140 + shop.belt;
            for dx in 3..47 {
                let x = lo + dx;
                for z in 188..200 {
                    let sample = (belt - 10..belt).any(|y| material(kind_single(x, y, z)) == PLASTER);
                    assert!(sample, "gap in awning at {x},{z}");
                }
            }
            assert!(canvas.iter().max().unwrap() - canvas.iter().min().unwrap() <= 2, "tilted awning at {lo}");
        }
        style(false);
        clear();
    }

    #[test]
    fn style_c_mixed_use_bays_have_level_supports_above_the_highest_shop() {
        // The first bay stands over one shop, the second straddles a metre step
        // between two canopies. Both sides must start above the uphill lintel.
        let mut bytes = pack();
        let row = bytes.len() - (4 * 4 + 4 * 12 + 24);
        let flags = 30u32 | 36 << 8 | 1 << 16 | 1 << 20 | 2 << 24;
        bytes[row + 16..row + 20].copy_from_slice(&flags.to_le_bytes());
        bytes[row + 32..row + 36].copy_from_slice(&(3i32 | 19 << 24).to_le_bytes());
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = bytes);
        assert_eq!(load(), 1);
        for (x, belt, sill) in [(228, 181, 184), (297, 201, 207), (302, 201, 207)] {
            let at = |y, depth| kind_single(x, y, 200 - depth);
            assert_eq!(at(belt + 1, 8), 0, "unsupported projection at {x}");
            assert_ne!(at(belt + 1, 3), 0, "missing bracket at {x}");
            assert_eq!(material(at(belt + 3, 10)), PLASTER, "missing belt at {x}");
            assert_eq!(material(at(sill, 11)), PLASTER, "missing sill at {x}");
            assert_eq!(material(at(sill + 1, 9)), GLASS, "lost sash at {x}");
        }
        PACKS.with_borrow(|packs| {
            let (i, p) = packs[0].facade_idx(228, 193, 1).unwrap();
            let b = &packs[0].buildings[i];
            assert_eq!(synthetic_bay_at(b, &p, 48, 56, 43, 1), None, "no blind projection below a low eave");
        });
        style(false);
        clear();
    }

    #[test]
    fn style_c_bay_has_three_glazed_faces_and_a_continuous_sill() {
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(12, 3)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 32, module: 36, home: true, special: 0, ground_floor: 0, seed: 2, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [108, 100],
        };
        let at = |u: f32, d: f32, y| {
            let p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: d, along: 18.0 + u, round: 18.0 + u, long: 108.0, looks: 3 | (1 << 24), side: 1, on: [0.0, 0.0] };
            synthetic_bay_at(&b, &p, y, 96, y, 1).unwrap_or(0)
        };
        style(true);
        let low = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 5.5, along: 18.0,
            round: 18.0, long: 108.0, looks: 3 | 128 | (1 << 24), side: 1, on: [0.0, 0.0] };
        assert_eq!(synthetic_bay_at(&b, &low, 42, 50, 42, 1), None, "a low house keeps the flat sash");
        let face = |u: f32, y| (0..14).rev().find_map(|i| {
            let k = at(u, i as f32 + 0.5, y);
            (k != 0).then_some((i, material(k)))
        });
        let (centre, mat) = face(0.5, 45).expect("central sash");
        assert_eq!(mat, GLASS, "one tall, undivided sash");
        assert!(centre >= 6, "bay needs room to turn the corners");
        for offset in [-7.0, 7.0] {
            for y in [37, 45, 57, 74, 83] {
                assert_eq!(at(offset, 9.5, y), b.wall, "house paint must continue up the corner posts");
            }
        }
        for sign in [-1., 1.] {
            let (cheek, mat) = face(sign * 10.5, 45).expect("side light");
            assert!(cheek < centre && mat == GLASS, "angled cheek must have a glazed return");
            for j in 0..13 {
                assert_eq!(face(sign * (j as f32 + 0.5), 39).map(|(_, m)| m), Some(PLASTER), "sill gap");
            }
        }
        assert!(face(0.5, 39).unwrap().0 > centre, "sill casts a shadow");
        assert_eq!(face(0.5, 49).unwrap().1, PLASTER, "meeting rail");
        assert_eq!(face(0.5, 21), None, "clear ground floor");
        style(false);
    }

    #[test]
    fn style_c_escape_has_an_open_rail_and_stairs_between_landings() {
        let mut bytes = pack();
        let row = bytes.len() - (4 * 4 + 4 * 12 + 24);
        bytes[row + 32..row + 36].copy_from_slice(&(3i32 | 32 << 24).to_le_bytes());
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = bytes);
        assert_eq!(load(), 1);
        let steel = |x, y, depth| material(kind_single(x, y, 200 - depth)) == STEEL;
        let width = |y| (284..316).filter(|&x| steel(x, y, 11)).count();
        assert!(width(202) >= 28 && width(212) >= 28, "missing landing or handrail");
        assert!((4..14).contains(&width(207)), "rail should have posts with air between");
        // Looking up from the pavement, daylight must pass through every
        // section of the grating. A solid slab also passes the front view.
        for start in (285..315).step_by(5) {
            let open = (start..start + 5).filter(|&x| (3..=8).all(|d| !steel(x, 202, d))).count();
            assert!((1..5).contains(&open), "expected bars and air at {start}, found {open} gaps");
        }
        for dy in [6, 16, 26] {
            let x = 300 + (dy - 16) * 2 / 3;
            assert!((x - 2..=x + 2).any(|u| steel(u, 202 + dy, 7)), "missing stair at {dy}");
        }
        PACKS.with_borrow(|packs| {
            let c = column(packs, 301, 190, 2);
            for y in [202, 212] {
                assert_eq!(material(kind_at(&c, 300, y, 190, 2)), STEEL, "lost ironwork at 20 cm, row {y}");
            }
        });
        style(false);
        clear();
    }

    #[test]
    fn style_c_unsurveyed_eave_uses_roof_samples_across_the_block_edge() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        PACKS.with_borrow_mut(|packs| {
            let p = &mut packs[0];
            p.roofs.clear();
            p.buildings[0].eave_med = 180;
            p.verts[0][2] = 3 | (2 << 24);
            p.top.fill(220);
            p.highs.fill(180);
            include_frontage_bounds(p);
            let k = ((191 - p.gz0) >> BLOCK) * p.bw + ((255 - p.gx0) >> BLOCK);
            assert!(p.highs[k as usize] >= 220);
        });
        style(false);
        clear();
    }

    #[test]
    fn style_c_high_street_eave_carries_over_the_block_edge() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        PACKS.with_borrow_mut(|packs| {
            let p = &mut packs[0];
            p.roofs.clear();
            p.buildings[0].eave_med = 180;
            p.verts[0][2] = 3 | 128 | (260 << 8) | (3 << 24);
            p.highs.fill(180);
            include_frontage_bounds(p);
        });
        let (x,z) = (255,191);
        let mut cells = 0;
        let ceiling = span(x >> 6, z >> 6, 0).1;
        for y in 200..260 {
            let full = PACKS.with_borrow(|packs| kind_at(&column(packs, x, z, 1), x, y, z, 1));
            if full == 0 { continue; }
            cells += 1;
            assert_eq!(kind_single(x,y,z), full, "fast lookup culled a bay cell at {y}");
            assert!(y >> 6 <= ceiling, "span culled the sector at {y}");
        }
        assert!(cells > 0);
        style(false);
        clear();
    }

    #[test]
    fn style_c_escape_clears_a_rise_away_from_the_wall() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        PACKS.with_borrow_mut(|packs| {
            let p = &mut packs[0];
            p.buildings[0].storey = 26;
            p.verts[0][2] = 3 | 128 | (260 << 8) | (32 << 24);
            p.ground.fill(140);
            for i in 0..p.gw { p.ground[(19 * p.gw + i) as usize] = 142; }
        });
        for z in 189..200 {
            assert_ne!(material(kind_single(300,164,z)), STEEL, "truncated first landing at z={z}");
            assert_eq!(material(kind_single(300,190,z)), STEEL, "upper landing missing at z={z}");
        }
        style(false);
        clear();
    }

    #[test]
    fn style_c_landing_clears_a_single_high_grid_knot() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        PACKS.with_borrow_mut(|packs| {
            let p = &mut packs[0];
            p.buildings[0].storey = 26;
            p.verts[0][2] = 3 | 128 | (260 << 8) | (32 << 24);
            p.ground.fill(140);
            p.ground[(19 * p.gw + 29) as usize] = 142;
        });
        for x in 286..314 {
            assert_ne!(material(kind_single(x,164,190)), STEEL, "partial landing at {x}");
            assert_eq!(material(kind_single(x,190,190)), STEEL);
        }
        style(false);
        clear();
    }

    #[test]
    fn style_c_tree_beside_a_projecting_house_keeps_its_trunk() {
        clear();
        style(true);
        let mut bytes = pack();
        let top = 64 + 65 * 65 * 2;
        for j in 32..38 {
            for i in 60..67 {
                let k = j * 128 + i;
                bytes[top + 2*k..top + 2*k + 2].copy_from_slice(&245i16.to_le_bytes());
                bytes[top + 128*128*2 + k] = PAVEMENT | CANOPY;
            }
        }
        let n = bytes.len();
        for (chunk, val) in bytes[n-16..].chunks_exact_mut(4).zip([315i32, 185, 245, 1]) {
            chunk.copy_from_slice(&val.to_le_bytes());
        }
        ROOM.with_borrow_mut(|r| *r = bytes);
        assert_eq!(load(), 1);
        let check_trunk = || {
            PACKS.with_borrow(|packs| {
                assert!(!packs[0].trunks.is_empty(), "fixture lost its tree before projection");
                let owned = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, 315, 185, 1, 0);
                assert_eq!(material(kind_at(&owned.as_column(packs), 315, 170, 185, 1)), WOOD);
            });
            assert_eq!(material(kind_single(315, 170, 185)), WOOD);
        };
        check_trunk();
        // A hole in the roof survey must not clear the pavement either.
        PACKS.with_borrow_mut(|packs| {
            let p = &mut packs[0];
            p.verts[0][2] = 3;
            let i = p.cell(315, 204).unwrap();
            p.top[i] = NONE;
            let (bi, probe) = p.facade_idx(315, 185, 1).unwrap();
            assert_eq!(probe.far, 14.5);
            assert!(p.projection_roof(bi, &probe, 315, 185).is_none());
        });
        check_trunk();
        style(false);
        clear();
    }

    #[test]
    fn style_c_surveyed_kerb_keeps_bays_out_of_the_road_in_single_queries() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        PACKS.with_borrow_mut(|packs| {
            let p = &mut packs[0];
            p.ground.fill(140);
            p.buildings[0].module = 36;
            p.buildings[0].seed = 7;
            p.verts[0][2] = 3 | 128 | (260 << 8);
            for j in 32..40 {
                p.class[j*128..(j+1)*128].fill(if j < 38 { ROAD } else { PAVEMENT });
            }
        });
        let mut masonry = Vec::new();
        PACKS.with_borrow(|packs| {
            for x in 220..380 {
                let c = column(packs, x, 191, 1);
                for y in 173..188 {
                    if kind_at(&c,x,y,191,1) != 0 { masonry.push((x,y)); }
                }
            }
        });
        assert!(!masonry.is_empty());
        assert_eq!(take_kerbs(&[(false, vec![[190,194],[410,194]])]),1);
        PACKS.with_borrow(|packs| {
            let c = column(packs, 300, 191, 1);
            assert_eq!(material(c.ground), ASPHALT);
            assert!(column_for_min_y(packs, 100, 191, 1, Some(175)).1, "open air keeps the fast path");
        });
        for (x,y) in masonry { assert_eq!(kind_single(x,y,191), 0, "road collision at {x},{y}"); }
        style(false);
        clear();
    }

    #[test]
    fn style_c_shop_uses_the_eave_over_each_section() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        // The two 5 m edges form one stepped run. Only one roof clears its fascia.
        for (left, right, fallback, side) in [(240, 150, 150, -1), (150, 240, 240, 1), (0, 150, 240, -1)] {
            PACKS.with_borrow_mut(|packs| {
                let p = &mut packs[0];
                let b = &mut p.buildings[0];
                b.count = 5;
                b.ground_floor = 1;
                b.eave_med = fallback;
                let shop = |h| 3 | (16 << 24) | if h == 0 { 0 } else { 128 | (h << 8) };
                p.verts = vec![[200,200,shop(left)], [250,200,shop(right)], [300,200,1],
                               [300,400,1], [200,400,5]];
                p.edge_len = vec![50.0,50.0,200.0,100.0,200.0];
            });
            let ptr = street_faces::bay_street_faces_local(250,160);
            let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
            let shops: Vec<_> = faces.iter().filter(|r| r.form == 0.0).collect();
            assert_eq!(shops.len(), 1);
            assert!(shops[0].x * side as f32 > 0.0);
        }
        style(false);
        clear();
    }

    #[test]
    fn style_c_split_shop_is_independent_of_the_first_vertex() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        for rotation in 0..5 {
            PACKS.with_borrow_mut(|packs| {
                let p = &mut packs[0];
                p.buildings[0].count = 5;
                p.buildings[0].ground_floor = 1;
                let shop = 3 | 128 | (260 << 8) | (16 << 24);
                p.verts = vec![[200,200,shop], [215,200,shop], [230,200,1], [230,400,1], [200,400,1]];
                p.edge_len = vec![15.0, 15.0, 200.0, 30.0, 200.0];
                p.verts.rotate_left(rotation);
                p.edge_len.rotate_left(rotation);
                p.verts[4][2] |= 4;
            });
            let ptr = street_faces::bay_street_faces_local(215,160);
            let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
            let shops: Vec<_> = faces.iter().filter(|r| r.form == 0.0).collect();
            assert_eq!(shops.len(), 1, "rotation {rotation}");
            let shop = shops[0];
            assert_eq!((shop.x, shop.z, shop.width, shop.canopy), (0.0, 40.0, 30.0, 1.0));
            let (lo, hi) = shop.edit_bounds(215, 160);
            assert!(lo[2] <= 186 && hi[2] >= 200, "the full valance must yield to edits");
        }
        style(false);
        clear();
    }

    #[test]
    fn style_c_party_walls_only_skip_edges_already_painted() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        for (lengths, expected) in [([75, 110, 120], vec![220.0]), ([220, 190, 40], vec![210.0, 220.0])] {
            PACKS.with_borrow_mut(|packs| {
                let p = &mut packs[0];
                let b = &mut p.buildings[0];
                b.count = 6;
                b.home = true;
                b.ground_floor = 1;
                b.seed = 7;
                let mut x = 100;
                p.verts.clear();
                p.edge_len.clear();
                for len in lengths {
                    p.verts.push([x, 200, 128 | (360 << 8)]);
                    p.edge_len.push(len as f32);
                    x += len;
                }
                p.verts.extend([[x,200,1], [x,400,1], [100,400,5]]);
                p.edge_len.extend([200.0, (x - 100) as f32, 200.0]);
            });
            for rotation in 0..6 {
                let ptr = street_faces::bay_street_faces_local(260,160);
                let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
                let paint: Vec<_> = faces.iter().filter(|r| r.form == 20.0).map(|r| r.width).collect();
                assert_eq!(paint, expected, "ring offset {rotation}");
                PACKS.with_borrow_mut(|packs| {
                    let p = &mut packs[0];
                    p.verts[5][2] &= !4;
                    p.verts.rotate_left(1);
                    p.edge_len.rotate_left(1);
                    p.verts[5][2] |= 4;
                });
            }
        }
        style(false);
        clear();
    }

    /// A front too low for a stoop still gets a plain doorway. Measured windows are as slim as their survey says, and
    /// the one over that doorway is never cut, so no fitted sash may hang there (#1440).
    #[test]
    fn style_c_sashes_never_cover_the_plain_doorway() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        PACKS.with_borrow_mut(|packs| {
            let p = &mut packs[0];
            p.ground.fill(140);
            p.top.fill(173);
            let b = &mut p.buildings[0];
            (b.base, b.storey, b.module, b.eave_med, b.home, b.ground_floor, b.glass) = (110, 30, 25, 173, true, 0, Some(0.1));
            p.verts = vec![[200,200,3 | 128 | (173 << 8) | (8 << 24)], [250,200,1], [250,400,1], [200,400,5]];
            p.edge_len = vec![50.0, 200.0, 50.0, 200.0];
        });
        let ptr = street_faces::bay_street_faces_local(225, 160);
        let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) }.to_vec();
        let sashes: Vec<_> = faces.iter().filter(|r| r.form == 10.0 && r.nz < 0.0).collect();
        for s in &sashes {
            let (x, y) = (225 + s.x.floor() as i32, (s.ground + s.height * 0.25) as i32);
            assert!((198..206).any(|z| material(kind_single(x, y, z)) == GLASS), "a sash at {x},{y} over a wall or a door");
        }
        // The same front's other window, 38 cells along, is clear of the door and keeps its sash.
        assert_eq!(sashes.len(), 1);
        style(false);
        clear();
    }

    #[test]
    fn style_c_page_cornice_respects_the_roof_behind_it() {
        clear();
        style(true);
        ROOM.with_borrow_mut(|r| *r = pack());
        assert_eq!(load(), 1);
        for (height, visible) in [(260, true), (275, false)] {
            PACKS.with_borrow_mut(|packs| {
                let p = &mut packs[0];
                p.verts[0][2] = 3 | 128 | (260 << 8) | (2 << 24);
                p.top.fill(height);
            });
            let ptr = street_faces::bay_street_faces_local(300,160);
            let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
            assert_eq!(faces.iter().any(|r| r.form == 13.0), visible);
        }
        style(false);
        clear();
    }

    #[test]
    fn style_c_escape_never_stops_mid_landing_on_a_hill() {
        // A 2.3 m clearance line or a shop lintel crosses the first landing.
        // Keep the entire flight off that level, even on the downhill side.
        for (storey, shop) in [(45u32, 0u32), (58, 1)] {
            let mut bytes = pack();
            let row = bytes.len() - (4 * 4 + 4 * 12 + 24);
            let flags = storey | 30 << 8 | 1 << 16 | shop << 20 | 7 << 24;
            bytes[row + 16..row + 20].copy_from_slice(&flags.to_le_bytes());
            bytes[row + 32..row + 36].copy_from_slice(&(3i32 | 32 << 24).to_le_bytes());
            clear();
            style(true);
            ROOM.with_borrow_mut(|r| *r = bytes);
            assert_eq!(load(), 1);
            let y = 140 + storey as i32 - 2;
            for x in 286..314 {
                assert_ne!(material(kind_single(x, y, 190)), STEEL, "partial landing at {x} over shop={shop}");
            }
        }
        style(false);
        clear();
    }

    #[test]
    fn style_c_escape_grating_stays_attached_on_diagonal_walls() {
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(12, 3)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 32, module: 36, home: true, special: 0, ground_floor: 0, seed: 1, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [108, 100],
        };
        let probe = |along: f32, far| Probe {
            shop: None, escape_min: 0, house: Default::default(), inside: false, far, along, round: along, long: 108.0,
            looks: 3 | 128 | (196 << 8) | (35 << 24), side: 1, on: [0.0, 0.0],
        };
        for degrees in [20_f32, 35., 45., 60., 73.] {
            let (sin, cos) = degrees.to_radians().sin_cos();
            for offset in [0., 0.37, 0.75] {
                let mut deck = std::collections::HashSet::new();
                let mut wall = Vec::new();
                for x in -22..=22 {
                    for z in -22..=22 {
                        let dx = x as f32 + offset;
                        let dz = z as f32 + 0.5;
                        let far = dz * cos - dx * sin;
                        let p = probe(54. + dx * cos + dz * sin, far);
                        if far >= 0. && frontage::fire_escape(&b, &p, 30, 96, 1).is_some() {
                            deck.insert((x, z));
                            if far < 1. { wall.push((x, z)); }
                        }
                    }
                }
                assert!(!wall.is_empty());
                while let Some((x, z)) = wall.pop() {
                    if deck.remove(&(x, z)) {
                        wall.extend([(x - 1, z), (x + 1, z), (x, z - 1), (x, z + 1)]);
                    }
                }
                assert!(deck.is_empty(), "{} loose cells at {degrees} degrees, offset {offset}", deck.len());
            }
        }
    }

    #[test]
    fn style_c_cornice_has_a_continuous_cap_and_room_for_the_fire_escape() {
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(12, 3)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 32, module: 36, home: true, special: 0, ground_floor: 0, seed: 1, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [108, 100],
        };
        let probe = |along: f32, far| Probe {
            shop: None, escape_min: 0, house: Default::default(), inside: false, far, along, round: along, long: 108.0,
            looks: 3 | 128 | (196 << 8) | (35 << 24), side: 1, on: [0.0, 0.0],
        };
        style(true);
        let mut supports = 0;
        for i in 0..108 {
            let p = probe(i as f32 + 0.5, 3.0);
            assert_eq!(cornice_at(&b, &p, 96, 96, false, 1), Some(b.trim));
            assert_eq!(cornice_at(&b, &p, 96, 96, true, 1), None, "keep stepped eaves clear");
            supports += usize::from(cornice_at(&b, &p, 94, 96, false, 1).is_some());
            assert_eq!(synthetic_bay_at(&b, &p, 45, 96, 45, 1), None, "no sliced bay around a central fire escape");
        }
        assert!((18..=40).contains(&supports), "regular spaced brackets, got {supports}/108");
        style(false);
    }

    #[test]
    fn victorian_bay_window_relief_has_corbel_sill_header_mullions_and_dark_backing() {
        style(false);
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(3, 2)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 2, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [100, 100],
        };
        let top = 96; // 3 storeys
        // Center of bay 0 (bay 0 active for even seed 2; bay 1 alternates flat) on a 60-cell (6 m) street front.
        let probe_at = |along: f32, far: f32, looks: i32| Probe {
            shop: None, escape_min: 0, house: Default::default(),
            inside: false, far, along, round: along, long: 60.0, looks, side: 1, on: [along, 0.0],
        };
        let looks_bay = 3 | (1 << 24);
        let bay0_center = 15.0f32;
        assert_eq!(synthetic_bay_at(&b, &probe_at(45.0, 2.0, looks_bay), 47, top, 47, 1), None, "alternating bay 1 stays flat");
        // Ground floor stays clear (no low sidewalk obstruction).
        assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 1.0, looks_bay), 18, top, 18, 1), None);
        // Floor 1 corbel base tapers inward: `up == storey` reaches 2.0 (absent at 3.2), `up == storey + 2` has full trim soffit.
        assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 3.2, looks_bay), 32, top, 32, 1), None);
        assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 1.5, looks_bay), 32, top, 32, 1), Some(b.wall));
        assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 3.8, looks_bay), 34, top, 34, 1), Some(b.trim));
        // Projecting sill (fy = 7 -> up = 39) & header hood (fy = 27 -> up = 59) extend past the 4.0-cell bay face.
        assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 4.3, looks_bay), 39, top, 39, 1), Some(b.trim));
        assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 4.4, looks_bay), 59, top, 59, 1), Some(b.trim));
        // Window opening on Floor 1 (fy = 15 -> up = 47): 1-cell air reveal -> glass/mullions -> dark room backing.
        let pane_along = bay0_center + 2.0;
        assert_eq!(synthetic_bay_at(&b, &probe_at(pane_along, 3.5, looks_bay), 47, top, 47, 1), Some(0), "outer bay cell should carve 1-cell recessed air reveal");
        let glass_k = synthetic_bay_at(&b, &probe_at(pane_along, 2.5, looks_bay), 47, top, 47, 1).expect("glass pane");
        assert_eq!(material(glass_k), GLASS);
        assert!((248..=255).contains(&((glass_k >> 8) as u8)), "coherent night window palette");
        let backing = synthetic_bay_at(&b, &probe_at(pane_along, 1.5, looks_bay), 47, top, 47, 1).expect("interior backing");
        assert_eq!(material(backing), PLASTER, "recessed bay glass must have interior backing, not air");
        assert_ne!(backing, b.wall, "recessed bay glass must have interior backing, not wall stucco");
        // Center vertical mullion and horizontal meeting rail render in trim.
        assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 2.5, looks_bay), 47, top, 47, 1), Some(b.trim));
        let rail_up = 32 + 8 + (27 - 8) / 2;
        assert_eq!(synthetic_bay_at(&b, &probe_at(pane_along, 2.5, looks_bay), rail_up, top, rail_up, 1), Some(b.trim));
        // L1 (`size == 2`) preserves the 40 cm bay silhouette with glazing.
        let l1_glass = synthetic_bay_at(&b, &probe_at(pane_along, 2.5, looks_bay), 47, top, 47, 2).expect("L1 bay glass");
        assert_eq!(material(l1_glass), GLASS);
        // Fire-escape zone (`detail & 32`) suppresses synthetic bay overlap.
        assert_eq!(synthetic_bay_at(&b, &probe_at(30.0, 2.0, 3 | (33 << 24)), 47, top, 47, 1), None);
    }

    #[test]
    fn surveyed_bay_windows_get_3d_hood_sill_pilasters_without_double_bay_box() {
        style(false);
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(10, 8)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 3, base: 100,
            has_surveyed_bays: true, guessed_wall: false, eave_med: 196, low: [0, 0], high: [100, 100],
        };
        let top = 96;
        // 1.6 m surveyed bay facet (`p.long = 16.0`), Floor 1 (`up = 32..64`).
        let mk_p = |along: f32, far: f32| Probe {
            shop: None, escape_min: 0, house: Default::default(),
            inside: false, far, along, round: along, long: 16.0, looks: 3 | (1 << 24), side: 2, on: [along, 0.0],
        };
        // Never extrudes a synthetic bay box on top of surveyed bays.
        assert_eq!(synthetic_bay_at(&b, &mk_p(8.0, 1.0), 48, top, 48, 1), None);
        // Window surround gives crisp projecting hood (2.4 cells), sill (2.0 cells), and Floor 0->1 belt (1.6 cells).
        assert_eq!(window_surround_at(&b, &mk_p(8.0, 2.2), 32 + 27, top, 59, 1), Some(b.trim), "projecting header hood");
        assert_eq!(window_surround_at(&b, &mk_p(8.0, 1.8), 32 + 7, top, 39, 1), Some(b.trim), "projecting sill ledge");
        assert_eq!(window_surround_at(&b, &mk_p(8.0, 1.2), 32, top, 32, 1), Some(b.trim), "projecting Floor 0->1 belt");
        // No protrusion past 3.0 cells on surveyed bays (prevents bloated double bays).
        assert_eq!(window_surround_at(&b, &mk_p(8.0, 3.1), 32 + 27, top, 59, 1), None);
        // Tiny curved-corner micro-chords (< 0.8 m) must never emit orphan trim jambs or flip ground-floor openings across chord seams.
        let p_chord_a = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 0.5, along: 2.0, round: 24.0, long: 5.0, looks: 3, side: 47, on: [2.0, 0.0] };
        let p_chord_b = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 0.5, along: 2.0, round: 24.0, long: 5.0, looks: 3, side: 48, on: [2.0, 0.0] };
        let wb_a = bay_window_layout(&b, &p_chord_a, 18, top, 18).expect("chord a layout");
        let wb_b = bay_window_layout(&b, &p_chord_b, 18, top, 18).expect("chord b layout");
        assert_eq!(wb_a.door, wb_b.door, "adjacent curved micro-chords must share consistent ground-floor door choice");
        assert_eq!(window_surround_at(&b, &Probe { inside: false, far: 1.0, ..p_chord_a }, 32 + 27, top, 59, 1), None, "curved micro-chord emits no projecting hood");
        // Window opening center stays open air outside (`What::By`), while `front()` holds recessed glass + jamb/header trim.
        assert_eq!(window_surround_at(&b, &mk_p(8.0, 1.0), 48, top, 48, 1), None);
        let p_in_hdr = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 0.5, along: 8.0, round: 8.0, long: 16.0, looks: 3, side: 2, on: [8.0, 0.0] };
        assert_eq!(front(&b, &p_in_hdr, 32 + 27, top, 59, 0.5, 1, false), b.trim, "interior flush header lintel");
    }

    #[test]
    fn recessed_entry_stoop_carves_alcove_and_steps_without_sidewalk_or_road_intrusion() {
        style(false);
        let mut bytes = Vec::new();
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        // Road runs west of x = 40 (i < 8); sidewalk x = 40..80 (4.0 m wide); terraced Victorian house x = 80..200, z = 60..140.
        for j in 0..tw {
            for i in 0..8 {
                cls[(j * tw + i) as usize] = ROAD;
            }
        }
        for j in 12..28 {
            for i in 16..40 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                top[k] = 196; // 3 storeys above base 100
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![grey(9); (tw * tw) as usize]);
        let style = 32 | (28 << 8) | (1 << 16) | (2 << 24);
        for v in [0i32, 4, kind(PLASTER, colour(11, 2)) as i32, kind(PLASTER, WHITE) as i32, style, 100] {
            bytes.extend(v.to_le_bytes());
        }
        // West front (80,140)->(80,60): length = 80, street + cornice + stoop (`(2 | 8) << 24`), eave = 196.
        let front_looks: i32 = 3 | 128 | ((196 & 0xffff) << 8) | ((2 | 8) << 24);
        for [x, z, l] in [[80i32, 140, front_looks], [80, 60, 1], [200, 60, 1], [200, 140, 4 | 1]] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        // Stoop center is `along = 80 * 0.24 = 19.2` -> `z = 140 - 19 = 121`.
        let z_stoop = 121;
        // 1. Recessed alcove carves open air inside the footprint (x = 81..84) above the stepped stoop treads.
        assert_eq!(kind_single(82, 114, z_stoop), 0, "recessed entry alcove must be open air above stoop treads");
        assert_eq!(kind_single(84, 114, z_stoop), 0, "recessed entry alcove stays open up to recessed door");
        // 2. Concrete stoop steps climb monotonically inward from x=81 to top landing at x=83..84.
        let step_h = |x: i32| (101..112).rev().find(|&y| material(kind_single(x, y, z_stoop)) == CONCRETE).unwrap_or(100);
        let h_outer = step_h(81);
        let h_top = step_h(84);
        assert!(h_outer >= 102 && h_top > h_outer && h_top <= 106,
            "interior stoop steps should climb monotonically: outer={h_outer}, top={h_top}");
        // 3. Recessed front door (WOOD) and transom (GLASS) sit at the back of the alcove (x = 85), not flush at x = 80.
        assert_eq!(material(kind_single(85, 112, z_stoop)), WOOD, "recessed front door wood at alcove back");
        assert_eq!(material(kind_single(85, 124, z_stoop + 1)), GLASS, "recessed transom glass at alcove back");
        // 4. Sidewalk clearance: ZERO stoop steps intrude past 2.0 cells outside the wall (`x <= 77`) below pedestrian headroom (`y < 124`).
        for x in 40..=77 {
            for y in 102..124 {
                assert_eq!(kind_single(x, y, z_stoop), 0, "stoop intruded onto sidewalk at x={x}, y={y}");
            }
        }
        // 5. Roof height reported by `footing()` stays unchanged at the building roof.
        assert_eq!(footing(84, z_stoop).0, 197);
        // 6. On a ROAD column (`material == ASPHALT`), exterior `What::By` stoop emits zero cells at any height.
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(11, 2)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 32, module: 28, home: true, special: 0, ground_floor: 0, seed: 2, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [80, 60], high: [200, 140],
        };
        let p_road = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 1.0, along: 19.2, round: 19.2, long: 80.0, looks: front_looks, side: 0, on: [80.0, 120.8] };
        let c_road = Column {
            g: 100, road_top4: None, ground: kind(ASPHALT, OWN), kerb: 0,
            what: What::By(&b, p_road, 196, false, None), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
        };
        for y in 101..132 {
            assert_eq!(kind_at(&c_road, 79, y, 121, 1), 0, "stoop must never emit over ROAD at y={y}");
        }
        super::style(true);
        assert_eq!(material(kind_single(75, 130, z_stoop)), PLASTER, "projecting entrance hood");
        assert_eq!(kind_single(75, 120, z_stoop), 0, "headroom below entrance hood");
        assert_eq!(kind_at(&c_road, 79, 130, 121, 1), 0, "keep the road clear");
        super::style(false);
        clear();
    }

    #[test]
    fn stepped_roofline_cornice_moulding_preserves_pitched_and_stepped_guards() {
        style(false);
        let mut b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(3, 1)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 5, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [100, 100],
        };
        let top = 96;
        let looks_flat_cornice = 3 | 128 | ((196 & 0xffff) << 8) | (2 << 24);
        let mk_p = |along: f32, far: f32, long: f32| Probe {
            shop: None, escape_min: 0, house: Default::default(),
            inside: false, far, along, round: along, long, looks: looks_flat_cornice, side: 1, on: [along, 0.0],
        };
        // Multi-step moulding widens monotonically from architrave (dy=-2, 1.4) -> bed (dy=-1, 2.2)
        // -> corona fascia (dy=0, 3.2) -> clean flat crown overhang (dy=+1, 3.6).
        assert!(cornice_at(&b, &mk_p(10.0, 1.3, 40.0), top - 2, top, false, 1).is_some(), "architrave fillet");
        assert!(cornice_at(&b, &mk_p(10.0, 1.6, 40.0), top - 2, top, false, 1).is_none());
        assert!(cornice_at(&b, &mk_p(10.0, 2.1, 40.0), top - 1, top, false, 1).is_some(), "bed moulding");
        assert!(cornice_at(&b, &mk_p(10.0, 2.5, 40.0), top - 1, top, false, 1).is_none());
        assert!(cornice_at(&b, &mk_p(10.0, 3.5, 40.0), top + 1, top, false, 1).is_some(), "crown corona overhang");
        assert!(cornice_at(&b, &mk_p(10.0, 3.9, 40.0), top + 1, top, false, 1).is_none());
        // Stepped/pitched roofs (`stepped == true`) and short/low fronts (`top < 44`) emit ZERO protruding cornice cells (#60).
        for dy in -4..=2 {
            assert_eq!(cornice_at(&b, &mk_p(12.5, 1.0, 40.0), top + dy, top, true, 1), None, "stepped roof guard at dy={dy}");
            assert_eq!(cornice_at(&b, &mk_p(12.5, 3.0, 40.0), 36 + dy, 36, false, 1), None, "low roof guard at dy={dy}");
        }
        // Isolated short corner stub on non-bayed building stays guarded (`long < 18.0`), while level surveyed bay facet wraps cleanly.
        assert_eq!(cornice_at(&b, &mk_p(6.0, 3.0, 12.0), top + 1, top, false, 1), None, "short non-bayed stub guarded");
        b.has_surveyed_bays = true;
        assert!(cornice_at(&b, &mk_p(6.0, 3.0, 12.0), top + 1, top, false, 1).is_some(), "level surveyed bay facet wraps cornice");
        // Uneven stepped parapet jog (`|eave - b.eave_med| > 2`) on a short edge (< 1.8 m) must NOT emit a ragged protruding cornice.
        let looks_stepped_parapet = 3 | 128 | ((208 & 0xffff) << 8) | (2 << 24);
        let p_uneven = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 3.0, along: 6.0, round: 6.0, long: 12.0, looks: looks_stepped_parapet, side: 1, on: [6.0, 0.0] };
        assert_eq!(cornice_at(&b, &p_uneven, top + 1, top, false, 1), None, "uneven parapet step must not emit ragged cornice");
    }

    #[test]
    fn critic_defect_regressions_dark_stoops_hillside_windows_and_clean_bays() {
        style(false);
        // 1. Every Victorian front door seed stays high-contrast dark wood (shade 9 or grey 10..=11, never bright yellow-tan).
        for seed in 0..24u32 {
            let dk = victorian_door_kind(seed);
            assert_eq!(material(dk), WOOD);
            let ci = (dk >> 8) as u8;
            let is_dark_grey = (10..=15).contains(&ci);
            let is_dark_shade = ci >= 16 && (ci - 16) % 10 == 9;
            assert!(is_dark_grey || is_dark_shade, "seed {seed} produced light door palette ci={ci}");
        }
        // 2. Narrow 2.77 m Alamo Sq front (`Bldg 26` reproduction) centers its stoop with a ~2:1 aspect ratio
        // (depth 4..=5 cells, opening width >= 10 cells), dark wood vestibule cheeks (never exterior `b.wall`),
        // >= 50% oblique 42° door visibility, and dark door visibility at ALL LODs (`size = 1, 2, 4, 8`).
        let b26 = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(3, 1)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 31, module: 35, home: true, special: 0, ground_floor: 0, seed: 178, base: 528,
            has_surveyed_bays: true, guessed_wall: false, eave_med: 684, low: [0, 0], high: [100, 100],
        };
        let p_narrow = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 3.0, along: 13.85, round: 13.85, long: 27.7, looks: 3 | (10 << 24), side: 11, on: [13.85, 0.0] };
        let spec = stoop_spec(&b26, &p_narrow, 156).expect("narrow residential front gets stoop");
        assert!((4.0..=5.0).contains(&spec.depth), "narrow front stoop depth {} outside 4..=5 cell range", spec.depth);
        assert_eq!(stoop_alcove(&b26, &p_narrow, 156, 14, 3.0, 1), Some(0), "L0 alcove open air");
        assert_eq!(stoop_alcove(&b26, &p_narrow, 156, 14, 3.0, 2), Some(0), "L1 alcove stays recessed open air");
        // Inner cheek wall must be dark wood wainscoting, NEVER sunlit exterior `b.wall`.
        let p_cheek = Probe { along: spec.center + spec.half_w - 0.2, round: spec.center + spec.half_w - 0.2, ..p_narrow };
        let cheek_k = stoop_alcove(&b26, &p_cheek, 156, 14, 3.0, 1).expect("alcove cheek");
        assert_ne!(cheek_k, b26.wall, "inner alcove cheek must not use exterior wall colour");
        assert_eq!(material(cheek_k), WOOD, "inner alcove cheek uses dark vestibule wood");
        // Oblique 42° ray visibility across the doorway opening: majority of rays hit the recessed dark wood door,
        // and ZERO rays hit exterior `b.wall`.
        let mut door_hits = 0usize;
        let mut wall_hits = 0usize;
        let samples = 19;
        for i in 0..samples {
            let start_u = spec.center - (spec.half_w - 0.8) + (i as f32 / (samples - 1) as f32) * 2.0 * (spec.half_w - 0.8);
            for step in 1..=14 {
                let d = step as f32 * 0.5;
                let u = start_u + d * 0.90; // tan(42 deg) ~ 0.90
                let pr = Probe { far: d, along: u, round: u, ..p_narrow };
                if let Some(k) = stoop_alcove(&b26, &pr, 156, 14, d, 1) {
                    if k != 0 {
                        if k == b26.wall { wall_hits += 1; }
                        if material(k) == WOOD && d >= spec.depth - 0.2 { door_hits += 1; }
                        break;
                    }
                }
            }
        }
        assert_eq!(wall_hits, 0, "oblique 42° rays into stoop must never hit exterior wall colour");
        assert!(door_hits * 2 >= samples, "oblique 42° rays should see recessed door across >=50% of opening ({door_hits}/{samples})");
        // Coarser LODs (`size = 4, 8`) must render the dark door via `front()`, never falling through to `b.wall`.
        for lod_size in [4, 8] {
            let p_lod = Probe { far: 1.0, ..p_narrow };
            let k = front(&b26, &p_lod, 14, 156, 14, 1.0, lod_size, false);
            assert_eq!(material(k), WOOD, "LOD size={lod_size} doorway must render dark wood door, not b.wall");
        }
        // 3. Hillside window whose sill sits below `over_ground < 3` must NOT carve a clipped black horizontal slit in its upper rows.
        let b_hill = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(3, 2)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 31, module: 33, home: true, special: 0, ground_floor: 0, seed: 213, base: 540,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 665, low: [0, 0], high: [100, 100],
        };
        let p_hill = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 16.5, round: 16.5, long: 69.9, looks: 3, side: 18, on: [16.5, 0.0] };
        // Floor 1 window spans fy = 8..26; when ground climbed to base + 42, at up = 50 (fy = 19, over_ground = 8),
        // the sill sits at over_ground = 8 - (19 - 8) = -3 (< 3) -> must stay solid `b.wall`, never a clipped black slit!
        assert_eq!(front(&b_hill, &p_hill, 50, 125, 8, 1.5, 1, false), b_hill.wall, "half-buried hillside window must not carve slit");
        // 4. Synthetic bay windows at L1 (`size == 2`) render clean dark glass without chunky 20 cm white meeting rails.
        // (`seed = 213` is odd, so bay 1 centered at `(69.9 - 66.0)/2 + 33.0 + 16.5 = 51.45` carries the synthetic bay.)
        let p_bay = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 2.5, along: 51.45, round: 51.45, long: 69.9, looks: 3 | (1 << 24), side: 18, on: [51.45, 0.0] };
        let rail_up = 31 + 8 + (26 - 8) / 2;
        let l1_k = synthetic_bay_at(&b_hill, &p_bay, rail_up, 125, rail_up, 2).expect("L1 bay pane");
        assert_eq!(material(l1_k), GLASS, "L1 bay must stay clean dark glass rather than a chunky white rail");
    }

    #[test]
    fn bldg26_crater_jagged_eave_spillover_and_hillside_dropout_are_healed() {
        // Reproduces Alamo Square Bldg 24/26-class defects (#868) on a sloped SF hill (ground 540 downhill -> 565 uphill):
        // - Bldg 0 (x=40..140, z=40..140, roof 684): uphill perimeter ground dropout (570 >= base+24 but < local_g+22),
        //   2.0 m interior lidar crater (650), narrow 1.0 m perimeter wall-hit cliff (652) with collapsed baked eave (652),
        //   taller-neighbor 0.5 m upward spillover blade (760) on its east edge, and sawtooth teeth along its south edge.
        // - Bldg 1 (x=180..260, z=40..120): smooth pitched gable rising 3 cells per 0.5 m (must stay smooth!).
        // - Bldg 2 (x=180..260, z=160..240): L-shaped 2-storey house (680) with a 1-storey lower wing (620) in the L-corner
        //   (must NOT be bridged by 2nd-largest-axis closing!).
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 3, 12, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        // Ground climbs from 540 at z=0 to 566 at z=130 along z for Bldg 0, flat 540 elsewhere.
        let mut gnd = vec![540i16; (gw * gw) as usize];
        for j in 0..gw {
            for i in 0..gw {
                let gz = if i < 16 { (540 + (j * 2).min(26)) as i16 } else { 540 };
                gnd[(j * gw + i) as usize] = gz;
            }
        }
        for g in gnd { bytes.extend(g.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        // Bldg 0: i=8..28 (x=40..140), j=8..28 (z=40..140), true plateau = 684.
        for j in 8..28 {
            for i in 8..28 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | YARD;
                top[k] = 684;
            }
        }
        // 1. Uphill perimeter ground-level dropout (570: >= base+24=564, but < local_g+22=586) on front west edge (i=8..10, j=16..24).
        for j in 16..24 {
            for i in 8..10 {
                top[(j * tw + i) as usize] = 570;
            }
        }
        // 2. Razor-thin 1.0 m wall-hit eave cliff (652 vs 684) on front west edge (i=8..10, j=10..16).
        for j in 10..16 {
            for i in 8..10 {
                top[(j * tw + i) as usize] = 652;
            }
        }
        // 3. Interior 2.0 m x 2.0 m downward lidar crater (650 vs 684) at i=16..20, j=16..20.
        for j in 16..20 {
            for i in 16..20 {
                top[(j * tw + i) as usize] = 650;
            }
        }
        // 4. Taller-neighbor 0.5 m upward spillover blade (760 vs 684) along east edge i=27, j=10..26.
        for j in 10..26 {
            top[(j * tw + 27) as usize] = 760;
        }
        // 5. Sawtooth tooth along south edge j=27 (alternating 664 / 684).
        for i in 12..24 {
            if i % 2 == 0 {
                top[(27 * tw + i) as usize] = 664;
            }
        }
        // Bldg 1: smooth pitched gable i=36..52 (x=180..260), j=8..24 (z=40..120), rising 3 cells per 0.5 m from west eave 620.
        for j in 8..24 {
            for i in 36..52 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | YARD;
                let dist = (i - 36).min(51 - i);
                top[k] = (620 + dist * 3) as i16;
            }
        }
        // Bldg 2: L-shaped 2-storey house i=36..52 (x=180..260), j=32..48 (z=160..240) with 620 lower wing in NE corner (i>=44, j<40).
        for j in 32..48 {
            for i in 36..52 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | YARD;
                top[k] = if i >= 44 && j < 40 { 620 } else { 680 };
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![grey(9); (tw * tw) as usize]);
        let style = 31 | (33 << 8) | (1 << 16);
        for (first, base) in [(0i32, 540i32), (4, 540), (8, 540)] {
            for v in [first, 4, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, style, base] {
                bytes.extend(v.to_le_bytes());
            }
        }
        // Bldg 0 west front carries collapsed baked eave 652; east side carries spillover baked eave 760.
        let collapsed_front = 3 | 128 | ((652 & 0xffff) << 8);
        let spillover_east = 1 | 128 | ((760 & 0xffff) << 8);
        for [x, z, l] in [
            // Bldg 0
            [40i32, 140, collapsed_front], [40, 40, 1], [140, 40, spillover_east], [140, 140, 4 | 1],
            // Bldg 1 (pitched gable, street eave 620 on west)
            [180, 120, 3 | 128 | ((620 & 0xffff) << 8)], [180, 40, 1], [260, 40, 1], [260, 120, 4 | 1],
            // Bldg 2 (L-shaped 2-storey over 1-storey corner wing)
            [180, 240, 3], [180, 160, 1], [260, 160, 1], [260, 240, 4 | 1],
        ] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        // Bldg 0 checks: all 5 defect classes healed to ~684!
        assert!(footing(43, 102).0 - 1 >= 680, "uphill perimeter ground dropout must heal to plateau, got {}", footing(43, 102).0 - 1);
        assert!(footing(43, 62).0 - 1 >= 680, "collapsed perimeter wall-hit cliff & baked eave must heal to plateau, got {}", footing(43, 62).0 - 1);
        assert!(footing(92, 92).0 - 1 >= 680, "2.0 m interior roof crater must heal via bounded closing, got {}", footing(92, 92).0 - 1);
        assert!(footing(137, 92).0 - 1 <= 688, "0.5 m taller-neighbor spillover blade must clamp to plateau, got {}", footing(137, 92).0 - 1);
        assert!(footing(82, 137).0 - 1 >= 680, "south parapet sawtooth tooth must flatten to plateau, got {}", footing(82, 137).0 - 1);

        // Bldg 1 check: smooth pitched gable retains monotonic slope (leastRise >= 12, highestStep <= 4).
        let r0 = footing(183, 80).0 - 1;
        let r1 = footing(213, 80).0 - 1;
        assert!(r1 - r0 >= 12, "pitched gable lost rise: {r0} -> {r1}");
        let mut max_step = 0;
        for x in 183..213 {
            max_step = max_step.max((footing(x + 1, 80).0 - footing(x, 80).0).abs());
        }
        assert!(max_step <= 4, "pitched gable acquired vertical step {max_step}");

        // Bldg 2 check: L-shaped lower 1-storey wing in NE corner stays at 620 (not bridged to 680!).
        assert!(footing(232, 182).0 - 1 <= 626, "L-corner lower wing must stay at 620, got {}", footing(232, 182).0 - 1);
        assert!(footing(202, 212).0 - 1 >= 676, "L-shaped main 2-storey roof stays at 680, got {}", footing(202, 212).0 - 1);
        clear();
    }

    #[test]
    fn angled_wall_roof_raster_never_samples_outside_street_dropouts() {
        // 45-degree rotated tall FiDi tower (roof = 1800) surrounded by street ground (40):
        // 10 cm perimeter cells inside the 45-degree polygon whose 50 cm `tstep` center lies just outside
        // must never plunge to `g + 22 = 62`.
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        bytes.extend(vec![40i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        let mut top = vec![40i16; (tw * tw) as usize]; // outside street lidar return = 40
        let mut cls = vec![ROAD; (tw * tw) as usize];
        // Diamond polygon centered at (160, 160), half-diagonal 60: |x - 160| + |z - 160| <= 60.
        for j in 0..tw {
            for i in 0..tw {
                let cx = i * tstep + 2;
                let cz = j * tstep + 2;
                if (cx - 160).abs() + (cz - 160).abs() <= 60 {
                    let k = (j * tw + i) as usize;
                    cls[k] = BUILT | PAVEMENT;
                    top[k] = 1800;
                }
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![grey(9); (tw * tw) as usize]);
        let style = 35 | (32 << 8);
        for v in [0i32, 4, kind(CONCRETE, grey(6)) as i32, kind(PLASTER, WHITE) as i32, style, 40] {
            bytes.extend(v.to_le_bytes());
        }
        for [x, z, l] in [[160i32, 100, 1], [220, 160, 1], [160, 220, 1], [100, 160, 4 | 1]] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        // Sweep every 10 cm cell strictly inside the 45-degree NE edge (`x - z = 59 < 60`, including cells whose
        // 50 cm `tstep` grid center `(cx, cz)` falls outside the diamond at `cx - cz >= 60`).
        for step in 2..56 {
            let x = 159 + step;
            let z = 100 + step;
            let h = footing(x, z).0 - 1;
            assert!(h >= 1790, "45-deg edge cell ({x},{z}) plunged to {h} instead of ~1800");
        }
        clear();
    }

    #[test]
    fn dipping_unsurveyed_roof_does_not_slice_partial_top_windows() {
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(3, 1)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 7, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [100, 100],
        };
        // Unsurveyed dipping roof (`looks & 128 == 0`) dipping to `top = 82` (only 18 cells into Floor 2 = 64..96 -> max_fy = 14 < foot+8=16):
        // must NOT force-shift the sill down to carve a half-sliced partial window right under the dipping roof.
        let p_unsurveyed = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 15.0, round: 15.0, long: 60.0, looks: 3, side: 0, on: [15.0, 0.0] };
        let wb_dip = bay_window_layout(&b, &p_unsurveyed, 72, 82, 72).expect("bay layout");
        assert!(!wb_dip.has_opening, "unsurveyed dipping roof must not carve a squashed half-storey window");
        for up in 64..82 {
            let k = front(&b, &p_unsurveyed, up, 82, up, 1.5, 1, false);
            assert_ne!(material(k), GLASS, "no sliced glass under unsurveyed dipping roof at up={up}");
        }
        // Surveyed flat 2-storey eave slightly under `2 * storey` (`looks & 128 != 0`, `top = 60` -> max_fy = 24 >= foot+10) keeps full windows.
        let p_surveyed = Probe { looks: 3 | 128 | ((160 & 0xffff) << 8), ..p_unsurveyed };
        let wb_ok = bay_window_layout(&b, &p_surveyed, 44, 60, 44).expect("surveyed bay layout");
        assert!(wb_ok.has_opening, "surveyed flat 2-storey house keeps its 2nd-floor windows");
    }

    #[test]
    fn steep_bare_yard_lots_render_as_vegetated_hillside_while_flat_yards_stay_concrete() {
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        // x < 100: flat (100); x = 100..200: 40% hillside (rises 4 cells per 10 cells); x >= 220: 140% cliff (rises 14 cells per 10 cells).
        let mut gnd = vec![100i16; (gw * gw) as usize];
        for j in 0..gw {
            for i in 0..gw {
                gnd[(j * gw + i) as usize] = if i < 10 {
                    100
                } else if i <= 20 {
                    (100 + (i - 10) * 4) as i16
                } else {
                    (140 + (i - 20) * 14) as i16
                };
            }
        }
        for g in gnd { bytes.extend(g.to_le_bytes()); }
        bytes.extend(vec![NONE; (tw * tw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
        let mut cls = vec![YARD; (tw * tw) as usize];
        // Make z >= 200 (j >= 40) PAVEMENT to prove steep sidewalks stay CONCRETE.
        for j in 40..tw {
            for i in 0..tw {
                cls[(j * tw + i) as usize] = PAVEMENT;
            }
        }
        bytes.extend(&cls);
        bytes.extend(vec![grey(6); (tw * tw) as usize]);
        clear();
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        // Flat YARD stays CONCRETE and paved.
        assert_eq!(material(top(50, 100)), CONCRETE, "flat yard stays concrete");
        assert!(footing(50, 100).1, "flat yard stays paved");
        // Steep 40% YARD hillside renders as vegetated GRASS and unpaved.
        assert_eq!(material(top(150, 100)), GRASS, "steep 40% bare yard lot must render as vegetated hillside grass");
        assert!(!footing(150, 100).1, "steep hillside grass is unpaved");
        // Sheer 140% YARD cliff renders as natural ROCK (not concrete rubble).
        assert_eq!(material(top(260, 100)), ROCK, "sheer >110% cliff renders as natural rock");
        // Steep 40% PAVEMENT sidewalk stays CONCRETE.
        assert_eq!(material(top(150, 240)), CONCRETE, "steep sidewalk must remain concrete");
        clear();
    }

    #[test]
    fn rooftop_penthouse_on_rotated_roof_is_not_eroded_into_pyramid() {
        // Reproduces Pair 4 (206_274 1188 Mission St, #868):
        // - A flat commercial roof at y=800 with a 45-degree rotated 3m x 3m vertical rooftop penthouse at y=818
        //   must keep crisp vertical penthouse walls/corners (>= 816) instead of being shaved into a stepped pyramid.
        // - An isolated 1-cell lidar antenna spike at y=860 must still be stripped down to ~800.
        // - A 2.2 m low courtyard/garage deck at y=175 over ground y=155 (base=150) must stay ~175, not jump to 800.
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(155i16.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![YARD; (tw * tw) as usize];
        // Building x=20..300 (i=4..60), z=20..300 (j=4..60)
        for j in 4..60 {
            for i in 4..60 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | YARD;
                // Low 2.2 m plaza/deck in SW corner (i=4..20, j=40..60)
                if i < 20 && j >= 40 {
                    top[k] = 175;
                    continue;
                }
                // 45-degree rotated 3 m x 3 m penthouse centered at (i=32, j=28): |u|<=3 && |v|<=3 in rotated coords
                let (di, dj) = (i - 32, j - 28);
                let in_penthouse = (di + dj).abs() <= 4 && (di - dj).abs() <= 4;
                top[k] = if in_penthouse { 818 } else { 800 };
            }
        }
        // Isolated 1-cell lidar spike at (i=48, j=20)
        top[(20 * tw + 48) as usize] = 860;
        // Compact 2x2 (1m x 1m) +1.2 m HVAC box at (i=44..=45, j=40..=41) (reproduces 206_274 small HVAC units)
        for j in 40..=41 {
            for i in 44..=45 {
                top[(j * tw + i) as usize] = 812;
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![grey(9); (tw * tw) as usize]);
        let style = 35 | (33 << 8);
        for v in [0i32, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, WHITE) as i32, style, 150] {
            bytes.extend(v.to_le_bytes());
        }
        for [x, z, l] in [[20i32, 300, 3], [20, 20, 1], [300, 20, 1], [300, 300, 4 | 1]] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }
        let pack = read(&bytes).expect("valid pack");
        let roof_at = |i: i32, j: i32| pack.top[(j * tw + i) as usize];
        // Every cell of the 45-degree rotated penthouse (including diagonal walls and corners) must stay >= 816!
        for j in 24i32..=32 {
            for i in 28i32..=36 {
                let (di, dj) = (i - 32, j - 28);
                if (di + dj).abs() <= 4 && (di - dj).abs() <= 4 {
                    assert!(
                        roof_at(i, j) >= 816,
                        "45-degree penthouse cell ({i},{j}) eroded to {} instead of staying ~818",
                        roof_at(i, j)
                    );
                }
            }
        }
        // 1-cell lidar antenna spike must still be removed.
        assert!(roof_at(48, 20) <= 804, "1-cell antenna spike at (48,20) remained {}", roof_at(48, 20));
        // Compact 2x2 (1m x 1m) +1.2 m HVAC box must not erode down to the 800 roof.
        for j in 40..=41 {
            for i in 44..=45 {
                assert!(roof_at(i, j) >= 811, "2x2 HVAC box cell ({i},{j}) eroded to {}", roof_at(i, j));
            }
        }
        // Genuine 2.2 m low deck (175 over ground 155) must not be falsely promoted to 800.
        assert_eq!(roof_at(12, 50), 175, "2.2 m low deck must not be treated as a ground dropout");
    }

    #[test]
    fn street_corner_party_wall_smear_bite_is_healed_while_lower_wing_stays_crisp() {
        // Reproduces Pair 3 right-side building (202_276 bldg=44, 174-180 Haight St, #868):
        // Merged two-wing footprint: west wing (x=40..140, i=8..28) at y=518, east wing (x=140..240, i=28..48) at y=486.
        // Right behind the south street edge (z=200, j=39) at the wing boundary (i=24..27, j=34..39), lidar smearing
        // chews a 2.0 m x 2.5 m triangular corner bite down to 502..513, plus a 10 cm non-open micro-jog with stale eave 487.
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 6, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(380i16.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        for j in 10..40 {
            for i in 8..48 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | YARD;
                if i < 28 {
                    // West 4-storey wing at 518, with a 2.0 m x 2.5 m smeared corner bite at i=24..28, j=34..40
                    if i >= 24 && j >= 34 {
                        top[k] = (515 - (j - 34) * 2 - (i - 24)).max(502) as i16;
                    } else {
                        top[k] = 518;
                    }
                } else {
                    // East 3-storey wing cleanly at 486
                    top[k] = 486;
                }
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![grey(9); (tw * tw) as usize]);
        let style = 31 | (33 << 8) | (1 << 16);
        for v in [0i32, 6, kind(PLASTER, WHITE) as i32, kind(PLASTER, WHITE) as i32, style, 380] {
            bytes.extend(v.to_le_bytes());
        }
        let e486 = 3 | 128 | ((486 & 0xffff) << 8);
        let e487_jog = 128 | ((487 & 0xffff) << 8); // non-open 10 cm step jog with stale 487 eave
        let e518_street = 3 | 128 | ((518 & 0xffff) << 8);
        // Outer ring CCW/CW with street south wall split into east wing (240->140), 10 cm jog (140,201 -> 140,200), west wing (140->40)
        for [x, z, l] in [
            [240i32, 201, e486],
            [140, 201, e487_jog],
            [140, 200, e518_street],
            [40, 200, 1],
            [40, 50, 1],
            [240, 50, 4 | 1],
        ] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }
        let pack = read(&bytes).expect("valid pack");
        // Corner bite cells behind the 518 street edge must be healed up to ~518!
        for j in 35..40 {
            for i in 24..28 {
                let h = pack.top[(j * tw + i) as usize];
                assert!(h >= 516, "street-corner bite at ({i},{j}) remained {h} instead of healing to 518");
            }
        }
        // Stale lower eave on the 10 cm non-open jog (v[1]) must be cleared.
        assert_eq!(pack.verts[1][2] & 128, 0, "stale 10 cm non-open micro-jog eave must be cleared");
        // East lower wing (486) must stay completely untouched!
        assert_eq!(pack.top[(37 * tw + 35) as usize], 486, "adjacent lower 486 wing must stay untouched");
    }

    #[test]
    fn residential_cornices_have_dentils_and_windows_have_3d_interiors() {
        style(false);
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, colour(14, 1)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 34, module: 32, home: true, special: 0, ground_floor: 0, seed: 42, base: 500,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 600, low: [0, 0], high: [100, 100],
        };
        // Corniced street front produces alternating dentil teeth & contrasting frieze accent instead of a flat slab.
        let flat_eave = 128 | ((600i16 as u16 as i32) << 8);
        let p_tooth = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 1.8, along: 10.0, round: 10.0, long: 60.0, looks: 3 | flat_eave | (2 << 24), side: 1, on: [10.0, 0.0] };
        let p_gap = Probe { along: 11.0, round: 11.0, ..p_tooth };
        let p_frieze = Probe { far: 0.6, along: 10.0, round: 10.0, ..p_tooth };
        assert_eq!(cornice_at(&b, &p_tooth, 99, 100, false, 1), Some(b.trim), "cornice dentil tooth at dy=-1");
        assert_eq!(cornice_at(&b, &p_gap, 99, 100, false, 1), None, "cornice dentil gap at dy=-1");
        let frieze_k = cornice_at(&b, &p_frieze, 97, 100, false, 1).expect("cornice frieze at dy=-3");
        assert_ne!(frieze_k, b.wall);
        assert_ne!(frieze_k, b.trim);

        // Residential windows carry varied 3D interior curtains/shutters behind glass rather than uniform dead black.
        let dark = kind(PLASTER, grey(13));
        let mut non_dark = 0usize;
        for seed in 0..12u32 {
            let bs = Building { seed, ..b };
            let p_in = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 2.5, along: 22.0, round: 22.0, long: 60.0, looks: 3, side: 1, on: [22.0, 0.0] };
            let k = front(&bs, &p_in, 50, 100, 50, 2.5, 1, false);
            if k != dark && k != bs.wall {
                non_dark += 1;
            }
        }
        assert!(non_dark > 0, "residential windows must expose 3D interior curtains/shutters behind glass");
    }

    #[test]
    fn broadleaf_trees_stay_grounded_at_l0_and_l1_and_never_float_at_landmark_edges() {
        // Synthetic pack: a sidewalk tree at (100, 100) whose exact trunk cell lacks CANOPY (offset crown at 105..120),
        // plus a second tree at (180, 100) whose trunk falls inside a landmark's owned volume while its crown spills out.
        let mut p = Pack {
            cooked: false,
            gstep: 10, gw: 32, gx0: 0, gz0: 0,
            ground: vec![100; 32 * 32],
            tstep: 5, tw: 64, tx0: 0, tz0: 0,
            top: vec![NONE; 64 * 64],
            class: vec![PAVEMENT; 64 * 64],
            tint: vec![colour(7, 5); 64 * 64],
            under_leaf_road: Vec::new(),
            walls: Vec::new(),
            buildings: Vec::new(),
            verts: Vec::new(),
            edge_len: Vec::new(), segments: Vec::new(),
            trunks: vec![[100, 100, 155, 1 | (20 << 8)]],
            near: PatchIndex::default(),
            stems: PatchIndex::default(),
            fixtures: Vec::new(),
            fixtures_near: PatchIndex::default(),
            skybridges: Vec::new(),
            restored_sidewalk: Vec::new(), walk_edits: Vec::new(),
            pw: 1, lows: vec![100], highs: vec![200], bw: 1,
            roofs: Vec::new(), roof_boxes: Vec::new(),
        };
        // Crown sits slightly offset from trunk (105..120, 95..115), leaving (100, 100) without CANOPY.
        for j in 19..=23usize {
            for i in 21..=24usize {
                p.class[j * 64 + i] = PAVEMENT | CANOPY;
                p.top[j * 64 + i] = 155;
            }
        }
        p.stems = PatchIndex::build(1, |push| push(0, 0));
        // Clear thread-local heroes so tree #1 is unobstructed.
        HEROES.with_borrow_mut(|h| h.clear());
        // At both size=1 (10 cm) and size=2 (20 cm), the trunk at (100, 100) MUST emit a grounded WOOD stem!
        for size in [1, 2] {
            let tw = p.tree_what(&[None, None], 100, 100, 100, size, PAVEMENT, colour(7, 5));
            match tw {
                Some(TreeWhat::Crown { trunk: Some([_, top_y]), .. }) => {
                    assert!(top_y >= 120, "size={size}: trunk stem must rise into crown (got {top_y})");
                }
                _ => panic!("size={size}: broadleaf trunk missing when canopy is offset"),
            }
        }
        // Now place a Painted Ladies hero whose owned box covers (100, 100) (e.g. u=0, w=5), while the crown extends outside.
        let _ = hero(heroes::PAINTED_LADIES, 100, 50, 100, 0);
        // At (100, 50) with turn=0, u=(x-100)*0.1=0, w=(z-50)*0.1=+5.0 -> inside owns(PAINTED_LADIES)!
        // Crown at (110, 100) (u=1, w=5 -> also check crown at z=170 -> w=12.0, outside owns!) must be suppressed.
        p.trunks = vec![[100, 150, 155, 1 | (25 << 8)]]; // w = +10.0 (owned by PAINTED_LADIES!)
        for j in 32..=36usize {
            for i in 18..=22usize {
                p.class[j * 64 + i] = PAVEMENT | CANOPY;
                p.top[j * 64 + i] = 155;
            }
        }
        // Sample at (100, 175) -> w = +12.5 (outside PAINTED_LADIES), linked to erased trunk at w = +10.0:
        let orphan = p.tree_what(&[None, None], 100, 175, 100, 1, PAVEMENT | CANOPY, colour(7, 5));
        assert!(orphan.is_none(), "crown from landmark-erased trunk must not float outside landmark edge");
        HEROES.with_borrow_mut(|h| h.clear());
    }

    #[test]
    fn clean_ground_heals_road_and_plaza_sinkholes_but_keeps_hills_and_tunnels() {
        let gw = 40i32;
        let tw = 80i32;
        let mut p = Pack {
            cooked: false,
            gstep: 10, gw, gx0: 0, gz0: 0,
            ground: vec![100; (gw * gw) as usize],
            tstep: 5, tw, tx0: 0, tz0: 0,
            top: vec![NONE; (tw * tw) as usize],
            class: vec![PAVEMENT; (tw * tw) as usize],
            tint: vec![grey(5); (tw * tw) as usize],
            under_leaf_road: Vec::new(), walls: Vec::new(), buildings: Vec::new(),
            verts: Vec::new(), edge_len: Vec::new(), segments: Vec::new(), trunks: Vec::new(),
            near: PatchIndex::default(), stems: PatchIndex::default(),
            fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
            skybridges: Vec::new(), restored_sidewalk: Vec::new(), walk_edits: Vec::new(), pw: 1, lows: vec![10], highs: vec![200], bw: 1,
            roofs: Vec::new(), roof_boxes: Vec::new(),
        };
        // 1. Enclosed 8x8 m road crater (like 5th St Powell BART sinkhole: 100 -> 14 -> 100) + narrow sidewalk trench.
        for j in 0..tw {
            for i in 0..tw {
                if (6..=16).contains(&(i / 2)) && (6..=16).contains(&(j / 2)) {
                    p.class[(j * tw + i) as usize] = ROAD;
                }
            }
        }
        for gj in 9..=13 {
            for gi in 9..=13 {
                p.ground[(gj * gw + gi) as usize] = 14;
            }
        }
        // Narrow 1 m sidewalk trench (100 -> 90 -> 100) at gj=5, gi=18..22
        for gi in 18..=22 {
            p.ground[(5 * gw + gi) as usize] = 90;
        }
        // 2. Open linear underpass/tunnel trench along x (gi=0..40 at gj=28..31) — open along x, must NOT be filled!
        for gj in 28..=31 {
            for gi in 0..gw {
                p.ground[(gj * gw + gi) as usize] = 40;
                p.class[(gj * 2 * tw + gi * 2) as usize] = ROAD;
            }
        }
        clean_ground(&mut p);
        assert!(p.ground[(11 * gw + 11) as usize] >= 96, "road sinkhole must heal (got {})", p.ground[(11 * gw + 11) as usize]);
        assert!(p.ground[(5 * gw + 20) as usize] >= 98, "narrow sidewalk trench must heal (got {})", p.ground[(5 * gw + 20) as usize]);
        assert_eq!(p.ground[(30 * gw + 20) as usize], 40, "open linear road underpass must stay open");
    }

    #[test]
    fn level_street_mounds_flattens_compact_lumps_without_potholes_and_preserves_sf_terrain() {
        let make_pack = |gw: i32, base: i16| -> Pack {
            let tw = gw * 2;
            Pack {
                cooked: false,
                gstep: 10, gw, gx0: 0, gz0: 0,
                ground: vec![base; (gw * gw) as usize],
                tstep: 5, tw, tx0: 0, tz0: 0,
                top: vec![NONE; (tw * tw) as usize],
                class: vec![ROAD; (tw * tw) as usize],
                tint: vec![grey(9); (tw * tw) as usize],
                under_leaf_road: Vec::new(), walls: Vec::new(), buildings: Vec::new(),
                verts: Vec::new(), edge_len: Vec::new(), segments: Vec::new(), trunks: Vec::new(),
                near: PatchIndex::default(), stems: PatchIndex::default(),
                fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
                skybridges: Vec::new(), restored_sidewalk: Vec::new(), walk_edits: Vec::new(), pw: 1, lows: vec![10], highs: vec![200], bw: 1,
                roofs: Vec::new(), roof_boxes: Vec::new(),
            }
        };

        // 1. Modelled on 172_276 (48th Ave): 1.5 m isolated lump on a 3% sloped road -> smoothly flattened, zero potholes, zero rim step.
        let mut p1 = make_pack(40, 200);
        for gj in 0..40 {
            for gi in 0..40 {
                p1.ground[(gj * 40 + gi) as usize] = 200 + (gi / 3) as i16;
            }
        }
        let expected_peak = p1.ground[(20 * 40 + 20) as usize];
        for gj in 17..=23i32 {
            for gi in 17..=23i32 {
                let r2 = ((gi - 20) as f32 / 2.2).powi(2) + ((gj - 20) as f32 / 2.0).powi(2);
                p1.ground[(gj * 40 + gi) as usize] += (15.0 * (-r2).exp()).round() as i16;
            }
        }
        let before1 = p1.ground.clone();
        level_street_mounds(&mut p1);
        let peak_after = p1.ground[(20 * 40 + 20) as usize];
        assert!(peak_after <= expected_peak + 2, "172_276 road lump should flatten (got {peak_after}, expected ~{expected_peak})");
        assert!(peak_after >= expected_peak - 1, "harmonic solver must not dig a pothole (got {peak_after}, expected ~{expected_peak})");
        assert!(p1.ground.iter().zip(before1.iter()).all(|(&a, &b)| a <= b), "must never raise ground");
        // No rim crater: check every cell in the mound box has adjacent 1 m step <= 3 cells.
        for gj in 16..=24usize {
            for gi in 16..=24usize {
                let v = p1.ground[gj * 40 + gi] as i32;
                let vx = p1.ground[gj * 40 + gi + 1] as i32;
                let vz = p1.ground[(gj + 1) * 40 + gi] as i32;
                assert!((v - vx).abs() <= 3 && (v - vz).abs() <= 3, "no hard rim step at ({gi},{gj})");
            }
        }

        // 2. Modelled on 174_272 (sharp 6 m wedge next to sloped road): bounded by harmonic minimum principle (no 2 m pothole).
        let mut p2 = make_pack(40, 910);
        for gj in 18..=22i32 {
            for gi in 19..=21i32 {
                p2.ground[(gj * 40 + gi) as usize] = 970;
            }
        }
        level_street_mounds(&mut p2);
        assert!(p2.ground[(20 * 40 + 20) as usize] <= 914, "174_272 sharp road wedge should flatten (got {})", p2.ground[(20 * 40 + 20) as usize]);
        assert!(p2.ground.iter().all(|&v| v >= 910), "maximum principle: zero cells below surrounding 910 road");

        // 3. Modelled on 196_286 / 212_296 (split-level parallel hillside roads with 6 m retaining wall): 100% untouched.
        let mut p3 = make_pack(40, 300);
        for gj in 0..40 {
            for gi in 0..40 {
                p3.ground[(gj * 40 + gi) as usize] = if gi < 18 { 360 } else if gi < 21 { 360 - (gi - 17) as i16 * 15 } else { 300 };
            }
        }
        let before3 = p3.ground.clone();
        level_street_mounds(&mut p3);
        assert_eq!(p3.ground, before3, "split-level hillside roads and retaining wall must stay untouched");

        // 4. Modelled on 216_283 (smooth convex hill crest): 100% untouched.
        let mut p4 = make_pack(40, 200);
        for gj in 0..40 {
            for gi in 0..40 {
                let u = (gi as f32 - 20.0) / 10.0;
                p4.ground[(gj * 40 + gi) as usize] = 200 + (40.0 / (1.0 + u * u)).round() as i16;
            }
        }
        let before4 = p4.ground.clone();
        level_street_mounds(&mut p4);
        assert_eq!(p4.ground, before4, "convex hill crest must stay untouched");

        // 5. Surveyed STEPS and one-sided hillside banks: 100% untouched; leafy sidewalk tree lump flattened & restored to PAVEMENT.
        let mut p5 = make_pack(40, 200);
        p5.class.fill(PAVEMENT);
        // Surveyed STEPS spike at (10, 10)
        for gj in 8..=12usize {
            for gi in 8..=12usize {
                p5.ground[gj * 40 + gi] = 218;
                for dj in 0..2 { for di in 0..2 { p5.class[(gj * 2 + dj) * 80 + (gi * 2 + di)] = PAVEMENT | STEPS; } }
            }
        }
        // Leafy sidewalk lump at (26, 26)
        for gj in 25..=27usize {
            for gi in 25..=27usize {
                p5.ground[gj * 40 + gi] = 214;
                for dj in 0..2 { for di in 0..2 { p5.class[(gj * 2 + dj) * 80 + (gi * 2 + di)] = GRASS_HERE | CANOPY; } }
            }
        }
        level_street_mounds(&mut p5);
        assert_eq!(p5.ground[10 * 40 + 10], 218, "surveyed STEPS must stay untouched");
        assert!(p5.ground[26 * 40 + 26] <= 202, "leafy sidewalk mound must flatten (got {})", p5.ground[26 * 40 + 26]);
        assert_eq!(p5.class[52 * 80 + 52] & 7, PAVEMENT, "flattened leafy sidewalk mound restores PAVEMENT class");

        // 6. Modelled on 186_292: normal asphalt (810) between isolated 1-cell lidar potholes (805-806) must stay untouched.
        let mut p6 = make_pack(40, 811);
        p6.ground[20 * 40 + 20] = 810;
        p6.ground[19 * 40 + 21] = 805;
        p6.ground[20 * 40 + 19] = 806;
        p6.ground[20 * 40 + 21] = 806;
        p6.ground[21 * 40 + 20] = 806;
        let before6 = p6.ground.clone();
        level_street_mounds(&mut p6);
        assert_eq!(p6.ground, before6, "1-cell potholes must never anchor a cut on normal asphalt");

        // 7. Modelled on 187_265: one-sided convex hilltop corner (steep 35% climb on W, flat plateau on E/S) must stay untouched.
        let mut p7 = make_pack(40, 431);
        for gj in 0..40i32 {
            for gi in 0..40i32 {
                let d = (gi - 20) + (gj - 20) / 2;
                let h = if d < 0 { 433 + d * 3 } else if d == 0 { 434 } else { 431 };
                p7.ground[(gj * 40 + gi) as usize] = h as i16;
            }
        }
        let before7 = p7.ground.clone();
        level_street_mounds(&mut p7);
        assert_eq!(p7.ground, before7, "one-sided convex hilltop corner must stay untouched");

        // 8. Modelled on 216_283: elevated ramp embankment with >= 200%/m paved side slopes must stay untouched.
        let mut p8 = make_pack(40, 140);
        for gj in 0..40i32 {
            for gi in 0..40i32 {
                let dx = (gi - 20).abs();
                let h = if dx <= 3 { 225 - dx * 2 } else if dx <= 6 { 219 - (dx - 3) * 24 } else { 140 };
                p8.ground[(gj * 40 + gi) as usize] = h as i16;
            }
        }
        let before8 = p8.ground.clone();
        level_street_mounds(&mut p8);
        assert_eq!(p8.ground, before8, "elevated ramp embankment must stay untouched");

        // 9. Modelled on 172_275 (48th Ave): 1.4 m lump on a 30% SF hill street flush against a building wall 1 m east.
        let mut p9 = make_pack(40, 200);
        for gj in 0..40i32 {
            for gi in 0..40i32 {
                let base = 280 - gj * 3;
                p9.ground[(gj * 40 + gi) as usize] = base as i16;
                if gi >= 23 {
                    for dj in 0..2 {
                        for di in 0..2 {
                            let tk = ((gj * 2 + dj) * 80 + (gi * 2 + di)) as usize;
                            p9.class[tk] = PAVEMENT;
                            p9.top[tk] = (base + 60) as i16; // house wall / roof
                        }
                    }
                } else if gi == 22 {
                    for dj in 0..2 {
                        for di in 0..2 {
                            p9.class[((gj * 2 + dj) * 80 + (gi * 2 + di)) as usize] = PAVEMENT;
                        }
                    }
                }
            }
        }
        let expected9 = p9.ground[20 * 40 + 20];
        for gj in 17..=23i32 {
            for gi in 18..=22i32 {
                let r2 = ((gi - 20) as f32 / 1.8).powi(2) + ((gj - 20) as f32 / 2.2).powi(2);
                p9.ground[(gj * 40 + gi) as usize] += (14.0 * (-r2).exp()).round() as i16;
            }
        }
        level_street_mounds(&mut p9);
        assert!(
            p9.ground[20 * 40 + 20] <= expected9 + 4,
            "30% hill street lump against building wall must flatten (got {}, expected ~{expected9})",
            p9.ground[20 * 40 + 20],
        );
        assert!(
            p9.ground[20 * 40 + 20] >= expected9 - 1,
            "30% hill street lump repair must not dig a pothole (got {}, expected ~{expected9})",
            p9.ground[20 * 40 + 20],
        );
    }

    #[test]
    fn level_street_mounds_cook_and_raw_respect_bridge_guard() {
        let (gw, tw, gstep, tstep) = (65i32, 128i32, 10i32, 5i32);
        let mut ground = vec![200i16; (gw * gw) as usize];
        // Two identical compact 1.4 m Gaussian road mounds:
        // (20, 20) sits 5 m from a surveyed bridge deck end (x=80..150, z=200 -> guarded abutment);
        // (50, 50) sits > 30 m away (unguarded control mound).
        for &(cx, cz) in &[(20i32, 20i32), (50i32, 50i32)] {
            for gj in (cz - 3)..=(cz + 3) {
                for gi in (cx - 3)..=(cx + 3) {
                    let r2 = ((gi - cx) as f32 / 2.0).powi(2) + ((gj - cz) as f32 / 2.0).powi(2);
                    ground[(gj * gw + gi) as usize] += (14.0 * (-r2).exp()).round() as i16;
                }
            }
        }
        let mut raw = Vec::new();
        for w in [MAGIC_BAY1 as i32, 0, 0, 640, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
            raw.extend_from_slice(&w.to_le_bytes());
        }
        for g in &ground {
            raw.extend_from_slice(&g.to_le_bytes());
        }
        for _ in 0..(tw * tw) {
            raw.extend_from_slice(&NONE.to_le_bytes());
        }
        raw.extend(vec![ROAD; (tw * tw) as usize]);
        raw.extend(vec![8u8; (tw * tw) as usize]);

        // Install a 1-span bridge deck along x=[80..150], z=200 at y=280.
        let mut br = Vec::new();
        let flags: u16 = bridges::FLAG_MOTORWAY | (3 << 6) | (3 << 9);
        for w in [0x4744_5242i32, 1, 1, 2, 0] { br.extend_from_slice(&w.to_le_bytes()); }
        br.extend_from_slice(&flags.to_le_bytes());
        br.push(14);
        br.push(0);
        br.extend_from_slice(&2u16.to_le_bytes());
        br.extend_from_slice(&0u16.to_le_bytes());
        for w in [80i32, 200, 1120] { br.extend_from_slice(&w.to_le_bytes()); }
        br.extend_from_slice(&[40u8, 40, 0, 0]);
        for w in [70i16, 0, 0] { br.extend_from_slice(&w.to_le_bytes()); }
        br.extend_from_slice(&[40u8, 40, 0, 0]);

        clear();
        // 0. Missing or invalid bridge survey must disable load-time repair cleanly (both cooked and raw paths)
        // so fine tiles still load without risking unguarded bridge abutments (#1115).
        unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), room(raw.len()), raw.len()) };
        let cooked_no_br_len = cook(false);
        assert!(cooked_no_br_len > 0);
        let cooked_no_br = unsafe { std::slice::from_raw_parts(cooked_ptr(), cooked_no_br_len as usize).to_vec() };
        let p_cooked_no_br = read(&cooked_no_br).expect("cooked BAYC read without bridges");
        assert_eq!(p_cooked_no_br.ground[(20 * gw + 20) as usize], 214, "cooked path without bridges must skip repair");
        assert_eq!(p_cooked_no_br.ground[(50 * gw + 50) as usize], 214, "cooked path without bridges must skip repair");
        let p_raw_no_br = read_bay1(&raw, false).expect("raw BAY1 read without bridges");
        assert_eq!(p_raw_no_br.ground[(20 * gw + 20) as usize], 214, "raw path without bridges must skip repair");
        assert_eq!(p_raw_no_br.ground[(50 * gw + 50) as usize], 214, "raw path without bridges must skip repair");

        let truncated = &br[..8];
        unsafe { std::ptr::copy_nonoverlapping(truncated.as_ptr(), room(truncated.len()), truncated.len()) };
        assert_eq!(bridges(), -1, "truncated bridge survey must fail cleanly");
        let p_raw_bad_br = read_bay1(&raw, false).expect("raw BAY1 read after invalid bridges");
        assert_eq!(p_raw_bad_br.ground[(50 * gw + 50) as usize], 214, "invalid bridges must leave repair disabled");

        unsafe { std::ptr::copy_nonoverlapping(br.as_ptr(), room(br.len()), br.len()) };
        assert_eq!(bridges(), 1);

        // 1. Cooked BAYC path (mirrors bay-cook.ts once bridges.bin is installed).
        unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), room(raw.len()), raw.len()) };
        let cooked_len = cook(false);
        assert!(cooked_len > 0);
        let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), cooked_len as usize).to_vec() };
        let p_cooked = read(&cooked).expect("cooked BAYC read");
        assert_eq!(p_cooked.ground[(20 * gw + 20) as usize], 214, "cooked path must preserve bridge-approach mound");
        assert!(p_cooked.ground[(50 * gw + 50) as usize] <= 202, "cooked path must flatten unguarded control mound (got {})", p_cooked.ground[(50 * gw + 50) as usize]);

        // 2. Raw BAY1 fallback path (mirrors bay.ts once surveyReady completes).
        let p_raw = read_bay1(&raw, false).expect("raw BAY1 read");
        assert_eq!(p_raw.ground[(20 * gw + 20) as usize], 214, "raw fallback must preserve bridge-approach mound");
        assert!(p_raw.ground[(50 * gw + 50) as usize] <= 202, "raw fallback must flatten unguarded control mound (got {})", p_raw.ground[(50 * gw + 50) as usize]);

        clear();
    }

    #[test]
    fn palm_fronds_and_trunks_stay_connected_with_no_floating_leaves() {
        let trunk = [100, 100, 240, 1 | TRUNK_PALM]; // feather palm, 14 m tall
        // Even over ROAD (`on_road = true`), the curving trunk itself must stay anchored at ground rather than severed above g + 32.
        let c_road = palm_column(trunk, 100, 100, 100, 100, 1, true, colour(6, 5)).expect("trunk col");
        assert!(c_road.trunk_lo <= 100 && c_road.trunk_hi >= c_road.trunk_lo, "palm trunk severed on road: {}..{}", c_road.trunk_lo, c_road.trunk_hi);
        // Verify 6-connectedness of all palm cells inside a 14x14x18 m box around the trunk for both off-road and over-road ground.
        let (rx, ry0, ry1) = (65i32, 100i32, 260i32);
        let w = (rx * 2 + 1) as usize;
        let h = (ry1 - ry0 + 1) as usize;
        for on_road in [false, true] {
            let mut solid = vec![false; w * w * h];
            for dz in -rx..=rx {
                for dx in -rx..=rx {
                    let x = 100 + dx;
                    let z = 100 + dz;
                    if let Some(pc) = palm_column(trunk, 100, x, z, 100, 1, on_road, colour(6, 5)) {
                        let c = Column {
                            g: 100, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 0,
                            what: What::Palm(pc), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
                        };
                        for y in ry0..=ry1 {
                            let k = kind_at(&c, x, y, z, 1);
                            if k != 0 && y > 100 {
                                solid[((y - ry0) as usize * w + (dz + rx) as usize) * w + (dx + rx) as usize] = true;
                            }
                        }
                    }
                }
            }
            let mut vis = vec![false; solid.len()];
            let mut q = Vec::new();
            // Seed from grounded base cells (y == 101)
            for j in 0..w {
                for i in 0..w {
                    let idx = j * w + i; // y == 100 -> seed y == 101 (dy=1)
                    let idx1 = w * w + idx;
                    if solid[idx1] {
                        vis[idx1] = true;
                        q.push(idx1);
                    }
                }
            }
            let mut qi = 0;
            while qi < q.len() {
                let cur = q[qi];
                qi += 1;
                let dy = cur / (w * w);
                let rem = cur % (w * w);
                let dz = rem / w;
                let dx = rem % w;
                for (ox, oy, oz) in [(1isize,0,0),(-1,0,0),(0,1,0),(0,-1,0),(0,0,1),(0,0,-1)] {
                    let (nx, ny, nz) = (dx as isize + ox, dy as isize + oy, dz as isize + oz);
                    if nx >= 0 && ny >= 0 && nz >= 0 && (nx as usize) < w && (ny as usize) < h && (nz as usize) < w {
                        let nb = (ny as usize * w + nz as usize) * w + nx as usize;
                        if solid[nb] && !vis[nb] {
                            vis[nb] = true;
                            q.push(nb);
                        }
                    }
                }
            }
            let ungrounded = solid.iter().enumerate().filter(|&(i, &s)| s && !vis[i]).count();
            assert_eq!(ungrounded, 0, "palm tree produced {ungrounded} floating 6-disconnected cells (on_road={on_road})");
        }
    }

    #[test]
    fn sloped_street_awnings_align_to_floor_belts_and_clear_windows() {
        let b = Building {
            first: 0, count: 4, wall: kind(PLASTER, grey(12)), trim: kind(PLASTER, WHITE), glass: None,
            storey: 30, module: 30, home: true, special: 0, ground_floor: 0, seed: 7, base: 287,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 373, low: [0, 0], high: [200, 100],
        };
        let p_by = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 4.0, along: 25.0, round: 25.0, long: 160.0, looks: 3 | (16 << 24), side: 0, on: [25.0, 100.0] };
        let p_in = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 25.0, round: 25.0, long: 160.0, looks: 3 | (16 << 24), side: 0, on: [25.0, 100.0] };
        for g in [294i32, 304, 314, 322] {
            let c = Column {
                g, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 0,
                what: What::By(&b, p_by, 373, false, None), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
            };
            for y in (g + 1)..373 {
                let aw = kind_at(&c, 25, y, 104, 1);
                if aw != 0 {
                    // Any emitted awning cell must sit at >= g+23 headroom and never across a front() GLASS window!
                    assert!(y >= g + 21, "awning at y={y} too low over sidewalk g={g}");
                    let wall_k = front(&b, &p_in, y - b.base, 373 - b.base, y - g, 1.5, 1, false);
                    assert_ne!(material(wall_k), GLASS, "awning at y={y} (g={g}) covered window glass");
                }
            }
        }
    }

    #[test]
    fn clean_sidewalks_restores_unkerbed_wide_street_sidewalks_and_keeps_kerbs_and_alleys() {
        let gw = 40i32;
        let tw = 80i32; // 400 x 400 cells (40 m x 40 m)
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        // 1. Wide street on west (x = 120..300, 18.0 m) flooded up to building A (x = 40..120, z = 40..160).
        // 2. Narrow alley on south (x = 40..120, z = 220..270, 5.0 m) against building B (x = 40..120, z = 170..220).
        for j in 0..tw {
            let z = j * 5;
            for i in 0..tw {
                let x = i * 5;
                if (120..300).contains(&x) && (40..160).contains(&z) {
                    cls[(j * tw + i) as usize] = ROAD;
                } else if (40..120).contains(&x) && (220..270).contains(&z) {
                    cls[(j * tw + i) as usize] = ROAD;
                }
            }
        }
        let verts = vec![
            // Building A: front edge (120, 40) -> (120, 160) facing +x (wide street)
            [40, 40, 1],
            [120, 40, 3],
            [120, 160, 1],
            [40, 160, 5],
            // Building B: front edge (120, 220) -> (40, 220) facing +z (5 m narrow alley)
            [40, 170, 1],
            [120, 170, 1],
            [120, 220, 3],
            [40, 220, 5],
        ];
        let mut edge_len = vec![0.0f32; verts.len()];
        let mut start = 0usize;
        for i in 0..verts.len() {
            let a = verts[i];
            let last = a[2] & 4 != 0 || i + 1 == verts.len();
            let c = if last { verts[start] } else { verts[i + 1] };
            edge_len[i] = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
            if last { start = i + 1; }
        }
        let buildings = vec![
            Building {
                first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
                has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [40, 40], high: [120, 160],
            },
            Building {
                first: 4, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 2, base: 100,
                has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [40, 170], high: [120, 220],
            },
        ];
        let mut p = Pack {
            cooked: false,
            gstep: 10, gw, gx0: 0, gz0: 0,
            ground: vec![100; (gw * gw) as usize],
            tstep: 5, tw, tx0: 0, tz0: 0,
            top: vec![200; (tw * tw) as usize],
            class: cls,
            tint: vec![grey(5); (tw * tw) as usize],
            under_leaf_road: Vec::new(), walls: Vec::new(), buildings, verts, edge_len, segments: Vec::new(), trunks: Vec::new(),
            near: PatchIndex::default(), stems: PatchIndex::default(),
            fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
            skybridges: Vec::new(), restored_sidewalk: Vec::new(), walk_edits: Vec::new(), pw: 1, lows: vec![100], highs: vec![200], bw: 1,
            roofs: Vec::new(), roof_boxes: Vec::new(),
        };
        clean_sidewalks(&mut p);

        // Wide street restores 2.5 m (x = 120..145) as PAVEMENT while leaving carriageway (x >= 150) as ROAD.
        for x in [122, 130, 140] {
            assert_eq!(p.surface_with_kerbs(x, 100, None).0 & 7, PAVEMENT, "expected restored PAVEMENT at x={x}");
        }
        assert_eq!(p.surface_with_kerbs(160, 100, None).0 & 7, ROAD, "carriageway beyond 2.5 m must remain ROAD");
        // Surveyed kerb still overrides restored sidewalk when present (`sdf < 0` => ROAD).
        assert_eq!(p.surface_with_kerbs(140, 100, Some(-0.4)).0 & 7, ROAD, "surveyed kerb must override restored sidewalk");
        // Narrow 5 m alley (z = 220..270) is preserved as ROAD.
        assert_eq!(p.surface_with_kerbs(80, 227, None).0 & 7, ROAD, "narrow alley must not be paved over");
    }
}

#[cfg(test)]
mod header_limits {
    use super::*;

    #[test]
    fn marks_room_rejects_oversize_before_allocating_and_accepts_coverage_afterward() {
        let capacity = ROOM.with_borrow(|r| r.capacity());
        for bytes in [0, 8, 15, MAX_MARK_BYTES + 4, usize::MAX] {
            assert!(marks_room(bytes).is_null());
        }
        assert_eq!(ROOM.with_borrow(|r| r.capacity()), capacity);
        let coverage = [0x4b52_414di32, 1, 0, 0, 0, 2500, 2500];
        let at = marks_room(coverage.len() * 4);
        assert!(!at.is_null());
        ROOM.with_borrow_mut(|r| {
            for (word, value) in r.chunks_exact_mut(4).zip(coverage) {
                word.copy_from_slice(&value.to_le_bytes());
            }
        });
        assert_eq!(marks(), 0);
        assert!(marked_place(42, 42));
        MARKS.with_borrow_mut(|m| *m = Marks::default());
    }

    #[test]
    fn compact_finish_keeps_coverage_and_drops_stale_profiles_over_budget() {
        let install = |words: &[i32], surface_only| {
            ROOM.with_borrow_mut(|r| *r = words.iter().copied().flat_map(i32::to_le_bytes).collect());
            load_marks(surface_only)
        };
        assert_eq!(install(&[0x4b52_414d, 1, 0, 0, 0, 100, 100], false), 0);
        assert_eq!(install(&[0x4b52_414d, 0, 1, 20, 20, 40, 20, 13], true), 1);
        assert!(marked_place(42, 42));
        assert!(MARKS.with_borrow(|m| m.lines.bytes() > 0));
        assert_eq!(install(&[0x4b52_414d, 0, 1, 32, 32, 17000, 17000, 13], true), -3);
        assert!(marked_place(42, 42));
        assert_eq!(MARKS.with_borrow(|m| m.lines.bytes()), 0);
        MARKS.with_borrow_mut(|m| *m = Marks::default());
    }

    #[test]
    fn road_finish_distinguishes_memory_pressure_from_bad_geometry() {
        let refusal = Vec::<u8>::new().try_reserve(usize::MAX).unwrap_err();
        assert_eq!(MarkError::from(refusal), MarkError::Memory);
        let bad = [0x4b52_414d, 0, 1, i32::MIN, 0, i32::MAX, 1, 13];
        ROOM.with_borrow_mut(|r| *r = bad.into_iter().flat_map(i32::to_le_bytes).collect());
        assert_eq!(load_marks(true), -1);
    }

    #[test]
    fn marks_reject_impossible_counts() {
        for (covers, segments) in [(-1, 0), (0, -1), (i32::MAX, 0), (0, i32::MAX)] {
            ROOM.with_borrow_mut(|r| *r = [0x4b52_414d, covers, segments].into_iter().flat_map(i32::to_le_bytes).collect());
            assert_eq!(marks(), -1);
        }
    }

    #[test]
    fn pack_rejects_oversize_grids_and_spans() {
        for (gw, step, tw) in [(i32::MAX, 1, 0), (2, 1, i32::MAX), (3, i32::MAX, 2)] {
            let words = [0x3159_4142, 0, 0, 0, step, gw, 0, 0, 1, tw, 0, 0, 0, 0, 0, 0];
            let bytes: Vec<_> = words.into_iter().flat_map(i32::to_le_bytes).collect();
            assert!(read(&bytes).is_none());
        }
    }

    #[test]
    fn pack_rejects_a_fixture_count_past_its_rows() {
        // The smallest tile: a 2x2 ground, nothing on it, and a fixture block that says it holds four thousand million
        // rows and holds none. (137 GB of room on a 64-bit host; in Wasm 2^26 rows were already past what it can ask.)
        let head: [i32; 16] = [MAGIC_BAY1 as i32, 0, 0, 0, 10, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let mut bytes: Vec<u8> = head.into_iter().flat_map(i32::to_le_bytes).collect();
        bytes.extend_from_slice(&[0; 8]);
        assert!(read_bay1(&bytes, false).is_some(), "the tile without the block reads");
        bytes.extend_from_slice(b"SFST");
        bytes.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(read_bay1(&bytes, false).is_none());
    }

    #[test]
    fn patch_index_empty_is_zero_bytes_and_populated_matches() {
        let empty = PatchIndex::build(97_969, |_| {});
        assert!(empty.is_empty());
        assert_eq!(empty.heap_bytes(), 0);
        assert!(empty.get(0).is_empty());
        assert!(empty.get(97_968).is_empty());

        let populated = PatchIndex::build(16, |push| {
            push(2, 10);
            push(2, 20);
            push(7, 42);
            push(15, 99);
        });
        assert!(!populated.is_empty());
        assert_eq!(populated.get(0), &[]);
        assert_eq!(populated.get(2), &[10, 20]);
        assert_eq!(populated.get(7), &[42]);
        assert_eq!(populated.get(15), &[99]);
        assert_eq!(populated.get(16), &[]);
    }

    #[test]
    fn median9_and_sort_small_match_stdlib() {
        // Exhaustive 0-1 principle proof: every 9-bit binary vector proves exact median for all totally ordered i16 inputs.
        for mask in 0u16..512 {
            let mut v = [0i16; 9];
            for (i, slot) in v.iter_mut().enumerate() {
                *slot = i16::from((mask >> i) & 1 != 0);
            }
            let expected = i16::from(mask.count_ones() >= 5);
            assert_eq!(median9(v), expected, "mask={mask:#011b}");
        }
        // Signed extremes + deterministic pseudo-random slices for both helpers.
        let mut s: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = || {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            s as i16
        };
        let extremes = [i16::MIN, i16::MAX, -1, 0, 1, i16::MIN + 1, i16::MAX - 1, -18, 18];
        let mut sorted = extremes;
        sorted.sort_unstable();
        assert_eq!(median9(extremes), sorted[4]);
        for _ in 0..256 {
            let mut v = [0i16; 9];
            for slot in &mut v { *slot = next(); }
            let mut ref_v = v;
            ref_v.sort_unstable();
            assert_eq!(median9(v), ref_v[4]);
            let mut small = v;
            sort_small_i16(&mut small);
            assert_eq!(small, ref_v);
        }
    }

    #[test]
    fn bayc_roundtrip_matches_raw_pack_bit_for_bit() {
        let gstep = 10i32;
        let gw = 16i32;
        let gx0 = 500_000i32;
        let gz0 = 670_000i32;
        let tstep = 5i32;
        let tw = 32i32;
        let tx0 = gx0;
        let tz0 = gz0;
        let mut ground = vec![100i16; (gw * gw) as usize];
        // Add a 1-cell sinkhole and a 3x3 enclosed pit so clean_ground actively modifies terrain.
        ground[5 * gw as usize + 5] = 70;
        for dj in 9..=11 {
            for di in 9..=11 {
                ground[dj * gw as usize + di] = 75;
            }
        }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut class = vec![ROAD; (tw * tw) as usize];
        let mut tint = vec![8u8; (tw * tw) as usize];
        for j in 0..tw {
            for i in 0..tw {
                let k = (j * tw + i) as usize;
                class[k] = if i < 4 { PAVEMENT } else { ROAD | 128 };
                tint[k] = 7;
                if (6..=18).contains(&i) && (6..=18).contains(&j) {
                    top[k] = 180;
                    class[k] = PAVEMENT;
                }
            }
        }
        // Single-cell rooftop lidar spike and a small canopy crown.
        top[12 * tw as usize + 12] = 240;
        for j in 22..=26 {
            for i in 22..=26 {
                let k = (j * tw + i) as usize;
                class[k] = PAVEMENT | CANOPY;
                top[k] = 195;
            }
        }
        // One rectangular building footprint (with street-facing flag bit 2 + open air bit 1).
        let bx0 = tx0 + 6 * tstep;
        let bx1 = tx0 + 18 * tstep;
        let bz0 = tz0 + 6 * tstep;
        let bz1 = tz0 + 18 * tstep;
        let verts: [[i32; 3]; 4] = [
            [bx0, bz0, 3],
            [bx1, bz0, 3],
            [bx1, bz1, 1],
            [bx0, bz1, 1 | 4],
        ];
        let bldg_row: [i32; 6] = [0, 4, kind(BRICK, colour(2, 3)) as i32, (kind(CONCRETE, grey(3)) as i32) | (1 << 16) | (45 << 17) | (1 << 24), 32 | (24 << 8) | (1 << 16), 100];
        let trunks: [[i32; 4]; 1] = [[tx0 + 24 * tstep, tz0 + 24 * tstep, 195, 2 | (20 << 8)]];
        let fixtures: [[i32; 8]; 2] = [
            // Normal steel pole fixture
            [tx0 + 10, 100, tz0 + 10, tx0 + 10, 180, tz0 + 10, 12, kind(STEEL, grey(5)) as i32],
            // Dark overhead catenary wire fixture (stripped when strip_wires == true)
            [tx0 + 20, 160, tz0 + 20, tx0 + 80, 160, tz0 + 20, 2, WIRE_DARK_KIND],
        ];
        let mut raw = Vec::new();
        let head: [i32; 16] = [
            MAGIC_BAY1 as i32, 0, 0, 0,
            gstep, gw, gx0, gz0,
            tstep, tw, tx0, tz0,
            1, verts.len() as i32, trunks.len() as i32, 0,
        ];
        for w in head { raw.extend_from_slice(&w.to_le_bytes()); }
        for g in ground { raw.extend_from_slice(&g.to_le_bytes()); }
        for t in top { raw.extend_from_slice(&t.to_le_bytes()); }
        raw.extend_from_slice(&class);
        raw.extend_from_slice(&tint);
        for w in bldg_row { raw.extend_from_slice(&w.to_le_bytes()); }
        for v in verts { for w in v { raw.extend_from_slice(&w.to_le_bytes()); } }
        for t in trunks { for w in t { raw.extend_from_slice(&w.to_le_bytes()); } }
        raw.extend_from_slice(b"SFST");
        raw.extend_from_slice(&(fixtures.len() as u32).to_le_bytes());
        for f in fixtures { for w in f { raw.extend_from_slice(&w.to_le_bytes()); } }

        for strip_wires in [false, true] {
            let p_raw = read_bay1(&raw, strip_wires).expect("raw BAY1 parse");
            if strip_wires {
                assert_eq!(p_raw.fixtures.len(), 1, "wire fixture must be stripped when strip_wires=true");
            } else {
                assert_eq!(p_raw.fixtures.len(), 2, "wire fixture must stay when strip_wires=false");
            }
            let ptr = room(raw.len());
            // SAFETY: `room(raw.len())` allocates a contiguous buffer of `raw.len()` bytes.
            unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), ptr, raw.len()); }
            let cooked_len = cook(strip_wires);
            assert!(cooked_len > 128, "cook must emit valid BAYC buffer");
            // SAFETY: `cooked_ptr()` points to `cooked_len` bytes produced by `cook`.
            let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), cooked_len as usize) }.to_vec();
            let p_cooked = read(&cooked).expect("BAYC read");

            assert_eq!(p_cooked.gstep, p_raw.gstep);
            assert_eq!(p_cooked.gw, p_raw.gw);
            assert_eq!(p_cooked.gx0, p_raw.gx0);
            assert_eq!(p_cooked.gz0, p_raw.gz0);
            assert_eq!(p_cooked.tstep, p_raw.tstep);
            assert_eq!(p_cooked.tw, p_raw.tw);
            assert_eq!(p_cooked.tx0, p_raw.tx0);
            assert_eq!(p_cooked.tz0, p_raw.tz0);
            assert_eq!(p_cooked.pw, p_raw.pw);
            assert_eq!(p_cooked.bw, p_raw.bw);
            assert_eq!(p_cooked.ground, p_raw.ground);
            assert_eq!(p_cooked.top, p_raw.top);
            assert_eq!(p_cooked.class, p_raw.class);
            assert_eq!(p_cooked.tint, p_raw.tint);
            assert_eq!(p_cooked.under_leaf_road, p_raw.under_leaf_road);
            assert_eq!(p_cooked.walls, p_raw.walls);
            assert_eq!(p_cooked.verts, p_raw.verts);
            assert_eq!(p_cooked.edge_len.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
                       p_raw.edge_len.iter().map(|v| v.to_bits()).collect::<Vec<_>>());
            assert_eq!(p_cooked.trunks, p_raw.trunks);
            assert_eq!(p_cooked.fixtures, p_raw.fixtures);
            assert_eq!(p_cooked.near.offsets, p_raw.near.offsets);
            assert_eq!(p_cooked.near.data, p_raw.near.data);
            assert_eq!(p_cooked.stems.offsets, p_raw.stems.offsets);
            assert_eq!(p_cooked.stems.data, p_raw.stems.data);
            assert_eq!(p_cooked.fixtures_near.offsets, p_raw.fixtures_near.offsets);
            assert_eq!(p_cooked.fixtures_near.data, p_raw.fixtures_near.data);
            assert_eq!(p_cooked.restored_sidewalk, p_raw.restored_sidewalk);
            assert_eq!(p_cooked.lows, p_raw.lows);
            assert_eq!(p_cooked.highs, p_raw.highs);
            assert_eq!(p_cooked.buildings.len(), p_raw.buildings.len());
            for (a, b) in p_cooked.buildings.iter().zip(p_raw.buildings.iter()) {
                assert_eq!((a.first, a.count, a.wall, a.trim, a.glass.map(f32::to_bits), a.storey, a.module, a.home),
                           (b.first, b.count, b.wall, b.trim, b.glass.map(f32::to_bits), b.storey, b.module, b.home));
                assert_eq!(a.guessed_wall, b.guessed_wall);
                assert_eq!((a.special, a.ground_floor, a.seed, a.base, a.has_surveyed_bays, a.eave_med, a.low, a.high),
                           (b.special, b.ground_floor, b.seed, b.base, b.has_surveyed_bays, b.eave_med, b.low, b.high));
            }
        }
    }

    #[test]
    fn bayc_rejects_malformed_and_truncated_buffers() {
        assert!(read(&[]).is_none());
        assert!(read(b"BAYC").is_none());
        let mut bad_ver = vec![0u8; 128];
        bad_ver[0..4].copy_from_slice(&MAGIC_BAYC.to_le_bytes());
        bad_ver[4..8].copy_from_slice(&99u32.to_le_bytes());
        assert!(read(&bad_ver).is_none());

        // Construct a valid cooked pack, then mutate it to verify bounds & validation checks never panic.
        let raw = {
            let mut r = Vec::new();
            let head: [i32; 16] = [MAGIC_BAY1 as i32, 0, 0, 0, 10, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            for w in head { r.extend_from_slice(&w.to_le_bytes()); }
            for _ in 0..36 { r.extend_from_slice(&50i16.to_le_bytes()); }
            r
        };
        let p = read(&raw).expect("valid minimal BAY1");
        let mut cooked = Vec::new();
        write_bayc(&p, &mut cooked);
        assert!(read(&cooked).is_some());
        // Truncated by 1 byte
        assert!(read(&cooked[..cooked.len() - 1]).is_none());
        // Trailing garbage byte
        let mut extra = cooked.clone();
        extra.push(0);
        assert!(read(&extra).is_none());
        // Bad pw/bw mismatch
        let mut bad_pw = cooked.clone();
        bad_pw[40..44].copy_from_slice(&99u32.to_le_bytes());
        assert!(read(&bad_pw).is_none());
        // Invalid CSR data index
        let mut bad_csr = cooked.clone();
        bad_csr[80..84].copy_from_slice(&2u32.to_le_bytes()); // near.offsets.len = 2
        bad_csr[84..88].copy_from_slice(&1u32.to_le_bytes()); // near.data.len = 1 (n_buildings = 0)
        assert!(read(&bad_csr).is_none());
    }
}

#[cfg(test)]
mod style_c_walls_tests {
    use super::*;

    /// A building as a raw pack row has it: its box in cells, its wall and trim kinds (trim's top bits are evidence),
    /// whether it is a home, and its city number's byte.
    #[derive(Clone, Copy)]
    struct Row {
        lo: [i32; 2],
        hi: [i32; 2],
        wall: i32,
        trim: i32,
        home: bool,
        seed: u32,
    }

    /// A raw BAY1 pack, 40 m a side, holding `rows` (each a box outline) over flat ground.
    fn pack(rows: &[Row]) -> Vec<u8> {
        let (gstep, gw, tstep, tw) = (40i32, 11i32, 20i32, 21i32);
        let mut b = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, rows.len() as i32, 4 * rows.len() as i32, 0, 0] {
            b.extend(w.to_le_bytes());
        }
        for _ in 0..gw * gw { b.extend(20i16.to_le_bytes()); }
        for _ in 0..tw * tw { b.extend(120i16.to_le_bytes()); }
        b.extend(std::iter::repeat_n(PAVEMENT, (tw * tw) as usize));
        b.extend(std::iter::repeat_n(0u8, (tw * tw) as usize));
        for (i, r) in rows.iter().enumerate() {
            let style = 30u32 | 26 << 8 | u32::from(r.home) << 16 | (r.seed & 255) << 24;
            for w in [4 * i as i32, 4, r.wall, r.trim, style as i32, 200] { b.extend(w.to_le_bytes()); }
        }
        for r in rows {
            for v in [[r.lo[0], r.lo[1], 3], [r.hi[0], r.lo[1], 3], [r.hi[0], r.hi[1], 3], [r.lo[0], r.hi[1], 3 | 4]] {
                for w in v { b.extend(w.to_le_bytes()); }
            }
        }
        b
    }

    /// A street of `n` lots 7.6 m wide, party wall to party wall, as the bake would colour them (pale plaster).
    fn street(n: usize, at: i32, salt: u32) -> Vec<Row> {
        (0..n)
            .map(|i| {
                let x = at + i as i32 * 76;
                let seed = hash(x, 7, salt) & 255;
                Row { lo: [x, 100], hi: [x + 76, 300], wall: kind(PLASTER, colour(3, 0)) as i32, trim: kind(PLASTER, WHITE) as i32, home: i % 3 != 0, seed }
            })
            .collect()
    }

    fn walls(bytes: &[u8], on: bool) -> Vec<(Kind, Kind)> {
        style(on);
        let p = read_bay1(bytes, false).expect("pack reads");
        style(false);
        p.buildings.iter().map(|b| (b.wall, b.trim)).collect()
    }

    fn tone_of(k: Kind) -> (u8, u8) {
        let c = (k >> 8) as u8;
        assert!(c >= 16, "a hue, not a grey: {c}");
        ((c - 16) / 10, (c - 16) % 10)
    }

    /// The saturation the palette draws a colour byte at (engine/page/palette.ts: a pale tone's saturation is
    /// scaled by what paint holds in that hue). Greys, white and a material's own colour have none to speak of.
    fn saturation(c: u8) -> f32 {
        if c < 16 { return 0.0; }
        let (hue, tone) = ((c - 16) / 10, (c - 16) % 10);
        let holds = [0.95f32, 0.95, 0.55, 0.55, 0.7, 0.5];
        let h = hue as f32 / 4.0;
        let at = h.floor() as usize;
        let hold = holds[at % 6] + (holds[(at + 1) % 6] - holds[at % 6]) * (h - at as f32);
        match tone {
            0 => 0.14 * hold,
            1 => 0.26 * hold,
            2 => 0.40 * hold,
            7 => 0.16 * hold,
            3 => 0.55,
            4 => 0.78,
            5 => 0.70,
            6 => 0.60,
            8 => 0.26,
            _ => 0.30,
        }
    }

    /// A street of `n` lots whose walls take every hue and tone the bake can give a plaster wall, a grey and the
    /// material's own colour, homes and low buildings alike.
    fn varied(n: usize, salt: u32) -> Vec<Row> {
        street(n, 0, salt)
            .into_iter()
            .enumerate()
            .map(|(i, mut r)| {
                let c = match i % 13 {
                    0 => grey(3),
                    1 => OWN,
                    _ => colour((i * 7 % 24) as u8, [0, 1, 2, 7, 3, 4, 5, 8, 9][i % 9]),
                };
                r.wall = kind(PLASTER, c) as i32;
                r.home = i % 4 != 0;
                r
            })
            .collect()
    }

    #[test]
    fn style_off_keeps_every_wall_as_the_pack_has_it() {
        let mut rows = street(12, 0, 1);
        rows[4].wall = kind(BRICK, OWN) as i32;
        rows[7].trim |= 1 << 16; // measured by photographs
        let bytes = pack(&rows);
        for (r, (wall, trim)) in rows.iter().zip(walls(&bytes, false)) {
            assert_eq!(wall, r.wall as Kind);
            assert_eq!(trim, (r.trim & 0xffff) as Kind);
        }
    }

    #[test]
    fn only_guessed_plaster_can_change_between_adjacent_rows_of_bays() {
        let mut rows = street(2, 0, 2);
        rows[1].trim |= 1 << 16; // measured paint even though no glass share was recorded
        style(true);
        let raw = read_bay1(&pack(&rows), false).unwrap();
        let mut cooked = Vec::new();
        write_bayc(&raw, &mut cooked);
        let p = read(&cooked).expect("cooked pair of guessed and measured walls");
        style(false);
        for (original, decoded) in raw.buildings.iter().zip(&p.buildings) {
            assert_eq!(decoded.wall, original.wall);
            assert_eq!(decoded.guessed_wall, original.guessed_wall);
        }
        assert!(p.buildings[0].guessed_wall);
        assert!(!p.buildings[1].guessed_wall);
        let probe = Probe {
            inside: true, far: 1.0, along: 180.0, round: 180.0, long: 360.0, looks: 3,
            side: 0, on: [180.0, 0.0], shop: None, escape_min: 0, house: Default::default(),
        };
        for mut b in p.buildings {
            b.ground_floor = 1;
            b.home = true;
            b.module = 36;
            b.seed = 59;
            let paint = frontage::paint(&b, &probe);
            assert_eq!(paint != b.wall, b.guessed_wall);
            assert_eq!(frontage::paint(&b, &Probe { along: 18.0, ..probe }), b.wall);
        }
    }

    #[test]
    fn style_on_boosts_measured_walls_too_and_leaves_masonry() {
        let mut rows = street(12, 0, 2);
        rows[4].wall = kind(BRICK, colour(2, 1)) as i32;
        rows[7].wall = kind(PLASTER, colour(18, 0)) as i32;
        rows[7].trim |= 1 << 16; // measured by photographs
        let bytes = pack(&rows);
        let (off, on) = (walls(&bytes, false), walls(&bytes, true));
        assert_eq!(on[4], off[4], "a brick wall keeps its kind");
        assert_eq!(on[7].0, kind(PLASTER, colour(18, 2)), "a measured wall keeps its hue and is made more vivid (soft, in a loud hue)");
    }

    /// Round the 24-hue wheel, how many steps apart two hues are.
    fn hue_gap(a: u8, b: u8) -> u8 {
        let d = a.abs_diff(b);
        d.min(24 - d)
    }

    /// The detector (#1057, #1103): Style C makes the city's own colours more vivid and never repaints them. A wall the
    /// bake guessed moves onto the plates' spread of hues (`style_c_in_family`), then at most two steps round
    /// the wheel to keep a neighbour's colour apart, and never into an off-plate hue; any other wall keeps its hue
    /// exactly. None loses saturation (but in a loud hue, which is drawn soft, tone 2); a grey, white or the material's
    /// own colour is not changed; and none is darkened (a deep, dark or dusty dark tone is never chosen, nor taken from
    /// a wall that was not one).
    #[test]
    fn style_on_keeps_each_walls_colour_family_and_never_loses_saturation() {
        let (mut changed, mut moved) = (0, 0);
        for salt in 0..8 {
            let rows = varied(78, salt);
            let bytes = pack(&rows);
            let (off, on) = (walls(&bytes, false), walls(&bytes, true));
            for (i, (a, b)) in off.iter().zip(&on).enumerate() {
                let (was, now) = ((a.0 >> 8) as u8, (b.0 >> 8) as u8);
                assert_eq!(material(a.0), material(b.0), "building {i}: keeps its material");
                if was < 16 {
                    assert_eq!(now, was, "building {i}: a grey or own colour ({was}) is not changed, got {now}");
                    continue;
                }
                changed += usize::from(was != now);
                let ((h0, t0), (h1, t1)) = (tone_of(a.0), tone_of(b.0));
                moved += usize::from(h0 != h1);
                if style_c_guessed(a.0) {
                    assert!(hue_gap(style_c_in_family(h0, t0), h1) <= 2, "building {i}: guessed hue {h0} became {h1}");
                    assert!(!style_c_off_plate(h1), "building {i}: guessed hue {h0} became the off-plate {h1}");
                } else {
                    assert_eq!(h1, h0, "building {i}: a wall the bake did not guess keeps its hue");
                }
                if matches!(t0, 0 | 1 | 2 | 7) {
                    assert_eq!(t1, if style_c_loud(h1) { 2 } else { 3 }, "building {i}: pale hue {h0} tone {t0} became hue {h1} tone {t1}");
                } else {
                    assert_eq!(t1, t0, "building {i}: tone {t0} became {t1}");
                }
                if !style_c_loud(h1) {
                    assert!(saturation(now) >= saturation(was), "building {i}: colour {was} became {now}, less saturated");
                }
                assert!(t1 == t0 || !matches!(t1, 5 | 6 | 9), "building {i}: tone {t0} became the dark tone {t1}");
            }
        }
        assert!(changed > 100, "only {changed} walls changed");
        println!("changed {changed}, hue moved {moved}");
    }

    #[test]
    fn style_on_pale_walls_take_mid_and_other_tones_are_left() {
        for hue in [0u8, 2, 13, 22] {
            for tone in [0u8, 1, 2, 7] {
                let mut rows = street(2, 0, 4);
                rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
                rows[1].home = false;
                rows[1].wall = rows[0].wall;
                let got = walls(&pack(&rows), true);
                let guessed = style_c_guessed(rows[0].wall as Kind);
                let to = if guessed { style_c_in_family(hue, tone) } else { hue };
                // The two lots share a hue and touch: a guessed pair, the one that outranks keeps it and the other is
                // nudged; a pair the bake did not guess both keep theirs (#1103).
                let kept = got.iter().filter(|w| tone_of(w.0) == (to, 3)).count();
                assert_eq!(kept, if guessed { 1 } else { 2 }, "hue {hue} pale tone {tone}: lots that keep their hue at mid");
                for w in &got {
                    let (h, t) = tone_of(w.0);
                    assert_eq!(t, if style_c_loud(h) { 2 } else { 3 }, "hue {hue} pale tone {tone}");
                    assert!(hue_gap(h, to) <= 2);
                }
            }
            for tone in [3u8, 4, 5, 6, 8, 9] {
                let mut rows = street(1, 0, 40);
                rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
                assert_eq!(tone_of(walls(&pack(&rows), true)[0].0), (hue, tone), "hue {hue} tone {tone}");
            }
        }
    }

    /// Loud hues (yellow-green to mint, lavender) take the soft tone 2 where every other hue takes mid, and a wall
    /// already at mid or stronger is left. (A lone building, so that no neighbour nudges it.)
    #[test]
    fn style_on_loud_hues_take_the_soft_tone() {
        for hue in 0..24u8 {
            for tone in [0u8, 1, 2, 7] {
                let mut rows = street(1, 0, 4);
                rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
                let to = if style_c_guessed(rows[0].wall as Kind) { style_c_in_family(hue, tone) } else { hue };
                let want = if style_c_loud(to) { 2 } else { 3 };
                assert_eq!(tone_of(walls(&pack(&rows), true)[0].0), (to, want), "hue {hue} tone {tone}");
            }
            let mut rows = street(1, 0, 4);
            rows[0].wall = kind(PLASTER, colour(hue, 4)) as i32;
            assert_eq!(tone_of(walls(&pack(&rows), true)[0].0), (hue, 4), "hue {hue} vivid is left");
        }
        let loud: Vec<u8> = (0..24).filter(|&h| style_c_loud(h)).collect();
        assert_eq!(loud, [4, 5, 6, 7, 8, 9, 10, 11, 17, 18, 19]);
    }

    /// Pairs of side-by-side buildings, plaster with a hue, that share one.
    fn same_hue_pairs(w: &[(Kind, Kind)]) -> usize {
        let hue = |k: Kind| ((k >> 8) as u8 >= 16 && material(k) == PLASTER).then(|| tone_of(k).0);
        w.windows(2).filter(|p| hue(p[0].0).is_some() && hue(p[0].0) == hue(p[1].0)).count()
    }

    /// The nudge (owner, 2026-12-09): lots that touch and share a hue before the style (a hill street of beige and
    /// gold) differ after it, each within two steps of its own hue.
    #[test]
    fn style_on_neighbours_that_shared_a_hue_now_differ() {
        let (mut before, mut after) = (0, 0);
        // The bake's guessed hues (the only walls the nudge moves, #1103).
        for (hue, salt) in [(3u8, 1u32), (4, 2), (14, 3), (22, 4), (9, 5), (2, 6), (16, 9), (1, 10)] {
            let mut rows = street(60, 0, salt);
            rows.iter_mut().for_each(|r| r.wall = kind(PLASTER, colour(hue, 0)) as i32);
            let bytes = pack(&rows);
            let (off, on) = (walls(&bytes, false), walls(&bytes, true));
            let (b, a) = (same_hue_pairs(&off), same_hue_pairs(&on));
            println!("hue {hue}: pairs sharing a hue {b} before, {a} after");
            assert_eq!(b, 59, "every neighbour pair shares hue {hue} to begin with");
            assert!(a * 10 <= b, "hue {hue}: {a} of {b} pairs still share a hue");
            before += b;
            after += a;
            for (x, y) in off.iter().zip(&on) {
                assert!(hue_gap(style_c_in_family(tone_of(x.0).0, tone_of(x.0).1), tone_of(y.0).0) <= 2);
                assert!(!style_c_off_plate(tone_of(y.0).0), "hue {hue} nudged off the plates");
            }
        }
        println!("pairs sharing a hue: {before} before, {after} after");
        assert!(after * 10 <= before);
    }

    /// A building's hue depends only on buildings a few away: where two packs of one street overlap, a lot well
    /// inside both has the same colour in each, wherever either pack's edge falls.
    #[test]
    fn style_on_nudge_is_the_same_across_a_pack_seam() {
        let mut all = street(90, 0, 7);
        all.iter_mut().for_each(|r| r.wall = kind(PLASTER, colour(4, 1)) as i32);
        let (a, b) = (all[0..60].to_vec(), all[30..90].to_vec());
        let (wa, wb, whole) = (walls(&pack(&a), true), walls(&pack(&b), true), walls(&pack(&all), true));
        // Lots 30..60 are in both; each is compared with the whole street, from at least `STYLE_C_ROUNDS` in.
        for i in 30 + STYLE_C_ROUNDS..60 - STYLE_C_ROUNDS {
            assert_eq!(wa[i].0, whole[i].0, "lot {i} in the first pack");
            assert_eq!(wb[i - 30].0, whole[i].0, "lot {i} in the second pack");
        }
        assert!(whole.iter().any(|w| tone_of(w.0).0 != 13), "the street was nudged");
    }

    /// #1103: a wall its photographs measured keeps its hue exactly, even an off-plate one in a street that shares it;
    /// the bake's guesses beside it move round it, and none lands in an off-plate hue.
    #[test]
    fn style_on_measured_walls_keep_their_hue_and_guesses_leave_the_off_plate_hues() {
        for hue in [16u8, 22, 4, 5, 3, 14] {
            let mut rows = street(24, 0, 11);
            for (i, r) in rows.iter_mut().enumerate() {
                r.wall = kind(PLASTER, colour(hue, [0, 1, 7][i % 3])) as i32;
                if i % 2 == 0 {
                    r.trim |= 1 << 16; // measured by photographs
                }
            }
            let on = walls(&pack(&rows), true);
            for (i, (r, w)) in rows.iter().zip(&on).enumerate() {
                let h = tone_of(w.0).0;
                if i % 2 == 0 {
                    assert_eq!(h, hue, "lot {i}: a measured wall keeps hue {hue}");
                } else {
                    assert!(!style_c_off_plate(h), "lot {i}: guessed hue {hue} drawn in the off-plate {h}");
                    assert!(hue_gap(h, style_c_in_family(hue, [0, 1, 7][i % 3])) <= 2, "lot {i}: guessed hue {hue} became {h}");
                }
                assert_eq!(tone_of(w.0).1, if style_c_loud(h) { 2 } else { 3 }, "lot {i}: wall {}", r.wall);
            }
        }
    }

    /// #1103 (CodeRabbit on #1363): a guess that shares its hue with a measured neighbour moves off it whichever of the
    /// two outranks, since the measured wall never moves.
    #[test]
    fn style_on_a_guess_moves_off_a_measured_neighbours_hue_whatever_the_rank() {
        for salt in 0..16u32 {
            for measured in 0..2 {
                let mut rows = street(2, 0, salt);
                rows.iter_mut().for_each(|r| r.wall = kind(PLASTER, colour(3, 0)) as i32);
                rows[measured].trim |= 1 << 16;
                let on = walls(&pack(&rows), true);
                assert_eq!(tone_of(on[measured].0).0, 3, "salt {salt}: the measured wall keeps gold");
                assert_ne!(tone_of(on[1 - measured].0).0, 3, "salt {salt}: the guess beside it moved off gold");
            }
        }
    }

    /// Every kind is its own fixed point under the coarse rule (a cooked pack read again changes nothing), and the rule
    /// never draws a guess off the plates.
    #[test]
    fn style_c_boost_is_a_fixed_point_and_keeps_guesses_on_the_plates() {
        for m in [PLASTER, BRICK, CONCRETE] {
            for c in 0..=255u8 {
                let k = kind(m, c);
                let once = style_c_boost(k);
                assert_eq!(style_c_boost(once), once, "kind {k}");
                if style_c_guessed(k) {
                    assert!(!style_c_off_plate(tone_of(once).0), "guess {c} drawn off the plates");
                }
            }
        }
    }

    /// Greys and a material's own colour do not move and do not count as neighbours that need a different hue.
    #[test]
    fn style_on_nudge_leaves_greys_and_masonry_where_they_are() {
        let mut rows = street(6, 0, 8);
        rows[1].wall = kind(PLASTER, grey(3)) as i32;
        rows[2].wall = kind(PLASTER, grey(3)) as i32;
        rows[3].wall = kind(BRICK, colour(4, 0)) as i32;
        rows[4].wall = kind(PLASTER, OWN) as i32;
        let bytes = pack(&rows);
        let (off, on) = (walls(&bytes, false), walls(&bytes, true));
        for i in 1..5 {
            assert_eq!(on[i], off[i], "lot {i}");
        }
    }

    #[test]
    fn style_on_trim_stays_unless_it_would_match_the_wall() {
        let mut rows = street(3, 0, 6);
        rows[0].wall = kind(PLASTER, colour(2, 1)) as i32;
        rows[0].trim = kind(PLASTER, colour(2, 3)) as i32; // the colour the wall is about to take
        rows[1].wall = kind(PLASTER, colour(2, 1)) as i32;
        rows[1].trim = kind(PLASTER, colour(10, 2)) as i32;
        rows[2].wall = kind(PLASTER, grey(3)) as i32;
        rows[2].trim = kind(PLASTER, WHITE) as i32;
        let got = walls(&pack(&rows), true);
        assert_eq!((got[0].1 >> 8) as u8, WHITE, "trim that would match the wall is lightened");
        assert_eq!((got[1].1 >> 8) as u8, colour(10, 2), "any other trim is kept");
        assert_eq!((got[2].1 >> 8) as u8, WHITE, "a grey wall's trim is kept");
    }

    /// A coarse BAY1 pack (bay/tiles.py) with the wall kind of each sample, over the same flat ground as `pack`.
    fn coarse(kinds: &[Kind]) -> Vec<u8> {
        let (gstep, gw, tstep, tw) = (40i32, 11i32, 20i32, 21i32);
        assert_eq!(kinds.len(), (tw * tw) as usize);
        let mut b = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 1] {
            b.extend(w.to_le_bytes());
        }
        for _ in 0..gw * gw { b.extend(20i16.to_le_bytes()); }
        for _ in 0..tw * tw { b.extend(120i16.to_le_bytes()); }
        b.extend(std::iter::repeat_n(PAVEMENT, (tw * tw) as usize));
        b.extend(std::iter::repeat_n(0u8, (tw * tw) as usize));
        for k in kinds { b.extend(k.to_le_bytes()); }
        b
    }

    /// A building does not change colour as the eye comes near: the wall a fine pack gives it and the wall the coarse
    /// pack (read from BAY1, and cooked to BAYC and read back) gives the same kind are one.
    #[test]
    fn style_on_a_wall_is_the_same_in_the_fine_and_the_coarse_pack() {
        let rows = varied(78, 5);
        let fine = walls(&pack(&rows), true);
        let kinds: Vec<Kind> = (0..21 * 21).map(|i| rows[i % rows.len()].wall as Kind).collect();
        let bytes = coarse(&kinds);
        style(true);
        let raw = read_bay1(&bytes, false).expect("coarse reads").walls;
        let ptr = room(bytes.len());
        // SAFETY: `room(bytes.len())` allocates a contiguous buffer of `bytes.len()` bytes.
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()); }
        let n = cook(false);
        assert!(n > 0, "cooks");
        // SAFETY: `cooked_ptr()` points to `n` bytes produced by `cook`.
        let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), n as usize) }.to_vec();
        let back = read(&cooked).expect("BAYC read").walls;
        style(false);
        let off = read_bay1(&bytes, false).expect("coarse reads off").walls;
        assert_eq!(off, kinds, "style off leaves the coarse walls");
        assert_eq!(raw, back, "a cooked coarse pack agrees with the raw one");
        for (i, w) in raw.iter().enumerate() {
            assert_eq!(*w, fine[i % rows.len()].0, "sample {i}: coarse and fine walls differ");
        }
    }

    #[test]
    fn style_on_cooked_pack_carries_the_same_walls() {
        let bytes = pack(&street(10, 0, 3));
        style(true);
        let raw = read_bay1(&bytes, false).expect("raw").buildings.iter().map(|b| (b.wall, b.trim)).collect::<Vec<_>>();
        let ptr = room(bytes.len());
        // SAFETY: `room(bytes.len())` allocates a contiguous buffer of `bytes.len()` bytes.
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()); }
        let n = cook(false);
        assert!(n > 0, "cooks");
        // SAFETY: `cooked_ptr()` points to `n` bytes produced by `cook`.
        let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), n as usize) }.to_vec();
        style(false);
        let back = read(&cooked).expect("BAYC read").buildings.iter().map(|b| (b.wall, b.trim)).collect::<Vec<_>>();
        assert_eq!(raw, back);
        assert_ne!(raw, walls(&bytes, false), "style on changed the walls");
    }
}

#[cfg(test)]
mod style_c_roofs {
    use super::*;

    /// #1101: under Style C a grey roof takes one of the building's roof tones (several greys and several warm ones,
    /// none pale); hues, own and dark greys are left; and with the style off every tint is drawn as it is.
    #[test]
    fn style_c_roofs_vary_by_building_and_style_off_is_unchanged() {
        style(false);
        for t in 0..=255u8 { assert_eq!(roof_tint(t, || panic!("style off asked for a key")), t, "style off changed roof tint {t}"); }
        style(true);
        let mut seen = std::collections::BTreeSet::new();
        for key in 0..2000u32 {
            let r = roof_tint(3, || key);
            assert_eq!(r, roof_tint(9, || key), "a building's roof takes one tone whatever grey was baked");
            seen.insert(r);
        }
        let greys = seen.iter().filter(|&&c| c < 16).count();
        let warm = seen.iter().filter(|&&c| c >= 16 && (c - 16) / 10 <= 3).count();
        assert!(greys >= 3 && warm >= 4 && greys + warm == seen.len(), "roof tones {seen:?}");
        for (deck, cap) in STYLE_C_ROOFS {
            assert!(deck >= grey(7) && (deck < 16 || !matches!((deck - 16) % 10, 0 | 1 | 2 | 7)), "roof deck {deck} is pale");
            assert!(cap >= grey(7) && (cap < 16 || !matches!((cap - 16) % 10, 0 | 1)), "roof lip {cap} is paper pale");
            assert_ne!(deck, cap, "the lip vanishes into the deck");
        }
        // The pale and dusty cyan and blue tints the aerial gave single columns (picked on the patched roof corners).
        for t in [143u8, 163, 183, 164, 174] { assert!(seen.contains(&roof_tint(t, || 1)), "cool roof tint {t} stayed"); }
        for t in (0..=0u8).chain(12..=15) { assert_eq!(roof_tint(t, || 1), t, "style on changed dark/own roof tint {t}"); }
        // #1159: pale/iridescent aerial tints on pier sheds (cyan, teal, lilac) also take the building's roof tone.
        for t in [colour(13, 8), colour(14, 1), colour(16, 0), colour(20, 0)] {
            assert_eq!(roof_tint(t, || 42), roof_tint(3, || 42), "aerial roof tint {t} did not unify to building roof tone");
        }
        style(false);
    }

    /// #1101: the outer 40 cm of a re-toned deck is the lip; inside it the deck, and style off or a dark tint has none.
    #[test]
    fn style_c_roof_lip_runs_round_the_deck() {
        let b = Building { first: 0, count: 0, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None, storey: 32, module: 30, home: false, special: 0, ground_floor: 0, seed: 7, base: 0, has_surveyed_bays: false, guessed_wall: false, eave_med: 100, low: [0, 0], high: [200, 200] };
        style(false);
        assert_eq!(style_c_deck(183, &b, 0.5, 1), 183);
        style(true);
        let (deck, lip) = style_c_roof(style_c_key(&b));
        for size in [1, 2, 4] { assert_eq!(style_c_deck(183, &b, 0.5, size), lip); }
        assert_eq!(style_c_deck(183, &b, 20.0, 1), deck);
        assert_eq!(style_c_deck(183, &b, 0.5, 8), deck, "a coarse box has no lip");
        assert_eq!(style_c_deck(14, &b, 0.5, 1), 14, "a dark roof is left");
        style(false);
    }

    /// #1159: Style C foliage remaps pale mint (`t2`) and muddy dusty (`t8`/`t9`) aerial leaves into rich saturated greens
    /// (`hue 6..=8`, `tone 5 | 6`) and lifts `GRASS` lawns off muted `OWN`; style off leaves every tint untouched.
    #[test]
    fn style_c_foliage_saturates_and_style_off_is_unchanged() {
        style(false);
        for t in 0..=255u8 {
            assert_eq!(foliage_tint(t, false), t, "style off changed upper foliage tint {t}");
            assert_eq!(foliage_tint(t, true), t, "style off changed lower foliage tint {t}");
            assert_eq!(grass_tint(t), t, "style off changed grass tint {t}");
        }
        style(true);
        assert_eq!(grass_tint(OWN), colour(6, 5));
        for &(raw, lower, want_hue, want_tone) in &[
            (colour(9, 2), false, 7, 5),  // pastel mint -> rich kelly leaf
            (colour(10, 8), false, 7, 5), // dusty teal -> rich kelly leaf
            (colour(10, 9), true, 7, 6),  // dusty dark lower crown -> deep forest
            (colour(4, 8), false, 6, 5),  // muddy olive -> warm leaf green
            (colour(7, 8), false, 7, 5),  // dusty kelly -> rich kelly
            (colour(7, 6), false, 7, 6),  // dark leaf stays deep
        ] {
            let got = foliage_tint(raw, lower);
            assert_eq!(got, colour(want_hue, want_tone), "foliage_tint({raw}, {lower})");
        }
        style(false);
    }

    /// #1101: only the top course of a paper-white roofline changes; coloured trim, the courses under it and the style
    /// off are left.
    #[test]
    fn style_c_cap_takes_the_paper_white_top_course_only() {
        let b = Building { first: 0, count: 0, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None, storey: 32, module: 30, home: false, special: 0, ground_floor: 0, seed: 7, base: 0, has_surveyed_bays: false, guessed_wall: false, eave_med: 100, low: [0, 0], high: [200, 200] };
        let white = kind(PLASTER, WHITE);
        style(false);
        assert_eq!(style_c_cap(white, &b, 0, 1), white);
        style(true);
        for dy in [0, 1] {
            let k = style_c_cap(white, &b, dy, 1);
            assert!(k != white && material(k) == PLASTER, "cap at dy={dy} stayed paper white");
        }
        assert_eq!(style_c_cap(white, &b, -1, 1), white, "the course under the cap is the wall's");
        assert_ne!(style_c_cap(white, &b, -1, 2), white, "a 20 cm cell at dy=-1 is the top course");
        let red = kind(PLASTER, colour(0, 4));
        assert_eq!(style_c_cap(red, &b, 0, 1), red, "coloured trim is left");
        style(false);
    }

    /// #1108: noisy flat roofs (both axis-aligned and 45°-rotated) snap to one single interior height
    /// with a crisp 1-cell parapet ring on the outline and one uniform median aerial roof colour (with
    /// Style C `roof_tint` still layering cleanly on top).
    #[test]
    fn fitted_flat_roof_snaps_to_single_height_with_crisp_parapet_and_uniform_tint() {
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 2, 8, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        let mut tint = vec![grey(5); (tw * tw) as usize];

        // Bldg 0: axis-aligned 12 m x 10 m flat roof at ~240 with drainage tilt, ±2 cell lidar noise,
        // scalloped perimeter parapet, and mottled aerial greys.
        for j in 6..26 {
            for i in 4..28 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                let noise = (((i * 7 + j * 13) % 5) - 2) as i16;
                let tilt = ((i - 16) / 6) as i16;
                let on_edge = i == 4 || i == 27 || j == 6 || j == 25;
                top[k] = if on_edge { 246 + (i % 3) as i16 - 1 } else { 240 + noise + tilt };
                tint[k] = grey((4 + ((i + j) % 5)) as u8);
            }
        }
        // Bldg 1: 45-degree rotated square centered at (230, 160), half-diagonal 50, flat at ~320 with ±2 noise.
        for j in 0..tw {
            for i in 0..tw {
                let cx = i * tstep + 2;
                let cz = j * tstep + 2;
                if (cx - 230).abs() + (cz - 160).abs() <= 50 {
                    let k = (j * tw + i) as usize;
                    cls[k] = BUILT | PAVEMENT;
                    let noise = (((i * 11 + j * 3) % 5) - 2) as i16;
                    top[k] = 320 + noise;
                    tint[k] = grey((6 + ((i * 3 + j) % 4)) as u8);
                }
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(&tint);
        let bstyle = 32 | (30 << 8);
        for (first, base) in [(0i32, 100i32), (4, 100)] {
            for v in [first, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, WHITE) as i32, bstyle, base] {
                bytes.extend(v.to_le_bytes());
            }
        }
        for [x, z, l] in [
            // Bldg 0: x=20..140, z=30..130
            [20i32, 130, 3], [20, 30, 1], [140, 30, 1], [140, 130, 4 | 1],
            // Bldg 1: 45° diamond around (230, 160)
            [230, 110, 3], [280, 160, 1], [230, 210, 1], [180, 160, 4 | 1],
        ] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }

        clear();
        roofs(true);
        style(false);
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
        assert_eq!(roof_kind(0, 0), 1, "bldg 0 must fit as Flat");
        assert_eq!(roof_kind(0, 1), 1, "rotated bldg 1 must fit as Flat");
        assert_eq!(roof_parapet(0, 0), footing(20, 80).0 - footing(21, 80).0, "reported rim matches the drawn one");
        assert_eq!(roof_parapet(0, 2), -1, "no such building");

        // 1. Interior flat facet of Bldg 0 is literally ONE height (zero terraced contours) and ONE tint.
        let mut deck_heights = std::collections::BTreeSet::new();
        let mut deck_kinds = std::collections::BTreeSet::new();
        for z in 32..128 {
            for x in 22..138 {
                let h = footing(x, z).0 - 1;
                deck_heights.insert(h);
                if x % 5 == 0 && z % 5 == 0 {
                    deck_kinds.insert(kind_single(x, h, z));
                }
            }
        }
        assert_eq!(deck_heights.len(), 1, "flat deck must have 1 distinct height, got {deck_heights:?}");
        let deck_h = *deck_heights.iter().next().unwrap();
        assert!((deck_h - 240).abs() <= 1, "flat deck height {deck_h} strayed from 240");
        assert_eq!(deck_kinds.len(), 1, "flat roof must take one uniform median tint, got {deck_kinds:?}");
        assert_eq!(material(*deck_kinds.iter().next().unwrap()), ROOFING);

        // 2. Parapet ring sits strictly on the 1-cell outline (x=20, x=139, z=30, z=129) at one fixed height,
        //    and drops immediately back to `deck_h` at 2 cells inward (x=21, x=138, z=31, z=128).
        let parapet_h = footing(20, 80).0 - 1;
        assert!(parapet_h >= deck_h + 3 && parapet_h <= deck_h + 10, "parapet {parapet_h} vs deck {deck_h}");
        for z in 30..130 {
            assert_eq!(footing(20, z).0 - 1, parapet_h, "west parapet at z={z}");
            assert_eq!(footing(139, z).0 - 1, parapet_h, "east parapet at z={z}");
        }
        for x in 20..140 {
            assert_eq!(footing(x, 30).0 - 1, parapet_h, "north parapet at x={x}");
            assert_eq!(footing(x, 129).0 - 1, parapet_h, "south parapet at x={x}");
        }
        assert_eq!(footing(21, 80).0 - 1, deck_h, "parapet must not stray 2 cells inward");

        // 3. 45-degree rotated Bldg 1 also has a single flat interior height + crisp diagonal parapet.
        let mut rot_deck = std::collections::BTreeSet::new();
        for z in 125i32..195 {
            for x in 195i32..265 {
                if (x - 230).abs() + (z - 160).abs() <= 44 {
                    rot_deck.insert(footing(x, z).0 - 1);
                }
            }
        }
        assert_eq!(rot_deck.len(), 1, "rotated flat roof must have 1 interior height, got {rot_deck:?}");
        let rot_h = *rot_deck.iter().next().unwrap();
        // Diagonal parapet along NE edge (x - 230) + (160 - z) = 49 (probe.far ~= 0.71 <= 1.0).
        let rot_rim = footing(255, 136).0 - 1;
        assert_eq!(rot_rim, rot_h + 4, "45-degree parapet must follow diagonal outline cleanly");

        // 4. Style C `roof_tint` still applies on top of fitted roofs.
        let off_kind = kind_single(80, deck_h, 80);
        style(true);
        let on_kind = kind_single(80, deck_h, 80);
        assert_eq!(material(on_kind), ROOFING);
        assert_eq!(on_kind, kind(ROOFING, roof_tint((off_kind >> 8) as u8, || PACKS.with_borrow(|p| style_c_key(&p[0].buildings[0])))));
        style(false);
        clear();
    }

    /// #1108: noisy Gable, Hip, and Shed roofs fit clean analytical planes without 0.5 m stair-stepping
    /// or lidar spikes, with gable/hip ridges snapped to the outline's long axis.
    #[test]
    fn fitted_pitched_gable_hip_and_shed_roofs_produce_clean_planes_without_jagged_noise() {
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 3, 12, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];

        // Bldg 0 (Gable, long axis along z=20..140, short axis x=20..100, ridge at x=60, eave 180 -> ridge 204):
        for j in 4..28 {
            for i in 4..20 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                let wx = (i * tstep + 2) as f32 + 0.5;
                let ideal = 204.0 - 0.6 * (wx - 60.0).abs();
                let noise = (((i * 5 + j * 9) % 5) - 2) as f32;
                top[k] = (ideal + noise).round() as i16;
            }
        }
        // Bldg 1 (Hip, long axis x=140..280 (hu=70), short axis z=20..100 (hv=40), eave 190 -> ridge 218):
        for j in 4..20 {
            for i in 28..56 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                let wx = (i * tstep + 2) as f32 + 0.5;
                let wz = (j * tstep + 2) as f32 + 0.5;
                let tv = (wz - 60.0).abs() / 40.0;
                let tu = ((wx - 210.0).abs() - 30.0).max(0.0) / 40.0;
                let ideal = 218.0 - 28.0 * tv.max(tu);
                let noise = (((i * 3 + j * 11) % 3) - 1) as f32;
                top[k] = (ideal + noise).round() as i16;
            }
        }
        // Bldg 2 (Shed, x=140..260, z=160..240, pure slope along x rising from 200 to 236):
        for j in 32..48 {
            for i in 28..52 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                let wx = (i * tstep + 2) as f32 + 0.5;
                let ideal = 200.0 + 0.3 * (wx - 140.0);
                let noise = (((i * 7 + j * 5) % 3) - 1) as f32;
                top[k] = (ideal + noise).round() as i16;
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![colour(2, 6); (tw * tw) as usize]);
        let bstyle = 32 | (30 << 8) | (1 << 16);
        for (first, base) in [(0i32, 100i32), (4, 100), (8, 100)] {
            for v in [first, 4, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, bstyle, base] {
                bytes.extend(v.to_le_bytes());
            }
        }
        for [x, z, l] in [
            [20i32, 140, 3], [20, 20, 1], [100, 20, 1], [100, 140, 4 | 1],
            [140, 100, 3], [140, 20, 1], [280, 20, 1], [280, 100, 4 | 1],
            [140, 240, 3], [140, 160, 1], [260, 160, 1], [260, 240, 4 | 1],
        ] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }

        clear();
        roofs(true);
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        assert_eq!(roof_kind(0, 0), 3, "bldg 0 must fit as Gable");
        assert_eq!(roof_kind(0, 1), 4, "bldg 1 must fit as Hip");
        assert_eq!(roof_kind(0, 2), 2, "bldg 2 must fit as Shed");

        // Gable cross-section at z=80 rises monotonically to ridge x=60 and descends smoothly with step <= 1 cell!
        let mut prev = footing(22, 80).0 - 1;
        for x in 23..=59 {
            let cur = footing(x, 80).0 - 1;
            assert!(cur >= prev && cur - prev <= 1, "gable noise/step at x={x}: {prev} -> {cur}");
            prev = cur;
        }
        assert!(prev >= 200, "gable ridge height {prev} too low");
        // Ridge along z (long axis) stays perfectly level!
        let ridge_h = footing(60, 40).0 - 1;
        for z in 40..120 {
            assert_eq!(footing(60, z).0 - 1, ridge_h, "gable ridge wavered along long axis at z={z}");
        }

        // Hip slopes smoothly along both u (ends) and v (sides) with zero jitter.
        let mut prev_h = footing(142, 60).0 - 1;
        for x in 143..=180 {
            let cur = footing(x, 60).0 - 1;
            assert!(cur >= prev_h && cur - prev_h <= 1, "hip end slope jitter at x={x}: {prev_h} -> {cur}");
            prev_h = cur;
        }
        assert!(prev_h >= 214, "hip ridge height {prev_h} too low");

        // Shed slopes monotonically along x and stays perfectly flat along z (snapped to principal axis).
        let mut prev_s = footing(142, 200).0 - 1;
        for x in 143..=258 {
            let cur = footing(x, 200).0 - 1;
            assert!(cur >= prev_s && cur - prev_s <= 1, "shed slope jitter at x={x}: {prev_s} -> {cur}");
            prev_s = cur;
        }
        let s_mid = footing(200, 170).0 - 1;
        for z in 170..230 {
            assert_eq!(footing(200, z).0 - 1, s_mid, "shed cross-axis wavered at z={z}");
        }
        clear();
    }

    /// A one-roof `BAY1` pack for the fitter: a 16 m square building (x, z = 20..180, base 100) on a lot at
    /// `ground` cells, its roof samples `tstep` apart and `roof(i, j)` high.
    fn one_roof_pack(ground: i16, tstep: i32, roof: impl Fn(i32, i32) -> i16) -> Vec<u8> {
        let (gw, gstep, tw) = (33i32, 10i32, 320 / tstep);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(ground.to_le_bytes()); }
        let built = |i: i32, j: i32| [i, j].iter().all(|&n| (20..180).contains(&(n * tstep + tstep / 2)));
        for j in 0..tw {
            for i in 0..tw {
                bytes.extend(if built(i, j) { roof(i, j) } else { NONE }.to_le_bytes());
            }
        }
        for j in 0..tw {
            for i in 0..tw {
                bytes.push(if built(i, j) { BUILT | PAVEMENT } else { PAVEMENT });
            }
        }
        bytes.extend(vec![grey(8); (tw * tw) as usize]);
        for v in [0, 4, kind(CONCRETE, grey(5)) as i32, kind(PLASTER, WHITE) as i32, 35 | (32 << 8), 100] {
            bytes.extend(v.to_le_bytes());
        }
        for [x, z, l] in [[20i32, 180, 3], [20, 20, 1], [180, 20, 1], [180, 180, 4 | 1]] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }
        bytes
    }

    fn load_pack(bytes: &[u8]) {
        clear();
        roofs(true);
        style(false);
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);
    }

    /// #1108: rendering lifts every roof to `ground + 22`, so a flat deck under that on a lot up to 0.6 m over
    /// the building's base must not be fitted.
    #[test]
    fn fitted_flat_roof_never_needs_the_ground_clearance_lift() {
        load_pack(&one_roof_pack(106, 5, |_, _| 122));
        assert_eq!(roof_kind(0, 0), 0, "a deck at 122 over ground at 106 would be drawn at 128");
        load_pack(&one_roof_pack(106, 5, |_, _| 128));
        assert_eq!(roof_kind(0, 0), 1, "a deck at 128 clears the same lot");
        assert_eq!(footing(100, 100).0 - 1, 128);
        load_pack(&one_roof_pack(100, 5, |_, _| 122));
        assert_eq!(roof_kind(0, 0), 1, "a deck at 122 clears a lot at the base");
        assert_eq!(footing(100, 100).0 - 1, 122);
        clear();
    }

    /// #1108: a rooftop box qualifies by its size in metres, so at 1 m sample spacing four samples are enough.
    #[test]
    fn fitted_rooftop_box_qualifies_by_size_at_one_metre_spacing() {
        load_pack(&one_roof_pack(100, 10, |i, j| if (6..8).contains(&i) && (6..8).contains(&j) { 316 } else { 300 }));
        assert_eq!(roof_kind(0, 0), 1, "the roof must fit as Flat");
        assert_eq!(roof_boxes_count(0), 1, "a 2 m square, 1.6 m tall box must be kept");
        assert_eq!(footing(70, 70).0 - 1, 316);
        clear();
    }

    /// #1108: clean rooftop boxes (>= 1.0 m tall and >= 1.5 x 1.5 m) stay well-formed while smaller
    /// clutter (< 1.5 x 1.5 m or < 1.0 m) is dropped; high-residual roofs fall back cleanly; and
    /// `BAYC` pre-cooking preserves fitted roofs and boxes bit-for-bit.
    #[test]
    fn fitted_rooftop_boxes_fallback_and_bayc_roundtrip() {
        let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
        let mut bytes = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 2, 8, 0, 0] {
            bytes.extend(v.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
        let mut top = vec![NONE; (tw * tw) as usize];
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];

        // Bldg 0: 16 m x 16 m flat commercial roof at 300 (x=20..180, z=20..180, i=4..36, j=4..36):
        // - Kept penthouse box: 2.5 m x 2.5 m (i=10..15, j=10..15) at 322 (+2.2 m) with ±1 noise.
        // - Dropped small vent: 1.0 m x 1.0 m (i=24..26, j=10..12) at 315 (+1.5 m, too narrow).
        // - Dropped low skylight: 2.0 m x 2.0 m (i=24..28, j=22..26) at 306 (+0.6 m, too short).
        for j in 4..36 {
            for i in 4..36 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                top[k] = if (10..15).contains(&i) && (10..15).contains(&j) {
                    322 + ((i + j) % 3 - 1) as i16
                } else if (24..26).contains(&i) && (10..12).contains(&j) {
                    315
                } else if (24..28).contains(&i) && (22..26).contains(&j) {
                    306
                } else {
                    300 + ((i * 3 + j) % 3 - 1) as i16
                };
            }
        }
        // Bldg 1: irregular multi-level turret/mansard complex (x=200..300, z=20..120, i=40..60, j=4..24)
        // with three distinct terraces (240 / 310 / 390) -> must fall back to `Scan`!
        for j in 4..24 {
            for i in 40..60 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                top[k] = if i < 47 { 240 } else if i < 54 { 310 } else { 390 };
            }
        }
        for t in top { bytes.extend(t.to_le_bytes()); }
        bytes.extend(&cls);
        bytes.extend(vec![grey(8); (tw * tw) as usize]);
        let bstyle = 35 | (32 << 8);
        for (first, base) in [(0i32, 100i32), (4, 100)] {
            for v in [first, 4, kind(CONCRETE, grey(5)) as i32, kind(PLASTER, WHITE) as i32, bstyle, base] {
                bytes.extend(v.to_le_bytes());
            }
        }
        for [x, z, l] in [
            [20i32, 180, 3], [20, 20, 1], [180, 20, 1], [180, 180, 4 | 1],
            [200, 120, 3], [200, 20, 1], [300, 20, 1], [300, 120, 4 | 1],
        ] {
            for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
        }

        clear();
        roofs(true);
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert_eq!(load(), 1);

        assert_eq!(roof_kind(0, 0), 1, "bldg 0 must fit as Flat");
        assert_eq!(roof_boxes_count(0), 1, "exactly 1 large penthouse box must be kept");
        assert_eq!(roof_kind(0, 1), 0, "multi-tier irregular bldg 1 must fall back to Scan");

        // Kept penthouse box is uniformly flat at ~322 with crisp wall sides (CONCRETE), not shingles!
        let mut box_heights = std::collections::BTreeSet::new();
        for z in 52..73 {
            for x in 52..73 {
                box_heights.insert(footing(x, z).0 - 1);
            }
        }
        assert_eq!(box_heights.len(), 1, "rooftop penthouse box top must be 1 clean height, got {box_heights:?}");
        let bh = *box_heights.iter().next().unwrap();
        assert!((bh - 322).abs() <= 1, "penthouse box height {bh} expected ~322");
        assert_eq!(material(kind_single(55, 310, 55)), CONCRETE, "penthouse vertical side wall must stay building wall material");

        // Small vent (1.0 x 1.0 m at x=125, z=55) and low skylight (+0.6 m at x=130, z=120) are dropped to flat deck (300).
        let deck_h = footing(100, 100).0 - 1;
        assert_eq!(footing(125, 55).0 - 1, deck_h, "small < 1.5 m vent must be dropped");
        assert_eq!(footing(130, 120).0 - 1, deck_h, "low < 1.0 m skylight must be dropped");

        // Fallback Bldg 1 preserves all three terrace levels untouched.
        assert_eq!(footing(215, 70).0 - 1, 240);
        assert_eq!(footing(252, 70).0 - 1, 310);
        assert_eq!(footing(285, 70).0 - 1, 390);

        // BAYC pre-cook round-trip preserves FittedRoof + RoofBox identically!
        let at_c = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at_c, bytes.len()) };
        let clen = cook(false);
        assert!(clen > 128, "cook must succeed");
        let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), clen as usize) }.to_vec();
        clear();
        let at2 = room(cooked.len());
        unsafe { std::ptr::copy_nonoverlapping(cooked.as_ptr(), at2, cooked.len()) };
        assert_eq!(load(), 1);
        assert_eq!(roof_kind(0, 0), 1);
        assert_eq!(roof_boxes_count(0), 1);
        assert_eq!(roof_kind(0, 1), 0);
        assert_eq!(footing(60, 60).0 - 1, bh);
        assert_eq!(footing(20, 100).0 - 1, deck_h + 4);
        assert_eq!(footing(125, 55).0 - 1, deck_h);

        // `bay_roofs(0)` disables fitting cleanly.
        clear();
        roofs(false);
        let at3 = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at3, bytes.len()) };
        assert_eq!(load(), 1);
        assert_eq!(roof_kind(0, 0), 0, "roofs(false) must leave all buildings in Scan mode");
        assert_eq!(roof_boxes_count(0), 0);
        roofs(true);
        clear();
    }
}

#[cfg(test)]
mod style_c_census {
    use super::*;

    /// How a real pack's walls split under Style C (#1057): `VW_STYLE_C_TILES=<dir of .bay> cargo test --lib
    /// style_c_census -- --ignored --nocapture`. Prints buildings, ruled (repainted), and side-by-side ruled pairs
    /// sharing a hue.
    #[test]
    #[ignore]
    fn census() {
        let Ok(dir) = std::env::var("VW_STYLE_C_TILES") else { return };
        let (mut all, mut ruled, mut homes) = (0usize, 0usize, 0usize);
        // Plaster walls by the colour byte they start as: [colour 0, grey, hue], all and those Style C changes; and
        // the tones of the hued ones it changes.
        let (mut plaster, mut changed, mut tones) = ([0usize; 3], [0usize; 3], [0usize; 10]);
        // Plaster walls' hues off and on (#1103), and how many of them are off the plates.
        let (mut hues_off, mut hues_on, mut off_plate) = ([0usize; 24], [0usize; 24], [0usize; 2]);
        // Walls in the bake's guessed signature, and those the nudge took off their family hue (which the far, keyed to
        // the guess alone, cannot follow: page/far.ts `farStyleCWall`).
        let (mut signature, mut nudged) = (0usize, 0usize);
        // The densest 40 tiles: where the streets are.
        let mut files: Vec<_> = std::fs::read_dir(dir).expect("dir").flatten().map(|e| (e.metadata().map_or(0, |m| m.len()), e.path())).collect();
        files.sort();
        let (mut raw, mut other) = (0, 0);
        for (_, path) in files.iter().rev().take(40) {
            let bytes = std::fs::read(path).expect("read");
            if bytes.get(..4) == Some(b"BAY1".as_slice()) { raw += 1 } else { other += 1 }
            style(false);
            let Some(off) = read_bay1(&bytes, false) else { continue };
            style(true);
            let on = read_bay1(&bytes, false).expect("reads on");
            style(false);
            for (a, b) in off.buildings.iter().zip(&on.buildings) {
                all += 1;
                if a.wall != b.wall { ruled += 1; homes += usize::from(b.home); }
                if material(a.wall) == PLASTER {
                    let c = (a.wall >> 8) as u8;
                    let class = if c == 0 { 0 } else if c < 16 { 1 } else { 2 };
                    plaster[class] += 1;
                    if a.wall != b.wall {
                        changed[class] += 1;
                        if class == 2 { tones[((c - 16) % 10) as usize] += 1; }
                    }
                    if style_c_guessed(a.wall) {
                        signature += 1;
                        let (own, tone, now) = (((a.wall >> 8) as u8 - 16) / 10, ((a.wall >> 8) as u8 - 16) % 10, (b.wall >> 8) as u8);
                        nudged += usize::from(now >= 16 && (now - 16) / 10 != own && (now - 16) / 10 != style_c_in_family(own, tone));
                    }
                    for (k, hues, at) in [(a.wall, &mut hues_off, 0), (b.wall, &mut hues_on, 1)] {
                        let c = (k >> 8) as u8;
                        if material(k) == PLASTER && c >= 16 {
                            hues[((c - 16) / 10) as usize] += 1;
                            off_plate[at] += usize::from(style_c_off_plate((c - 16) / 10));
                        }
                    }
                }
            }
        }
        println!("tiles raw {raw}, other {other}");
        println!("plaster walls [own, grey, hue] {plaster:?}; changed {changed:?}; changed hued by tone {tones:?}");
        println!("buildings {all}, repainted {ruled} ({:.0}%), homes among them {homes}", 100.0 * ruled as f64 / all.max(1) as f64);
        println!("hued plaster by hue, off {hues_off:?}\n                     on  {hues_on:?}; off the plates: off {}, on {}", off_plate[0], off_plate[1]);
        println!("guessed-signature plaster walls {signature}, nudged off their family hue {nudged}");
        let hued: usize = hues_on.iter().sum();
        let (top, most) = hues_on.iter().enumerate().max_by_key(|(_, n)| **n).map_or((0, 0), |(h, n)| (h, *n));
        println!("Style C hue shares of {hued} hued plaster walls: gold (3) {:.1}%, most {top} {:.1}%", 100.0 * hues_on[3] as f64 / hued.max(1) as f64, 100.0 * most as f64 / hued.max(1) as f64);
    }
    /// Roof tint bytes over built samples of the densest packs (#1101): `VW_STYLE_C_TILES=<dir> cargo test --lib
    /// style_c_census::roofs -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn roofs() {
        let Ok(dir) = std::env::var("VW_STYLE_C_TILES") else { return };
        let mut files: Vec<_> = std::fs::read_dir(dir).expect("dir").flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "bay"))
            .map(|e| (e.metadata().map_or(0, |m| m.len()), e.path())).collect();
        files.sort();
        let mut hist = std::collections::BTreeMap::<u8, usize>::new();
        let mut n = 0usize;
        for (_, path) in files.iter().rev().take(40) {
            let bytes = std::fs::read(path).expect("read");
            let Some(p) = read_bay1(&bytes, false) else { println!("unread {}", path.display()); continue };
            for j in 0..p.tw {
                for i in 0..p.tw {
                    let (x, z) = (p.tx0 + i * p.tstep + p.tstep / 2, p.tz0 + j * p.tstep + p.tstep / 2);
                    if !matches!(p.building_idx(x, z), Some((_, probe)) if probe.inside) { continue }
                    *hist.entry(p.tint[(j * p.tw + i) as usize]).or_default() += 1;
                    n += 1;
                }
            }
        }
        let mut v: Vec<_> = hist.into_iter().collect();
        v.sort_by(|a, b| b.1.cmp(&a.1));
        println!("built samples {n}");
        for (t, k) in v.iter().take(30) { println!("tint {t:3}: {k:8} ({:.1}%)", 100.0 * *k as f64 / n as f64); }
    }
    /// Tall buildings' wall kinds over every pack (#1101): `VW_STYLE_C_TILES=<dir> cargo test --lib
    /// style_c_census::towers -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn towers() {
        let Ok(dir) = std::env::var("VW_STYLE_C_TILES") else { return };
        let mut hist = std::collections::BTreeMap::<(u8, u8), usize>::new();
        let mut n = 0usize;
        for e in std::fs::read_dir(dir).expect("dir").flatten() {
            if !e.path().extension().is_some_and(|x| x == "bay") { continue }
            let bytes = std::fs::read(e.path()).expect("read");
            let Some(p) = read_bay1(&bytes, false) else { continue };
            for b in &p.buildings {
                if b.eave_med - b.base < 400 { continue }
                *hist.entry((material(b.wall), (b.wall >> 8) as u8)).or_default() += 1;
                n += 1;
            }
        }
        let mut v: Vec<_> = hist.into_iter().collect();
        v.sort_by(|a, b| b.1.cmp(&a.1));
        println!("towers over 40 m {n}");
        for ((m, c), k) in v.iter().take(25) { println!("material {m:2} colour {c:3}: {k:5}"); }
    }
}
