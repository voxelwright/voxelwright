//! How bodies touch, come to rest and sleep (#335): one test for each fault the #304 sweep found in `Bodies::step`,
//! `keep`, `settle_islands` and what puts bodies down. Each failed on the code before its fix.
//!
//! The fixes to how bodies touch came first (#354). Those to who is held and who may sleep came with one owner for
//! both, `sleep.rs` (#370), whose bar the sleeping tests here were: thirteen failed until it was in. Three more
//! guard against faults that #354's own sleeping changes had: each says so. `sleeping.rs` holds the rest of #370's.
//!
//!   cargo test --lib contacts
use super::living::tests::{car, level, person, spot, the};
use super::*;
use crate::kinds::{BRICK, CONCRETE, OWN, STEEL, WOOD, kind};

/// The top of `level`'s road, and a place on it well clear of where its cars go.
pub(super) const ROAD: i32 = 2400;
pub(super) const X: i32 = 1200;
pub(super) const Z: i32 = 4060;

fn solid(size: [usize; 3], stuff: u8) -> Vec<Kind> {
    vec![kind(stuff, OWN); size[0] * size[1] * size[2]]
}

/// A body of one stuff with its low corner at a place, not yet moving. Returns its id.
pub(super) fn body(bodies: &mut Bodies, size: [usize; 3], stuff: u8, low: [i32; 3]) -> u32 {
    let id = bodies.next;
    bodies.next += 1;
    bodies.list.push(Body::new(id, solid(size, stuff), size, low).seat(bodies.origin));
    id
}

pub(super) fn of(bodies: &mut Bodies, id: u32) -> &mut Body {
    bodies.list.iter_mut().find(|b| b.id == id).expect("the body is there")
}

pub(super) fn has(bodies: &Bodies, id: u32) -> bool {
    bodies.list.iter().any(|b| b.id == id)
}

/// So many steps, one a call. Returns the records told. And after them nothing sleeps with nothing under it
/// (`asleep_unsupported`, #370): asked in every test here, whatever else it is about.
pub(super) fn steps(bodies: &mut Bodies, n: usize) -> Vec<u32> {
    let mut out = Vec::new();
    for _ in 0..n {
        bodies.out.clear();
        bodies.advance(STEP);
        out.extend_from_slice(&bodies.out);
    }
    let hanging = bodies.asleep_unsupported();
    assert_eq!(hanging, 0, "{hanging} bodies sleep with nothing under them: {:?}", bodies.list.iter().filter(|b| b.asleep && !b.ghostly()).map(|b| (b.id, bodies.place_of(b))).collect::<Vec<_>>());
    out
}

pub(super) fn records(out: &[u32], tag: u32) -> Vec<Vec<u32>> {
    let (mut i, mut found) = (0, Vec::new());
    while i < out.len() {
        let n = out[i + 1] as usize;
        if out[i] == tag {
            found.push(out[i + 2..i + 2 + n].to_vec());
        }
        i += 2 + n;
    }
    found
}

/// Whether any cell of the world is solid in a box.
pub(super) fn any_solid(bodies: &mut Bodies, lo: [i32; 3], hi: [i32; 3]) -> bool {
    (lo[1]..hi[1]).any(|y| (lo[2]..hi[2]).any(|z| (lo[0]..hi[0]).any(|x| bodies.ground.solid(x, y, z))))
}

/// Of more touches than are kept, every face that is touched keeps its own, spread across it: here a slab's
/// twenty-five on the road and six on a wall its front is against. Picked by how far out each was and by nothing
/// else, the road's took nearly every place and the wall kept one, at one end of it: enough to stop the slab, not to
/// stop it turning. (Two cars' touches, all of one face, were kept to one side the same way: `pileup`.)
#[test]
fn every_face_that_is_touched_keeps_its_corners() {
    let mut found: Vec<(V, V, V, f32)> = Vec::new();
    for x in -2..=2 {
        for z in -2..=2 {
            found.push(([x as f32 * 2.0, -1.0, z as f32 * 2.0], [0.0; 3], [0.0, 1.0, 0.0], 0.3));
        }
    }
    for y in 0..2 {
        for z in -1..=1 {
            found.push(([4.0, y as f32 * 0.5 - 0.5, z as f32 * 3.0], [0.0; 3], [-1.0, 0.0, 0.0], 0.1));
        }
    }
    let mut out = Vec::new();
    keep(&mut found, 0, NONE, [0.0, 0.0, 0.0, 1.0], None, &mut out);
    assert!(found.is_empty() && out.len() <= 18, "{} are kept", out.len());
    let wall: Vec<f32> = out.iter().filter(|t| t.n[0] < -0.5).map(|t| t.ra[2]).collect();
    assert!(wall.contains(&-3.0) && wall.contains(&3.0), "the wall keeps a touch at each end of it: it keeps those at z {wall:?}");
    let road: Vec<[f32; 2]> = out.iter().filter(|t| t.n[1] > 0.5).map(|t| [t.ra[0], t.ra[2]]).collect();
    for corner in [[4.0, 4.0], [-4.0, 4.0], [4.0, -4.0], [-4.0, -4.0]] {
        assert!(road.contains(&corner), "the road keeps the slab's corner at {corner:?}: it keeps {road:?}");
    }
}

/// A small box let fall on the road is eased out of it no further than it is in. Eased out once for every one of
/// its touches, it was put up to half a cell over the road in the step it landed, and hung there.
#[test]
fn a_small_box_that_lands_is_not_lifted_off_the_road() {
    for (size, drop) in [[2usize, 2, 2], [3, 3, 3], [3, 4, 3]].into_iter().flat_map(|size| [20, 30, 45, 60].map(|drop| (size, drop))) {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let id = body(&mut bodies, size, BRICK, [X, ROAD + drop, Z]);
        let under = |b: &Body| b.pos[1] - size[1] as f32 / 2.0 - ROAD as f32;
        let (mut landed, mut worst) = (false, f32::MIN);
        for _ in 0..160 {
            let was = under(the(&bodies, id));
            steps(&mut bodies, 1);
            if !has(&bodies, id) {
                break;
            }
            let b = the(&bodies, id);
            landed |= b.apart == 0.0;
            // How far it was moved in the step beyond what its speed moved it: the easing. It fell flat, so its
            // underside is as far under the road as it is in.
            let eased = under(b) - was - b.vel[1] * STEP;
            worst = worst.max(eased - (-was).max(0.0));
        }
        assert!(landed, "{size:?} from {drop}: it reached the road");
        assert!(worst < 0.02, "{size:?} from {drop}: it was eased {worst:.2} cells further than out of the road");
    }
}

/// A plank that comes down on a parked car's roof and lies still there is not put down as cells: it sleeps on the
/// car. When the car drives off it comes down with it, and nothing is left hanging where the roof was.
#[test]
fn what_lies_on_a_parked_car_is_not_left_hanging_when_the_car_drives_off() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    assert!(the(&bodies, id).asleep, "the car is parked and asleep");
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let plank = body(&mut bodies, [10, 2, 6], WOOD, [low[0] + 16, roof + 6, low[2] + 6]);
    steps(&mut bodies, 480);
    assert!(has(&bodies, plank), "the plank lies on the roof as a body still, not as cells of the world");
    assert_eq!(bodies.busy(), 0, "and sleeps there with the car");
    let over = ([low[0] - 4, ROAD + 5, low[2] - 4], [low[0] + 50, ROAD + 30, low[2] + 24]);
    assert!(!any_solid(&mut bodies, over.0, over.1), "nothing of the world is over the road where the car stands");
    for _ in 0..240 {
        bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        steps(&mut bodies, 1);
    }
    steps(&mut bodies, 360);
    assert!(spot(&bodies, id)[0] > (low[0] + 200) as f32, "the car drove off");
    assert!(!any_solid(&mut bodies, over.0, over.1), "and nothing hangs where its roof was");
}

/// Masonry that comes to rest on a car stays on it, a body: it is neither made cells of the world on its roof nor,
/// askew, poured as rubble down through the car onto the road.
#[test]
fn rubble_on_a_parked_car_is_not_poured_through_it() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let lump = body(&mut bodies, [8, 3, 6], BRICK, [low[0] + 17, roof + 4, low[2] + 6]);
    // Askew, so that put down it would be poured (`pours`).
    of(&mut bodies, lump).rot = [0.0, 0.0, 0.17, 0.985];
    steps(&mut bodies, 480);
    let under = ([low[0] + 2, ROAD, low[2] + 2], [low[0] + 40, ROAD + 3, low[2] + 16]);
    let roofed = any_solid(&mut bodies, [low[0] - 4, ROAD + 5, low[2] - 4], [low[0] + 50, ROAD + 30, low[2] + 24]);
    let poured = any_solid(&mut bodies, under.0, under.1);
    assert!(has(&bodies, lump) && !roofed && !poured, "it is on the car still, a body: {}; cells of the world over the road there: {roofed}; rubble on the road under the car: {poured}", has(&bodies, lump));
}

/// A shot that lands hard leaves the road at an eighth of the speed it came down at. The bounce was worked out
/// from what closing each round had left, so the second round took the first's bounce back, and it landed dead.
#[test]
fn what_lands_hard_bounces() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let id = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 1, Z]);
    of(&mut bodies, id).vel = [0.0, -100.0, 0.0];
    let mut up = f32::MIN;
    for _ in 0..6 {
        steps(&mut bodies, 1);
        up = up.max(the(&bodies, id).vel[1]);
    }
    assert!(up > 9.0 && up < 14.0, "down at 100 cells a second, it left the road at {up:.2} (an eighth is 12)");
}

/// A body lying on the road that is struck again is told of each time (`STRUCK`), at the speed it was struck at.
/// The speed kept for a touch was read again after the pushes kept from the step before had been given back to
/// it, by when a body at rest was closing at next to nothing: a second blow was silent.
#[test]
fn a_second_blow_on_what_lies_on_the_road_is_told() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let id = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD, Z]);
    steps(&mut bodies, 12);
    // Blow on blow, a step apart: each starts from the push the last one ended with.
    for blow in 0..3 {
        of(&mut bodies, id).vel = [0.0, -30.0, 0.0];
        let out = steps(&mut bodies, 1);
        let told: Vec<f32> = records(&out, STRUCK).iter().filter(|s| s[0] == id).map(|s| f32::from_bits(s[5])).collect();
        assert!(told.iter().any(|&speed| speed > 25.0), "blow {blow}: struck down at 30 cells a second as it lay, it was told of at {told:?}");
    }
}

/// Wood afloat on the sea, touching nothing, is not put down as cells of the world at the waterline for being old
/// and slow. It floats, and in the end is gone, leaving nothing.
#[test]
fn wood_afloat_is_not_frozen_at_the_waterline() {
    let mut bodies = Bodies::new();
    // Far out over deep water: the sea is put two hundred cells over the highest ground there.
    let (x, z) = (700, 9000);
    let sea = (-8..16).flat_map(|dx| (-8..16).map(move |dz| city::ground(x + dx, z + dz))).max().unwrap() + 200;
    bodies.set_env(Some(sea as f32), 0.0);
    let id = body(&mut bodies, [4, 2, 4], WOOD, [x, sea - 1, z]);
    steps(&mut bodies, 12 * 120);
    let about = ([x - 8, sea - 12, z - 8], [x + 16, sea + 12, z + 16]);
    assert!(has(&bodies, id), "after twelve seconds it floats still, a body");
    assert!((spot(&bodies, id)[1] - sea as f32).abs() < 3.0, "at the waterline ({:.1} from it)", spot(&bodies, id)[1] - sea as f32);
    assert!(!any_solid(&mut bodies, about.0, about.1), "and no cells of the world are there");
    steps(&mut bodies, 16 * 120);
    assert!(!has(&bodies, id), "old, it is gone");
    assert!(!any_solid(&mut bodies, about.0, about.1), "and has left no cells in the water");
}

