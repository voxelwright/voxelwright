//! Living-vehicle and figure driving, spawning, repair, and damage-snapshot FFI exports (#1499).

use super::{INSTANCE, begin_out, keeping, moving, prune_phone_ground_edits, reclaim_edits_scratch};
use std::cell::RefCell;
use crate::bodies::Spared;
use crate::*;

// ── Living things (bodies/living.rs, #245): bodies that are kept, and driven from outside the solver. ──

/// Makes a living thing of cells written at `edits_room` (one kind a word, laid out x, then z, then y, `sx * sy * sz`
/// of them) with its low corner at a place. With `take` not zero those cells are taken out of the world as it is
/// born: a thing that stood there as cells gets up. Returns how many words tell it, at `bodies_words` (the cells
/// taken out, the body born); `living_last` is its id, 0 if it could not be made.
#[unsafe(no_mangle)]
pub extern "C" fn living_spawn(sx: u32, sy: u32, sz: u32, x: i32, y: i32, z: i32, take: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let size = [sx as usize, sy as usize, sz as usize];
        let count = size[0].saturating_mul(size[1]).saturating_mul(size[2]);
        let cells: Vec<tree::Kind> = if count <= i.edits.len() { i.edits[..count].iter().map(|&k| k as tree::Kind).collect() } else { Vec::new() };
        reclaim_edits_scratch(&mut i.edits);
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x, z]);
        }
        let out_len = {
            let b = begin_out(i);
            b.spawn(cells, size, [x, y, z], take != 0);
            b.out.len()
        };
        prune_phone_ground_edits(i);
        out_len
    })
}

/// The id of the thing `living_spawn` last made, 0 if it made none.
#[unsafe(no_mangle)]
pub extern "C" fn living_last() -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).spawned)
}

/// Gives a living thing its motor: `count` numbers written at `edits_room` as the bits of floats (`Live::set`:
/// front, grip, power, top, steer, hover, lift, upright, turns, jump, tough, then x, y, z, reach, steers, drives for
/// each foot, plus optional trailing `sport`, `heavy` traits in `0..1`). Returns 1 if it was taken.
#[unsafe(no_mangle)]
pub extern "C" fn living_motor(id: u32, count: usize) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let numbers: Vec<f32> = i.edits.iter().take(count).map(|&w| f32::from_bits(w as u32)).collect();
        reclaim_edits_scratch(&mut i.edits);
        (numbers.len() == count && keeping(i, |b| b.motor(id, &numbers))) as u32
    })
}

/// Sets a living vehicle's explicit handling traits (`sport`, `heavy` in `0..1`), decoupled from `top` and `wheelbase`.
/// Returns 1 if found and finite.
#[unsafe(no_mangle)]
pub extern "C" fn living_traits(id: u32, sport: f32, heavy: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).set_traits(id, sport, heavy) as u32)
}

/// Tells a whole living vehicle its intact mass (kg), middle of mass (in its grid's cells, as its feet are) and the
/// moment about each of its own axes through that middle (kg·m²), #1149. A mass or moment of 0 or less, or a middle
/// with any coordinate not finite, is left as its cells give it. They are fitted as a weight over its cells
/// (`bodies::ballast`), so a cut still shifts its middle by what it took. `front` (0 to 1, #2017) tells in place of the
/// middle what share of its weight its front axle carries, and its springs are made for that; not finite, it is as its
/// cells give it. Returns 1 if it took them.
#[unsafe(no_mangle)]
pub extern "C" fn living_mass(id: u32, mass: f32, cx: f32, cy: f32, cz: f32, ix: f32, iy: f32, iz: f32, front: f32) -> u32 {
    let given = |v: f32| (v.is_finite() && v > 0.0).then_some(v);
    let spec = bodies::ballast::MassSpec {
        mass: given(mass),
        com: [cx, cy, cz].iter().all(|v| v.is_finite()).then_some([cx, cy, cz]),
        moments: [ix, iy, iz].iter().any(|&v| given(v).is_some()).then(|| [ix, iy, iz].map(|v| given(v).unwrap_or(f32::NAN))),
        front: given(front),
    };
    INSTANCE.with_borrow_mut(|i| keeping(i, |b| b.set_mass_spec(id, spec)) as u32)
}

