use super::super::Rotorcraft;
use crate::bodies::living::surface::about;
use crate::bodies::*;
use crate::kinds::{BRICK, LEAVES, OWN, STEEL, kind};

const X: i32 = 20_000;
const Y: i32 = 2404;
const Z: i32 = 10_000;
const MOTOR: [f32; 11] = [0.0, 1.0, 120.0, 150.0, 0.0, 0.0, 40.0, 20.0, 1.5, 0.0, 150.0];

// An offset mast cell above the cabin puts the hub at the middle of [X, Y, Z].
fn craft() -> Bodies {
    let mut bodies = Bodies::new();
    let mut cells = vec![kind(STEEL, OWN); 9 * 9 * 3];
    cells.resize(9 * 9 * 4, 0);
    cells[9 * 9 * 3 + 41] = kind(STEEL, OWN);
    let id = bodies.spawn(cells, [9, 4, 9], [X - 5, Y - 4, Z - 4], false);
    assert!(bodies.motor(id, &MOTOR));
    assert!(bodies.enable_rotorcraft(id));
    assert!(bodies.drive_rotorcraft(id, 1.0, 0.0, 0.0, 0.0));
    bodies
}

fn brick(x: i32, y: i32, z: i32) -> Run {
    Run { x0: X + x, x1: X + x + 1, y: Y + y, z: Z + z, kind: kind(BRICK, OWN) }
}

// Drive the real motor at fixed poses, independent of solver impulses.
fn step(bodies: &mut Bodies) -> Rotorcraft {
    bodies.motor_of(0, STEP);
    bodies.list[0].live.as_ref().unwrap().flight().unwrap().rotorcraft.unwrap()
}

#[test]
fn one_cell_pole_between_phases_costs_rpm_only_once() {
    let mut bodies = craft();
    // The first step spans 0..18 degrees. Neither endpoint touches this pole at 9 degrees.
    bodies.change((-12..=0).map(|y| brick(44, y, 7)).collect());
    let hit = step(&mut bodies);
    assert_eq!(hit.strike, Some([X + 44, Y, Z + 7]));
    assert!(hit.rpm > 0.0 && hit.rpm < 360.0);
    bodies.change((0..=35).map(|z| brick(30, 0, z)).collect());
    for _ in 0..40 {
        let after = step(&mut bodies);
        assert_eq!(after.strike, hit.strike);
        assert_eq!(after.rpm, hit.rpm);
    }
}

#[test]
fn opposite_blade_hits_inner_span_sign() {
    let mut bodies = craft();
    bodies.change(vec![brick(-9, 0, -1)]);
    assert_eq!(step(&mut bodies).strike, Some([X - 9, Y, Z - 1]));
}

#[test]
fn tip_clips_parapet() {
    let mut bodies = craft();
    bodies.change((-6..=0).flat_map(|y| (4..10).map(move |z| brick(50, y, z))).collect());
    let [x, y, z] = step(&mut bodies).strike.expect("outer half cell of the blade");
    assert_eq!([x, y], [X + 50, Y]);
    assert!((Z + 4..Z + 10).contains(&z));
}

#[test]
fn clears_beyond_tip_below_disk_and_inside_root() {
    let mut bodies = craft();
    bodies.change(vec![brick(51, 0, 0), brick(40, -1, 6), brick(0, 0, 0)]);
    for _ in 0..24 {
        let rotor = step(&mut bodies);
        assert_eq!(rotor.strike, None);
    }
}

#[test]
fn foliage_gives_way() {
    let mut bodies = craft();
    bodies.change(vec![Run { kind: kind(LEAVES, OWN), ..brick(44, 0, 7) }]);
    assert!(bodies.ground.solid(X + 44, Y, Z + 7));
    let rotor = step(&mut bodies);
    assert_eq!(rotor.strike, None);
}

