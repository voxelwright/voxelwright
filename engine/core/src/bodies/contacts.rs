//! How bodies touch, come to rest and sleep (#335): one test for each fault the #304 sweep found in `Bodies::step`,
//! `keep`, `settle_islands` and what puts bodies down. Each failed on the code before its fix.
//!
//! The fixes to how bodies touch are in (#354). Those to who is held and who may sleep are not: two reviews found
//! them not converging, and they are #370's to make, around one owner for "is this body held". Their tests are kept
//! here as that issue's bar, each ignored with what goes wrong today. Three more guard against faults that #354's
//! own sleeping changes had and main's sleeping does not, and so pass and run: each says so.
//!
//!   cargo test --lib contacts
//!   cargo test --lib contacts -- --ignored      (#370's bar)
use super::living::tests::{car, level, person, spot, the};
use super::*;
use crate::kinds::{BRICK, CONCRETE, OWN, STEEL, WOOD, kind};

/// The top of `level`'s road, and a place on it well clear of where its cars go.
const ROAD: i32 = 2400;
const X: i32 = 1200;
const Z: i32 = 4060;

fn solid(size: [usize; 3], stuff: u8) -> Vec<Kind> {
    vec![kind(stuff, OWN); size[0] * size[1] * size[2]]
}

/// A body of one stuff with its low corner at a place, not yet moving. Returns its id.
fn body(bodies: &mut Bodies, size: [usize; 3], stuff: u8, low: [i32; 3]) -> u32 {
    let id = bodies.next;
    bodies.next += 1;
    bodies.list.push(Body::new(id, solid(size, stuff), size, low).seat(bodies.origin));
    id
}

fn of(bodies: &mut Bodies, id: u32) -> &mut Body {
    bodies.list.iter_mut().find(|b| b.id == id).expect("the body is there")
}

fn has(bodies: &Bodies, id: u32) -> bool {
    bodies.list.iter().any(|b| b.id == id)
}

/// So many steps, one a call. Returns the records told.
fn steps(bodies: &mut Bodies, n: usize) -> Vec<u32> {
    let mut out = Vec::new();
    for _ in 0..n {
        bodies.out.clear();
        bodies.advance(STEP);
        out.extend_from_slice(&bodies.out);
    }
    out
}

fn records(out: &[u32], tag: u32) -> Vec<Vec<u32>> {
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
fn any_solid(bodies: &mut Bodies, lo: [i32; 3], hi: [i32; 3]) -> bool {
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
    keep(&mut found, 0, NONE, [0.0, 0.0, 0.0, 1.0], &mut out);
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
#[ignore = "#370: a plank that comes to rest on a parked car is put down as cells of the world on its roof (#335 item 3)"]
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
#[ignore = "#370: masonry that comes to rest on a parked car is put down as cells of the world on its roof (#335 item 3)"]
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
#[ignore = "#370: wood afloat, touching nothing, is put down as cells at the waterline by the `stuck` and `OLD * 3` rules (#335 item 6)"]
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
#[ignore = "#370: two parked cars that touch wake each other and never sleep (#335 item 7)"]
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
#[ignore = "#370: a sleeper woken by a touch has no turn against the world in that step, and is driven into the road (#335 item 8)"]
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

/// Someone moved from elsewhere (a ghost) who walks into a parked car meets it: the car wakes, and the solver
/// steps. A ghost is always asleep, two sleepers are not tried against each other, and nothing steps while all
/// sleep: they went through it.
#[test]
#[ignore = "#370: a ghost put into a sleeping car does not wake it, and nothing steps (#335 item 9)"]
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
#[ignore = "#370: a body on a joint is never ready to sleep, and keeps the solver stepping (#335 item 10)"]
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

/// What is asked of where bodies are (`broadphase_query_aabb`) is answered from where they are now: a living thing
/// that has been put somewhere else is found there, and after one has been taken away and a ball thrown, the ball
/// is found where it is. Neither `place`, `vanish` nor `throw_ball` said that what had been built was out of date.
#[test]
fn where_bodies_are_is_asked_afresh_after_one_is_put_taken_or_thrown() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let walker = person(&mut bodies, [low[0], low[1], low[2] + 60], 45.0);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 30);
    let mut hits = Vec::new();
    let near = |p: V| Aabb::new([p[0] - 1.0, p[1] - 1.0, p[2] - 1.0], [p[0] + 1.0, p[1] + 1.0, p[2] + 1.0]);
    // Put somewhere else.
    let at = spot(&bodies, id);
    let to = [at[0] + 500.0, at[1], at[2]];
    assert!(bodies.place(id, to, [0.0, 0.0, 0.0, 1.0]));
    let index = bodies.list.iter().position(|b| b.id == id).unwrap();
    bodies.broadphase_query_aabb(near(the(&bodies, id).pos), &mut hits);
    assert!(hits.contains(&index), "put 50 m on, the car is found where it is: {hits:?}");
    steps(&mut bodies, 30);
    // One taken away, and a ball thrown: the list is as long as it was, and holds other things.
    assert!(bodies.vanish(walker));
    bodies.throw_ball([to[0], to[1] + 80.0, to[2] + 150.0], [0.0; 3], 2, kind(BRICK, OWN));
    let (index, ball) = (bodies.list.len() - 1, bodies.list.last().unwrap().pos);
    bodies.broadphase_query_aabb(near(ball), &mut hits);
    assert!(hits.contains(&index), "the ball is found where it is: {hits:?}");
}

