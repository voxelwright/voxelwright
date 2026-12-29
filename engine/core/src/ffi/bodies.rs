//! Rigid-body solver, destruction, memory-budget, rubble-tile, and walk-in display FFI exports (#1499).

use super::{INSTANCE, begin_out, moving, prune_phone_ground_edits, reclaim_edits_scratch, trim_phone_nav_tiles};
use crate::*;

/// Bounds how many full 64³ sectors (`Kept::Cells`, 512 KB each) this core's solver keeps cached in WASM memory
/// (clamped to `4..=256`), immediately evicting excess cached sectors and `Sector::Bits` slots.
#[unsafe(no_mangle)]
pub extern "C" fn world_memory_budget(keeps: usize) {
    INSTANCE.with_borrow_mut(|i| {
        let clamped = keeps.clamp(4, 256);
        i.keep_limit = Some(clamped);
        if let Some(b) = i.bodies.as_mut() {
            b.ground.set_keep_limit(clamped);
        }
    })
}

/// Sets the explicit device tier (`0` desktop, `1` tablet, `2` phone), `Kept::Cells` sector cache limit,
/// loose body cap, and static fire cap (#255) so `bay.ts` `BUDGETS` is the single owner of every tier cap.
#[unsafe(no_mangle)]
pub extern "C" fn world_budget(tier: u32, keeps: usize, max_bodies: usize, max_fires: usize) {
    INSTANCE.with_borrow_mut(|i| {
        let tier = bodies::Tier::from_u32(tier);
        bay::reuse_packs(tier == bodies::Tier::Phone);
        landmarks::set_house_budget(match tier {
            bodies::Tier::Phone => 8 << 20,
            bodies::Tier::Tablet => 16 << 20,
            bodies::Tier::Desktop => 64 << 20,
        });
        i.fine_buf.phone = tier == bodies::Tier::Phone;
        let clamped = keeps.clamp(4, 256);
        i.keep_limit = Some(clamped);
        i.budget = Some((tier, clamped, max_bodies, max_fires));
        if tier == bodies::Tier::Phone {
            let (fx, fz) = i.last_focus_xz.map_or((0.0, 0.0), |[x, z]| (x as f32, z as f32));
            trim_phone_nav_tiles(i, fx, fz);
            i.fine_buf.trim_phone();
        }
        if let Some(b) = i.bodies.as_mut() {
            if !i.out_pending {
                b.out.clear();
            }
            let before = b.out.len();
            b.set_budget(tier, clamped, max_bodies, max_fires);
            if b.out.len() > before {
                i.out_pending = true;
            }
            i.last_pruned_edit_gen = 0;
            i.last_pruned_focus_xz = None;
            i.last_pruned_figure_xz = None;
            i.had_protected_walk_in = false;
            prune_phone_ground_edits(i);
        }
    })
}

/// Tells the solver of edits made by someone else (a blast): the edits written at `edits_room`. `after` is how many of
/// the solver's own edits their maker had heard of when it made them, so that everyone applies all edits in one order;
/// under zero puts them last.
#[unsafe(no_mangle)]
pub extern "C" fn world_edit(after: i32) {
    tell_world_edit(after, None, false, false);
}

/// Applies a transient edit. A positive group ID makes its lifetime page-managed.
#[unsafe(no_mangle)]
pub extern "C" fn world_edit_transient(after: i32, group: i32) {
    tell_world_edit(after, Some(group.max(0) as u32), false, false);
}

/// Keeps the local mover's solver edits until they are retired by the page.
#[unsafe(no_mangle)]
pub extern "C" fn world_page_retires_edits() {
    INSTANCE.with_borrow_mut(|i| i.page_retires_edits = true);
}

/// Retires sorted page group IDs followed by sorted solver edit serials, supplied via `edits_room`.
#[unsafe(no_mangle)]
pub extern "C" fn world_retire_edits(group_count: usize) {
    INSTANCE.with_borrow_mut(|i| {
        let (Some(b), Some((groups, serials))) = (i.bodies.as_mut(), i.edits.split_at_checked(group_count)) else {
            reclaim_edits_scratch(&mut i.edits);
            return;
        };
        i.nav.sync_edits(&b.ground);
        let mut pruned = false;
        let mut back = Vec::new();
        for at in 0..b.ground.edits.len() {
            let matches = match b.ground.edit_group(at) {
                Some(id) => groups.binary_search_by_key(&id, |&word| word as u32).is_ok(),
                None if !b.ground.edit_is_transient(at) => false,
                None => {
                    let serial = b.ground.edit_serial(at);
                    serial != 0 && serials.binary_search_by_key(&serial, |&word| word as u32).is_ok()
                }
            };
            if matches && let Some((lo, hi)) = b.ground.clear_edit(at) {
                b.wake_in_cells(lo, hi, 2);
                i.nav.mark_dirty_box(lo, hi);
                back.push((lo, hi));
                pruned = true;
            }
        }
        if pruned {
            b.ground.compact_edits();
            i.nav.seen_edits = b.ground.edits.len();
            b.invalidate_joint_world_anchors();
            b.gave_back(back);
        }
        reclaim_edits_scratch(&mut i.edits);
    });
}

/// Whether an edit reaches the timber trim within these inclusive cell bounds.
#[unsafe(no_mangle)]
pub extern "C" fn world_trim_edited(x: i32, y: i32, z: i32, u: i32, v: i32, w: i32) -> u32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().is_some_and(|b| b.ground.trim_edited([x, y, z], [u, v, w])) as u32)
}

/// The durable cut record a mover can emit. Earlier cores knew about
/// walk-ins but reported all detached cells as ordinary debris.
#[unsafe(no_mangle)]
pub extern "C" fn world_display_cut_tag() -> u32 {
    bodies::DISPLAY_CUT
}

/// Number of unfinished display hits the page can keep for replay.
#[unsafe(no_mangle)]
pub extern "C" fn world_display_hit_limit() -> usize {
    bodies::DISPLAY_HIT_LIMIT
}

/// 0 complete, 1 waiting for support, 2 incomplete due to overload (consumed once).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_display_status() -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().map_or(0, |b| b.display_status()))
}

/// Opaque replay position for an unfinished hit, or -1 when settled.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_display_progress(x: i32, y: i32, z: i32, radius: i32, previous: i32) -> i32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(-1, |b| b.display_progress([x, y, z], radius, previous)))
}

/// Close an interrupted blast after replay. Only the missing permanent
/// display cuts are reported, with their usual solver serials.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_replay_display_blast(x: i32, y: i32, z: i32, radius: i32, progress: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.counted(|b| b.resume_display_blast([x, y, z], radius, progress));
        b.out.len()
    })
}

/// Fitted walk-in geometry, in the same edit order on the page and the mover.
#[unsafe(no_mangle)]
pub extern "C" fn world_edit_walk_in(after: i32, group: u32) {
    tell_world_edit(after, (group != 0).then_some(group), true, false);
}

