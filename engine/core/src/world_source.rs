//! Place-agnostic `VoxelWorldSource` contract, Place-local `(0, 0, 0)` origin frame,
//! and native `brickmap-v1` (`BRK1` / `BMD1`) sector store (#1505).
//!
//! Unifies every voxel world provider behind one place-agnostic interface with zero
//! San Francisco-specific rules, coordinates, or branches:
//! - [`WorldSourceKind::ProceduralTown`] — deterministic generated town (`city.rs`)
//! - [`WorldSourceKind::Podium`] — flat studio turntable podium (`podium.rs`)
//! - [`WorldSourceKind::StreamedPacks`] — streamed `BAY1`/`BAYC` + `brickmap-v1` (`BRK1`/`BMD1`)
//!   packs + streamed `LND1` landmarks + streamed `TUN1` tunnels + streamed `WRL1` rules.
//!
//! ## Local `(0, 0, 0)` origin & long-corridor precision
//! Every Place anchors its local voxel space around `(0, 0, 0)` via [`PlaceOriginFrame`], removing
//! global UTM-scale baseline offsets while preserving camera-relative GPU coordinates and
//! floating-origin physics (`bodies::Origin`) across 80 km+ corridors.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use crate::bay::EditBoundary;
use crate::brickmap::{BrickmapSector, SECTOR_SIDE};
use crate::scratch::Scratch;
use crate::tree::{Kind, SIDE};

/// Active voxel world source mode (zero place-specific variants).
#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorldSourceKind {
    ProceduralTown = 0,
    Podium = 1,
    StreamedPacks = 2,
}

/// Capability bitflags advertised by a [`VoxelWorldSource`] implementation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WorldSourceCaps(pub u32);

impl WorldSourceCaps {
    pub const BAY_PACKS: u32 = 1 << 0;
    pub const BRICKMAP_V1: u32 = 1 << 1;
    pub const BMD1_DELTA: u32 = 1 << 2;
    pub const LANDMARKS_LND1: u32 = 1 << 3;
    pub const TUNNELS_TUN1: u32 = 1 << 4;
    pub const RULES_WRL1: u32 = 1 << 5;
    pub const PLACE_LOCAL_ORIGIN: u32 = 1 << 6;

    pub const ALL_STREAMED: Self = Self(
        Self::BAY_PACKS
            | Self::BRICKMAP_V1
            | Self::BMD1_DELTA
            | Self::LANDMARKS_LND1
            | Self::TUNNELS_TUN1
            | Self::RULES_WRL1
            | Self::PLACE_LOCAL_ORIGIN,
    );
}

/// Place-local `(0, 0, 0)` voxel origin anchor relative to legacy geo-projected pack coordinates.
///
/// When `origin_cells == [0, 0, 0]` (default), local coordinates equal pack coordinates.
/// When a Place sets `origin_cells = [ox, oy, oz]` (for example subtracting a UTM baseline),
/// local `(0, 0, 0)` maps to pack cell `(ox, oy, oz)`, keeping all engine coordinates near zero
/// while preserving camera-relative GPU rendering and floating-origin physics over long corridors.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PlaceOriginFrame {
    pub origin_cells: [i32; 3],
}

impl PlaceOriginFrame {
    pub const ZERO: Self = Self { origin_cells: [0, 0, 0] };

    #[inline]
    pub const fn is_zero(self) -> bool {
        self.origin_cells[0] == 0 && self.origin_cells[1] == 0 && self.origin_cells[2] == 0
    }

    /// Converts Place-local `(x, y, z)` cells to legacy pack coordinates.
    #[inline]
    pub const fn local_to_pack(self, x: i32, y: i32, z: i32) -> [i32; 3] {
        [
            x.saturating_add(self.origin_cells[0]),
            y.saturating_add(self.origin_cells[1]),
            z.saturating_add(self.origin_cells[2]),
        ]
    }

