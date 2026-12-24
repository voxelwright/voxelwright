//! A motor boat on a level bed 3 m under the sea (#2542). Speeds in cells/s, heights in cells.
use super::boat::BoatTune;
use super::tests::{car, level, the};
use super::*;
use crate::kinds::{OWN, SAND, WOOD, kind};

const BED: i32 = 2400;
const SEA: i32 = BED + 30;
const HULL: [usize; 3] = [60, 14, 22];
/// Today's hover motor for a craft this size: it rides 5 cells over the sea at up to 180 cells/s.
const MOTOR: [f32; 11] = [0.0, 1.0, 60.0, 180.0, 0.0, 5.0, 0.0, 6.0, 1.2, 0.0, 120.0];

/// An open hull, one cell thick, told 900 kg, its bottom 4 cells under the sea.
fn hover(world: &mut Bodies) -> u32 {
    let [x, _, z] = level(world);
    world.sea_level = Some(SEA as f32);
    let [sx, sy, sz] = HULL;
    let mut cells = vec![0; sx * sy * sz];
    for (i, cell) in cells.iter_mut().enumerate() {
        let (cx, cz, cy) = (i % sx, i / sx % sz, i / sx / sz);
        if cy == 0 || cx == 0 || cz == 0 || cx == sx - 1 || cz == sz - 1 {
            *cell = kind(WOOD, OWN);
        }
    }
    let id = world.spawn(cells, HULL, [x, SEA - 4, z], false);
    assert!(world.motor(id, &MOTOR));
    assert!(world.set_mass_spec(id, ballast::MassSpec { mass: Some(900.0), ..Default::default() }));
    id
}

fn boat() -> (Bodies, u32) {
    let mut world = Bodies::new();
    let id = hover(&mut world);
    assert!(world.set_boat(id, BoatTune::default()));
    (world, id)
}

/// How the hull lies and goes: its lowest middle against the sea, bow up and right side down (degrees), speed ahead and
/// to the right, and its heading (degrees, right is more).
#[derive(Clone, Copy, Debug)]
struct Lies {
    draught: f32,
    bow: f32,
    roll: f32,
    ahead: f32,
    aside: f32,
    heading: f32,
}

fn lies(world: &Bodies, id: u32) -> Lies {
    let b = the(world, id);
    let [bow, right] = [[1.0, 0.0, 0.0], [0.0, 0.0, 1.0]].map(|v| turn(b.rot, v));
    let keel = turn(b.rot, [HULL[0] as f32 / 2.0 - b.com[0], -b.com[1], HULL[2] as f32 / 2.0 - b.com[2]]);
    Lies {
        draught: SEA as f32 - b.pos[1] - keel[1],
        bow: bow[1].asin().to_degrees(),
        roll: -right[1].asin().to_degrees(),
        ahead: dot(b.vel, bow),
        aside: dot(b.vel, right),
        heading: bow[2].atan2(bow[0]).to_degrees(),
    }
}

/// Drives for so long, and hands every step to `see` with its time.
fn drive(world: &mut Bodies, id: u32, seconds: f32, go: f32, rudder: f32, mut see: impl FnMut(f32, Lies)) {
    for step in 1..=(seconds / STEP).round() as usize {
        world.out.clear();
        assert!(world.drive(id, go, rudder, 0.0, false, false), "it is still one boat");
        world.advance(STEP);
        see(step as f32 * STEP, lies(world, id));
    }
}

fn at_rest(world: &mut Bodies, id: u32) -> Lies {
    drive(world, id, 4.0, 0.0, 0.0, |_, _| {});
    lies(world, id)
}