/// `back`: it gives the world cells it was made with, and cuts nothing.
pub(super) fn tell_world_edit(after: i32, group: Option<u32>, walk_in: bool, back: bool) {
    let after = usize::try_from(after).ok();
    INSTANCE.with_borrow_mut(|i| {
        if let Some(b) = i.bodies.as_ref() {
            i.nav.sync_edits(&b.ground);
        }
        let edits = read_edits(&i.edits);
        reclaim_edits_scratch(&mut i.edits);
        for e in &edits {
            let (lo, hi) = bodies::reach(e);
            if lo[0] < hi[0] && lo[1] < hi[1] && lo[2] < hi[2] {
                i.nav.mark_dirty_box(lo, hi);
                // Only seed focus from edits when no L0 `bay_load` or `bodies_blast` focus exists yet (prevents distant peer/board edits hijacking focus, #544).
                if i.last_focus_xz.is_none() {
                    i.last_focus_xz = Some([lo[0].midpoint(hi[0]), lo[2].midpoint(hi[2])]);
                }
            }
        }
        let n_edits = {
            let b = moving(i);
            for e in edits {
                // Whatever sleeps where the world has changed is stepped again, and sleeps again if nothing reached it.
                let (lo, hi) = bodies::reach(&e);
                if (0..3).any(|axis| lo[axis] >= hi[axis]) {
                    continue;
                }
                b.wake_in_cells(lo, hi, 2);
                b.stir_edit(&e);
                if back { b.gave_back(vec![(lo, hi)]) } else { b.was_cut(lo, hi) }
                if !back && (walk_in || group.is_none()) {
                    b.built_a_room(&e, walk_in);
                }
                if walk_in {
                    b.ground.push_grouped_walk_in(e, after, group.unwrap_or(0));
                } else if let Some(group) = group {
                    b.ground.push_transient(e, after, group);
                } else {
                    b.ground.push(e, false, after);
                }
            }
            b.invalidate_joint_world_anchors();
            b.ground.edits.len()
        };
        i.nav.seen_edits = n_edits;
        prune_phone_ground_edits(i);
    })
}

/// Has the solver make again what it kept of the world's cells in a box of columns (#526): a pack of the Bay came there
/// after it was asked about. Nothing done to the world is forgotten. With no solver yet nothing was kept, so none is
/// made for it (#398: a page core told of every tile it takes never grows a solver it does not use).
#[unsafe(no_mangle)]
pub extern "C" fn world_regrow(x0: i32, z0: i32, x1: i32, z1: i32) {
    INSTANCE.with_borrow_mut(|i| {
        i.nav.mark_dirty_box([x0, i32::MIN / 2, z0], [x1, i32::MAX / 2, z1]);
        // (and what sleeps over those columns is woken to stand on them as they are now made, #370)
        if let Some(b) = i.bodies.as_mut() {
            b.ground_came([x0, z0], [x1, z1], None);
        }
    })
}

/// Has the solver make and keep one 64³ sector of the world's cells now (#259), so that a blast there later reads it
/// from `Ground::kept` instead of making it in its own call. No page caller yet (for warming a predicted impact box
/// ahead of a rocket in flight). Keeping it obeys the sector cache's limit (`world_budget`). Returns how many mixed
/// sectors are kept (`core_mem_stat(5)`); one all of a kind is kept too, without adding to that count.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn world_warm_sector(sx: i32, sy: i32, sz: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let s = tree::SIDE as i32;
        let _ = b.ground.region([sx.saturating_mul(s), sy.saturating_mul(s), sz.saturating_mul(s)], [1, 1, 1]);
        b.ground.kept_cells_count() as u32
    })
}

/// Forgets everything done to the world and everything that moves in it: the instance is as it began. For a page that
/// leaves one world for another (#264): the other's edits are then told with `world_edit`.
#[unsafe(no_mangle)]
pub extern "C" fn world_forget() {
    INSTANCE.with_borrow_mut(|i| {
        i.bodies = None;
        // The counts are statics: the next solver must not be told this one's.
        bodies::stats::begin();
        i.out_pending = false;
        i.last_focus_xz = None;
        i.explicit_focus = false;
        i.last_pruned_edit_gen = 0;
        i.last_pruned_focus_xz = None;
        i.last_pruned_figure_xz = None;
        i.had_protected_walk_in = false;
        reset_world_rubble_stamp(i);
        reclaim_edits_scratch(&mut i.edits);
        i.nav.reset();
        if i.budget.is_some_and(|(tier, ..)| tier == bodies::Tier::Phone) {
            support::trim_phone_scratch();
        }
    });
    super::pillars::clear_pillars_scratch();
}

/// A blast at a point, of the solver's own doing: the edit is made here (do not also tell it with `world_edit`),
/// what it empties comes out as lumps, and what it leaves unheld comes loose. `after` is how many of the solver's own
/// edits the blast's maker had heard of; under zero puts it last. `spark` (not zero) lets it set alight what can
/// burn round it. Returns how many words tell it, at `bodies_words`:
/// records as in bodies.rs (cells taken out of the world, each body born, dust).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_blast(x: i32, y: i32, z: i32, radius: i32, after: i32, spark: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if !i.explicit_focus {
            i.last_focus_xz = Some([x, z]);
        }
        if let Some(b) = i.bodies.as_ref() {
            i.nav.sync_edits(&b.ground);
        }
        let (out_len, extra, n_edits) = {
            let b = begin_out(i);
            let edits_before = b.ground.edits.len();
            b.counted(|b| b.blast([x, y, z], radius, if after < 0 { None } else { Some(after as usize) }, spark != 0));
            let out_len = b.out.len();
            let extra: Vec<_> = b.ground.edits[edits_before..].iter().map(bodies::reach).collect();
            let n_edits = b.ground.edits.len();
            (out_len, extra, n_edits)
        };
        let far = radius.saturating_mul(3).saturating_add(2);
        i.nav.mark_dirty_box(
            [x.saturating_sub(far), y.saturating_sub(far), z.saturating_sub(far)],
            [x.saturating_add(far).saturating_add(1), y.saturating_add(far).saturating_add(1), z.saturating_add(far).saturating_add(1)],
        );
        for (lo, hi) in extra {
            i.nav.mark_dirty_box(lo, hi);
        }
        i.nav.seen_edits = n_edits;
        prune_phone_ground_edits(i);
        out_len
    })
}

/// Keeps (`on` not 0) a whole `SETTLE` region for the support jobs of a desktop's blasts and fires, made now
/// (support/mod.rs `keep_settle_region`, #1924): told by the mover as its desktop budget is set, so that no fight grows
/// the core's memory by 11 MB for it. Not told by a core that moves nothing (the page's own); a phone never tells it.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_keep_settle_region(on: u32) {
    crate::support::keep_settle_region(on != 0);
}

/// Sets the explicit player/camera focus `(x, z)` in fine cells for phone-tier ground-edit pruning (#541).
#[unsafe(no_mangle)]
pub extern "C" fn world_set_focus(x: i32, z: i32) {
    INSTANCE.with_borrow_mut(|i| {
        i.last_focus_xz = Some([x, z]);
        i.explicit_focus = true;
        prune_phone_ground_edits(i);
    })
}

/// Moves the bodies on by `dt` seconds. Returns how many words tell it, at `bodies_words`: where each body is, which
/// have come to rest and the cells they are now.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_advance(dt: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let out_len = {
            let b = begin_out(i);
            b.advance(dt);
            b.bound_rubble();
            b.out.len()
        };
        prune_phone_ground_edits(i);
        out_len
    })
}