    /// Converts legacy pack coordinates to Place-local `(x, y, z)` cells.
    #[inline]
    pub const fn pack_to_local(self, px: i32, py: i32, pz: i32) -> [i32; 3] {
        [
            px.saturating_sub(self.origin_cells[0]),
            py.saturating_sub(self.origin_cells[1]),
            pz.saturating_sub(self.origin_cells[2]),
        ]
    }
}

/// Unified place-agnostic contract implemented by every voxel world backend in `engine/core`.
pub trait VoxelWorldSource {
    fn kind(&self) -> WorldSourceKind;
    fn caps(&self) -> WorldSourceCaps;
    fn origin(&self) -> PlaceOriginFrame;
    fn ground(&self, x: i32, z: i32) -> i32;
    fn footing(&self, x: i32, z: i32) -> (i32, bool, i32);
    fn top(&self, x: i32, z: i32) -> Kind;
    fn surface4(&self, x: i32, z: i32) -> i32;
    fn span(&self, sx: i32, sz: i32, lod: u32) -> (i32, i32);
    fn make_sector(&self, s: &mut Scratch);
    fn make_sector_base(&self, s: &mut Scratch);
    fn apply_sector_fine(&self, s: &mut Scratch, boundary: Option<&EditBoundary>);
    fn kind_single(&self, x: i32, y: i32, z: i32) -> Kind;
    fn solid_single(&self, x: i32, y: i32, z: i32) -> bool;
    fn bridge_y(&self, x: i32, z: i32, layer: i32) -> i32;
    fn tunnel_y(&self, x: i32, z: i32) -> i32;
    fn generation(&self) -> u32;
}

// ── Thread-local Place origin & native `brickmap-v1` (`BRK1`) sector store ──

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SectorKey {
    pub sx: i32,
    pub sy: i32,
    pub sz: i32,
    pub lod: u32,
}

#[derive(Default)]
struct BrickmapStore {
    sectors: HashMap<SectorKey, BrickmapSector>,
    /// Per `(sx, sz, lod)` vertical sector span `(min_sy, max_sy)` for O(1) `span()`.
    col_spans: HashMap<(i32, i32, u32), (i32, i32)>,
}

impl BrickmapStore {
    fn rebuild_col_span(&mut self, sx: i32, sz: i32, lod: u32) {
        let mut range: Option<(i32, i32)> = None;
        for k in self.sectors.keys() {
            if k.sx == sx && k.sz == sz && k.lod == lod {
                range = Some(match range {
                    Some((lo, hi)) => (lo.min(k.sy), hi.max(k.sy)),
                    None => (k.sy, k.sy),
                });
            }
        }
        if let Some(r) = range {
            self.col_spans.insert((sx, sz, lod), r);
        } else {
            self.col_spans.remove(&(sx, sz, lod));
        }
    }

    fn insert(&mut self, sec: BrickmapSector) {
        let key = SectorKey { sx: sec.sx, sy: sec.sy, sz: sec.sz, lod: sec.lod };
        self.sectors.insert(key, sec);
        self.col_spans
            .entry((key.sx, key.sz, key.lod))
            .and_modify(|(lo, hi)| {
                *lo = (*lo).min(key.sy);
                *hi = (*hi).max(key.sy);
            })
            .or_insert((key.sy, key.sy));
    }

    fn remove(&mut self, key: SectorKey) -> bool {
        let existed = self.sectors.remove(&key).is_some();
        if existed {
            self.rebuild_col_span(key.sx, key.sz, key.lod);
        }
        existed
    }

    fn clear(&mut self) {
        self.sectors.clear();
        self.col_spans.clear();
    }