#[test]
fn a_boat_floats_planes_and_settles() {
    let (mut world, id) = boat();
    let rest = at_rest(&mut world, id);
    eprintln!("at rest {rest:?}");
    assert!((2.0..=6.0).contains(&rest.draught), "draws {} cells", rest.draught);
    assert!(rest.bow.abs() < 3.0 && rest.roll.abs() < 3.0, "{rest:?}");

    let (mut fast_at, mut climb) = (f32::INFINITY, 0.0_f32);
    drive(&mut world, id, 12.0, 1.0, 0.0, |t, l| {
        if l.ahead >= 150.0 {
            fast_at = fast_at.min(t);
        } else {
            climb = climb.max(l.bow);
        }
        assert!(l.ahead <= 200.0, "{l:?} at {t}s");
        assert!(l.bow > -2.0, "digs its bow in: {l:?} at {t}s");
    });
    let planing = lies(&world, id);
    eprintln!("150 cells/s after {fast_at}s, bow up to {climb}° on the way, then {planing:?}");
    assert!((4.0..=10.0).contains(&fast_at), "reached 150 cells/s after {fast_at}s");
    assert!((4.0..=12.0).contains(&climb), "bow rose {climb}°");
    assert!(planing.bow.abs() < 5.0, "{planing:?}");
    assert!(rest.draught - planing.draught >= 1.5, "rose {} cells", rest.draught - planing.draught);

    let mut slow_at = f32::INFINITY;
    drive(&mut world, id, 14.0, 0.0, 0.0, |t, l| {
        if l.ahead < 30.0 {
            slow_at = slow_at.min(t);
        }
    });
    let settled = lies(&world, id);
    eprintln!("under 30 cells/s after {slow_at}s, then {settled:?}");
    assert!(slow_at < 8.0, "still over 30 cells/s after {slow_at}s");
    assert!((settled.draught - rest.draught).abs() < 0.3, "{settled:?} against {rest:?}");
}

#[test]
fn drag_falls_once_it_planes() {
    let (mut world, id) = boat();
    at_rest(&mut world, id);
    let (low, level) = (the(&world, id).pos[1], the(&world, id).rot);
    drive(&mut world, id, 10.0, 1.0, 0.0, |_, _| {});
    // Off the throttle, what is left ahead is drag. The same speed, on the plane and pressed down to its draught.
    drive(&mut world, id, STEP, 0.0, 0.0, |_, _| {});
    let (water, origin, sea) = (&world.water, world.origin, world.sea_level);
    let b = &mut world.list[0];
    b.vel = [150.0, 0.0, 0.0];
    let planing = float::step(water, origin, sea, b, STEP).force[0];
    (b.pos[1], b.rot) = (low, level);
    let pressed = float::step(water, origin, sea, b, STEP).force[0];
    eprintln!("drag {planing} planing, {pressed} at its draught");
    assert!(planing < 0.0 && pressed < planing * 1.5);
}

#[test]
fn it_carves_and_stays_upright() {
    for side in [1.0_f32, -1.0] {
        let (mut world, id) = boat();
        at_rest(&mut world, id);
        drive(&mut world, id, 10.0, 1.0, 0.0, |_, _| {});
        let before = lies(&world, id);
        assert!(before.ahead > 150.0, "{before:?}");
        let (mut was, mut turned, mut turned_at) = (before.heading, 0.0_f32, f32::INFINITY);
        let (mut most_roll, mut most_slip) = (0.0_f32, 0.0_f32);
        drive(&mut world, id, 8.0, 1.0, side, |t, l| {
            turned += (l.heading - was + 540.0).rem_euclid(360.0) - 180.0;
            was = l.heading;
            if turned * side >= 180.0 {
                turned_at = turned_at.min(t);
            }
            most_roll = most_roll.max(l.roll.abs());
            most_slip = most_slip.max(l.aside.abs().atan2(l.ahead).to_degrees());
        });
        // Then the other way at once, which must not trip it.
        drive(&mut world, id, 4.0, 1.0, -side, |_, l| most_roll = most_roll.max(l.roll.abs()));
        eprintln!("side {side}: 180° in {turned_at}s, roll {most_roll}°, slip {most_slip}°");
        assert!(turned_at < 6.0, "turned {turned}° in 8s");
        assert!(most_roll < 25.0, "rolled {most_roll}°");
        assert!(most_slip < 25.0, "slid {most_slip}° off its bow");
    }
}

