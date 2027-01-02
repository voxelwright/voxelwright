//! Systemic carving, environment, joints, ragdolls, ballistics, shockwaves, and beams FFI exports (#1499).

use super::{INSTANCE, begin_out, keeping, moving, reclaim_edits_scratch};
use crate::*;
use std::cell::RefCell;

// ── Systemic body carving, environment, joints, ragdolls, ballistics, shockwaves & beams (#166) ──

/// Carves a world-space sphere out of dynamic body `body_id`, updating or splitting it in place.
/// Returns the number of output record words at `bodies_words` (`DUST`, `BROKE`, `BORN`/`GONE`).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_carve_sphere(body_id: u32, x: f32, y: f32, z: f32, r: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.counted(|b| b.carve_sphere(body_id, [x, y, z], r));
        b.out.len()
    })
}

/// Carves a world-space swept capsule out of dynamic body `body_id`. Returns the `bodies_words` word count.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bodies_carve_capsule(
    body_id: u32,
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
    r: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.counted(|b| b.carve_capsule(body_id, [ax, ay, az], [bx, by, bz], r));
        b.out.len()
    })
}

/// Slices dynamic body `body_id` along a world-space plane of kerf `thick`. Returns the `bodies_words` word count.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bodies_carve_plane(
    body_id: u32,
    px: f32,
    py: f32,
    pz: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    thick: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.counted(|b| b.carve_plane(body_id, [px, py, pz], [nx, ny, nz], thick));
        b.out.len()
    })
}

/// Configures global sea plane (`sea_on != 0` sets sea level to `sea_y`) and rain intensity (`0..=1`).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_set_env(sea_on: i32, sea_y: f32, rain: f32) {
    INSTANCE.with_borrow_mut(|i| {
        moving(i).set_env(if sea_on != 0 { Some(sea_y) } else { None }, rain);
    });
}

/// The cars the page draws near a ragdoll, where they are now (#1405, bodies/drawn.rs `DRAWN_HEAD`): `count` f32 words in
/// the edits room, all of them in place of those told before. Returns how many cars were taken, 0 if the words are none.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_drawn_cars(count: usize) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let words: Vec<f32> = i.edits.iter().take(count).map(|&w| f32::from_bits(w as u32)).collect();
        reclaim_edits_scratch(&mut i.edits);
        // (Fewer words than were promised are no cars either, and leave none of those told before.)
        let told = if words.len() == count { moving(i).set_drawn_cars(&words) } else { moving(i).set_drawn_cars(&[]) };
        told.unwrap_or(0) as u32
    })
}

/// Adds a 1-DOF revolute hinge between bodies `a` and `b` (`0` = static world) at world pivot `(px, py, pz)`
/// along world axis `(ax, ay, az)`, anchored to world cell `(wx, wy, wz)` when one side is static (`i32::MIN` = free).
/// Returns the non-zero joint ID, or `0` if an endpoint body was not found.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_hinge(
    a: u32,
    b: u32,
    px: f32,
    py: f32,
    pz: f32,
    ax: f32,
    ay: f32,
    az: f32,
    wx: i32,
    wy: i32,
    wz: i32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).add_hinge(a, b, [px, py, pz], [ax, ay, az], [wx, wy, wz]))
}

/// Adds a unilateral rope/cable between `a` and `b` (`0` = static world) from world `(ax, ay, az)` to
/// `(bx, by, bz)` with taut length `max_len` and optional `break_force` (`<= 0` = unbreakable). Returns joint ID or `0`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_rope(
    a: u32,
    b: u32,
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
    max_len: f32,
    break_force: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).add_rope(a, b, [ax, ay, az], [bx, by, bz], max_len, break_force))
}

/// Sets the winch reel speed (cells/s; positive reels in, negative pays out) on a distance/rope joint. Returns 1 if set.
#[unsafe(no_mangle)]
pub extern "C" fn joints_set_winch(joint_id: u32, speed: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).set_winch(joint_id, speed) as u32)
}

/// Removes a joint from the live solver (#412: a grapple's oldest rope evicted, or cables cleared by the page) and
/// wakes the bodies it held, so one left hanging falls. Returns 1 if it was there, 0 if not (or there is no solver).
#[unsafe(no_mangle)]
pub extern "C" fn joints_remove(joint_id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        let Some((a, b_id)) = b.joints.get(joint_id).map(|j| (j.body_a, j.body_b)) else { return 0 };
        if !b.joints.remove(joint_id) {
            return 0;
        }
        b.wake_body_id(a);
        b.wake_body_id(b_id);
        1
    })
}

