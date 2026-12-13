//! Precision 480 Hz sports physics and deterministic rollback FFI exports (#1499).

use super::{INSTANCE, Instance};
use crate::*;

// ── Precision 480 Hz sports physics & deterministic rollback (sports.rs, #166) ──

fn sports_world(i: &mut Instance) -> &mut sports::SportsWorld {
    i.sports.get_or_insert_with(|| Box::new(sports::SportsWorld::new()))
}

/// Clears all active sports balls, queued racket swings, impacts, and resets the sports tick counter to 0.
#[unsafe(no_mangle)]
pub extern "C" fn sports_reset() {
    INSTANCE.with_borrow_mut(|i| sports_world(i).reset());
}

/// Sets the whole-cell world origin `[ox, oy, oz]` (10 cm cells) added back when querying world
/// voxels in `sports_step`, `sports_rollback`, and `sports_ball_replay_step`.
#[unsafe(no_mangle)]
pub extern "C" fn sports_set_origin(ox: i32, oy: i32, oz: i32) {
    INSTANCE.with_borrow_mut(|i| sports_world(i).set_origin([ox, oy, oz]));
}

/// Configures the sports court surface (`0` = Hard, `1` = Clay, `2` = Grass) and optional analytical
/// ITF court plane at court-local `ground_y` with regulation net centered at `(net_x, net_z)`
/// (`enabled != 0`). Returns `1` if accepted, `0` if any coordinate is non-finite or out of range.
#[unsafe(no_mangle)]
pub extern "C" fn sports_set_court(
    surface: u32,
    ground_y: f32,
    net_z: f32,
    enabled: u32,
    net_x: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        sports_world(i).set_court_at(
            sports::CourtSurface::from_u32(surface),
            net_x,
            ground_y,
            net_z,
            enabled != 0,
        ) as u32
    })
}

/// Spawns a regulation tennis ball at court-local `(x, y, z)` cells with velocity `(vx, vy, vz)`
/// cells/s and spin `(wx, wy, wz)` rad/s. Returns its non-zero id, or `0` if any input is
/// non-finite or out of range.
#[unsafe(no_mangle)]
pub extern "C" fn sports_spawn(
    x: f32,
    y: f32,
    z: f32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).spawn([x, y, z], [vx, vy, vz], [wx, wy, wz]))
}

/// Removes a sports ball by id. Returns 1 if removed, 0 if not found.
#[unsafe(no_mangle)]
pub extern "C" fn sports_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).remove(id) as u32)
}

/// Number of currently active sports balls.
#[unsafe(no_mangle)]
pub extern "C" fn sports_count() -> usize {
    INSTANCE.with_borrow(|i| i.sports.as_ref().map_or(0, |s| s.count()))
}

/// Queues a swept elliptic racket motion (`prev` -> `curr` pose in court-local cells + unit
/// quaternion) spanning one full `1/120 s` tick (`v = (curr - prev) * 120`) for the next
/// `sports_step` tick. Returns `1` if accepted, `0` if any input is non-finite or out of range.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_racket_swing(
    p0x: f32,
    p0y: f32,
    p0z: f32,
    q0x: f32,
    q0y: f32,
    q0z: f32,
    q0w: f32,
    p1x: f32,
    p1y: f32,
    p1z: f32,
    q1x: f32,
    q1y: f32,
    q1z: f32,
    q1w: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let prev = sports::RacketPose {
            center: [p0x, p0y, p0z],
            quat: [q0x, q0y, q0z, q0w],
        };
        let curr = sports::RacketPose {
            center: [p1x, p1y, p1z],
            quat: [q1x, q1y, q1z, q1w],
        };
        if !prev.quat.iter().all(|v| v.is_finite()) || !curr.quat.iter().all(|v| v.is_finite()) {
            return 0;
        }
        let prev = sports::RacketPose::new(prev.center, prev.quat);
        let curr = sports::RacketPose::new(curr.center, curr.quat);
        sports_world(i).queue_racket(sports::RacketSwing::new(prev, curr)) as u32
    })
}

/// Queues a direct deterministic velocity/spin strike on ball `id` for the next `sports_step` tick
/// (used by assisted swings so the hit sits in the rollback input history and replays identically).
/// Returns `1` if accepted, `0` if the ball is missing or any value is non-finite / out of range.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_ball_hit(
    id: u32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
    sweet_spot_offset: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        sports_world(i).queue_ball_hit(sports::BallHit {
            ball_id: id,
            vel: [vx, vy, vz],
            spin: [wx, wy, wz],
            sweet_spot_offset,
        }) as u32
    })
}