/// Two cars parked bumper to bumper, touching, both sleep. Each was put to sleep by itself and woken in the same
/// step by the other, which was not yet asleep, and began its second of quiet again: neither ever slept.
#[test]
fn two_parked_cars_that_touch_both_sleep() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    // The second is parked half a second after the first: their seconds of quiet do not end together.
    let first = car(&mut bodies, low);
    steps(&mut bodies, 60);
    let ids = [first, car(&mut bodies, [low[0] + 41, low[1], low[2]])];
    let mut touched = false;
    for _ in 0..8 * 120 {
        steps(&mut bodies, 1);
        touched |= !bodies.parted.is_empty();
        if bodies.busy() == 0 {
            break;
        }
    }
    assert!(touched, "the two touch");
    assert_eq!(bodies.busy(), 0, "and in eight seconds both are asleep ({} are not)", ids.iter().filter(|&&id| !the(&bodies, id).asleep).count());
    let apart = spot(&bodies, ids[1])[0] - spot(&bodies, ids[0])[0];
    assert!(apart < 42.5, "still bumper to bumper ({apart:.2} between their middles)");
}

/// A slab that falls onto a sleeping crate wakes it, and in that same step the crate stands on the road as the
/// slab strikes it. Woken only after the road had been asked of, it had nothing under it for that step and was
/// driven into the road.
#[test]
fn a_sleeper_struck_from_above_stands_on_the_road_in_the_step_it_wakes() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let crate_ = body(&mut bodies, [6, 6, 6], STEEL, [X, ROAD, Z]);
    of(&mut bodies, crate_).persist_sleep = true;
    steps(&mut bodies, 240);
    assert!(the(&bodies, crate_).asleep, "the crate sleeps on the road");
    let was = spot(&bodies, crate_)[1];
    let slab = body(&mut bodies, [10, 4, 10], STEEL, [X - 2, ROAD + 7, Z - 2]);
    of(&mut bodies, slab).vel = [0.0, -60.0, 0.0];
    let (mut lowest, mut fastest, mut met) = (was, 0.0f32, false);
    for _ in 0..12 {
        steps(&mut bodies, 1);
        let b = the(&bodies, crate_);
        met |= !b.asleep;
        (lowest, fastest) = (lowest.min(b.pos[1]), fastest.min(b.vel[1]));
    }
    assert!(met, "the slab came down on the crate and woke it");
    assert!(was - lowest < 0.05 && fastest > -3.0, "the crate was driven {:.3} cells into the road, at {fastest:.1} cells a second", was - lowest);
}

/// Someone who gets out of a car (#2447) goes through that car until they are out of it, and is met by everything else
/// from the first moment: getting out is not a way not to be hit. Once out, and two seconds on, they meet that car as well.
#[test]
fn a_ghost_goes_through_the_car_it_got_out_of_and_nothing_else() {
    let shoved = |through: bool| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let (id, other) = (car(&mut bodies, low), car(&mut bodies, [low[0] + 80, low[1], low[2]]));
        steps(&mut bodies, 300);
        let (at, beside) = (spot(&bodies, id), spot(&bodies, other));
        let ghost = bodies.ghost(super::living::tests::PERSON, [low[0], low[1], low[2] + 200]);
        assert!(bodies.place(ghost, [at[0], at[1] + 2.0, at[2] + 6.0], [0.0, 0.0, 0.0, 1.0]));
        if through {
            assert!(bodies.let_through(ghost, id), "they overlap");
        }
        of(&mut bodies, id).rouse();
        for k in 0..60 {
            assert!(bodies.place(ghost, [at[0], at[1] + 2.0, at[2] + 6.0 + k as f32 * 0.02], [0.0, 0.0, 0.0, 1.0]));
            steps(&mut bodies, 2);
        }
        (bodies, id, other, ghost, at, beside)
    };
    let (bodies, id, .., at, _) = shoved(false);
    let pushed = sub(spot(&bodies, id), at);
    assert!(dot(pushed, pushed).sqrt() > 1.0, "a ghost in a car's side shoves it: {pushed:?}");

    let (mut bodies, id, other, ghost, at, beside) = shoved(true);
    let pushed = sub(spot(&bodies, id), at);
    assert!(dot(pushed, pushed).sqrt() < 0.2, "the car they are getting out of stays: {pushed:?}");
    // A shot at them in the car's side strikes them, and so does another car.
    let stood = spot(&bodies, ghost);
    bodies.throw_ball([stood[0], stood[1] + 5.0, stood[2] + 60.0], [0.0, 0.0, -400.0], 1, kind(STEEL, OWN));
    let out = steps(&mut bodies, 30);
    assert!(records(&out, TOOK).iter().any(|t| t[0] == ghost), "a shot meets them meanwhile");
    assert!(bodies.place(ghost, [beside[0], beside[1] + 2.0, beside[2] + 6.0], [0.0, 0.0, 0.0, 1.0]));
    steps(&mut bodies, 60);
    let moved = sub(spot(&bodies, other), beside);
    assert!(dot(moved, moved).sqrt() > 1.0, "another car is not gone through: {moved:?}");
    // They have been out of the first one since, and their two seconds are over: it is met like any other.
    steps(&mut bodies, super::living::THROUGH_STEPS as usize);
    let at = spot(&bodies, id);
    assert!(bodies.place(ghost, [at[0], at[1] + 2.0, at[2] + 6.0], [0.0, 0.0, 0.0, 1.0]));
    steps(&mut bodies, 60);
    let moved = sub(spot(&bodies, id), at);
    assert!(dot(moved, moved).sqrt() > 1.0, "and once out of it, theirs is not either: {moved:?}");
    assert!(!bodies.let_through(ghost, 9999), "a car that is gone lets nobody through");
}

/// A car left at speed goes past the one who got out of it (#2447): the world has it behind the place they stepped out to,
/// so the two are apart at first and it is still coming. Anybody else in its way is struck.
#[test]
fn a_car_left_at_speed_does_not_run_down_who_got_out_of_it() {
    let took = |theirs: bool| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        steps(&mut bodies, 300);
        let at = spot(&bodies, id);
        let ghost = bodies.ghost(super::living::tests::PERSON, [low[0], low[1], low[2] + 200]);
        assert!(bodies.place(ghost, [at[0] + 40.0, at[1] + 2.0, at[2]], [0.0, 0.0, 0.0, 1.0]));
        if theirs {
            assert!(bodies.let_through(ghost, id), "they are let through it, though the two are apart");
        }
        assert!(bodies.kick(id, [150.0, 0.0, 0.0]));
        let out = steps(&mut bodies, 120);
        assert!(theirs == (spot(&bodies, id)[0] > at[0] + 60.0), "it goes past its own driver, and stops at anybody else");
        records(&out, TOOK).iter().filter(|t| t[0] == ghost).count()
    };
    assert_eq!(took(true), 0, "their own car does not strike them");
    assert!(took(false) > 0, "and somebody else it does");
}

/// Someone moved from elsewhere (a ghost) who walks into a parked car meets it: the car wakes, and the solver
/// steps. A ghost is always asleep, two sleepers are not tried against each other, and nothing steps while all
/// sleep: they went through it.
#[test]
fn a_ghost_put_into_a_sleeping_car_wakes_it() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    let ghost = bodies.ghost(super::living::tests::PERSON, [low[0], low[1], low[2] + 200]);
    steps(&mut bodies, 300);
    assert!(the(&bodies, id).asleep && bodies.busy() == 0, "the car is parked and asleep");
    let at = spot(&bodies, id);
    // Walking into its side, a cell or two in.
    assert!(bodies.place(ghost, [at[0], at[1] + 2.0, at[2] + 9.5], [0.0, 0.0, 0.0, 1.0]));
    bodies.out.clear();
    bodies.advance(1.0 / 60.0);
    assert!(bodies.steps > 0, "the solver steps");
    assert!(!the(&bodies, id).asleep, "and the car is awake to be struck");
    let mut out = Vec::new();
    for k in 0..30 {
        assert!(bodies.place(ghost, [at[0], at[1] + 2.0, at[2] + 9.5 - k as f32 * 0.1], [0.0, 0.0, 0.0, 1.0]));
        out.extend(steps(&mut bodies, 2));
    }
    assert!(spot(&bodies, id)[2] < at[2] - 0.5 || !records(&out, TOOK).is_empty(), "walked into, the car gives way or the ghost is told of the blow");
    // One who stands by it and does not move leaves it to sleep again.
    let stood = spot(&bodies, ghost);
    for _ in 0..360 {
        assert!(bodies.place(ghost, stood, [0.0, 0.0, 0.0, 1.0]));
        steps(&mut bodies, 2);
    }
    assert!(the(&bodies, id).asleep, "with the ghost standing by it, the car sleeps again");
}

/// A plank that hangs still from a rope sleeps. What hung on a joint was neither put down nor ever ready to sleep,
/// and kept the solver stepping for good.
#[test]
fn what_hangs_still_on_a_rope_sleeps() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let plank = body(&mut bodies, [6, 1, 2], WOOD, [X, ROAD + 60, Z]);
    let hook = [(X + 3) as f32, (ROAD + 80) as f32, Z as f32 + 1.0];
    let rope = bodies.add_rope(0, plank, hook, [(X + 3) as f32, (ROAD + 60) as f32 + 0.5, Z as f32 + 1.0], 20.0, 0.0);
    assert_ne!(rope, 0);
    steps(&mut bodies, 10 * 120);
    assert!(has(&bodies, plank), "the plank hangs yet");
    assert_eq!(bodies.busy(), 0, "and after ten seconds it sleeps");
    let hung = spot(&bodies, plank)[1];
    assert!((hung - (ROAD + 60) as f32).abs() < 2.0, "where the rope holds it ({:.1} from where it was hung)", hung - (ROAD + 60) as f32);
    // And the rope cut, it wakes and comes down.
    assert!(bodies.joints.remove(rope));
    bodies.wake_body_id(plank);
    steps(&mut bodies, 180);
    assert!(!has(&bodies, plank) || spot(&bodies, plank)[1] < hung - 20.0, "let go, it falls");
}

/// A box a cell each way about a place, for asking which bodies are there (`broadphase_query_aabb`).
fn near(p: V) -> Aabb {
    Aabb::new([p[0] - 1.0, p[1] - 1.0, p[2] - 1.0], [p[0] + 1.0, p[1] + 1.0, p[2] + 1.0])
}

/// What is asked of where bodies are (`broadphase_query_aabb`) is answered from where they are now: a living thing
/// that has been put somewhere else is found there. `place` did not say that what had been built was out of date
/// (after a call that steps it is not: `advance` builds it again).
#[test]
fn where_bodies_are_is_asked_afresh_after_one_is_put_somewhere_else() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 30);
    let at = spot(&bodies, id);
    assert!(bodies.place(id, [at[0] + 500.0, at[1], at[2]], [0.0, 0.0, 0.0, 1.0]));
    let (index, mut hits) = (bodies.list.iter().position(|b| b.id == id).unwrap(), Vec::new());
    bodies.broadphase_query_aabb(near(the(&bodies, id).pos), &mut hits);
    assert!(hits.contains(&index), "put 50 m on, the car is found where it is: {hits:?}");
}