/// Adds a breakable weld between `a` and `b` (`0` = static world) anchored at `(lax, lay, laz)` on `a` and
/// `(lbx, lby, lbz)` on `b`: each from that body's middle of mass in its own frame (world coordinates on a static
/// side), as `MOVES` tells where each body is and how it is turned. It holds them as they are turned now. `break_force` / `break_torque` (`<= 0` =
/// unbreakable); `yield_torque > 0` makes it plastic (it bends past it and stays bent) and `break_bend > 0` is how far
/// (radians) it bends before it snaps. Returns the non-zero joint ID, or `0` if an endpoint body was not found.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_fixed(
    body_a: u32,
    body_b: u32,
    lax: f32,
    lay: f32,
    laz: f32,
    lbx: f32,
    lby: f32,
    lbz: f32,
    break_force: f32,
    break_torque: f32,
    yield_torque: f32,
    break_bend: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        moving(i).add_fixed(body_a, body_b, [lax, lay, laz], [lbx, lby, lbz], break_force, break_torque, yield_torque, break_bend)
    })
}

/// The Cleave: cuts everything in the wedge of the sheet through the eye `(ex, ey, ez)` with normal `(nx, ny, nz)`,
/// from the way `e1` turned `theta` radians toward `e2`, within `reach` cells; what it lifts off the cut hangs, then
/// slides along `(sx, sy, sz)` and tips (move it on with `bodies_hang_tick`). Returns how many words tell it, at
/// `bodies_words` (`EDIT`, `DUST`, `BROKE`/`BORN`).
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bodies_cleave(
    ex: f32,
    ey: f32,
    ez: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    e1x: f32,
    e1y: f32,
    e1z: f32,
    e2x: f32,
    e2y: f32,
    e2z: f32,
    theta: f32,
    reach: f32,
    sx: f32,
    sy: f32,
    sz: f32,
) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        let out_len = {
            let b = begin_out(i);
            b.counted(|b| b.cleave_wedge([ex, ey, ez], [nx, ny, nz], [e1x, e1y, e1z], [e2x, e2y, e2z], theta, reach, [sx, sy, sz]));
            b.out.len() as i32
        };
        prune_phone_ground_edits(i);
        out_len
    })
}

/// Moves what the Cleave holds (and what is held in orbit) on by `real_dt` seconds of real time, whatever pace the
/// world goes at, and gathers one wall-clock slice of freed pieces. Returns how many bodies still hang; any
/// `EDIT`/`BORN`/`DUST` records emitted here ride out with the next `bodies_advance` / `bodies_flush` word stream.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_hang_tick(real_dt: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        let clear = !i.out_pending;
        let (hanging, grew) = {
            let b = moving(i);
            if clear {
                b.out.clear();
            }
            let len_before = b.out.len();
            let hanging = b.hang_tick(real_dt) as i32;
            (hanging, b.out.len() > len_before)
        };
        if grew {
            i.out_pending = true;
        }
        prune_phone_ground_edits(i);
        hanging
    })
}

/// How many bodies the Cleave holds in the air, and how much it has yet to lift (#254): while this is not 0 the page
/// keeps calling `bodies_hang_tick`, however long the lift takes to gather on a slow machine.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_hanging() -> i32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.hanging() as i32))
}

/// How many cells the last cut freed (#254): all it will lift or bring down, though most is let go on later calls.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_cleft_cells() -> i32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.cleft_cells.min(i32::MAX as usize) as i32))
}

/// Puts body `id` where it was (a rewind resumed): place, turn (quaternion x, y, z, w), velocity and spin, awake.
/// Returns 1 if there is such a body and all of that is finite.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bodies_set_pose(
    id: u32,
    px: f32,
    py: f32,
    pz: f32,
    rx: f32,
    ry: f32,
    rz: f32,
    rw: f32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
) -> i32 {
    INSTANCE.with_borrow_mut(|i| moving(i).set_pose(id, [px, py, pz], [rx, ry, rz, rw], [vx, vy, vz], [wx, wy, wz]) as i32)
}

