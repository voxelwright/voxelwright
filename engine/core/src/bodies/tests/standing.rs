//! Someone standing as a ragdoll is never at rest over nothing, and rests as before where the ground stays (#1405).
//! Whether and how they fall is the ragdoll's own (ragdoll/sim.rs): these hold whether they hang there awake or come down.
use super::*;
use crate::ragdoll::{BoneId, RagdollMode};

const DT: f32 = 1.0 / 60.0;
/// Where the road's top is (`living::tests::level`), and the top of a slab twenty cells over it.
const ROAD: i32 = 2400;
const TOP: i32 = ROAD + 24;
const AT: [i32; 2] = [2000, 4075];
/// Every one of these is looked at for this long: past `RAGDOLL_QUIET_MOST`, when one that stirs may rest as well, and not
/// until they are let go (`RAGDOLL_RETIRE`).
const LOOKED_AT: f32 = 24.0;

fn slab(x: std::ops::Range<i32>, y: std::ops::Range<i32>, k: Kind) -> Vec<Run> {
    y.flat_map(|y| (AT[1] - 12..AT[1] + 12).map(move |z| (y, z))).map(|(y, z)| Run { x0: x.start, x1: x.end, y, z, kind: k }).collect()
}

const WHOLE: std::ops::Range<i32> = AT[0] - 12..AT[0] + 12;

/// Somebody standing in the middle of the slab.
fn on_a_slab() -> Bodies {
    let mut bodies = Bodies::new();
    living::tests::level(&mut bodies);
    bodies.change(slab(WHOLE, TOP - 4..TOP, kind(CONCRETE, OWN)));
    bodies.ragdoll_spawn([AT[0] as f32, TOP as f32, AT[1] as f32], 0.0);
    bodies
}

/// The lowest of them (the world's cells).
fn low(bodies: &Bodies) -> f32 {
    bodies.origin.told(bodies.ragdolls[0].bounds().0)[1]
}

fn hips(bodies: &Bodies) -> f32 {
    bodies.origin.told(bodies.ragdolls[0].ragdoll.bones[BoneId::Pelvis.index()].pos)[1]
}

/// The seconds until they rest.
fn rests(bodies: &mut Bodies, most: f32) -> Option<f32> {
    (0..(most / DT) as usize).find_map(|frame| {
        bodies.advance(DT);
        bodies.ragdolls[0].resting().then_some((frame + 1) as f32 * DT)
    })
}

/// What they stood on is gone, and the road is the next thing under them: they are not at rest until they are down there.
fn nobody_rests_up_there(bodies: &mut Bodies, what: &str) {
    let was = hips(bodies);
    let mut told = format!("{what}: {:?}", bodies.ragdolls[0].ragdoll.mode);
    for frame in 1..=(LOOKED_AT / DT) as usize {
        bodies.advance(DT);
        let r = &bodies.ragdolls[0];
        if [30, 60, 300].contains(&frame) {
            told += &format!(", hips down {:.2} after {:.1} s ({:?}, {})", was - hips(bodies), frame as f32 * DT, r.ragdoll.mode, if r.resting() { "asleep" } else { "awake" });
        }
        if r.resting() && low(bodies) > ROAD as f32 + 1.5 {
            panic!("{told}; asleep {:.1} s after it went, {:.1} cells over the road", frame as f32 * DT, low(bodies) - ROAD as f32);
        }
    }
    println!("{told}");
}

#[test]
fn nobody_sleeps_where_their_floor_was() {
    for (layers, what) in [(4, "the floor"), (3, "its three top layers")] {
        for rested in [false, true] {
            let mut bodies = on_a_slab();
            if rested {
                assert!(rests(&mut bodies, 5.0).is_some(), "they rest on the slab");
            } else {
                for _ in 0..30 { bodies.advance(DT) }
                assert!(!bodies.ragdolls[0].resting());
            }
            bodies.change(slab(WHOLE, TOP - layers..TOP, 0));
            assert!(!bodies.ragdolls[0].resting(), "{what} went, and they woke");
            let what = format!("{what} gone from under one {}", if rested { "asleep" } else { "awake" });
            if layers == 4 {
                nobody_rests_up_there(&mut bodies, &what);
            } else {
                // (What is left of the slab is three cells down, where somebody who comes down may lie.)
                for _ in 0..(LOOKED_AT / DT) as usize {
                    bodies.advance(DT);
                    assert!(!bodies.ragdolls[0].resting() || low(&bodies) < TOP as f32 - 1.5, "{what}: asleep {:.2} cells over the rest of it", low(&bodies) - TOP as f32 + 3.0);
                }
            }
        }
    }
}