/// And after someone has gone (`vanish`) and someone else has come (`figure`), each is found where they are: the list
/// is as long as it was and holds other things. `vanish` did not say that what had been built was out of date, and
/// the newcomer was looked for where the one before had been.
#[test]
fn where_bodies_are_is_asked_afresh_after_one_goes_and_another_comes() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let walker = person(&mut bodies, [low[0], low[1], low[2] + 60], 45.0);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 30);
    assert!(bodies.vanish(walker));
    let comer = bodies.figure(super::living::tests::PERSON, [low[0] + 400, low[1], low[2] + 60]);
    assert_ne!(comer, 0);
    let mut hits = Vec::new();
    for id in [comer, id] {
        let index = bodies.list.iter().position(|b| b.id == id).unwrap();
        bodies.broadphase_query_aabb(near(the(&bodies, id).pos), &mut hits);
        assert_eq!(hits, vec![index], "one went and one came: body {id} is found where it is, and nothing else there");
    }
}

/// And after a body has been cut away to nothing (`carve_sphere`) and a ball thrown (`throw_ball`), the ball is
/// found where it is: again the list is as long as it was. `throw_ball` did not say that what had been built was out
/// of date, and the ball was looked for where another body had been.
#[test]
fn where_bodies_are_is_asked_afresh_after_one_is_cut_away_and_a_ball_is_thrown() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let block = body(&mut bodies, [3, 3, 3], WOOD, [X, ROAD + 40, Z]);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 30);
    let at = spot(&bodies, block);
    assert!(bodies.carve_sphere(block, at, 8.0) > 0 && !has(&bodies, block), "the block is cut away, all of it");
    let from = spot(&bodies, id);
    bodies.throw_ball([from[0] + 300.0, from[1] + 80.0, from[2] + 100.0], [0.0; 3], 2, kind(BRICK, OWN));
    let (index, ball) = (bodies.list.len() - 1, bodies.list.last().unwrap().pos);
    let mut hits = Vec::new();
    bodies.broadphase_query_aabb(near(ball), &mut hits);
    assert_eq!(hits, vec![index], "the ball is found where it is, and nothing else there");
}

/// A living thing taken out of the world lets go of what was tied to it: the rope from a hook to a car is broken
/// when the car goes. `vanish` left the rope whole, tied to a body that was no more.
#[test]
fn a_living_thing_that_vanishes_lets_go_of_the_rope_to_it() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    let at = spot(&bodies, id);
    let rope = bodies.add_rope(0, id, [at[0], at[1] + 60.0, at[2]], [at[0], at[1] + 4.0, at[2]], 80.0, 0.0);
    assert_ne!(rope, 0);
    assert!(bodies.joints.get(rope).is_some_and(|j| !j.broken), "the rope holds while the car is there");
    assert!(bodies.vanish(id));
    assert!(bodies.joints.get(rope).is_none_or(|j| j.broken), "the car gone, the rope to it is let go");
}

/// And what slept on it wakes and comes down: a crate asleep on the roof of a sleeping car, when the car is taken
/// out of the world. `vanish` wakes nothing, and the crate sleeps on in the air where the roof was. (Tied by a rope
/// first, the car and the crate were awake when it went, the rope having woken them: that hid this.)
#[test]
fn what_sleeps_on_a_living_thing_that_vanishes_comes_down() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let crate_ = body(&mut bodies, [6, 3, 6], WOOD, [low[0] + 17, roof + 3, low[2] + 6]);
    of(&mut bodies, crate_).persist_sleep = true;
    steps(&mut bodies, 480);
    assert!(the(&bodies, crate_).asleep && the(&bodies, id).asleep, "the crate sleeps on the sleeping car");
    let lay = spot(&bodies, crate_)[1];
    assert!(bodies.vanish(id));
    steps(&mut bodies, 120);
    assert!(!has(&bodies, crate_) || spot(&bodies, crate_)[1] < lay - 3.0, "the car gone, the crate comes down: it lay at {lay:.2} and is at {:.2}, asleep: {}", spot(&bodies, crate_)[1], the(&bodies, crate_).asleep);
}

/// A lump lands on a big panel that is coming down, as it does on the world (`SMALL`). Every lump was passed
/// through every body that was not alive.
#[test]
fn a_lump_lands_on_a_big_panel() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let panel = body(&mut bodies, [20, 2, 20], WOOD, [X, ROAD + 300, Z]);
    let lump = body(&mut bodies, [3, 3, 3], BRICK, [X + 8, ROAD + 304, Z + 8]);
    of(&mut bodies, lump).lump = true;
    of(&mut bodies, lump).limit_points(LUMP_POINTS);
    of(&mut bodies, lump).vel = [0.0, -40.0, 0.0];
    for _ in 0..40 {
        steps(&mut bodies, 1);
        let over = spot(&bodies, lump)[1] - spot(&bodies, panel)[1];
        assert!(over > 1.5, "the lump's middle is {over:.2} cells over the panel's: it has gone into it");
    }
}

/// What is told of a living thing (`LIVE`) counts its own touches. They were counted by its place in the list, after
/// that step had shuffled the list: in the step another body came to rest, a person standing clear of everything
/// was told with that body's touches.
#[test]
fn a_living_thing_is_told_with_its_own_touches() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    // First in the list, a block that comes to rest; then the person, who moves into its place when it does.
    let block = body(&mut bodies, [4, 2, 4], BRICK, [low[0] + 60, ROAD, low[2]]);
    let walker = person(&mut bodies, [low[0], low[1], low[2]], 45.0);
    let (mut rested, mut counts) = (false, Vec::new());
    for _ in 0..100 {
        let out = steps(&mut bodies, 1);
        rested |= !has(&bodies, block);
        counts.extend(records(&out, LIVE).iter().flat_map(|r| r.chunks(12).filter(|l| l[0] == walker).map(|l| l[3]).collect::<Vec<_>>()));
    }
    assert!(rested && !counts.is_empty(), "the block came to rest while the person stood awake");
    let usual = counts[counts.len() / 2];
    assert!(counts[20..].iter().all(|&c| c == usual), "standing still, the person has {usual} touches a step; told {:?}", &counts[20..]);
}

/// What slides is slowed as much whichever way it slides. Held across a touch along two ways each by itself, what
/// slid cornerwise to them was held by both, half as hard again.
#[test]
fn what_slides_is_slowed_the_same_whichever_way_it_goes() {
    let slid = |way: V| {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let id = body(&mut bodies, [6, 2, 6], BRICK, [X, ROAD, Z]);
        steps(&mut bodies, 6);
        of(&mut bodies, id).vel = scale(way, 60.0);
        steps(&mut bodies, 24);
        let v = the(&bodies, id).vel;
        (v[0] * v[0] + v[2] * v[2]).sqrt()
    };
    let (along, across) = (slid([1.0, 0.0, 0.0]), slid([std::f32::consts::FRAC_1_SQRT_2, 0.0, std::f32::consts::FRAC_1_SQRT_2]));
    assert!(along > 30.0 && along < 55.0, "sliding at 60 along x it is at {along:.1} after a fifth of a second");
    assert!((along - across).abs() < 2.0, "and cornerwise at {across:.1}: as much slower");
}

/// The pushes kept from one step start the next (`ManifoldCache`), and that is counted: a crate at rest starts each
/// touch that pushed in the step before from what it pushed. (A touch that did not push keeps nothing, and counts
/// as a miss.) The counts were only ever added to by a solver nothing called.
#[test]
fn touches_at_rest_start_from_the_pushes_kept_and_are_counted() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let id = body(&mut bodies, [6, 6, 6], STEEL, [X, ROAD, Z]);
    of(&mut bodies, id).persist_sleep = true;
    steps(&mut bodies, 20);
    let (hits, misses) = (bodies.manifold_cache.warm_hits(), bodies.manifold_cache.warm_misses());
    assert!(hits > 40, "twenty steps at rest: {hits} touches started from a kept push, {misses} had none");
}

/// Of two big bodies that touch, which is first does not change when another body is taken out of the list, so
/// their touches keep their keys and the pushes kept for them. It went by place in the list, and with a third
/// body gone every touch of the pair began again from nothing.
#[test]
fn a_pair_keeps_its_pushes_when_another_body_is_taken_away() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let walker = person(&mut bodies, [low[0], low[1], low[2]], 45.0);
    let under = body(&mut bodies, [8, 4, 8], STEEL, [X, ROAD, Z]);
    let upper = body(&mut bodies, [6, 4, 6], STEEL, [X + 1, ROAD + 4, Z + 1]);
    for id in [under, upper] {
        of(&mut bodies, id).persist_sleep = true;
    }
    steps(&mut bodies, 24);
    assert!(!the(&bodies, upper).asleep, "the two are awake yet");
    let kept = bodies.manifold_cache.len();
    // The person goes: the last body in the list takes its place, ahead of the one it lies on.
    assert!(bodies.vanish(walker));
    steps(&mut bodies, 1);
    // (What is kept is kept a step longer than it is used: keys that changed are there beside those they were.)
    let after = bodies.manifold_cache.len();
    assert!(after <= kept + 1, "{kept} pushes were kept for the two; the step after, {after}: the pair's were kept again under other keys");
}

/// The oldest loose body, put out to make room (`retire_oldest_debris`), wakes what sleeps with it: a crate that
/// lay on it comes down. It was left asleep in the air. (`under` is loose on a persistent pad while `upper` is a
/// persistent crate, so `under` is protected while asleep under `upper`; stirred awake, retiring `under` wakes `upper`.)
#[test]
fn what_lay_on_a_body_that_is_put_out_wakes() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let pad = body(&mut bodies, [12, 4, 12], STEEL, [X - 2, ROAD, Z - 2]);
    let under = body(&mut bodies, [8, 4, 8], STEEL, [X, ROAD + 4, Z]);
    let upper = body(&mut bodies, [6, 4, 6], STEEL, [X + 1, ROAD + 8, Z + 1]);
    for id in [pad, upper] {
        of(&mut bodies, id).persist_sleep = true;
    }
    steps(&mut bodies, 360);
    assert!(the(&bodies, pad).asleep && the(&bodies, under).asleep && the(&bodies, upper).asleep, "the stack sleeps");
    assert!(!bodies.retire_oldest_debris(), "loose body supporting a persistent sleeper is not retired while asleep");
    of(&mut bodies, under).rouse();
    assert!(the(&bodies, upper).asleep);
    assert!(bodies.retire_oldest_debris());
    assert!(!has(&bodies, under), "the awake loose lower is put out");
    assert!(!the(&bodies, upper).asleep, "and the upper wakes");
}

/// A plank asleep on a parked car is still on the car in the step something else wakes them, however long it has
/// been about: it stays a body (or, old, goes as dust), and nothing of it is left over the road when the car drives
/// off. Woken by what struck the car, it had what it touched cleared after the car had been found under it, leant on
/// nothing for that step, and after eight seconds about was put down as cells of the world on the roof.
#[test]
fn what_sleeps_on_a_parked_car_is_not_put_down_on_its_roof_when_they_are_woken() {
    for age in [10.0, 25.0] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        steps(&mut bodies, 300);
        let roof = spot(&bodies, id)[1] as i32 + 4;
        let plank = body(&mut bodies, [10, 2, 6], WOOD, [low[0] + 16, roof + 6, low[2] + 6]);
        steps(&mut bodies, 480);
        assert!(has(&bodies, plank) && the(&bodies, plank).asleep && the(&bodies, id).asleep, "the plank sleeps on the sleeping car");
        of(&mut bodies, plank).age = age;
        // A block of steel let fall on the bonnet wakes the car, and the plank with it.
        let block = body(&mut bodies, [3, 3, 3], STEEL, [low[0] + 34, roof + 6, low[2] + 8]);
        let over = ([low[0] - 4, ROAD + 5, low[2] - 4], [low[0] + 50, ROAD + 30, low[2] + 24]);
        let mut woke = false;
        for _ in 0..240 {
            steps(&mut bodies, 1);
            woke |= !the(&bodies, id).asleep;
            assert!(!any_solid(&mut bodies, over.0, over.1), "{age} seconds old: cells of the world are over the road where the car stands (the plank is a body still: {})", has(&bodies, plank));
        }
        assert!(woke, "the block woke the car");
        assert!(age > 20.0 || has(&bodies, plank), "ten seconds old, the plank is a body still");
        for _ in 0..240 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            steps(&mut bodies, 1);
        }
        steps(&mut bodies, 360);
        assert!(spot(&bodies, id)[0] > (low[0] + 200) as f32, "the car drove off");
        assert!(!any_solid(&mut bodies, over.0, over.1), "{age} seconds old: nothing hangs where the roof was");
        let _ = block;
    }
}