    fn sample_single(&self, x: i32, y: i32, z: i32) -> Option<Kind> {
        let side = SECTOR_SIDE as i32;
        let key = SectorKey {
            sx: x.div_euclid(side),
            sy: y.div_euclid(side),
            sz: z.div_euclid(side),
            lod: 0,
        };
        let sec = self.sectors.get(&key)?;
        let a = sec.sample_attr(
            x.rem_euclid(side) as usize,
            y.rem_euclid(side) as usize,
            z.rem_euclid(side) as usize,
        );
        Some(a.to_kind())
    }

    fn solid_single(&self, x: i32, y: i32, z: i32) -> Option<bool> {
        let side = SECTOR_SIDE as i32;
        let key = SectorKey {
            sx: x.div_euclid(side),
            sy: y.div_euclid(side),
            sz: z.div_euclid(side),
            lod: 0,
        };
        let sec = self.sectors.get(&key)?;
        Some(sec.is_solid(
            x.rem_euclid(side) as usize,
            y.rem_euclid(side) as usize,
            z.rem_euclid(side) as usize,
        ))
    }

    fn highest_in_column(&self, x: i32, z: i32) -> Option<(i32, Kind)> {
        let side = SECTOR_SIDE as i32;
        let sx = x.div_euclid(side);
        let sz = z.div_euclid(side);
        let &(sy_lo, sy_hi) = self.col_spans.get(&(sx, sz, 0))?;
        let lx = x.rem_euclid(side) as usize;
        let lz = z.rem_euclid(side) as usize;
        for sy in (sy_lo..=sy_hi).rev() {
            let Some(sec) = self.sectors.get(&SectorKey { sx, sy, sz, lod: 0 }) else {
                continue;
            };
            for ly in (0..SECTOR_SIDE).rev() {
                let a = sec.sample_attr(lx, ly, lz);
                if !a.is_empty() {
                    return Some((sy * side + ly as i32, a.to_kind()));
                }
            }
        }
        None
    }
}

struct WorldSourceState {
    origin: Cell<PlaceOriginFrame>,
    brickmaps: RefCell<BrickmapStore>,
    generation: Cell<u32>,
}

impl WorldSourceState {
    fn new() -> Self {
        Self {
            origin: Cell::new(PlaceOriginFrame::ZERO),
            brickmaps: RefCell::new(BrickmapStore::default()),
            generation: Cell::new(1),
        }
    }

    fn bump(&self) {
        let n = self.generation.get().wrapping_add(1);
        self.generation.set(if n == 0 { 1 } else { n });
    }
}

thread_local! {
    static SOURCE_STATE: WorldSourceState = WorldSourceState::new();
}

/// Sets the Place-local `(0, 0, 0)` origin anchor (offset subtracted from legacy geo-frame packs).
pub fn set_origin(ox: i32, oy: i32, oz: i32) {
    SOURCE_STATE.with(|s| {
        s.origin.set(PlaceOriginFrame { origin_cells: [ox, oy, oz] });
        s.bump();
    });
    crate::bay::bump_public_gen();
}

#[inline]
pub fn origin() -> PlaceOriginFrame {
    SOURCE_STATE.with(|s| s.origin.get())
}

#[inline]
pub fn has_brickmaps() -> bool {
    SOURCE_STATE.with(|s| !s.brickmaps.borrow().sectors.is_empty())
}

pub fn brickmap_count() -> usize {
    SOURCE_STATE.with(|s| s.brickmaps.borrow().sectors.len())
}

/// Loads a `BRK1` (`brickmap-v1`) binary sector pack into the active `VoxelWorldSource`.
/// Returns total loaded brickmap sectors, or `-1` on invalid bytes.
pub fn load_brickmap(bytes: &[u8]) -> i32 {
    let Some(sec) = BrickmapSector::decode_brk1(bytes) else {
        return -1;
    };
    let n = SOURCE_STATE.with(|s| {
        let mut bm = s.brickmaps.borrow_mut();
        bm.insert(sec);
        s.bump();
        bm.sectors.len() as i32
    });
    crate::bay::bump_public_gen();
    n
}