/// Clears any queued racket swings and direct ball hits waiting for the next `sports_step` tick.
#[unsafe(no_mangle)]
pub extern "C" fn sports_clear_rackets() {
    INSTANCE.with_borrow_mut(|i| sports_world(i).clear_pending_rackets());
}

/// Advances all active sports balls by `ticks` fixed `1/120 s` ticks (`4` × 480 Hz substeps each).
/// When `use_world != 0`, swept-sphere CCD also collides against the solver's 10 cm voxel world
/// offset by `world_origin`, with coplanar face normal welding. Returns the new simulation tick.
#[unsafe(no_mangle)]
pub extern "C" fn sports_step(ticks: u32, use_world: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let sw = i.sports.get_or_insert_with(|| Box::new(sports::SportsWorld::new()));
        if use_world != 0 {
            let origin = sw.world_origin;
            let b = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
            sw.step(ticks, true, |[x, y, z]| {
                match (
                    x.checked_add(origin[0]),
                    y.checked_add(origin[1]),
                    z.checked_add(origin[2]),
                ) {
                    (Some(wx), Some(wy), Some(wz)) => b.ground.kind(wx, wy, wz) != 0,
                    _ => false,
                }
            })
        } else {
            sw.step(ticks, false, |_| false)
        }
    })
}

/// Pointer to packed `ImpactEvent` records from the last `sports_step` call (`20` u32 words each),
/// or null if no impacts occurred.
#[unsafe(no_mangle)]
pub extern "C" fn sports_impacts_ptr() -> *const u32 {
    INSTANCE.with_borrow(|i| i.sports.as_ref().map_or(core::ptr::null(), |s| s.impacts_ptr()))
}

/// Number of packed `ImpactEvent` records produced by the last `sports_step` call.
#[unsafe(no_mangle)]
pub extern "C" fn sports_impacts_count() -> usize {
    INSTANCE.with_borrow(|i| i.sports.as_ref().map_or(0, |s| s.impacts_count()))
}

/// Number of real impacts dropped during the last `sports_step` call due to hitting the buffer cap.
#[unsafe(no_mangle)]
pub extern "C" fn sports_impacts_dropped() -> u32 {
    INSTANCE.with_borrow(|i| i.sports.as_ref().map_or(0, |s| s.impacts_dropped()))
}

/// Writes `[px, py, pz, vx, vy, vz, wx, wy, wz]` (9 `f32` values) for ball `id` and returns its
/// pointer in linear memory, or null if not found.
#[unsafe(no_mangle)]
pub extern "C" fn sports_ball_read(id: u32) -> *const f32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).read_ball(id).unwrap_or(core::ptr::null()))
}

/// Writes `[px, py, pz, vx, vy, vz, wx, wy, wz]` (9 `f32` values) for ball `id`'s rollback-ring
/// entry at `tick`, or returns null if the ball or tick is not in the ring.
#[unsafe(no_mangle)]
pub extern "C" fn sports_ball_read_ring(id: u32, tick: u32) -> *const f32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).read_ball_ring(id, tick).unwrap_or(core::ptr::null()))
}

/// Shifts ball `id` and its rollback-ring positions and swings by whole-cell delta `(dx, dy, dz)`.
/// Returns `1` on success, `0` if missing or out of bounds.
#[unsafe(no_mangle)]
pub extern "C" fn sports_ball_shift(id: u32, dx: i32, dy: i32, dz: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).shift_ball_frame(id, [dx, dy, dz]) as u32)
}

/// Snaps a single ball `id` to `(px, py, pz, vx, vy, vz, wx, wy, wz)` and resets only its rollback
/// ring at `snap_tick` without touching `SportsWorld::tick` or any other ball. Returns `1` on
/// success, `0` if missing or invalid.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_ball_snap(
    id: u32,
    snap_tick: u32,
    px: f32,
    py: f32,
    pz: f32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
    mark_server_tick: u32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        sports_world(i).snap_ball(
            id,
            snap_tick,
            [px, py, pz],
            [vx, vy, vz],
            [wx, wy, wz],
            mark_server_tick != 0,
        ) as u32
    })
}