/// Whether the driver of a rolling vehicle can hold, steer and catch a slide (#2017, the default), or it slides as it
/// did before, to compare with. Returns 1 if it is a rolling vehicle.
#[unsafe(no_mangle)]
pub extern "C" fn living_slides(id: u32, on: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).slides(id, on != 0) as u32)
}

/// Whether a rolling vehicle goes through a fence, a pane or a thin wall it has the energy to break (#2017, the
/// default), or stops at it as it did before, to compare with. Returns 1 if it is a rolling vehicle.
#[unsafe(no_mangle)]
pub extern "C" fn living_breaks(id: u32, on: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).breaks(id, on != 0) as u32)
}

/// Gives a walking figure the strength of `mass` kilograms when it runs into something thin (#2969): it goes through what a
/// car of that mass would, and pays for it in speed. 0 (the default) is none. Only that cost is taken from `mass`: its
/// weight, jump and pushes stay. It counts only while the figure runs on its own legs (none who swims, flies, clings to a
/// wall, lies limp or rides), and `living_place` takes it away. Returns 1 if it is a walking figure. A mass that is no number, below 0 or over 100,000
/// changes nothing and returns 0.
#[unsafe(no_mangle)]
pub extern "C" fn living_smash(id: u32, mass: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).smash(id, mass) as u32)
}

/// Whether the walls that a walking figure breaks through with the strength `living_smash` has given it tear open round it
/// (#2969): plates of the same wall come down with the opening, some as slabs that stay lying, at no cost to it. 1: yes.
/// Every `living_smash` sets it back to no. Returns 0, and changes nothing, if it has no strength.
#[unsafe(no_mangle)]
pub extern "C" fn living_rupture(id: u32, on: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).rupture(id, on != 0) as u32)
}

/// How many times a walking figure has itself broken through something with the strength `living_smash` gave it, since it was
/// made: counted where the break is accepted, and kept while that strength is changed or taken away. 0 for anyone else.
#[unsafe(no_mangle)]
pub extern "C" fn living_smashed(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).smashed(id))
}

/// The longest stretch without a foot on anything that reached into the last `bodies_advance`, in solver steps (120 a
/// second), with what of it came before. Counted for a walking figure from when `living_smash` first gave it strength,
/// whether it has any now or not. 0 for anyone else.
#[unsafe(no_mangle)]
pub extern "C" fn living_footless(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).footless(id))
}

/// Lets what moves pass a living thing by (#2447): 1, no other body meets it and no shot, blast, blade or fire reaches it
/// (someone's ghost: only what rolls goes through it); 2, the same until it stands in nothing; 0, no more. Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_spare(id: u32, how: u32) -> u32 {
    let how = match how {
        0 => Spared::No,
        1 => Spared::Yes,
        _ => Spared::Leaving,
    };
    INSTANCE.with_borrow_mut(|i| moving(i).spare(id, how) as u32)
}

/// Tells a living thing what to do, until it is told again or a second has gone: go, turn and rise from -1 to 1,
/// whether to roll over once and whether to jump. Returns 1 if there is such a thing.
#[unsafe(no_mangle)]
pub extern "C" fn living_drive(id: u32, go: f32, turn: f32, rise: f32, roll: i32, jump: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).drive(id, go, turn, rise, roll != 0, jump != 0) as u32)
}

/// Opt in after fitting a lift motor. Returns 0 for a missing body or incompatible motor.
#[unsafe(no_mangle)]
pub extern "C" fn enable_rotorcraft(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).enable_rotorcraft(id) as u32)
}

/// Replace the four held axes together. Only an enabled rotorcraft accepts them.
#[unsafe(no_mangle)]
pub extern "C" fn drive_rotorcraft(id: u32, collective: f32, forward: f32, lateral: f32, yaw: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).drive_rotorcraft(id, collective, forward, lateral, yaw) as u32)
}

