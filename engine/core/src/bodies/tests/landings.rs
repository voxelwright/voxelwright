//! A car comes down on a hill the way it comes down on the level (#2017): alike on both its sides, and pushed the way the
//! hill faces where its belly meets it.
use super::*;
use living::surface::about;
use living::tests::{car, fleet, level, the};

/// How high the middle of a hill is.
const MIDDLE: i32 = 2700;

/// A hill of `grade` falling (or with less than 0 climbing) along x or z, whole steps of cells high, about `[1500, MIDDLE, 4500]`.
fn hill(bodies: &mut Bodies, grade: f32, along: usize) {
    let (mut runs, half) = (Vec::new(), 500i32);
    for k in -half..half {
        let top = MIDDLE - (k as f32 * grade).floor() as i32;
        for y in top - 3..top {
            match along {
                0 => runs.extend((4300..4700).map(|z| Run { x0: 1500 + k, x1: 1501 + k, y, z, kind: kind(ASPHALT, OWN) })),
                _ => runs.push(Run { x0: 1300, x1: 1700, y, z: 4500 + k, kind: kind(ASPHALT, OWN) }),
            }
        }
    }
    // (The ground looks its rows up by height: they have to come in that order.)
    runs.sort_by_key(|r: &Run| (r.y, r.z, r.x0));
    bodies.ground.push(Edit::Runs(runs), false, None);
}

/// The highest cell of the ground at a place.
fn top_at(bodies: &mut Bodies, x: i32, z: i32) -> i32 {
    (2300..3000).rev().find(|&y| bodies.ground.stops(x, y, z)).unwrap()
}

#[test]
fn a_car_meets_the_world_alike_with_both_its_sides() {
    let mass = super::super::ballast::MassSpec { mass: Some(1500.0), com: None, moments: None };
    for name in ["car", "prius", "turbo", "k3", "patrol"] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = if name == "car" { car(&mut bodies, low) } else { fleet(&mut bodies, name, low) };
        for weighed in [false, true] {
            assert!(!weighed || bodies.set_mass_spec(id, mass));
            let b = the(&bodies, id);
            let wide = b.size[2] as f32;
            let at = |p: &V| add(*p, b.com);
            let alone = b.points.iter().filter(|p| {
                let here = at(p);
                !b.points.iter().any(|q| { let q = at(q); (q[0] - here[0]).abs() + (q[1] - here[1]).abs() + (q[2] + here[2] - wide).abs() < 0.01 })
            }).count();
            eprintln!("{name}, weighed {weighed}: {} points, {alone} with none across from them", b.points.len());
            assert!(b.points.len() >= 100, "{name}: it has its points, {}", b.points.len());
            assert_eq!(alone, 0, "{name}, weighed {weighed}: points of {} with none across from them", b.points.len());
        }
    }
}

#[test]
fn a_tread_of_a_hill_faces_as_the_hill_does() {
    for along in [0usize, 2] {
        for grade in [0.1f32, 0.18, 0.25, 0.32, 0.5, -0.1, -0.18, -0.32] {
            let mut bodies = Bodies::new();
            hill(&mut bodies, grade, along);
            let want = unit(if along == 0 { [grade, 1.0, 0.0] } else { [0.0, 1.0, grade] });
            for k in -40..40 {
                let (x, z) = if along == 0 { (1500 + k, 4500) } else { (1500, 4500 + k) };
                let y = top_at(&mut bodies, x, z);
                let n = hill_under([x, y, z], &mut bodies.ground);
                let off = dot(n, want).clamp(-1.0, 1.0).acos().to_degrees();
                assert!(off < 6.0, "a hill of {grade} along {along}, {k} cells on: it faces {n:?}, {off:.1} degrees off");
            }
        }
    }
    // A road with a kerb 20 cm high, its gutter a cell down, and a house behind the pavement: none of it is a hill.
    let mut bodies = Bodies::new();
    let mut runs = Vec::new();
    for x in 1400..1600 {
        let top = match x { ..1500 => 2400, 1500 => 2399, 1501..1530 => 2402, _ => 2440 };
        runs.extend((2390..top).flat_map(|y| (4450..4550).map(move |z| Run { x0: x, x1: x + 1, y, z, kind: kind(ASPHALT, OWN) })));
    }
    runs.sort_by_key(|r: &Run| (r.y, r.z, r.x0));
    bodies.ground.push(Edit::Runs(runs), false, None);
    for x in 1440..1530 {
        let y = top_at(&mut bodies, x, 4500);
        assert_eq!(hill_under([x, y, 4500], &mut bodies.ground), [0.0, 1.0, 0.0], "{} cells from the kerb", x - 1501);
    }
}