/// Drops one `brickmap-v1` sector from the store. Returns 1 if removed, 0 if absent.
pub fn drop_brickmap(sx: i32, sy: i32, sz: i32, lod: u32) -> i32 {
    let removed = SOURCE_STATE.with(|s| {
        let ok = s.brickmaps.borrow_mut().remove(SectorKey { sx, sy, sz, lod });
        if ok {
            s.bump();
        }
        ok
    });
    if removed {
        crate::bay::bump_public_gen();
    }
    i32::from(removed)
}

/// Applies a `BMD1` dirty-brick delta packet onto a loaded `brickmap-v1` sector in place.
/// Returns dirty bricks applied, or `-1` if sector is missing or packet is invalid.
pub fn apply_brickmap_bmd1(sx: i32, sy: i32, sz: i32, lod: u32, bytes: &[u8]) -> i32 {
    let res = SOURCE_STATE.with(|s| {
        let mut bm = s.brickmaps.borrow_mut();
        let Some(sec) = bm.sectors.get_mut(&SectorKey { sx, sy, sz, lod }) else {
            return -1;
        };
        match sec.apply_bmd1(bytes) {
            Some(n) => {
                s.bump();
                n as i32
            }
            None => -1,
        }
    });
    if res >= 0 {
        crate::bay::bump_public_gen();
    }
    res
}

/// Clears all loaded `brickmap-v1` sectors and resets Place origin to `(0, 0, 0)`.
pub fn reset() {
    SOURCE_STATE.with(|s| {
        s.origin.set(PlaceOriginFrame::ZERO);
        s.brickmaps.borrow_mut().clear();
        s.bump();
    });
}

/// Clears only loaded `brickmap-v1` sectors (called when switching back to procedural town).
pub fn clear_brickmaps() {
    SOURCE_STATE.with(|s| {
        s.brickmaps.borrow_mut().clear();
        s.bump();
    });
}

/// Returns the active [`WorldSourceKind`] for this thread's Wasm core instance.
#[inline]
pub fn active_kind() -> WorldSourceKind {
    if crate::podium::on() {
        WorldSourceKind::Podium
    } else if crate::bay::on() || has_brickmaps() {
        WorldSourceKind::StreamedPacks
    } else {
        WorldSourceKind::ProceduralTown
    }
}

/// Returns capability bitflags advertised by the currently active [`VoxelWorldSource`].
#[inline]
pub fn active_caps() -> WorldSourceCaps {
    match active_kind() {
        WorldSourceKind::StreamedPacks => WorldSourceCaps::ALL_STREAMED,
        WorldSourceKind::Podium | WorldSourceKind::ProceduralTown => {
            WorldSourceCaps(WorldSourceCaps::PLACE_LOCAL_ORIGIN)
        }
    }
}

/// Returns true if a `BRK1` (`brickmap-v1`) sector is loaded for `s`'s exact `(sx, sy, sz, lod)`
/// and fills `s.cells` from it.
pub fn try_fill_brickmap_sector(s: &mut Scratch) -> bool {
    let side = SIDE as i32;
    let key = SectorKey {
        sx: s.low[0].div_euclid(side),
        sy: s.low[1].div_euclid(side),
        sz: s.low[2].div_euclid(side),
        lod: s.lod,
    };
    SOURCE_STATE.with(|st| {
        let bm = st.brickmaps.borrow();
        let Some(sec) = bm.sectors.get(&key) else {
            return false;
        };
        sec.fill_scratch(s);
        true
    })
}

/// Queries `BRK1` store for `(x, y, z)` kind before falling back to `BAY1`/`BAYC`.
#[inline]
pub fn brickmap_kind_single(x: i32, y: i32, z: i32) -> Option<Kind> {
    SOURCE_STATE.with(|st| st.brickmaps.borrow().sample_single(x, y, z))
}

#[inline]
pub fn brickmap_solid_single(x: i32, y: i32, z: i32) -> Option<bool> {
    SOURCE_STATE.with(|st| st.brickmaps.borrow().solid_single(x, y, z))
}