thread_local! {
    static ROTORCRAFT_OUT: RefCell<[f32; 5]> = const { RefCell::new([0.0; 5]) };
}

/// Five floats valid until the next read: RPM, radians, damaged, clearance in cells (-1 if unknown),
/// grounded. Returns null for missing bodies and ordinary flyers.
#[unsafe(no_mangle)]
pub extern "C" fn rotorcraft_telemetry(id: u32) -> *const f32 {
    let Some(state) = INSTANCE.with_borrow_mut(|i| moving(i).rotorcraft_telemetry(id)) else {
        return std::ptr::null();
    };
    ROTORCRAFT_OUT.with_borrow_mut(|out| {
        *out = state;
        out.as_ptr()
    })
}

/// Extra driving state for a living vehicle (#28): nitrous boost (`> 0.5`), rain wetness (`0..1`), and optional
/// explicit surface grip override (`<= 0` uses `city::top`). Keeps `living_drive`'s ABI unchanged. Returns 1 if found.
#[unsafe(no_mangle)]
pub extern "C" fn living_drive_aux(id: u32, boost: f32, wetness: f32, surface_grip: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).drive_aux(id, boost, wetness, surface_grip) as u32)
}

/// Repairs a rolling vehicle's collision hull, breakaway panels, tires, and wheels lost in crashes. Returns 1 if the vehicle exists.
#[unsafe(no_mangle)]
pub extern "C" fn living_repair(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| keeping(i, |b| b.repair(id)) as u32)
}

/// Punctures wheel `wheel_idx` (`0..4`, foot index) on rolling vehicle `id`, initiating deterministic pressure bleed (#2168).
/// Returns 1 if the vehicle and attached wheel exist, 0 otherwise.
#[unsafe(no_mangle)]
pub extern "C" fn living_puncture_tire(id: u32, wheel_idx: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).puncture_tire(id, wheel_idx as usize) as u32)
}

/// Tests world-space hit point `(wx, wy, wz)` against all attached wheels' rubber tire annuli on rolling vehicle `id` (#2168).
/// Punctures the struck wheel and returns its foot index `0..3`, or `-1` if the shot missed every tire rubber annulus.
#[unsafe(no_mangle)]
pub extern "C" fn living_puncture_tire_at(id: u32, wx: f32, wy: f32, wz: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        moving(i)
            .puncture_tire_at(id, [wx, wy, wz])
            .map_or(-1, |idx| idx as i32)
    })
}

/// Whether a blow that would break a rolling vehicle spares it and marks it wrecked instead (#704, a race keeps its
/// driver in the car; LIVE flag 32 tells the page). Returns 1 if it is a rolling vehicle.
#[unsafe(no_mangle)]
pub extern "C" fn living_keep(id: u32, on: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).keep(id, on != 0) as u32)
}

/// Drives a rolling vehicle along a line itself (#712, bodies/pilot.rs): `count` f32 words in the edits room are the
/// line's x, z pairs (the world's cells), held `offset` cells right of it at `speed` cells a second. No words keep its
/// line and change the offset and speed; no words and a negative speed take the pilot off. Returns 1 if it was taken.
#[unsafe(no_mangle)]
pub extern "C" fn living_pilot(id: u32, count: usize, offset: f32, speed: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let line: Vec<f32> = i.edits.iter().take(count).map(|&w| f32::from_bits(w as u32)).collect();
        reclaim_edits_scratch(&mut i.edits);
        (line.len() == count && moving(i).pilot(id, &line, offset, speed)) as u32
    })
}

/// Has a piloted rolling vehicle follow body `lead` `gap` cells behind it along its line (#712, bodies/pilot.rs
/// `Follow`): the pilot's speed is then a cap. A negative gap stops following. Returns 1 if it has a pilot.
#[unsafe(no_mangle)]
pub extern "C" fn living_follow(id: u32, lead: u32, gap: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).follow(id, lead, gap) as u32)
}

