//! Place-agnostic `VoxelWorldSource` contract, Place-local `(0, 0, 0)` origin frame,
//! and the sources that answer for it (#1505).
//!
//! Unifies every voxel world provider behind one place-agnostic interface with zero
//! San Francisco-specific rules, coordinates, or branches:
//! - [`WorldSourceKind::ProceduralTown`] — deterministic generated town (`city.rs`)
//! - [`WorldSourceKind::Podium`] — flat studio turntable podium (`podium.rs`)
//! - [`WorldSourceKind::StreamedPacks`] — streamed `BAY1`/`BAYC` packs + streamed `LND1` landmarks + streamed `TUN1` tunnels + streamed `WRL1` rules.
//!
//! ## Local `(0, 0, 0)` origin & long-corridor precision
//! Every Place anchors its local voxel space around `(0, 0, 0)` via [`PlaceOriginFrame`], removing
//! global UTM-scale baseline offsets while preserving camera-relative GPU coordinates and
//! floating-origin physics (`bodies::Origin`) across 80 km+ corridors.

use std::cell::Cell;

use crate::bay::EditBoundary;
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
    // Bits 1 and 2 said the retired brickmap-v1 store. They are not given out again.
    pub const LANDMARKS_LND1: u32 = 1 << 3;
    pub const TUNNELS_TUN1: u32 = 1 << 4;
    pub const RULES_WRL1: u32 = 1 << 5;
    pub const PLACE_LOCAL_ORIGIN: u32 = 1 << 6;

    pub const ALL_STREAMED: Self = Self(
        Self::BAY_PACKS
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

// ── Thread-local Place origin ──

struct WorldSourceState {
    origin: Cell<PlaceOriginFrame>,
    generation: Cell<u32>,
}

impl WorldSourceState {
    fn new() -> Self {
        Self {
            origin: Cell::new(PlaceOriginFrame::ZERO),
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

/// Resets the Place origin to `(0, 0, 0)`.
pub fn reset() {
    SOURCE_STATE.with(|s| {
        s.origin.set(PlaceOriginFrame::ZERO);
        s.bump();
    });
}

/// Returns the active [`WorldSourceKind`] for this thread's Wasm core instance.
#[inline]
pub fn active_kind() -> WorldSourceKind {
    if crate::podium::on() {
        WorldSourceKind::Podium
    } else if crate::bay::on() {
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
        let o = origin();
        if o.is_zero() {
            crate::bay::ground(x, z)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            crate::bay::ground(px, pz).saturating_sub(o.origin_cells[1])
        }
    }

    fn footing(&self, x: i32, z: i32) -> (i32, bool, i32) {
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
        let o = origin();
        if o.is_zero() {
            crate::bay::top(x, z)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            crate::bay::top(px, pz)
        }
    }

    fn surface4(&self, x: i32, z: i32) -> i32 {
        let o = origin();
        if o.is_zero() {
            crate::bay::surface4(x, z)
        } else {
            let [px, _, pz] = o.local_to_pack(x, 0, z);
            crate::bay::surface4(px, pz).saturating_sub(o.origin_cells[1].saturating_mul(4))
        }
    }

    fn span(&self, sx: i32, sz: i32, lod: u32) -> (i32, i32) {
        if !crate::bay::on() {
            return (0, -1);
        }
        let o = origin();
        if o.is_zero() {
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
        }
    }

    fn make_sector(&self, s: &mut Scratch) {
        if crate::bay::on() {
            crate::bay::make(s);
        }
    }

    fn make_sector_base(&self, s: &mut Scratch) {
        if crate::bay::on() {
            crate::bay::make_base(s);
        }
    }

    fn apply_sector_fine(&self, s: &mut Scratch, boundary: Option<&EditBoundary>) {
        if crate::bay::on() {
            crate::bay::apply_fine(s, boundary);
        }
    }

    fn kind_single(&self, x: i32, y: i32, z: i32) -> Kind {
        if !crate::bay::on() {
            return 0;
        }
        crate::bay::kind_single(x, y, z)
    }

    fn solid_single(&self, x: i32, y: i32, z: i32) -> bool {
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

    #[test]
    fn the_origin_frame_goes_both_ways_and_is_reset() {
        set_origin(516_467, 0, 664_023);
        assert_eq!(origin().local_to_pack(0, 10, 0), [516_467, 10, 664_023]);
        assert_eq!(origin().pack_to_local(516_467, 10, 664_023), [0, 10, 0]);
        reset();
        assert_eq!(origin(), PlaceOriginFrame::ZERO);
    }

    #[test]
    fn streamed_packs_answer_only_while_the_bay_is_on() {
        crate::bay::clear();
        reset();
        assert_eq!(active_kind(), WorldSourceKind::ProceduralTown);
        let src = StreamedPackSource;
        assert_eq!(src.span(0, 0, 0), (0, -1));
        assert_eq!((src.kind_single(0, 0, 0), src.solid_single(0, 0, 0)), (0, false));
    }
}
