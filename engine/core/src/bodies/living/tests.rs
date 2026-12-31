//! Core living-body unit tests (#245, #332, #584).
use super::surface::*;
use super::*;
use crate::kinds::{BRICK, OWN, STEEL, WOOD, kind};

/// The street the solver's own tests use: it rises along x, two cells in four metres.
const X: i32 = 700;
const Z: i32 = 4070;

/// A box with walls one cell thick.
pub fn shell(size: [usize; 3], k: Kind) -> Vec<Kind> {
    let mut cells = vec![0; size[0] * size[1] * size[2]];
    for y in 0..size[1] {
        for z in 0..size[2] {
            for x in 0..size[0] {
                if x == 0 || y == 0 || z == 0 || x == size[0] - 1 || y == size[1] - 1 || z == size[2] - 1 {
                    cells[x + size[0] * (z + size[2] * y)] = k;
                }
            }
        }
    }
    cells
}

const CAR: [usize; 3] = [42, 10, 18];
/// The engine's own car, as the page makes it (`page/living.ts` `car`): a steel shell 4.2 m long under a glass
/// cabin, four wheels with a foot at each, the front two steering and the back two driving, 6 m/s gathered each
/// second up to 20 m/s. Its wheels stand over the road on their feet: nothing of it but its feet meets the road.
pub fn car(bodies: &mut Bodies, low: [i32; 3]) -> u32 {
    laden(bodies, low, 0)
}

/// The engine's car with so many cells of steel laid inside its lower shell along its right side (+z), from the
/// side in: a car as lopsided as one made from words or a photograph is.
pub fn laden(bodies: &mut Bodies, low: [i32; 3], load: usize) -> u32 {
    let mut cells = vec![0; CAR[0] * CAR[1] * CAR[2]];
    let mut set = |x: usize, y: usize, z: usize, k: Kind| cells[x + CAR[0] * (z + CAR[2] * y)] = k;
    for y in 2..10 {
        for z in 1..17 {
            for x in 0..42 {
                let cabin = y >= 6;
                if cabin && !(10..31).contains(&x) {
                    continue;
                }
                let (x0, x1, y0, y1) = if cabin { (10, 30, 6, 9) } else { (0, 41, 2, 5) };
                if x == x0 || x == x1 || z == 1 || z == 16 || y == y0 || y == y1 {
                    set(x, y, z, if cabin && y > 6 && y < 9 { kind(crate::kinds::GLASS, OWN) } else { kind(STEEL, OWN) });
                }
            }
        }
    }
    for z in [3, 4, 13, 14] { for y in [3, 4] { set(41, y, z, kind(crate::kinds::LAMP, OWN)); } }
    for k in 0..load {
        let (x, y, z) = (1 + k % 40, 3 + k / 40 % 2, 15 - k / 80);
        set(x, y, z, kind(STEEL, OWN));
    }
    for x0 in [4, 32] {
        for z in [0, 17] {
            for x in x0..x0 + 6 {
                for y in 0..6 {
                    if !((x == x0 || x == x0 + 5) && (y == 0 || y == 5)) {
                        set(x, y, z, kind(STEEL, OWN));
                    }
                }
            }
        }
    }
    let id = bodies.spawn(cells, CAR, low, false);
    let mut numbers = vec![0.0, 1.3, 60.0, 200.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
    for (x, z, front) in [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)] {
        numbers.extend([x, 3.0, z, 6.0, front as u32 as f32, !front as u32 as f32]);
    }
    assert!(bodies.motor(id, &numbers));
    id
}