#[test]
fn hub_travel_crosses_sign_even_when_origin_changes() {
    let mut bodies = craft();
    bodies.change(vec![brick(36, 2, 18)]);
    assert_eq!(step(&mut bodies).strike, None);
    let before = bodies.origin;
    bodies.recentre_on(Origin { x: X + 130, z: Z - 97 });
    assert_ne!(bodies.origin, before);
    assert_ne!(bodies.origin, Origin::default());
    // Midway from 18 to 36 degrees the hub has risen two cells.
    bodies.list[0].pos[1] += 4.0;
    assert_eq!(step(&mut bodies).strike, Some([X + 36, Y + 2, Z + 18]));
}

#[test]
fn changing_tilt_sweeps_through_sign() {
    let mut bodies = craft();
    bodies.change(vec![brick(36, 2, 18)]);
    assert_eq!(step(&mut bodies).strike, None);
    bodies.list[0].rot = about(2, 0.12);
    assert_eq!(step(&mut bodies).strike, Some([X + 36, Y + 2, Z + 18]));
}

#[test]
fn phase_wraps_without_sweeping_the_rest_of_the_disk() {
    let mut bodies = craft();
    for _ in 0..19 {
        step(&mut bodies);
    }
    bodies.change(vec![brick(0, 0, 30)]);
    let rotor = step(&mut bodies);
    assert_eq!(rotor.rpm, 360.0);
    assert_eq!(rotor.strike, None);
    let next = step(&mut bodies);
    assert!((next.phase.to_degrees() - 18.0).abs() < 0.001);
    assert_eq!(next.strike, None);
}

#[test]
fn relocation_only_sweeps_at_the_destination() {
    let mut bodies = craft();
    step(&mut bodies);
    // A discontinuous move passes a solid wall, then the rotor reaches a new sign.
    let mut wall: Vec<_> = (-50..=50).map(|z| brick(100, 0, z)).collect();
    wall.push(brick(236, 0, 18));
    bodies.change(wall);
    bodies.list[0].pos[0] += 200.0;
    assert_eq!(step(&mut bodies).strike, Some([X + 236, Y, Z + 18]));
}

#[test]
fn parked_blades_stay_still_until_takeoff() {
    let mut bodies = craft();
    let id = bodies.list[0].id;
    assert!(bodies.drive_rotorcraft(id, 0.0, 0.0, 0.0, 0.0));
    bodies.change((-4..=4).map(|z| Run { x1: X + 4, ..brick(-5, -5, z) }).collect());
    for _ in 0..24 {
        bodies.list[0].apart = 0.0;
        bodies.list[0].vel = [0.0; 3];
        step(&mut bodies);
    }
    let parked = step(&mut bodies);
    assert_eq!(parked.rpm, 0.0);
    bodies.change((-50..=50).map(|z| brick(25, 0, z)).collect());
    let still = step(&mut bodies);
    assert_eq!(still.phase, parked.phase);
    assert_eq!(still.strike, None);
    assert!(bodies.drive_rotorcraft(id, 1.0, 0.0, 0.0, 0.0));
    assert!(step(&mut bodies).rpm > 0.0);
}

// At a half turn nlerp reaches its peak rate in the middle. Align hub travel
// with the fastest tip there and check the actual distance between samples.
#[test]
fn tip_spacing_stays_bounded_through_a_half_turn() {
    use super::{MAX_HUB_SPEED, MAX_RPM, RADIUS, intervals};
    use crate::math::len3;
    let travel = MAX_HUB_SPEED * STEP;
    let arc = MAX_RPM * std::f32::consts::TAU / 60.0 * STEP;
    let start = [0.0, 0.0, 0.0, 1.0];
    let end = [0.0, -1.0, 0.0, 0.0];
    let steps = intervals(travel, start, end, arc);
    assert!(steps <= 452, "unexpected sweep budget of {steps} intervals");
    let tip = |i: usize| {
        let t = i as f32 / steps as f32;
        let (s, c) = ((t - 0.5) * arc).sin_cos();
        let blade = turn(sleep::nlerp_short(start, end, t), [RADIUS * c, 0.0, RADIUS * s]);
        add([-travel * t, 0.0, 0.0], blade)
    };
    for i in 1..=steps {
        assert!(len3(sub(tip(i), tip(i - 1))) <= 0.5);
    }
}
