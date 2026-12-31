//! Sea entry over a level bed. Measure the whole box, including the wheels.
use super::*;
use living::tests::{car, fast_car, level, the};

const BED: f32 = 2400.0;

fn afloat(thin: bool, depth: i32, drop: i32) -> (Bodies, u32) {
    let mut world = Bodies::new();
    let mut low = level(&mut world);
    world.sea_level = Some(BED + depth as f32);
    low[1] = BED as i32 + depth + drop;
    let id = if thin { fast_car(&mut world, low, 2) } else { car(&mut world, low) };
    let mass = if thin { 1590.0 } else { 1680.0 };
    assert!(world.set_mass_spec(id, ballast::MassSpec { mass: Some(mass), ..Default::default() }));
    (world, id)
}

fn tick(world: &mut Bodies) {
    world.out.clear();
    world.advance(STEP);
}

fn entry(thin: bool, quay: bool) {
    let (mut world, id) = afloat(thin, 30, if quay { 28 } else { 0 });
    if quay {
        world.list[0].vel[0] = 170.0;
    }
    let sea = world.sea_level.unwrap();
    let mut last_visible = 0.0;
    let mut steepest = 0.0_f32;
    let mut entered = false;
    let mut rebound = f32::NEG_INFINITY;
    let mut lowest_roof = f32::INFINITY;
    for step in 1..=120 * 18 {
        tick(&mut world);
        let t = step as f32 * STEP;
        let b = the(&world, id);
        // Use the actual box corners, without the broadphase padding.
        let mut low = f32::INFINITY;
        let mut high = f32::NEG_INFINITY;
        for corner in 0..8 {
            let p = [0, 1, 2].map(|i| ((corner >> i) & 1) as f32 * b.size[i] as f32 - b.com[i]);
            let y = b.pos[1] - sea + turn(b.rot, p)[1];
            low = low.min(y);
            high = high.max(y);
        }
        entered |= low <= -2.0;
        if entered {
            rebound = rebound.max(low);
        }
        if high > 0.0 {
            last_visible = t;
        }
        if (2.0..=5.0).contains(&t) {
            lowest_roof = lowest_roof.min(high);
            assert!(!b.asleep);
        }
        let front = living::FRONTS[b.live.as_ref().unwrap().front as usize];
        steepest = steepest.max(-turn(b.rot, front)[1]);
    }
    let pitch = steepest.asin().to_degrees();
    let b = the(&world, id);
    let up = turn(b.rot, [0.0, 1.0, 0.0])[1];
    let bed_gap = b.aabb().min[1] - BED;
    eprintln!("thin={thin} quay={quay} last visible {last_visible}s, nose {pitch}°, rebound {rebound}, bed gap {bed_gap}, up {up}, asleep {}", b.asleep);
    assert!(entered && rebound <= -1.0, "leapt out to {rebound}");
    assert!(lowest_roof > 0.0, "lowest roof {lowest_roof} between 2 and 5 seconds");
    assert!((6.0..=12.0).contains(&last_visible), "last above water at {last_visible}s");
    assert!((15.0..=50.0).contains(&pitch), "nose down {pitch}°");
    assert!(up > 0.99 && bed_gap.abs() < 4.0, "comes to rest level on the bed");
    assert!(b.asleep);
}

#[test]
fn a_car_floats_then_goes_down_nose_first() {
    for thin in [false, true] {
        entry(thin, false);
    }
}

#[test]
fn a_car_off_a_quay_does_not_leap_back_out() {
    for thin in [true, false] {
        entry(thin, true);
    }
}

#[test]
fn deep_water_does_not_turn_the_car_over() {
    for thin in [false, true] {
        let (mut world, id) = afloat(thin, 1200, 0);
        for step in 1..=120 * 24 {
            tick(&mut world);
            let b = the(&world, id);
            assert!((0.0..=1.0).contains(&flood(b)));
            assert!(turn(b.rot, [0.0, 1.0, 0.0])[1] > 0.0, "overturned at {}s", step as f32 * STEP);
        }
        let b = the(&world, id);
        assert_eq!(flood(b), 1.0);
        assert!(b.pos[1] < BED + 900.0);
    }
}

