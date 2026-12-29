//! Streamed real-world voxel-pack terrain & buildings (`VoxelWorldSource`, #373, #1505).
//! The frame: a cell is 10 cm, x east, z south, y up from the sea.
//! Where the procedural town (`city.rs`) is rules alone, this module renders streamed packs
//! (`BAY1`/`BAYC`), kerbs, bridges, road markings, architectural tunnels (`TUN1`), place rules
//! (`WRL1`), and streamed landmarks (`LND1`) anchored around a Place's local `(0, 0, 0)` origin
//! (with optional geo-projection baseline translation via `world_source::PlaceOriginFrame`).

#[cfg(not(target_arch = "wasm32"))]
pub mod admission;
mod booms;
pub mod building_rules;
mod coarse_roofs;
pub mod crowns;
mod decks;
mod driveways;
mod frontage;
pub mod furniture;
mod landings;
mod lot_lines;
mod park_walks;
mod segments;
use segments::Family;
mod sidewalks;
pub mod trees;
mod vegetation;
mod walk_banks;
mod walk_dividers;
mod walk_grade;
mod walk_returns;
mod walk_seams;
mod walk_wells;
mod walk_widths;
pub(crate) mod street_faces;
pub(crate) mod upper_rooms;
pub(crate) mod room_guard;
pub(crate) mod wall_planes;
#[path = "../road.rs"]
pub mod road;

use crate::arch;
use crate::bridges::{self, BridgePier, BridgeSegEval, Bridges, ColumnBridges};
use crate::hash::{hash, hash3};
use crate::kinds::*;
use crate::landmarks;
use crate::place_rules::{BayForm, BuildingTrait, GroundStyle, PlaceRules, RoofEdge, WindowStyle, trait_sockets};
use crate::roofs::{self, FitInput, FittedRoof, RoofBox, RoofEval, RoofFitScratch, RoofKind, FITTED_ROOF_BAYC_BYTES, ROOF_BOX_BAYC_BYTES};
use crate::scratch::{Run, Scratch};
use crate::tree::{Kind, SIDE, at};
use crate::tunnels::Tunnels;

// ── Place-agnostic terrain, building, repair, overlay & voxel-pack modules ──
mod boundary;
mod detail;
mod envelope;
mod fit_cache;
mod entrance;
mod hall_lamps;
mod hero_index;
mod marks;
mod pack;
mod paint;
mod plan;
mod query;
mod repair;
mod state;

// Public & crate-internal API re-exports (preserving existing `crate::bay::*` surface)
pub(crate) use boundary::{configure_partial_cols, make_clipped, make_columns};
pub use boundary::{EditBoundary, apply_fine, make, make_base};
pub use marks::{load_marks, marks, marks_room};
#[cfg(feature = "offline-tools")]
pub use pack::roof_section;
#[cfg(feature = "offline-tools")]
pub use envelope::check_building_tile;
pub use pack::{
    bridge_y, bridges, cook, cooked_ptr, drop, has_fine_pack, hero, kerbs, least_step, load,
    roof_boxes_count, roof_kind, roof_parapet, room, stand, tunnel_y,
};
pub(crate) use hall_lamps::hall_lights;
pub(crate) use hero_index::ensure_house_fittings_in;
pub use hero_index::{houses_near, houses_near_ptr};
pub(crate) use query::{in_house, BayRegion, ColumnQuery, extract_nav_spans, is_uniform_earth_sector, kind_single_paged, nav_barrier_column, room_floor, rubble_tile_cols, with_region};
pub use query::{
    building_at, building_bounds, column_built, footing, ground, kind_single, roof_footing, solid_column_3, solid_column_range,
    solid_single, span, street_probe,
    surface4, top, under, yields_single, light_built,
};
pub(crate) use state::{bump_public_gen, pack_gen, take_staged_room};

/// A streamed landmark's reach or occupied cells can change even when
/// the placement and survey tiles are already resident.
pub(crate) fn landmark_changed() {
    envelope::refresh_coarse();
    bump_public_gen();
}

pub use state::{
    begin, came, clear, extra_mem_bytes, is_fit_roofs, landmarks, load_rules,
    load_tunnels, on, packs_mem, reset, reuse_packs, roofs, set_lean_recycle, trim_lean,
    tunnels_count,
};

// Internal re-exports so sibling submodules resolve shared types cleanly.
use boundary::*;
use detail::*;
use hero_index::*;
use marks::*;
use pack::*;
use paint::*;
use query::*;
use repair::*;
use state::*;

#[cfg(test)]
pub(crate) mod tests;
#[cfg(test)]
#[path = "tests/header_limits.rs"]
mod header_limits;
#[cfg(test)]
#[path = "tests/city_walls.rs"]
mod city_walls;
#[cfg(test)]
#[path = "tests/city_roofs.rs"]
mod city_roofs;
#[cfg(test)]
#[path = "tests/city_census.rs"]
mod city_census;
#[cfg(test)]
#[path = "tests/arc1_traits.rs"]
mod arc1_traits;
#[cfg(test)]
#[path = "tests/houses_on_demand.rs"]
mod houses_on_demand;