/// Emits current body poses, flame positions, and ragdoll poses at `bodies_words` without stepping simulation time
/// or advancing time-sliced queues (#334).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_flush() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.flush();
        b.out.len()
    })
}

/// What the last `bodies_advance` did, stage by stage (#1924): the `u32`s of `StepStats`, in its order. Null before
/// there is a solver.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_step_stats() -> *const u32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(std::ptr::null(), |_| bodies::stats::told_ptr()))
}

/// Sectors the solver's world has built in this instance since it opened, wrapping, kept or not: for whatever asked,
/// in a step or between them (an edit, a look for what sleeps unsupported).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_sector_builds() -> u32 {
    bodies::stats::sector_builds()
}

#[unsafe(no_mangle)]
pub extern "C" fn bodies_words() -> *const u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).out.as_ptr())
}

/// How many bodies are moving (and what else is yet to be stepped for, `Bodies::busy`): none, and there is nothing
/// to call `bodies_advance` for. What a ghost put somewhere else may have woken is woken first (`busy_now`, #370).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_count() -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).busy_now())
}

/// How many bodies sleep with nothing under them (#370, `Bodies::asleep_unsupported`): none, unless something is
/// wrong. All of them, for the flight recorder's `asleep_unsupported` when a scene has just come to rest.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_asleep_unsupported() -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).asleep_unsupported() as u32)
}

/// The same of at most `most` sleepers, going on from where the last call stopped (`asleep_unsupported_some`): what a
/// call costs does not grow with how many sleep. For asking while things move.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_asleep_unsupported_some(most: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).asleep_unsupported_some(most as usize) as u32)
}

/// How many sleepers the last of either could not judge (`Bodies::unjudged`): on a joint that may or may not be at
/// rest, or over a column of the Bay whose fine pack is not held. Told apart, and no fault.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_asleep_unjudged() -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).unjudged as u32)
}

/// The first body the last `bodies_asleep_unsupported` found: its id (`what` 0) or where it is along x, y or z
/// (`what` 1 to 3), in the world's cells. Nothing (0) when it found none.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_asleep_unsupported_at(what: u32) -> f64 {
    INSTANCE.with_borrow_mut(|i| moving(i).unsupported_at.map_or(0.0, |(id, at)| match what { 0 => id as f64, 1..=3 => at[what as usize - 1], _ => 0.0 }))
}

#[unsafe(no_mangle)]
pub extern "C" fn bodies_tried() -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).tried)
}

/// The clamped simulation `dt` (seconds) stepped by the most recent `bodies_advance` call (`0.0` after `bodies_flush`),
/// so hosts advance their own actor/rule timers on the exact same capped clock (#334).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_last_dt() -> f32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0.0, |b| b.last_dt))
}

/// Simulation seconds the most recent `bodies_advance` call dropped by capping its step (`dt - last_dt`, `0.0` after
/// `bodies_flush`), for the flight recorder's `frame_stall.dropped_seconds` (#2268).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_last_dropped_dt() -> f32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0.0, |b| b.last_dropped_dt))
}

/// Simulated seconds between published rigid-body poses, including fractional steps.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_last_pose_dt() -> f32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0.0, |b| b.last_pose_dt))
}

/// One render-only DRAWN record, including its tag and payload length.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_draw_moves() -> *const u32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().filter(|b| !b.draw_moves.is_empty()).map_or(std::ptr::null(), |b| b.draw_moves.as_ptr()))
}

/// Maximum simulated advance of the next rigid pose at this load.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_pose_horizon() -> f32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0.0, |b| b.pose_horizon()))
}

/// Number of rigid-body substeps actually taken by the latest advance.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_last_steps() -> u32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().filter(|b| b.last_dt > 0.0).map_or(0, |b| b.steps))
}

/// Sets alight what can burn within `radius` cells of a point. Returns how many cells caught.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_ignite(x: i32, y: i32, z: i32, radius: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).ignite([x, y, z], radius, false))
}

/// How many cells are alight.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_burning() -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).fire.burning())
}

/// What a cell of the world the solver moves in is made of, edits and all: 0 for air (kinds.rs for the rest).
#[unsafe(no_mangle)]
pub extern "C" fn world_kind(x: i32, y: i32, z: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x, z]);
        }
        moving(i).ground.kind_no_alloc(x, y, z) as u32
    })
}

/// Whether a cell of the world is solid (`1`) or air (`0`), edits and all, without allocating 512 KB `Ground::kept` sectors.
#[unsafe(no_mangle)]
pub extern "C" fn world_solid(x: i32, y: i32, z: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x, z]);
        }
        moving(i).ground.solid_no_alloc(x, y, z) as u32
    })
}

/// Batched pedestrian clearance check (`1` if blocked, `0` if clear) matching `pedVoxelBlocked(px, fy, pz, pad)` (#2120).
#[unsafe(no_mangle)]
pub extern "C" fn world_ped_blocked(px: f64, fy: i32, pz: f64, pad: f64) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() && px.is_finite() && pz.is_finite() {
            i.last_focus_xz = Some([bodies::Ground::js_round(px), bodies::Ground::js_round(pz)]);
        }
        moving(i).ground.ped_blocked(px, fy, pz, pad) as u32
    })
}

/// Whether a cell of the world stops a body (`1`): solid, and not of what gives way (kinds.rs `gives_way`, leaves),
/// as the solver has it (`Ground::stops`). What the page asks to tell a player shut inside a wall from one in a bush.
#[unsafe(no_mangle)]
pub extern "C" fn world_stops(x: i32, y: i32, z: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x, z]);
        }
        moving(i).ground.stops(x, y, z) as u32
    })
}

/// Fast single-call 3D DDA line-of-sight check between `(ax, ay, az)` and `(bx, by, bz)`.
/// Returns `1` if clear (air, water, glass, foliage) and `0` if blocked by an opaque solid voxel.
#[unsafe(no_mangle)]
pub extern "C" fn world_los(ax: f32, ay: f32, az: f32, bx: f32, by: f32, bz: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() && ax.is_finite() && az.is_finite() {
            i.last_focus_xz = Some([ax.floor() as i32, az.floor() as i32]);
        }
        moving(i).ground.world_los([ax, ay, az], [bx, by, bz]) as i32
    })
}

/// Most built-in lights told at once, and the words of each.
const HALL_LAMPS: usize = 8;
const HALL_LAMP_WORDS: usize = 7;

thread_local! {
    static HALL_LAMP_OUT: std::cell::RefCell<[f32; HALL_LAMPS * HALL_LAMP_WORDS]> =
        const { std::cell::RefCell::new([0.0; HALL_LAMPS * HALL_LAMP_WORDS]) };
}

