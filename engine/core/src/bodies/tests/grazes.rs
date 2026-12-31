//! A car that grazes a wall scrapes along it; one that meets it head on at the same speed is hit (#704).
//!
//! The Broadway Tunnel's walkway is a 0.5 m kerb drawn 9.6 degrees off the grid, so its edge is a staircase of
//! cells with a riser every 0.6 m facing the way a car runs beside it. Pushed out through a riser, the race's pilot
//! that clipped it at 10 degrees and 60 km/h was stopped dead at nearly its whole speed and wrecked, 5 of 6 times.
use super::*;

/// 60 km/h in cells a second.
const KMH_60: f32 = 60.0 / 0.36;

/// What one run against a kerb came to: whether the kept car was marked wrecked, the hardest blow it was judged by
/// (`Live::jolt`, cells a second), its speed at the end, how far it went along the road, and how many times it broke
/// the world (`Bodies::crushes`).
struct Met { wrecked: bool, jolt: f32, speed: f32, went: f32, crushes: u32 }

/// A kept car driven along +x at `kmh` with the throttle held, beside a kerb `high` cells tall whose edge runs `deg`
/// degrees off its way, closing on its right side 6 m ahead.
fn meet(car: impl Fn(&mut Bodies, [i32; 3]) -> u32, deg: f32, kmh: f32, high: i32) -> Met {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = car(&mut bodies, low);
    living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
    assert!(bodies.keep(id, true));
    let wide = living::tests::the(&bodies, id).size[2] as f32;
    // The edge passes 0.2 m right of the car's side 6 m past its nose, and turns towards it by `deg`.
    let long = living::tests::the(&bodies, id).size[0] as f32;
    let (x0, z0) = (low[0] as f32 + long + 60.0, low[2] as f32 + wide + 2.0);
    let (s, c) = deg.to_radians().sin_cos();
    let mut runs = Vec::new();
    for x in (low[0] + 40)..(low[0] + 1200) {
        for z in 3900..4250 {
            let across = (x as f32 + 0.5 - x0) * s + (z as f32 + 0.5 - z0) * c;
            if across > 0.0 && across < 40.0 {
                runs.push(Run { x0: x, x1: x + 1, y: 2400, z, kind: kind(CONCRETE, OWN) });
            }
        }
    }
    let runs: Vec<Run> = (0..high).flat_map(|y| runs.iter().map(move |r| Run { y: 2400 + y, ..*r })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [kmh / 0.36, 0.0, 0.0];
    let from = living::tests::spot(&bodies, id)[0];
    let mut met = Met { wrecked: false, jolt: 0.0, speed: 0.0, went: 0.0, crushes: 0 };
    let crushed = bodies.crushes;
    for _ in 0..90 {
        bodies.drive(id, 0.6, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = living::tests::the(&bodies, id);
        let live = b.live.as_ref().expect("a kept car is never broken");
        met.jolt = met.jolt.max(live.jolt);
        met.wrecked |= live.wrecked;
    }
    let b = living::tests::the(&bodies, id);
    met.speed = dot(b.vel, b.vel).sqrt();
    met.went = living::tests::spot(&bodies, id)[0] - from;
    met.crushes = bodies.crushes - crushed;
    met
}

#[test]
fn a_blow_is_judged_by_the_speed_into_the_wall_and_its_thresholds_are_exact() {
    let tough = 120.0;
    // The same 60 km/h: grazing at 10 degrees it goes 29 cells a second into the wall, head on 164 to 167.
    let (glance, _) = judge(KMH_60 * 10f32.to_radians().sin(), tough, 0.0);
    assert_eq!(glance, Blow::Scrape, "60 km/h at 10 degrees is a scrape");
    for deg in [80.0f32, 85.0, 90.0] {
        assert_eq!(judge(KMH_60 * deg.to_radians().sin(), tough, 0.0).0, Blow::Wreck, "60 km/h at {deg} degrees wrecks a car of tough {tough}");
    }
    // At the thresholds exactly: half of tough is still a scrape and costs nothing; 1.2 times tough is a dent, a hair
    // over it a wreck.
    assert_eq!(judge(tough * SCRAPE_SHARE, tough, 0.3), (Blow::Scrape, 0.3));
    let (at_line, wear) = judge(tough * WRECK_SHARE, tough, 0.0);
    assert_eq!(at_line, Blow::Dent);
    assert!((wear - 0.25).abs() < 1e-6, "a blow at the wreck line spends a quarter of the reserve: {wear}");
    assert_eq!(judge(tough * WRECK_SHARE + 0.01, tough, 0.0).0, Blow::Wreck);
    // A dent that spends the last of the reserve wrecks.
    assert_eq!(judge(tough, tough, 0.99).0, Blow::Wreck);
}

/// The walkway, and walls 0.9 m and 4 m tall: a K3 that grazes any of them at 6 to 20 degrees and 50 to 100 km/h
/// scrapes on, judged at no more than the speed it had into the wall, and breaks none of it (`GLANCE_SIN`: a chunk a
/// graze broke loose fell before the car, which rammed it). Before the wall's face was read off the grid, 28 of these
/// 60 were stopped dead or nearly, judged at 137 to 287 cells a second.
#[test]
fn a_car_grazing_a_kerb_drawn_off_the_grid_scrapes_on() {
    let k3 = |bodies: &mut Bodies, low: [i32; 3]| living::tests::fleet(bodies, "k3", low);
    let mut worst = String::new();
    for high in [5, 9, 40] {
        for deg in [6.0f32, 10.0, 14.0, 20.0] {
            for kmh in [50.0f32, 60.0, 65.0, 80.0, 100.0] {
                let met = meet(k3, deg, kmh, high);
                let into = kmh / 0.36 * deg.to_radians().sin();
                // (Its nose swings in as it turns away, so a little more than the straight speed into the wall.)
                if met.wrecked || met.crushes > 0 || met.jolt > into * 1.5 + 15.0 || met.went < kmh / 0.36 * 0.8 {
                    worst += &format!("\n  {high} cells, {deg} degrees, {kmh} km/h: judged at {:.0} cells/s ({into:.0} into the wall), {:.0} cells/s at the end, went {:.0} cells, wrecked {}, broke the kerb {} times", met.jolt, met.speed, met.went, met.wrecked, met.crushes);
                }
            }
        }
    }
    assert!(worst.is_empty(), "grazes that were not scrapes:{worst}");
}

/// The engine's own car (tough 120), kept as a racer's is: at 60 km/h a 10-degree graze of the walkway is a scrape
/// and the car drives on; the same speed square into it (85 degrees) is a wreck.
#[test]
fn the_same_speed_scrapes_at_ten_degrees_and_wrecks_head_on() {
    let car = |bodies: &mut Bodies, low: [i32; 3]| living::tests::car(bodies, low);
    let graze = meet(car, 10.0, 60.0, 5);
    assert!(!graze.wrecked && graze.speed > KMH_60 * 0.8, "a 10-degree graze at 60 km/h: judged at {:.0}, {:.0} cells/s at the end, wrecked {}", graze.jolt, graze.speed, graze.wrecked);
    let square = meet(car, 85.0, 60.0, 5);
    assert!(square.wrecked, "60 km/h into the walkway at 85 degrees wrecks a car of tough 120: judged at {:.0}", square.jolt);
}

/// A 6-cell-wide, 9-cell-tall concrete Jersey barrier drawn at an angle to the grid must stop or deflect a rolling car
/// rather than letting it slide 3-6+ cells through on axis-aligned/upward normals (regression for Paymo/car barrier
/// penetration).
#[test]
fn a_car_meeting_a_diagonal_concrete_barrier_does_not_go_through() {
    let build_barrier = |bodies: &mut Bodies, x0: f32, z0: f32, deg: f32, x_lo: i32, x_hi: i32| {
        let (s, c) = deg.to_radians().sin_cos();
        let mut runs = Vec::new();
        for x in x_lo..x_hi {
            for z in 3900..4250 {
                let across = (x as f32 + 0.5 - x0) * s + (z as f32 + 0.5 - z0) * c;
                if across > 0.0 && across < 6.0 {
                    for y in 0..9 {
                        runs.push(Run { x0: x, x1: x + 1, y: 2400 + y, z, kind: kind(CONCRETE, OWN) });
                    }
                }
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        (s, c)
    };
    let solid_depth_into_barrier = |bodies: &mut Bodies, id: u32, x0: f32, z0: f32, s: f32, c: f32| -> (f32, f32) {
        let (b_pos, b_rot, pts) = {
            let b = living::tests::the(bodies, id);
            (b.pos, b.rot, b.points.clone())
        };
        let origin = bodies.origin;
        let mut max_across = 0.0f32;
        let mut max_solid = 0.0f32;
        for pt in pts {
            let w = origin.told(add(b_pos, turn(b_rot, pt)));
            let across = (w[0] - x0) * s + (w[2] - z0) * c;
            if across > 0.0 && w[1] < 2409.0 {
                max_across = max_across.max(across);
                let cell = [w[0].floor() as i32, w[1].floor() as i32, w[2].floor() as i32];
                if bodies.ground.stops(cell[0], cell[1], cell[2]) && cell[1] >= 2400 {
                    max_solid = max_solid.max(across);
                }
            }
        }
        (max_across, max_solid)
    };

    for (deg, kmh, max_allowed_solid, max_allowed_across) in [
        (25.0f32, 60.0f32, 2.0f32, 4.5f32),
        (45.0, 60.0, 2.5, 4.5),
        (45.0, 100.0, 3.5, 5.5),
    ] {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::fleet(&mut bodies, "k3", low);
        living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
        assert!(bodies.keep(id, true));
        let b0 = living::tests::the(&bodies, id);
        let (x0, z0) = (low[0] as f32 + b0.size[0] as f32 + 40.0, low[2] as f32 + b0.size[2] as f32 + 2.0);
        let (s, c) = build_barrier(&mut bodies, x0, z0, deg, low[0] + 20, low[0] + 600);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [kmh / 0.36, 0.0, 0.0];
        let (mut peak_across, mut peak_solid, mut end_solid) = (0.0f32, 0.0f32, 0.0f32);
        for step in 0..90 {
            bodies.drive(id, 0.5, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let (a, sd) = solid_depth_into_barrier(&mut bodies, id, x0, z0, s, c);
            peak_across = peak_across.max(a);
            peak_solid = peak_solid.max(sd);
            if step == 89 {
                end_solid = sd;
            }
        }
        assert!(
            peak_solid <= max_allowed_solid && peak_across <= max_allowed_across && end_solid <= 1.0,
            "deg={deg} kmh={kmh}: went too far into/through 6x9 concrete barrier (peak_solid={peak_solid:.2}, peak_across={peak_across:.2}, end_solid={end_solid:.2})"
        );
    }

    // Two-car pileup: a second car shoving a stationary vehicle into a 6x9 angled concrete barrier must not push it through.
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id1 = living::tests::fleet(&mut bodies, "k3", [low[0] + 60, low[1], low[2]]);
    let id2 = living::tests::fleet(&mut bodies, "patrol", [low[0] - 20, low[1], low[2] - 8]);
    living::tests::run(&mut bodies, 0.5, id1, [0.0; 3]);
    assert!(bodies.keep(id1, true));
    assert!(bodies.keep(id2, true));
    let (x0, z0) = (low[0] as f32 + 115.0, low[2] as f32 + 12.0);
    let (s, c) = build_barrier(&mut bodies, x0, z0, 25.0, low[0] + 20, low[0] + 500);
    bodies.list.iter_mut().find(|b| b.id == id2).unwrap().vel = [220.0, 0.0, 40.0];
    let (mut peak_across, mut peak_solid, mut end_solid) = (0.0f32, 0.0f32, 0.0f32);
    for step in 0..180 {
        bodies.drive(id2, 0.8, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let (a, sd) = solid_depth_into_barrier(&mut bodies, id1, x0, z0, s, c);
        peak_across = peak_across.max(a);
        peak_solid = peak_solid.max(sd);
        if step == 179 {
            end_solid = sd;
        }
    }
    assert!(
        peak_solid <= 4.0 && peak_across <= 5.5 && end_solid <= 0.5,
        "pileup pushed car into/through 6x9 concrete barrier (peak_solid={peak_solid:.2}, peak_across={peak_across:.2}, end_solid={end_solid:.2})"
    );
}