/// A plank that swings on a rope goes on swinging: it is not stopped at the end of a swing for being slow there.
/// What hung on a joint was still when it was slower than a speed that grew with its age, touching nothing; six
/// seconds old it was stopped 45 degrees off the rope's hook, in the air, and slept there.
///
/// (That was #354's own sleeping of what hangs on a joint. What hangs sleeps now only once it is slow enough for
/// long enough to be at rest, `sleep.rs`: this is its guard, with `sleeping.rs`'s smaller swings.)
#[test]
fn what_swings_on_a_rope_is_not_stopped_in_its_swing() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let plank = body(&mut bodies, [6, 1, 2], WOOD, [X, ROAD + 60, Z]);
    let hook = [(X + 3) as f32, (ROAD + 80) as f32, Z as f32 + 1.0];
    assert_ne!(bodies.add_rope(0, plank, hook, [(X + 3) as f32, (ROAD + 60) as f32 + 0.5, Z as f32 + 1.0], 20.0, 0.0), 0);
    // Set swinging as far as 50 degrees off: the speed that carries a weight on 20 cells of rope that high.
    of(&mut bodies, plank).vel = [37.4, 0.0, 0.0];
    let (mut widest, mut fastest) = (0.0f32, 0.0f32);
    for step in 0..14 * 120 {
        steps(&mut bodies, 1);
        let b = the(&bodies, plank);
        let from = sub(spot(&bodies, plank), hook);
        let off = (from[0] * from[0] + from[2] * from[2]).sqrt().atan2(-from[1]).to_degrees();
        assert!(!b.asleep, "after {:.1} seconds it sleeps, {off:.0} degrees off hanging straight", step as f32 / 120.0);
        if step >= 11 * 120 {
            (widest, fastest) = (widest.max(off), fastest.max(dot(b.vel, b.vel).sqrt()));
        }
    }
    assert!(widest > 30.0 && fastest > 20.0, "after eleven seconds it swings yet: {widest:.0} degrees off at most, {fastest:.0} cells a second");
}

/// Whether a block of one stuff that comes down at a speed breaks: flat, on a corner (the line from its low corner
/// to its high one upright), or on an edge (the same of its end face).
fn lands_and_breaks(size: [usize; 3], stuff: u8, speed: f32, how: &str) -> bool {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    // The road there made a metre and a half thick: what lands fast goes through `level`'s two cells in a step.
    let bed: Vec<Run> = (ROAD - 15..ROAD).flat_map(|y| (Z - 30..Z + 50).map(move |z| Run { x0: X - 30, x1: X + 50, y, z, kind: kind(crate::kinds::ASPHALT, OWN) })).collect();
    bodies.ground.push(Edit::Runs(bed), false, None);
    let id = body(&mut bodies, size, stuff, [X, ROAD + 1, Z]);
    let b = of(&mut bodies, id);
    if how != "flat" {
        let d = unit([size[0] as f32, size[1] as f32, if how == "on an edge" { 0.0 } else { size[2] as f32 }]);
        let (axis, half) = (unit(cross(d, [0.0, 1.0, 0.0])), d[1].acos() * 0.5);
        b.rot = [axis[0] * half.sin(), axis[1] * half.sin(), axis[2] * half.sin(), half.cos()];
    }
    let lowest = (0..8).map(|k| [0, 1, 2].map(|a| if k >> a & 1 == 0 { 0.0 } else { size[a] as f32 })).map(|c| turn(b.rot, sub(c, b.com))[1]).fold(f32::MAX, f32::min);
    b.pos[1] = ROAD as f32 + 0.3 - lowest;
    b.vel = [0.0, -speed, 0.0];
    (0..10).any(|_| records(&steps(&mut bodies, 1), BROKE).iter().any(|r| r[0] == id))
}

#[test]
fn a_body_knocked_apart_in_a_step_is_counted() {
    assert!(lands_and_breaks([8, 4, 8], BRICK, 160.0, "flat"));
    let told = super::stats::told();
    assert_eq!(told.fractures, 1, "{told:?}");
    assert!(told.born >= 2, "{told:?}");
}

/// How fast masonry has to come down to break: brick that lands flat at 15 m/s and concrete at 22, on an edge at
/// 11 and 19, and on a corner at 5 and 7 (before #335: 14 to 16 and 23, 11 to 12 and 16, 5 and 7). The knock a
/// face took was made its push shared among the touches kept of it, sixteen for any face of a block: brick then
/// broke at 39 m/s flat or on an edge, and concrete at 40 or, on a corner, not at all.
#[test]
fn masonry_breaks_at_the_speeds_it_did_flat_on_an_edge_and_on_a_corner() {
    // For each way of landing: the fastest it lands and is whole, and the slowest it lands and breaks (cells a second).
    for (name, size, stuff, flat, edge, corner) in [
        ("a brick block 8 x 4 x 8", [8usize, 4, 8], BRICK, [130.0, 160.0], [90.0, 120.0], [40.0, 50.0]),
        ("a brick block 4 x 4 x 4", [4, 4, 4], BRICK, [130.0, 160.0], [90.0, 120.0], [40.0, 50.0]),
        ("a concrete slab 20 x 3 x 20", [20, 3, 20], CONCRETE, [200.0, 230.0], [160.0, 200.0], [60.0, 70.0]),
    ] {
        for (how, [whole, broken]) in [("flat", flat), ("on an edge", edge), ("on a corner", corner)] {
            assert!(!lands_and_breaks(size, stuff, whole, how), "{name} that lands {how} at {whole} cells a second is whole");
            assert!(lands_and_breaks(size, stuff, broken, how), "{name} that lands {how} at {broken} cells a second breaks");
        }
    }
}

/// Someone who falls is not thrown back up by the ground. Every touch that met hard was given an eighth of its
/// speed back, a shot's bounce, and one who fell ten metres left the ground at 15 cells a second where their legs
/// alone give 12.
#[test]
fn someone_who_lands_does_not_bounce_as_a_shot_does() {
    for drop in [30, 60, 100] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = person(&mut bodies, [low[0], ROAD + 7 + drop, low[2]], 45.0);
        let (mut up, mut landed) = (f32::MIN, false);
        for _ in 0..360 {
            steps(&mut bodies, 1);
            let b = the(&bodies, id);
            landed |= b.vel[1] > -1.0 && spot(&bodies, id)[1] < (ROAD + 30) as f32;
            if landed {
                up = up.max(b.vel[1]);
            }
        }
        assert!(landed && up < 13.0, "let fall {drop} cells, they leave the ground again at {up:.2} cells a second");
    }
}

/// Someone standing on the roof of a parked car comes down when the car is taken out of the world: both asleep,
/// or both kept awake by another who walks into the car's side. Kept awake so, the one on the roof had their second
/// of quiet long counted: with the car gone they were slow for the first step of their fall, nothing by them kept
/// them awake any more, and they slept in the air.
#[test]
fn someone_on_a_car_that_vanishes_comes_down() {
    for kept_awake in [false, true] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        steps(&mut bodies, 300);
        let roof = spot(&bodies, id)[1] as i32 + 4;
        let rider = person(&mut bodies, [low[0] + 19, roof + 2, low[2] + 8], 45.0);
        let walker = person(&mut bodies, [low[0] + 19, low[1] + 3, low[2] + 24 + if kept_awake { 0 } else { 200 }], 45.0);
        for _ in 0..600 {
            if kept_awake {
                bodies.walk(walker, -std::f32::consts::FRAC_PI_2, 1.0, 0.0, 0.0, false);
            }
            steps(&mut bodies, 1);
        }
        let stood = spot(&bodies, rider)[1];
        assert!(stood > (roof + 4) as f32 && the(&bodies, rider).asleep != kept_awake && the(&bodies, id).asleep != kept_awake, "they stand on the roof at {stood:.1}, asleep: {}; the car asleep: {}", the(&bodies, rider).asleep, the(&bodies, id).asleep);
        assert!(bodies.vanish(id));
        for _ in 0..240 {
            steps(&mut bodies, 1);
            let (b, now) = (the(&bodies, rider), spot(&bodies, rider)[1]);
            assert!(!b.asleep || now < stood - 6.0, "kept awake: {kept_awake}. The car gone, they sleep in the air at {now:.1}, having stood at {stood:.1}");
        }
        let now = spot(&bodies, rider)[1];
        assert!(now < stood - 6.0, "kept awake: {kept_awake}. The car gone, they come down to the road: from {stood:.1} to {now:.1}");
    }
}

/// A parked car that someone leans on, so that it is kept awake with its second of quiet long counted, is put
/// four metres up (`place`), or has the deck it stands on taken away as they go: it falls. In its first step of falling it
/// is slow yet, and with that second still counted and nothing by it any more to keep it awake, it slept in the air.
///
/// (That was #354's own `drowse`. Nothing sleeps now unless something holds it in that very step, `sleep.rs`: this
/// is its guard.)
#[test]
fn a_car_kept_awake_by_what_leans_on_it_falls_when_it_is_put_in_the_air_or_its_deck_goes() {
    for deck in [false, true] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        // The deck: a floor four metres over the road, for the car to stand on.
        let up = if deck { 40 } else { 0 };
        let floor = |kind: Kind| -> Vec<Run> { (ROAD + up - 2..ROAD + up).flat_map(|y| (low[2] - 30..low[2] + 50).map(move |z| Run { x0: low[0] - 30, x1: low[0] + 80, y, z, kind })).collect() };
        if deck {
            bodies.ground.push(Edit::Runs(floor(kind(crate::kinds::CONCRETE, OWN))), false, None);
        }
        let id = car(&mut bodies, [low[0], low[1] + up, low[2]]);
        let walker = person(&mut bodies, [low[0] + 19, low[1] + up + 3, low[2] + 24], 45.0);
        // They walk into its side and go on walking.
        for _ in 0..360 {
            bodies.walk(walker, -std::f32::consts::FRAC_PI_2, 1.0, 0.0, 0.0, false);
            steps(&mut bodies, 1);
        }
        let stood = spot(&bodies, id);
        assert!(!the(&bodies, id).asleep, "the car is kept awake by the one who walks into it");
        if deck {
            // The one who leant on it goes as the deck does: left there, they fall beside it and keep it awake.
            assert!(bodies.vanish(walker));
            bodies.change(floor(0));
        } else {
            assert!(bodies.place(id, [stood[0], stood[1] + 40.0, stood[2]], the(&bodies, id).rot));
        }
        let from = spot(&bodies, id)[1];
        steps(&mut bodies, 480);
        let (now, road) = (spot(&bodies, id)[1], stood[1] - up as f32);
        assert!((now - road).abs() < 3.0, "{}: from {from:.1} it comes down to the road, where it stands at {road:.1}: it is at {now:.1}, asleep: {}", if deck { "its deck taken away" } else { "put in the air" }, the(&bodies, id).asleep);
    }
}