/// Sets how much of a rolling vehicle's crumple reserve is spent, `0..1` (#704: a car put back on a race course after
/// a `living_repair` keeps part of its wear). Returns 1 if it is a rolling vehicle.
#[unsafe(no_mangle)]
pub extern "C" fn living_wear(id: u32, wear: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).set_wear(id, wear) as u32)
}

/// Add a share of a tank to a rolling vehicle (#1475).
#[unsafe(no_mangle)]
pub extern "C" fn living_refill(id: u32, share: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).refill(id, share) as u32)
}

thread_local! {
    static LIVING_DAMAGE_OUT: RefCell<[u32; bodies::LIVING_DAMAGE_WORDS]> =
        const { RefCell::new([0u32; bodies::LIVING_DAMAGE_WORDS]) };
}

/// Reads a rolling vehicle's physical damage snapshot (`LIVING_DAMAGE_WORDS` u32 words) into `living_damage_ptr()`.
/// Returns `LIVING_DAMAGE_WORDS` if found, 0 otherwise (#1151).
#[unsafe(no_mangle)]
pub extern "C" fn living_damage_get(id: u32) -> u32 {
    let Some(words) = INSTANCE.with_borrow_mut(|i| moving(i).damage_snapshot(id)) else {
        return 0;
    };
    LIVING_DAMAGE_OUT.with_borrow_mut(|out| *out = words);
    bodies::LIVING_DAMAGE_WORDS as u32
}

/// Pointer to the `LIVING_DAMAGE_WORDS` u32 words written by the last `living_damage_get`.
#[unsafe(no_mangle)]
pub extern "C" fn living_damage_ptr() -> *const u32 {
    LIVING_DAMAGE_OUT.with_borrow(|out| out.as_ptr())
}

#[cfg(feature = "test-ffi")]
thread_local! {
    static LIVING_SPEC_OUT: RefCell<[f32; bodies::LIVING_SPEC_FLOATS]> =
        const { RefCell::new([0.0f32; bodies::LIVING_SPEC_FLOATS]) };
}

/// Reads back what a rolling vehicle is in the core (`Bodies::vehicle_spec`: mass, middle of mass, moments, traits,
/// motor and held controls) into `living_spec_ptr()`. Returns how many floats, 0 if it is no rolling vehicle (#2017).
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn living_spec_get(id: u32) -> u32 {
    let Some(spec) = INSTANCE.with_borrow_mut(|i| moving(i).vehicle_spec(id)) else {
        return 0;
    };
    LIVING_SPEC_OUT.with_borrow_mut(|out| *out = spec);
    bodies::LIVING_SPEC_FLOATS as u32
}

/// Pointer to the floats written by the last `living_spec_get`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn living_spec_ptr() -> *const f32 {
    LIVING_SPEC_OUT.with_borrow(|out| out.as_ptr())
}

/// Restores a rolling vehicle's physical damage snapshot from `count` u32 words written into `edits_room` (#1151).
/// Returns 1 on success, 0 if invalid or not a rolling vehicle.
#[unsafe(no_mangle)]
pub extern "C" fn living_damage_set(id: u32, count: usize) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let words: Vec<u32> = i.edits.iter().take(count).map(|&w| w as u32).collect();
        reclaim_edits_scratch(&mut i.edits);
        if words.len() != count {
            return 0;
        }
        let clear = !i.out_pending;
        let (ok, grew) = {
            let b = moving(i);
            if clear {
                b.out.clear();
            }
            let len_before = b.out.len();
            let ok = b.restore_damage(id, &words);
            (ok, b.out.len() > len_before)
        };
        if grew {
            i.out_pending = true;
        }
        ok as u32
    })
}

/// Replays a durable structural cut (`cut_kind` 1=sphere, 2=plane, 3=capsule) on a rolling vehicle using 8 f32
/// parameters written into `edits_room` in `orig_born` local coarse coordinates, without spawning duplicate debris (#1151).
/// Returns how many words were emitted into `bodies_words` (`BORN` + `SKIN_CLIP`), or 0 if nothing was cut.
#[unsafe(no_mangle)]
pub extern "C" fn living_restore_cut(id: u32, cut_kind: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if i.edits.len() < 8 {
            reclaim_edits_scratch(&mut i.edits);
            return 0;
        }
        let mut params = [0.0f32; 8];
        for (slot, &w) in params.iter_mut().zip(i.edits.iter().take(8)) {
            *slot = f32::from_bits(w as u32);
        }
        reclaim_edits_scratch(&mut i.edits);
        let b = begin_out(i);
        b.restore_cut(id, cut_kind, params);
        b.out.len()
    })
}