#[test]
fn no_push_without_water() {
    let (mut world, id) = boat();
    // A beach from the bed, one up in eight, 900 cells ahead of the boat.
    let from = 1700;
    let runs = (0..90).flat_map(|up| {
        (3950..4180).map(move |z| Run { x0: from + 8 * up, x1: 3600, y: BED + up, z, kind: kind(SAND, OWN) })
    });
    world.ground.push(Edit::Runs(runs.collect()), false, None);
    let shore = (from + 8 * (SEA - BED)) as f64;
    at_rest(&mut world, id);
    let mut fastest = 0.0_f32;
    drive(&mut world, id, 14.0, 1.0, 0.0, |_, l| fastest = fastest.max(l.ahead));
    let b = the(&world, id);
    let stopped = world.place_of(b);
    let stern = turn(b.rot, sub([0.0; 3], b.com))[1] + b.pos[1];
    eprintln!("ran at {fastest}, stopped {} cells up the beach, stern {} over the sea", stopped[0] - shore, stern - SEA as f32);
    assert!(fastest > 150.0);
    assert!(stopped[0] > shore, "it ran ashore");
    assert!(stern > SEA as f32, "its stern is out of the water");
    assert!(crate::math::len3(b.vel) < 1.0, "it stopped, {:?}", b.vel);
    assert!(turn(b.rot, [0.0, 1.0, 0.0])[1] > 0.9, "it lies upright");
    for (go, rudder) in [(1.0, 1.0), (-1.0, -1.0)] {
        drive(&mut world, id, 3.0, go, rudder, |_, _| {});
    }
    let after = world.place_of(the(&world, id));
    let moved = (0..3).map(|a| (after[a] - stopped[a]).abs()).fold(0.0, f64::max);
    assert!(moved < 0.5, "throttle ashore moved it {moved} cells");
}

#[test]
fn the_same_run_twice_is_the_same() {
    let run = || {
        let (mut world, id) = boat();
        let mut path = Vec::new();
        for (go, rudder) in [(1.0, 0.0), (1.0, 0.7), (0.3, -1.0), (-1.0, 0.4)] {
            drive(&mut world, id, 3.0, go, rudder, |_, _| {});
            let b = the(&world, id);
            path.extend([b.pos, b.vel, b.spin].concat().into_iter().chain(b.rot).map(f32::to_bits));
        }
        // (It went somewhere, afloat: two runs that stand still are the same too.)
        assert!(lies(&world, id).draught > 1.0, "{:?}", lies(&world, id));
        path
    };
    assert_eq!(run(), run());
}

#[test]
fn only_what_is_made_a_boat_is_one_and_a_retune_keeps_it() {
    // Today's hover craft is still held level and brought to speed by its motor, water or none.
    let mut world = Bodies::new();
    let craft = hover(&mut world);
    drive(&mut world, craft, 2.0, 1.0, 0.0, |_, l| assert!(l.bow.abs() < 0.5, "{l:?}"));
    let live = the(&world, craft).live.as_ref().unwrap();
    assert!(live.aloft() && live.boat().is_none());

    let (mut world, id) = boat();
    let mut motor = MOTOR;
    motor[10] = 400.0;
    assert!(world.motor(id, &motor));
    let floats = at_rest(&mut world, id);
    assert!((2.0..=6.0).contains(&floats.draught), "a new motor made it hover again: {floats:?}");
    assert_eq!(the(&world, id).live.as_ref().unwrap().tough, 400.0);

    let deeper = BoatTune { draught: 5.5, ..Default::default() };
    assert!(world.set_boat(id, deeper));
    let laden = at_rest(&mut world, id);
    assert!((laden.draught - 5.5).abs() < 0.3, "{laden:?}");

    let wheels = car(&mut world, [900, BED + 3, 4055]);
    assert!(!world.set_boat(wheels, BoatTune::default()), "a car is no boat");
    assert!(!world.set_boat(id, BoatTune { draught: f32::NAN, ..Default::default() }));
    assert!(!world.set_boat(u32::MAX, BoatTune::default()));
}