/// The lights built into the halls and the stair of the building somebody's eye is in or at the door of (#2580,
/// bay/hall_lamps.rs): how many, nearest first, and in `bay_hall_lamps_ptr()` for each its place in local cells, the way it
/// faces (`x`, `z`), how far it reaches, and how much of it still stands (`0.0..=1.0`). One that is broken off, cut away
/// by a low roof, or out of sight of somebody in a room or in the street is not among them.
#[unsafe(no_mangle)]
pub extern "C" fn bay_hall_lamps(x: f64, y: f64, z: f64) -> u32 {
    if !crate::bay::on() || crate::podium::on() || [x, y, z].iter().any(|v| !v.is_finite() || v.abs() > 1e7) {
        return 0;
    }
    let origin = crate::world_source::origin().origin_cells;
    let [ox, oy, oz] = origin.map(f64::from);
    let lights = crate::bay::hall_lights([x + ox, y + oy, z + oz]);
    if lights.is_empty() {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x.floor() as i32, z.floor() as i32]);
        }
        let ground = &mut moving(i).ground;
        let mut told = 0;
        HALL_LAMP_OUT.with_borrow_mut(|out| {
            for light in &lights {
                let Some(row) = out.chunks_exact_mut(HALL_LAMP_WORDS).nth(told) else { break };
                let left = light.cells.iter().filter(|c| {
                    let [cx, cy, cz] = std::array::from_fn(|k| c[k] - origin[k]);
                    crate::kinds::material(ground.kind_no_alloc(cx, cy, cz)) == crate::kinds::LAMP
                });
                let left = left.count() as f32 / light.cells.len().max(1) as f32;
                let at = [light.at[0] - ox, light.at[1] - oy, light.at[2] - oz].map(|v| v as f32);
                if left == 0. || light.seen && !ground.world_los([x as f32, y as f32, z as f32], at) {
                    continue;
                }
                row.copy_from_slice(&[at[0], at[1], at[2], light.out[0] as f32, light.out[1] as f32, light.reach as f32, left]);
                told += 1;
            }
        });
        told as u32
    })
}

/// The lights the last `bay_hall_lamps` found.
#[unsafe(no_mangle)]
pub extern "C" fn bay_hall_lamps_ptr() -> *const f32 {
    HALL_LAMP_OUT.with_borrow(|out| out.as_ptr())
}

/// Fast single-call camera clearance ray matching `engine/page/eye.ts` `clearWay`.
/// Returns how much of `off` from `head` is clear (`0.0..=1.0`).
#[unsafe(no_mangle)]
pub extern "C" fn world_clear_way(hx: f64, hy: f64, hz: f64, ox: f64, oy: f64, oz: f64) -> f64 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() && hx.is_finite() && hz.is_finite() {
            i.last_focus_xz = Some([hx.floor() as i32, hz.floor() as i32]);
        }
        moving(i).ground.world_clear_way([hx, hy, hz], [ox, oy, oz])
    })
}

/// What stands ahead of a body on foot (`Ground::world_columns`): three words a column, `lanes` rows of `steps` columns.
/// Null when it is asked for more than 1,024 columns, for none, or from nowhere.
#[unsafe(no_mangle)]
pub extern "C" fn world_columns(x: f64, y0: i32, z: f64, dx: f64, dz: f64, steps: u32, lanes: u32, gap: f64) -> *const u32 {
    INSTANCE.with_borrow_mut(|i| {
        let mut out = std::mem::take(&mut i.columns);
        moving(i).ground.world_columns([x, z], y0, [dx, dz], steps as usize, lanes as usize, gap, &mut out);
        i.columns = out;
        if i.columns.is_empty() { std::ptr::null() } else { i.columns.as_ptr() }
    })
}

/// Fast single-call axis-aligned voxel probe matching `engine/page/sound/vehicle-probe.ts`.
/// Returns `(material << 16) | cell` for the first non-air voxel along `axis` (`0=x, 1=y, 2=z`) by `step` (`±1`), or `0`.
#[unsafe(no_mangle)]
pub extern "C" fn world_axis_hit(sx: i32, sy: i32, sz: i32, axis: i32, step: i32, max_cells: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([sx, sz]);
        }
        moving(i).ground.world_axis_hit(sx, sy, sz, axis, step, max_cells)
    })
}

/// Samples a 3D strided grid of solidity flags (`0`/`1`) at `(ox + ix * step, oy + iy * step, oz + iz * step)`
/// laid out as `ix + nx * (iz + nz * iy)`, returning the byte pointer (or null on invalid/empty bounds).
#[unsafe(no_mangle)]
pub extern "C" fn world_solid_box(ox: i32, oy: i32, oz: i32, step: i32, nx: u32, ny: u32, nz: u32) -> *const u8 {
    // The far corner must be a cell too. Wrapped round, it would be on the other side of the world.
    let far = |o: i32, n: u32| i64::from(step).checked_mul(i64::from(n) - 1).and_then(|d| d.checked_add(o.into())).is_some_and(|v| i32::try_from(v).is_ok());
    if !(far(ox, nx) && far(oy, ny) && far(oz, nz)) {
        return std::ptr::null();
    }
    INSTANCE.with_borrow_mut(|i| {
        let cfg = i.bodies_config();
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(cfg));
        bodies.ground.sample_solid_box(ox, oy, oz, step, nx as usize, ny as usize, nz as usize, &mut i.solid_box);
        if i.solid_box.is_empty() { std::ptr::null() } else { i.solid_box.as_ptr() }
    })
}

/// Top solid cell + 1 at or below `y` within `depth` cells (edits and all), or `i32::MIN` if none.
#[unsafe(no_mangle)]
pub extern "C" fn world_under(x: i32, y: i32, z: i32, depth: i32) -> i32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ground.under(x, y, z, depth))
}

#[inline]
fn resolve_rubble_unedited(c: RubbleCol, from_y: i32, depth: i32, up: i32) -> f32 {
    let y_lo = from_y - depth;
    let y_hi = from_y + up;
    let mut solid_top = i32::MIN;
    if from_y < c.ground_top {
        solid_top = solid_top.max(c.ground_top);
    }
    if c.build_lo < c.build_hi && from_y >= c.build_lo && from_y < c.build_hi {
        solid_top = solid_top.max(c.build_hi);
    }
    if c.deck_lo < c.deck_hi && from_y >= c.deck_lo && from_y < c.deck_hi {
        solid_top = solid_top.max(c.deck_hi);
    }
    if solid_top != i32::MIN {
        return if solid_top <= y_hi { solid_top as f32 } else { (from_y + 1000) as f32 };
    }
    let mut best = i32::MIN;
    if c.ground_top <= from_y && c.ground_top > y_lo {
        best = best.max(c.ground_top);
    }
    if c.build_lo < c.build_hi && c.build_hi <= from_y && c.build_hi > y_lo {
        best = best.max(c.build_hi);
    }
    if c.deck_lo < c.deck_hi && c.deck_hi <= from_y && c.deck_hi > y_lo {
        best = best.max(c.deck_hi);
    }
    if best != i32::MIN { best as f32 } else { c.ground_top as f32 }
}