#[inline]
pub fn brickmap_column_top(x: i32, z: i32) -> Option<(i32, Kind)> {
    SOURCE_STATE.with(|st| st.brickmaps.borrow().highest_in_column(x, z))
}

#[inline]
pub fn brickmap_col_span(sx: i32, sz: i32, lod: u32) -> Option<(i32, i32)> {
    SOURCE_STATE.with(|st| st.brickmaps.borrow().col_spans.get(&(sx, sz, lod)).copied())
}

// ── Concrete VoxelWorldSource implementations ───────────────────────────────

pub struct PodiumSource;
pub struct ProceduralTownSource;
pub struct StreamedPackSource;

impl VoxelWorldSource for PodiumSource {
    fn kind(&self) -> WorldSourceKind { WorldSourceKind::Podium }
    fn caps(&self) -> WorldSourceCaps { WorldSourceCaps(WorldSourceCaps::PLACE_LOCAL_ORIGIN) }
    fn origin(&self) -> PlaceOriginFrame { PlaceOriginFrame::ZERO }
    fn ground(&self, x: i32, z: i32) -> i32 { crate::podium::ground(x, z) }
    fn footing(&self, x: i32, z: i32) -> (i32, bool, i32) { crate::podium::footing(x, z) }
    fn top(&self, x: i32, z: i32) -> Kind { crate::podium::top(x, z) }
    fn surface4(&self, _x: i32, _z: i32) -> i32 { (crate::podium::FLOOR_Y + 1) * 4 }
    fn span(&self, sx: i32, sz: i32, lod: u32) -> (i32, i32) { crate::podium::span(sx, sz, lod) }
    fn make_sector(&self, s: &mut Scratch) { crate::podium::make(s); }
    fn make_sector_base(&self, s: &mut Scratch) { crate::podium::make(s); }
    fn apply_sector_fine(&self, _s: &mut Scratch, _boundary: Option<&EditBoundary>) {}
    fn kind_single(&self, x: i32, y: i32, z: i32) -> Kind {
        if y > crate::podium::FLOOR_Y { 0 } else if y == crate::podium::FLOOR_Y { crate::podium::surface(x, z) } else { crate::kinds::kind(crate::kinds::CONCRETE, crate::kinds::grey(12)) }
    }
    fn solid_single(&self, _x: i32, y: i32, _z: i32) -> bool { y <= crate::podium::FLOOR_Y }
    fn bridge_y(&self, _x: i32, _z: i32, _layer: i32) -> i32 { i32::MIN }
    fn tunnel_y(&self, _x: i32, _z: i32) -> i32 { i32::MIN }
    fn generation(&self) -> u32 { 1 }
}

impl VoxelWorldSource for StreamedPackSource {
    fn kind(&self) -> WorldSourceKind { WorldSourceKind::StreamedPacks }
    fn caps(&self) -> WorldSourceCaps { WorldSourceCaps::ALL_STREAMED }
    fn origin(&self) -> PlaceOriginFrame { origin() }

    fn ground(&self, x: i32, z: i32) -> i32 {
        if let Some((y, _)) = brickmap_column_top(x, z) {
            return y;
        }
        let o = origin();
        if o.is_zero() {
            crate::bay::ground(x, z)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            crate::bay::ground(px, pz).saturating_sub(o.origin_cells[1])
        }
    }

    fn footing(&self, x: i32, z: i32) -> (i32, bool, i32) {
        if let Some((y, k)) = brickmap_column_top(x, z) {
            let mat = crate::kinds::material(k);
            let paved = matches!(mat, crate::kinds::ASPHALT | crate::kinds::CONCRETE | crate::kinds::BRICK);
            let sort = match mat {
                crate::kinds::ASPHALT | crate::kinds::CONCRETE | crate::kinds::BRICK => 3,
                crate::kinds::GRASS | crate::kinds::EARTH => 2,
                crate::kinds::WATER => 1,
                _ => 0,
            };
            return (y + 1, paved, sort);
        }
        let o = origin();
        if o.is_zero() {
            crate::bay::footing(x, z)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            let (fy, paved, sort) = crate::bay::footing(px, pz);
            (fy.saturating_sub(o.origin_cells[1]), paved, sort)
        }
    }