#[test]
fn nobody_sleeps_where_the_car_under_them_was() {
    for rested in [false, true] {
        for drives in [false, true] {
            let mut bodies = Bodies::new();
            let car = living::tests::level(&mut bodies)[1];
            let car = living::tests::car(&mut bodies, [AT[0] - 20, car, AT[1] - 9]);
            for _ in 0..120 { bodies.advance(DT) }
            let roof = bodies.origin.told(living::tests::the(&bodies, car).aabb().max)[1];
            bodies.ragdoll_spawn([AT[0] as f32, roof, AT[1] as f32], 0.0);
            if rested {
                assert!(rests(&mut bodies, 5.0).is_some(), "they rest on a car's roof");
            } else {
                for _ in 0..30 { bodies.advance(DT) }
            }
            if drives {
                for _ in 0..120 {
                    bodies.drive(car, 1.0, 0.0, 0.0, false, false);
                    bodies.advance(DT);
                }
                let gone = bodies.origin.told(living::tests::the(&bodies, car).aabb().min)[0] - AT[0] as f32;
                assert!(gone > 5.0, "the car is {gone:.0} cells clear of them");
            } else {
                assert!(bodies.vanish(car));
            }
            nobody_rests_up_there(&mut bodies, &format!("a car that {} under one {}", if drives { "drove off" } else { "was taken away" }, if rested { "asleep" } else { "awake" }));
        }
    }
}

/// Half a floor is a floor: with one foot on it they stand, and rest.
#[test]
fn one_foot_on_the_ground_is_enough_to_rest() {
    for rested in [false, true] {
        let mut bodies = on_a_slab();
        if rested { assert!(rests(&mut bodies, 5.0).is_some()) } else { for _ in 0..30 { bodies.advance(DT) } }
        let was = hips(&bodies);
        bodies.change(slab(AT[0]..WHOLE.end, TOP - 4..TOP, 0));
        assert!(!bodies.ragdolls[0].resting());
        let after = rests(&mut bodies, 5.0);
        println!("one foot, asleep before: {rested}: hips down {:.2}, at rest after {after:?} s", was - hips(&bodies));
        assert!(after.is_some_and(|s| s < 3.0), "at rest after {after:?} s");
    }
}

/// On good ground they rest as soon as they did: put a little too high, where the ground is never touched, struck lightly,
/// braced against a blast with both feet off the ground, on a street that climbs, on stairs, and without a foot.
#[test]
fn whoever_stands_on_good_ground_rests() {
    let flat = || { let mut b = Bodies::new(); living::tests::level(&mut b); b };
    let middle = |up: f32| [AT[0] as f32, ROAD as f32 + up, AT[1] as f32];
    let soon = |mut bodies: Bodies, what: &str, most: f32| {
        let after = rests(&mut bodies, 10.0);
        let r = &bodies.ragdolls[0];
        println!("{what}: at rest after {after:?} s, {:?}", r.ragdoll.mode);
        assert_eq!(r.ragdoll.mode, RagdollMode::Locomotion, "{what}: on their feet");
        assert!(after.is_some_and(|s| s < most), "{what}: at rest after {after:?} s");
    };
    for up in [0.0, 0.5, 0.95] {
        let mut bodies = flat();
        bodies.ragdoll_spawn(middle(up), 0.0);
        soon(bodies, &format!("{up} over the road"), 2.0);
        // Somebody drawn on longer legs than these, by whose hips they are made.
        let mut bodies = flat();
        let drawn = crate::ragdoll::Drawn { hips: middle(up + 9.6), vel: [0.0; 3], turns: [crate::ragdoll::QUAT_IDENTITY; crate::ragdoll::BONE_COUNT] };
        bodies.ragdoll_spawn_drawn(middle(up), 0.0, drawn, None);
        soon(bodies, &format!("{up} over the road on longer legs"), 2.5);
    }
    for (what, most) in [("struck", 3.0), ("braced", 5.0), ("footless", 3.0)] {
        let mut bodies = flat();
        let id = bodies.ragdoll_spawn(middle(0.0), 0.0);
        bodies.ragdoll_enable_reflexes(id);
        assert!(match what {
            "struck" => bodies.ragdoll_hit(id, BoneId::ThighL.index() as u32, [420.0, 50.0, 0.0], 0.0),
            "braced" => bodies.ragdoll_blast_cover(id, middle(-100.0), 1.0),
            _ => bodies.ragdoll_hit(id, BoneId::FootL.index() as u32, [1.0, 0.0, 0.0], 400.0) && bodies.ragdoll_hit(id, BoneId::FootR.index() as u32, [1.0, 0.0, 0.0], 400.0),
        });
        soon(bodies, what, most);
    }
    // Up a street that climbs 4% to 13%, facing every way; and on stairs, two cells up for every three along.
    for way in 0..8 {
        let yaw = way as f32 * std::f32::consts::FRAC_PI_4;
        for x in [760, 790, 1000] {
            let mut bodies = Bodies::new();
            bodies.ragdoll_spawn([x as f32, (city::ground(x, 4070) + 1) as f32, 4070.0], yaw);
            soon(bodies, &format!("on the street at {x}, turned {yaw:.1}"), 3.0);
        }
        for along in 0..3 {
            let mut bodies = flat();
            let steps = (0..12).flat_map(|s| slab(AT[0] - 18 + s * 3..AT[0] + 18, ROAD + s * 2..ROAD + s * 2 + 2, kind(CONCRETE, OWN))).collect();
            bodies.change(steps);
            bodies.ragdoll_spawn([(AT[0] + along) as f32 + 0.5, (ROAD + 14) as f32, AT[1] as f32], yaw);
            soon(bodies, &format!("on stairs, {along} along a tread, turned {yaw:.1}"), 3.0);
        }
    }
}