/// Fills an `n x n` grid of surface heights (cells, `f32`) for GPU rubble at `(x0 + i * step, z0 + j * step)` (#332).
/// Looks down `depth` cells from `from_y`, and if already solid at `from_y` looks up `up` cells (returning
/// `from_y + 1000` when still solid, so tall walls deflect rubble horizontally while low roofs/uphill slopes return
/// Computes the unedited analytical 64×64 rubble floor heights (`step = 4, depth = 96, up = 64`) for the paged
/// floor cache so repeated turns do not re-evaluate 4,096 Bay columns (#2443).
pub(crate) fn rubble_tile_base(x0: i32, z0: i32, from_y: i32, cols: &mut Vec<RubbleCol>, out: &mut [f32; 4096]) {
    let empty_col = RubbleCol { ground_top: 0, ground_kind: 0, build_lo: 0, build_hi: 0, build_kind: 0, deck_lo: 0, deck_hi: 0 };
    cols.resize(4096, empty_col);
    if podium::on() {
        podium::rubble_tile_cols(x0, z0, 4, 64, &mut cols[..4096]);
    } else if bay::on() {
        bay::rubble_tile_cols(x0, z0, 4, 64, &mut cols[..4096]);
    } else {
        city::rubble_tile_cols(x0, z0, 4, 64, &mut cols[..4096]);
    }
    for s in 0..4096 {
        out[s] = resolve_rubble_unedited(cols[s], from_y, 96, 64);
    }
}

