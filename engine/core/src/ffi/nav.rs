//! Destructible tiled navmesh, HPA* portals, panic flow fields, and ORCA/RVO2 FFI exports (#1499).

use super::{INSTANCE, prune_phone_ground_edits, trim_phone_nav_tiles};
use crate::*;

// ── Destructible tiled navmesh, HPA* portals, panic flow fields & ORCA/RVO2 crowd avoidance (nav/, #164) ──

/// Clears all cached nav tiles, portals, dirty queue, panic flow field, path output and crowd slots.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_reset() {
    INSTANCE.with_borrow_mut(|i| i.nav.reset())
}

/// Marks nav tiles intersecting `[x0..x1) × [z0..z1)` (fine cells, plus a 1-tile portal margin) dirty.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_mark_dirty(x0: i32, z0: i32, x1: i32, z1: i32) {
    INSTANCE.with_borrow_mut(|i| i.nav.mark_dirty_box([x0, i32::MIN / 2, z0], [x1, i32::MAX / 2, z1]))
}

/// Number of nav tiles currently queued for incremental rebake.
#[unsafe(no_mangle)]
pub extern "C" fn nav_dirty_count() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if let Some(b) = i.bodies.as_ref() {
            i.nav.sync_edits(&b.ground);
        }
        i.nav.cache.dirty_count()
    })
}

/// Number of nav tiles currently held in the tile cache.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_tile_count() -> usize {
    INSTANCE.with_borrow(|i| i.nav.cache.tile_count())
}

/// Number of walkable spans inside cached nav tile `(tx, tz)`, or `0` if not baked.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_tile_spans(tx: i32, tz: i32) -> usize {
    INSTANCE.with_borrow(|i| i.nav.cache.get((tx, tz)).map_or(0, |t| t.spans.len()))
}

/// Number of cross-tile portals attached to cached nav tile `(tx, tz)`, or `0` if not baked.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_tile_portals(tx: i32, tz: i32) -> usize {
    INSTANCE.with_borrow(|i| i.nav.cache.get((tx, tz)).map_or(0, |t| t.portals.len()))
}

/// Sorts dirty nav tiles by squared distance to `(fx, fz)` (fine cells) and incrementally rebakes
/// up to `max_tiles` nearest dirty tiles. Returns the number of tiles rebaked.
#[unsafe(no_mangle)]
pub extern "C" fn nav_rebake_budget(fx: f32, fz: f32, max_tiles: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if !i.explicit_focus && fx.is_finite() && fz.is_finite() {
            i.last_focus_xz = Some([fx.floor() as i32, fz.floor() as i32]);
        }
        let cfg = i.bodies_config();
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(cfg));
        let baked = i.nav.rebake_budget(&mut bodies.ground, fx, fz, max_tiles);
        trim_phone_nav_tiles(i, fx, fz);
        prune_phone_ground_edits(i);
        baked
    })
}

/// The walkers' nav upkeep for one frame (#974): bakes the dirty tile nearest `(fx, fz)`, else the nearest missing
/// tile within `radius_tiles`, a slice at a time, examining about `budget_cells` cells (one sector's slab more at
/// most). A tile is seen only when whole; the old one serves until then. Returns the tiles completed in this call.
#[unsafe(no_mangle)]
pub extern "C" fn nav_upkeep(fx: f32, fz: f32, radius_tiles: i32, budget_cells: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if fx.is_finite() && fz.is_finite() {
            let [x, z] = [fx.floor() as i32, fz.floor() as i32];
            if !i.explicit_focus {
                i.last_focus_xz = Some([x, z]);
            }
            if i.budget.is_some_and(|(tier, ..)| tier == bodies::Tier::Phone) {
                let tile = nav::heightfield::world_to_tile;
                // Keep the panic-flow window and a margin beyond the walking neighborhood.
                i.nav.cache.keep_around(tile(x), tile(z), (radius_tiles.clamp(0, 16) as u32 + 1).max(8));
            }
        }
        let cfg = i.bodies_config();
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(cfg));
        let baked = i.nav.upkeep(&mut bodies.ground, fx, fz, radius_tiles, budget_cells.max(1) as i64);
        trim_phone_nav_tiles(i, fx, fz);
        prune_phone_ground_edits(i);
        baked
    })
}

/// Ensures nav tiles within `radius_tiles` around `(fx, fz)` are baked (up to `max_tiles`, nearest-first).
#[unsafe(no_mangle)]
pub extern "C" fn nav_bake_area(fx: f32, fz: f32, radius_tiles: i32, max_tiles: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if !i.explicit_focus && fx.is_finite() && fz.is_finite() {
            i.last_focus_xz = Some([fx.floor() as i32, fz.floor() as i32]);
        }
        let cfg = i.bodies_config();
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(cfg));
        let baked = i.nav.bake_area(&mut bodies.ground, fx, fz, radius_tiles, max_tiles);
        trim_phone_nav_tiles(i, fx, fz);
        prune_phone_ground_edits(i);
        baked
    })
}

/// Makes the nav tiles missing within `radius_tiles` of `(fx, fz)`, nearest first, a slice at a time (#2590): about `budget_cells`
/// cells a call, as `nav_upkeep`. Returns 0 where none was missing, else 1: ask again.
#[unsafe(no_mangle)]
pub extern "C" fn nav_fill(fx: f32, fz: f32, radius_tiles: i32, budget_cells: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let cfg = i.bodies_config();
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(cfg));
        let any = i.nav.fill(&mut bodies.ground, fx, fz, radius_tiles, budget_cells.max(1) as i64);
        if any {
            trim_phone_nav_tiles(i, fx, fz);
            prune_phone_ground_edits(i);
        }
        any as u32
    })
}

