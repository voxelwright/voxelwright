//! A car comes down on a hill the way it comes down on the level (#2017): alike on both its sides, and pushed the way the
//! hill faces where its belly meets it.
use super::*;
use living::surface::about;
use living::tests::{car, fleet, level, spot, the};

/// How high the middle of a hill is.
const MIDDLE: i32 = 2700;

/// A hill of `grade` falling (or with less than 0 climbing) along x or z, whole steps of cells high, about `[1500, MIDDLE, 4500]`.
pub(super) fn hill(bodies: &mut Bodies, grade: f32, along: usize) {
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
pub(super) fn top_at(bodies: &mut Bodies, x: i32, z: i32) -> i32 {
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
        for grade in [0.05f32, 0.1, 0.18, 0.25, 0.32, 0.5, -0.05, -0.1, -0.18, -0.32] {
            let mut bodies = Bodies::new();
            hill(&mut bodies, grade, along);
            let want = unit(if along == 0 { [grade, 1.0, 0.0] } else { [0.0, 1.0, grade] });
            for k in -40..40 {
                let (x, z) = if along == 0 { (1500 + k, 4500) } else { (1500, 4500 + k) };
                let y = top_at(&mut bodies, x, z);
                let n = hill_under([x, y, z], &mut bodies.ground);
                let off = dot(n, want).clamp(-1.0, 1.0).acos().to_degrees();
                assert!(off < 2.5, "a hill of {grade} along {along}, {k} cells on: it faces {n:?}, {off:.1} degrees off");
            }
        }
    }
    // Kerbs: 20 cm with the gutter a cell down, and as two steps 1, 3, 5 and 9 cells apart; a house behind each. Two steps
    // are at most the hill of 4 in 100 that they might be.
    for apart in [0, 1, 3, 5, 9] {
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for x in 1400..1600 {
            let top = match x {
                1540.. => 2440,
                1500 if apart == 0 => 2399,
                _ if x <= 1500 => 2400,
                _ if x <= 1500 + apart => 2401,
                _ => 2402,
            };
            runs.extend((2390..top).flat_map(|y| (4450..4550).map(move |z| Run { x0: x, x1: x + 1, y, z, kind: kind(ASPHALT, OWN) })));
        }
        runs.sort_by_key(|r: &Run| (r.y, r.z, r.x0));
        bodies.ground.push(Edit::Runs(runs), false, None);
        for x in 1440..1540 {
            let y = top_at(&mut bodies, x, 4500);
            let n = hill_under([x, y, 4500], &mut bodies.ground);
            let off = n[1].clamp(-1.0, 1.0).acos().to_degrees();
            assert!(off < if apart == 0 { 0.1 } else { 2.5 }, "steps {apart} apart, {} cells from the first: {off:.1} degrees", x - 1501);
        }
    }
}

/// Columns of street from `x0` to `x1`, as high as `top` says.
fn street(x0: i32, x1: i32, top: impl Fn(i32) -> i32) -> Bodies {
    let mut bodies = Bodies::new();
    let mut runs: Vec<Run> = (x0..x1)
        .flat_map(|x| { let top = top(x); (MIDDLE - 10..top).flat_map(move |y| (4450..4550).map(move |z| Run { x0: x, x1: x + 1, y, z, kind: kind(ASPHALT, OWN) })) })
        .collect();
    runs.sort_by_key(|r| (r.y, r.z, r.x0));
    bodies.ground.push(Edit::Runs(runs), false, None);
    bodies
}

/// At the foot of a ramp the ground behind is level: its treads face some way up the ramp, more from one to the next.
#[test]
fn the_foot_of_a_ramp_is_a_hill_too() {
    for grade in [0.12f32, 0.18, 0.32, 0.46] {
        let mut bodies = street(1420, 1580, |x| MIDDLE + ((x - 1500).max(0) as f32 * grade).round() as i32);
        let full = grade.atan().to_degrees();
        let off: Vec<f32> = (1480..1550).map(|x| {
            let y = top_at(&mut bodies, x, 4500);
            let n = hill_under([x, y, 4500], &mut bodies.ground);
            (-n[0]).atan2(n[1]).to_degrees()
        }).collect();
        let foot = (1480..1550).position(|x| top_at(&mut bodies, x, 4500) >= MIDDLE).unwrap();
        assert!(off[..foot].iter().all(|o| o.abs() < 2.5), "{grade}: the level before it is level, {off:?}");
        assert!(off[foot..].iter().all(|&o| o > 0.3 * full && o < full + 2.5), "{grade}: every tread of it faces up it, {off:?}");
        assert!(off[foot..].windows(2).all(|o| o[1] > o[0] - 3.0), "{grade}: and no less than the one before, {off:?}");
    }
}