    fn top(&self, x: i32, z: i32) -> Kind {
        if let Some((_, k)) = brickmap_column_top(x, z) {
            return k;
        }
        let o = origin();
        if o.is_zero() {
            crate::bay::top(x, z)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            crate::bay::top(px, pz)
        }
    }

    fn surface4(&self, x: i32, z: i32) -> i32 {
        if let Some((y, _)) = brickmap_column_top(x, z) {
            return (y + 1) * 4;
        }
        let o = origin();
        if o.is_zero() {
            crate::bay::surface4(x, z)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            crate::bay::surface4(px, pz).saturating_sub(o.origin_cells[1].saturating_mul(4))
        }
    }

    fn span(&self, sx: i32, sz: i32, lod: u32) -> (i32, i32) {
        let bm_span = brickmap_col_span(sx, sz, lod);
        if !crate::bay::on() {
            return bm_span.unwrap_or((0, -1));
        }
        let o = origin();
        let (mut lo, mut hi) = if o.is_zero() {
            crate::bay::span(sx, sz, lod)
        } else {
            let size = i64::from((SIDE as i32) << lod);
            let px0 = i64::from(sx) * size + i64::from(o.origin_cells[0]);
            let px1 = px0 + size - 1;
            let pz0 = i64::from(sz) * size + i64::from(o.origin_cells[2]);
            let pz1 = pz0 + size - 1;
            let psx0 = px0.div_euclid(size) as i32;
            let psx1 = px1.div_euclid(size) as i32;
            let psz0 = pz0.div_euclid(size) as i32;
            let psz1 = pz1.div_euclid(size) as i32;
            let (mut blo, mut bhi) = (i32::MAX, i32::MIN);
            for psx in psx0..=psx1 {
                for psz in psz0..=psz1 {
                    let (a, b) = crate::bay::span(psx, psz, lod);
                    if a <= b {
                        blo = blo.min(a);
                        bhi = bhi.max(b);
                    }
                }
            }
            if blo > bhi {
                (0, -1)
            } else {
                let oy = i64::from(o.origin_cells[1]);
                let ly0 = (i64::from(blo) * size - oy).div_euclid(size) as i32;
                let ly1 = ((i64::from(bhi) + 1) * size - 1 - oy).div_euclid(size) as i32;
                (ly0, ly1)
            }
        };
        if let Some((mlo, mhi)) = bm_span {
            lo = lo.min(mlo);
            hi = hi.max(mhi);
        }
        (lo, hi)
    }

    fn make_sector(&self, s: &mut Scratch) {
        if try_fill_brickmap_sector(s) {
            return;
        }
        if crate::bay::on() {
            crate::bay::make(s);
        }
    }

    fn make_sector_base(&self, s: &mut Scratch) {
        if try_fill_brickmap_sector(s) {
            return;
        }
        if crate::bay::on() {
            crate::bay::make_base(s);
        }
    }

    fn apply_sector_fine(&self, s: &mut Scratch, boundary: Option<&EditBoundary>) {
        let side = SIDE as i32;
        let key = SectorKey {
            sx: s.low[0].div_euclid(side),
            sy: s.low[1].div_euclid(side),
            sz: s.low[2].div_euclid(side),
            lod: s.lod,
        };
        let in_bm = SOURCE_STATE.with(|st| st.brickmaps.borrow().sectors.contains_key(&key));
        if !in_bm && crate::bay::on() {
            crate::bay::apply_fine(s, boundary);
        }
    }