/// A car as fast as a real one (`~/.village/engine/fast-voxels`, the Richter K3's measured motor): 240 km/h at the
/// top, 0 to 100 in 6.3 s, all four feet driving. A steel shell 4.8 m by 2.2 m with its floor so many cells up
/// (2 is a real car's 0.2 m; at none it scrapes the road).
pub fn fast_car(bodies: &mut Bodies, low: [i32; 3], floor: usize) -> u32 {
    let size = [48usize, 16, 22];
    let mut cells = shell(size, kind(STEEL, OWN));
    for y in 0..floor { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
    let id = bodies.spawn(cells, size, low, false);
    let mut numbers = vec![0.0, 0.88, 56.0, 666.7, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
    for (x, z, reach, front) in [(38.56, 2.7, 5.94, true), (38.56, 19.3, 5.94, true), (9.62, 2.7, 7.09, false), (9.62, 19.3, 7.09, false)] {
        numbers.extend([x, 3.88, z, reach, front as u32 as f32, 1.0]);
    }
    numbers.extend([1.0, 0.0]);
    assert!(bodies.motor(id, &numbers));
    id
}

/// A streetcar's box (14.3 m by 3.1 m) with its running gear low down, as `engine/sf/fleet.ts` `HANDLING` says.
#[test]
fn a_streetcar_stands_drives_and_turns() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let size = [143usize, 51, 31];
    let mut cells = shell(size, kind(STEEL, OWN));
    for y in 0..3 { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
    let id = bodies.spawn(cells, size, low, false);
    assert_ne!(id, 0, "a body this long lives");
    let mut numbers = vec![0.0, 0.8, 60.0, 220.0, 0.38, 0.0, 0.0, 0.0, 0.0, 0.0, 720.0];
    for (x, z, front) in [(113.06, 7.52, true), (113.06, 23.48, true), (26.83, 7.52, false), (26.83, 23.48, false)] {
        numbers.extend([x, 3.3, z, 5.5, front as u32 as f32, !front as u32 as f32]);
    }
    assert!(bodies.motor(id, &numbers));
    assert!(bodies.set_mass_spec(id, crate::bodies::ballast::MassSpec { mass: Some(15000.0), com: Some([71.5, 6.0, 15.5]), ..Default::default() }));
    let d = flat_out(&mut bodies, id, 8.0, false);
    assert!(d.rest > 0.5 && d.lowest > 0.2, "stands clear of the road: {} at rest, {} at the lowest", d.rest, d.lowest);
    assert!(d.fastest > 100.0 && d.fastest < 300.0, "{} cells/s", d.fastest);
    assert!(d.off < 5.0 && !d.broke, "{} off its line", d.off);
    run(&mut bodies, 3.0, id, [0.6, 1.0, 0.0]);
    let up = turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1];
    assert!(up > 0.9, "stays upright in a turn: {up}");
    assert_eq!(bodies.spawn(vec![kind(STEEL, OWN); 161], [161, 1, 1], low, false), 0);
}

/// A level strip of road high over the town, 3 km long and 35 m wide, its top at 2400. Returns where a car's
/// low corner goes on it, at x 760.
pub fn level(bodies: &mut Bodies) -> [i32; 3] {
    let runs: Vec<Run> = (2398..2400).flat_map(|y| (3900..4250).map(move |z| Run { x0: 0, x1: 30000, y, z, kind: kind(crate::kinds::ASPHALT, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    [760, 2403, 4055]
}

/// Where a car's low corner goes on the main street at x 760: the lane between z 4046 and 4094 is clear for a
/// kilometre, and climbs 4% to 13%.
pub fn street() -> [i32; 3] {
    [760, city::ground(785, 4065) + 4, 4055]
}

/// How far its lowest point that can meet the world is over the ground under it (cells).
pub fn clearance(bodies: &mut Bodies, id: u32) -> f32 {
    let b = bodies.list.iter().find(|b| b.id == id).unwrap();
    let points: Vec<V> = b.points.iter().map(|&p| add(b.pos, turn(b.rot, p))).collect();
    let origin = bodies.origin;
    points.iter().map(|p| {
        let [x, _, z] = origin.cell(*p);
        let mut y = p[1].floor() as i32 + 2;
        while y > p[1] as i32 - 40 && !bodies.ground.solid(x, y, z) { y -= 1; }
        p[1] - (y + 1) as f32
    }).fold(f32::MAX, f32::min)
}

/// How far its feet are pressed in, on the mean (cells).
pub fn pressed(bodies: &Bodies, id: u32) -> f32 {
    let feet = &the(bodies, id).live.as_ref().unwrap().feet;
    feet.iter().map(|f| f.pressed).sum::<f32>() / feet.len() as f32
}

/// What a run flat out showed: how fast, how far, how low its lowest point came over the road (and stood at
/// rest), how much lower than it stands it rode on its feet over any second, how often it struck the world, how
/// far off its line it went.
pub struct Drove { pub fastest: f32, pub went: f32, pub seconds: f32, pub lowest: f32, pub rest: f32, pub sank: f32, pub struck: usize, pub broke: bool, pub off: f32 }

/// Left to stand for 2 s, then flat out along +x for so many seconds, told no turn. With `say`, a line a second.
pub fn flat_out(bodies: &mut Bodies, id: u32, seconds: f32, say: bool) -> Drove {
    run(bodies, 2.0, id, [0.0; 3]);
    let (rest, stands, from) = (clearance(bodies, id), pressed(bodies, id), spot(bodies, id));
    let mut d = Drove { fastest: 0.0, went: 0.0, seconds: 0.0, lowest: rest, rest, sank: 0.0, struck: 0, broke: false, off: 0.0 };
    let mut sunk = Vec::new();
    for k in 1..=(seconds * 60.0) as usize {
        bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        d.struck += records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).count();
        if !bodies.list.iter().any(|b| b.id == id && b.live.is_some()) {
            d.broke = true;
            break;
        }
        d.seconds = k as f32 / 60.0;
        let low = clearance(bodies, id);
        d.lowest = d.lowest.min(low);
        sunk.push(pressed(bodies, id) - stands);
        if sunk.len() >= 60 {
            d.sank = d.sank.max(sunk[sunk.len() - 60..].iter().sum::<f32>() / 60.0);
        }
        let b = the(bodies, id);
        let speed = dot(b.vel, b.vel).sqrt();
        d.fastest = d.fastest.max(speed);
        let at = spot(bodies, id);
        d.off = d.off.max((at[2] - from[2]).abs());
        d.went = at[0] - from[0];
        if say && k % 60 == 0 {
            let feet: Vec<f32> = b.live.as_ref().unwrap().feet.iter().map(|f| (f.pressed * 10.0).round() / 10.0).collect();
            eprintln!("  {:4.0} s: {:4.0} km/h at x {:5.0}, its lowest point {low:.2} over the road, {:5.1} off its line, feet pressed {feet:?}, tipped {:.1}, {} strikes", d.seconds, speed * 0.36, at[0], at[2] - from[2], tipped(b), d.struck);
        }
    }
    d
}

pub fn tipped(b: &Body) -> f32 {
    (1.0 - 2.0 * (b.rot[0] * b.rot[0] + b.rot[2] * b.rot[2])).clamp(-1.0, 1.0).acos().to_degrees()
}

/// Runs the solver for some seconds, telling one thing the same all the while. Returns the records told.
pub fn run(bodies: &mut Bodies, seconds: f32, id: u32, told: [f32; 3]) -> Vec<u32> {
    let mut out = Vec::new();
    for _ in 0..(seconds * 60.0) as usize {
        bodies.drive(id, told[0], told[1], told[2], false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        out.extend_from_slice(&bodies.out);
    }
    out
}

pub(crate) fn records(out: &[u32], tag: u32) -> Vec<Vec<u32>> {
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

pub fn the(bodies: &Bodies, id: u32) -> &Body {
    bodies.list.iter().find(|b| b.id == id).expect("the thing is still a body")
}

/// Where a body's middle of mass is in the world's cells (`Bodies::place_of`), as an `f32`: what a test compares
/// with the world's cells, measures across a move of the origin, and hands to calls that take the world's cells
/// (`place`, `throw_ball`). `b.pos` is counted from the origin, which moves with what is awake (#321).
pub fn spot(bodies: &Bodies, id: u32) -> V {
    bodies.place_of(the(bodies, id)).map(|v| v as f32)
}

#[test]
fn coasting_into_loose_timber_still_smashes_it() {
    let mut bodies = Bodies::new();
    let [x, y, z] = street();
    let id = car(&mut bodies, [x, y, z]);
    run(&mut bodies, 0.5, id, [0.0; 3]);
    let board = kind(WOOD, OWN) | crate::kinds::RUBBLE;
    bodies.ground.push(Edit::Ball { centre: [x + 65, y + 2, z + 9], radius: 6, kind: board }, false, None);
    bodies.living(id).unwrap().vel = [180.0, 0.0, 0.0];
    let out = run(&mut bodies, 0.4, id, [0.0; 3]);
    assert!(!records(&out, PLOUGH).is_empty(), "lifting off the gas cannot turn a breakaway into a wall");
    assert!(the(&bodies, id).vel[0] > 120.0);
}

#[test]
fn plough_names_the_driver_and_refill_reaches_only_that_tank() {
    let mut bodies = Bodies::new();
    let [x, y, z] = street();
    let id = car(&mut bodies, [x, y, z]);
    let other = car(&mut bodies, [x - 80, y, z]);
    let board = kind(WOOD, OWN) | crate::kinds::RUBBLE;
    bodies.ground.push(Edit::Ball { centre: [x + 65, y + 2, z + 9], radius: 6, kind: board }, false, None);
    assert!(records(&run(&mut bodies, 0.5, id, [0.0; 3]), PLOUGH).is_empty());
    let out = run(&mut bodies, 1.5, id, [1.0, 0.0, 0.0]);
    let cuts = records(&out, PLOUGH);
    assert!(!cuts.is_empty());
    for batch in cuts {
        let (cells, rest) = batch.as_chunks::<5>();
        assert!(rest.is_empty());
        for cut in cells {
            assert_eq!((cut[0], cut[4]), (id, board as u32));
            assert_eq!(bodies.ground.kind(cut[1] as i32, cut[2] as i32, cut[3] as i32), 0);
        }
    }
    for car in [id, other] {
        bodies.living(car).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().boost_fuel = 0.25;
    }
    assert!(!bodies.refill(id, f32::NAN) && !bodies.refill(id, -0.1));
    assert!(bodies.refill(id, 0.25));
    assert_eq!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_fuel, 0.5);
    assert!(bodies.refill(id, 1.0));
    assert_eq!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_fuel, 1.0);
    assert_eq!(the(&bodies, other).live.as_ref().unwrap().vehicle().unwrap().boost_fuel, 0.25);
}

#[test]
fn a_hull_rides_the_street_and_the_sea() {
    // An open steel hull 5 m by 2.4 m, as a craft would be: hover 5, no lift.
    let size = [50usize, 9, 24];
    let hull = |bodies: &mut Bodies, low: [i32; 3]| {
        let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
        for z in 1..size[2] - 1 { for x in 1..size[0] - 1 { cells[x + size[0] * (z + size[2] * (size[1] - 1))] = 0; } }
        let id = bodies.spawn(cells, size, low, false);
        assert!(bodies.motor(id, &[0.0, 1.0, 60.0, 110.0, 0.0, 5.0, 0.0, 30.0, 1.2, 0.0, 400.0]));
        id
    };
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let id = hull(&mut bodies, [X, ground + 12, Z - 12]);
    run(&mut bodies, 3.0, id, [0.0; 3]);
    let (b, from) = (the(&bodies, id), spot(&bodies, id));
    let over = from[1] - b.com[1] - city::ground(from[0] as i32, from[2] as i32) as f32;
    eprintln!("the hull over the street: {over:.1} (com {:?}), speed {:?}", b.com, b.vel);
    run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
    let went = sub(spot(&bodies, id), from);
    eprintln!("driven two seconds over the street it went {went:?}");
    assert!((over - 5.0).abs() < 3.0 && went[0] > 80.0, "it rides half a metre over the street and goes along it: {over}, {went:?}");
    // Out at sea: found by going west until the land is under the sea's level.
    let mut x = X - 40_000;
    while city::ground(x, Z) >= city::SEA - 20 && x > X - 200_000 { x -= 500; }
    let floor = city::ground(x, Z);
    let mut bodies = Bodies::new();
    let id = hull(&mut bodies, [x, 14, Z - 12]);
    run(&mut bodies, 3.0, id, [0.0; 3]);
    let b = the(&bodies, id);
    let over = b.pos[1] - b.com[1];
    eprintln!("at sea (x {x}, the floor at {floor}): the hull's bottom {over:.1} over the water, speed {:?}", b.vel);
    assert!(over > 2.0 && over < 8.0, "it rides the sea's top, not its floor: {over}");
    let from = spot(&bodies, id);
    run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
    let b = the(&bodies, id);
    let went = sub(spot(&bodies, id), from);
    eprintln!("driven two seconds at sea it went {went:?}");
    assert!(went[0] > 100.0 && (b.pos[1] - b.com[1]) > 2.0, "and goes over it: {went:?}");
    // Up a beach: from the sea 30 m off the shore, east until it is over land.
    // A beach, not a cliff: along the coast, the first place where the land comes up out of the sea gently.
    let (mut shore, mut at) = (x, Z);
    'found: for dz in 0..400 {
        at = Z + dz * 500;
        shore = x;
        while city::ground(shore, at) < 0 { shore += 10; }
        if city::ground(shore - 30, at) > -8 && (1..14).contains(&city::ground(shore + 100, at)) { break 'found; }
    }
    eprintln!("a beach at x {shore}, z {at}: the land from 60 cells out to 120 in: {:?}", (-6..=12).map(|k| city::ground(shore + k * 10, at)).collect::<Vec<_>>());
    let mut bodies = Bodies::new();
    let id = hull(&mut bodies, [shore - 300, 14, at - 12]);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    run(&mut bodies, 8.0, id, [1.0, 0.0, 0.0]);
    let (b, p) = (the(&bodies, id), spot(&bodies, id));
    let under = city::ground(p[0] as i32, p[2] as i32);
    eprintln!("from the sea towards the shore at x {shore}: it is at {p:?}, the land there at {under}, tipped {:.0}", tipped(b));
    assert!(p[0] > shore as f32 + 60.0 && under > 0 && p[1] - b.com[1] > under as f32 && tipped(b) < 30.0, "it comes up the beach onto the land, whole and upright");
}

#[test]
fn a_car_goes_up_the_street_turns_stops_and_sleeps() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let id = car(&mut bodies, [X, ground + 6, Z]);
    run(&mut bodies, 2.0, id, [0.0; 3]);
    assert!(the(&bodies, id).asleep, "left alone it sleeps");
    assert_eq!(bodies.busy(), 0, "and a sleeper asks for no steps");
    let from = spot(&bodies, id);
    assert!(from[1] - (ground as f32) > 5.0 && tipped(the(&bodies, id)) < 10.0, "it stands on its feet over the street: {from:?}, tipped {}", tipped(the(&bodies, id)));
    // Uphill for four seconds.
    run(&mut bodies, 4.0, id, [1.0, 0.0, 0.0]);
    let b = the(&bodies, id);
    let went = sub(spot(&bodies, id), from);
    eprintln!("driven 4 s: went {went:?}, speed {:?}, tipped {:.1}", b.vel, tipped(b));
    assert!(went[0] > 250.0, "it went up the street: {went:?}");
    assert!(went[2].abs() < 20.0 && tipped(b) < 12.0, "straight, and upright");
    assert_eq!(bodies.crushes, 0, "and broke nothing on the way");
    // Round to the right.
    run(&mut bodies, 3.0, id, [0.0; 3]);
    let was = { let f = turn(the(&bodies, id).rot, [1.0, 0.0, 0.0]); f[2].atan2(f[0]) };
    run(&mut bodies, 2.0, id, [0.5, 1.0, 0.0]);
    let b = the(&bodies, id);
    let front = turn(b.rot, [1.0, 0.0, 0.0]);
    let now = front[2].atan2(front[0]);
    eprintln!("turned from {was:.2} to {now:.2}, tipped {:.1}, at {:?}", tipped(b), b.pos);
    assert!(now - was > 0.5, "it turned to the right: {was} to {now}");
    assert!(tipped(b) < 20.0, "without going over");
    // Told nothing it stops, stays stopped on the hill, and sleeps.
    run(&mut bodies, 4.0, id, [0.0; 3]);
    let b = the(&bodies, id);
    assert!(b.asleep, "it stopped and sleeps: speed {:?}", b.vel);
    let at = spot(&bodies, id);
    run(&mut bodies, 3.0, id, [0.0; 3]);
    assert_eq!(spot(&bodies, id), at, "and does not creep downhill asleep");
}

#[test]
fn what_it_is_told_runs_out() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let id = car(&mut bodies, [X, ground + 6, Z]);
    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
    // Nobody says it again: a second on it is told nothing, and stops.
    for _ in 0..6 * 60 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let b = the(&bodies, id);
    assert!(b.asleep, "a thing whose driver has gone stops: speed {:?}", b.vel);
    let at = spot(&bodies, id);
    assert!(at[0] - (X as f32 + 21.0) < 120.0, "within a few metres: {at:?}");
}

#[test]
fn a_car_drives_flat_out_up_the_main_street() {
    // The engine's own car, and one as fast as a real one, 20 s flat out up the town's main street (4% to 13%),
    // told no turn. They neither strike the road nor ride low on their feet (each foot followed the road a
    // riser at a time and damped against all the speed up, and both cars struck the road and broke: the engine's
    // at 58 km/h, the fast one at 46).
    for (name, fast, far) in [("the engine's car", false, 250.0), ("a fast car", true, 500.0)] {
        let mut bodies = Bodies::new();
        let id = if fast { fast_car(&mut bodies, street(), 2) } else { car(&mut bodies, street()) };
        let d = flat_out(&mut bodies, id, 20.0, false);
        eprintln!("{name}: {:.0} m in {:.1} s, fastest {:.0} km/h, its lowest point {:.2} over the road (at rest {:.2}), on its feet {:.2} lower at most for a second, {} strikes, {:.2} m off its line", d.went / 10.0, d.seconds, d.fastest * 0.36, d.lowest, d.rest, d.sank, d.struck, d.off / 10.0);
        assert!(!d.broke && d.seconds >= 20.0, "{name} is whole after 20 s");
        assert!(d.went > far * 10.0, "{name} goes up the street: {:.0} m", d.went / 10.0);
        assert!(d.struck == 0 && d.lowest > 0.1, "{name} never meets the road: lowest {:.2}, {} strikes", d.lowest, d.struck);
        assert!(d.sank < 0.5, "{name} rides no more than half a cell lower than it stands: {:.2}", d.sank);
        assert!(d.off < 10.0, "and keeps to its lane: {:.2} m off its line", d.off / 10.0);
    }
}

#[test]
fn a_car_holds_its_line_on_the_level_and_stands_clear_of_the_road() {
    for (name, fast) in [("the engine's car", false), ("a fast car", true)] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = if fast { fast_car(&mut bodies, low, 2) } else { car(&mut bodies, low) };
        run(&mut bodies, 2.0, id, [0.0; 3]);
        // Every cell of it, its wheels too, is over the road: only its feet reach it.
        let b = the(&bodies, id);
        let mut under = f32::MAX;
        for (i, &k) in b.cells.iter().enumerate() {
            if k != 0 {
                let (x, z, y) = (i % b.size[0], i / b.size[0] % b.size[2], i / (b.size[0] * b.size[2]));
                let p = add(b.pos, turn(b.rot, sub([x as f32 + 0.5, y as f32, z as f32 + 0.5], b.com)));
                under = under.min(p[1] - 2400.0);
            }
        }
        let d = flat_out(&mut bodies, id, 20.0, false);
        eprintln!("{name}: its lowest cell {under:.2} over the road at rest; {:.0} m in 20 s, {:.2} m off its line", d.went / 10.0, d.off / 10.0);
        assert!(under > 0.3, "{name} stands clear of the road: {under:.2}");
        // With its left feet always pushing first, the engine's car went 5 m off its line in 335 m.
        assert!(d.went > 3000.0 && d.off < 2.0, "{name} holds its line: {:.2} m off in {:.0} m", d.off / 10.0, d.went / 10.0);
    }
}

#[test]
fn a_car_brakes_with_every_foot() {
    // The engine's car drives its rear two feet. From speed on the level, told to go back, it stops about as short as
    // its grip allows (speed squared over twice the grip): with only the driving feet braking it took twice that.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    flat_out(&mut bodies, id, 8.0, false);
    let (from, speed) = (spot(&bodies, id), dot(the(&bodies, id).vel, the(&bodies, id).vel).sqrt());
    let mut went = 0.0;
    for _ in 0..600 {
        bodies.drive(id, -1.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        // Stopped (before it would start to back away).
        if dot(b.vel, turn(b.rot, FRONTS[0])) < 2.0 {
            went = sub(spot(&bodies, id), from).iter().map(|v| v * v).sum::<f32>().sqrt();
            break;
        }
    }
    let grip = the(&bodies, id).live.as_ref().unwrap().grip;
    let least = speed * speed / (2.0 * grip * G);
    eprintln!("from {:.0} km/h it stops in {:.1} m; its grip alone would stop it in {:.1} m", speed * 0.36, went / 10.0, least / 10.0);
    assert!(went > 0.0 && went < least * 1.35, "it brakes with every foot: {:.1} m against {:.1} m by grip", went / 10.0, least / 10.0);
}

#[test]
fn a_lopsided_car_holds_its_line_on_the_level() {
    // 200 cells of steel along one side inside its lower shell move its middle of mass a quarter of a cell to that
    // side: no foot then has a twin across it, and with twins alone holding it straight it went 3.7 m off its line
    // in 335 m. Its feet now push together and grip together.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = laden(&mut bodies, low, 200);
    let com = the(&bodies, id).com;
    let d = flat_out(&mut bodies, id, 20.0, false);
    eprintln!("a lopsided car (its middle at z {:.2}): {:.0} m in 20 s, {:.2} m off its line", com[2], d.went / 10.0, d.off / 10.0);
    assert!(com[2] > 9.2 && d.went > 3000.0 && d.off < 10.0, "it holds its line: {:.2} m off in {:.0} m", d.off / 10.0, d.went / 10.0);
}

/// A short steel cart 7 by 4 by 7 on four feet 4 cells apart that reach 4, set down on the level with its low
/// corner at `low` and told nothing, woken each second for 5 s. Returns how far it is tipped and how far it moved.
pub fn cart_left(bodies: &mut Bodies, low: [i32; 3]) -> (f32, V) {
    let id = bodies.spawn(vec![kind(STEEL, OWN); 7 * 4 * 7], [7, 4, 7], low, false);
    let mut numbers = vec![0.0, 1.0, 30.0, 60.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
    for (x, z, front) in [(1.5, 1.5, false), (1.5, 5.5, false), (5.5, 1.5, true), (5.5, 5.5, true)] {
        numbers.extend([x, 0.0, z, 4.0, front as u32 as f32, !front as u32 as f32]);
    }
    assert!(bodies.motor(id, &numbers));
    let from = the(bodies, id).pos;
    for _ in 0..5 {
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().asleep = false;
        run(bodies, 1.0, id, [0.0; 3]);
    }
    let b = the(bodies, id);
    (tipped(b), [b.pos[0] - from[0], b.pos[1] - from[1], b.pos[2] - from[2]])
}

#[test]
fn a_short_cart_astride_a_step_stays_on_its_feet() {
    // Its front feet on a step 3 cells high, its back feet on the road below. With every spring pushing along one
    // grade worked out for the whole body (and clamped at one in one), at each place it went onto its roof; with
    // them pushing straight up, it went over too. Pushed along its own up, it rests on its feet.
    let mut rests = Vec::new();
    for onto in [0, 1, 2] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let edge = low[0] + 10;
        let step: Vec<Run> = (2400..2403).flat_map(|y| (3900..4250).map(move |z| Run { x0: edge, x1: 30000, y, z, kind: kind(crate::kinds::ASPHALT, OWN) })).collect();
        bodies.ground.push(Edit::Runs(step), false, None);
        let (tilt, moved) = cart_left(&mut bodies, [edge - 5 + onto, 2404, low[2]]);
        eprintln!("a cart with its front feet {}.5 cells onto a step: tipped {tilt:.0}, moved {moved:?}", onto);
        rests.push((tilt, moved[0]));
    }
    assert!(rests.iter().all(|&(tilt, slid)| tilt < 60.0 && slid.abs() < 1.0), "it stays on its feet where it was set: {rests:?}");
}

#[test]
fn a_car_parked_on_the_steep_street_stays_there() {
    // Driven up the 13% of the main street and told nothing, it stops; kept awake for 20 s (so that sleep does not
    // hold it), it stays where it stopped.
    let mut bodies = Bodies::new();
    let id = car(&mut bodies, [3300, city::ground(3321, 4064) + 4, 4055]);
    run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
    run(&mut bodies, 3.0, id, [0.0; 3]);
    let from = the(&bodies, id).pos;
    for _ in 0..20 * 60 {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.asleep = false;
        b.live.as_mut().unwrap().quiet = 0.0;
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        bodies.advance(1.0 / 60.0);
    }
    let moved = sub(the(&bodies, id).pos, from);
    eprintln!("parked on the steep street at x {:.0} for 20 s it moved {moved:?}, tipped {:.1}", from[0], tipped(the(&bodies, id)));
    assert!(dot(moved, moved).sqrt() < 1.0, "it stays where it stopped: moved {moved:?}");
}

#[test]
fn a_hill_costs_a_car_speed() {
    // Held up square to the road, a car climbs by its own push: up the 12% of the main street it goes slower
    // than along the level (held straight up, it went as fast up a hill as on the level).
    let mut speeds = Vec::new();
    for on_level in [true, false] {
        let mut bodies = Bodies::new();
        let low = if on_level { level(&mut bodies) } else { street() };
        let id = car(&mut bodies, low);
        flat_out(&mut bodies, id, 20.0, false);
        speeds.push(dot(the(&bodies, id).vel, the(&bodies, id).vel).sqrt() * 0.36);
    }
    eprintln!("after 20 s flat out: {:.0} km/h on the level, {:.0} km/h up the street", speeds[0], speeds[1]);
    assert!(speeds[1] < speeds[0] * 0.9 && speeds[1] > speeds[0] * 0.6, "a hill slows it, and it still climbs: {speeds:?}");
}

#[test]
fn a_car_that_scrapes_a_step_goes_up_over_it() {
    // A car whose floor is half a cell over the road meets a step a cell high across it, slowly and at 75 km/h:
    // it scrapes up over it. (Pushed back out of the step's face, it stuck at the slow one and broke at the fast.)
    for at in [850, 1300] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let step: Vec<Run> = (3900..4250).map(|z| Run { x0: at, x1: 30000, y: 2400, z, kind: kind(crate::kinds::ASPHALT, OWN) }).collect();
        bodies.ground.push(Edit::Runs(step), false, None);
        let id = fast_car(&mut bodies, low, 1);
        let mut numbers = vec![0.0, 0.88, 56.0, 666.7, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
        for (x, z) in [(38.56, 2.7), (38.56, 19.3), (9.62, 2.7), (9.62, 19.3)] {
            numbers.extend([x, 3.88, z, 5.6, (x > 20.0) as u32 as f32, 1.0]);
        }
        assert!(bodies.motor(id, &numbers));
        let d = flat_out(&mut bodies, id, 5.0, false);
        let b = bodies.list.iter().find(|b| b.id == id);
        eprintln!("a step at x {at}: broke {}, went {:.0} m, fastest {:.0} km/h, now at {:?}", d.broke, d.went / 10.0, d.fastest * 0.36, b.map(|b| b.pos));
        // Along the level with no step it goes 64 m in the 5 s.
        assert!(!d.broke && d.went > 550.0 && b.is_some_and(|b| b.pos[1] - b.com[1] > 2400.0), "it is whole, on, and up on the step at x {at}: {:.0} m", d.went / 10.0);
    }
}

#[test]
fn a_car_breaks_the_wall_it_hits_and_a_harder_hit_breaks_the_car() {
    let ground = city::ground(X, Z);
    for (seconds, lives) in [(1.3f32, true), (3.2, false)] {
        let mut bodies = Bodies::new();
        // A brick wall two cells thick across the street, further up for the faster run.
        let wall = X + 90 + (seconds * seconds * 30.0) as i32;
        let top = city::ground(wall, Z) + 30;
        let runs: Vec<Run> = (ground - 2..top).flat_map(|y| (Z - 10..Z + 30).map(move |z| Run { x0: wall, x1: wall + 2, y, z, kind: kind(BRICK, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = car(&mut bodies, [X, ground + 6, Z]);
        let out = run(&mut bodies, seconds + 1.5, id, [1.0, 0.0, 0.0]);
        let struck = records(&out, STRUCK);
        let hardest = struck.iter().map(|s| f32::from_bits(s[5])).fold(0.0, f32::max);
        eprintln!("{seconds} s of run: {} meetings, the fastest at {hardest:.0} cells a second, {} crushes, {} bodies, jolt {:?}", struck.len(), bodies.crushes, bodies.list.len(), bodies.list.iter().find_map(|b| b.live.as_ref().map(|l| l.jolt)));
        assert!(struck.iter().any(|s| s[0] == id && s[1] == 0 && material(s[8] as Kind) == BRICK && material(s[7] as Kind) == STEEL && s[9] & 1 == 1), "it is told that the car struck brick: {struck:?}");
        assert!(bodies.crushes > 0, "the wall is broken where it was hit");
        assert!(struck.iter().any(|s| s[9] & 4 != 0), "and the meeting is marked as one that broke something");
        let alive = bodies.list.iter().any(|b| b.id == id && b.live.is_some());
        assert_eq!(alive, lives, "a car is whole after a slow hit and in pieces after a fast one (fastest meeting {hardest:.0})");
        if !lives {
            assert_eq!(records(&out, BROKE).first().map(|r| r[0]), Some(id), "and its breaking is told");
        }
    }
}

#[test]
fn a_parked_car_stands_on_a_pavement_and_is_woken_by_a_ball_and_broken_by_a_blast() {
    // A slab of concrete to stand on: what is built is what a weight could break.
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let slab: Vec<Run> = (Z - 10..Z + 30).map(|z| Run { x0: X - 10, x1: X + 60, y: ground + 3, z, kind: kind(crate::kinds::CONCRETE, OWN) }).collect();
    bodies.ground.push(Edit::Runs(slab), false, None);
    let id = car(&mut bodies, [X, ground + 9, Z]);
    let t0 = std::time::Instant::now();
    let out = run(&mut bodies, 30.0, id, [0.0; 3]);
    eprintln!("parked 30 s in {:.2} ms", t0.elapsed().as_secs_f64() * 1e3);
    assert_eq!(bodies.crushes, 0, "its weight breaks nothing");
    assert!(records(&out, EDIT).is_empty() && the(&bodies, id).asleep);
    let at = spot(&bodies, id);
    // A ball thrown at its side.
    bodies.throw_ball([at[0], at[1], at[2] + 60.0], [0.0, 0.0, -300.0], 4, kind(STEEL, OWN));
    let out = run(&mut bodies, 1.0, id, [0.0; 3]);
    let moved = sub(spot(&bodies, id), at);
    assert!(moved[2] < -0.5, "the ball moved it: {moved:?}");
    assert!(records(&out, STRUCK).iter().any(|s| s[1] == id || s[0] == id), "and that is told");
    // A charge under it.
    let p = spot(&bodies, id).map(|v| v as i32);
    bodies.out.clear();
    bodies.blast([p[0], p[1] - 4, p[2]], 12, None, false);
    run(&mut bodies, 0.5, id, [0.0; 3]);
    assert!(!bodies.list.iter().any(|b| b.id == id), "a blast under it ends it");
}

#[test]
fn a_broom_hovers_flies_and_rolls() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let size = [20, 2, 2];
    let id = bodies.spawn(vec![kind(WOOD, OWN); 80], size, [X, ground + 30, Z], false);
    assert!(bodies.motor(id, &[0.0, 1.0, 120.0, 150.0, 0.0, 10.0, 80.0, 20.0, 2.0, 0.0, 150.0]));
    run(&mut bodies, 3.0, id, [0.0; 3]);
    let from = spot(&bodies, id);
    let over = from[1] - 1.0 - city::ground(from[0] as i32, from[2] as i32) as f32;
    eprintln!("hovering {over:.1} over the street, speed {:?}", the(&bodies, id).vel);
    assert!((over - 10.0).abs() < 2.5, "it hangs a metre over the street: {over}");
    // Forward and up.
    run(&mut bodies, 2.0, id, [1.0, 0.0, 1.0]);
    let went = sub(spot(&bodies, id), from);
    assert!(went[0] > 150.0 && went[1] > 100.0, "it flew forward and up: {went:?}");
    // Round to the right.
    run(&mut bodies, 1.0, id, [0.0, 1.0, 0.0]);
    let front = turn(the(&bodies, id).rot, [1.0, 0.0, 0.0]);
    assert!(front[2] > 0.7, "it turned to face +z: {front:?}");
    // A roll: over and back upright in under a second and a half, the same height.
    run(&mut bodies, 0.5, id, [0.0; 3]);
    let high = the(&bodies, id).pos[1];
    bodies.drive(id, 0.0, 0.0, 0.0, true, false);
    let mut most = 0.0f32;
    for _ in 0..90 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        most = most.max(tipped(the(&bodies, id)));
    }
    let b = the(&bodies, id);
    eprintln!("rolled: most {most:.0} degrees over, now {:.1}; height {high:.1} to {:.1}", tipped(b), b.pos[1]);
    assert!(most > 150.0 && tipped(b) < 8.0, "it went right over and is upright again");
    assert!((b.pos[1] - high).abs() < 3.0, "without falling");
    // Told nothing, it sleeps where it hangs.
    run(&mut bodies, 3.0, id, [0.0; 3]);
    assert!(the(&bodies, id).asleep);
}

/// Someone's body as the page and the world make it: 0.4 m wide, 1.4 m of box on a leg that reaches 0.6 m
/// down, so that the whole stands 1.76 m. Walks at 1.4 m/s by these numbers, runs at 4.5 if told the whole way.
pub const PERSON: [usize; 3] = [4, 14, 3];
pub fn person(bodies: &mut Bodies, low: [i32; 3], top: f32) -> u32 {
    let id = bodies.figure(PERSON, low);
    assert!(bodies.motor(id, &[0.0, 1.5, 300.0, top, 0.0, 0.0, 0.0, 30.0, 8.0, 38.0, 2000.0, 2.0, 0.5, 1.5, 6.0, 0.0, 1.0]));
    id
}

#[test]
fn a_person_walks_up_the_street_steps_aside_jumps_and_is_stopped_by_a_wall() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    // Set down in the middle of a tread of the street, 12 cells from either riser. At X, its middle stood on the
    // riser at x 702 (#321): whether its feet came to rest on the upper tread or the lower turned on how an `f32`
    // rounded its place, which moved with the origin.
    let id = person(&mut bodies, [X - 14, ground + 5, Z + 9], 45.0);
    let walk = |bodies: &mut Bodies, seconds: f32, heading: f32, go: f32, side: f32| {
        for _ in 0..(seconds * 60.0) as usize {
            bodies.walk(id, heading, go, side, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
    };
    walk(&mut bodies, 2.0, 0.0, 0.0, 0.0);
    let (stood, p) = (the(&bodies, id), spot(&bodies, id));
    let (feet, under) = (p[1] - stood.com[1] - 3.6, city::ground(p[0] as i32, p[2] as i32));
    assert!(stood.asleep && tipped(stood) < 3.0, "it stands, upright, and sleeps");
    assert!((feet - (under as f32 + 1.0)).abs() < 1.2, "with its feet on the street: {feet} over {under}");
    // Up the street, which rises a cell at a time: three seconds at 4.5 m/s.
    let from = spot(&bodies, id);
    walk(&mut bodies, 3.0, 0.0, 1.0, 0.0);
    let went = sub(spot(&bodies, id), from);
    eprintln!("walked {went:?}, speed {:?}", the(&bodies, id).vel);
    assert!(went[0] > 110.0 && went[0] < 140.0 && went[2].abs() < 3.0, "it ran up the street at its pace: {went:?}");
    assert!(went[1] > 3.0, "and up the steps of the road with it");
    // Sideways, facing the same way.
    let from = spot(&bodies, id);
    walk(&mut bodies, 1.0, 0.0, 0.0, 1.0);
    let went = sub(spot(&bodies, id), from);
    assert!(went[2] > 30.0 && tipped(the(&bodies, id)) < 6.0, "it stepped to its right: {went:?}");
    // Stops when told nothing.
    walk(&mut bodies, 2.5, 0.0, 0.0, 0.0);
    assert!(the(&bodies, id).asleep, "told nothing it stands still: {:?} spin {:?}", the(&bodies, id).vel, the(&bodies, id).spin);
    // A jump: off the ground and down again.
    let was = the(&bodies, id).pos[1];
    bodies.walk(id, 0.0, 0.0, 0.0, 0.0, true);
    let mut high = 0.0f32;
    for _ in 0..90 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        high = high.max(the(&bodies, id).pos[1] - was);
    }
    assert!(high > 5.0 && (the(&bodies, id).pos[1] - was).abs() < 1.0, "it jumped {high} cells and came down");
    // A wall across its way stops it, and breaks nothing.
    let at = spot(&bodies, id);
    let wall = at[0] as i32 + 40;
    let runs: Vec<Run> = (ground - 2..ground + 60).flat_map(|y| (at[2] as i32 - 30..at[2] as i32 + 30).map(move |z| Run { x0: wall, x1: wall + 2, y, z, kind: kind(BRICK, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    walk(&mut bodies, 3.0, 0.0, 1.0, 0.0);
    let x = spot(&bodies, id)[0];
    assert!(x < wall as f32 && x > wall as f32 - 6.0, "the wall stops it: at {x} before {wall}");
    assert_eq!(bodies.crushes, 0, "and it breaks nothing");
    // Met at a slant, a wall is gone along (#367): turned 30 degrees off square to it (it stopped dead at that, its
    // body rubbing on the brick), it goes along the wall at its pace's share that way, and no nearer.
    let from = spot(&bodies, id);
    walk(&mut bodies, 1.0, 30f32.to_radians(), 1.0, 0.0);
    let (b, to) = (the(&bodies, id), spot(&bodies, id));
    let went = sub(to, from);
    eprintln!("along the wall {went:?}");
    assert!(went[2] > 15.0 && to[0] < wall as f32, "it goes along a wall met at a slant: {went:?} in a second (22 would be all of it)");
    assert!(tipped(b) < 6.0 && bodies.crushes == 0, "upright, and breaking nothing");
    // Off a drop it falls, and lands on its feet.
    assert!(bodies.vanish(id) && !bodies.list.iter().any(|b| b.id == id), "and it can be taken out of the world");
}

/// Whatever the frames (#367): told to run for two seconds in calls of a sixtieth, a thirtieth and a fifteenth
/// of a second, a person gets as far. Held to three steps a call it got three quarters and three eighths as far.
#[test]
fn a_jump_asked_before_it_was_placed_is_not_made_where_it_was_placed() {
    let mut bodies = Bodies::new();
    let id = person(&mut bodies, [X - 14, city::ground(X, Z) + 5, Z + 9], 45.0);
    for _ in 0..120 {
        bodies.advance(1.0 / 60.0);
    }
    let (stood, rot) = (spot(&bodies, id), the(&bodies, id).rot);
    bodies.walk(id, 0.0, 0.0, 0.0, 0.0, true);
    assert!(bodies.place(id, stood, rot));
    let mut high = stood[1];
    for _ in 0..30 {
        bodies.advance(1.0 / 60.0);
        high = high.max(spot(&bodies, id)[1]);
    }
    assert!(high - stood[1] < 1.0, "it jumped {} cells where it was put", high - stood[1]);
}

#[test]
fn a_person_runs_as_far_whatever_the_frames() {
    let ground = city::ground(X, Z);
    let far = |per: f32| {
        let mut bodies = Bodies::new();
        let id = person(&mut bodies, [X, ground + 5, Z + 9], 45.0);
        for k in 0..(4.0 * per) as usize {
            bodies.walk(id, 0.0, if k as f32 >= 2.0 * per { 1.0 } else { 0.0 }, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / per);
        }
        spot(&bodies, id)[0] - X as f32
    };
    let (sixty, thirty, fifteen) = (far(60.0), far(30.0), far(15.0));
    eprintln!("ran {sixty} at 60 a second, {thirty} at 30, {fifteen} at 15");
    assert!(sixty > 75.0 && (thirty / sixty - 1.0).abs() < 0.06 && (fifteen / sixty - 1.0).abs() < 0.1, "as far at any pace of frames: {sixty}, {thirty}, {fifteen}");
}

/// Counter-strafing (`side: +1` -> `-1` and `go: +1` -> `-1`) brakes horizontal velocity into the
/// <34% accurate window in ~55-75 ms and to a full stop within the 80-120 ms target window,
/// significantly faster than coasting to rest without opposing input (#863).
#[test]
fn person_counter_strafe_brakes_crisply_into_accurate_window() {
    let ground = city::ground(X, Z);
    let top = 45.0_f32;
    let accurate_thresh = 0.34 * top;
    let step_dt = 1.0 / 120.0;

    let measure = |axis_side: bool, counter: bool| -> (f32, f32) {
        let mut bodies = Bodies::new();
        let id = person(&mut bodies, [X - 14, ground + 5, Z + 9], top);
        // Settle on ground first.
        for _ in 0..180 {
            bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(step_dt);
        }
        // Accelerate to full speed along +Z (side) or +X (go).
        for _ in 0..60 {
            let (g, s) = if axis_side { (0.0, 1.0) } else { (1.0, 0.0) };
            bodies.walk(id, 0.0, g, s, 0.0, false);
            bodies.out.clear();
            bodies.advance(step_dt);
        }
        let v0 = the(&bodies, id).vel;
        let start_spd = (v0[0] * v0[0] + v0[2] * v0[2]).sqrt();
        assert!(start_spd > top * 0.9, "must reach full speed before braking (got {start_spd})");

        // Now either counter-strafe (opposite input) or coast (zero input).
        let mut t_acc = f32::INFINITY;
        let mut t_stop = f32::INFINITY;
        for k in 1..=60 {
            let t = k as f32 * step_dt;
            let (g, s) = if !counter {
                (0.0, 0.0)
            } else if axis_side {
                (0.0, -1.0)
            } else {
                (-1.0, 0.0)
            };
            bodies.walk(id, 0.0, g, s, 0.0, false);
            bodies.out.clear();
            bodies.advance(step_dt);
            let v = the(&bodies, id).vel;
            let along = if axis_side { v[2] } else { v[0] };
            let horiz = (v[0] * v[0] + v[2] * v[2]).sqrt();
            if t_acc.is_infinite() && horiz <= accurate_thresh {
                t_acc = t;
            }
            if t_stop.is_infinite() && (along <= 1.5 || horiz <= 1.5) {
                t_stop = t;
                break;
            }
        }
        (t_acc, t_stop)
    };

    let (side_acc, side_stop) = measure(true, true);
    let (coast_side_acc, coast_side_stop) = measure(true, false);
    let (go_acc, go_stop) = measure(false, true);

    eprintln!(
        "counter-strafe side: acc={:.1}ms stop={:.1}ms | coast side: acc={:.1}ms stop={:.1}ms | counter-strafe go: acc={:.1}ms stop={:.1}ms",
        side_acc * 1000.0, side_stop * 1000.0,
        coast_side_acc * 1000.0, coast_side_stop * 1000.0,
        go_acc * 1000.0, go_stop * 1000.0,
    );
    assert!(
        side_stop >= 0.070 && side_stop <= 0.125,
        "side counter-strafe stop time must land in crisp ~80-120 ms window (got {:.1} ms)",
        side_stop * 1000.0
    );
    assert!(
        go_stop >= 0.070 && go_stop <= 0.125,
        "forward/back counter-strafe stop time must land in crisp ~80-120 ms window (got {:.1} ms)",
        go_stop * 1000.0
    );
    assert!(
        side_acc < coast_side_acc * 0.55 && side_stop < coast_side_stop * 0.55,
        "counter-strafing must brake dramatically faster than coasting (acc {:.1}ms vs {:.1}ms, stop {:.1}ms vs {:.1}ms)",
        side_acc * 1000.0, coast_side_acc * 1000.0, side_stop * 1000.0, coast_side_stop * 1000.0
    );
}

#[test]
fn a_person_is_thrown_by_a_ball_and_a_car_and_is_whole() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let id = person(&mut bodies, [X + 100, ground + 5, Z + 9], 45.0);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    let at = spot(&bodies, id);
    bodies.throw_ball([at[0], at[1], at[2] + 40.0], [0.0, 0.0, -300.0], 2, kind(STEEL, OWN));
    let out = run(&mut bodies, 1.0, id, [0.0; 3]);
    assert!(records(&out, STRUCK).iter().any(|s| (s[1] == id || s[0] == id) && (s[9] & 24) != 0), "a ball that hits a person is told as a blow with a figure flag");
    let moved = sub(spot(&bodies, id), at);
    assert!(moved[2] < -1.0, "and moves them: {moved:?}");
    // A car driven into them.
    let other = person(&mut bodies, [X + 120, ground + 5, Z + 7], 45.0);
    let c = car(&mut bodies, [X, ground + 6, Z]);
    let out = run(&mut bodies, 3.0, c, [1.0, 0.0, 0.0]);
    assert!(records(&out, STRUCK).iter().any(|s| (s[0] == c && s[1] == other && (s[9] & 16) != 0) || (s[0] == other && s[1] == c && (s[9] & 8) != 0)), "a car that hits a person is told with the figure flag bit");
    assert!(records(&out, STRUCK).iter().all(|s| {
        let a_fig = s[0] == id || s[0] == other;
        let b_fig = s[1] == id || s[1] == other;
        ((s[9] & 8) != 0) == a_fig && ((s[9] & 16) != 0) == b_fig
    }), "figure flag bits (8/16) match exactly which side is a person");
    assert!(bodies.list.iter().any(|b| b.id == other && b.live.is_some()), "and the person is still one body");
}

#[test]
fn what_a_body_can_do_is_numbers() {
    let ground = city::ground(X, Z);
    let wall_of = |bodies: &mut Bodies, x: i32, high: i32| {
        let runs: Vec<Run> = (ground - 2..ground + high).flat_map(|y| (Z - 20..Z + 40).map(move |z| Run { x0: x, x1: x + 30, y, z, kind: kind(BRICK, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
    };
    let pace = std::cell::Cell::new(1.0f32);
    let go = |bodies: &mut Bodies, id: u32, seconds: f32, jump: bool| {
        let mut high = f32::MIN;
        for k in 0..(seconds * 60.0) as usize {
            bodies.walk(id, 0.0, pace.get(), 0.0, 0.0, jump && k == 0);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            high = high.max(the(bodies, id).pos[1]);
        }
        high
    };
    // A wall 4 m high and 3 m thick across the street, 4 m on: as it is, a person is stopped by it.
    let mut bodies = Bodies::new();
    wall_of(&mut bodies, X + 40, 40);
    let id = person(&mut bodies, [X, ground + 5, Z + 9], 45.0);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    let stood = spot(&bodies, id)[1];
    go(&mut bodies, id, 4.0, false);
    assert!(spot(&bodies, id)[0] < X as f32 + 40.0 && spot(&bodies, id)[1] - stood < 3.0, "a wall stops one who cannot climb");
    // Told it climbs two metres, it gets up no wall of four; told it climbs any, it goes up and stands on top.
    assert!(bodies.ways(id, 1.0, 20.0));
    let high = go(&mut bodies, id, 4.0, false);
    assert!(high - stood > 12.0 && high - stood < 30.0 && spot(&bodies, id)[0] < X as f32 + 40.0, "one who climbs two metres gets that far up and no further: {}", high - stood);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    assert!(bodies.ways(id, 1.0, 1000.0));
    // At a walk, a third of its pace: it climbs as it walks.
    pace.set(0.32);
    let high = go(&mut bodies, id, 12.0, false);
    pace.set(1.0);
    let b = the(&bodies, id);
    eprintln!("climbed {} to {:?}", high - stood, spot(&bodies, id));
    assert!(high - stood > 38.0 && spot(&bodies, id)[0] > X as f32 + 72.0 && tipped(b) < 8.0, "one who climbs any wall goes up it, over it and down the far side: {} up, at {:?}", high - stood, spot(&bodies, id));
    // How it falls: off the far side as everything falls, and again feeling a fifth of the pull.
    let mut times = Vec::new();
    for fall in [1.0f32, 0.2] {
        let mut bodies = Bodies::new();
        let id = person(&mut bodies, [X, ground + 60, Z + 9], 45.0);
        assert!(bodies.ways(id, fall, 0.0));
        let mut t = 0.0;
        while spot(&bodies, id)[1] > ground as f32 + 14.0 && t < 10.0 {
            bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        times.push(t);
    }
    eprintln!("a fall of 5 m takes {times:?} s");
    assert!(times[1] > times[0] * 1.8 && times[1] < 9.0, "feeling a fifth of the pull it takes over twice as long to come down: {times:?}");
    // A jump is as high as its number says; faster, it goes further.
    let mut bodies = Bodies::new();
    let id = bodies.figure(PERSON, [X, ground + 5, Z + 9]);
    assert!(bodies.motor(id, &[0.0, 1.5, 600.0, 120.0, 0.0, 0.0, 0.0, 30.0, 8.0, 100.0, 2000.0, 2.0, 0.5, 1.5, 6.0, 0.0, 1.0]));
    run(&mut bodies, 1.5, id, [0.0; 3]);
    let (from, stood) = (spot(&bodies, id)[0], spot(&bodies, id)[1]);
    go(&mut bodies, id, 0.6, false);
    let high = go(&mut bodies, id, 2.2, true);
    eprintln!("a jump at 100: {} cells up, {} cells on", high - stood, spot(&bodies, id)[0] - from);
    assert!(high - stood > 40.0 && spot(&bodies, id)[0] - from > 250.0, "a jump of 5 m at 12 m/s crosses a street");
    // It flies when its motor lifts: up, on, and down again to its feet.
    assert!(bodies.motor(id, &[0.0, 1.5, 300.0, 45.0, 0.0, 0.0, 80.0, 30.0, 8.0, 38.0, 2000.0, 2.0, 0.5, 1.5, 6.0, 0.0, 1.0]));
    let was = spot(&bodies, id);
    for _ in 0..120 {
        bodies.walk(id, 0.0, 1.0, 0.0, 1.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let up = sub(spot(&bodies, id), was);
    assert!(up[1] > 100.0 && up[0] > 50.0, "told to rise and go, one who flies does: {up:?}");
    for _ in 0..60 {
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert!((spot(&bodies, id)[1] - was[1] - up[1]).abs() < 12.0, "told nothing it hangs where it is");
}

#[test]
fn a_ghost_is_struck_where_it_is_put_and_says_what_the_blow_would_do() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let id = bodies.ghost(PERSON, [X, ground + 4, Z + 9]);
    assert!(id > 0 && bodies.busy() == 0, "a ghost asks for no steps");
    let at = spot(&bodies, id);
    let tick = |bodies: &mut Bodies, seconds: f32| {
        let mut out = Vec::new();
        for _ in 0..(seconds * 60.0) as usize {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            out.extend_from_slice(&bodies.out);
        }
        out
    };
    // Balls thrown at it, slow and fast and small: each is told as a blow, and as the speed it would give.
    for (speed, radius) in [(150.0f32, 2), (400.0, 1), (700.0, 1)] {
        bodies.throw_ball([at[0], at[1] + 2.0, at[2] + 60.0], [0.0, 0.0, -speed], radius, kind(STEEL, OWN));
        let ball = bodies.list.last().unwrap().id;
        let out = tick(&mut bodies, 0.6);
        let struck = records(&out, STRUCK);
        let took = records(&out, TOOK);
        eprintln!("a ball of {radius} at {speed}: {} blows on the ghost, took {:?}", struck.iter().filter(|s| s[0] == id || s[1] == id).count(), took.first().map(|t| [f32::from_bits(t[1]), f32::from_bits(t[2]), f32::from_bits(t[3])]));
        assert!(struck.iter().any(|s| (s[0] == ball && s[1] == id) || (s[0] == id && s[1] == ball)), "a ball of {radius} at {speed} cells a second meets the ghost, and that is told");
        assert!(took.iter().any(|t| t[0] == id && f32::from_bits(t[3]) < -0.5), "and the speed it would give is told, the way the ball went");
        assert_eq!(spot(&bodies, id), at, "the ghost has not moved");
        assert!(records(&out, MOVES).iter().all(|m| m.chunks(8).all(|b| b[0] != id)), "and is in nobody's moves");
        tick(&mut bodies, 3.0);
    }
    // Put somewhere else, it is met there and no longer where it was.
    assert!(bodies.place(id, [at[0] + 100.0, at[1], at[2]], [0.0, 0.0, 0.0, 1.0]));
    bodies.throw_ball([at[0], at[1] + 2.0, at[2] + 60.0], [0.0, 0.0, -150.0], 2, kind(STEEL, OWN));
    let out = tick(&mut bodies, 0.6);
    assert!(!records(&out, STRUCK).iter().any(|s| s[0] == id || s[1] == id), "where it was, a ball meets nothing");
    bodies.throw_ball([at[0] + 100.0, at[1] + 2.0, at[2] + 60.0], [0.0, 0.0, -150.0], 2, kind(STEEL, OWN));
    let out = tick(&mut bodies, 0.6);
    assert!(records(&out, STRUCK).iter().any(|s| s[0] == id || s[1] == id), "where it is, one does");
    // A kick is speed, at once.
    let p = person(&mut bodies, [X + 300, ground + 5, Z + 9], 45.0);
    run(&mut bodies, 1.5, p, [0.0; 3]);
    let was = spot(&bodies, p);
    assert!(bodies.kick(p, [0.0, 30.0, 60.0]));
    tick(&mut bodies, 0.4);
    assert!(spot(&bodies, p)[2] - was[2] > 6.0, "a kicked body goes the way it was kicked");
}

#[test]
fn what_passes_leaves_no_cells_where_it_stops() {
    let ground = city::ground(X, Z);
    for passing in [false, true] {
        let mut bodies = Bodies::new();
        bodies.throw_ball([X as f32, ground as f32 + 20.0, Z as f32 + 9.0], [120.0, 20.0, 0.0], 1, kind(STEEL, OWN));
        bodies.list[0].passing = passing;
        let mut out = Vec::new();
        for _ in 0..600 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            out.extend_from_slice(&bodies.out);
        }
        assert!(bodies.list.is_empty() && !records(&out, GONE).is_empty(), "it came to rest and is told as gone");
        let put: usize = records(&out, EDIT).iter().map(|e| (e.len() - 6) / 5).sum();
        assert_eq!(put > 0, !passing, "a thrown ball lies as cells where it stops; one that passes leaves none ({put} rows)");
    }
}

#[test]
fn which_way_is_down_for_a_body() {
    let ground = city::ground(X, Z);
    // A wall 15 m high and 3 m thick across the street, its west face at X + 40.
    let wall_of = |bodies: &mut Bodies| {
        let runs: Vec<Run> = (ground - 2..ground + 150).flat_map(|y| (Z - 40..Z + 60).map(move |z| Run { x0: X + 40, x1: X + 70, y, z, kind: kind(BRICK, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
    };
    let walk = |bodies: &mut Bodies, id: u32, seconds: f32, heading: f32, go: f32| {
        for _ in 0..(seconds * 60.0) as usize {
            bodies.walk(id, heading, go, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
    };
    let up_of = |b: &Body| turn(b.rot, [0.0, 1.0, 0.0]);
    // Down set to the east: it falls onto the wall's face and stands on it, its head to the west.
    let mut bodies = Bodies::new();
    wall_of(&mut bodies);
    let id = person(&mut bodies, [X + 10, ground + 20, Z + 9], 45.0);
    assert!(bodies.down(id, [1.0, 0.0, 0.0], false));
    walk(&mut bodies, id, 2.0, 0.0, 0.0);
    let b = the(&bodies, id);
    eprintln!("down to the east: at {:?}, its up {:?}", spot(&bodies, id), up_of(b));
    assert!((X as f32 + 40.0 - spot(&bodies, id)[0] - 10.1).abs() < 1.5 && up_of(b)[0] < -0.95, "it stands on the wall's face, a body's length out from it, head to the west");
    let stood = spot(&bodies, id);
    // Forward for it is up the wall; a quarter turn is along it.
    walk(&mut bodies, id, 1.0, 0.0, 1.0);
    let up = sub(spot(&bodies, id), stood);
    assert!(up[1] > 30.0 && up[0].abs() < 2.0, "told to go, it runs up the wall: {up:?}");
    let from = spot(&bodies, id);
    walk(&mut bodies, id, 1.0, std::f32::consts::FRAC_PI_2, 1.0);
    let along = sub(spot(&bodies, id), from);
    eprintln!("ran up {up:?}, then along {along:?}");
    assert!(along[2] > 30.0 && along[1].abs() < 6.0 && along[0].abs() < 2.0, "turned a quarter, it runs sideways along the wall, no higher and no lower: {along:?}");
    // And a jump is away from the wall, and it comes back to it.
    walk(&mut bodies, id, 1.5, std::f32::consts::FRAC_PI_2, 0.0);
    let on = spot(&bodies, id)[0];
    bodies.walk(id, std::f32::consts::FRAC_PI_2, 0.0, 0.0, 0.0, true);
    let mut out = f32::MAX;
    for _ in 0..90 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        out = out.min(spot(&bodies, id)[0]);
    }
    assert!(on - out > 5.0 && (spot(&bodies, id)[0] - on).abs() < 1.0, "a jump takes it off the wall, to the west, and it lands on the wall again");
    // Down put back, it falls to the street and stands as anyone.
    assert!(bodies.down(id, [0.0, 0.0, 0.0], false));
    walk(&mut bodies, id, 3.0, 0.0, 0.0);
    let b = the(&bodies, id);
    assert!(up_of(b)[1] > 0.97 && spot(&bodies, id)[1] < ground as f32 + 16.0, "its down the world's again, it is on the street, upright: {:?}", spot(&bodies, id));

    // One who clings: walked at the wall, up it, over the top and on along the roof.
    let mut bodies = Bodies::new();
    wall_of(&mut bodies);
    let id = person(&mut bodies, [X + 10, ground + 5, Z + 9], 45.0);
    assert!(bodies.down(id, [0.0, 0.0, 0.0], true));
    walk(&mut bodies, id, 1.0, 0.0, 0.0);
    // Seen on its way: on the west face with its head out to the west, upright on the roof, and on the far face
    // with its head out to the east, going down.
    let mut seen = [false; 3];
    for _ in 0..(9 * 60) {
        bodies.walk(id, 0.0, 1.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        let (up, high) = (up_of(b), spot(&bodies, id)[1] - ground as f32);
        seen[0] |= up[0] < -0.9 && high > 60.0 && spot(&bodies, id)[0] < X as f32 + 40.0;
        seen[1] |= seen[0] && up[1] > 0.95 && high > 150.0;
        seen[2] |= seen[1] && up[0] > 0.9 && high < 120.0 && spot(&bodies, id)[0] > X as f32 + 70.0;
    }
    assert!(seen[0], "walked at the wall, it goes up its face with its head out from the wall");
    assert!(seen[1], "over the top, it stands upright on the roof and goes on");
    assert!(seen[2], "and over the far edge it goes down the far face, its head out the other way");
    // A low, thin wall (4 m by 2 m): the same, and down the far face to the street.
    let mut bodies = Bodies::new();
    let runs: Vec<Run> = (ground - 2..ground + 42).flat_map(|y| (Z - 16..Z + 16).map(move |z| Run { x0: X + 40, x1: X + 60, y, z, kind: kind(BRICK, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    let id = person(&mut bodies, [X + 10, ground + 5, Z], 45.0);
    assert!(bodies.down(id, [0.0, 0.0, 0.0], true));
    walk(&mut bodies, id, 1.0, 0.0, 0.0);
    let mut past = false;
    for _ in 0..(10 * 60) {
        bodies.walk(id, 0.0, 1.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        let up = up_of(b);
        past |= up[1] > 0.95 && spot(&bodies, id)[0] > X as f32 + 75.0 && spot(&bodies, id)[1] < ground as f32 + 16.0;
    }
    assert!(past, "a low thin wall is gone up, over and down to the street beyond");
}

#[test]
fn a_frog_hops_where_it_faces() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let size = [4, 2, 3];
    // In the middle of a tread, as the person above: at X it sat across the riser at x 702 (#321).
    let id = bodies.spawn(vec![kind(crate::kinds::LEAVES, OWN); 24], size, [X - 14, ground + 2, Z + 8], false);
    assert!(bodies.motor(id, &[0.0, 1.0, 0.0, 25.0, 0.0, 0.0, 0.0, 20.0, 4.0, 30.0, 400.0]));
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let from = spot(&bodies, id);
    let mut high = 0.0f32;
    for hop in 0..3 {
        bodies.drive(id, 1.0, 0.0, 0.0, false, true);
        for _ in 0..60 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            high = high.max(spot(&bodies, id)[1] - from[1]);
        }
        eprintln!("hop {hop}: at {:?}", sub(spot(&bodies, id), from));
    }
    let b = the(&bodies, id);
    let went = sub(spot(&bodies, id), from);
    assert!(went[0] > 20.0 && high > 3.0, "three hops took it forward, off the ground: {went:?}, {high} up");
    assert!(tipped(b) < 15.0, "and it lands on its feet");
}

#[test]
fn a_car_drifts_with_handbrake_and_transfers_weight_safely() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    // Launch hard: verify visible rear squat (nose pitched up) and upright stability.
    let mut max_squat = -1.0f32;
    for _ in 0..90 {
        bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let f = turn(the(&bodies, id).rot, FRONTS[0]);
        max_squat = max_squat.max(f[1]);
    }
    // Build speed then initiate a handbrake drift (rise = 1.0 while turning right).
    run(&mut bodies, 1.5, id, [1.0, 0.0, 0.0]);
    let mut max_slip = 0.0f32;
    let mut max_tip = 0.0f32;
    for _ in 0..75 {
        bodies.drive(id, 1.0, 1.0, 1.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        let f = turn(b.rot, FRONTS[0]);
        let flat = unit([f[0], 0.0, f[2]]);
        let right = [-flat[2], 0.0, flat[0]];
        let fwd = dot(b.vel, flat);
        let lat = dot(b.vel, right).abs();
        if fwd > 10.0 {
            max_slip = max_slip.max(lat.atan2(fwd));
        }
        max_tip = max_tip.max(tipped(b));
    }
    // Brake hard from speed and verify nose dive (front[1] < -0.015).
    run(&mut bodies, 1.5, id, [1.0, 0.0, 0.0]);
    let mut min_dive = 1.0f32;
    for _ in 0..40 {
        bodies.drive(id, -1.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let f = turn(the(&bodies, id).rot, FRONTS[0]);
        min_dive = min_dive.min(f[1]);
    }
    eprintln!("drift & weight transfer: squat {:.3}, dive {:.3}, max drift slip {:.1} deg, max tip {:.1} deg", max_squat, min_dive, max_slip.to_degrees(), max_tip);
    assert!(max_squat > 0.012, "launch visibly squats the rear: {max_squat:.4}");
    assert!(min_dive < -0.015, "hard braking visibly dives the nose: {min_dive:.4}");
    assert!(max_slip.to_degrees() > 12.0, "handbrake kicks out a real drift slip angle: {:.1} deg", max_slip.to_degrees());
    assert!(max_tip < 18.0, "stays planted and never rolls over: {:.1} deg", max_tip);
}

#[test]
fn burnout_launch_beats_cold_start() {
    // Run A: cold start from rest with full throttle for 1.0 s.
    let (cold_dist, cold_speed, cold_squat) = {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let start = the(&bodies, id).pos[0];
        let mut squat = -1.0f32;
        for _ in 0..60 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            squat = squat.max(turn(the(&bodies, id).rot, FRONTS[0])[1]);
        }
        let b = the(&bodies, id);
        (b.pos[0] - start, dot(b.vel, turn(b.rot, FRONTS[0])), squat)
    };
    // Run B: hold throttle + handbrake for 1.2 s (burnout), verify pinned + rear wheel spin + charge,
    // then release handbrake and measure 1.0 s launch surge.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    let before_burn = the(&bodies, id).pos[0];
    for _ in 0..72 {
        bodies.drive(id, 1.0, 0.0, 1.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let b = the(&bodies, id);
    let live = b.live.as_ref().unwrap();
    let burn_drift = (b.pos[0] - before_burn).abs();
    let rear_spun = live.feet.iter().filter(|f| !f.steers).map(|f| f.spun).fold(0.0f32, f32::max);
    let charge = live.vehicle().unwrap().burnout_charge;
    assert!(burn_drift < 8.0, "front brakes hold car during burnout: drifted {burn_drift:.2} cells");
    assert!(rear_spun > 30.0, "rear tires spin during burnout: spun {rear_spun:.1}");
    assert!(charge > 0.85, "burnout builds launch charge: {charge:.2}");
    // Release handbrake and measure launch surge over 1.0 s.
    let launch_from = the(&bodies, id).pos[0];
    let (mut launch_squat, mut saw_launch, mut lowest, mut struck, mut max_tip) = (-1.0f32, false, f32::MAX, 0usize, 0.0f32);
    for _ in 0..60 {
        bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        struck += records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).count();
        let b = the(&bodies, id);
        saw_launch |= b.live.as_ref().unwrap().vehicle().unwrap().launch_timer > 0.0;
        launch_squat = launch_squat.max(turn(b.rot, FRONTS[0])[1]);
        max_tip = max_tip.max(tipped(b));
        lowest = lowest.min(clearance(&mut bodies, id));
    }
    let b = the(&bodies, id);
    let (launch_dist, launch_speed) = (b.pos[0] - launch_from, dot(b.vel, turn(b.rot, FRONTS[0])));
    eprintln!("burnout launch vs cold: dist {launch_dist:.1} vs {cold_dist:.1}, speed {launch_speed:.1} vs {cold_speed:.1}, squat {launch_squat:.4} vs {cold_squat:.4}, lowest {lowest:.2}, tip {max_tip:.1}");
    assert!(saw_launch, "releasing handbrake activates launch timer");
    assert!(launch_dist > cold_dist * 1.18, "burnout launch beats cold start distance: {launch_dist:.1} vs {cold_dist:.1}");
    assert!(launch_speed > cold_speed * 1.12, "burnout launch beats cold start speed: {launch_speed:.1} vs {cold_speed:.1}");
    assert!(launch_squat > cold_squat, "burnout launch produces extra rear squat: {launch_squat:.4} vs {cold_squat:.4}");
    assert!(struck == 0 && lowest > 0.1 && max_tip < 15.0, "launch stays upright and clear of the road");
}

#[test]
fn nitrous_boost_increases_acceleration_and_top_speed_safely() {
    let drive_run = |use_boost: bool, seconds: f32| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let (mut fastest, mut lowest, mut max_tip, mut struck) = (0.0f32, f32::MAX, 0.0f32, 0usize);
        let mut speed_at_2s = 0.0f32;
        for k in 1..=(seconds * 60.0) as usize {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.drive_aux(id, if use_boost { 1.0 } else { 0.0 }, 0.0, 0.0);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            struck += records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).count();
            let b = the(&bodies, id);
            let spd = dot(b.vel, turn(b.rot, FRONTS[0]));
            if k == 120 { speed_at_2s = spd; }
            fastest = fastest.max(spd);
            max_tip = max_tip.max(tipped(b));
            lowest = lowest.min(clearance(&mut bodies, id));
        }
        let fuel = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_fuel;
        (speed_at_2s, fastest, lowest, max_tip, struck, fuel)
    };
    let (base_2s, base_top, _, _, _, _) = drive_run(false, 6.0);
    // Also test hitting boost once already at cruising speed so full reserve pushes past normal top speed.
    let (boost_2s, _, lowest_a, tip_a, struck_a, fuel_after_2s) = drive_run(true, 2.2);
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    run(&mut bodies, 10.0, id, [1.0, 0.0, 0.0]);
    let cruise = dot(the(&bodies, id).vel, turn(the(&bodies, id).rot, FRONTS[0]));
    let (mut boost_top, mut lowest_b, mut tip_b, mut struck_b) = (0.0f32, f32::MAX, 0.0f32, 0usize);
    for _ in 0..140 {
        bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        bodies.drive_aux(id, 1.0, 0.0, 0.0);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        struck_b += records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).count();
        let b = the(&bodies, id);
        boost_top = boost_top.max(dot(b.vel, turn(b.rot, FRONTS[0])));
        tip_b = tip_b.max(tipped(b));
        lowest_b = lowest_b.min(clearance(&mut bodies, id));
    }
    let fuel_low = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_fuel;
    // Release boost and drift + drive clean: verify boost reserve recharges.
    bodies.drive_aux(id, 0.0, 0.0, 0.0);
    for _ in 0..90 {
        bodies.drive(id, 1.0, 1.0, 1.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let fuel_after_drift = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_fuel;
    // Verify jump landing also recharges boost (staying centered on the level strip).
    let before_jump = fuel_after_drift;
    bodies.place(id, [low[0] as f32 + 120.0, low[1] as f32 + 5.0, low[2] as f32 + 9.0], [0.0, 0.0, 0.0, 1.0]);
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().boost_fuel = before_jump;
    run(&mut bodies, 0.4, id, [0.0; 3]);
    bodies.kick(id, [0.0, 55.0, 0.0]);
    for _ in 0..95 {
        bodies.drive(id, 0.2, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let fuel_after_jump = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_fuel;
    eprintln!("boost: 2s {boost_2s:.1} vs {base_2s:.1}, top {boost_top:.1} vs {base_top:.1} (cruise {cruise:.1}), fuel {fuel_low:.2} -> drift {fuel_after_drift:.2} -> jump {fuel_after_jump:.2}, lowest {:.2}/{:.2}, tip {:.1}/{:.1}", lowest_a, lowest_b, tip_a, tip_b);
    assert!(boost_2s > base_2s * 1.15, "boost increases acceleration: {boost_2s:.1} vs {base_2s:.1}");
    assert!(boost_top > base_top * 1.10 && boost_top > 215.0, "boost raises temporary top speed past normal top: {boost_top:.1} vs {base_top:.1}");
    assert!(fuel_after_2s < 0.35 && fuel_low < 0.4, "boost consumes reserve: {fuel_after_2s:.2}, {fuel_low:.2}");
    assert!(fuel_after_drift > fuel_low + 0.08, "drifting recharges boost: {fuel_low:.2} -> {fuel_after_drift:.2}");
    assert!(fuel_after_jump > fuel_after_drift + 0.08, "landing a jump recharges boost: {fuel_after_drift:.2} -> {fuel_after_jump:.2}");
    assert!(struck_a == 0 && struck_b == 0 && lowest_a > 0.1 && lowest_b > 0.1, "boost never scrapes road");
    assert!(tip_a < 15.0 && tip_b < 15.0, "boost stays completely upright");
}

#[test]
fn surface_grip_modulates_drift_angles_and_archetypes_differ() {
    // Measure peak drift slip angle under dry (1.0), wet rain (0.78), and off-road (0.64) grip.
    let drift_on = |slides: bool, wetness: f32, grip_override: f32| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        assert!(bodies.slides(id, slides));
        run(&mut bodies, 1.5, id, [0.0; 3]);
        run(&mut bodies, 2.2, id, [1.0, 0.0, 0.0]);
        bodies.drive_aux(id, 0.0, wetness, grip_override);
        let (mut max_slip, mut max_tip) = (0.0f32, 0.0f32);
        for _ in 0..75 {
            bodies.drive(id, 1.0, 1.0, 1.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let f = turn(b.rot, FRONTS[0]);
            let flat = unit([f[0], 0.0, f[2]]);
            let right = [-flat[2], 0.0, flat[0]];
            let fwd = dot(b.vel, flat);
            let lat = dot(b.vel, right).abs();
            // A car gone round reads over 90 degrees here, however little of its speed is ahead.
            if fwd > 10.0 || slides && fwd.hypot(lat) > 20.0 {
                max_slip = max_slip.max(lat.atan2(fwd));
            }
            max_tip = max_tip.max(tipped(b));
        }
        (max_slip.to_degrees(), max_tip)
    };
    for slides in [false, true] {
        let (dry_slip, dry_tip) = drift_on(slides, 0.0, 0.0);
        let (wet_slip, wet_tip) = drift_on(slides, 1.0, 0.0);
        let (off_slip, off_tip) = drift_on(slides, 0.0, 0.64);
        eprintln!("surface drift slip deg, slides {slides}: dry {dry_slip:.1} (tip {dry_tip:.1}), wet {wet_slip:.1} (tip {wet_tip:.1}), off-road {off_slip:.1} (tip {off_tip:.1})");
        assert!(wet_slip > dry_slip + 2.0, "wet rain produces wider drift angle than dry asphalt: {wet_slip:.1} vs {dry_slip:.1}");
        // A slide that is held (#2017) is caught on anything slick at about the same angle, and never goes round.
        let wide = if slides { off_slip > dry_slip + 2.0 && off_slip.max(wet_slip) < 50.0 } else { off_slip > wet_slip + 2.0 };
        assert!(wide, "off-road grip produces wider drift angle: {off_slip:.1} vs {wet_slip:.1} wet, {dry_slip:.1} dry");
        assert!(dry_tip < 18.0 && wet_tip < 18.0 && off_tip < 18.0, "all surface drifts stay upright");
    }

    // Verify fast `city::top` auto-detection returns 1.0 on street asphalt and 0.64 on off-road grass/earth/sand.
    let mut bodies = Bodies::new();
    let on_street = car(&mut bodies, street());
    run(&mut bodies, 0.5, on_street, [0.0; 3]);
    assert!((the(&bodies, on_street).live.as_ref().unwrap().vehicle().unwrap().surf_base - 1.0).abs() < 0.01, "street auto-detects paved grip 1.0");
    // Find a nearby clear off-road grass/earth/sand patch in the generated town where all four wheels land on grass.
    let mut grass_at = None;
    'find: for dz in -600..600 {
        for dx in -600..600 {
            let (x, z) = (X + dx * 4, Z + dz * 4);
            let g0 = city::ground(x, z);
            let clear_grass = [(0, 0), (42, 0), (0, 18), (42, 18)].iter().all(|&(ox, oz)| {
                let (cx, cz) = (x + ox, z + oz);
                let m = material(city::top(cx, cz));
                let g = city::ground(cx, cz);
                matches!(m, GRASS | EARTH | SAND) && (g - g0).abs() <= 2 && !bodies.ground.solid(cx, g + 2, cz)
            });
            if clear_grass {
                grass_at = Some([x, g0 + 5, z]);
                break 'find;
            }
        }
    }
    let grass_low = grass_at.expect("town has off-road grass/earth/sand");
    let on_grass = car(&mut bodies, grass_low);
    run(&mut bodies, 0.5, on_grass, [0.0; 3]);
    assert!((the(&bodies, on_grass).live.as_ref().unwrap().vehicle().unwrap().surf_base - 0.64).abs() < 0.01, "off-road auto-detects grip 0.64");

    // Handling archetypes: sports car (high top speed, short wheelbase) vs heavy long-wheelbase bus.
    let make_bus = |bodies: &mut Bodies, low: [i32; 3]| {
        let size = [72usize, 18, 22];
        let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
        for y in 0..2 { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
        let id = bodies.spawn(cells, size, low, false);
        let mut numbers = vec![0.0, 1.1, 45.0, 180.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 160.0];
        for (x, z, front) in [(10.0, 2.5, false), (10.0, 19.5, false), (62.0, 2.5, true), (62.0, 19.5, true)] {
            numbers.extend([x, 4.0, z, 7.0, front as u32 as f32, !front as u32 as f32]);
        }
        numbers.extend([0.0, 0.85]);
        assert!(bodies.motor(id, &numbers));
        id
    };
    // Compare corner roll and coasting momentum between sports car and heavy bus at the same cruising speed.
    let (sport_yaw, sport_roll, sport_coast) = {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fast_car(&mut bodies, low, 2);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        run(&mut bodies, 1.8, id, [1.0, 0.0, 0.0]);
        let v0 = dot(the(&bodies, id).vel, turn(the(&bodies, id).rot, FRONTS[0]));
        let mut max_roll = 0.0f32;
        let yaw0 = { let f = turn(the(&bodies, id).rot, FRONTS[0]); f[2].atan2(f[0]) };
        for _ in 0..30 {
            bodies.drive(id, 1.0, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let up = turn(b.rot, [0.0, 1.0, 0.0]);
            let f = turn(b.rot, FRONTS[0]);
            let r = [-f[2], 0.0, f[0]];
            max_roll = max_roll.max(dot(up, r).abs());
        }
        let yaw1 = { let f = turn(the(&bodies, id).rot, FRONTS[0]); f[2].atan2(f[0]) };
        // Coast test from fresh straight run.
        let mut bodies2 = Bodies::new();
        let low2 = level(&mut bodies2);
        let id2 = fast_car(&mut bodies2, low2, 2);
        run(&mut bodies2, 1.5, id2, [0.0; 3]);
        run(&mut bodies2, 1.5, id2, [1.0, 0.0, 0.0]);
        let c0 = dot(the(&bodies2, id2).vel, turn(the(&bodies2, id2).rot, FRONTS[0]));
        run(&mut bodies2, 1.0, id2, [0.0; 3]);
        let c1 = dot(the(&bodies2, id2).vel, turn(the(&bodies2, id2).rot, FRONTS[0]));
        let _ = v0;
        ((yaw1 - yaw0).abs(), max_roll, c1 / c0.max(1.0))
    };
    let (bus_yaw, bus_roll, bus_coast) = {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = make_bus(&mut bodies, low);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        run(&mut bodies, 2.2, id, [1.0, 0.0, 0.0]);
        let mut max_roll = 0.0f32;
        let yaw0 = { let f = turn(the(&bodies, id).rot, FRONTS[0]); f[2].atan2(f[0]) };
        for _ in 0..30 {
            bodies.drive(id, 1.0, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let up = turn(b.rot, [0.0, 1.0, 0.0]);
            let f = turn(b.rot, FRONTS[0]);
            let r = [-f[2], 0.0, f[0]];
            max_roll = max_roll.max(dot(up, r).abs());
        }
        let yaw1 = { let f = turn(the(&bodies, id).rot, FRONTS[0]); f[2].atan2(f[0]) };
        let mut bodies2 = Bodies::new();
        let low2 = level(&mut bodies2);
        let id2 = make_bus(&mut bodies2, low2);
        run(&mut bodies2, 1.5, id2, [0.0; 3]);
        run(&mut bodies2, 2.2, id2, [1.0, 0.0, 0.0]);
        let c0 = dot(the(&bodies2, id2).vel, turn(the(&bodies2, id2).rot, FRONTS[0]));
        run(&mut bodies2, 1.0, id2, [0.0; 3]);
        let c1 = dot(the(&bodies2, id2).vel, turn(the(&bodies2, id2).rot, FRONTS[0]));
        ((yaw1 - yaw0).abs(), max_roll, c1 / c0.max(1.0))
    };
    eprintln!("archetypes: sport yaw {sport_yaw:.2} rad, roll {sport_roll:.4}, coast {sport_coast:.2} | bus yaw {bus_yaw:.2} rad, roll {bus_roll:.4}, coast {bus_coast:.2}");
    assert!(sport_yaw > bus_yaw * 1.15, "sports car turns in sharper than heavy bus: {sport_yaw:.2} vs {bus_yaw:.2}");
    assert!(bus_roll < sport_roll * 0.85 && bus_roll < 0.06, "heavy bus stays planted with low body roll: {bus_roll:.4} vs sport {sport_roll:.4}");
    assert!(bus_coast > sport_coast, "heavy bus retains stronger coasting momentum: {bus_coast:.2} vs {sport_coast:.2}");
}

#[test]
fn wall_crash_compresses_the_struck_face() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let (before_lo, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
    let wall_x = low[0] + 47;
    let wall: Vec<Run> = (2400..2425).flat_map(|y| (low[2] - 5..low[2] + 25).map(move |z| Run {
        x0: wall_x, x1: wall_x + 5, y, z, kind: kind(STEEL, OWN),
    })).collect();
    bodies.ground.push(Edit::Runs(wall), false, None);
    assert!(bodies.kick(id, [105.0, 0.0, 0.0]));
    for _ in 0..20 {
        bodies.advance(STEP);
    }
    let body = the(&bodies, id);
    let (lo, hi) = body.live.as_ref().unwrap().hull_bounds().unwrap();
    assert!(before_hi[0] - hi[0] > 1.0, "wall crushes the nose by over one cell: {before_hi:?} -> {hi:?}");
    assert!((0..3).all(|a| (lo[a] - before_lo[a]).abs() < 1e-4), "opposite faces stay where they were: {before_lo:?} -> {lo:?}");
    assert!((1..3).all(|a| (hi[a] - before_hi[a]).abs() < 1e-4), "other faces stay where they were: {before_hi:?} -> {hi:?}");
    let furthest = body.points.iter().map(|p| p[0]).fold(f32::MIN, f32::max);
    assert!((furthest - hi[0]).abs() < 1e-4, "world contact follows the dented nose: {furthest} vs {}", hi[0]);
}

#[test]
fn corner_wall_crash_removes_one_supporting_wheel() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let wall: Vec<Run> = (2400..2420).flat_map(|y| (low[2] + 20..low[2] + 23).map(move |z| Run {
        x0: low[0] + 29, x1: low[0] + 39, y, z, kind: kind(STEEL, OWN),
    })).collect();
    bodies.ground.push(Edit::Runs(wall), false, None);
    assert!(bodies.kick(id, [0.0, 0.0, 165.0]));
    for _ in 0..12 {
        bodies.out.clear();
        bodies.advance(STEP);
    }
    let body = the(&bodies, id);
    let live = body.live.as_ref().unwrap();
    assert_eq!(live.vehicle().unwrap().detached_wheels, 1 << 3, "a wall hit beside the front-right hub shears off its wheel");
    assert_eq!(live.attached_wheel_count(), 3);
    assert_eq!(live.foot_rays(body).len(), 3);
    assert!(live.on <= 3 && live.feet[3].road.is_nan() && live.feet[3].pressed == 0.0);
    assert!(bodies.list.iter().any(|b| b.id != id && b.passing && b.live.is_none()), "the wheel tumbles as debris");
    assert!(bodies.repair(id), "the surviving chassis can be repaired");
    let body = the(&bodies, id);
    let live = body.live.as_ref().unwrap();
    assert_eq!(live.vehicle().unwrap().detached_wheels, 0, "repair restores the crash-detached wheel");
    assert_eq!(live.vehicle().unwrap().wheel_health, [1.0; 4]);
    assert_eq!(live.foot_rays(body).len(), 4);
    let (_, hi) = live.hull_bounds().unwrap();
    assert!((hi[2] + body.com[2] - CAR[2] as f32).abs() < 1e-4, "repair restores the crushed side");
    let outermost = body.points.iter().map(|p| p[2]).fold(f32::MIN, f32::max);
    assert!((outermost - hi[2]).abs() < 1e-4, "the repaired side meets the world by its original outline");
}

#[test]
fn severe_corner_impact_detaches_front_right_wheel() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    {
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        assert_eq!(live.vehicle().unwrap().detached_wheels, 0);
        assert_eq!(live.on, 4, "all 4 feet stand on the road before impact");
        assert!(live.feet[3].pressed > 0.5, "front-right foot carries load before detachment");
    }
    // Give chassis forward velocity and slight yaw spin, then strike front-right wheel corner (foot 3: at [35, 3, 17]).
    let (hit_world, norm_world, expected_wheel_pos, chassis_vel_at_wheel) = {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.asleep = false;
        b.vel = [160.0, 0.0, 0.0];
        b.spin = [0.0, 0.4, 0.0];
        let foot_at = b.live.as_ref().unwrap().feet[3].at;
        let r_world = turn(b.rot, sub(foot_at, b.com));
        (add(b.pos, r_world), turn(b.rot, [0.6, 0.0, 0.8]), add(b.pos, r_world), b.speed_at(r_world))
    };
    let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
    let parts = bodies.apply_vehicle_impact(VehicleImpact { body: idx, point: hit_world, outward: norm_world, speed: 165.0, push: 32_000.0 });
    let wheel_part = parts.iter().find(|p| p.wheel == 3).expect("front-right wheel (index 3) must detach");
    {
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        assert_eq!(live.vehicle().unwrap().detached_wheels, 1u8 << 3, "only front-right wheel bit is set: {:04b}", live.vehicle().unwrap().detached_wheels);
        assert!(live.wheel_detached(3) && !live.wheel_detached(0) && !live.wheel_detached(1) && !live.wheel_detached(2));
        assert_eq!(live.attached_wheel_count(), 3);
        assert_eq!(live.vehicle().unwrap().wheel_health[3], 0.0);
        assert_eq!(live.feet[3].pressed, 0.0);
        assert!(live.feet[3].road.is_nan());
    }
    // Check detached wheel spec carries a valid local box around foot 3 and inherits chassis velocity + spin.
    let (lo, hi) = wheel_part.local_box;
    assert!(lo[0] <= 35 && hi[0] > 35 && lo[2] <= 17 && hi[2] >= 17, "wheel local_box covers front-right wheel: {:?}", wheel_part.local_box);
    let pos_err = sub(wheel_part.world_pos, expected_wheel_pos);
    assert!(dot(pos_err, pos_err).sqrt() < 3.0, "detached wheel spawns near hub: {:?}", pos_err);
    assert!(wheel_part.vel[0] > chassis_vel_at_wheel[0] - 5.0, "detached wheel inherits chassis forward velocity: {:?} vs {:?}", wheel_part.vel, chassis_vel_at_wheel);
    assert!(dot(wheel_part.spin, wheel_part.spin).sqrt() > 1.0, "detached wheel tumbles: {:?}", wheel_part.spin);

    // Spawning the DetachedPart creates an independent tumbling voxel Body in the solver.
    let wheel_body_id = bodies.spawn_detached_part(id, wheel_part).expect("spawn detached wheel body");
    assert_ne!(wheel_body_id, id);
    let wb = the(&bodies, wheel_body_id);
    assert!(wb.live.is_none() && wb.count > 0);
    assert_eq!(wb.vel, wheel_part.vel);

    // Step the car forward and verify foot 3 never exerts spring force and the front-right corner drops below front-left.
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [0.0; 3];
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().spin = [0.0; 3];
    run(&mut bodies, 0.6, id, [0.0; 3]);
    let b = the(&bodies, id);
    let live = b.live.as_ref().unwrap();
    assert_eq!(live.feet[3].pressed, 0.0, "detached wheel foot must remain unpressed (no upward spring force)");
    assert!(live.feet[3].road.is_nan(), "detached wheel foot ray stays disabled");
    assert!(live.on <= 3, "at most 3 remaining feet can touch the road: on={}", live.on);
    let fl_world = add(b.pos, turn(b.rot, sub(live.feet[2].at, b.com)));
    let fr_world = add(b.pos, turn(b.rot, sub(live.feet[3].at, b.com)));
    assert!(fr_world[1] < fl_world[1] - 0.5, "missing front-right wheel drops that corner below front-left: fr={:.2} vs fl={:.2}", fr_world[1], fl_world[1]);
}

#[test]
fn moderate_curb_bump_leaves_wheels_intact() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let orig_half = the(&bodies, id).live.as_ref().unwrap().hull_half().unwrap();

    // Repeated curb chatter and moderate bumps on wheels and bumpers.
    for speed in [15.0f32, 28.0, 34.0, 55.0] {
        for local_pt in [[35.0, 3.0, 17.0], [35.0, 3.0, 1.0], [41.0, 4.0, 9.0], [21.0, 4.0, 17.0]] {
            let b = the(&bodies, id);
            let wp = add(b.pos, turn(b.rot, sub(local_pt, b.com)));
            let wn = turn(b.rot, [1.0, 0.0, 0.0]);
            let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
            let parts = bodies.apply_vehicle_impact(VehicleImpact { body: idx, point: wp, outward: wn, speed, push: 6_000.0 });
            assert!(parts.is_empty(), "moderate bump at speed {speed} must not detach anything: {parts:?}");
        }
    }
    let live = the(&bodies, id).live.as_ref().unwrap();
    assert_eq!(live.vehicle().unwrap().detached_wheels, 0);
    assert_eq!(live.vehicle().unwrap().wheel_health, [1.0; 4]);
    assert_eq!(live.attached_wheel_count(), 4);
    // Curb bumps below 35 cells/s also leave physical hull untouched (55 cells/s only causes minor crease).
    assert!(live.hull_half().unwrap()[0] > orig_half[0] * 0.85);
}

#[test]
fn tiny_loose_debris_does_not_crush_car_or_detach_wheel() {
    for (name, stuff) in [
        ("leaves", crate::kinds::LEAVES),
        ("wood", WOOD),
        ("glass", crate::kinds::GLASS),
    ] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let (before_lo, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        let pos = spot(&bodies, id);
        // Place a tiny 4-cell (2x2x1) loose debris lump directly ahead of the front-right corner.
        let lump_low = [
            (pos[0] + before_hi[0]).ceil() as i32 + 2,
            2402,
            (pos[2] + before_hi[2]).floor() as i32 - 2,
        ];
        let lump_id = bodies.next;
        bodies.next += 1;
        let mut lump = Body::new(lump_id, vec![kind(stuff, OWN); 4], [2, 2, 1], lump_low).seat(bodies.origin);
        lump.lump = true;
        bodies.list.push(lump);
        let lump_x0 = spot(&bodies, lump_id)[0];

        assert!(bodies.kick(id, [200.0, 0.0, 0.0]));
        for _ in 0..20 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let lump_moved = bodies.list.iter().find(|b| b.id == lump_id).is_none_or(|b| {
            let x = bodies.origin.told(b.pos)[0];
            x > lump_x0 + 5.0 || b.vel[0] > 50.0
        });
        assert!(lump_moved, "{name} lump must be struck by the car");
        let body = the(&bodies, id);
        let live = body.live.as_ref().unwrap();
        let (lo, hi) = live.hull_bounds().unwrap();
        let nose_crush = before_hi[0] - hi[0];
        assert!(
            nose_crush.abs() < 1e-6 && !live.hull.as_ref().unwrap().is_crushed(),
            "{name} lump must cause 0.0 nose crush: nose_crush={nose_crush:.4}, before=({before_lo:?},{before_hi:?}), after=({lo:?},{hi:?})"
        );
        assert_eq!(live.vehicle().unwrap().detached_wheels, 0, "{name} lump must not shear any wheel: detached={:#06b}", live.vehicle().unwrap().detached_wheels);
        assert_eq!(live.vehicle().unwrap().wheel_health[3], 1.0, "{name} lump must leave FR wheel health at 1.0, got {}", live.vehicle().unwrap().wheel_health[3]);
    }

    // Guardrail: a heavy loose steel container (~15 t) struck at 160 cells/s still crushes the nose.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let (_, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
    let pos = spot(&bodies, id);
    let block_low = [(pos[0] + before_hi[0]).ceil() as i32 + 3, 2400, low[2] + 2];
    let block_id = bodies.next;
    bodies.next += 1;
    let block = Body::new(block_id, vec![kind(STEEL, OWN); 14 * 10 * 14], [14, 10, 14], block_low).seat(bodies.origin);
    bodies.list.push(block);
    assert!(bodies.kick(id, [160.0, 0.0, 0.0]));
    for _ in 0..20 {
        bodies.out.clear();
        bodies.advance(STEP);
    }
    let (_, hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
    assert!(
        before_hi[0] - hi[0] > 0.5,
        "heavy loose steel block must still crush nose: before={:.3}, after={:.3}",
        before_hi[0], hi[0]
    );
}

#[test]
fn normal_jump_landing_and_ramp_entry_do_not_crush_hull() {
    let upright = [0., 0., 0., 1.];
    assert!(!road_load(upright, [1., 0., 0.], 50.), "wall");
    assert!(!road_load(upright, [0., 1., 0.], BELLY_CRUSH_FROM), "violent slam");
    assert!(!road_load(about(0, std::f32::consts::PI), [0., 1., 0.], 50.), "roof");
    // Case A: dropping car() upright onto flat road from 30 cells (3 m).
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, [low[0], low[1] + 30, low[2]]);
        let (before_lo, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        let mut landed = false;
        for _ in 0..180 {
            bodies.out.clear();
            bodies.advance(STEP);
            for s in records(&bodies.out, STRUCK) {
                if s[0] == id && s[1] == 0 && f32::from_bits(s[5]) > 45.0 {
                    assert_ne!(s[9] & STRUCK_ROAD_LOAD, 0, "the scorer must see this as a landing");
                    landed = true;
                }
            }
        }
        assert!(landed, "exercise the actual STRUCK event above the stunt bust speed");
        let body = the(&bodies, id);
        let live = body.live.as_ref().unwrap();
        let (lo, hi) = live.hull_bounds().unwrap();
        assert_eq!(live.on, 4, "car must land upright on all 4 feet");
        assert!(
            !live.hull.as_ref().unwrap().is_crushed() && (lo[1] - before_lo[1]).abs() < 1e-6,
            "3 m upright drop must not crush bottom face: crushed={}, dlo_y={:.4}, before=({before_lo:?},{before_hi:?}), after=({lo:?},{hi:?})",
            live.hull.as_ref().unwrap().is_crushed(),
            lo[1] - before_lo[1],
        );
        let live_flags = records(&bodies.out, LIVE).iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id).map(|c| c[7]).unwrap_or(0);
        assert_eq!(live_flags & 8, 0, "3 m upright drop must not trip LIVE needsRepair bit");
    }

    // Case B: driving car() onto a 1:2 (26.5 deg) ramp at 160 cells/s (58 km/h).
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let ramp_x0 = low[0] + 80;
        let mut ramp = Vec::new();
        for dx in 0..100 {
            let h = (dx + 1) / 2;
            for dy in 0..h {
                for z in low[2] - 10..low[2] + 30 {
                    ramp.push(Run { x0: ramp_x0 + dx, x1: ramp_x0 + dx + 1, y: 2400 + dy, z, kind: kind(crate::kinds::ASPHALT, OWN) });
                }
            }
        }
        bodies.ground.push(Edit::Runs(ramp), false, None);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let (before_lo, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        assert!(bodies.kick(id, [160.0, 0.0, 0.0]));
        for _ in 0..70 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let body = the(&bodies, id);
        let live = body.live.as_ref().unwrap();
        let (lo, hi) = live.hull_bounds().unwrap();
        let y_now = spot(&bodies, id)[1];
        assert!(y_now > 2410.0, "car must actually climb the 1:2 ramp (y={y_now:.2})");
        assert!(
            !live.hull.as_ref().unwrap().is_crushed()
                && (lo[1] - before_lo[1]).abs() < 1e-6
                && (hi[0] - before_hi[0]).abs() < 1e-6,
            "1:2 ramp entry at 160 cells/s must not crush hull: crushed={}, dlo_y={:.4}, dhi_x={:.4}",
            live.hull.as_ref().unwrap().is_crushed(),
            lo[1] - before_lo[1],
            hi[0] - before_hi[0],
        );
    }

    // Case C: upside-down roof drop from 25 cells (2.5 m) still crushes the roof (+y).
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        assert!(bodies.place(id, [low[0] as f32 + 21.0, 2400.0 + 30.0, low[2] as f32 + 9.0], about(0, std::f32::consts::PI)));
        let (_, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        for _ in 0..150 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let live = the(&bodies, id).live.as_ref().unwrap();
        let (_, hi) = live.hull_bounds().unwrap();
        assert!(
            live.hull.as_ref().unwrap().is_crushed() && before_hi[1] - hi[1] > 0.2,
            "upside-down roof landing must still crush roof (+y): before_hi={before_hi:?}, after_hi={hi:?}"
        );
    }
}

#[test]
fn repair_against_thin_wall_backs_out_instead_of_impaling() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    // Build a 1-cell steel wall at x = 800..801.
    let wall: Vec<Run> = (2400..2425).flat_map(|y| (low[2] - 5..low[2] + 25).map(move |z| Run {
        x0: 800, x1: 801, y, z, kind: kind(STEEL, OWN),
    })).collect();
    bodies.ground.push(Edit::Runs(wall), false, None);

    // Crush the nose by ~2.3 cells and place the crushed nose flush at x = 799.95 against the wall.
    let (crushed_hi_x, y_rest, z_rest) = {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.live.as_mut().unwrap().hull.as_mut().unwrap().crush_local([1.0, 0.0, 0.0], 2.3);
        fit_points_to_hull(b);
        let (_, hi) = b.live.as_ref().unwrap().hull_bounds().unwrap();
        let p = bodies.origin.told(b.pos);
        (hi[0], p[1], p[2])
    };
    assert!(bodies.place(id, [799.95 - crushed_hi_x, y_rest, z_rest], [0.0, 0.0, 0.0, 1.0]));

    assert!(bodies.repair(id));
    for _ in 0..120 {
        bodies.out.clear();
        bodies.advance(STEP);
    }
    let b = the(&bodies, id);
    let (_, hi) = b.live.as_ref().unwrap().hull_bounds().unwrap();
    let nose = spot(&bodies, id)[0] + hi[0];
    let max_pt_x = b.points.iter().map(|&p| spot(&bodies, id)[0] + turn(b.rot, p)[0]).fold(f32::MIN, f32::max);
    assert!(
        nose <= 800.1 && max_pt_x <= 800.1,
        "repaired car must stay on near side of 1-cell wall at x=800..801, not impale: nose={nose:.3}, max_pt_x={max_pt_x:.3}"
    );

    // Guardrail: when pinned flush between a front wall and a rear wall, repair must not push the rear through the rear wall.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let (crushed_lo_x, crushed_hi_x, y_rest, z_rest) = {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.live.as_mut().unwrap().hull.as_mut().unwrap().crush_local([1.0, 0.0, 0.0], 2.3);
        fit_points_to_hull(b);
        let (lo, hi) = b.live.as_ref().unwrap().hull_bounds().unwrap();
        let p = bodies.origin.told(b.pos);
        (lo[0], hi[0], p[1], p[2])
    };
    let pos_x = 799.95 - crushed_hi_x;
    let rear_wall_x1 = (pos_x + crushed_lo_x).floor() as i32;
    let walls: Vec<Run> = (2400..2425).flat_map(|y| (low[2] - 5..low[2] + 25).flat_map(move |z| [
        Run { x0: 800, x1: 801, y, z, kind: kind(STEEL, OWN) },
        Run { x0: rear_wall_x1 - 1, x1: rear_wall_x1, y, z, kind: kind(STEEL, OWN) },
    ])).collect();
    bodies.ground.push(Edit::Runs(walls), false, None);
    assert!(bodies.place(id, [pos_x, y_rest, z_rest], [0.0, 0.0, 0.0, 1.0]));
    assert!(bodies.repair(id));
    let p_after = spot(&bodies, id);
    let (lo_after, _) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
    assert!(
        p_after[0] + lo_after[0] >= rear_wall_x1 as f32 - 0.1,
        "pinned repair must not push rear through rear wall at x={rear_wall_x1}: rear={:.3}",
        p_after[0] + lo_after[0]
    );
    assert!(p_after[1] > y_rest + 0.1, "pinned repair falls back to slight upward lift: {y_rest:.3} -> {:.3}", p_after[1]);
}

/// Delivery fleet vehicles matching `engine/page/delivery-vehicles.ts` (`prius`, `turbo`, `scooter`, `moped`).
pub fn fleet(bodies: &mut Bodies, kind_name: &str, low: [i32; 3]) -> u32 {
    let (size, floor, grip, power, top, steer, upright, tough, reach, foot_y, xr, xf, awd, two_wheeler, sport, heavy): (
        [usize; 3], usize, f32, f32, f32, f32, f32, f32, f32, f32, f32, f32, bool, bool, f32, f32
    ) = match kind_name {
        "prius" => ([45, 15, 18], 2, 1.06, 58.0, 435.0, 0.60, 0.0, 440.0, 5.8, 3.1, 9.2, 35.0, true, false, 0.25, 0.0),
        "turbo" => ([44, 14, 19], 2, 1.11, 84.0, 540.0, 0.62, 0.0, 510.0, 5.8, 3.1, 9.2, 34.8, true, false, 0.85, 0.0),
        "scooter" => ([14, 13, 7], 1, 0.88, 72.0, 165.0, 0.68, 16.0, 320.0, 4.5, 2.2, 2.8, 11.2, false, true, 0.0, 0.0),
        "moped" => ([21, 14, 9], 1, 0.95, 76.0, 265.0, 0.64, 13.0, 360.0, 5.2, 2.8, 3.6, 15.4, false, true, 0.0, 0.0),
        // The Richter K3's handling (sf/hero-vehicles.ts `suv`) on a 4.8 m box, wheelbase 2.9 m.
        "k3" => ([48, 17, 20], 2, 1.48, 96.0, 420.0, 0.54, 0.0, 460.0, 6.2, 3.1, 9.5, 38.5, true, false, 0.15, 0.25),
        // The Caliber Interceptor's handling (sf/hero-vehicles.ts `patrol`): the intro's police (#712), rear-driven.
        "patrol" => ([48, 14, 20], 2, 1.30, 150.0, 600.0, 0.58, 0.0, 460.0, 6.2, 3.1, 9.5, 38.5, false, false, 0.85, 0.10),
        _ => panic!("unknown fleet vehicle {kind_name}"),
    };
    let mut cells = shell(size, kind(STEEL, OWN));
    for y in 0..floor {
        for z in 0..size[2] {
            for x in 0..size[0] {
                cells[x + size[0] * (z + size[2] * y)] = 0;
            }
        }
    }
    let id = bodies.spawn(cells, size, low, false);
    let z_inset = if size[2] <= 8 { 0.5 } else { 1.0 };
    let mut numbers = vec![0.0, grip, power, top, steer, 0.0, 0.0, upright, 0.0, 0.0, tough];
    if two_wheeler {
        let cz = size[2] as f32 * 0.5;
        for (x, front) in [(xr, false), (xf, true)] {
            let drives = if awd { 1.0 } else { (!front) as u32 as f32 };
            numbers.extend([x, foot_y, cz, reach, front as u32 as f32, drives]);
        }
    } else {
        for (x, z, front) in [
            (xr, z_inset, false),
            (xr, size[2] as f32 - z_inset, false),
            (xf, z_inset, true),
            (xf, size[2] as f32 - z_inset, true),
        ] {
            let drives = if awd { 1.0 } else { (!front) as u32 as f32 };
            numbers.extend([x, foot_y, z, reach, front as u32 as f32, drives]);
        }
    }
    numbers.extend([sport, heavy]);
    assert!(bodies.motor(id, &numbers));
    id
}

/// Large flat asphalt pad (`x: 0..2000`, `z: 3500..5500`, top at `y = 2400`) for skidpad and handling tests.
pub fn skidpad(bodies: &mut Bodies) -> [i32; 3] {
    let runs: Vec<Run> = (2398..2400)
        .flat_map(|y| (3500..5500).map(move |z| Run { x0: 0, x1: 2000, y, z, kind: kind(crate::kinds::ASPHALT, OWN) }))
        .collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    [1000, 2403, 4100]
}

/// Item 1 (#333): overturned car under ceiling or on its side beside a wall must not count feet down,
/// must not drive upside down, and must remain eligible for roll-over recovery.
#[test]
fn overturned_rays_do_not_count_as_grounded_against_wall_or_ceiling() {
    // Case A: upside down under a low ceiling.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let ceiling: Vec<Run> = (2415..2418)
        .flat_map(|y| (4020..4120).map(move |z| Run { x0: low[0] - 40, x1: low[0] + 400, y, z, kind: kind(crate::kinds::ASPHALT, OWN) }))
        .collect();
    bodies.ground.push(Edit::Runs(ceiling), false, None);
    let id = fleet(&mut bodies, "prius", low);
    let p = [low[0] as f32 + 22.0, 2409.5, low[2] as f32 + 9.0];
    assert!(bodies.place(id, p, about(0, std::f32::consts::PI)));
    run(&mut bodies, 1.0, id, [1.0, 0.0, 0.0]);
    let b = the(&bodies, id);
    let live = b.live.as_ref().unwrap();
    let speed = dot(b.vel, b.vel).sqrt();
    assert_eq!(live.on, 0, "upside down under ceiling must have 0 feet grounded, got {}", live.on);
    assert!(speed < 5.0, "upside down car must not drive along ceiling: speed={speed:.1}");

    // Case B: on its side right next to a vertical wall facing its wheels.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let wall_z = low[2] - 2;
    let wall: Vec<Run> = (2400..2430)
        .flat_map(|y| (wall_z - 3..wall_z).map(move |z| Run { x0: low[0] - 40, x1: low[0] + 200, y, z, kind: kind(BRICK, OWN) }))
        .collect();
    bodies.ground.push(Edit::Runs(wall), false, None);
    let id = fleet(&mut bodies, "prius", low);
    // Roll 90 deg about +x: local up -> +z, local down -> -z (into the wall).
    assert!(bodies.place(id, [low[0] as f32 + 22.0, 2409.0, wall_z as f32 + 8.0], about(0, std::f32::consts::FRAC_PI_2)));
    run(&mut bodies, 0.5, id, [0.0; 3]);
    assert_eq!(the(&bodies, id).live.as_ref().unwrap().on, 0, "car on its side beside a wall must have 0 feet grounded");
}

/// Item 2 (#333): brake + handbrake must stop at least as short as brake alone (including partial handbrake),
/// and light throttle with handbrake at standstill must not buzz forward/backward.
#[test]
fn brake_plus_handbrake_stops_no_worse_than_brake_and_does_not_buzz() {
    let stop_dist = |go: f32, hb: f32| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        // Accelerate to 100 km/h (277.78 cells/s).
        for _ in 0..600 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if the(&bodies, id).vel[0] >= 277.78 { break; }
        }
        let x0 = spot(&bodies, id)[0];
        for _ in 0..600 {
            bodies.drive(id, go, 0.0, hb, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if the(&bodies, id).vel[0] <= 1.0 { break; }
        }
        (spot(&bodies, id)[0] - x0) / 10.0
    };
    let d_brake = stop_dist(-1.0, 0.0);
    let d_both = stop_dist(-1.0, 1.0);
    let d_partial = stop_dist(-1.0, 0.1);
    eprintln!("Prius 100-0 stop: brake={d_brake:.2} m, brake+hb={d_both:.2} m, brake+0.1hb={d_partial:.2} m");
    assert!(d_both <= d_brake + 0.25, "brake+handbrake ({d_both:.2} m) must not stop worse than brake ({d_brake:.2} m)");
    assert!(d_partial <= d_brake + 0.25, "brake+0.1 handbrake ({d_partial:.2} m) must not stop worse than brake ({d_brake:.2} m)");

    // Standstill light throttle + handbrake must not buzz forward/backward across zero.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    let mut flips = 0usize;
    let mut prev_sign = 0i8;
    let mut max_abs_vx = 0.0f32;
    for _ in 0..120 {
        bodies.drive(id, 0.05, 0.0, 1.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let vx = the(&bodies, id).vel[0];
        max_abs_vx = max_abs_vx.max(vx.abs());
        let s = if vx > 1e-3 { 1 } else if vx < -1e-3 { -1 } else { 0 };
        if s != 0 && prev_sign != 0 && s != prev_sign { flips += 1; }
        if s != 0 { prev_sign = s; }
    }
    // The rear handbrake does not hold the front (steering) wheels, so light throttle on an AWD car creeps
    // (about 0.09 cells/s, 1 cm/s, at go 0.05): allowed, as long as it never flips across zero (#349 review).
    assert!(flips == 0 && max_abs_vx < 0.5, "light throttle + handbrake at standstill must not buzz: flips={flips}, max_vx={max_abs_vx:.4}");
}

/// Item 3 (#333 + #307): scooter and moped `upright` follows road slope instead of fighting springs,
/// and does not damp yaw rate while turning.
#[test]
fn upright_two_wheelers_follow_hills_and_keep_yaw_rate() {
    // Part A: hill alignment driving steadily up the 12.5% main street.
    for name in ["scooter", "moped"] {
        let mut bodies = Bodies::new();
        let id = fleet(&mut bodies, name, [3100, city::ground(3110, 4065) + 4, 4060]);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let mut pitch_sum = 0.0f32;
        let mut max_pressed_ratio = 0.0f32;
        for k in 0..120 {
            bodies.drive(id, 0.45, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if k >= 30 {
                let b = the(&bodies, id);
                let live = b.live.as_ref().unwrap();
                pitch_sum += turn(b.rot, FRONTS[0])[1];
                max_pressed_ratio = max_pressed_ratio.max(
                    live.feet.iter().map(|f| f.pressed / f.reach).fold(0.0f32, f32::max),
                );
            }
        }
        let mean_pitch = pitch_sum / 90.0;
        let x = spot(&bodies, id)[0] as i32;
        let z = spot(&bodies, id)[2] as i32;
        let road_slope = (city::ground(x + 20, z) - city::ground(x - 20, z)) as f32 / 40.0;
        eprintln!("{name} climbing {:.1}% hill: mean_pitch={mean_pitch:.4} vs slope={road_slope:.4}, max pressed/reach={max_pressed_ratio:.3}", road_slope * 100.0);
        assert!(
            mean_pitch > road_slope * 0.75,
            "{name} mean pitch ({mean_pitch:.4}) should match hill slope ({road_slope:.4}), not stay level"
        );
        assert!(
            max_pressed_ratio < 0.70,
            "{name} must not bottom out uphill/downhill axle over 1-cell risers (pressed/reach={max_pressed_ratio:.3})"
        );
    }

    // Part B: turning yaw rate on flat road is not damped by upright (compare upright=16 vs 4x stiffer upright=64
    // on the real 2-foot centerline scooter, since upright=0 cannot keep a single-track body vertical).
    let turn_yaw = |upright_override: Option<f32>| {
        let mut bodies = Bodies::new();
        let low = skidpad(&mut bodies);
        let id = fleet(&mut bodies, "scooter", low);
        if let Some(u) = upright_override {
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().upright = u;
        }
        run(&mut bodies, 1.0, id, [0.0; 3]);
        run(&mut bodies, 1.0, id, [0.6, 0.0, 0.0]);
        let mut yaw_sum = 0.0f32;
        for _ in 0..60 {
            bodies.drive(id, 0.6, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            yaw_sum += the(&bodies, id).spin[1].abs();
        }
        yaw_sum / 60.0
    };
    let yaw_normal = turn_yaw(None);
    let yaw_stiff = turn_yaw(Some(64.0));
    eprintln!("scooter turn yaw rate: upright=16 -> {yaw_normal:.3} rad/s vs upright=64 -> {yaw_stiff:.3} rad/s");
    assert!(
        yaw_normal > 0.8 && (yaw_stiff - yaw_normal).abs() < yaw_normal * 0.10,
        "upright must not damp scooter yaw rate: upright=16 -> {yaw_normal:.3} vs upright=64 -> {yaw_stiff:.3}"
    );
}

/// Item 4 (#333): counter-steer assist must read rear-axle slip (not COM slip) and ramp smoothly over speed,
/// so crossing 25 cells/s in an ordinary tight turn does not abruptly tighten the turn radius.
#[test]
fn counter_steer_reads_rear_axle_and_ramps_smoothly() {
    let steady_turn = |target_speed: f32| {
        let mut bodies = Bodies::new();
        let low = skidpad(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let mut sum_steer = 0.0f32;
        let mut sum_r = 0.0f32;
        let mut samples = 0usize;
        for k in 0..180 {
            let b = the(&bodies, id);
            let f = turn(b.rot, FRONTS[0]);
            let flat = unit([f[0], 0.0, f[2]]);
            let spd = dot(b.vel, flat);
            let go = ((target_speed - spd) * 0.04).clamp(-0.5, 1.0);
            bodies.drive(id, go, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if k >= 120 {
                let b = the(&bodies, id);
                let f = turn(b.rot, FRONTS[0]);
                let flat = unit([f[0], 0.0, f[2]]);
                let spd = dot(b.vel, flat);
                let wy = b.spin[1].abs();
                if wy > 0.05 {
                    sum_r += spd / wy;
                    samples += 1;
                }
                let live = b.live.as_ref().unwrap();
                sum_steer += live.vehicle().unwrap().steer_now;
            }
        }
        (sum_r / samples.max(1) as f32, sum_steer / 60.0)
    };
    let (r_below, _) = steady_turn(22.0);
    let (r_above, _) = steady_turn(28.0);
    eprintln!("tight turn radius: at 22 cells/s = {r_below:.1}, at 28 cells/s = {r_above:.1}");
    // Because steering falls off slightly with speed, radius at 28 cells/s must NOT abruptly shrink below 22 cells/s!
    assert!(
        r_above >= r_below * 0.96,
        "crossing 25 cells/s must not abruptly tighten turn radius via COM slip: {r_below:.1} -> {r_above:.1}"
    );
}

/// Item 5 (#333 + #307): landing a jump refills boost when holding boost AND when one wheel touches first;
/// time spent upside down on the roof does not earn a jump refill.
#[test]
fn jump_landing_refills_boost_through_hold_and_tilted_touchdown_not_upside_down() {
    // Case A: holding boost through landing still awards jump refill.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().boost_fuel = 0.50;
    bodies.kick(id, [0.0, 55.0, 0.0]);
    let mut min_fuel_air = 1.0f32;
    let mut max_jump_gain = 0.0f32;
    let mut prev_fuel = 0.50f32;
    for _ in 0..90 {
        bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        bodies.drive_aux(id, 1.0, 0.0, 0.0);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let fuel = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_fuel;
        let on = the(&bodies, id).live.as_ref().unwrap().on;
        if on == 0 { min_fuel_air = min_fuel_air.min(fuel); }
        if fuel > prev_fuel { max_jump_gain = max_jump_gain.max(fuel - prev_fuel); }
        prev_fuel = fuel;
    }
    assert!(max_jump_gain >= 0.10, "holding boost through landing must still refill boost: max step gain={max_jump_gain:.3}");

    // Case B: tilted landing (one wheel touches before the second) still awards jump refill.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 0.5, id, [0.0; 3]);
    // Place car high in air, tilted in pitch and roll so one corner lands first.
    let tilt = qmul(about(0, 0.22), about(2, -0.22));
    assert!(bodies.place(id, [low[0] as f32 + 120.0, low[1] as f32 + 38.0, low[2] as f32 + 9.0], tilt));
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().boost_fuel = 0.30;
    let mut saw_one_wheel = false;
    let mut max_gain = 0.0f32;
    let mut prev = 0.30f32;
    for _ in 0..120 {
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let live = the(&bodies, id).live.as_ref().unwrap();
        if live.on == 1 { saw_one_wheel = true; }
        if live.vehicle().unwrap().boost_fuel > prev { max_gain = max_gain.max(live.vehicle().unwrap().boost_fuel - prev); }
        prev = live.vehicle().unwrap().boost_fuel;
    }
    eprintln!("tilted landing: saw_one_wheel={saw_one_wheel}, max_gain={max_gain:.3}");
    assert!(saw_one_wheel, "the tilted landing must touch down on one wheel first, or it does not test that path");
    assert!(max_gain >= 0.10, "tilted landing touching one wheel first must still refill boost: gain={max_gain:.3}");

    // Case C: time spent upside down on the ground must not count as air time or award jump refill.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    assert!(bodies.place(id, [low[0] as f32 + 120.0, 2410.0, low[2] as f32 + 9.0], about(0, std::f32::consts::PI)));
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().boost_fuel = 0.30;
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let air_upside_down = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().air_time;
    assert!(air_upside_down < 0.05, "time upside down must not accumulate air_time: {air_upside_down:.3}");
}

/// Item 8 (#307): speed above `top` (after boost ends, or downhill on a 13% street) must bleed off back toward `top`.
#[test]
fn overspeed_above_top_bleeds_off_after_boost_and_downhill() {
    // Case A: after boost ends with throttle still held, Prius speed bleeds back down toward top (435).
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    // Start at boosted speed (530 cells/s) with throttle held and boost OFF.
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [530.0, 0.0, 0.0];
    run(&mut bodies, 5.0, id, [1.0, 0.0, 0.0]);
    let after = the(&bodies, id).vel[0];
    eprintln!("Prius overspeed bleed (530 -> {after:.1}, top=435)");
    assert!(after < 460.0, "overspeed above top must bleed off with throttle held: {after:.1} (top 435)");
    assert!(after > 425.0, "must not bleed below normal top speed: {after:.1}");

    // Case B: downhill on the 13% street with throttle held must reach a bounded terminal speed, not grow without limit.
    let mut bodies = Bodies::new();
    // Face downhill (-x) on the steep part of the main street (x = 3300 down toward 760).
    let id = fleet(&mut bodies, "scooter", [3300, city::ground(3300, 4065) + 4, 4060]);
    assert!(bodies.place(id, [3300.0, city::ground(3300, 4065) as f32 + 9.0, 4065.0], about(1, std::f32::consts::PI)));
    run(&mut bodies, 1.0, id, [0.0; 3]);
    run(&mut bodies, 10.0, id, [1.0, 0.0, 0.0]);
    let b = the(&bodies, id);
    let speed = dot(b.vel, turn(b.rot, FRONTS[0]));
    eprintln!("scooter downhill speed after 10 s: {speed:.1} cells/s (top 165)");
    // Main, without the overspeed drag, reached 211.7 here; with it the scooter settles near 180.
    assert!(speed < 195.0, "downhill speed must be bounded by overspeed drag: {speed:.1} (top 165)");
}

/// #349 review: light throttle moves every fleet vehicle from a standstill on the flat, forward and in reverse,
/// and more throttle never takes it less far, from a standstill or already rolling. (A standstill hold that
/// outweighed the drive below go ≈ 0.15 left a dead band: the Prius went 0 cells at go 0.04, 34.5 before.)
#[test]
fn light_throttle_moves_from_standstill_and_more_throttle_never_goes_less_far() {
    let goes = [0.02f32, 0.04, 0.08, 0.12, 0.16, 0.2, 0.3];
    for name in ["prius", "turbo", "scooter", "moped"] {
        for sign in [1.0f32, -1.0] {
            for start in [0.0f32, 3.0, 50.0] {
                let mut last = f32::MIN;
                for &go in &goes {
                    let mut bodies = Bodies::new();
                    let low = level(&mut bodies);
                    let id = fleet(&mut bodies, name, low);
                    run(&mut bodies, 1.0, id, [0.0; 3]);
                    bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [start * sign, 0.0, 0.0];
                    let x0 = spot(&bodies, id)[0];
                    run(&mut bodies, 2.0, id, [go * sign, 0.0, 0.0]);
                    let went = (spot(&bodies, id)[0] - x0) * sign;
                    eprintln!("{name} sign {sign} start {start} go {go}: {went:.1} cells");
                    if start == 0.0 && go >= 0.04 {
                        assert!(went > 2.0, "{name} at go {} from standstill must move: {went:.2} cells", go * sign);
                    }
                    assert!(went >= last - 0.5, "{name} at go {} from {start} cells/s went {went:.2}, less than {last:.2} at less throttle", go * sign);
                    last = went;
                }
            }
        }
    }
}

/// Part throttle on the flat cruises without closed-throttle engine braking biting below `v_demand`: a synced
/// `moped` (`power = 76`, `top = 265`) held at go 0.2, 0.35 or 0.5 for 25 s reaches within 8% of its analytical
/// unbraked cruise speed (well above the ~147 / 195 / 221 cells/s ceilings a broken `DEMAND_THROTTLE = 0.25`
/// knee imposes, #507 review).
#[test]
fn part_throttle_cruise_on_the_flat_is_not_braked_by_the_engine() {
    for (go, floor) in [(0.2f32, 180.0f32), (0.35, 222.0), (0.5, 240.0)] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "moped", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        run(&mut bodies, 25.0, id, [go, 0.0, 0.0]);
        let v = the(&bodies, id).vel;
        let speed = (v[0] * v[0] + v[2] * v[2]).sqrt();
        eprintln!("moped flat cruise at go {go} (25 s): {speed:.1} cells/s (floor {floor})");
        assert!(speed >= floor, "moped at go {go} cruises at {speed:.1} cells/s, under unbraked floor {floor}");
    }
}

/// #349 review, round 2: on the 13% street a car starts uphill at any throttle that beats the hill and never
/// rolls back below it, forward and in reverse (facing downhill), with no jump in distance as throttle grows;
/// and on the flat light throttle settles to a steady roll instead of chattering at a speed threshold.
#[test]
fn light_throttle_starts_uphill_without_a_band_and_rolls_steadily_on_the_flat() {
    let goes = [0.02f32, 0.04, 0.06, 0.08, 0.1, 0.12, 0.14, 0.15, 0.16, 0.2, 0.3];
    for name in ["prius", "turbo", "scooter", "moped"] {
        for sign in [1.0f32, -1.0] {
            let mut last = f32::MIN;
            let mut moved_at = None;
            for &go in &goes {
                let mut bodies = Bodies::new();
                let id = fleet(&mut bodies, name, [3300, city::ground(3321, 4064) + 4, 4055]);
                if sign < 0.0 {
                    // Facing downhill, reversing up it.
                    let p = spot(&bodies, id);
                    assert!(bodies.place(id, p, about(1, std::f32::consts::PI)));
                }
                run(&mut bodies, 1.5, id, [0.0; 3]);
                let x0 = spot(&bodies, id)[0];
                run(&mut bodies, 2.0, id, [go * sign, 0.0, 0.0]);
                // Uphill is +x either way: forward facing +x, or reversing while facing -x.
                let up = spot(&bodies, id)[0] - x0;
                eprintln!("{name} {} go {go}: {up:.1} cells uphill", if sign > 0.0 { "forward" } else { "reverse" });
                assert!(up > -1.0, "{name} at go {} rolled back down the hill: {up:.2} cells", go * sign);
                assert!(up >= last - 1.0, "{name} at go {} went {up:.2} cells uphill, less than {last:.2} at less throttle", go * sign);
                if moved_at.is_none() && up > 2.0 { moved_at = Some(go); }
                if let Some(first) = moved_at {
                    // Once throttle beats the hill, the next steps up in throttle add distance gradually: no cliff.
                    if go > first && last > 2.0 { assert!(up < last * 3.0 + 10.0, "{name} jumped from {last:.1} to {up:.1} cells at go {go}"); }
                }
                last = up;
            }
            assert!(moved_at.is_some_and(|g| g <= 0.15), "{name} {} must start uphill once throttle beats the 13% grade (<= 0.15): {moved_at:?}", if sign > 0.0 { "forward" } else { "reverse" });
        }
        // Flat, go 0.06 for 4 s: over the last 2 s the speed settles; it does not saw up and down.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, name, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        run(&mut bodies, 2.0, id, [0.06, 0.0, 0.0]);
        let (mut flips, mut prev_v, mut prev_dv) = (0usize, the(&bodies, id).vel[0], 0.0f32);
        for _ in 0..120 {
            run(&mut bodies, 1.0 / 60.0, id, [0.06, 0.0, 0.0]);
            let v = the(&bodies, id).vel[0];
            let dv = v - prev_v;
            if dv.abs() > 0.05 && prev_dv.abs() > 0.05 && dv.signum() != prev_dv.signum() { flips += 1; }
            if dv.abs() > 0.05 { prev_dv = dv; }
            prev_v = v;
        }
        eprintln!("{name} flat go 0.06: speed {prev_v:.2} cells/s, {flips} reversals of acceleration in 2 s");
        assert!(prev_v > 0.5 && flips <= 6, "{name} at go 0.06 must roll steadily: speed {prev_v:.2}, {flips} reversals");
    }
}

/// #307 longitudinal model guards: releasing throttle on a 13% downhill brings every fleet vehicle to a
/// complete stop and sleep (no walking-pace creep), and service braking from 100 km/h is monotonic in `-go`
/// (so light brake never stops less hard than coasting, nor harder than firmer brake).
#[test]
fn braking_is_monotonic_and_downhill_release_stops() {
    for name in ["prius", "turbo", "scooter", "moped"] {
        let mut bodies = Bodies::new();
        let id = fleet(&mut bodies, name, [3300, city::ground(3321, 4064) + 4, 4055]);
        let p = spot(&bodies, id);
        assert!(bodies.place(id, p, about(1, std::f32::consts::PI)));
        run(&mut bodies, 1.0, id, [0.0; 3]);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [-60.0, 0.0, 0.0];
        run(&mut bodies, 4.0, id, [0.0; 3]);
        let x4 = spot(&bodies, id)[0];
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let b = the(&bodies, id);
        let x5 = spot(&bodies, id)[0];
        let spd = dot(b.vel, turn(b.rot, FRONTS[0]));
        assert!(
            spd.abs() < 0.5 && (x5 - x4).abs() < 0.1 && b.asleep,
            "{name} released downhill on 13% grade must stop completely and sleep: v={spd:.2}, dx_last_s={:.3}, asleep={}",
            x5 - x4, b.asleep
        );
    }

    // Braking from 100 km/h (278 cells/s): more brake (`go` from 0.0 down to -1.0) must never lose less speed.
    let brakes = [0.0f32, -0.02, -0.05, -0.10, -0.20, -0.50, -1.00];
    let mut prev_drop = -1.0f32;
    for &go in &brakes {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.vel = [278.0, 0.0, 0.0];
            b.asleep = false;
        }
        run(&mut bodies, 0.5, id, [go, 0.0, 0.0]);
        let drop = 278.0 - the(&bodies, id).vel[0];
        assert!(
            drop >= prev_drop - 0.5,
            "prius brake drop at go={go} ({drop:.2}) must not be weaker than previous ({prev_drop:.2})"
        );
        prev_drop = drop;
    }
}

/// #307 design choice: closed-throttle lift-off engine braking is moderate (~0.3 g) and independent of
/// engine `power` (replacing the old `0.6 * power` coast drag that braked at 0.69–0.86 g).
#[test]
fn liftoff_engine_braking_is_moderate_and_independent_of_power() {
    let mut decels = [0.0f32; 2];
    for (idx, name) in ["prius", "turbo"].iter().enumerate() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, name, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.vel = [278.0, 0.0, 0.0];
            b.asleep = false;
        }
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let v1 = the(&bodies, id).vel[0];
        let decel = 278.0 - v1;
        decels[idx] = decel;
        assert!(
            (15.0..=45.0).contains(&decel),
            "{name} lift-off deceleration from 100 km/h must be moderate (15..45 cells/s^2), got {decel:.2}"
        );
    }
    assert!(
        (decels[1] - decels[0]).abs() < 4.0,
        "turbo ({:.2}) and prius ({:.2}) lift-off deceleration must not scale with engine power",
        decels[1], decels[0]
    );
}

/// #307 chain risk: power-oversteer rear lateral grip cut applies only to driven rear wheels (`!steers && drives`),
/// never to undriven rear wheels on a front-wheel-drive car.
#[test]
fn power_oversteer_cut_only_affects_driven_rear_wheels_with_tc_off() {
    let step_corner = |rear_drives: bool, tc: bool| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "turbo", low);
        {
            let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
            // Zero drive power so longitudinal thrust is identical; isolate the rear lateral grip cap.
            live.power = 0.0;
            live.vehicle_mut().unwrap().tc_enabled = tc;
            for f in &mut live.feet {
                f.drives = if f.steers { !rear_drives } else { rear_drives };
            }
        }
        run(&mut bodies, 1.0, id, [0.0; 3]);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.vel = [220.0, 0.0, 120.0];
            b.spin = [0.0; 3];
            b.asleep = false;
            b.live.as_mut().unwrap().vehicle_mut().unwrap().steer_now = 0.9;
        }
        run(&mut bodies, 0.1, id, [1.0, 1.0, 0.0]);
        let b = the(&bodies, id);
        (b.vel[2], b.spin[1])
    };
    let (fwd_lat, fwd_yaw) = step_corner(false, false);
    let (rwd_lat, rwd_yaw) = step_corner(true, false);
    let (fwd_tc, _) = step_corner(false, true);
    let (rwd_tc, _) = step_corner(true, true);
    assert!((rwd_tc - fwd_tc).abs() < 0.01, "TC must leave the rear grip budget intact at zero torque");
    assert!(
        rwd_lat > fwd_lat + 0.8,
        "driven rear wheels must slide more under power-oversteer than undriven FWD rears: rwd_lat={rwd_lat:.3} vs fwd_lat={fwd_lat:.3} (yaw rwd={rwd_yaw:.4} fwd={fwd_yaw:.4})"
    );
}

/// #307 review item 1: when boost ends above `top` with wide-open throttle (`go = 1.0`), closed-throttle engine
/// braking must be zero so only the overspeed bleed acts (at most main's 49.3 / 61.2 cells/s^2 at 1.22*top,
/// much gentler than lifting off the throttle).
#[test]
fn post_boost_wide_open_throttle_bleeds_smoothly_without_engine_brake_slam() {
    for (name, top, main_decel) in [("prius", 435.0f32, 49.31f32), ("turbo", 540.0f32, 61.22f32)] {
        let decel_at = |go: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, name, low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let v0 = 1.22 * top;
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.vel = [v0, 0.0, 0.0];
                b.asleep = false;
            }
            run(&mut bodies, 0.25, id, [go, 0.0, 0.0]);
            (v0 - the(&bodies, id).vel[0]) / 0.25
        };
        let wot = decel_at(1.0);
        let liftoff = decel_at(0.0);
        assert!(
            wot <= main_decel + 0.5,
            "{name} post-boost WOT decel at 1.22*top ({wot:.2}) must not exceed main ({main_decel:.2})"
        );
        assert!(
            liftoff > wot + 20.0,
            "{name} lifting off at 1.22*top ({liftoff:.2}) must brake noticeably harder than WOT ({wot:.2})"
        );
    }
}

/// #307 review item 2: nitrous boost delivers arcade rear jet thrust for traction-limited RWD vehicles
/// (`sportsCoupe`, `moped`) and keeps AWD (`prius`, `turbo`) gains within 20% of main, without inflating tyre
/// `mu * N` grip (boost acceleration delta on a grip-limited chassis is independent of tyre `grip`).
#[test]
fn boost_delivers_arcade_jet_thrust_without_inflating_tyre_grip() {
    let spawn_coupe = |bodies: &mut Bodies, low: [i32; 3]| {
        let size = [45usize, 13, 20];
        let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
        for y in 0..2 {
            for z in 0..size[2] {
                for x in 0..size[0] {
                    cells[x + size[0] * (z + size[2] * y)] = 0;
                }
            }
        }
        let id = bodies.spawn(cells, size, low, false);
        let mut n = vec![0.0, 1.24, 142.0, 590.0, 0.62, 0.0, 0.0, 0.0, 0.0, 0.0, 420.0];
        for (x, z, front) in [(9.5, 1.0, false), (9.5, 19.0, false), (35.5, 1.0, true), (35.5, 19.0, true)] {
            n.extend([x, 3.0, z, 5.5, front as u32 as f32, (!front) as u32 as f32]);
        }
        assert!(bodies.motor(id, &n));
        id
    };
    for (name, secs, expected_gain) in [
        ("coupe", 3.0f32, 64.0f32),
        ("prius", 3.0, 47.0),
        ("turbo", 3.0, 62.0),
        ("moped", 1.0, 12.7),
    ] {
        let mut res = [0.0f32; 2];
        for (bi, use_boost) in [false, true].iter().enumerate() {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = if name == "coupe" { spawn_coupe(&mut bodies, low) } else { fleet(&mut bodies, name, low) };
            run(&mut bodies, 1.0, id, [0.0; 3]);
            for _ in 0..(secs * 60.0) as usize {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.drive_aux(id, if *use_boost { 1.0 } else { 0.0 }, 0.0, 0.0);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            res[bi] = the(&bodies, id).vel[0];
        }
        let gain = res[1] - res[0];
        eprintln!("{name} {secs:.0}s boost gain: {gain:+.1} (dry={:.1}, boost={:.1}, expected={expected_gain:+.1})", res[0], res[1]);
        assert!(
            gain >= expected_gain * 0.80 && gain <= expected_gain * 1.20,
            "{name} {secs:.0}s boost gain ({gain:+.1}, dry={:.1} boost={:.1}) must stay within 20% of expected ({expected_gain:+.1})",
            res[0], res[1]
        );
    }

    // Grip-limited chassis at two different tyre grips: arcade jet thrust adds the same delta regardless of
    // `grip`, proving nitrous does not multiply tyre `mu * N` (main doubled the delta from +8.3 to +16.5).
    let boost_delta = |grip: f32| {
        let accel = |use_boost: bool| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            {
                let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
                live.grip = grip;
                live.power = 300.0;
                live.top = 500.0;
                live.vehicle_mut().unwrap().boost_fuel = 1.0;
                for f in &mut live.feet {
                    f.drives = true;
                }
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.vel = [20.0, 0.0, 0.0];
                b.asleep = false;
            }
            for _ in 0..12 {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.drive_aux(id, if use_boost { 1.0 } else { 0.0 }, f32::NAN, f32::NAN);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            (the(&bodies, id).vel[0] - 20.0) / 0.2
        };
        accel(true) - accel(false)
    };
    let d_low = boost_delta(0.35);
    let d_high = boost_delta(0.70);
    assert!(
        (d_high - d_low).abs() < 2.0,
        "boost acceleration delta on grip-limited tyres must be grip-independent jet thrust, not a mu*N multiplier: grip=0.35 -> +{d_low:.2}, grip=0.70 -> +{d_high:.2}"
    );
}

/// #333 counter-steer: with the rear sliding out at speed and no steering held, the assist turns the front
/// wheels (into the slide), and the handbrake fades it out. Without the assist `steer_rad` stays 0.
#[test]
fn counter_steer_fires_when_the_rear_slides_and_fades_with_the_handbrake() {
    let slide = |slides: bool, aside: f32, handbrake: Option<f32>, impact_cool: f32| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
            let live = b.live.as_mut().unwrap();
            live.impact_cool = impact_cool;
            live.heard = HOLD;
            b.vel = [120.0, 0.0, aside];
            b.spin = [0.0, 0.0, 0.0];
        }
        assert!(bodies.slides(id, slides));
        if let Some(hb) = handbrake {
            bodies.drive(id, 0.0, 0.0, hb, false, false);
        }
        bodies.out.clear();
        bodies.advance(1.0 / 120.0);
        the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().steer_rad
    };
    for slides in [false, true] {
        let free = slide(slides, 40.0, Some(0.0), 0.0);
        let struck = slide(slides, 40.0, Some(0.0), 0.35);
        let expired = slide(slides, 40.0, None, 0.0);
        assert!(expired.abs() < 1e-5, "counter-steer must stop when drive input expires: {expired:.3} rad");
        assert!(struck.abs() < 1e-5, "counter-steer must leave collision rebound alone: {struck:.3} rad");
        assert!(free.abs() > 0.03, "the rear sliding at speed must bring counter-steer: {free:.3} rad");
        // 9 degrees aside the handbrake may have its slide. 18 degrees with the wheel centred is past what a held slide
        // allows (#2017), so there the front wheels catch it, handbrake or not.
        let (near, held) = (slide(slides, 19.0, Some(1.0), 0.0), slide(slides, 40.0, Some(1.0), 0.0));
        eprintln!("counter-steer, slides {slides}: {free:.3} rad, with the handbrake {near:.3} rad near, {held:.3} rad wide");
        assert!(near.abs() < free.abs() * 0.2, "the handbrake fades counter-steer: {near:.3} against {free:.3} rad");
        assert!(if slides { held.abs() > 0.03 } else { held.abs() < free.abs() * 0.2 }, "past what it allows, only a held slide is caught: {held:.3} rad");
    }
}

/// A held slide (#2017) goes on while the driver steers into it on the throttle. A blow ends it: what the crash does to
/// the car is the crash's, and no rear grip is taken for a slide meanwhile.
#[test]
fn a_blow_ends_a_held_slide() {
    let drift_after = |impact_cool: f32| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
            b.vel = [200.0, 0.0, -60.0];
            let live = b.live.as_mut().unwrap();
            live.impact_cool = impact_cool;
            let veh = live.vehicle_mut().unwrap();
            (veh.drift, veh.drift_way) = (1.0, 1.0);
        }
        bodies.drive(id, 1.0, 1.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 120.0);
        the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().drift
    };
    let (kept, struck) = (drift_after(0.0), drift_after(0.35));
    assert!(kept > 0.9, "steered into and on the throttle, the slide goes on: {kept:.2}");
    assert!(struck == 0.0, "a blow ends it: {struck:.2}");
}

/// Begun with the handbrake and driven into a wall, a slide is over, and the driver still steering on the throttle does
/// not bring it back: only the handbrake does. Nor does it outlive the Race Tuner's switch.
#[test]
fn a_slide_into_a_wall_is_over_until_the_handbrake_begins_another() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let wall_x = low[0] + 110;
    let wall: Vec<Run> = (2400..2425).flat_map(|y| (low[2] - 80..low[2] + 100).map(move |z| Run {
        x0: wall_x, x1: wall_x + 5, y, z, kind: kind(STEEL, OWN),
    })).collect();
    bodies.ground.push(Edit::Runs(wall), false, None);
    {
        // (Set rolling. A kick is a blow, and nothing is begun in one.)
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.rouse();
        b.vel = [140.0, 0.0, 0.0];
    }
    let drift = |bodies: &Bodies| the(bodies, id).live.as_ref().unwrap().vehicle().unwrap().drift;
    let (mut before, mut met, mut after) = (0.0f32, None, 0.0f32);
    for i in 0..240 {
        bodies.drive(id, 1.0, 0.6, if i < 24 { 1.0 } else { 0.0 }, false, false);
        bodies.out.clear();
        bodies.advance(STEP);
        if met.is_none() && the(&bodies, id).live.as_ref().unwrap().impact_cool > 0.0 {
            met = Some(i);
        }
        match met {
            None => before = before.max(drift(&bodies)),
            Some(m) if i > m => after = after.max(drift(&bodies)),
            _ => {}
        }
    }
    eprintln!("a slide held at {before:.2} met the wall at step {met:?}, and held {after:.2} after it");
    assert!(before > 0.5, "the handbrake began it: {before:.2}");
    assert!(met.is_some_and(|m| m >= 24), "it met the wall with the handbrake off: {met:?}");
    assert!(after == 0.0, "it stays over: {after:.2}");

    bodies.living(id).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().drift = 1.0;
    assert!(bodies.slides(id, true) && drift(&bodies) == 1.0, "told what it is already, nothing changes");
    assert!(bodies.slides(id, false) && drift(&bodies) == 0.0, "switched over, the old slide's hold is gone");
}

/// What a meeting took of each side, which way it was pushed, and whether it was a blow of its own (#2017): a car into a
/// wall loses what it is told it lost and the bounce after it is marked, and of two cars alike each takes the same.
#[test]
fn a_meeting_tells_what_it_took_of_each_side_and_which_way() {
    let drive_into = |other: bool| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        let parked = other.then(|| fleet(&mut bodies, "prius", [low[0] + 90, low[1], low[2]]));
        run(&mut bodies, 1.0, id, [0.0; 3]);
        if !other {
            let wall_x = low[0] + 90;
            let wall: Vec<Run> = (2400..2425).flat_map(|y| (low[2] - 80..low[2] + 100).map(move |z| Run {
                x0: wall_x, x1: wall_x + 5, y, z, kind: kind(STEEL, OWN),
            })).collect();
            bodies.ground.push(Edit::Runs(wall), false, None);
        }
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.rouse();
        b.vel = [140.0, 0.0, 0.0];
        let mut told = Vec::new();
        for i in 0..120 {
            let before = the(&bodies, id).vel;
            bodies.out.clear();
            bodies.advance(STEP);
            let after = the(&bodies, id).vel;
            for s in records(&bodies.out, STRUCK).iter().filter(|s| (s[0] == id || s[1] == id) && s[9] & STRUCK_ROAD_LOAD == 0) {
                let side = usize::from(s[0] != id);
                let sign = if side == 0 { 1.0 } else { -1.0 };
                let way = scale([s[12], s[13], s[14]].map(f32::from_bits), sign);
                told.push((i, f32::from_bits(s[10 + side]), f32::from_bits(s[11 - side]), way, s[9] & STRUCK_AGAIN[side] != 0, dot(sub(after, before), way)));
            }
        }
        (told, parked.is_some())
    };
    for other in [false, true] {
        let (told, _) = drive_into(other);
        let first = told.first().expect("it met something");
        eprintln!("{}: {told:.1?}", if other { "a car alike" } else { "a wall" });
        assert!(first.3[0] < -0.95 && (dot(first.3, first.3) - 1.0).abs() < 1e-3, "pushed straight back: {:?}", first.3);
        assert!(!first.4, "the first is a blow of its own");
        for (i, took, theirs, way, _, changed) in &told {
            assert!(*took >= 0.0 && *took <= changed.max(0.0) + 2.0, "step {i}: told {took:.1}, and its speed changed by {changed:.1} along {way:?}");
            assert!(if other { (took - theirs).abs() < 0.15 * took.max(20.0) } else { *theirs == 0.0 }, "step {i}: {took:.1} and {theirs:.1}");
        }
        // What comes of it after is the same crash.
        assert!(told[1..].iter().all(|t| t.4 || t.0 > first.0 + 60), "one blow: {told:.1?}");
    }
}

/// A car someone drives tells of its body rubbing along a wall in every answer while it does, and of nothing on the open
/// road. One that nobody drives tells nothing, and one put down elsewhere has nothing left to tell (#2017).
#[test]
fn a_body_that_rubs_along_a_wall_is_told_while_it_does() {
    let drive_by = |wall: bool, driven: bool| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        if !driven {
            bodies.living(id).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().driven = false;
        }
        if wall {
            let side = low[2] + 18 + 2;
            let cells: Vec<Run> = (2400..2425).flat_map(|y| (side..side + 5).map(move |z| Run {
                x0: low[0] - 60, x1: low[0] + 900, y, z, kind: kind(STEEL, OWN),
            })).collect();
            bodies.ground.push(Edit::Runs(cells), false, None);
        }
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.rouse();
        b.vel = [150.0, 0.0, 25.0];
        let mut told = Vec::new();
        for i in 0..60 {
            if driven { bodies.drive(id, 0.6, 0.25, 0.0, false, false); }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let found = records(&bodies.out, SCRAPE);
            assert!(found.len() <= 1 && found.iter().all(|r| r.len() == SCRAPE_WORDS && r[0] == id));
            told.extend(found.iter().map(|r| (i, f32::from_bits(r[4]), f32::from_bits(r[5]), material(r[6] as Kind))));
        }
        (bodies, id, low, told)
    };
    let (mut bodies, id, low, told) = drive_by(true, true);
    eprintln!("rubbing along steel: {} answers of 60, {:.0?}", told.len(), &told[..told.len().min(6)]);
    assert!(told.len() >= 20, "told while it rubs: {} answers", told.len());
    assert!(told.iter().all(|&(_, slid, drag, on)| (RUBS_FROM..200.0).contains(&slid) && drag > 0.0 && on == STEEL), "{told:.0?}");
    bodies.living(id).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().rub = Rub { at: [0.0; 3], slid: 90.0, drag: 9.0, kind: 1 };
    bodies.place(id, [low[0] as f32 + 2000.0, 2404.0, low[2] as f32], [0.0, 0.0, 0.0, 1.0]);
    bodies.out.clear();
    bodies.advance(1.0 / 60.0);
    assert!(records(&bodies.out, SCRAPE).is_empty(), "put down elsewhere, it has nothing left to tell");
    assert!(drive_by(false, true).3.is_empty(), "nothing on the open road");
    assert!(drive_by(true, false).3.is_empty(), "nothing of a car that nobody drives");
}

/// The cars that `out` tells a scrape of, each with its own seven words.
fn scrapes(out: &[u32]) -> Vec<Vec<u32>> {
    records(out, SCRAPE).iter().flat_map(|r| r.chunks(SCRAPE_WORDS).map(<[u32]>::to_vec).collect::<Vec<_>>()).collect()
}

/// What a car tells of its body rubbing while it goes `for_` frames on from where it is, as someone drives it or not:
/// how fast it slid, the drag and the kind, for each answer that tells one.
fn rubbed(bodies: &mut Bodies, id: u32, for_: usize, orders: Option<[f32; 3]>) -> Vec<(usize, f32, f32, Kind)> {
    let mut told = Vec::new();
    for i in 0..for_ {
        if let Some([go, turn, rise]) = orders { bodies.drive(id, go, turn, rise, false, false); }
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        told.extend(scrapes(&bodies.out).iter().filter(|r| r[0] == id).map(|r| (i, f32::from_bits(r[4]), f32::from_bits(r[5]), r[6] as Kind)));
    }
    told
}

/// What a car stands on, drives over or knocks aside is no scrape: a landing that takes its belly to the road, a kerb
/// crossed or run along, something loose. On its roof, its side or its nose it does scrape along the road (#2017).
#[test]
fn a_landing_a_kerb_and_a_loose_thing_are_no_scrape() {
    let going = |fall: f32, vel: V, boxes: &[([i32; 2], [i32; 2], [i32; 2])], rot: Q, up: f32| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let cells: Vec<Run> = boxes.iter().flat_map(|&(x, y, z)| (y[0]..y[1]).flat_map(move |y| (z[0]..z[1]).map(move |z| Run {
            x0: low[0] + x[0], x1: low[0] + x[1], y: 2400 + y, z: low[2] + z, kind: kind(STEEL, OWN),
        }))).collect();
        if !cells.is_empty() { bodies.ground.push(Edit::Runs(cells), false, None); }
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.rouse();
        b.pos[1] += up;
        (b.vel, b.rot) = ([vel[0], vel[1] - fall, vel[2]], rot);
        let told = rubbed(&mut bodies, id, 60, Some([0.3, 0.0, 0.0]));
        (told, bodies.list.iter().find(|b| b.id == id).unwrap().live.as_ref().unwrap().wrecked)
    };
    const UP: Q = [0.0, 0.0, 0.0, 1.0];
    let (flat, _) = going(110.0, [150.0, 0.0, 0.0], &[], UP, 8.0);
    assert!(flat.is_empty(), "a hard flat landing: {flat:.0?}");
    for speed in [40.0, 80.0, 150.0] {
        let (over, _) = going(0.0, [speed, 0.0, 0.0], &[([60, 300], [0, 2], [-200, 200])], UP, 0.0);
        assert!(over.is_empty(), "over a kerb at {speed}: {over:.0?}");
        let (along, _) = going(0.0, [speed, 0.0, 12.0], &[([-60, 900], [0, 2], [20, 60])], UP, 0.0);
        assert!(along.is_empty(), "along a kerb at {speed}: {along:.0?}");
    }
    let half = std::f32::consts::FRAC_1_SQRT_2;
    let (roof, _) = going(0.0, [150.0, 0.0, 0.0], &[], [1.0, 0.0, 0.0, 0.0], 3.0);
    let (side, _) = going(0.0, [150.0, 0.0, 0.0], &[], [half, 0.0, 0.0, half], 6.0);
    let dive = 1.2f32;
    let (nose, _) = going(0.0, [60.0, 0.0, 0.0], &[], [0.0, 0.0, -(dive * 0.5).sin(), (dive * 0.5).cos()], 20.0);
    assert!(roof.len() > 10 && side.len() > 10, "on its roof {} answers, on its side {}", roof.len(), side.len());
    assert!(!nose.is_empty(), "on its nose");

    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let ball = bodies.next;
    bodies.next += 1;
    bodies.list.push(Body::new(ball, vec![kind(STEEL, OWN); 512], [8, 8, 8], [low[0] + 40, 2400, low[2] + 17]).seat(bodies.origin));
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [150.0, 0.0, 0.0];
    let was = spot(&bodies, ball);
    let loose = rubbed(&mut bodies, id, 60, Some([0.3, 0.0, 0.0]));
    let moved = sub(spot(&bodies, ball), was);
    assert!(dot(moved, moved) > 25.0, "it met the block");
    assert!(loose.is_empty(), "past a loose block: {loose:.0?}");
}

/// A wreck tells no scrape, nor does a car that nobody has steered for a second. What it rubs on is the stuff at the
/// touch, told without making any of the world. Between two cars it tells of both (#2017).
#[test]
fn a_scrape_is_the_drivers_and_is_told_whole() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let side = low[2] + 18 + 2;
    let wall: Vec<Run> = (2400..2425).flat_map(|y| (side..side + 5).map(move |z| Run {
        x0: low[0] - 60, x1: low[0] + 3000, y, z, kind: kind(BRICK, OWN),
    })).collect();
    bodies.ground.push(Edit::Runs(wall), false, None);
    let push = |bodies: &mut Bodies| {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.rouse();
        b.vel = [150.0, 0.0, 25.0];
    };
    // Eased on to it, with no blow (a blow does make the sector that it asks about, and so does a car that goes fast
    // enough to plough). Told or not, the same of the world is made.
    let ease = |bodies: &mut Bodies, driven: bool| {
        let (mut told, mut blows) = (Vec::new(), 0);
        push(bodies);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [30.0, 0.0, 6.0];
        for _ in 0..60 {
            bodies.drive(id, 0.1, 0.1, 0.0, false, false);
            bodies.living(id).unwrap().live.as_mut().unwrap().vehicle_mut().unwrap().driven = driven;
            told.extend(rubbed(bodies, id, 1, None));
            blows += records(&bodies.out, STRUCK).len();
        }
        (told, blows, bodies.ground.kept.len())
    };
    let (untold, blows, made) = ease(&mut bodies, false);
    assert_eq!((untold.len(), blows), (0, 0));
    let (told, blows, now) = ease(&mut bodies, true);
    assert!(told.len() > 10 && told.iter().all(|t| material(t.3) == BRICK), "{told:.0?}");
    assert_eq!((blows, now), (0, made), "asking what the wall is made of makes no sector of it");
    let quiet = {
        for _ in 0..6 { push(&mut bodies); rubbed(&mut bodies, id, 12, None); }
        push(&mut bodies);
        rubbed(&mut bodies, id, 20, None)
    };
    assert!(quiet.is_empty(), "nobody has steered it for a second: {quiet:.0?}");
    push(&mut bodies);
    assert!(!rubbed(&mut bodies, id, 20, Some([0.6, 0.25, 0.0])).is_empty(), "steered again, it tells again");
    bodies.living(id).unwrap().live.as_mut().unwrap().wrecked = true;
    push(&mut bodies);
    let wreck = rubbed(&mut bodies, id, 20, Some([0.6, 0.25, 0.0]));
    assert!(wreck.is_empty(), "a wreck: {wreck:.0?}");

    // Three cars abreast, held together, the middle one faster: it rubs on both, and tells what both take of it.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let ids = [0, 1, 2].map(|i| fleet(&mut bodies, "prius", [low[0], low[1], low[2] + i * 19]));
    run(&mut bodies, 1.0, ids[1], [0.0; 3]);
    let mut most = [0.0f32; 3];
    for _ in 0..40 {
        for (id, (go, in_)) in ids.into_iter().zip([(100.0, 12.0), (200.0, 0.0), (100.0, -12.0)]) {
            bodies.drive(id, 0.3, 0.0, 0.0, false, false);
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
            b.vel = [go, b.vel[1], in_];
        }
        bodies.out.clear();
        bodies.advance(STEP);
        let told = scrapes(&bodies.out);
        let of = ids.map(|id| told.iter().find(|r| r[0] == id).map_or(0.0, |r| f32::from_bits(r[5])));
        if of[0] > 5.0 && of[2] > 5.0 { most = of; break; }
    }
    assert!(most[0] > 5.0, "they rub on each other");
    assert!((most[1] - most[0] - most[2]).abs() < 0.02 * most[1], "the middle one tells of both: {most:.1?}");
}

/// A kart is so low that a wall touches it no higher than a kerb touches others. Along the wall it scrapes, and along the
/// kerb it does not (#2017).
#[test]
fn a_low_car_scrapes_along_a_wall_and_not_along_a_kerb() {
    let beside = |high: i32| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        // A floor pan one cell high as wide as its wheels, and a narrow seat on it no higher than that again.
        let size = [20, 2, 14];
        let mut cells = vec![0; size[0] * size[1] * size[2]];
        for y in 0..size[1] {
            for z in if y < 1 { 0..size[2] } else { 5..9 } {
                for x in if y < 1 { 0..size[0] } else { 6..14 } {
                    cells[x + size[0] * (z + size[2] * y)] = kind(STEEL, OWN);
                }
            }
        }
        let id = bodies.spawn(cells, size, [low[0], 2401, low[2]], false);
        let mut numbers = vec![0.0, 1.2, 80.0, 400.0, 0.6, 0.0, 0.0, 0.0, 0.0, 0.0, 400.0];
        for (x, z, front) in [(3.0, 1.0, 0.0), (3.0, 13.0, 0.0), (17.0, 1.0, 1.0), (17.0, 13.0, 1.0)] {
            numbers.extend([x, 1.5, z, 3.0, front, 1.0 - front]);
        }
        assert!(bodies.motor(id, &numbers));
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let side = low[2] + size[2] as i32 + 1;
        let runs = (2400..2400 + high).flat_map(|y| (side..side + 20).map(move |z| Run { x0: 0, x1: 3000, y, z, kind: kind(STEEL, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        let mut told = 0;
        for _ in 0..60 {
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
            b.vel = [50.0, b.vel[1], 14.0];
            told += rubbed(&mut bodies, id, 1, Some([0.0; 3])).len();
        }
        told
    };
    let (wall, kerb) = (beside(30), beside(2));
    eprintln!("told in {wall} of 60 frames along a wall, {kerb} along a kerb");
    assert!(wall > 40 && kerb == 0, "told in {wall} of 60 frames along a wall, and in {kerb} along a kerb");
}

/// Left and asleep, a car is nobody's, however long ago that was: no step counts it while all the world sleeps (#2017).
#[test]
fn a_car_left_to_sleep_tells_no_scrape_when_it_is_knocked() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    let runs = (2400..2430).flat_map(|y| (low[2] + 22..low[2] + 30).map(move |z| Run { x0: 0, x1: 3000, y, z, kind: kind(STEEL, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    run(&mut bodies, 4.0, id, [0.0; 3]);
    let b = the(&bodies, id);
    assert!(b.asleep, "it sleeps: {:?} {:?} quiet {} at {:?}", b.vel, b.spin, b.live.as_ref().unwrap().quiet, spot(&bodies, id));
    bodies.drive(id, 0.0, 0.0, 0.0, false, false);
    assert!(the(&bodies, id).asleep, "and the last word of who drove it does not wake it");
    let knock = |bodies: &mut Bodies| assert!(bodies.kick(id, [140.0, 0.0, 30.0]));
    knock(&mut bodies);
    let left = rubbed(&mut bodies, id, 40, None);
    assert!(left.is_empty(), "knocked along a wall with nobody in it: {left:.0?}");
    knock(&mut bodies);
    assert!(!rubbed(&mut bodies, id, 40, Some([0.0; 3])).is_empty(), "(with someone in it, it scrapes)");
    // Whoever gets in and goes is heard from the first step.
    run(&mut bodies, 12.0, id, [0.0; 3]);
    assert!(the(&bodies, id).asleep);
    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
    assert!(!the(&bodies, id).asleep && the(&bodies, id).live.as_ref().unwrap().heard == 0.0, "told to go, it wakes and goes");
}

/// The stuff of a house's wall that nobody has edited: the town's houses are known by the sector (#2017).
#[test]
fn a_wall_is_of_the_stuff_it_is_of() {
    let mut whole = Bodies::new();
    let mut panes = 0;
    for (x, y, z) in (160..224).step_by(2).flat_map(|x| (90..104).step_by(2).flat_map(move |y| (4930..4975).map(move |z| (x, y, z)))) {
        let k = whole.ground.kind(x, y, z);
        if k != 0 && y > city::ground(x, z) {
            panes += usize::from(material(k) == crate::kinds::GLASS);
            assert_eq!(super::surface::wall_kind_at(&mut whole.ground, [x, y, z]), k, "at {x} {y} {z}");
            if panes % 50 == 1 {
                // (Asked cold, with nothing made before.)
                assert_eq!(super::surface::wall_kind_at(&mut Bodies::new().ground, [x, y, z]), k, "at {x} {y} {z}, cold");
            }
        }
    }
    assert!(panes > 50, "there is glass there: {panes} cells");
}

/// A car told what it rubs on is told the stuff of the place, not what most of the other is made of (#2017). `in_` is how
/// many cells its side lies in from its hull.
#[test]
fn a_scrape_names_the_stuff_it_meets() {
    for in_ in [0, 2] {
        names_the_stuff(in_);
    }
}

fn names_the_stuff(in_: usize) {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let ids = [0, 1].map(|i| fleet(&mut bodies, "prius", [low[0], low[1], low[2] + i * 19]));
    run(&mut bodies, 1.0, ids[1], [0.0; 3]);
    // The side that each shows the other is of wood, and the rest of it what it was.
    for (id, face) in ids.into_iter().zip([usize::MAX, 0]) {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        for y in 0..b.size[1] {
            for x in 0..b.size[0] {
                // (Every row of it, the hollow cabin's too: a row of two thin sides left as it was is a side of steel.)
                let (far, solid) = (b.size[2] - 1, |z: &usize| b.cells[b.at(x, y, *z)] != 0);
                let side = if face == 0 { (0..=far).find(solid) } else { (0..=far).rev().find(solid).map(|z| far - z) };
                for d in 0..=in_ {
                    let Some(z) = side.map(|s| s + d).filter(|&z| z <= far) else { continue };
                    let i = b.at(x, y, if face == 0 { z } else { far - z });
                    b.cells[i] = if d < in_ { 0 } else { kind(WOOD, OWN) };
                }
            }
        }
        assert_ne!(material(b.stuff as Kind), WOOD, "most of it is something else");
    }
    let mut kinds = [None; 2];
    for _ in 0..40 {
        for (id, (go, in_)) in ids.into_iter().zip([(100.0, 12.0), (200.0, -12.0)]) {
            bodies.drive(id, 0.3, 0.0, 0.0, false, false);
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
            b.vel = [go, b.vel[1], in_];
        }
        bodies.out.clear();
        bodies.advance(STEP);
        for r in scrapes(&bodies.out) {
            kinds[usize::from(r[0] != ids[0])] = Some(material(r[6] as Kind));
        }
    }
    assert_eq!(kinds, [Some(WOOD); 2], "each tells what is at the touch, {in_} cells in");
}

/// A blow is felt for half a second, less and less. From the same thing the same way only a much harder one is new, and
/// from something else or another way half of it is enough (#2017). A car put back, put elsewhere or repaired feels none.
#[test]
fn a_blow_fades_and_one_from_something_else_is_new() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 0.5, id, [0.0; 3]);
    let i = bodies.list.iter().position(|b| b.id == id).unwrap();
    const CAR: u32 = 77;
    let (back, on) = ([-1.0, 0.0, 0.0], [100.0, 0.0, 0.0]);
    let afresh = |bodies: &mut Bodies| bodies.list[i].live.as_mut().unwrap().forget_blows();

    // One thing, one way.
    assert!(!bodies.feels(i, 55.0, CAR, back, on), "the first is new");
    bodies.solver_step += 2;
    assert!(bodies.feels(i, 90.0, CAR, back, on), "the next steps of it are the same crash, harder or not");
    bodies.solver_step += 30;
    assert!(bodies.feels(i, 60.0, CAR, back, on) && !bodies.feels(i, 200.0, CAR, back, on), "half of it is left after a quarter of a second");
    bodies.solver_step += 60;
    assert!(!bodies.feels(i, 1.0, CAR, back, on), "after half a second nothing is");

    // A car clipped, and the wall behind it; then the car again, and the wall.
    afresh(&mut bodies);
    assert!(!bodies.feels(i, 143.0, CAR, back, on));
    bodies.solver_step += 1;
    assert!(bodies.feels(i, 100.0, 0, back, on), "two things at one time are one crash");
    afresh(&mut bodies);
    assert!(!bodies.feels(i, 143.0, CAR, back, on));
    bodies.solver_step += 20;
    assert!(!bodies.feels(i, 139.0, 0, back, on), "the wall behind it is another");
    bodies.solver_step += 8;
    assert!(bodies.feels(i, 60.0, CAR, back, on) && bodies.feels(i, 60.0, 0, back, on), "held between the two it feels both");

    // The standing world is one thing, but two walls are not, and nor are the two sides of an alley.
    for (way, at, new) in [(back, [101.0, 0.0, 9.0], false), (back, [125.0, 0.0, 0.0], true), ([1.0, 0.0, 0.0], on, true), ([0.0, 0.0, 1.0], on, true)] {
        afresh(&mut bodies);
        assert!(!bodies.feels(i, 100.0, 0, back, on));
        bodies.solver_step += 20;
        assert_eq!(bodies.feels(i, 70.0, 0, way, at), !new, "pushed {way:?} at {at:?}");
    }

    let (pos, rot) = (bodies.list[i].pos, bodies.list[i].rot);
    let resets: [(&str, fn(&mut Bodies, u32, V, Q)); 3] = [
        ("put down elsewhere", |b, id, p, r| assert!(b.place(id, add(p, [0.0, 5.0, 0.0]), r))),
        ("put back where it was", |b, id, p, r| assert!(b.set_pose(id, p, r, [0.0; 3], [0.0; 3]))),
        ("repaired", |b, id, _, _| assert!(b.repair(id))),
    ];
    for (how, put) in resets {
        bodies.feels(i, 90.0, 0, back, on);
        assert!(bodies.feels(i, 5.0, 0, back, on));
        put(&mut bodies, id, pos, rot);
        assert!(!bodies.feels(i, 5.0, 0, back, on), "{how}, it starts afresh");
    }

    // Direct row of distinct real vehicles: second and third are felt past SPLIT_STEPS when above CHAIN_MIN,
    // while light taps stay suppressed.
    let car_a = car(&mut bodies, [low[0] + 70, low[1], low[2]]);
    let car_b = car(&mut bodies, [low[0] + 130, low[1], low[2]]);
    let car_c = car(&mut bodies, [low[0] + 190, low[1], low[2]]);
    let debris = bodies.spawn(vec![kind(WOOD, OWN); 8], [2, 2, 2], [low[0] + 240, low[1], low[2]], false);
    let ia = bodies.list.iter().position(|b| b.id == car_a).unwrap();
    let ib = bodies.list.iter().position(|b| b.id == car_b).unwrap();
    afresh(&mut bodies);
    assert!(!bodies.feels(i, 145.0, car_a, back, on), "first parked car is felt");
    bodies.solver_step += 20;
    assert!(bodies.feels(i, 10.0, car_b, back, on), "light tap below CHAIN_MIN stays quiet");
    // Fresh check against car_b at the next step (not shadowed by the light tap's same-step record).
    bodies.solver_step += SPLIT_STEPS;
    assert!(!bodies.feels(i, 38.0, car_b, back, on), "second parked car in a row is felt");
    bodies.solver_step += 16;
    assert!(!bodies.feels(i, 25.0, car_c, back, on), "third parked car in a row is felt");

    // Non-vehicle loose debris does not lower the suppression threshold to CHAIN_BLOW.
    afresh(&mut bodies);
    assert!(!bodies.feels(i, 145.0, car_a, back, on), "first parked car is felt");
    bodies.solver_step += 20;
    assert!(bodies.feels(i, 38.0, debris, back, on), "non-vehicle loose debris does not lower threshold to CHAIN_BLOW");

    // Nose-to-tail parked-row chain: player hits car A, car A hits car B, player slams back into checked car A;
    // car A hitting loose debris does NOT seed a chain transfer to the player.
    afresh(&mut bodies);
    bodies.list[ia].live.as_mut().unwrap().forget_blows();
    bodies.list[ib].live.as_mut().unwrap().forget_blows();
    assert!(!bodies.feels(i, 145.0, car_a, back, on), "player hits car A");
    assert!(!bodies.feels(ia, 145.0, id, [1.0, 0.0, 0.0], on), "car A feels player");
    bodies.solver_step += 10;
    assert!(!bodies.feels(ia, 65.0, debris, back, on), "car A hits loose debris");
    bodies.solver_step += 10;
    assert!(bodies.feels(i, 38.0, car_a, back, on), "loose debris hit by car A must not trigger chain feel on player");
    assert!(!bodies.feels(ia, 65.0, car_b, back, on), "car A hits car B");
    assert!(!bodies.feels(ib, 65.0, car_a, [1.0, 0.0, 0.0], on), "car B feels car A");
    bodies.solver_step += 10;
    assert!(!bodies.feels(i, 38.0, car_a, back, on), "player feels chain slam back into checked car A");
    bodies.solver_step += 4;
    assert!(bodies.feels(i, 25.0, car_a, back, on), "immediate follow-up settle against car A stays suppressed");
}

#[test]
fn parked_row_chain_feel_is_spawn_order_independent() {
    let run_row = |offsets: [i32; 3]| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let player = fleet(&mut bodies, "prius", low);
        for dx in offsets {
            let _ = fleet(&mut bodies, "prius", [low[0] + 150 + dx, low[1], low[2]]);
        }
        run(&mut bodies, 0.5, player, [0.0; 3]);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == player).unwrap();
            b.rouse();
            b.vel = [250.0, 0.0, 0.0];
        }
        let mut felt_steps = Vec::new();
        for step in 0..160 {
            bodies.drive(player, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            for s in records(&bodies.out, STRUCK).iter().filter(|s| (s[0] == player || s[1] == player) && s[9] & STRUCK_ROAD_LOAD == 0) {
                let side = usize::from(s[0] != player);
                if s[9] & STRUCK_AGAIN[side] == 0 {
                    felt_steps.push(step);
                }
            }
        }
        felt_steps
    };
    let forward = run_row([0, 64, 128]);
    let reversed = run_row([128, 64, 0]);
    assert!(forward.len() >= 2, "expected multiple felt chain jolts into 3 parked cars, got {forward:?}");
    assert_eq!(forward, reversed, "parked-row chain jolts must not depend on vehicle spawn order");
}

/// Item 10 (#307): roll-over recovery must not fire mid-tumble, and when lying on its side must roll away from
/// the side it lies on even when steering into that side.
#[test]
fn rollover_waits_for_tumble_to_settle_and_rolls_away_from_side() {
    // Case A: tumbling fast while grazing ground must NOT trigger recovery on steering.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    assert!(bodies.place(id, [low[0] as f32 + 120.0, 2408.5, low[2] as f32 + 9.0], about(0, std::f32::consts::FRAC_PI_2)));
    {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.spin = [4.0, 0.0, 0.0]; // tumbling at 4 rad/s!
        b.vel = [25.0, 0.0, 0.0];
        b.apart = 0.0;
    }
    // Hold steer left (-1.0) for 2 frames while tumbling: recovery must NOT engage (overturned stays 0, spin stays +).
    for _ in 0..2 {
        bodies.drive(id, 0.0, -1.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let b = the(&bodies, id);
    let live = b.live.as_ref().unwrap();
    assert!(live.vehicle().unwrap().overturned == 0.0 && b.spin[0] > 1.0, "mid-tumble must not fire roll-over recovery: overturned={}, spin={:?}", live.vehicle().unwrap().overturned, b.spin);

    // Case B: lying settled on its right side (body_up ~ +z), steering right (+1.0) must roll UPRIGHT (not onto roof!).
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    assert!(bodies.place(id, [low[0] as f32 + 120.0, 2410.0, low[2] as f32 + 9.0], about(0, std::f32::consts::FRAC_PI_2)));
    run(&mut bodies, 0.6, id, [0.0; 3]);
    let mut went_upside_down = false;
    let mut recovered_at = None;
    for step in 1..=240 {
        bodies.drive(id, 0.0, 1.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
        if up_y < -0.5 { went_upside_down = true; }
        if up_y > 0.85 && b.live.as_ref().unwrap().on >= 2 {
            recovered_at = Some(step as f32 / 60.0);
            break;
        }
    }
    eprintln!("right-side recovery with turn=+1: recovered_at={recovered_at:?}, went_upside_down={went_upside_down}");
    assert!(!went_upside_down, "lying on right side with turn=+1 must roll upright, not onto roof");
    assert!(recovered_at.is_some(), "car lying on its side must recover upright");
}

/// Latent #333 fixes: rolling jump preserves horizontal velocity, `surf_base` updates on vertical drop,
/// and `place()` preserves `boost_fuel`.
#[test]
fn latent_jump_surface_elevation_and_place_boost_fuel() {
    // 1. Jumping on a wheeled vehicle with jump > 0 keeps horizontal velocity.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().jump = 45.0;
    run(&mut bodies, 1.0, id, [0.0; 3]);
    run(&mut bodies, 1.5, id, [1.0, 0.0, 0.0]);
    let vx_before = the(&bodies, id).vel[0];
    assert!(vx_before > 80.0);
    // Hop with go = 0.0: must keep vx_before, not stop dead!
    bodies.drive(id, 0.0, 0.0, 0.0, false, true);
    bodies.advance(1.0 / 60.0);
    let b = the(&bodies, id);
    assert!(b.vel[0] > vx_before * 0.85 && b.vel[1] > 20.0, "rolling jump must preserve horizontal speed: before={vx_before:.1}, after={:?}", b.vel);

    // 2. Dropping vertically from elevated (> ground + 10) onto clear grass updates surf_base from live ground cells.
    let mut bodies = Bodies::new();
    let mut grass = None;
    'find: for dz in -600..600 {
        for dx in -600..600 {
            let (x, z) = (X + dx * 4, Z + dz * 4);
            let g0 = city::ground(x, z);
            let clear_grass = [(-20, -10), (20, -10), (-20, 10), (20, 10)].iter().all(|&(ox, oz)| {
                let (cx, cz) = (x + ox, z + oz);
                let g = city::ground(cx, cz);
                matches!(material(city::top(cx, cz)), GRASS | EARTH | SAND) && (g - g0).abs() <= 2 && !bodies.ground.solid(cx, g + 2, cz)
            });
            if clear_grass {
                grass = Some([x, g0, z]);
                break 'find;
            }
        }
    }
    let g = grass.expect("town has grass");
    let id = fleet(&mut bodies, "prius", [g[0], g[1] + 30, g[2]]);
    let centre = |v: i32| ((v >> 2) << 2) as f32 + 2.0;
    assert!(bodies.place(id, [centre(g[0]), g[1] as f32 + 30.0, centre(g[2])], [0.0, 0.0, 0.0, 1.0]));
    // Step once elevated -> airborne default 1.0.
    bodies.drive(id, 0.0, 0.0, 0.0, false, false);
    bodies.advance(1.0 / 60.0);
    assert!((the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().surf_base - 1.0).abs() < 0.01);
    // Drop vertically at the same (x, z) without calling place().
    {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.pos[1] = g[1] as f32 + b.com[1] + 2.0;
        b.vel = [0.0; 3];
        b.asleep = false;
    }
    bodies.drive(id, 0.0, 0.0, 0.0, false, false);
    bodies.advance(1.0 / 60.0);
    assert!((the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().surf_base - 0.64).abs() < 0.01, "dropping onto grass must sample live ground: surf_base={}", the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().surf_base);

    // 3. place() preserves boost_fuel instead of refilling it to 1.0, and forgets a roll-over in progress
    // (`overturned` latches once past 0.35 s; a car put down upright must not carry it).
    {
        let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
        live.vehicle_mut().unwrap().boost_fuel = 0.25;
        live.vehicle_mut().unwrap().overturned = 1.0;
    }
    let p = spot(&bodies, id);
    assert!(bodies.place(id, p, [0.0, 0.0, 0.0, 1.0]));
    let fuel = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_fuel;
    assert!((fuel - 0.25).abs() < 1e-4, "place() must preserve boost_fuel: got {fuel}");
    assert_eq!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().overturned, 0.0, "place() must clear a roll-over in progress");

    // 4. In drive_aux, NaN wetness clears any per-vehicle wetness override so the car follows core `rain_intensity`
    // (#307), while omitted `surface_grip` and `boost` keep what the core held.
    assert!(bodies.drive_aux(id, 0.0, 0.8, 1.2));
    assert!(bodies.drive_aux(id, 1.0, f32::NAN, f32::NAN));
    let live = the(&bodies, id).live.as_ref().unwrap();
    assert!(live.vehicle().unwrap().boost_ask && live.vehicle().unwrap().wetness == 0.0 && (live.vehicle().unwrap().surface_grip - 1.2).abs() < 1e-6, "NaN wetness clears override while surface_grip keeps its value: wet {} grip {}", live.vehicle().unwrap().wetness, live.vehicle().unwrap().surface_grip);
    // A NaN boost leaves the held boost as it was too.
    assert!(bodies.drive_aux(id, f32::NAN, f32::NAN, f32::NAN));
    assert!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_ask, "a NaN boost must not clear a held boost");
}

#[test]
fn live_record_separates_sideways_motion_from_forward_speed() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "k3", low);
    let car = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
    car.vel = [0.0, -8.0, 24.0];
    bodies.out.clear();
    bodies.tell_live();
    let rows = records(&bodies.out, LIVE);
    let row = rows.iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id).unwrap();
    assert_eq!(f32::from_bits(row[1]), 0.0);
    assert_ne!(row[7] & 64, 0);
    assert_eq!(f32::from_bits(row[9]), 24.0);
}

/// Item 6 (#333): core reports `steer_rad` in LIVE records for rolling vehicles (matching physics angle
/// across speeds and unclipped on a scooter's 0.68 rad limit) without disturbing non-rolling frame quaternions.
#[test]
fn live_record_reports_physics_steer_rad_for_rolling_vehicles() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "scooter", low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    // Steer full right at standstill for 1.5 s so progressive steer_now converges near 1.0.
    let mut out = Vec::new();
    for _ in 0..90 {
        bodies.drive(id, 0.0, 1.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        out = bodies.out.clone();
    }
    let live_rows = records(&out, LIVE);
    let row = live_rows.iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id).expect("LIVE row for scooter");
    let reported = f32::from_bits(row[8]);
    let physics = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().steer_rad;
    assert!((reported - physics).abs() < 1e-5, "LIVE word 8 must match physics steer_rad: {reported} vs {physics}");
    assert!(reported > 0.63 && reported <= 0.685, "scooter steering reaches ~0.68 rad unclipped: {reported:.3}");
}

/// #333: LIVE records distinguish a car resting upside down on its roof (`feet == 0`, `touches > 0`)
/// from a car genuinely airborne in a jump (`feet == 0`, `touches == 0`).
#[test]
fn live_record_distinguishes_roof_rest_from_jump_via_touches() {
    // Case A: car resting on its roof reports feet 0 and touches > 0.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    assert!(bodies.place(id, [low[0] as f32 + 120.0, low[1] as f32 + 10.0, low[2] as f32 + 9.0], about(0, std::f32::consts::PI)));
    let mut last_roof_live: Option<(u32, u32)> = None;
    for _ in 0..90 {
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let rows = records(&bodies.out, LIVE);
        if let Some(row) = rows.iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id) {
            let b = the(&bodies, id);
            if turn(b.rot, [0.0, 1.0, 0.0])[1] < -0.7 && b.vel[1].abs() < 5.0 {
                last_roof_live = Some((row[2], row[3]));
            }
        }
    }
    let (roof_feet, roof_touches) = last_roof_live.expect("LIVE row while resting upside down on roof");
    assert_eq!(roof_feet, 0, "overturned car on roof must report 0 feet, got {roof_feet}");
    assert!(roof_touches > 0, "overturned car resting on roof must report touches > 0, got {roof_touches}");

    // Case B: car launched into a jump reports feet 0 and touches 0 while airborne.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "prius", low);
    run(&mut bodies, 0.5, id, [0.0; 3]);
    bodies.kick(id, [0.0, 80.0, 0.0]);
    let mut saw_jump_live = false;
    for _ in 0..30 {
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let rows = records(&bodies.out, LIVE);
        if let Some(row) = rows.iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id) {
            if row[2] == 0 && row[3] == 0 {
                saw_jump_live = true;
                break;
            }
        }
    }
    assert!(saw_jump_live, "car launched in a jump must emit LIVE with feet == 0 and touches == 0");
}

/// #307 box 26: a narrow two-foot upright scooter must not diverge in the simultaneous lateral Jacobi solve
/// (small roll/yaw inertia `I^-1` with off-diagonal `I_xy`) when landing and accelerating straight on flat ground,
/// and a rear-driven two-wheeler must not trigger car power-oversteer spinouts in a full-lock turn.
#[test]
fn two_foot_narrow_scooter_stays_straight_and_stable() {
    // Asymmetric-in-XY narrow scooter shape (low rear deck + tall front stem, symmetric in Z around 3.5) with 2 centerline feet.
    let mut bodies = Bodies::new();
    let low = skidpad(&mut bodies);
    let size = [14usize, 13, 7];
    let mut cells = vec![0u16; size[0] * size[1] * size[2]];
    let at = |x: usize, y: usize, z: usize| x + size[0] * (z + size[2] * y);
    // Deck (y=1..2, x=2..11, z=2..5) + tall front stem & handlebars (y=2..11, x=9..12, z=3; y=10..12, x=9..10, z=1..6).
    for y in 1..3 {
        for z in 2..5 {
            for x in 2..11 {
                cells[at(x, y, z)] = kind(STEEL, OWN);
            }
        }
    }
    for y in 2..11 {
        cells[at(10, y, 3)] = kind(STEEL, OWN);
    }
    for z in 1..6 {
        cells[at(9, 11, z)] = kind(STEEL, OWN);
    }
    let id = bodies.spawn(cells, size, low, false);
    let numbers = [
        0.0, 0.88, 72.0, 165.0, 0.68, 0.0, 0.0, 16.0, 0.0, 0.0, 320.0,
        2.8, 2.2, 3.5, 4.5, 0.0, 1.0, // rear centerline foot (drives)
        11.2, 2.2, 3.5, 4.5, 1.0, 0.0, // front centerline foot (steers)
    ];
    assert!(bodies.motor(id, &numbers));
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let z0 = spot(&bodies, id)[2];
    run(&mut bodies, 4.0, id, [1.0, 0.0, 0.0]);
    let b = the(&bodies, id);
    let dz = (spot(&bodies, id)[2] - z0).abs();
    let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
    assert!(
        dz < 0.5 && up_y > 0.95 && b.vel[0] > 120.0,
        "narrow 2-foot scooter must accelerate straight without Jacobi lateral divergence: dz={dz:.3}, up_y={up_y:.4}, vx={:.1}",
        b.vel[0]
    );
    // Cornering at cruise speed must stay upright, grounded, and moving forward without spinning out.
    for _ in 0..120 {
        bodies.drive(id, 0.7, 0.25, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let b = the(&bodies, id);
    let fwd_spd = dot(b.vel, turn(b.rot, FRONTS[0]));
    let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
    assert!(
        up_y > 0.90 && fwd_spd > 80.0 && b.live.as_ref().unwrap().on == 2,
        "2-foot scooter turn at speed must stay upright and forward: up_y={up_y:.4}, fwd={fwd_spd:.1}, on={}",
        b.live.as_ref().unwrap().on
    );
}

/// #1705: a player figure spawned inside a solid PLASTER building (641 Vallejo St scenario,
/// `mat 9`, `solid: 200`, 6 m inside facade at `y = 284`) or engulfed when solid terrain/walls
/// materialize around it during low-FPS stalls (11-14 FPS, 150-300 ms frame gaps) must never
/// remain embedded across the recorder's `inside_solid` threshold (0.6 s).
#[test]
fn person_embedded_in_solid_plaster_escapes_cleanly() {
    use crate::kinds::PLASTER;

    let floor_y = 284;
    let build_street_and_building = |bodies: &mut Bodies, include_building: bool| {
        let mut boxes = vec![
            // Flat street + deep earth foundation around 641 Vallejo St (top surface at y = 284).
            BoxRun { x0: 1000, x1: 1320, y0: floor_y - 40, y1: floor_y, z0: 4000, z1: 4320, kind: kind(crate::kinds::ASPHALT, OWN) },
        ];
        if include_building {
            // Solid PLASTER building (mat 9): 12 m tall, facade at z = 4100 (street is z < 4100),
            // extending 16 m deep (+z = 4100..4260) and 20 m wide (x = 1060..1260).
            boxes.push(BoxRun {
                x0: 1060,
                x1: 1260,
                y0: floor_y,
                y1: floor_y + 120,
                z0: 4100,
                z1: 4260,
                kind: kind(PLASTER, OWN),
            });
        }
        bodies.ground.push(Edit::Boxes(boxes), false, None);
    };

    let chest_and_head_buried = |bodies: &mut Bodies, id: u32| -> (bool, bool, V) {
        let p = spot(bodies, id);
        let cx = p[0].floor() as i32;
        let cz = p[2].floor() as i32;
        let chest_y = p[1].floor() as i32;
        let head_y = (p[1] + 5.0).floor() as i32;
        let chest = bodies.ground.stops(cx, chest_y, cz);
        let head = bodies.ground.stops(cx, head_y, cz);
        (chest, head, p)
    };

    // Case 1: Figure spawned 6 m inside solid PLASTER building (exact 641 Vallejo St depth).
    let mut bodies = Bodies::new();
    build_street_and_building(&mut bodies, true);
    let id = person(&mut bodies, [1160, floor_y + 3, 4160], 45.0);
    // Step at low FPS (12 FPS + 250 ms stalls) while attempting to walk.
    let stall_dts = [1.0 / 12.0, 0.25, 1.0 / 14.0, 0.18, 1.0 / 11.0, 0.30];
    let mut buried_time = 0.0f32;
    for step_idx in 0..24 {
        let dt = stall_dts[step_idx % stall_dts.len()];
        bodies.walk(id, 0.5, 1.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(dt);
        let (chest, head, _) = chest_and_head_buried(&mut bodies, id);
        if chest && head {
            buried_time += bodies.last_dt;
        } else {
            buried_time = 0.0;
        }
        assert!(
            buried_time < 0.6,
            "Case 1 (embedded spawn): figure stayed buried in PLASTER for {buried_time:.2}s at {:?}",
            spot(&bodies, id)
        );
    }
    let (chest, head, p1) = chest_and_head_buried(&mut bodies, id);
    assert!(!(chest && head), "Case 1: figure must end outside solid PLASTER, got {p1:?}");
    assert!(p1[2] < 4100.0, "Case 1: 6 m from street facade should unstick horizontally onto the sidewalk, got {p1:?}");

    // Case 2: Player stands on flat ground y=284, then solid PLASTER building materializes around them
    // (late Bay tile load via world_regrow or retired walk-in interior) during 11-14 FPS stalls.
    let mut bodies = Bodies::new();
    build_street_and_building(&mut bodies, false);
    let id = person(&mut bodies, [1160, floor_y + 4, 4160], 45.0);
    for _ in 0..30 {
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 30.0);
    }
    // Now materialize the solid PLASTER building right over the standing player.
    let wall = Edit::Boxes(vec![BoxRun {
        x0: 1060,
        x1: 1260,
        y0: floor_y,
        y1: floor_y + 120,
        z0: 4100,
        z1: 4260,
        kind: kind(PLASTER, OWN),
    }]);
    bodies.stir_edit(&wall);
    bodies.ground.push(wall, false, None);
    let mut buried_time = 0.0f32;
    for step_idx in 0..24 {
        let dt = stall_dts[step_idx % stall_dts.len()];
        bodies.walk(id, 0.3, 1.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(dt);
        let (chest, head, _) = chest_and_head_buried(&mut bodies, id);
        if chest && head {
            buried_time += bodies.last_dt;
        } else {
            buried_time = 0.0;
        }
        assert!(
            buried_time < 0.6,
            "Case 2 (materialized wall): figure stayed buried in PLASTER for {buried_time:.2}s at {:?}",
            spot(&bodies, id)
        );
    }
    let (chest, head, p2) = chest_and_head_buried(&mut bodies, id);
    assert!(!(chest && head), "Case 2: figure must recover out of materialized PLASTER, got {p2:?}");

    // Case 3: Deeply buried > 12 m from every exterior wall — must escape upward onto the roof.
    let mut bodies = Bodies::new();
    bodies.ground.push(
        Edit::Boxes(vec![
            BoxRun { x0: 1000, x1: 1400, y0: floor_y - 6, y1: floor_y, z0: 4000, z1: 4400, kind: kind(crate::kinds::ASPHALT, OWN) },
            BoxRun { x0: 1020, x1: 1380, y0: floor_y, y1: floor_y + 110, z0: 4020, z1: 4380, kind: kind(PLASTER, OWN) },
        ]),
        false,
        None,
    );
    let id = person(&mut bodies, [1200, floor_y + 3, 4200], 45.0);
    for _ in 0..15 {
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 12.0);
    }
    let (chest, head, p3) = chest_and_head_buried(&mut bodies, id);
    assert!(!(chest && head) && p3[1] >= (floor_y + 110) as f32, "Case 3: deeply buried figure must escape onto the roof, got {p3:?}");

    // Case 4: Running/jumping into an angled PLASTER facade (nx = -0.161, nz = -0.987 like 641 Vallejo St)
    // at 11-14 FPS with 150-300 ms frame stalls must never embed the player.
    let mut bodies = Bodies::new();
    let mut runs = Vec::new();
    for z in 4040..4180 {
        runs.push(Run { x0: 1080, x1: 1240, y: floor_y - 1, z, kind: kind(crate::kinds::ASPHALT, OWN) });
    }
    // Angled facade matching 641 Vallejo St normal (-0.161, -0.987): z_wall(x) = 4100 - 0.163 * (x - 1160)
    for y in floor_y..floor_y + 40 {
        for x in 1080..1240 {
            let z_wall = 4100 - ((x - 1160) as f32 * 0.163).round() as i32;
            for z in z_wall..4170 {
                runs.push(Run { x0: x, x1: x + 1, y, z, kind: kind(PLASTER, OWN) });
            }
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);
    let id = person(&mut bodies, [1160, floor_y + 4, 4080], 45.0);
    for step_idx in 0..48 {
        let dt = stall_dts[step_idx % stall_dts.len()];
        // Walk & jump straight into the angled facade (+z, heading = pi/2)
        bodies.walk(id, std::f32::consts::FRAC_PI_2, 1.0, 0.0, 0.0, step_idx % 8 == 0);
        bodies.out.clear();
        bodies.advance(dt);
        let (chest, head, p4) = chest_and_head_buried(&mut bodies, id);
        assert!(!(chest && head), "Case 4 (angled facade at low FPS): embedded at step {step_idx}: {p4:?}");
    }

    // Case 5: Placing an existing walker inside a distant building (40 m away) must reset `last_safe`
    // and escape locally rather than teleporting 40 m back to its previous safe location (#1705).
    let mut bodies = Bodies::new();
    bodies.ground.push(
        Edit::Boxes(vec![
            BoxRun { x0: 950, x1: 1650, y0: floor_y - 6, y1: floor_y, z0: 4000, z1: 4200, kind: kind(crate::kinds::ASPHALT, OWN) },
            // Distant building 40 m (400 cells) east of spawn: x in 1480..1560
            BoxRun { x0: 1480, x1: 1560, y0: floor_y, y1: floor_y + 40, z0: 4060, z1: 4140, kind: kind(PLASTER, OWN) },
        ]),
        false,
        None,
    );
    let id = person(&mut bodies, [1100, floor_y + 4, 4100], 45.0);
    for _ in 0..12 {
        bodies.walk(id, 0.0, 0.5, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 30.0);
    }
    let old_x = spot(&bodies, id)[0];
    // Explicitly place walker inside the distant building 40 m east (`place` takes world coordinates).
    let com = the(&bodies, id).com;
    let target_pos = [1510.0 + com[0], (floor_y + 3) as f32 + com[1], 4100.0 + com[2]];
    assert!(bodies.place(id, target_pos, [0.0, 0.0, 0.0, 1.0]));
    for _ in 0..12 {
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 30.0);
    }
    let (chest, head, _) = chest_and_head_buried(&mut bodies, id);
    let p5 = spot(&bodies, id);
    assert!(!(chest && head), "Case 5: placed figure must escape the distant building, got {p5:?}");
    assert!(
        (p5[0] - 1510.0).abs() < 140.0 && (p5[0] - old_x).abs() > 250.0,
        "Case 5: placed figure must escape locally near x=1510, not teleport 40 m back to old_x={old_x:.1} (got {p5:?})"
    );
}

/// Regression test (#2975): walker emergency unstick must also recover when:
/// A. a sleeping figure becomes embedded inside solid PLASTER without a `stir_edit` wake;
/// B. the figure sits in the `[0.0, 0.1)` fractional-Y band where the flight recorder's
///    `floor(feet.y) + 10 / + 15` cells are both solid while `floor(b.pos[1] + 5.0)` is air;
/// C. the figure is deeply buried (> 12 m from facades) inside a tall (> 26 m) PLASTER building;
/// D. local `bodies.place` calls repeat every ~50 ms while the figure remains inside solid PLASTER.
#[test]
fn embedded_figure_unstick_covers_sleeping_boundary_tall_building_and_local_place() {
    use crate::kinds::{ASPHALT, OWN, PLASTER, kind};
    use crate::scratch::BoxRun;

    let floor_y = 284;
    let recorder_buried = |bodies: &mut Bodies, id: u32| -> (bool, bool, V) {
        let b = the(bodies, id);
        let p = bodies.place_of(b).map(|v| v as f32);
        // `person.ts`: LEG = 6 * 0.6 - 0.5 = 3.1; feet.y = pos.y - (com.y + 3.1)
        let fx = p[0].floor() as i32;
        let fy = (p[1] - b.com[1] - 3.1).floor() as i32;
        let fz = p[2].floor() as i32;
        let chest = bodies.ground.stops(fx, fy + 10, fz);
        let head = bodies.ground.stops(fx, fy + 15, fz);
        (chest, head, p)
    };

    // Subcase A: Sleeping figure buried by PLASTER without an external `stir_edit` wake.
    {
        let mut bodies = Bodies::new();
        bodies.ground.push(
            Edit::Boxes(vec![BoxRun {
                x0: 1000,
                x1: 1320,
                y0: floor_y - 20,
                y1: floor_y,
                z0: 4000,
                z1: 4320,
                kind: kind(ASPHALT, OWN),
            }]),
            false,
            None,
        );
        let id = person(&mut bodies, [1160, floor_y + 4, 4120], 45.0);
        for _ in 0..60 {
            bodies.out.clear();
            bodies.advance(1.0 / 30.0);
        }
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().asleep = true;
        // Materialize PLASTER around the sleeping figure without calling `stir_edit`.
        bodies.ground.push(
            Edit::Boxes(vec![BoxRun {
                x0: 1120,
                x1: 1200,
                y0: floor_y,
                y1: floor_y + 60,
                z0: 4100,
                z1: 4180,
                kind: kind(PLASTER, OWN),
            }]),
            false,
            None,
        );
        let mut buried_time = 0.0f32;
        for _ in 0..24 {
            bodies.out.clear();
            bodies.advance(1.0 / 30.0);
            let (chest, head, _) = recorder_buried(&mut bodies, id);
            if chest && head {
                buried_time += bodies.last_dt;
            } else {
                buried_time = 0.0;
            }
            assert!(buried_time < 0.6, "Subcase A: sleeping buried figure stayed embedded for {buried_time:.2}s");
        }
        let (chest, head, p) = recorder_buried(&mut bodies, id);
        assert!(!(chest && head), "Subcase A: sleeping figure must wake and escape PLASTER, got {p:?}");
    }

    // Subcase B: `[0.0, 0.1)` fractional-Y mismatch with `recorder.ts` (`fy + 10` and `fy + 15` solid,
    // while `floor(b.pos[1] + 5.0)` is air just above the overhang).
    {
        let mut bodies = Bodies::new();
        bodies.ground.push(
            Edit::Boxes(vec![
                BoxRun { x0: 1000, x1: 1320, y0: floor_y - 20, y1: floor_y, z0: 4000, z1: 4320, kind: kind(ASPHALT, OWN) },
                // Overhang covering y = floor_y + 8 .. floor_y + 15 (air at floor_y + 15).
                BoxRun { x0: 1120, x1: 1200, y0: floor_y + 8, y1: floor_y + 15, z0: 4100, z1: 4180, kind: kind(PLASTER, OWN) },
            ]),
            false,
            None,
        );
        let id = person(&mut bodies, [1160, floor_y + 4, 4080], 45.0);
        // Place figure at `pos.y = floor_y + 10.05` -> `feet.y = floor_y - 0.05`, `fy = floor_y - 1`,
        // so recorder checks `floor_y + 9` and `floor_y + 14` (both solid PLASTER), while `floor(pos.y + 5.0) = floor_y + 15` (air).
        let target_pos = [1162.0, floor_y as f32 + 10.05, 4141.5];
        assert!(bodies.place(id, target_pos, [0.0, 0.0, 0.0, 1.0]));
        let (c0, h0, _) = recorder_buried(&mut bodies, id);
        assert!(c0 && h0, "Subcase B setup: recorder must view initial placement as buried");
        let mut buried_time = 0.0f32;
        for _ in 0..24 {
            // Re-pin vertical hover or let solver tick while inside overhang.
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            if b.pos[0] > 1120.0 && b.pos[0] < 1200.0 && b.pos[2] > 4100.0 && b.pos[2] < 4180.0 {
                b.pos[1] = (floor_y as f32 + 10.05) - bodies.origin.corner([0, 0, 0])[1];
                b.vel = [0.0; 3];
            }
            bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 30.0);
            let (chest, head, _) = recorder_buried(&mut bodies, id);
            if chest && head {
                buried_time += bodies.last_dt;
            } else {
                buried_time = 0.0;
            }
            assert!(buried_time < 0.6, "Subcase B: [0.0, 0.1) vertical boundary stayed buried for {buried_time:.2}s");
        }
        let (chest, head, p) = recorder_buried(&mut bodies, id);
        assert!(!(chest && head), "Subcase B: figure must escape [0.0, 0.1) overhang boundary, got {p:?}");
    }

    // Subcase C: Deeply buried (> 12 m from every exterior wall) inside a 40 m tall PLASTER tower (> 26 m).
    {
        let mut bodies = Bodies::new();
        bodies.ground.push(
            Edit::Boxes(vec![
                BoxRun { x0: 1000, x1: 1400, y0: floor_y - 6, y1: floor_y, z0: 4000, z1: 4400, kind: kind(ASPHALT, OWN) },
                BoxRun { x0: 1020, x1: 1380, y0: floor_y, y1: floor_y + 400, z0: 4020, z1: 4380, kind: kind(PLASTER, OWN) },
            ]),
            false,
            None,
        );
        let id = person(&mut bodies, [1200, floor_y + 3, 4200], 45.0);
        for _ in 0..18 {
            bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 30.0);
        }
        let (chest, head, p) = recorder_buried(&mut bodies, id);
        assert!(
            !(chest && head) && p[1] >= (floor_y + 400) as f32,
            "Subcase C: figure buried inside 40 m tower must escape onto the roof, got {p:?}"
        );
    }

    // Subcase D: Repeated local `bodies.place` every 50 ms inside PLASTER must not starve `wk.buried`.
    {
        let mut bodies = Bodies::new();
        bodies.ground.push(
            Edit::Boxes(vec![
                BoxRun { x0: 1000, x1: 1320, y0: floor_y - 20, y1: floor_y, z0: 4000, z1: 4320, kind: kind(ASPHALT, OWN) },
                BoxRun { x0: 1120, x1: 1200, y0: floor_y, y1: floor_y + 80, z0: 4100, z1: 4180, kind: kind(PLASTER, OWN) },
            ]),
            false,
            None,
        );
        let id = person(&mut bodies, [1160, floor_y + 4, 4080], 45.0);
        let com = the(&bodies, id).com;
        let stuck_pos = [1160.0 + com[0], (floor_y + 4) as f32 + com[1], 4140.0 + com[2]];
        assert!(bodies.place(id, stuck_pos, [0.0, 0.0, 0.0, 1.0]));
        let mut escaped = false;
        for step in 0..12 {
            // Re-place at the same local buried position every 50 ms until unstick relocates it out.
            let p_now = spot(&bodies, id);
            if step > 0 && (p_now[2] - stuck_pos[2]).abs() < 4.0 {
                assert!(bodies.place(id, [stuck_pos[0], stuck_pos[1], stuck_pos[2] + (step as f32) * 0.1], [0.0, 0.0, 0.0, 1.0]));
            }
            bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(0.05);
            let (chest, head, _) = recorder_buried(&mut bodies, id);
            if !(chest && head) {
                escaped = true;
                break;
            }
        }
        let p_end = spot(&bodies, id);
        assert!(escaped, "Subcase D: repeated local place inside PLASTER must still unstick within 0.6s, got {p_end:?}");
    }
}

/// Where someone thrown out of `car` goes: their feet beside its right flank, level with its wheels' foot.
fn beside(bodies: &Bodies, car: u32, gap: f32) -> [f32; 3] {
    let b = the(bodies, car);
    let (lo, hi) = (b.aabb().min, b.aabb().max);
    [0.0, lo[1] - b.pos[1] + 0.5, (hi[2] - lo[2]) / 2.0 + gap]
}

fn limp(bodies: &Bodies, id: u32) -> &crate::ragdoll::Ragdoll {
    &bodies.ragdolls.iter().find(|r| r.id == id).expect("they are a ragdoll").ragdoll
}

/// The speed of someone's whole body, by the weight of its bones.
fn goes(r: &crate::ragdoll::Ragdoll) -> [f32; 3] {
    let all: f32 = r.bones.iter().map(|b| 1.0 / b.inv_mass).sum();
    r.bones.iter().fold([0.0; 3], |v, b| add(v, scale(b.vel, 1.0 / b.inv_mass / all)))
}

#[test]
fn whoever_jumps_out_of_a_car_leaves_with_its_own_motion() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    run(&mut bodies, 3.0, id, [1.0, 0.0, 0.0]);
    // Straight, sliding sideways, and turning on the spot as it goes: what that place on the car does, they do.
    for (slide, spin) in [(0.0f32, 0.0f32), (90.0, 0.0), (-60.0, 2.0)] {
        let i = bodies.list.iter().position(|b| b.id == id).unwrap();
        bodies.list[i].vel[2] = slide;
        bodies.list[i].spin[1] = spin;
        let off = beside(&bodies, id, 5.0);
        let (vel, turned) = (the(&bodies, id).vel, the(&bodies, id).spin);
        assert!(vel[0] > 80.0, "the car is going: {vel:?}");
        let out = bodies.ragdoll_bail(id, off, 1.2, [0.0, 14.0, 28.0]);
        assert_ne!(out, 0, "there is room beside it (slide {slide}, spin {spin})");
        let want = add(add(vel, cross(turned, off)), [0.0, 14.0, 28.0]);
        let got = goes(limp(&bodies, out));
        assert!((0..3).all(|k| (got[k] - want[k]).abs() < 0.5), "slide {slide}, spin {spin}: {got:?} for {want:?}");
        assert_eq!(the(&bodies, id).vel, vel, "and the car goes on as it was");
        bodies.ragdolls.retain(|r| r.id != out);
    }
}

#[test]
fn nobody_jumps_out_into_a_wall_or_a_car_or_out_of_nothing() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let off = beside(&bodies, id, 5.0);
    let there = bodies.ragdoll_bail(id, off, 1.2, [0.0; 3]);
    assert_ne!(there, 0, "the road beside it is clear");
    bodies.ragdolls.retain(|r| r.id != there);
    assert_eq!(bodies.ragdoll_bail(id + 900, off, 1.2, [0.0; 3]), 0, "no such car");
    assert_eq!(bodies.ragdoll_bail(id, [f32::NAN, 0.0, 0.0], 1.2, [0.0; 3]), 0, "no such place");
    assert_eq!(bodies.ragdoll_bail(id, [0.0, off[1], 0.0], 1.2, [0.0; 3]), 0, "and not inside the car itself");
    // Another car alongside, its near flank where they would be.
    let near = the(&bodies, id).aabb().max[2];
    let side = bodies.origin.told([0.0, 0.0, near + 2.0])[2] as i32;
    let other = car(&mut bodies, [low[0], low[1], side]);
    run(&mut bodies, 0.5, other, [0.0; 3]);
    assert_eq!(bodies.ragdoll_bail(id, off, 1.2, [0.0; 3]), 0, "a car stands there");
    assert_ne!(bodies.ragdoll_bail(id, [off[0], off[1], -off[2]], 1.2, [0.0; 3]), 0, "the other side is still clear");
    // And a wall along that other side.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let off = beside(&bodies, id, 5.0);
    let z = bodies.origin.told(add(the(&bodies, id).pos, off))[2] as i32;
    let runs: Vec<Run> = (2400..2430).map(|y| Run { x0: low[0] - 20, x1: low[0] + 80, y, z, kind: kind(BRICK, OWN) }).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    assert_eq!(bodies.ragdoll_bail(id, off, 1.2, [0.0; 3]), 0, "a wall stands there");
}

/// A fence between the car and where they would be is in the way too, wherever in the gap it runs (#1405).
#[test]
fn nobody_jumps_out_through_a_thin_wall() {
    for gap in 1..=6 {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let off = beside(&bodies, id, 5.0);
        let flank = the(&bodies, id).aabb().max[2];
        let z = bodies.origin.told([0.0, 0.0, flank])[2].ceil() as i32 + gap - 1;
        assert_ne!(bodies.ragdoll_bail(id, off, 1.2, [0.0, 14.0, 28.0]), 0, "with nothing there they go");
        bodies.ragdolls.clear();
        let runs: Vec<Run> = (2400..2430).map(|y| Run { x0: low[0] - 20, x1: low[0] + 80, y, z, kind: kind(BRICK, OWN) }).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        assert_eq!(bodies.ragdoll_bail(id, off, 1.2, [0.0, 14.0, 28.0]), 0, "jumped through a wall {gap} from the car");
    }
}

/// A rail is as much in the way as a wall, whatever its height between the knee and the head, and a kerb is not (#1405).
#[test]
fn nobody_jumps_out_through_a_rail() {
    for high in [1, 3, 4, 5, 6, 7, 8] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let off = beside(&bodies, id, 5.0);
        let flank = the(&bodies, id).aabb().max[2];
        let z = bodies.origin.told([0.0, 0.0, flank])[2].ceil() as i32;
        let feet = bodies.origin.told(add(the(&bodies, id).pos, off))[1].floor() as i32;
        let y = feet + high;
        bodies.ground.push(Edit::Runs(vec![Run { x0: low[0] - 20, x1: low[0] + 80, y, z, kind: kind(STEEL, OWN) }]), false, None);
        let went = bodies.ragdoll_bail(id, off, 1.2, [0.0, 14.0, 28.0]) != 0;
        assert_eq!(went, high < 2, "a rail {high} cells over the road");
    }
}