/// A plank asleep on someone moved from elsewhere (a ghost) comes down when they move away. Only what slept where
/// the ghost came to was woken, not what slept where it had been: the plank stayed asleep in the air.
#[test]
fn what_sleeps_on_a_ghost_comes_down_when_the_ghost_moves_away() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let ghost = bodies.ghost([10, 8, 10], [X, ROAD, Z]);
    assert_ne!(ghost, 0);
    let plank = body(&mut bodies, [8, 1, 6], WOOD, [X + 1, ROAD + 12, Z + 2]);
    steps(&mut bodies, 480);
    let lay = spot(&bodies, plank)[1];
    assert!(has(&bodies, plank) && the(&bodies, plank).asleep && lay > (ROAD + 8) as f32, "the plank sleeps on the ghost, at {lay:.1}");
    let at = spot(&bodies, ghost);
    assert!(bodies.place(ghost, [at[0] + 200.0, at[1], at[2]], [0.0, 0.0, 0.0, 1.0]));
    steps(&mut bodies, 240);
    assert!(!has(&bodies, plank) || spot(&bodies, plank)[1] < lay - 6.0, "the ghost gone from under it, the plank comes down");
}

/// A board lying on a block that lies on the road is put down as cells when the block is: both are the world
/// again. The board waited on the block (it leant on a body, not on the world), and in the step the block was put
/// down it was by itself, ready, and put to sleep: a body for good, lying on the cells the block had become.
///
/// (That was #354's own `waits`. A loose piece that lies on the world is put down, and until it is keeps what it
/// touches awake, `sleep.rs`: this is its guard.)
#[test]
fn what_lies_on_a_block_is_put_down_when_the_block_is() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let block = body(&mut bodies, [8, 4, 8], crate::kinds::CONCRETE, [X, ROAD, Z]);
    let board = body(&mut bodies, [4, 2, 4], WOOD, [X + 2, ROAD + 4, Z + 2]);
    // The board has been still the longer of the two when the block is put down.
    steps(&mut bodies, 20);
    of(&mut bodies, block).still = 0.0;
    steps(&mut bodies, 600);
    assert!(!has(&bodies, block), "the block is cells of the world again");
    assert!(!has(&bodies, board), "and the board on it (it sleeps, a body still: {})", has(&bodies, board) && the(&bodies, board).asleep);
    assert!(any_solid(&mut bodies, [X + 2, ROAD + 4, Z + 2], [X + 6, ROAD + 6, Z + 6]), "it lies where it lay, on the block");
}

/// A brick block lying on the road that is struck down on one corner breaks as one that lands on a corner does:
/// spun so that one corner is driven into the road at 52 cells a second or 67, it breaks (brick takes 48), and at 45
/// it is whole. Its other touches on the road are there yet in that step and push nothing; counted among where the
/// blow fell, they spread it over the whole face, its knock was 15 and 19, and it never broke (#354's review).
#[test]
fn a_blow_on_one_corner_of_what_lies_on_the_road_is_not_spread_over_its_face() {
    for (spin, breaks) in [(30.0, false), (35.0, true), (45.0, true)] {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let id = body(&mut bodies, [8, 4, 8], BRICK, [X, ROAD, Z]);
        steps(&mut bodies, 12);
        of(&mut bodies, id).spin = [spin, 0.0, -spin];
        let weighs = 1.0 / the(&bodies, id).inv_mass;
        let broke = records(&steps(&mut bodies, 1), BROKE).iter().any(|r| r[0] == id);
        // The touches of that step are kept until the next: how many there were, and what those that pushed took
        // from its speed, each and in all.
        let took: Vec<f32> = bodies.touches.iter().map(|t| t.pushed / weighs).collect();
        let (blow, pushing) = (took.iter().sum::<f32>(), took.iter().filter(|&&t| t > 0.0).count());
        assert!(took.len() >= 8 && pushing == 1, "spun at {spin}: of its {} touches on the road {pushing} pushed", took.len());
        assert_eq!(broke, breaks, "spun at {spin}, one corner took {blow:.1} cells a second from it (brick takes 48): it broke: {broke}");
    }
}

/// A lump that lands on a raft afloat lies on it, a body, and the raft floats on: neither is made cells of the world.
/// Lumps met no body that does not live before #335; met, the raft was the lump's to rest on, and three tenths of a
/// second after it landed the lump was cells of the world in the air over the sea. The raft touched those, was at
/// rest against them, and three tenths of a second on was frozen at the waterline (#354's review).
#[test]
fn a_lump_that_lands_on_a_raft_afloat_lies_on_it_and_neither_is_made_cells() {
    let mut bodies = Bodies::new();
    let (x, z) = (700, 9000);
    let sea = (-8..24).flat_map(|dx| (-8..24).map(move |dz| city::ground(x + dx, z + dz))).max().unwrap() + 200;
    bodies.set_env(Some(sea as f32), 0.0);
    let raft = body(&mut bodies, [12, 3, 12], WOOD, [x, sea - 1, z]);
    steps(&mut bodies, 120);
    let lump = body(&mut bodies, [4, 2, 4], WOOD, [x + 4, sea + 6, z + 4]);
    of(&mut bodies, lump).lump = true;
    of(&mut bodies, lump).limit_points(LUMP_POINTS);
    let about = ([x - 8, sea - 12, z - 8], [x + 24, sea + 12, z + 24]);
    let mut landed = false;
    // Three seconds here; the test after next watches for twelve, past how old a loose piece is put down for being (`OLD`).
    for step in 0..360 {
        steps(&mut bodies, 1);
        assert!(has(&bodies, raft) && has(&bodies, lump) && !any_solid(&mut bodies, about.0, about.1), "after {:.2} s the raft is a body: {}, the lump: {}, and there are cells of the world at the waterline: {}", step as f32 / 120.0, has(&bodies, raft), has(&bodies, lump), any_solid(&mut bodies, about.0, about.1));
        landed |= bodies.touches.iter().any(|t| t.b != NONE);
    }
    let over = spot(&bodies, lump)[1] - spot(&bodies, raft)[1];
    assert!(landed && over > 1.5 && over < 4.0, "the lump landed on the raft: {landed}, and lies on it ({over:.2} cells over its middle)");
}

/// A brick lump let fall onto a steel crate that sleeps where it lies on the road (`persist_sleep`), watched for so
/// many seconds: all that while it is a body, and no cells of the world are on the crate's roof. Says how many steps
/// the crate was awake for, and how high over the roof the lump's middle ends.
fn a_lump_lies_on_a_crate_that_sleeps(seconds: usize) -> (usize, f32) {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let crate_ = body(&mut bodies, [10, 6, 10], STEEL, [X, ROAD, Z]);
    of(&mut bodies, crate_).persist_sleep = true;
    steps(&mut bodies, 240);
    assert!(the(&bodies, crate_).asleep, "the crate sleeps on the road");
    let lump = body(&mut bodies, [4, 4, 4], BRICK, [X + 3, ROAD + 8, Z + 3]);
    of(&mut bodies, lump).lump = true;
    of(&mut bodies, lump).limit_points(LUMP_POINTS);
    let over = ([X - 2, ROAD + 6, Z - 2], [X + 12, ROAD + 14, Z + 12]);
    let mut awake = 0;
    for step in 0..seconds * 120 {
        steps(&mut bodies, 1);
        awake += !the(&bodies, crate_).asleep as usize;
        assert!(has(&bodies, lump) && !any_solid(&mut bodies, over.0, over.1), "after {:.2} s the lump is a body: {}, and there are cells of the world on the crate's roof: {} (the crate was awake for {awake} steps)", step as f32 / 120.0, has(&bodies, lump), any_solid(&mut bodies, over.0, over.1));
    }
    (awake, spot(&bodies, lump)[1] - (ROAD + 6) as f32)
}

/// And one that lands on a crate that sleeps where it lies lies on it, a body: the crate is never the world, and
/// the lump was made cells of the world on its roof half a second after it landed (#354's review). Watched for three
/// seconds: well under how old a body is put down for being (`OLD`), which is the test after this.
#[test]
fn a_lump_that_lands_on_a_crate_that_sleeps_is_not_made_cells_on_its_roof() {
    let (_, on) = a_lump_lies_on_a_crate_that_sleeps(3);
    assert!((on - 2.0).abs() < 0.5, "it lies on the crate's roof (its middle {on:.2} cells over it)");
}

/// And it is not made cells there for being old either, nor keeps the crate awake under it: the two sleep, bodies.
/// Eight seconds old, a lump that is slow is put down where it is whatever it lies on (`stuck`), and until then the
/// crate under it is woken by its touch in every step.
#[test]
fn a_lump_that_lies_on_a_crate_that_sleeps_is_not_made_cells_on_its_roof_for_being_old() {
    let (awake, on) = a_lump_lies_on_a_crate_that_sleeps(12);
    assert!((on - 2.0).abs() < 0.5 && awake < 240, "it lies on the crate's roof (its middle {on:.2} cells over it), and the crate sleeps again under it (it was awake for {awake} steps of 1,440)");
}

/// And after a slab has come to rest with one end of it over nothing, that end a body again (`sitting`): the end is
/// found where it is, and nothing where the rest of the slab lay, which is cells of the world now. As a step puts a
/// body down, it is taken out of the list first, and the end that does not sit is put in: the list is as long as it
/// was. `sitting` did not say that what had been built was out of date, and the end was looked for all along where
/// the slab had been.
#[test]
fn where_bodies_are_is_asked_afresh_after_part_of_what_came_to_rest_is_a_body_again() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    // A stand three metres long and a metre high, and on it a concrete slab four metres long: a metre of it over nothing.
    let stand: Vec<Run> = (ROAD..ROAD + 10).flat_map(|y| (Z..Z + 8).map(move |z| Run { x0: X, x1: X + 30, y, z, kind: kind(CONCRETE, OWN) })).collect();
    bodies.ground.push(Edit::Runs(stand), false, None);
    body(&mut bodies, [3, 3, 3], WOOD, [X - 60, ROAD + 40, Z]);
    let slab = body(&mut bodies, [40, 5, 8], CONCRETE, [X, ROAD + 10, Z]);
    bodies.rebuild_broadphase();
    let lying = bodies.list.swap_remove(bodies.list.iter().position(|b| b.id == slab).unwrap());
    bodies.rest(lying);
    assert_eq!(bodies.list.len(), 2, "one end of the slab is a body again, and the list is as long as it was");
    let end = bodies.list[1].pos;
    assert!(bodies.origin.told(end)[0] > (X + 30) as f32 && any_solid(&mut bodies, [X, ROAD + 10, Z], [X + 20, ROAD + 15, Z + 8]), "it is the end past the stand, and the rest lies on the stand as cells of the world");
    let mut hits = Vec::new();
    bodies.broadphase_query_aabb(near(end), &mut hits);
    assert_eq!(hits, vec![1], "the end is found where it is");
    bodies.broadphase_query_aabb(near(bodies.origin.heard([(X + 5) as f32, (ROAD + 12) as f32, (Z + 4) as f32])), &mut hits);
    assert!(hits.is_empty(), "and no body where the rest of the slab lay: {hits:?}");
}