/// Takes hold of up to `max_count` loose bodies within `radius` of `(cx, cy, cz)`, the nearest first (at most
/// `bodies::HOLD` held in all), and carries them round it. Returns how many were taken.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_capture_orbit(cx: f32, cy: f32, cz: f32, radius: f32, max_count: i32) -> i32 {
    INSTANCE.with_borrow_mut(|i| moving(i).capture_orbit([cx, cy, cz], radius, max_count.max(0) as usize) as i32)
}

/// Flings what is held in orbit out from its middle (and along `(dx, dy, dz)`) at about `speed` cells a second, let go
/// `bodies::OUT` a call of `bodies_advance`, the outermost first. Returns how many were flung.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_capture_fling(dx: f32, dy: f32, dz: f32, speed: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| moving(i).capture_fling([dx, dy, dz], speed) as i32)
}

/// Returns the number of currently active (unbroken) joints.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn joints_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.active_count()))
}

/// Spawns a standing 13-bone active ragdoll with feet at `(x, y, z)`. Returns its non-zero ID, or 0 for a place that is none.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_spawn(x: f32, y: f32, z: f32, yaw: f32) -> u32 {
    if ![x, y, z].iter().all(|v| v.is_finite()) {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_spawn([x, y, z], if yaw.is_finite() { yaw } else { 0.0 }))
}

/// The words `ragdoll_spawn_drawn` is told: the hips' joint, how they go, then each bone's turn.
const DRAWN_WORDS: usize = 6 + 4 * crate::ragdoll::BONE_COUNT;
/// And the legs they were drawn on, if those were measured, in the order of `Legs`.
const LEG_WORDS: usize = 8;

/// As `ragdoll_spawn`, falling from the pose they were last drawn in (#1405): `count` f32 words in the edits room. They
/// are `x, y, z` of the joint of the hips, `x, y, z` cells a second, then `x, y, z, w` of each bone in `BoneId` order, and
/// then, or not, the eight of their own legs (`Legs`). Legs that are none leave them the ones everybody had.
/// Words that are no pose make somebody standing. Returns their non-zero ID either way, or 0 for a place that is none.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_spawn_drawn(x: f32, y: f32, z: f32, yaw: f32, count: usize) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let mut words = [0.0f32; DRAWN_WORDS + LEG_WORDS];
        let told = (count == DRAWN_WORDS || count == DRAWN_WORDS + LEG_WORDS) && i.edits.len() >= count;
        for (w, &e) in words.iter_mut().zip(i.edits.iter().take(count)) {
            *w = f32::from_bits(e as u32);
        }
        reclaim_edits_scratch(&mut i.edits);
        let (feet, yaw) = ([x, y, z], if yaw.is_finite() { yaw } else { 0.0 });
        if !feet.iter().all(|v| v.is_finite()) {
            return 0;
        }
        let turns: [crate::ragdoll::Quat; crate::ragdoll::BONE_COUNT] = std::array::from_fn(|b| std::array::from_fn(|k| words[6 + b * 4 + k]));
        let whole = words[..DRAWN_WORDS].iter().all(|w| w.is_finite()) && turns.iter().all(|q| (q.iter().map(|v| v * v).sum::<f32>() - 1.0).abs() < 0.01);
        if !told || !whole {
            return moving(i).ragdoll_spawn(feet, yaw);
        }
        let drawn = crate::ragdoll::Drawn { hips: [words[0], words[1], words[2]], vel: [words[3], words[4], words[5]], turns };
        let [thigh, shin, ankle, right, up, back, heel, toe] = words[DRAWN_WORDS..] else { return 0 };
        let legs = crate::ragdoll::Legs { thigh, shin, ankle, joint: [right, up, back], heel, toe };
        moving(i).ragdoll_spawn_drawn(feet, yaw, drawn, Some(&legs))
    })
}

/// Someone throws themselves out of vehicle `car` (#1405): feet `(ox, oy, oz)` from its middle of mass, turned to `yaw`,
/// at that place's own velocity plus `(px, py, pz)` cells/s. Returns their non-zero ID, or 0 where there is no room.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_bail(car: u32, ox: f32, oy: f32, oz: f32, yaw: f32, px: f32, py: f32, pz: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_bail(car, [ox, oy, oz], yaw, [px, py, pz]))
}

/// Takes ragdoll `id` out of the world (#1405): a jump the game ended, or someone the page stands up itself. Returns 1
/// if there was one.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().is_some_and(|b| b.ragdoll_remove(id)) as u32)
}