/// their true top). Evaluates terrain, buildings and edits, including confirmed paged cells, per column without
/// building 64³ sectors. Returns a pointer to `n * n` `f32` values in Wasm linear memory, or null while another
/// call has the instance.
#[unsafe(no_mangle)]
pub extern "C" fn rubble_tile(x0: i32, z0: i32, step: i32, n: i32, from_y: i32, depth: i32, up: i32) -> *const f32 {
    super::instance(std::ptr::null(), |inst| {
        let n_u = (n.max(1) as usize).min(128);
        let step = step.max(1);
        let depth = depth.clamp(1, 127);
        let up = up.clamp(0, 64);
        let span = (depth + up + 1).min(192) as usize;
        let y_lo = from_y - depth;
        let y_hi = y_lo + span as i32;
        let count = n_u * n_u;
        let empty_col = RubbleCol { ground_top: 0, ground_kind: 0, build_lo: 0, build_hi: 0, build_kind: 0, deck_lo: 0, deck_hi: 0 };
        inst.rubble_cols.resize(count, empty_col);
        inst.rubble_heights.resize(count, 0.0);

        if podium::on() {
            podium::rubble_tile_cols(x0, z0, step, n_u, &mut inst.rubble_cols[..count]);
        } else if bay::on() {
            bay::rubble_tile_cols(x0, z0, step, n_u, &mut inst.rubble_cols[..count]);
        } else {
            city::rubble_tile_cols(x0, z0, step, n_u, &mut inst.rubble_cols[..count]);
        }

        let x1_excl = x0 + (n_u as i32 - 1) * step + 1;
        let z1_excl = z0 + (n_u as i32 - 1) * step + 1;
        let edits: &[Edit] = inst.bodies.as_ref().map_or(&[], |b| b.ground.edits.as_slice());

        #[allow(clippy::large_enum_variant)]
        enum TileEdit<'a> {
            Blast(scratch::BlastBounds),
            Fill { centre: [i32; 3], r2: i64, r: i32, kind: tree::Kind },
            Boxes(&'a [scratch::BoxRun]),
            Runs,
        }

        let mut active: Vec<TileEdit<'_>> = Vec::new();
        let mut dirty = [0u64; 256]; // up to 128 * 128 = 16,384 bits
        let mut any_dirty = false;
        // (sample_idx, edit_ord, y_off, kind)
        let mut run_hits: Vec<(u32, u32, u8, tree::Kind)> = Vec::new();

        let mark_rect = |rx0: i32, rx1: i32, rz0: i32, rz1: i32, dirty: &mut [u64; 256], any_dirty: &mut bool| {
            let i0 = (rx0 - x0 + step - 1).div_euclid(step).max(0) as usize;
            let i1 = ((rx1 - 1 - x0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
            let j0 = (rz0 - z0 + step - 1).div_euclid(step).max(0) as usize;
            let j1 = ((rz1 - 1 - z0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
            if i0 < i1 && j0 < j1 {
                *any_dirty = true;
                for j in j0..j1 {
                    let row = j * n_u;
                    for i in i0..i1 {
                        let s = row + i;
                        dirty[s >> 6] |= 1u64 << (s & 63);
                    }
                }
            }
        };

        for e in edits {
            let (lo, hi) = bodies::reach(e);
            if hi[0] <= x0 || lo[0] >= x1_excl || hi[2] <= z0 || lo[2] >= z1_excl || hi[1] <= y_lo || lo[1] >= y_hi {
                continue;
            }
            let ord = active.len() as u32;
            match e {
                Edit::Ball { centre, radius, kind: 0 } => {
                    let bb = scratch::BlastBounds::new(*centre, *radius, scratch::lumps(centre));
                    let r = bb.max_reach as i32;
                    let i0 = (centre[0] - r - x0 + step - 1).div_euclid(step).max(0) as usize;
                    let i1 = ((centre[0] + r - x0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
                    let j0 = (centre[2] - r - z0 + step - 1).div_euclid(step).max(0) as usize;
                    let j1 = ((centre[2] + r - z0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
                    let mut hit = false;
                    let earth_r2 = bb.max_r2[kinds::EARTH as usize];
                    let deck_r2 = bb.max_r2[kinds::CONCRETE as usize];
                    for j in j0..j1 {
                        let wz = (z0 + (j as i32) * step) as i64;
                        let dz = wz - bb.centre[2];
                        let dz2 = dz.saturating_mul(dz);
                        if dz2 > bb.max_reach2 {
                            continue;
                        }
                        let row = j * n_u;
                        for i in i0..i1 {
                            let wx = (x0 + (i as i32) * step) as i64;
                            let dx = wx - bb.centre[0];
                            let dxz2 = dz2.saturating_add(dx.saturating_mul(dx));
                            if dxz2 > bb.max_reach2 {
                                continue;
                            }
                            let s = row + i;
                            let c = inst.rubble_cols[s];
                            let mut col_r2 = earth_r2.max(bb.max_r2[kinds::material(c.ground_kind) as usize]);
                            if c.build_lo < c.build_hi {
                                col_r2 = col_r2.max(bb.max_r2[kinds::material(c.build_kind) as usize]);
                            }
                            if c.deck_lo < c.deck_hi {
                                col_r2 = col_r2.max(deck_r2);
                            }
                            if dxz2 <= col_r2 {
                                dirty[s >> 6] |= 1u64 << (s & 63);
                                hit = true;
                            }
                        }
                    }
                    if hit {
                        any_dirty = true;
                        active.push(TileEdit::Blast(bb));
                    }
                }
                Edit::Ball { centre, radius, kind } => {
                    let r = *radius;
                    mark_rect(centre[0] - r, centre[0] + r + 1, centre[2] - r, centre[2] + r + 1, &mut dirty, &mut any_dirty);
                    active.push(TileEdit::Fill { centre: *centre, r2: (r as i64) * (r as i64), r, kind: scratch::plain(*kind) });
                }
                Edit::Boxes(boxes) => {
                    let mut hit = false;
                    for bx in boxes {
                        if bx.x1 <= x0 || bx.x0 >= x1_excl || bx.z1 <= z0 || bx.z0 >= z1_excl || bx.y1 <= y_lo || bx.y0 >= y_hi {
                            continue;
                        }
                        mark_rect(bx.x0, bx.x1, bx.z0, bx.z1, &mut dirty, &mut any_dirty);
                        hit = true;
                    }
                    if hit {
                        active.push(TileEdit::Boxes(boxes));
                    }
                }
                Edit::Runs(runs) | Edit::Rows(runs) => {
                    let before = run_hits.len();
                    for run in runs {
                        if run.y < y_lo || run.y >= y_hi || run.x1 <= x0 || run.x0 >= x1_excl {
                            continue;
                        }
                        let dz = run.z - z0;
                        if dz < 0 || dz % step != 0 {
                            continue;
                        }
                        let j = (dz / step) as usize;
                        if j >= n_u {
                            continue;
                        }
                        let i0 = (run.x0 - x0 + step - 1).div_euclid(step).max(0) as usize;
                        let i1 = ((run.x1 - 1 - x0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
                        if i0 >= i1 {
                            continue;
                        }
                        let y_off = (run.y - y_lo) as u8;
                        let k = scratch::plain(run.kind);
                        let row = j * n_u;
                        for i in i0..i1 {
                            let s = row + i;
                            dirty[s >> 6] |= 1u64 << (s & 63);
                            run_hits.push((s as u32, ord, y_off, k));
                        }
                    }
                    if run_hits.len() > before {
                        any_dirty = true;
                        active.push(TileEdit::Runs);
                    }
                }
                Edit::Fine(_, _) => {}
            }
        }

        // A cleave can start a new rubble slab after a paged crater. Impact
        // slabs already arrive from the worker. This synchronous fallback
        // has only the eye's sparse projection, never a second edit stream.
        let confirmed = inst.bodies.as_ref().map(|b| &b.ground.confirmed).filter(|c| {
            c.touches([x0, y_lo, z0], [x1_excl - 1, y_hi - 1, z1_excl - 1], false)
        });
        if !any_dirty && confirmed.is_none() {
            for s in 0..count {
                inst.rubble_heights[s] = resolve_rubble_unedited(inst.rubble_cols[s], from_y, depth, up);
            }
            return inst.rubble_heights.as_ptr();
        }

        if !run_hits.is_empty() {
            run_hits.sort_by_key(|&(s, ord, _, _)| (s, ord));
        }
        let mut run_cur = 0usize;
        let f_idx = depth as usize;
        let earth_k = kinds::kind(kinds::EARTH, kinds::OWN);
        let deck_k = kinds::kind(kinds::CONCRETE, kinds::OWN);
        let mut col_buf = [0u16; 192];

        for s in 0..count {
            let c = inst.rubble_cols[s];
            let x = x0 + ((s % n_u) as i32) * step;
            let z = z0 + ((s / n_u) as i32) * step;
            let projected = confirmed.filter(|p| p.touches([x, y_lo, z], [x, y_hi - 1, z], false));
            if (dirty[s >> 6] >> (s & 63)) & 1 == 0 && projected.is_none() {
                inst.rubble_heights[s] = resolve_rubble_unedited(c, from_y, depth, up);
                continue;
            }
            col_buf[..span].fill(0);
            let g_end = (c.ground_top - y_lo).clamp(0, span as i32) as usize;
            if g_end > 0 {
                col_buf[..g_end].fill(earth_k);
                let top_idx = c.ground_top - 1 - y_lo;
                if top_idx >= 0 && (top_idx as usize) < span {
                    col_buf[top_idx as usize] = c.ground_kind;
                }
            }
            let mut col_top = g_end;
            if c.build_lo < c.build_hi {
                let b0 = (c.build_lo - y_lo).clamp(0, span as i32) as usize;
                let b1 = (c.build_hi - y_lo).clamp(0, span as i32) as usize;
                if b0 < b1 {
                    col_buf[b0..b1].fill(c.build_kind);
                    col_top = col_top.max(b1);
                }
            }
            if c.deck_lo < c.deck_hi {
                let d0 = (c.deck_lo - y_lo).clamp(0, span as i32) as usize;
                let d1 = (c.deck_hi - y_lo).clamp(0, span as i32) as usize;
                if d0 < d1 {
                    col_buf[d0..d1].fill(deck_k);
                    col_top = col_top.max(d1);
                }
            }

            while run_cur < run_hits.len() && (run_hits[run_cur].0 as usize) < s {
                run_cur += 1;
            }
            let s_run_start = run_cur;
            while run_cur < run_hits.len() && (run_hits[run_cur].0 as usize) == s {
                run_cur += 1;
            }
            let s_runs = &run_hits[s_run_start..run_cur];
            let mut r_pos = 0usize;

            let (wx, wz) = (x as i64, z as i64);
            for (ord, te) in active.iter().enumerate() {
                let ord_u = ord as u32;
                match te {
                    TileEdit::Blast(bb) => {
                        let dx = wx - bb.centre[0];
                        let dz = wz - bb.centre[2];
                        let dxz2 = dx.saturating_mul(dx).saturating_add(dz.saturating_mul(dz));
                        if dxz2 > bb.max_reach2 {
                            continue;
                        }
                        let ry0 = ((bb.centre[1] - bb.max_reach) as i32 - y_lo).clamp(0, col_top as i32) as usize;
                        let ry1 = ((bb.centre[1] + bb.max_reach + 1) as i32 - y_lo).clamp(0, col_top as i32) as usize;
                        for k in ry0..ry1 {
                            let kind = col_buf[k];
                            if kind != 0 {
                                let wy = (y_lo + k as i32) as i64;
                                let dy = wy - bb.centre[1];
                                let d2 = dxz2.saturating_add(dy.saturating_mul(dy));
                                if bb.hits(wx, wy, wz, d2, kind) {
                                    col_buf[k] = 0;
                                }
                            }
                        }
                    }
                    TileEdit::Fill { centre, r2, r, kind } => {
                        let dx = wx - centre[0] as i64;
                        let dz = wz - centre[2] as i64;
                        let dxz2 = dx * dx + dz * dz;
                        if dxz2 > *r2 {
                            continue;
                        }
                        let ry0 = (centre[1] - *r - y_lo).clamp(0, span as i32) as usize;
                        let ry1 = (centre[1] + *r + 1 - y_lo).clamp(0, span as i32) as usize;
                        for k in ry0..ry1 {
                            let dy = (y_lo + k as i32) as i64 - centre[1] as i64;
                            if dxz2 + dy * dy <= *r2 {
                                col_buf[k] = *kind;
                            }
                        }
                        if *kind != 0 {
                            col_top = col_top.max(ry1);
                        }
                    }
                    TileEdit::Boxes(boxes) => {
                        for bx in *boxes {
                            if x < bx.x0 || x >= bx.x1 || z < bx.z0 || z >= bx.z1 {
                                continue;
                            }
                            let b0 = (bx.y0 - y_lo).clamp(0, span as i32) as usize;
                            let b1 = (bx.y1 - y_lo).clamp(0, span as i32) as usize;
                            if b0 < b1 {
                                col_buf[b0..b1].fill(bx.kind);
                                if bx.kind != 0 {
                                    col_top = col_top.max(b1);
                                }
                            }
                        }
                    }
                    TileEdit::Runs => {
                        while r_pos < s_runs.len() && s_runs[r_pos].1 < ord_u {
                            r_pos += 1;
                        }
                        while r_pos < s_runs.len() && s_runs[r_pos].1 == ord_u {
                            let k_idx = s_runs[r_pos].2 as usize;
                            let rk = s_runs[r_pos].3;
                            col_buf[k_idx] = rk;
                            if rk != 0 {
                                col_top = col_top.max(k_idx + 1);
                            }
                            r_pos += 1;
                        }
                    }
                }
            }

            if let Some(p) = projected {
                for (k, cell) in col_buf[..span].iter_mut().enumerate() {
                    if let Some(kind) = p.get(x, y_lo + k as i32, z) {
                        *cell = kind;
                    }
                }
            }
            let h = if col_buf[f_idx] != 0 {
                let mut found = None;
                for k in (f_idx + 1)..span {
                    if col_buf[k] == 0 {
                        found = Some((y_lo + k as i32) as f32);
                        break;
                    }
                }
                found.unwrap_or((from_y + 1000) as f32)
            } else {
                let mut found = None;
                for k in (0..f_idx).rev() {
                    if col_buf[k] != 0 {
                        found = Some((y_lo + k as i32 + 1) as f32);
                        break;
                    }
                }
                let has_stub = (c.build_lo < y_lo && c.build_hi > y_lo) || (c.deck_lo < y_lo && c.deck_hi > y_lo);
                found.unwrap_or(if has_stub { y_lo as f32 } else { (c.ground_top.min(y_lo)) as f32 })
            };
            inst.rubble_heights[s] = h;
        }
        inst.rubble_heights.as_ptr()
    })
}

/// Whether water is flowing, or may: 1 while the page should keep asking for time.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_flowing() -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).water.flowing() as usize)
}

/// Sends a ball of `kind`, `radius` cells across its half, from a place at a speed (cells a second). Returns how many
/// words tell it, at `bodies_words`: the body born.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_throw(x: f32, y: f32, z: f32, vx: f32, vy: f32, vz: f32, radius: i32, kind: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.counted(|b| b.throw_ball([x, y, z], [vx, vy, vz], radius, kind as tree::Kind));
        b.out.len()
    })
}

/// What is no longer held round a point comes loose as bodies (after an edit told with `world_edit`). Returns how
/// many words tell it, at `bodies_words`.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_release(x: i32, y: i32, z: i32, radius: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let out_len = {
            let b = begin_out(i);
            b.counted(|b| b.release([x, y, z], radius));
            b.out.len()
        };
        prune_phone_ground_edits(i);
        out_len
    })
}

/// Synchronizes the exported 64-byte [`crate::sbv::DynamicSbvDesc`] buffer from active Dynamic SBVs
/// (bounded by `active_sbv_limit`) and returns the number of descriptors at `bodies_sbv_ptr()` (#1777).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_sbv_sync() -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).sync_dynamic_sbvs().len())
}

/// Pointer to the 16-byte-aligned [`crate::sbv::DynamicSbvDesc`] array populated by `bodies_sbv_sync()` (#1777).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_sbv_ptr() -> *const crate::sbv::DynamicSbvDesc {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(std::ptr::null(), |b| b.sbv_descs.as_ptr()))
}

