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
#[path = "../road.rs"]
pub mod road;

use crate::arch;
use crate::bridges::{self, BridgePier, BridgeSegEval, Bridges, ColumnBridges};
use crate::hash::{hash, hash3};
use crate::heroes;
use crate::kinds::*;
use crate::roofs::{self, FitInput, FittedRoof, RoofBox, RoofEval, RoofFitScratch, RoofKind, FITTED_ROOF_BAYC_BYTES, ROOF_BOX_BAYC_BYTES};
use crate::scratch::{Run, Scratch};
use crate::tree::{Kind, SIDE, at};

// ── Generic terrain & voxel-pack engine modules ──────────────────────────────
mod boundary;
mod pack;
mod query;
mod state;

// ── San Francisco procedural rules, repair, palette & landmark hooks (#1505 seam) ──
mod sf_detail;
mod sf_marks;
mod sf_paint;
mod sf_repair;

// Public & crate-internal API re-exports (preserving existing `crate::bay::*` surface)
pub use boundary::{EditBoundary, apply_fine, make, make_base};
pub use pack::{
    bridge_y, bridges, cook, cooked_ptr, drop, has_fine_pack, hero, kerbs, least_step, load,
    roof_boxes_count, roof_kind, roof_parapet, room, tunnel_y,
};
pub(crate) use query::{extract_nav_spans, nav_barrier_column, rubble_tile_cols};
pub use query::{
    building_at, column_built, footing, ground, kind_single, solid_single, span, street_probe,
    surface4, top, under, yields_single,
};
pub use sf_marks::{load_marks, marks, marks_room};
pub(crate) use state::pack_gen;
pub use state::{
    begin, came, clear, extra_mem_bytes, is_fit_roofs, is_style_c, landmarks, on, packs_mem,
    reset, reuse_packs, roofs, style,
};

// Internal re-exports so sibling submodules (including existing `frontage`, `furniture`,
// `sidewalks`, `street_faces`, `wall_planes`, etc.) resolve shared types cleanly.
use boundary::*;
use pack::*;
use query::*;
use sf_detail::*;
use sf_marks::*;
use sf_paint::*;
use sf_repair::*;
use state::*;

#[cfg(test)]
mod tests;
#[cfg(test)]
#[path = "tests/header_limits.rs"]
mod header_limits;
#[cfg(test)]
#[path = "tests/style_c_walls.rs"]
mod style_c_walls_tests;
#[cfg(test)]
#[path = "tests/style_c_roofs.rs"]
mod style_c_roofs;
#[cfg(test)]
#[path = "tests/style_c_census.rs"]
mod style_c_census;