/// How fast a car comes off a hill of `grade` that it hits with its belly (cells a second, the way the hill faces): its
/// wheels gone, along the hill at `kmh` and into it at `into`.
fn thrown(name: &str, grade: f32, kmh: f32, into: f32) -> f32 {
    let mut bodies = Bodies::new();
    hill(&mut bodies, grade, 0);
    let id = fleet(&mut bodies, name, [1440, MIDDLE + 25, 4490]);
    assert!(bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(1500.0), com: None, moments: None }));
    let n = unit([grade, 1.0, 0.0]);
    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
    b.live.as_mut().unwrap().vehicle_mut().unwrap().detached_wheels = 0b1111;
    b.rot = about(2, -grade.atan());
    b.vel = add(scale([n[1], -n[0], 0.0], kmh / 0.36), scale(n, -into));
    let mut most = f32::MIN;
    for _ in 0..90 {
        bodies.out.clear();
        bodies.advance(STEP);
        most = most.max(dot(the(&bodies, id).vel, n));
    }
    most
}

#[test]
fn a_belly_that_meets_a_hill_is_not_thrown_off_it() {
    let mut wild = Vec::new();
    for name in ["prius", "patrol"] {
        let flat = thrown(name, 0.0, 90.0, 60.0);
        for grade in [0.1, 0.18, 0.25, 0.3] {
            let off = thrown(name, grade, 90.0, 60.0);
            eprintln!("{name}: thrown up at {off:.0} cells/s off a hill of {grade}, {flat:.0} off the level");
            // It comes down flat on a level road. The steps of a hill meet one end of it first, and then the other.
            if off > flat + 3.0 + 70.0 * grade {
                wild.push((name, grade, off));
            }
        }
    }
    assert!(wild.is_empty(), "thrown off a hill: {wild:?}");
}

#[test]
fn a_wall_ahead_of_a_wheel_that_lands_is_not_a_hill() {
    let climb = |bodies: &mut Bodies, x: i32| {
        let at = bodies.origin.local([x as f64, top_at(bodies, x, 4500) as f64 + 1.0, 4500.0]);
        living::vehicle::road_climb(&mut bodies.ground, bodies.origin, at, [250.0, -60.0, 0.0])
    };
    for grade in [0.1, 0.2, 0.32, -0.1, -0.2, -0.32] {
        let mut bodies = Bodies::new();
        hill(&mut bodies, grade, 0);
        let got = climb(&mut bodies, 1500);
        assert!((got + grade * 250.0).abs() < 12.0, "a road that climbs {} in 1, at 250 cells/s: {got:.0} cells/s", -grade);
    }
    // A level road, with a wall of 3 m at x 1520, and with a drop of 3 m there.
    for high in [30, -30] {
        let mut bodies = Bodies::new();
        let mut runs: Vec<Run> = (1400..1600).flat_map(|x| {
            let top = if x < 1520 { MIDDLE } else { MIDDLE + high };
            (MIDDLE - 40..top).flat_map(move |y| (4450..4550).map(move |z| Run { x0: x, x1: x + 1, y, z, kind: kind(ASPHALT, OWN) }))
        }).collect();
        runs.sort_by_key(|r| (r.y, r.z, r.x0));
        bodies.ground.push(Edit::Runs(runs), false, None);
        assert_eq!(climb(&mut bodies, 1500), 0.0, "what stands {high} cells up 2 m ahead of a wheel is no hill");
    }
}