/// Finds a smoothed multi-layer HPA* path from `(sx, sy, sz)` to `(gx, gy, gz)` (fine cells) under
/// capability `flags` (0 = walk+vault+drop; bit 0 vault, bit 1 drop, bit 2 climb, bit 3 walk-only).
/// Stores `[x, y, z, move_kind]` floats in the path buffer (`nav_path_ptr`, `nav_path_len`) and
/// returns the waypoint count (`0` if unreachable).
#[unsafe(no_mangle)]
pub extern "C" fn nav_find_path(
    sx: f32,
    sy: f32,
    sz: f32,
    gx: f32,
    gy: f32,
    gz: f32,
    flags: u32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let cfg = i.bodies_config();
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(cfg));
        i.nav.find_path(&mut bodies.ground, sx, sy, sz, gx, gy, gz, flags)
    })
}

/// Pointer to the reusable `[x, y, z, move_kind]` f32 waypoint buffer (`nav_path_len() * 4` floats).
#[unsafe(no_mangle)]
pub extern "C" fn nav_path_ptr() -> *const f32 {
    INSTANCE.with_borrow(|i| i.nav.path_out.as_ptr())
}

/// Number of waypoints produced by the last `nav_find_path` call.
#[unsafe(no_mangle)]
pub extern "C" fn nav_path_len() -> usize {
    INSTANCE.with_borrow(|i| i.nav.path_out.len() / 4)
}

/// Clears all panic flow-field threats and resets the field.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_clear() {
    INSTANCE.with_borrow_mut(|i| i.nav.flow.clear())
}

/// Registers a threat source `(x, y, z, radius)` in fine cells for the panic flow field.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_add_threat(x: f32, y: f32, z: f32, radius: f32) {
    INSTANCE.with_borrow_mut(|i| i.nav.flow.add_threat(x, y, z, radius))
}

/// Builds the escape vector field over walkable spans within all registered threat radii.
/// Returns the number of walkable spans with an active escape vector.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_build() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let cfg = i.bodies_config();
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(cfg));
        i.nav.flow_build(&mut bodies.ground)
    })
}

/// Forgets the threats and begins another field (#2590): tell the threats (`nav_flow_add_threat`), then ask `nav_flow_step` until it
/// is whole. The field there is serves until then.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_anew() {
    INSTANCE.with_borrow_mut(|i| i.nav.flow.anew())
}

/// Goes on with the field begun by `nav_flow_anew`, over the nav tiles there are, for about `budget` spans and edges. Returns -1 while
/// there is more to do, else the number of spans with a way out, as `nav_flow_build` does.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_step(budget: i32) -> i32 {
    INSTANCE.with_borrow_mut(|i| i.nav.flow.step(&i.nav.cache, budget.max(1) as i64).map_or(-1, |spans| spans as i32))
}

/// Samples the panic escape vector `(dx, dz)` at `(x, y, z)` in O(1), writing `[dx, dz]` to
/// `nav_flow_vec_ptr()`. Returns `1` if inside the escape field, `0` if safe/outside.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_sample(x: f32, y: f32, z: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| i.nav.flow_sample(x, y, z))
}

/// Pointer to the 2-float `[dx, dz]` unit escape vector from the last `nav_flow_sample` call.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_vec_ptr() -> *const f32 {
    INSTANCE.with_borrow(|i| i.nav.flow.last_vec.as_ptr())
}

/// Resets all ORCA/RVO2 crowd agent slots and explicit 2D obstacle segments.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_reset() {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.reset())
}

/// Pointer to the contiguous SoA crowd buffer (`10 * 512` f32s: `pos_x, pos_z, pos_y, vel_x,
/// vel_z, pref_vx, pref_vz, radius, max_speed, flags`, each plane stride `512`).
#[unsafe(no_mangle)]
pub extern "C" fn crowd_agents_ptr() -> *mut f32 {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.agents_ptr())
}

/// Maximum number of active agents supported in the SoA crowd buffer (`512`).
#[unsafe(no_mangle)]
pub extern "C" fn crowd_capacity() -> usize {
    nav::rvo::MAX_AGENTS
}

/// Writes one agent slot in the SoA crowd buffer.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn crowd_set_agent(
    idx: usize,
    x: f32,
    y: f32,
    z: f32,
    vx: f32,
    vz: f32,
    pref_vx: f32,
    pref_vz: f32,
    radius: f32,
    max_speed: f32,
    flags: u32,
) {
    INSTANCE.with_borrow_mut(|i| {
        i.nav.crowd.set_agent(idx, x, y, z, vx, vz, pref_vx, pref_vz, radius, max_speed, flags)
    })
}

/// Clears explicit 2D static wall segments in the ORCA/RVO2 crowd solver.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_clear_obstacles() {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.clear_obstacles())
}

/// Adds a 2D static obstacle wall segment `(x0, z0) -> (x1, z1)` to the ORCA/RVO2 crowd solver.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_add_obstacle(x0: f32, z0: f32, x1: f32, z1: f32) {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.add_obstacle(x0, z0, x1, z1))
}

/// Sets the integer fine-cell world origin `(ox, oz)` for local-coordinate crowd simulation.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_set_origin(ox: i32, oz: i32) {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.set_origin(ox, oz))
}

/// Runs one ORCA/RVO2 avoidance step over agents `0..count.min(512)` with time step `dt` and
/// lookahead `time_horizon`. Updates `vel_x, vel_z` and integrates `pos_x, pos_z` (unless flagged
/// static or velocity-only). Returns the number of agents stepped.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_step(count: usize, dt: f32, time_horizon: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd_step(count, dt, time_horizon))
}