/// Current number of descriptors in the `bodies_sbv_ptr()` buffer (#1777).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_sbv_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.sbv_descs.len()))
}

/// Pointer to the authoritative `f64` world positions (`3 * bodies_sbv_count()` metres) aligned with
/// `bodies_sbv_ptr()` for sub-millimetre UTM precision in 4A's `setRawDescriptors` (#1778).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_sbv_pos_f64_ptr() -> *const f64 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(std::ptr::null(), |b| b.sbv_pos_f64.as_ptr()))
}

/// Toggles batched SBV rubble delivery (`1` behind `?brickmap=paged` so settled SBV rubble flows
/// exclusively through `bodies_rubble_stamp_drain` -> `paged_stamp_rubble` without duplicate `EDIT`s) (#1778).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_set_sbv_rubble_batched(on: u32) {
    let flag = on != 0;
    INSTANCE.with_borrow_mut(|i| {
        i.sbv_rubble_batched = flag;
        moving(i).sbv_rubble_batched = flag;
    })
}

/// Registers a tagged breakaway prop/trap support leg `[x0..x1, y0..y1, z0..z1)` (10 cm world cells)
/// with tactile shear speed dip `shear_dip` (clamped `0.05..=0.12`, `<= 0` or non-finite = default `0.08`)
/// and optional `trigger_region` `RegionHandle` for `O(1)` detach on shear (#1778).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_breakaway_register(
    x0: i32,
    y0: i32,
    z0: i32,
    x1: i32,
    y1: i32,
    z1: i32,
    shear_dip: f32,
    trigger_region: u32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        moving(i).register_breakaway_support(
            [x0, y0, z0],
            [x1, y1, z1],
            shear_dip,
            crate::sbv::RegionHandle(trigger_region),
        )
    })
}

/// Returns how many dynamic-vs-static domino crush carving intents have fired since the last reset (#1778).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_domino_crush_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.domino_crush_intents().len()))
}

/// Apply the tier already selected by world_budget, including on a mode switch.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_sbv_tier_budget(paged: u32) -> usize {
    let tier = INSTANCE.with_borrow(|i| i.budget.map_or(bodies::Tier::Desktop, |b| b.0));
    bodies_sbv_budget(sbv::tier_limit(tier, paged != 0))
}

/// Sets the active Dynamic SBV cap (clamped to `1..=256`; defaults: 64 desktop, 48 tablet, 24 phone) (#1777).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_sbv_budget(max_active: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let clear = !i.out_pending;
        let b = moving(i);
        if clear {
            b.out.clear();
        }
        let before = b.out.len();
        let cap = b.set_sbv_budget(max_active);
        if b.out.len() > before {
            i.out_pending = true;
        }
        i.sbv_budget = Some(cap);
        cap
    })
}

/// Registers a pre-grouped brick region for strict `O(1)` detach into a Dynamic SBV (#1777).
/// When `kind != 0`, fills the `[sx, sy, sz]` box uniformly with `kind`; when `kind == 0`, reads
/// `sx * sy * sz` cell kinds from `edits_room`. Returns the generational `RegionHandle` (`0` on invalid input).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_region_register(
    pool_root: u32,
    ox: i32,
    oy: i32,
    oz: i32,
    sx: u32,
    sy: u32,
    sz: u32,
    kind: u32,
) -> u32 {
    if !(1..=64).contains(&sx) || !(1..=64).contains(&sy) || !(1..=64).contains(&sz) {
        return 0;
    }
    let Some(total) = (sx as usize).checked_mul(sy as usize).and_then(|v| v.checked_mul(sz as usize)) else {
        return 0;
    };
    if total == 0 || total > 65_536 {
        return 0;
    }
    if ox.checked_add(sx as i32).is_none()
        || oy.checked_add(sy as i32).is_none()
        || oz.checked_add(sz as i32).is_none()
    {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let cells: Vec<tree::Kind> = if kind != 0 {
            let k = scratch::plain(kind as tree::Kind);
            if k == 0 {
                return 0;
            }
            vec![k; total]
        } else {
            if i.edits.len() < total {
                reclaim_edits_scratch(&mut i.edits);
                return 0;
            }
            let out: Vec<tree::Kind> = i.edits[..total]
                .iter()
                .map(|&w| scratch::plain(w as tree::Kind))
                .collect();
            reclaim_edits_scratch(&mut i.edits);
            out
        };
        moving(i)
            .register_region(cells, [sx as usize, sy as usize, sz as usize], [ox, oy, oz], pool_root, 0)
            .map_or(0, |h| h.raw())
    })
}