/// Applies an impact impulse `(ix, iy, iz)` (`kg * cells/s`) and optional `cut_energy` (`> 0` enables Tier-A severing)
/// to bone index `bone` (`0..13`) of ragdoll `id`. Returns 1 if applied.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_hit(id: u32, bone: u32, ix: f32, iy: f32, iz: f32, cut_energy: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_hit(id, bone, [ix, iy, iz], cut_energy) as u32)
}

/// Fires a ballistic projectile of `caliber` (`0` = 9mm, `1` = 5.56mm, `2` = .50 cal, `3` = Shrapnel,
/// `4` = Rocket, `5` = 5.7mm AP, `6` = .338 Sniper) from `(ox, oy, oz)` along `(dx, dy, dz)`. Returns its projectile ID.
#[unsafe(no_mangle)]
pub extern "C" fn ballistics_fire(caliber: u32, ox: f32, oy: f32, oz: f32, dx: f32, dy: f32, dz: f32) -> u32 {
    let cal = match caliber {
        0 => ballistics::Caliber::Pistol9mm,
        1 => ballistics::Caliber::Rifle556,
        2 => ballistics::Caliber::Heavy50Cal,
        3 => ballistics::Caliber::Shrapnel,
        4 => ballistics::Caliber::Rocket,
        5 => ballistics::Caliber::Pistol57,
        6 => ballistics::Caliber::Sniper338,
        _ => ballistics::Caliber::Rifle556,
    };
    INSTANCE.with_borrow_mut(|i| moving(i).counted(|b| b.ballistics_fire(cal, [ox, oy, oz], [dx, dy, dz])))
}

/// Spawns an occluded delayed blast shockwave and directional shrapnel at `(x, y, z)`.
/// Returns the number of active shockwaves.
#[unsafe(no_mangle)]
pub extern "C" fn shockwave_blast(x: f32, y: f32, z: f32, radius: f32, pressure: f32, shrapnel: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).counted(|b| b.shockwave_blast([x, y, z], radius, pressure, shrapnel)))
}

/// Fires a continuous multi-bounce thermal laser/beam from `(ox, oy, oz)` along `(dx, dy, dz)` with `power` for `dt` s.
/// Returns the number of traced beam segments.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn beams_fire(
    ox: f32,
    oy: f32,
    oz: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    power: f32,
    dt: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.counted(|b| b.beams_fire([ox, oy, oz], [dx, dy, dz], power, dt))
    })
}

/// How many words the last call left at `bodies_words` (#226/#166): what `beams_fire` melted or set alight, whose
/// own answer is its segment count.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_said() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.out.len()))
}

/// Which way is down for a living thing (a way; all zero for the world's own), and whether it clings: walked at a
/// wall its down turns into the wall, and over an edge it turns again. Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_down(id: u32, dx: f32, dy: f32, dz: f32, cling: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).down(id, [dx, dy, dz], cling != 0) as u32)
}

// ── Wrecking-ball demolition rig assembly, slew, stop, removal & rope anchors (#2541) ──

thread_local! {
    /// Joint IDs `[hinge, rope]` returned by the last `assemble_wrecker` call (zeroed on failure).
    static WRECKER_JOINTS_OUT: RefCell<[u32; 2]> = const { RefCell::new([0u32; 2]) };
    /// World-space rope anchor pair `[ax, ay, az, bx, by, bz]` written by the last `wrecker_rope_anchors_world` call.
    static WRECKER_ANCHORS_OUT: RefCell<[f32; 6]> = const { RefCell::new([0.0f32; 6]) };
}

/// Assembles a wrecking-ball demolition rig from three already-spawned living body IDs (`chassis`, `boom`, `ball`)
/// using world-space anchors and taut cable length `rope_len` (#2541).
/// Returns 1 on success (storing joint IDs readable via `wrecker_last_hinge` / `wrecker_last_rope`),
/// or 0 on rejection/failure without leaking partial joints.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn assemble_wrecker(
    chassis: u32,
    boom: u32,
    ball: u32,
    hinge_x: f32,
    hinge_y: f32,
    hinge_z: f32,
    tip_x: f32,
    tip_y: f32,
    tip_z: f32,
    ball_x: f32,
    ball_y: f32,
    ball_z: f32,
    rope_len: f32,
) -> u32 {
    let spec = crate::bodies::WreckerSpec {
        hinge_pivot: [hinge_x, hinge_y, hinge_z],
        boom_tip: [tip_x, tip_y, tip_z],
        ball_anchor: [ball_x, ball_y, ball_z],
        rope_len,
    };
    let assembled = INSTANCE.with_borrow_mut(|i| {
        i.bodies.as_ref()?;
        keeping(i, |b| b.assemble_wrecker(chassis, boom, ball, spec))
    });
    match assembled {
        Some(rig) => {
            WRECKER_JOINTS_OUT.with_borrow_mut(|out| *out = [rig.hinge, rig.rope]);
            1
        }
        None => {
            WRECKER_JOINTS_OUT.with_borrow_mut(|out| *out = [0, 0]);
            0
        }
    }
}