/// A living thing lives no more: it is a loose body, and cells again where it comes to lie. Returns 1 if there was one.
#[unsafe(no_mangle)]
pub extern "C" fn living_end(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).end(id) as u32)
}

/// Puts a living thing at a place (its middle of mass, in cells) with a turn (a quaternion), still: where it last
/// slept, for a world that is started again. Returns 1 if there is such a thing.
#[unsafe(no_mangle)]
pub extern "C" fn living_place(id: u32, x: f32, y: f32, z: f32, qx: f32, qy: f32, qz: f32, qw: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).place(id, [x, y, z], [qx, qy, qz, qw]) as u32)
}

/// Makes someone's body (bodies/living.rs `figure`): a box so wide, tall and deep with its low corner at a place.
/// Returns how many words tell it, at `bodies_words`; `living_last` is its id. Give it a motor with `living_motor`.
#[unsafe(no_mangle)]
pub extern "C" fn living_figure(x: i32, y: i32, z: i32, wide: u32, tall: u32, deep: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.figure([wide as usize, tall as usize, deep as usize], [x, y, z]);
        b.out.len()
    })
}

/// Tells what goes on legs how to go: the way it faces (radians: its front at cos, 0, sin), forward and to its
/// right from -1 to 1, up and down for what flies, and whether to jump. Held for a second. Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_walk(id: u32, heading: f32, go: f32, side: f32, rise: f32, jump: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).walk(id, heading, go, side, rise, jump != 0) as u32)
}

/// Takes a living thing out of the world at once, leaving nothing. Returns how many words tell it, at `bodies_words`.
#[unsafe(no_mangle)]
pub extern "C" fn living_vanish(id: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.vanish(id);
        b.out.len()
    })
}

/// How a living thing falls (1 as everything does, less slowly, 0 not at all) and how high a wall it climbs when
/// told to go on against it (cells; none for steps only). Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_ways(id: u32, fall: f32, climb: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ways(id, fall, climb) as u32)
}

/// Makes a ghost (bodies/living.rs `ghost`): a box for a body that is moved elsewhere, so that what flies and falls
/// meets it. Returns its id, 0 if it could not be made. Put it where that body is with `living_place`.
#[unsafe(no_mangle)]
pub extern "C" fn living_ghost(x: i32, y: i32, z: i32, wide: u32, tall: u32, deep: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ghost([wide as usize, tall as usize, deep as usize], [x, y, z]))
}

/// Lets a ghost through one body, the car its person has just got out of, for two seconds and then until the two no
/// longer overlap. Returns 1, or 0 when either is not there.
#[unsafe(no_mangle)]
pub extern "C" fn living_through(ghost: u32, body: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).let_through(ghost, body) as u32)
}

/// A push on a living thing: so much speed added to it at once (cells a second). Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_kick(id: u32, vx: f32, vy: f32, vz: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).kick(id, [vx, vy, vz]) as u32)
}

/// Tells one living thing of a blast it was not alive for, a ball at (x, y, z): it is pushed and hurt as those that lived were, and
/// once, however soon the blast itself comes (`Bodies::blasted`). Returns 1 if the blast reached it.
#[unsafe(no_mangle)]
pub extern "C" fn living_blast(id: u32, x: i32, y: i32, z: i32, radius: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).blasted(id, [x, y, z], radius) as u32)
}

/// Marks a loose body as one that passes: come to rest it is gone and leaves no cells (a shot, not litter). Its
/// pieces pass too. Returns 1 if there is such a body.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_passing(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).list.iter_mut().find(|b| b.id == id).map(|b| b.passing = true).is_some() as u32)
}

