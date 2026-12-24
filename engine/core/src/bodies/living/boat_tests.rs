//! A motor boat on a level bed 3 m under the sea (#2542). Speeds in cells/s, heights in cells.
use super::boat::BoatTune;
use super::tests::{car, level, the};
use super::*;
use crate::kinds::{BRICK, CONCRETE, OWN, ROCK, SAND, STEEL, WOOD, kind};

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

/// A post three cells square in the boat's way (its bow is from z 4055 to 4077), from the bed to so far over the sea.
fn pile(x: i32, z: i32, over: i32) -> Vec<Run> {
    (BED..SEA + over).flat_map(|y| (z..z + 3).map(move |z| Run { x0: x, x1: x + 3, y, z, kind: kind(WOOD, OWN) })).collect()
}

/// A boat brought to about this speed by its own propeller, and where its bow is then along x.
fn under_way(speed: f32) -> (Bodies, u32, i32) {
    let (mut world, id) = boat();
    at_rest(&mut world, id);
    for _ in 0..(12.0 / STEP) as usize {
        if lies(&world, id).ahead >= speed {
            break;
        }
        drive(&mut world, id, STEP, 1.0, 0.0, |_, _| {});
    }
    let ahead = lies(&world, id).ahead;
    assert!((speed..speed + 2.0).contains(&ahead), "gathered {ahead} of {speed}");
    let bow = nose(&world, id);
    (world, id, bow.ceil() as i32)
}

fn nose(world: &Bodies, id: u32) -> f32 {
    world.origin.told(the(world, id).aabb().max)[0]
}

fn standing(world: &mut Bodies, runs: &[Run]) -> usize {
    runs.iter().map(|r| (r.x0..r.x1).filter(|&x| world.ground.solid(x, r.y, r.z)).count()).sum()
}

#[test]
fn at_speed_it_goes_through_a_wooden_pile() {
    // One that carries a landing 2 m over the sea, one a pier at 2.8 m, and a tall mooring post: met with the middle of
    // the bow and to either side of it.
    for (over, z) in [(20, 4065), (28, 4065), (45, 4065), (28, 4060), (28, 4071)] {
        let run = |with: bool| {
            let (mut world, id, bow) = under_way(150.0);
            let (x, first) = (bow + 30, world.next);
            let post = pile(x, z, over);
            // What it carries: a platform that nothing else holds.
            let deck: Vec<Run> = (0..2).flat_map(|y| (z - 4..z + 7).map(move |z| Run { x0: x - 4, x1: x + 7, y: SEA + over + y, z, kind: kind(WOOD, OWN) })).collect();
            if with {
                world.ground.push(Edit::Runs(post.iter().chain(&deck).cloned().collect()), false, None);
            }
            let (mut worst, mut slowest) = (0.0_f32, f32::MAX);
            drive(&mut world, id, 1.0, 1.0, 0.0, |_, l| {
                worst = worst.max(l.bow.abs()).max(l.roll.abs());
                slowest = slowest.min(l.ahead);
            });
            let past = nose(&world, id) - x as f32;
            (world, id, first, post, deck, worst, slowest, past)
        };
        let (_, _, _, _, _, _, free, free_past) = run(false);
        let (mut world, id, first, post, deck, worst, slowest, past) = run(true);
        eprintln!("{over} over the sea at z {z}: slowed to {slowest} (free {free}), {past} cells past it (free {free_past}), tilts {worst}°");
        assert!(past > 60.0, "went {past} cells past it");
        assert!((5.0..60.0).contains(&(free - slowest)), "it lost {} cells/s", free - slowest);
        assert!(worst < 20.0, "tilted {worst}°");
        let in_way: Vec<Run> = post.iter().filter(|r| (SEA - 2..SEA + 8).contains(&r.y)).cloned().collect();
        assert_eq!(standing(&mut world, &in_way), 0, "nothing stands where it went");

        // What stood on it comes down, and what broke out of it floats.
        drive(&mut world, id, 3.0, 1.0, 0.0, |_, _| {});
        let above: Vec<Run> = post.iter().filter(|r| r.y >= SEA + 8).chain(&deck).cloned().collect();
        assert_eq!(standing(&mut world, &above), 0, "what it held up still hangs");
        let pieces: Vec<(usize, f32)> = world.list.iter().filter(|b| b.id >= first && b.live.is_none()).map(|b| (b.count, b.pos[1] - SEA as f32)).collect();
        eprintln!("pieces (cells, over the sea): {pieces:?}");
        assert!(pieces.len() >= 3, "it threw {} pieces", pieces.len());
        assert!(pieces.iter().all(|p| p.1.abs() < 8.0), "not all float: {pieces:?}");
        assert!(pieces.iter().any(|p| p.0 >= 242), "the platform did not come down whole: {pieces:?}");
    }
}

#[test]
fn slowly_it_bumps_a_pile_and_stops() {
    for (speed, z) in [(14.0, 4065), (20.0, 4065), (30.0, 4065), (20.0, 4057), (20.0, 4060), (20.0, 4072)] {
        let (mut world, id, bow) = under_way(speed);
        let post = pile(bow + 3, z, 14);
        world.ground.push(Edit::Runs(post.clone()), false, None);
        let all = standing(&mut world, &post);
        let (mut slowest, mut past) = (f32::MAX, f32::MIN);
        for _ in 0..360 {
            drive(&mut world, id, STEP, 0.0, 0.0, |_, l| slowest = slowest.min(l.ahead));
            past = past.max(nose(&world, id) - (bow + 3) as f32);
        }
        let stands = standing(&mut world, &post);
        eprintln!("at {speed}, z {z}: slowed to {slowest}, bow {past} cells past the face, {stands} of {all} cells stand");
        assert!(slowest < 3.0, "still makes {slowest}");
        assert!(past < 2.0, "went {past} cells past it");
        assert_eq!(stands, all, "the pile stands whole");
    }
}

#[test]
fn a_sea_wall_stops_it_at_any_speed() {
    for stuff in [ROCK, CONCRETE, BRICK, STEEL] {
        for (speed, thick) in [(20.0, 1), (60.0, 1), (150.0, 1), (20.0, 10), (60.0, 10), (150.0, 10), (300.0, 10), (400.0, 10)] {
            let (mut world, id, bow) = under_way(f32::min(speed, 170.0));
            // Told tough, to see the wall's part: at these speeds the wall breaks a boat up.
            let b = world.list.iter_mut().find(|b| b.id == id).unwrap();
            b.live.as_mut().unwrap().tough = 2000.0;
            b.vel[0] = speed;
            let x = bow + 10;
            let wall: Vec<Run> = (BED..SEA + 28).flat_map(|y| (3950..4180).map(move |z| Run { x0: x, x1: x + thick, y, z, kind: kind(stuff, OWN) })).collect();
            world.ground.push(Edit::Runs(wall.clone()), false, None);
            let mut most = f32::MIN;
            for _ in 0..240 {
                drive(&mut world, id, STEP, 1.0, 0.0, |_, _| {});
                most = most.max(nose(&world, id) - x as f32);
            }
            let holes = wall.iter().filter(|r| (r.x0..r.x1).all(|x| !world.ground.solid(x, r.y, r.z))).count();
            eprintln!("stuff {stuff}, {thick} thick, at {speed}: bow {most} cells past its face, {holes} cells open right through");
            assert!((-1.0..3.0).contains(&most), "stuff {stuff} at {speed}: went {most} cells into it");
            assert!(thick == 1 || holes == 0, "stuff {stuff} at {speed}: {holes} cells open right through");
        }
    }
}