/// A kerb in two steps between two walls, or with one at its back, is not a hill because less of the street can be seen.
#[test]
fn a_kerb_between_walls_is_no_hill() {
    for (back, on) in [(-8, 16), (-8, 60), (-60, 8), (-16, 16), (-24, 9)] {
        for apart in [1, 2, 4] {
            let mut bodies = street(1420, 1580, |x| match x - 1500 {
                k if k <= back || k >= on => MIDDLE + 40,
                k if k <= 0 => MIDDLE,
                k if k <= apart => MIDDLE + 1,
                _ => MIDDLE + 2,
            });
            for x in 1500 + back + 1..1500 + on {
                let y = top_at(&mut bodies, x, 4500);
                let n = hill_under([x, y, 4500], &mut bodies.ground);
                let off = n[1].clamp(-1.0, 1.0).acos().to_degrees();
                assert!(off < 5.0, "walls at {back} and {on}, steps {apart} apart, at {}: {off:.1} degrees", x - 1500);
            }
        }
    }
}

/// What is kept of a face that a car touches at many places is alike on both its sides, however many faces it touches.
#[test]
fn a_kept_touch_has_the_one_across_from_it() {
    let floor = [([0.0, 0.0], 0.5), ([5.0, 5.0], 0.2), ([5.0, -5.0], 0.2), ([-5.0, 5.0], 0.2), ([-5.0, -5.0], 0.2), ([7.0, 1.0], 0.1), ([7.0, -1.0], 0.1), ([-7.0, 1.0], 0.1), ([-7.0, -1.0], 0.1), ([0.0, 7.0], 0.1), ([0.0, -7.0], 0.1)];
    for others in 0..3 {
        let mut found: Vec<(V, V, V, f32)> = floor.iter().map(|&([x, z], deep)| ([x, -3.0, z], [0.0; 3], [0.0, 1.0, 0.0], deep)).collect();
        for (k, n) in [[-1.0, 0.0, 0.0], [0.0, 0.0, -1.0]].into_iter().enumerate().take(others) {
            found.extend((0..3).map(|i| (if k == 0 { [8.0, i as f32, i as f32 - 1.0] } else { [i as f32, i as f32, 8.0] }, [0.0; 3], n, 0.1)));
        }
        let mut out = Vec::new();
        keep(&mut found, 0, NONE, [0.0, 0.0, 0.0, 1.0], Some(2), &mut out);
        let kept: Vec<[f32; 2]> = out.iter().filter(|t| t.n[1] > 0.9).map(|t| [t.ra[0], t.ra[2]]).collect();
        assert!(kept.len() >= 7 && kept.contains(&[0.0, 0.0]), "{others} more faces: {kept:?}");
        assert!(kept.iter().all(|&[x, z]| kept.contains(&[x, -z])), "{others} more faces: one side of a pair is kept, {kept:?}");
    }
}