/// Hinge joint ID from the last successful `assemble_wrecker` call, or 0 if the last call failed.
#[unsafe(no_mangle)]
pub extern "C" fn wrecker_last_hinge() -> u32 {
    WRECKER_JOINTS_OUT.with_borrow(|out| out[0])
}

/// Rope joint ID from the last successful `assemble_wrecker` call, or 0 if the last call failed.
#[unsafe(no_mangle)]
pub extern "C" fn wrecker_last_rope() -> u32 {
    WRECKER_JOINTS_OUT.with_borrow(|out| out[1])
}

/// Commands a demolition rig's turntable hinge (`hinge_id`) with finite clamped slew in `-1.0..=1.0` (#2541).
/// Neutral (`|command| <= 1e-4`) releases the hinge motor cleanly. Returns 1 if applied, 0 if rejected.
#[unsafe(no_mangle)]
pub extern "C" fn wrecker_slew(hinge_id: u32, command: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        b.wrecker_slew(hinge_id, command) as u32
    })
}

/// Stops an operating demolition rig: releases the turntable hinge motor and zeroes chassis drive inputs (#2541).
/// Returns 1 if the hinge motor or live chassis was stopped, 0 if rejected or nothing was active.
#[unsafe(no_mangle)]
pub extern "C" fn wrecker_stop(chassis: u32, boom: u32, ball: u32, hinge: u32, rope: u32) -> u32 {
    let rig = crate::bodies::WreckerRig { chassis, boom, ball, hinge, rope };
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        b.wrecker_stop(rig) as u32
    })
}

/// Dismantles a demolition rig, removing its hinge and rope constraints (and optionally vanishing
/// surviving bodies when `remove_bodies != 0`) (#2541). Preserves emitted `BROKE` records for the next flush.
/// Returns 1 if any rig joint or body was removed, 0 otherwise.
#[unsafe(no_mangle)]
pub extern "C" fn wrecker_remove(
    chassis: u32,
    boom: u32,
    ball: u32,
    hinge: u32,
    rope: u32,
    remove_bodies: i32,
) -> u32 {
    let rig = crate::bodies::WreckerRig { chassis, boom, ball, hinge, rope };
    INSTANCE.with_borrow_mut(|i| {
        if i.bodies.is_none() {
            return 0;
        }
        keeping(i, |b| b.wrecker_remove(rig, remove_bodies != 0)) as u32
    })
}

/// Reads the current world-space `(boom_tip, ball_anchor)` cable endpoints (in cells) of an active
/// body-to-body rope joint into `wrecker_rope_anchors_ptr()` (`[ax, ay, az, bx, by, bz]`) (#2541).
/// Returns 1 if active and written, 0 if missing, broken, wrong kind, or an endpoint body is gone.
#[unsafe(no_mangle)]
pub extern "C" fn wrecker_rope_anchors_world(rope_id: u32) -> u32 {
    let anchors = INSTANCE.with_borrow(|i| {
        i.bodies.as_ref().and_then(|b| b.wrecker_rope_anchors_world(rope_id))
    });
    match anchors {
        Some(([ax, ay, az], [bx, by, bz])) => {
            WRECKER_ANCHORS_OUT.with_borrow_mut(|out| *out = [ax, ay, az, bx, by, bz]);
            1
        }
        None => {
            WRECKER_ANCHORS_OUT.with_borrow_mut(|out| *out = [0.0; 6]);
            0
        }
    }
}

/// Pointer to the 6 `f32` world-space coordinates `[ax, ay, az, bx, by, bz]` written by `wrecker_rope_anchors_world`.
#[unsafe(no_mangle)]
pub extern "C" fn wrecker_rope_anchors_ptr() -> *const f32 {
    WRECKER_ANCHORS_OUT.with_borrow(|out| out.as_ptr())
}