/// A living thing taken out of the world lets go of what slept on it and of what was tied to it: the crate on a
/// car's roof wakes and comes down, and the rope to it is broken. `vanish` left the crate asleep in the air and the
/// rope whole.
#[test]
fn a_living_thing_that_vanishes_lets_go_of_what_lay_on_it_and_hung_from_it() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let crate_ = body(&mut bodies, [6, 3, 6], WOOD, [low[0] + 17, roof + 3, low[2] + 6]);
    of(&mut bodies, crate_).persist_sleep = true;
    steps(&mut bodies, 480);
    assert!(the(&bodies, crate_).asleep && the(&bodies, id).asleep, "the crate sleeps on the sleeping car");
    let at = spot(&bodies, id);
    let rope = bodies.add_rope(0, id, [at[0], at[1] + 60.0, at[2]], [at[0], at[1] + 4.0, at[2]], 80.0, 0.0);
    assert_ne!(rope, 0);
    let lay = spot(&bodies, crate_)[1];
    assert!(bodies.vanish(id));
    let let_go = bodies.joints.get(rope).is_none_or(|j| j.broken);
    steps(&mut bodies, 120);
    let came_down = !has(&bodies, crate_) || spot(&bodies, crate_)[1] < lay - 3.0;
    assert!(let_go && came_down, "the rope to it is let go: {let_go}; the crate comes down: {came_down}");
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
/// lay on it comes down. It was left asleep in the air.
#[test]
#[ignore = "#370: `retire_oldest_debris` leaves what slept on the body it puts out asleep in the air"]
fn what_lay_on_a_body_that_is_put_out_wakes() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let under = body(&mut bodies, [8, 4, 8], STEEL, [X, ROAD, Z]);
    let upper = body(&mut bodies, [6, 4, 6], STEEL, [X + 1, ROAD + 4, Z + 1]);
    for id in [under, upper] {
        of(&mut bodies, id).persist_sleep = true;
    }
    steps(&mut bodies, 360);
    assert!(the(&bodies, under).asleep && the(&bodies, upper).asleep, "the two sleep, one on the other");
    assert!(bodies.retire_oldest_debris());
    assert!(!has(&bodies, under), "the lower is put out");
    assert!(!the(&bodies, upper).asleep, "and the upper wakes");
}

/// A plank asleep on a parked car is still on the car in the step something else wakes them, however long it has
/// been about: it stays a body (or, old, goes as dust), and nothing of it is left over the road when the car drives
/// off. Woken by what struck the car, it had what it touched cleared after the car had been found under it, leant on
/// nothing for that step, and after eight seconds about was put down as cells of the world on the roof.
#[test]
#[ignore = "#370: a plank does not sleep on a parked car, it is put down as cells on its roof (#335 item 3, #354 review flag 1)"]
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
/// (That was #354's own sleeping of what hangs on a joint, which is not in: on main such a body never sleeps, and
/// this passes. It runs as a guard for #370.)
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
#[ignore = "#370: `vanish` wakes nothing: someone asleep on a car that is taken away sleeps on in the air (#354 review flag 8)"]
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
/// (That was #354's own `drowse`, which is not in: on main a living thing's second of quiet starts again each time
/// it sleeps, and this passes. It runs as a guard for #370.)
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
#[ignore = "#370: what lies on a ghost is put down as cells on it, and a ghost that moves away wakes nothing"]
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
/// (That was #354's own `waits`, which is not in: on main the board is put down as the block is, and this passes.
/// It runs as a guard for #370.)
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