/// Queues a swept racket swing for the next single-ball `sports_ball_replay_step` call without
/// touching `pending_rackets` for normal `sports_step` calls. Returns `1` if accepted, `0` otherwise.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_replay_racket_swing(
    p0x: f32,
    p0y: f32,
    p0z: f32,
    q0x: f32,
    q0y: f32,
    q0z: f32,
    q0w: f32,
    p1x: f32,
    p1y: f32,
    p1z: f32,
    q1x: f32,
    q1y: f32,
    q1z: f32,
    q1w: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if ![q0x, q0y, q0z, q0w, q1x, q1y, q1z, q1w].iter().all(|v| v.is_finite()) {
            return 0;
        }
        let prev = sports::RacketPose::new([p0x, p0y, p0z], [q0x, q0y, q0z, q0w]);
        let curr = sports::RacketPose::new([p1x, p1y, p1z], [q1x, q1y, q1z, q1w]);
        sports_world(i).queue_replay_racket(sports::RacketSwing::new(prev, curr)) as u32
    })
}

/// Queues a direct deterministic velocity/spin strike on ball `id` for the next single-ball
/// `sports_ball_replay_step` call without touching `pending_hits`. Returns `1` if accepted, `0` otherwise.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_replay_ball_hit(
    id: u32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
    sweet_spot_offset: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        sports_world(i).queue_replay_ball_hit(sports::BallHit {
            ball_id: id,
            vel: [vx, vy, vz],
            spin: [wx, wy, wz],
            sweet_spot_offset,
        }) as u32
    })
}

/// Replays one tick on ball `id` only using swings and direct hits queued via
/// `sports_replay_racket_swing` / `sports_replay_ball_hit`, recording into `id`'s ring at
/// `record_tick` without advancing `SportsWorld::tick` or other balls.
#[unsafe(no_mangle)]
pub extern "C" fn sports_ball_replay_step(id: u32, record_tick: u32, use_world: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let sw = i.sports.get_or_insert_with(|| Box::new(sports::SportsWorld::new()));
        if use_world != 0 {
            let origin = sw.world_origin;
            let b = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
            sw.replay_ball_step(id, record_tick, true, |[x, y, z]| {
                match (
                    x.checked_add(origin[0]),
                    y.checked_add(origin[1]),
                    z.checked_add(origin[2]),
                ) {
                    (Some(wx), Some(wy), Some(wz)) => b.ground.kind(wx, wy, wz) != 0,
                    _ => false,
                }
            }) as u32
        } else {
            sw.replay_ball_step(id, record_tick, false, |_| false) as u32
        }
    })
}

/// Encodes ball `id`'s current state into a lossless 40-byte deterministic wire snapshot and
/// returns its pointer in linear memory, or null if not found.
#[unsafe(no_mangle)]
pub extern "C" fn sports_snapshot_write(id: u32) -> *const u8 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).write_snapshot(id).unwrap_or(core::ptr::null()))
}

/// Returns a mutable pointer to the 40-byte snapshot buffer for writing an incoming server
/// snapshot before calling `sports_rollback`.
#[unsafe(no_mangle)]
pub extern "C" fn sports_snapshot_room() -> *mut u8 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).snap_buf.as_mut_ptr())
}

/// Reconciles ball `id` against the 40-byte authoritative snapshot written at `sports_snapshot_room`.
/// Returns `0` (`ROLLBACK_MATCHED`) if matched, `> 0` for the number of replayed ticks after rewind,
/// `-4` (`ROLLBACK_CORRECTED`) if corrected at `latest_tick` with 0 ticks replayed, `-3` (`ROLLBACK_STALE`)
/// if `server_tick <= last_server_tick`, `-2` (`ROLLBACK_INVALID_SNAPSHOT`) if non-finite/out-of-range,
/// or `-1` (`ROLLBACK_OUT_OF_WINDOW`) if the ball is missing or `server_tick` lies outside the window.
#[unsafe(no_mangle)]
pub extern "C" fn sports_rollback(id: u32, use_world: u32) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let sw = i.sports.get_or_insert_with(|| Box::new(sports::SportsWorld::new()));
        if use_world != 0 {
            let origin = sw.world_origin;
            let b = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
            sw.rollback_from_buf(id, true, |[x, y, z]| {
                match (
                    x.checked_add(origin[0]),
                    y.checked_add(origin[1]),
                    z.checked_add(origin[2]),
                ) {
                    (Some(wx), Some(wy), Some(wz)) => b.ground.kind(wx, wy, wz) != 0,
                    _ => false,
                }
            })
        } else {
            sw.rollback_from_buf(id, false, |_| false)
        }
    })
}