    fn kind_single(&self, x: i32, y: i32, z: i32) -> Kind {
        if let Some(k) = brickmap_kind_single(x, y, z) {
            return k;
        }
        if !crate::bay::on() {
            return 0;
        }
        crate::bay::kind_single(x, y, z)
    }

    fn solid_single(&self, x: i32, y: i32, z: i32) -> bool {
        if let Some(s) = brickmap_solid_single(x, y, z) {
            return s;
        }
        if !crate::bay::on() {
            return false;
        }
        crate::bay::solid_single(x, y, z)
    }

    fn bridge_y(&self, x: i32, z: i32, layer: i32) -> i32 {
        let o = origin();
        if o.is_zero() {
            crate::bay::bridge_y(x, z, layer)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            let y = crate::bay::bridge_y(px, pz, layer);
            if y == i32::MIN { y } else { y.saturating_sub(o.origin_cells[1]) }
        }
    }

    fn tunnel_y(&self, x: i32, z: i32) -> i32 {
        let o = origin();
        if o.is_zero() {
            crate::bay::tunnel_y(x, z)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            let y = crate::bay::tunnel_y(px, pz);
            if y == i32::MIN { y } else { y.saturating_sub(o.origin_cells[1]) }
        }
    }

    fn generation(&self) -> u32 {
        crate::bay::pack_gen().wrapping_add(SOURCE_STATE.with(|s| s.generation.get()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brickmap::{Bmd1Record, SurfaceAttr, encode_bmd1};
    use crate::kinds::{ASPHALT, BRICK, kind, grey};
    use crate::tree::at;

    #[test]
    fn world_source_serves_brickmap_v1_and_bmd1_at_local_zero_origin() {
        reset();
        crate::bay::clear();
        let mut attrs = vec![SurfaceAttr::EMPTY; SECTOR_SIDE * SECTOR_SIDE * SECTOR_SIDE];
        let road = SurfaceAttr::from_kind(kind(ASPHALT, grey(9)));
        let wall = SurfaceAttr::from_kind(kind(BRICK, grey(5)));
        for z in 0..8 {
            for x in 0..8 {
                attrs[at(x, 10, z)] = road;
            }
        }
        for y in 11..16 {
            attrs[at(2, y, 2)] = wall;
        }
        let sec = BrickmapSector::from_attrs(0, 0, 0, 0, &attrs);
        let wire = sec.encode_brk1();
        assert_eq!(load_brickmap(&wire), 1);
        assert_eq!(active_kind(), WorldSourceKind::StreamedPacks);

        let src = StreamedPackSource;
        assert_eq!(src.ground(0, 0), 10);
        assert_eq!(src.ground(2, 2), 15);
        assert!(src.solid_single(2, 14, 2));
        assert!(!src.solid_single(2, 16, 2));

        let mut sc = Scratch::new();
        sc.start(0, 0, 0, 0);
        src.make_sector(&mut sc);
        assert_eq!(crate::kinds::material(sc.cells[at(0, 10, 0)]), ASPHALT);
        assert_eq!(crate::kinds::material(sc.cells[at(2, 14, 2)]), BRICK);

        // Apply BMD1 carving brick 0
        let delta = encode_bmd1(&[Bmd1Record { brick_id: 0, occ_lo: 0, occ_hi: 0, mip_attr: 0 }]);
        assert_eq!(apply_brickmap_bmd1(0, 0, 0, 0, &delta), 1);
        assert!(!src.solid_single(0, 10, 0));

        // Origin frame round-trips local <-> pack
        set_origin(516_467, 0, 664_023);
        assert_eq!(origin().local_to_pack(0, 10, 0), [516_467, 10, 664_023]);
        assert_eq!(origin().pack_to_local(516_467, 10, 664_023), [0, 10, 0]);
        assert_eq!(drop_brickmap(0, 0, 0, 0), 1);
        reset();
    }
}