// A flat TUN1 road with one bore centred on the test strip.
fn tunnel() {
    use crate::tunnels::{ProfileKnot, TunnelSpec, Tunnels};
    let spec = TunnelSpec {
        px_i: 0, pz_i: 4016, px_f: 0.0, pz_f: 0.0,
        ux: 1.0, uz: 0.0, vx: 0.0, vz: 1.0, len: 3000.0,
        crown: 48, entry_portal_h: 70, exit_portal_h: 70,
        entry_bore_off: 48.0, exit_bore_off: 48.0,
        entry_bore_half: 40.0, exit_bore_half: 40.0,
        approach_entry: 200.0, approach_exit: 200.0,
        knots: vec![ProfileKnot { d: 0.0, y: BED - 1.0, slope: 0.0 },
                    ProfileKnot { d: 3000.0, y: BED - 1.0, slope: 0.0 }],
        x0: 0, x1: 0, z0: 0, z1: 0,
    };
    let bytes = Tunnels { specs: vec![spec] }.encode_tun1();
    crate::bay::begin();
    // SAFETY: room reserves exactly this many writable bytes in a separate staging buffer.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), crate::bay::room(bytes.len()), bytes.len()) };
    assert_eq!(crate::bay::load_tunnels(), 1);
    assert_eq!(crate::bay::tunnel_y(781, 4064), BED as i32);
}

#[test]
fn a_ford_and_a_road_tunnel_fill_nothing() {
    for bore in [false, true] {
        if bore { tunnel(); }
        let (mut world, id) = afloat(false, 3, 0);
        if bore { world.sea_level = Some(BED + 80.0); }
        for _ in 0..120 * 4 {
            world.drive(id, 1.0, 0.0, 0.0, false, false);
            tick(&mut world);
        }
        let b = the(&world, id);
        if bore { crate::bay::clear(); }
        assert!(flood(b) < 0.02);
        assert!(b.vel[0] > 20.0, "bore={bore} velocity {:?}", b.vel);
    }
}

fn flood(b: &Body) -> f32 {
    b.live.as_ref().unwrap().vehicle().unwrap().flood
}

#[test]
fn repair_and_place_empty_it() {
    let (mut world, id) = afloat(false, 30, 0);
    for repair in [true, false] {
        for _ in 0..240 {
            tick(&mut world);
        }
        let b = the(&world, id);
        assert!(flood(b) > 0.05);
        if repair {
            assert!(world.repair(id));
        } else {
            assert!(world.place(id, world.origin.told(b.pos), b.rot));
        }
        assert_eq!(flood(the(&world, id)), 0.0);
    }
}

#[test]
fn static_lift_tracks_the_motor_front_and_the_remaining_air() {
    let (mut world, _) = afloat(false, 30, -20);
    let b = &mut world.list[0];
    let weight = G / b.inv_mass;
    for (i, front) in living::FRONTS.into_iter().enumerate() {
        let live = b.live.as_mut().unwrap();
        live.front = i as u8;
        live.vehicle_mut().unwrap().flood = 0.4;
        let buoy = float::at_rest(&world.water, world.origin, world.sea_level, b);
        assert!(cross(buoy.torque, front)[1] < 0.0, "nose {front:?} should dip");
        assert!((buoy.force[1] / weight - 1.03).abs() < 0.001);
    }
    b.live.as_mut().unwrap().vehicle_mut().unwrap().flood = 1.0;
    let sunk = float::at_rest(&world.water, world.origin, world.sea_level, b);
    assert!((sunk.force[1] / weight - 0.22).abs() < 0.001);
    assert!(crate::math::len3(sunk.torque) < weight * 0.001);
}

#[test]
fn a_local_flood_still_pushes_the_car_without_filling_it() {
    let (mut world, _) = afloat(false, 3, 0);
    for x in 750..820 {
        for z in 4050..4080 {
            world.water.seed_column(x, z, BED, 20.0, [20.0, 0.0]);
        }
    }
    let b = &mut world.list[0];
    let buoy = float::step(&world.water, world.origin, Some(BED - 20.0), b, STEP);
    assert!(buoy.force[0] > 0.0 && buoy.force[1] > 0.0);
    assert_eq!(flood(b), 0.0);
}