/// A hill that climbs along x and along z faces both ways, and the same a cell down as at its top.
#[test]
fn a_hill_that_climbs_both_ways_faces_both_ways() {
    for grade in [0.04, 0.057, 0.07, 0.12, 0.18] {
        let mut bodies = Bodies::new();
        let top = |x: i32, z: i32| MIDDLE + ((x - 1500) as f32 * grade + (z - 4500) as f32 * grade).round() as i32;
        let mut runs: Vec<Run> = (1440..1560)
            .flat_map(|x| (4440..4560).flat_map(move |z| (top(x, z) - 6..top(x, z)).map(move |y| Run { x0: x, x1: x + 1, y, z, kind: kind(ASPHALT, OWN) })))
            .collect();
        runs.sort_by_key(|r| (r.y, r.z, r.x0));
        bodies.ground.push(Edit::Runs(runs), false, None);
        let want = unit([-grade, 1.0, -grade]);
        for (x, z) in (-12..12).flat_map(|x| (-12..12).map(move |z| (1500 + x, 4500 + z))) {
            let y = top(x, z) - 1;
            for down in 0..2 {
                let n = if down == 0 {
                    hill_under([x, y, z], &mut bodies.ground)
                } else {
                    let p = [x as f32 + 0.5, y as f32 - 0.5, z as f32 + 0.5];
                    super::super::vehicle::ride_slope_contact(p, [x, y - 1, z], [0.0, -4.0, 0.0], true, Origin::default(), &mut bodies.ground).expect("a hill").0
                };
                let off = dot(n, want).clamp(-1.0, 1.0).acos().to_degrees();
                assert!(off < 3.5, "{grade} both ways, at {x} {z}, {down} down: it faces {n:?}, {off:.1} degrees off");
            }
        }
    }
}

/// Told that it faces the other way, a car touches with its two new sides alike.
#[test]
fn a_car_turned_about_by_its_motor_is_paired_again() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fleet(&mut bodies, "patrol", low);
    let odd = |bodies: &Bodies, side: usize| {
        let b = the(bodies, id);
        let of = |p: &V| p.map(|v| (v * 16.0).round() as i32);
        b.points.iter().filter(|p| { let mut q = **p; q[side] = -q[side]; !b.points.iter().any(|o| of(o) == of(&q)) }).count()
    };
    let before = odd(&bodies, 2);
    // (Its wheels are where they were, which is all the same to what it touches with.)
    let mut numbers = vec![2.0, 1.3, 150.0, 600.0, 0.58, 0.0, 0.0, 0.0, 0.0, 0.0, 460.0];
    for (x, z) in [(9.5, 1.0), (9.5, 19.0), (38.5, 1.0), (38.5, 19.0)] {
        numbers.extend([x, 3.1, z, 6.2, (x > 20.0) as u32 as f32, 1.0]);
    }
    assert!(bodies.motor(id, &numbers));
    eprintln!("{before} with none across from them before, {} after", odd(&bodies, 0));
    assert!(odd(&bodies, 0) < the(&bodies, id).points.len() / 4);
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
    let (mut most, mut met) = (f32::MIN, false);
    for _ in 0..90 {
        bodies.out.clear();
        bodies.advance(STEP);
        let b = the(&bodies, id);
        met |= b.apart == 0.0;
        most = most.max(dot(b.vel, n));
    }
    // (Through the hill or past it, it would not have been thrown off it either.)
    let at = spot(&bodies, id);
    let over = at[1] - top_at(&mut bodies, at[0] as i32, at[2] as i32) as f32;
    assert!(met && over > 2.0 && over < 45.0, "{name} on a hill of {grade}: met it {met}, and ends {over:.0} cells over it");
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
    for grade in [0.1, 0.2, 0.32, 0.5, 0.6, -0.1, -0.2, -0.32, -0.5] {
        let mut bodies = Bodies::new();
        hill(&mut bodies, grade, 0);
        let got = climb(&mut bodies, 1500);
        assert!((got + grade * 250.0).abs() < 12.0, "a road that climbs {} in 1, at 250 cells/s: {got:.0} cells/s", -grade);
    }
    // A level road, and something on it that begins 4, 12 or 20 cells on: a barrier, a wall, or a drop.
    for (high, from) in [-30, -6, 4, 6, 10, 30].into_iter().flat_map(|high| [1504, 1512, 1520].map(|from| (high, from))) {
        let mut bodies = Bodies::new();
        let mut runs: Vec<Run> = (1400..1600).flat_map(|x| {
            let top = if x < from { MIDDLE } else { MIDDLE + high };
            (MIDDLE - 40..top).flat_map(move |y| (4450..4550).map(move |z| Run { x0: x, x1: x + 1, y, z, kind: kind(ASPHALT, OWN) }))
        }).collect();
        runs.sort_by_key(|r| (r.y, r.z, r.x0));
        bodies.ground.push(Edit::Runs(runs), false, None);
        assert_eq!(climb(&mut bodies, 1500), 0.0, "what stands {high} cells up, {} ahead of a wheel, is no hill", from - 1500);
    }
}