/// What sleeping costs (#370): 200 steel crates at rest on the road, fifty of them on another's roof, and 20 parked
/// cars. Says how long a call of `advance` takes while they come to rest, once all sleep, and while one car is driven
/// past them (the solver steps, and every sleeper is there to be passed over). Run alone, in release:
///   cargo test --release --lib what_a_resting_scene_costs -- --ignored --nocapture
#[test]
#[ignore = "cost measurement: run alone, in release"]
fn what_a_resting_scene_costs() {
    let mut best: Option<[f64; 6]> = None;
    for _ in 0..3 {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        for k in 0..20 {
            car(&mut bodies, [low[0] + 60 * (k % 10), low[1], low[2] + 40 * (k / 10)]);
        }
        for k in 0..150 {
            let at = [low[0] + 8 * (k % 30), ROAD, low[2] - 90 + 8 * (k / 30)];
            let id = body(&mut bodies, [4, 4, 4], STEEL, at);
            of(&mut bodies, id).persist_sleep = true;
            if k % 3 == 0 {
                let id = body(&mut bodies, [4, 4, 4], STEEL, [at[0], at[1] + 4, at[2]]);
                of(&mut bodies, id).persist_sleep = true;
            }
        }
        assert_eq!(bodies.list.len(), 220);
        let timed = |bodies: &mut Bodies, calls: usize, driven: Option<u32>| {
            let mut times = Vec::with_capacity(calls);
            for _ in 0..calls {
                if let Some(id) = driven {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                }
                bodies.out.clear();
                let start = std::time::Instant::now();
                bodies.advance(1.0 / 60.0);
                times.push(start.elapsed().as_secs_f64() * 1000.0);
            }
            times.sort_by(f64::total_cmp);
            (times.iter().sum::<f64>() / calls as f64, times[calls * 95 / 100])
        };
        let settling = timed(&mut bodies, 240, None);
        let awake = bodies.busy();
        let quiet = timed(&mut bodies, 240, None);
        let driven = car(&mut bodies, [low[0] - 200, low[1], low[2] + 120]);
        let passing = timed(&mut bodies, 360, Some(driven));
        eprintln!("coming to rest: {:.4} ms a call (p95 {:.4}); all asleep ({awake} awake after 4 s): {:.4} (p95 {:.4}); one car driven past: {:.4} (p95 {:.4})", settling.0, settling.1, quiet.0, quiet.1, passing.0, passing.1);
        // And what asking whether anything sleeps with nothing under it costs, with all 221 there.
        let start = std::time::Instant::now();
        let hanging = bodies.asleep_unsupported();
        eprintln!("asleep_unsupported: {hanging} of {} bodies, {:.4} ms", bodies.list.len(), start.elapsed().as_secs_f64() * 1000.0);
        let now = [settling.0, settling.1, quiet.0, quiet.1, passing.0, passing.1];
        best = Some(best.map_or(now, |b| [0, 1, 2, 3, 4, 5].map(|k| b[k].min(now[k]))));
    }
    let b = best.unwrap();
    eprintln!("least of three: coming to rest {:.4} ms a call (p95 {:.4}), all asleep {:.4} (p95 {:.4}), one car driven past {:.4} (p95 {:.4})", b[0], b[1], b[2], b[3], b[4], b[5]);
}

/// A living `figure` walking straight into a living vehicle's open side window/cabin is blocked outside its solid
/// `Hull` OBB instead of passing through hollow 1-cell door/window openings.
#[test]
fn living_figure_cannot_walk_through_living_vehicle_cabin() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    // Vehicle with open side windows (x=14..34, y=9..14 at z=0 and z=21) and hollow interior.
    let size = [48usize, 16, 22];
    let mut cells = super::living::tests::shell(size, kind(STEEL, OWN));
    let at = |x: usize, y: usize, z: usize| x + size[0] * (z + size[2] * y);
    for y in 0..2 { for z in 0..size[2] { for x in 0..size[0] { cells[at(x, y, z)] = 0; } } }
    for y in 4..14 { for x in 14..34 { for z in [0, size[2] - 1] { cells[at(x, y, z)] = 0; } } }
    let veh = bodies.spawn(cells, size, low, false);
    let mut numbers = vec![0.0, 0.88, 56.0, 420.0, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 280.0];
    for (x, z, reach, front) in [(38.56, 2.7, 5.94, true), (38.56, 19.3, 5.94, true), (9.62, 2.7, 7.09, false), (9.62, 19.3, 7.09, false)] {
        numbers.extend([x, 3.88, z, reach, front as u32 as f32, 1.0]);
    }
    assert!(bodies.motor(veh, &numbers));
    steps(&mut bodies, 180);

    // Spawn a pedestrian directly beside the open side window (`z = low[2] + size[2] + 3`) and walk straight -Z into it.
    let walker = person(&mut bodies, [low[0] + 22, low[1] + 2, low[2] + size[2] as i32 + 4], 45.0);
    steps(&mut bodies, 60);
    for _ in 0..180 {
        bodies.walk(walker, -std::f32::consts::FRAC_PI_2, 1.0, 0.0, 0.0, false);
        steps(&mut bodies, 1);
        let car_b = the(&bodies, veh);
        let p_b = the(&bodies, walker);
        assert!(
            !car_b.holds_place(p_b.pos),
            "figure entered vehicle hull cabin at {:?} (car at {:?})",
            p_b.pos,
            car_b.pos
        );
    }
    let car_z = spot(&bodies, veh)[2];
    let p_z = spot(&bodies, walker)[2];
    assert!(p_z > car_z + size[2] as f32 * 0.5, "figure walked through vehicle side: p_z={p_z:.2}, car_z={car_z:.2}");
}

/// With a living vehicle awake, `Bodies::advance` caps rigid-body substeps to `FEW_STEPS` (`5`) to prevent
/// substep death spirals on frame hitches.
#[test]
fn vehicle_substep_cap_bounds_advance_catchup_to_few_steps() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let _veh = car(&mut bodies, low);
    bodies.advance(0.1);
    assert!(bodies.steps <= FEW_STEPS as u32 && bodies.steps <= 5, "expected <= 5 substeps, got {}", bodies.steps);
}

/// Swept TOI CCD (#1496): a fast rigid body and a fast vehicle at 150 km/h (417 cells/s = 3.47 cells/step at 120 Hz)
/// must never tunnel through a 1-cell-thick (10 cm) steel wall, wooden fence, or glass pane, nor tunnel through a
/// thin rigid body target.
#[test]
fn fast_body_and_vehicle_at_150kmh_never_tunnel_10cm_wall_fence_or_glass() {
    const V_150KMH: f32 = 417.0; // 41.7 m/s = 150 km/h in 10 cm cells/s

    // Part A: fast 3x3x3 steel projectile (27 cells < 60 so world `crush()` leaves the 1-cell barrier intact)
    // fired at 150 km/h directly into a 1-cell-thick wall/fence/glass pane across multiple fractional starting phases.
    for (label, mat, height) in [
        ("10 cm steel wall", STEEL, 24),
        ("10 cm wood fence", WOOD, 14),
        ("10 cm glass pane", GLASS, 20),
    ] {
        for phase in [0.0f32, 0.35, 0.7] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let wall_x = low[0] + 60;
            let wall: Vec<Run> = (ROAD..ROAD + height)
                .flat_map(|y| (low[2] - 20..low[2] + 40).map(move |z| Run { x0: wall_x, x1: wall_x + 1, y, z, kind: kind(mat, OWN) }))
                .collect();
            bodies.ground.push(Edit::Runs(wall), false, None);

            let proj = body(&mut bodies, [3, 3, 3], STEEL, [wall_x - 10, ROAD + 4, low[2] + 8]);
            {
                let b = of(&mut bodies, proj);
                b.persist_sleep = true;
                b.broken = 10; // test pure CCD containment without shattering the projectile into shards
                b.pos[0] += phase;
                b.vel = [V_150KMH, 0.0, 0.0];
            }
            let mut max_front_x = f32::NEG_INFINITY;
            for _ in 0..20 {
                steps(&mut bodies, 1);
                let b = the(&bodies, proj);
                assert!(b.pos.iter().all(|v| v.is_finite()) && b.vel.iter().all(|v| v.is_finite()));
                let front_x = bodies.origin.told(b.pos)[0] + 1.5;
                max_front_x = max_front_x.max(front_x);
            }
            assert!(
                max_front_x < wall_x as f32 + 1.0,
                "{label} (phase={phase}): fast steel block tunneled past 1-cell barrier at x={wall_x} (max front_x={max_front_x:.2})"
            );
            assert!(
                the(&bodies, proj).vel[0] < V_150KMH * 0.25,
                "{label} (phase={phase}): fast steel block was not stopped by 1-cell barrier (vel_x={:.1})",
                the(&bodies, proj).vel[0]
            );
        }
    }

    // Part B: full living vehicle driven at 150 km/h straight into a 1-cell steel wall, 1-cell wood fence, and 1-cell glass pane.
    // A fence or a pane stops it as a wall does with `breaks` off (#2017). With it on it goes through, and then the
    // thing was met and is gone: nothing of it is left standing where the car has been.
    for (label, mat, height, must_halt, breaks) in [
        ("vehicle vs 10 cm steel wall", STEEL, 24, true, true),
        ("vehicle vs 10 cm wood fence", WOOD, 14, false, false),
        ("vehicle vs 10 cm glass pane", GLASS, 20, false, false),
        ("vehicle through 10 cm wood fence", WOOD, 14, false, true),
        ("vehicle through 10 cm glass pane", GLASS, 20, false, true),
    ] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let wall_x = low[0] + 90;
        let wall: Vec<Run> = (ROAD..ROAD + height)
            .flat_map(|y| (low[2] - 20..low[2] + 50).map(move |z| Run { x0: wall_x, x1: wall_x + 1, y, z, kind: kind(mat, OWN) }))
            .collect();
        bodies.ground.push(Edit::Runs(wall), false, None);

        let veh = car(&mut bodies, [low[0], ROAD + 2, low[2] + 4]);
        if let Some(live) = of(&mut bodies, veh).live.as_mut() {
            live.tough = 2000.0; // keep chassis intact on 150 km/h wall slam so nose position is tracked
        }
        steps(&mut bodies, 90);
        assert!(bodies.breaks(veh, breaks));
        assert!(bodies.kick(veh, [V_150KMH, 0.0, 0.0]));

        let mut max_nose_x = f32::NEG_INFINITY;
        let mut min_vel_x = V_150KMH;
        let mut met = false;
        for _ in 0..25 {
            let out = steps(&mut bodies, 1);
            met |= records(&out, STRUCK).iter().any(|s| s[0] == veh && s[1] == 0 && material(s[8] as Kind) == mat);
            let b = the(&bodies, veh);
            assert!(b.pos.iter().all(|v| v.is_finite()) && b.vel.iter().all(|v| v.is_finite()));
            let aabb = b.aabb();
            let nose_x = bodies.origin.told(aabb.max)[0];
            max_nose_x = max_nose_x.max(nose_x);
            min_vel_x = min_vel_x.min(b.vel[0]);
        }
        if must_halt {
            assert!(
                max_nose_x < wall_x as f32 + 2.0,
                "{label}: 150 km/h vehicle tunneled past 1-cell steel wall at x={wall_x} (max nose_x={max_nose_x:.2})"
            );
        }
        assert!(met, "{label}: never told that it met it");
        if breaks && !must_halt {
            let b = the(&bodies, veh);
            let (lo, hi) = (bodies.origin.told(b.aabb().min), bodies.origin.told(b.aabb().max));
            assert!(max_nose_x > wall_x as f32 + 10.0 && min_vel_x > V_150KMH * 0.6, "{label}: it goes on (nose {max_nose_x:.1}, min vel_x {min_vel_x:.1})");
            let standing = (lo[1].ceil() as i32..hi[1].floor() as i32).flat_map(|y| (lo[2].ceil() as i32..hi[2].floor() as i32).map(move |z| [wall_x, y, z]))
                .filter(|c| bodies.ground.kind(c[0], c[1], c[2]) != 0).count();
            assert_eq!(standing, 0, "{label}: cells still stand where the car has been");
        } else {
            assert!(
                min_vel_x < V_150KMH * 0.85,
                "{label}: 150 km/h vehicle passed through 1-cell barrier without swept CCD impact (min vel_x={min_vel_x:.1})"
            );
        }
    }

    // Part C: fast 150 km/h body-body swept CCD against a thin 2-cell sleeping steel slab.
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let target_x = low[0] + 60;
        let target = body(&mut bodies, [2, 12, 12], STEEL, [target_x, ROAD, low[2] + 4]);
        of(&mut bodies, target).persist_sleep = true;
        steps(&mut bodies, 180);
        assert!(the(&bodies, target).asleep, "target slab should sleep before impact");

        let proj = body(&mut bodies, [3, 3, 3], STEEL, [target_x - 10, ROAD + 4, low[2] + 8]);
        {
            let b = of(&mut bodies, proj);
            b.persist_sleep = true;
            b.broken = 10;
            b.vel = [V_150KMH, 0.0, 0.0];
        }
        of(&mut bodies, target).broken = 10;
        let mut hit = false;
        for _ in 0..12 {
            steps(&mut bodies, 1);
            let t = the(&bodies, target);
            if !t.asleep && t.vel[0] > 5.0 {
                hit = true;
            }
        }
        assert!(
            hit,
            "150 km/h projectile tunneled past thin 2-cell sleeping steel slab without waking/transferring momentum"
        );
    }
}