/// Whoever lay asleep on somebody who is taken away falls, and is not left in the air.
#[test]
fn what_lay_on_a_ragdoll_wakes_when_it_goes() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies).map(|v| v as f32);
    let (under, over) = (bodies.ragdoll_spawn(low, 0.0), bodies.ragdoll_spawn([low[0] + 1.0, low[1] + 3.0, low[2]], 0.0));
    for r in &mut bodies.ragdolls {
        r.asleep = true;
    }
    assert!(bodies.ragdoll_remove(under));
    assert!(!bodies.ragdolls.iter().find(|r| r.id == over).unwrap().asleep, "left hanging in the air");
}

/// Someone the page has no more use for is gone, with what was cut off them; nobody else is.
#[test]
fn a_ragdoll_can_be_taken_out_of_the_world() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies).map(|v| v as f32);
    let (one, two) = (bodies.ragdoll_spawn(low, 0.0), bodies.ragdoll_spawn([low[0] + 30.0, low[1], low[2]], 0.0));
    assert!(bodies.ragdoll_remove(one));
    assert!(!bodies.ragdoll_remove(one), "and only once");
    assert_eq!(bodies.ragdolls.iter().map(|r| r.id).collect::<Vec<_>>(), [two]);
}

#[test]
fn person_climbs_steep_stepped_slope_without_snagging() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    // 33% stepped uphill slope (1 cell up per 3 cells east).
    let mut runs = Vec::new();
    for z in 4035..4075 {
        for i in 0..150 {
            let y = 2400 + i / 3;
            for yy in (y - 3)..=y {
                runs.push(Run { x0: low[0] + 20 + i, x1: low[0] + 21 + i, y: yy, z, kind: kind(BRICK, OWN) });
            }
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);
    let id = person(&mut bodies, [low[0], 2404, 4055], 70.0);
    for _ in 0..60 {
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let from = spot(&bodies, id);
    for _ in 0..120 {
        bodies.walk(id, 0.0, 1.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let to = spot(&bodies, id);
    let (dx, dy) = (to[0] - from[0], to[1] - from[1]);
    assert!(dx > 110.0 && dy > 25.0, "person climbed steep stepped slope cleanly: dx={dx:.2}, dy={dy:.2}");
    assert_eq!(bodies.crushes, 0, "climbing broke nothing");
}

#[test]
fn person_curb_step_up_does_not_bounce() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    // 1-cell curb followed by a 2-cell step tread on top of y = 2400.
    let mut runs = Vec::new();
    for z in 4030..4080 {
        runs.push(Run { x0: low[0] + 40, x1: low[0] + 70, y: 2400, z, kind: kind(BRICK, OWN) });
        runs.push(Run { x0: low[0] + 70, x1: low[0] + 140, y: 2400, z, kind: kind(BRICK, OWN) });
        runs.push(Run { x0: low[0] + 70, x1: low[0] + 140, y: 2401, z, kind: kind(BRICK, OWN) });
    }
    bodies.ground.push(Edit::Runs(runs), false, None);
    let id = person(&mut bodies, [low[0], 2404, 4055], 45.0);
    for _ in 0..90 {
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let rest_y = spot(&bodies, id)[1];
    let mut peak_y = rest_y;
    for _ in 0..180 {
        bodies.walk(id, 0.0, 0.6, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        peak_y = peak_y.max(spot(&bodies, id)[1]);
    }
    let end = spot(&bodies, id);
    let overshoot = peak_y - (rest_y + 2.0);
    assert!(end[0] > (low[0] + 75) as f32, "person climbed onto the 2-cell step: {end:?}");
    assert!(overshoot < 0.04, "step-up bounced {overshoot:.3} cells above target rest height");
}

#[test]
fn person_slides_along_angled_wall() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    // Continuous shallow ~14-degree off-grid staircase wall (1 cell Z per 4 cells X), 6 cells thick,
    // starting behind the player so walking at 35 deg genuinely slides along its -Z face.
    let mut runs = Vec::new();
    for s in 0..240 {
        let wx = low[0] - 20 + s;
        let wz = 4062 + s / 4;
        for y in 2400..2440 {
            for dz in 0..6 {
                runs.push(Run { x0: wx, x1: wx + 1, y, z: wz + dz, kind: kind(BRICK, OWN) });
            }
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);
    let id = person(&mut bodies, [low[0], 2404, 4055], 70.0);
    for _ in 0..60 {
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let from = spot(&bodies, id);
    for _ in 0..150 {
        bodies.walk(id, 35f32.to_radians(), 1.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let to = spot(&bodies, id);
    let dx = to[0] - from[0];
    let wall_z = 4062.0 + (to[0] - (low[0] - 20) as f32) / 4.0;
    assert!(dx > 142.0, "person slid cleanly along shallow staircase wall: from {from:?} to {to:?} (dx {dx:.2})");
    assert!(to[2] < wall_z, "person stayed on the near side of the wall: z={:.2} >= wall_z={wall_z:.2}", to[2]);
    assert_eq!(bodies.crushes, 0, "sliding broke nothing");
}

#[test]
fn person_downhill_slopes_stay_grounded() {
    for (label, rise_every, speed, max_aloft_frac) in [
        ("12% sprint", 8, 70.0, 0.10),
        ("20% jog", 5, 38.0, 0.08),
        ("25% jog", 4, 38.0, 0.15),
    ] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        // Descend 1 cell every `rise_every` cells along +X starting at low[0] + 20.
        let mut runs = Vec::new();
        let top_y = 2420;
        for z in 4035..4075 {
            runs.push(Run { x0: low[0] - 20, x1: low[0] + 20, y: top_y - 1, z, kind: kind(BRICK, OWN) });
            for i in 0..200 {
                let y = top_y - 1 - (i / rise_every);
                for yy in (y - 3)..=y {
                    runs.push(Run { x0: low[0] + 20 + i, x1: low[0] + 21 + i, y: yy, z, kind: kind(BRICK, OWN) });
                }
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = person(&mut bodies, [low[0], top_y + 3, 4055], speed);
        for _ in 0..60 {
            bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let mut aloft = 0usize;
        let mut total = 0usize;
        for _ in 0..120 {
            bodies.walk(id, 0.0, 1.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let p = spot(&bodies, id);
            if p[0] > (low[0] + 25) as f32 {
                total += 1;
                if the(&bodies, id).live.as_ref().unwrap().on == 0 {
                    aloft += 1;
                }
            }
        }
        assert!(total >= 60, "{label}: reached slope ({total} frames)");
        let frac = aloft as f32 / total as f32;
        println!("downhill {label}: aloft={aloft}/{total} ({:.1}%)", frac * 100.0);
        assert!(frac <= max_aloft_frac, "{label}: aloft fraction {:.1}% exceeded {:.1}%", frac * 100.0, max_aloft_frac * 100.0);
    }
}

#[test]
fn ride_wall_contact_flat_guard_rejects_tall_figure_far_side() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    // Thick 45-degree diagonal wall (x + z = const) standing on the floor so its (+x, +z) face has normal (+1, 0, +1)/sqrt(2).
    let mut runs = Vec::new();
    for s in 0..80 {
        let wx = low[0] + 20 + s;
        for dz in 0..6 {
            let wz = 4050 - s + dz;
            for y in 2400..2420 {
                runs.push(Run { x0: wx, x1: wx + 1, y, z: wz, kind: kind(BRICK, OWN) });
            }
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);
    let world_cell = [low[0] + 60, 2405, 4050 - 40 + 5];
    bodies.aim(world_cell);
    let cell = bodies.origin.within(world_cell);
    let p = bodies.origin.middle(world_cell);
    // Far-side point on a tall figure: small outward horizontal offset (+1.5, +1.5) and large vertical offset (+8.0).
    let r = [1.5, 8.0, 1.5];
    let unguarded = crate::bodies::vehicle::ride_wall_contact(p, cell, r, false, bodies.origin, &mut bodies.ground);
    let guarded = crate::bodies::vehicle::ride_wall_contact(p, cell, r, true, bodies.origin, &mut bodies.ground);
    assert!(unguarded.is_some(), "3D reach allows far-side contact on tall figure offset (got None)");
    assert!(guarded.is_none(), "flat_guard rejects far-side contact on tall figure offset (got {guarded:?})");
}

#[test]
fn coyote_upward_kick_does_not_reel_walker() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = person(&mut bodies, [low[0], 2404, 4055], 45.0);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    assert!(bodies.kick(id, [0.0, 38.0, 0.0]));
    let reel_up = the(&bodies, id).live.as_ref().unwrap().walker().unwrap().reel;
    assert_eq!(reel_up, 0.0, "pure upward coyote hop must not disable leg traction");
    assert!(bodies.kick(id, [20.0, 0.0, 0.0]));
    let reel_side = the(&bodies, id).live.as_ref().unwrap().walker().unwrap().reel;
    assert!(reel_side > 0.0, "horizontal knockback must still reel walker");
}