/// Detaches a pre-grouped `RegionHandle` in strict `O(1)` into an active Dynamic SBV (#1777).
/// Returns the spawned `body_id` (`0` if the handle is invalid, stale, or already detached).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_region_detach(
    handle: u32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let clear = !i.out_pending;
        let b = moving(i);
        if clear {
            b.out.clear();
        }
        let before = b.out.len();
        let id = b
            .detach_region(crate::sbv::RegionHandle(handle), [vx, vy, vz], [wx, wy, wz])
            .unwrap_or(0);
        if b.out.len() > before {
            i.out_pending = true;
        }
        id
    })
}

/// Queues a pre-grouped `RegionHandle` for `O(1)` detach on the next `bodies_advance` tick (#1777).
/// Returns `1` if accepted, `0` if invalid, stale, or already detached/queued.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_region_queue_detach(
    handle: u32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        u32::from(moving(i).queue_region_detach(
            crate::sbv::RegionHandle(handle),
            [vx, vy, vz],
            [wx, wy, wz],
        ))
    })
}

/// Drains pending batched settled Dynamic SBV rubble, appends it to any unconsumed staged batch
/// (reconciled against live authoritative `Ground` so destroyed cells are never resurrected),
/// partitions the active batch to `<= 256` sectors (matching the BMD2 transaction limit), assigns
/// a stable `bodies_rubble_stamp_batch_id()`, encodes it as wire `Edit::Runs` words at
/// `bodies_rubble_stamp_ptr()`, and returns the word count (#1777, #1778).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_rubble_stamp_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if i.rubble_stamp_epoch != i.world_epoch {
            i.rubble_stamp_runs.clear();
            i.rubble_stamp_words.clear();
            i.rubble_stamp_batch_id = 0;
            i.rubble_stamp_batch_len = 0;
            i.rubble_stamp_epoch = i.world_epoch;
        }
        let mut newly = moving(i).drain_rubble_stamp_runs();
        if !newly.is_empty() {
            i.rubble_stamp_runs.append(&mut newly);
        }
        // Freeze the active in-flight batch (`rubble_stamp_batch_id != 0`) until it is explicitly
        // acknowledged via `bodies_rubble_stamp_ack(batch_id)` (or consumed in-instance by
        // `paged_stamp_rubble`). Newly settled runs append strictly behind `rubble_stamp_batch_len`
        // so acknowledging the original batch can never silently consume later settlements (#1778).
        if i.rubble_stamp_batch_id != 0 {
            return i.rubble_stamp_words.len();
        }
        if !i.rubble_stamp_runs.is_empty() {
            let staged = std::mem::take(&mut i.rubble_stamp_runs);
            let reconciled = bodies::Bodies::reconcile_rubble_runs(&mut moving(i).ground, &staged);
            let (batch, remaining) = bodies::Bodies::partition_runs_by_sector_limit(reconciled, 256);
            i.rubble_stamp_batch_len = batch.len();
            i.rubble_stamp_words = bodies::Bodies::encode_runs_words(&batch);
            i.rubble_stamp_runs = batch;
            i.rubble_stamp_runs.extend(remaining);
            if i.rubble_stamp_batch_len > 0 {
                i.rubble_stamp_batch_id = i.rubble_stamp_next_batch;
                i.rubble_stamp_next_batch = i.rubble_stamp_next_batch.wrapping_add(1).max(1);
            } else {
                i.rubble_stamp_batch_id = 0;
                i.rubble_stamp_words.clear();
            }
        } else {
            i.rubble_stamp_batch_id = 0;
            i.rubble_stamp_batch_len = 0;
            i.rubble_stamp_words.clear();
        }
        i.rubble_stamp_words.len()
    })
}

/// Returns the active staged rubble stamp batch id (`0` when empty) for cross-worker acknowledgement (#1778).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_rubble_stamp_batch_id() -> u32 {
    INSTANCE.with_borrow(|i| {
        if i.rubble_stamp_epoch != i.world_epoch { 0 } else { i.rubble_stamp_batch_id }
    })
}

/// Acknowledges and consumes the staged cross-worker rubble stamp batch `batch_id`, advancing any
/// remaining overflow sectors to the head of the queue. Returns `1` if acknowledged, `0` otherwise (#1778).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_rubble_stamp_ack(batch_id: u32) -> u32 {
    if batch_id == 0 {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        if i.rubble_stamp_epoch != i.world_epoch || i.rubble_stamp_batch_id != batch_id {
            return 0;
        }
        let n = i.rubble_stamp_batch_len.min(i.rubble_stamp_runs.len());
        i.rubble_stamp_runs.drain(..n);
        i.rubble_stamp_batch_id = 0;
        i.rubble_stamp_batch_len = 0;
        i.rubble_stamp_words.clear();
        1
    })
}

/// Returns and resets the number of owned solver `Ground` edits absorbed into batched SBV rubble
/// since the last query, keeping page `heard` edit serials in exact lockstep (#1778).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_rubble_stamp_serials() -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        i.bodies.as_mut().map_or(0, |b| b.take_rubble_stamp_serials())
    })
}

/// Pointer to wire `Edit::Runs` words prepared by `bodies_rubble_stamp_drain()` (#1777).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_rubble_stamp_ptr() -> *const i32 {
    INSTANCE.with_borrow(|i| i.rubble_stamp_words.as_ptr())
}

/// Runs deterministic brick-level 6-face connectivity + load-bearing stress propagation over
/// `bx × by × bz` (`4³` bricks) starting at `(x0, y0, z0)` in `Bodies::ground`, releasing any
/// disconnected or stress-overloaded clusters into Dynamic SBVs (and clearing them from static
/// `Ground`). Returns the number of released brick clusters (`-1` on invalid/overflowing bounds) (#1777).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_structural_brick_check(
    x0: i32,
    y0: i32,
    z0: i32,
    bx: u32,
    by: u32,
    bz: u32,
) -> i32 {
    if !(1..=32).contains(&bx) || !(1..=32).contains(&by) || !(1..=32).contains(&bz) {
        return -1;
    }
    let Some(total) = (bx as usize).checked_mul(by as usize).and_then(|v| v.checked_mul(bz as usize)) else {
        return -1;
    };
    if total > 4096 {
        return -1;
    }
    let dims = [bx as usize, by as usize, bz as usize];
    if support::checked_brick_bounds([x0, y0, z0], dims).is_none() {
        return -1;
    }
    INSTANCE.with_borrow_mut(|i| {
        let clear = !i.out_pending;
        let b = moving(i);
        if clear {
            b.out.clear();
        }
        let before = b.out.len();
        let (detached_count, _spawned) = b.release_brick_structure([x0, y0, z0], dims, true);
        if b.out.len() > before {
            i.out_pending = true;
        }
        detached_count as i32
    })
}