/// 200:1 mass-ratio stacking (#1496): a steel slab 200x heavier than a light wooden base resting on static ground
/// stays stable with minimal compression, zero floor tunneling, and sleeps cleanly together as one supported island.
#[test]
fn high_mass_ratio_200_to_1_stack_is_stable_and_sleeps_supported() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let base = body(&mut bodies, [10, 4, 10], STEEL, [low[0] + 20, ROAD, low[2] + 20]);
    let heavy = body(&mut bodies, [10, 4, 10], STEEL, [low[0] + 20, ROAD + 4, low[2] + 20]);
    {
        let b = of(&mut bodies, base);
        b.persist_sleep = true;
        b.broken = 10; // test pure 200:1 solver stability without crushing the base block
    }
    let base_inv_m = the(&bodies, base).inv_mass;
    {
        let h = of(&mut bodies, heavy);
        h.persist_sleep = true;
        h.broken = 10;
        let scale_inv = (base_inv_m / 200.0) / h.inv_mass;
        h.inv_mass = base_inv_m / 200.0;
        for row in &mut h.inv_inertia {
            for v in row {
                *v *= scale_inv;
            }
        }
    }

    let mut min_base_bottom = f32::INFINITY;
    let mut max_overlap = 0.0f32;
    for _ in 0..300 {
        steps(&mut bodies, 1);
        let b = the(&bodies, base);
        let h = the(&bodies, heavy);
        let base_bottom = b.pos[1] - 2.0;
        let base_top = b.pos[1] + 2.0;
        let heavy_bottom = h.pos[1] - 2.0;
        min_base_bottom = min_base_bottom.min(base_bottom);
        max_overlap = max_overlap.max(base_top - heavy_bottom);
        assert!(b.pos.iter().all(|v| v.is_finite()) && h.pos.iter().all(|v| v.is_finite()));
    }
    assert!(
        min_base_bottom >= ROAD as f32 - 0.35,
        "200:1 stack drove light base into floor (min base bottom={min_base_bottom:.3}, road={ROAD})"
    );
    assert!(
        max_overlap < 0.5,
        "200:1 stack compressed excessively (max overlap={max_overlap:.3} cells)"
    );
    assert!(
        the(&bodies, base).asleep && the(&bodies, heavy).asleep,
        "200:1 stack must settle and sleep cleanly (base asleep={}, heavy asleep={})",
        the(&bodies, base).asleep,
        the(&bodies, heavy).asleep
    );
    assert_eq!(bodies.asleep_unsupported(), 0, "sleeping 200:1 stack must be fully supported");
}

/// Unified contacts + joints (#1496): a multi-body welded/hinged contraption resting on static ground solves
/// contacts and `JointSet` constraints together per island without floor sinking, anchor separation, or jitter.
#[test]
fn unified_joint_and_contact_contraption_settles_without_fighting() {
    use crate::joints::{FixedJoint, HingeJoint, Joint, Limits1D};

    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let chassis = body(&mut bodies, [16, 4, 12], STEEL, [low[0] + 20, ROAD, low[2] + 20]);
    let mast = body(&mut bodies, [6, 10, 6], STEEL, [low[0] + 25, ROAD + 4, low[2] + 23]);
    let arm = body(&mut bodies, [10, 3, 4], WOOD, [low[0] + 31, ROAD + 10, low[2] + 24]);
    for id in [chassis, mast, arm] {
        of(&mut bodies, id).persist_sleep = true;
    }

    // Weld mast onto chassis top center; hinge arm onto mast side with angular limits so it rests cleanly.
    let weld_id = bodies.joints.add(Joint::fixed(
        chassis,
        mast,
        [0.0, 2.0, 0.0],
        [0.0, -5.0, 0.0],
        FixedJoint::default(),
    ));
    let mut hinge_cfg = HingeJoint::new([0.0, 0.0, 1.0], [0.0, 0.0, 1.0]);
    hinge_cfg.limits = Some(Limits1D::new(-0.35, 0.35));
    let hinge_id = bodies.joints.add(Joint::hinge(
        mast,
        arm,
        [3.0, 2.5, 0.0],
        [-5.0, 0.0, 0.0],
        hinge_cfg,
    ));
    assert!(weld_id > 0 && hinge_id > 0);

    let mut min_chassis_bottom = f32::INFINITY;
    let mut max_weld_err = 0.0f32;
    let mut max_hinge_err = 0.0f32;
    for _ in 0..360 {
        steps(&mut bodies, 1);
        let c = the(&bodies, chassis);
        let m = the(&bodies, mast);
        let a = the(&bodies, arm);
        min_chassis_bottom = min_chassis_bottom.min(c.pos[1] - 2.0);
        let wa = add(c.pos, turn(c.rot, [0.0, 2.0, 0.0]));
        let wb = add(m.pos, turn(m.rot, [0.0, -5.0, 0.0]));
        let dw = sub(wa, wb);
        max_weld_err = max_weld_err.max(dot(dw, dw).sqrt());

        let ha = add(m.pos, turn(m.rot, [3.0, 2.5, 0.0]));
        let hb = add(a.pos, turn(a.rot, [-5.0, 0.0, 0.0]));
        let dh = sub(ha, hb);
        max_hinge_err = max_hinge_err.max(dot(dh, dh).sqrt());
    }
    assert!(
        min_chassis_bottom >= ROAD as f32 - 0.25,
        "jointed contraption sank into floor (min chassis bottom={min_chassis_bottom:.3}, road={ROAD})"
    );
    assert!(max_weld_err < 0.20, "weld anchor drifted under contact+joint solve: {max_weld_err:.3} cells");
    assert!(max_hinge_err < 0.25, "hinge anchor drifted under contact+joint solve: {max_hinge_err:.3} cells");
    for id in [chassis, mast, arm] {
        let b = the(&bodies, id);
        let speed = dot(b.vel, b.vel).sqrt();
        assert!(speed < 0.5, "contraption body {id} still jittering after 6 s (speed={speed:.3})");
        assert!(b.asleep, "contraption body {id} failed to sleep cleanly");
    }
    assert_eq!(bodies.asleep_unsupported(), 0, "sleeping contraption must be fully supported");
}

/// Regression (#1496 review): fast body whose collision points start inside yielding foliage (`LEAVES`)
/// directly adjacent to a 1-cell steel wall still runs swept TOI CCD and cannot tunnel through the wall.
#[test]
fn fast_body_starting_inside_foliage_cannot_tunnel_adjacent_10cm_wall() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let wall_x = low[0] + 60;
    let foliage: Vec<Run> = (ROAD..ROAD + 16)
        .flat_map(|y| (low[2]..low[2] + 30).map(move |z| Run { x0: wall_x - 4, x1: wall_x, y, z, kind: kind(LEAVES, OWN) }))
        .collect();
    let wall: Vec<Run> = (ROAD..ROAD + 16)
        .flat_map(|y| (low[2]..low[2] + 30).map(move |z| Run { x0: wall_x, x1: wall_x + 1, y, z, kind: kind(STEEL, OWN) }))
        .collect();
    bodies.ground.push(Edit::Runs(foliage), false, None);
    bodies.ground.push(Edit::Runs(wall), false, None);

    // Place 3x3x3 steel block wholly inside the foliage strip, 1 cell shy of the 1-cell steel wall, at 150 km/h.
    let proj = body(&mut bodies, [3, 3, 3], STEEL, [wall_x - 4, ROAD + 4, low[2] + 10]);
    {
        let b = of(&mut bodies, proj);
        b.persist_sleep = true;
        b.broken = 10;
        b.vel = [417.0, 0.0, 0.0];
    }
    let mut max_front_x = f32::NEG_INFINITY;
    for _ in 0..10 {
        steps(&mut bodies, 1);
        let front_x = bodies.origin.told(the(&bodies, proj).pos)[0] + 1.5;
        max_front_x = max_front_x.max(front_x);
    }
    assert!(
        max_front_x < wall_x as f32 + 1.0,
        "fast body starting inside foliage tunneled through adjacent 1-cell steel wall (max front_x={max_front_x:.2}, wall_x={wall_x})"
    );
}

/// Regression (#1496 review): speculative contacts must glide to the wall surface before firing restitution
/// instead of reversing velocity in mid-air ~0.7 cells before impact.
#[test]
fn speculative_contact_glides_to_wall_before_bouncing() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let wall_x = low[0] + 60;
    let wall: Vec<Run> = (ROAD..ROAD + 20)
        .flat_map(|y| (low[2]..low[2] + 30).map(move |z| Run { x0: wall_x, x1: wall_x + 1, y, z, kind: kind(STEEL, OWN) }))
        .collect();
    bodies.ground.push(Edit::Runs(wall), false, None);

    // 3x3x3 steel block whose leading face starts 2.9 cells short of the wall at 360 cells/s (3.0 cells/step).
    let proj = body(&mut bodies, [3, 3, 3], STEEL, [wall_x - 6, ROAD + 4, low[2] + 10]);
    {
        let b = of(&mut bodies, proj);
        b.persist_sleep = true;
        b.broken = 10;
        b.pos[0] += 0.1; // leading face at wall_x - 2.9
        b.vel = [360.0, 0.0, 0.0];
    }
    let mut max_front_x = f32::NEG_INFINITY;
    for _ in 0..4 {
        steps(&mut bodies, 1);
        let front_x = bodies.origin.told(the(&bodies, proj).pos)[0] + 1.5;
        max_front_x = max_front_x.max(front_x);
    }
    assert!(
        max_front_x >= wall_x as f32 - 0.15 && max_front_x < wall_x as f32 + 1.0,
        "fast body bounced early in mid-air or tunneled instead of reaching wall at x={wall_x} (max front_x={max_front_x:.3})"
    );
}

/// Regression (#1496 review): proximity sensors still see non-sensor/non-thruster bodies in `Bodies::list`,
/// and a sensor-triggered thruster wakes its sleeping owner body so it actually accelerates and moves.
#[test]
fn sensor_triggered_thruster_and_proximity_target_wake_sleeping_bodies() {
    use crate::joints::{SensorAction, SensorKind, Thruster};

    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let owner = body(&mut bodies, [6, 4, 6], STEEL, [low[0] + 20, ROAD, low[2] + 20]);
    let target = body(&mut bodies, [6, 6, 6], STEEL, [low[0] + 34, ROAD, low[2] + 20]);
    of(&mut bodies, owner).persist_sleep = true;
    of(&mut bodies, target).persist_sleep = true;
    steps(&mut bodies, 180);
    assert!(the(&bodies, owner).asleep && the(&bodies, target).asleep, "both bodies start asleep");

    let thruster_id = bodies.joints.add_thruster(
        Thruster::new(owner, [0.0, 0.0, 0.0], [1.0, 0.0, 0.0], 800_000.0).with_fuel(5.0),
    );
    let _sensor_id = bodies.joints.add_sensor(
        owner,
        SensorKind::Proximity {
            local_origin: [3.0, 0.0, 0.0],
            local_dir: [1.0, 0.0, 0.0],
            range: 25.0,
            cone_cos: 0.7,
        },
        SensorAction::SetThrusterThrottle {
            thruster_id,
            on_throttle: 1.0,
            off_throttle: 0.0,
        },
    );
    let start_x = spot(&bodies, owner)[0];
    steps(&mut bodies, 15);
    assert!(
        !the(&bodies, owner).asleep && spot(&bodies, owner)[0] > start_x + 0.5,
        "sensor must detect unrelated target body, fire thruster, wake sleeping owner, and move it (asleep={}, dx={:.3})",
        the(&bodies, owner).asleep,
        spot(&bodies, owner)[0] - start_x
    );
}

/// Regression (#1496 review): bodies that move during their final settling step update their BVH proxy
/// before `settle()` puts them to sleep so BVH AABB queries match their exact resting pose.
#[test]
fn newly_sleeping_body_keeps_exact_final_bvh_bounds() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let b = body(&mut bodies, [4, 4, 4], STEEL, [low[0] + 20, ROAD, low[2] + 20]);
    of(&mut bodies, b).persist_sleep = true;
    of(&mut bodies, b).vel = [4.0, 0.0, 0.0];
    for _ in 0..300 {
        steps(&mut bodies, 1);
        if the(&bodies, b).asleep {
            break;
        }
    }
    assert!(the(&bodies, b).asleep, "body must fall asleep");
    let final_aabb = the(&bodies, b).aabb();
    let idx = bodies.list.iter().position(|x| x.id == b).unwrap();
    let mut hits = Vec::new();
    // Query a razor-thin 0.02-cell slice right inside the leading face of the final resting AABB.
    let thin = crate::broadphase::Aabb::new(
        [final_aabb.max[0] - 0.02, final_aabb.min[1] + 0.5, final_aabb.min[2] + 0.5],
        [final_aabb.max[0] - 0.005, final_aabb.max[1] - 0.5, final_aabb.max[2] - 0.5],
    );
    bodies.broadphase_query_aabb(thin, &mut hits);
    assert!(hits.contains(&idx), "newly sleeping body's BVH bounds must match exact final pose (hits={hits:?}, idx={idx})");
}

/// Regression (#1496 CodeRabbit): skipping a 1-cell ground curb in `sweep_world_point` must continue
/// the DDA rather than returning early, so a tall 10 cm wall behind the curb still stops a 150 km/h body.
#[test]
fn curb_before_wall_still_blocks_150kmh_body() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let curb_x = low[0] + 58;
    let wall_x = curb_x + 2;
    let mut runs: Vec<Run> = Vec::new();
    // 1-cell-high curb at `ROAD` and a tall 1-cell-thick steel wall 2 cells behind it.
    for z in low[2]..low[2] + 30 {
        runs.push(Run { x0: curb_x, x1: curb_x + 1, y: ROAD, z, kind: kind(STEEL, OWN) });
        for y in ROAD..ROAD + 20 {
            runs.push(Run { x0: wall_x, x1: wall_x + 1, y, z, kind: kind(STEEL, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);

    // 2x1x2 thin steel slab skimming at curb height (`ROAD`) at 417 cells/s (150 km/h = 3.47 cells/step).
    let proj = body(&mut bodies, [2, 1, 2], STEEL, [curb_x - 3, ROAD, low[2] + 10]);
    {
        let b = of(&mut bodies, proj);
        b.persist_sleep = true;
        b.broken = 10;
        b.vel = [417.0, 0.0, 0.0];
    }
    let mut max_front_x = f32::NEG_INFINITY;
    for _ in 0..8 {
        steps(&mut bodies, 1);
        let front_x = bodies.origin.told(the(&bodies, proj).pos)[0] + 1.0;
        max_front_x = max_front_x.max(front_x);
    }
    assert!(
        max_front_x < wall_x as f32 + 1.0,
        "150 km/h body crossed curb and tunneled through tall wall behind it (max front_x={max_front_x:.2}, wall_x={wall_x})"
    );
}

/// Regression (#1496 CodeRabbit): `Bodies::busy()` stays non-zero for enabled sensors (and zero when disabled),
/// and a sensor-triggered `BreakJoint` wakes sleeping endpoints so supported bodies fall immediately.
#[test]
fn sensor_break_joint_wakes_sleeping_body_and_busy_tracks_enabled_sensors() {
    use crate::joints::{FixedJoint, Joint, SensorAction, SensorKind};

    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let hanging = body(&mut bodies, [4, 4, 4], STEEL, [low[0] + 20, ROAD + 18, low[2] + 20]);
    let probe = body(&mut bodies, [4, 4, 4], STEEL, [low[0] + 32, ROAD, low[2] + 20]);
    of(&mut bodies, hanging).persist_sleep = true;
    of(&mut bodies, probe).persist_sleep = true;
    let hold_anchor = the(&bodies, hanging).pos;
    let jid = bodies.joints.add(Joint::fixed(0, hanging, hold_anchor, [0.0; 3], FixedJoint::default()));
    steps(&mut bodies, 240);
    assert!(the(&bodies, hanging).asleep && the(&bodies, probe).asleep, "both bodies settle to sleep");
    assert_eq!(bodies.busy(), 0, "no sensors yet: quiet world reports busy == 0");

    let sid = bodies.joints.add_sensor(
        probe,
        SensorKind::Proximity {
            local_origin: [0.0, 2.0, 0.0],
            local_dir: [-1.0, 1.0, 0.0],
            range: 40.0,
            cone_cos: 0.2,
        },
        SensorAction::BreakJoint { joint_id: jid },
    );
    bodies.joints.set_sensor_enabled(sid, false);
    assert_eq!(bodies.busy(), 0, "disabled sensor must not keep quiet world busy");
    bodies.joints.set_sensor_enabled(sid, true);
    assert!(bodies.busy() > 0, "enabled sensor keeps shared-world clock running");

    let start_y = spot(&bodies, hanging)[1];
    steps(&mut bodies, 40);
    assert!(bodies.joints.get(jid).is_some_and(|j| j.broken), "proximity sensor must break the support joint");
    assert!(
        !the(&bodies, hanging).asleep && spot(&bodies, hanging)[1] < start_y - 2.0,
        "breaking support joint must wake sleeping hanging body so it falls (asleep={}, dy={:.2})",
        the(&bodies, hanging).asleep,
        spot(&bodies, hanging)[1] - start_y
    );
}

/// Regression (#1496 CodeRabbit): a same-position `set_pose` that marks the broadphase stale while
/// injecting opposing high velocities must still refresh awake proxy sweeps so head-on slabs collide.
#[test]
fn same_position_set_pose_head_on_velocity_jump_never_tunnels() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let a = body(&mut bodies, [1, 4, 4], STEEL, [low[0] + 20, ROAD + 8, low[2] + 20]);
    let b = body(&mut bodies, [1, 4, 4], STEEL, [low[0] + 26, ROAD + 8, low[2] + 20]);
    of(&mut bodies, a).persist_sleep = true;
    of(&mut bodies, b).persist_sleep = true;
    of(&mut bodies, a).broken = 10;
    of(&mut bodies, b).broken = 10;
    let pos_a = bodies.origin.told(the(&bodies, a).pos);
    let pos_b = bodies.origin.told(the(&bodies, b).pos);
    let rot_a = the(&bodies, a).rot;
    let rot_b = the(&bodies, b).rot;
    // Build initial stationary BVH proxies.
    steps(&mut bodies, 1);
    let pos_a_now = bodies.origin.told(the(&bodies, a).pos);
    let pos_b_now = bodies.origin.told(the(&bodies, b).pos);
    let _ = (pos_a, pos_b);
    // Inject same-position `set_pose` with huge opposing velocities (`broadphase_stale = true`).
    assert!(bodies.set_pose(a, pos_a_now, rot_a, [480.0, 0.0, 0.0], [0.0; 3]));
    assert!(bodies.set_pose(b, pos_b_now, rot_b, [-480.0, 0.0, 0.0], [0.0; 3]));
    steps(&mut bodies, 1);
    let ax = bodies.origin.told(the(&bodies, a).pos)[0];
    let bx = bodies.origin.told(the(&bodies, b).pos)[0];
    assert!(
        ax < bx,
        "same-position set_pose head-on slabs tunneled past each other (ax={ax:.2}, bx={bx:.2})"
    );
}

/// Regression (#1496 CodeRabbit): a sleeping body woken by a sensor-triggered thruster burst must
/// include its very first powered step in broadphase/swept CCD so it cannot tunnel an adjacent 10 cm wall.
#[test]
fn sensor_woken_thruster_first_powered_step_hits_adjacent_wall() {
    use crate::joints::{SensorAction, SensorKind, Thruster};

    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let wall_x = low[0] + 35;
    let wall: Vec<Run> = (ROAD..ROAD + 20)
        .flat_map(|y| (low[2]..low[2] + 30).map(move |z| Run { x0: wall_x, x1: wall_x + 1, y, z, kind: kind(STEEL, OWN) }))
        .collect();
    bodies.ground.push(Edit::Runs(wall), false, None);

    let owner = body(&mut bodies, [2, 2, 2], STEEL, [wall_x - 3, ROAD, low[2] + 10]);
    of(&mut bodies, owner).persist_sleep = true;
    of(&mut bodies, owner).broken = 10;
    steps(&mut bodies, 180);
    assert!(the(&bodies, owner).asleep, "owner starts asleep next to 1-cell wall");

    // Mass of 2x2x2 steel block is small; a huge thruster burst drives ~450 cells/s on the very first step.
    let inv_m = the(&bodies, owner).inv_mass;
    let force_for_450_per_step = (450.0 / STEP) / inv_m;
    let tid = bodies.joints.add_thruster(
        Thruster::new(owner, [0.0; 3], [1.0, 0.0, 0.0], force_for_450_per_step).with_fuel(5.0),
    );
    let _sid = bodies.joints.add_sensor(
        owner,
        SensorKind::Speed { threshold: 100.0, axis_local: None, trigger_above: false },
        SensorAction::SetThrusterThrottle { thruster_id: tid, on_throttle: 1.0, off_throttle: 0.0 },
    );

    let mut max_front_x = f32::NEG_INFINITY;
    for _ in 0..4 {
        steps(&mut bodies, 1);
        let front_x = bodies.origin.told(the(&bodies, owner).pos)[0] + 1.0;
        max_front_x = max_front_x.max(front_x);
    }
    assert!(
        max_front_x < wall_x as f32 + 1.0,
        "sensor-woken thruster burst tunneled 10 cm steel wall on first powered step (max front_x={max_front_x:.2}, wall_x={wall_x})"
    );
}
