use crate::bodies::living::FlyerState;
use crate::bodies::living::surface::about;
use crate::bodies::living::tests::{clearance, spot, the, tipped};
use crate::bodies::*;
use crate::kinds::{BRICK, OWN, STEEL, kind};

const X: i32 = 20_000;
const Z: i32 = 10_000;
const TOP: i32 = 2400;
const MOTOR: [f32; 11] = [0.0, 1.0, 120.0, 150.0, 0.0, 0.0, 40.0, 20.0, 1.5, 0.0, 150.0];

fn roof(slope: bool) -> Vec<Run> {
    (-12..24).map(|z| Run {
        x0: X - 12, x1: X + 32, y: TOP - 1 + i32::from(slope && z >= 6), z: Z + z, kind: kind(BRICK, OWN),
    }).collect()
}

// Two narrow runners inset from both ends of a wider cabin.
fn craft(runs: Vec<Run>, height: i32) -> (Bodies, u32) {
    let mut bodies = Bodies::new();
    bodies.change(runs);
    let size = [20, 6, 12];
    let mut cells = vec![0; 20 * 6 * 12];
    for y in 0..6 {
        for z in 0..12 {
            for x in 0..20 {
                if y >= 2 || ([1, 10].contains(&z) && (3..17).contains(&x)) {
                    cells[x + 20 * (z + 12 * y)] = kind(STEEL, OWN);
                }
            }
        }
    }
    let id = bodies.spawn(cells, size, [X, TOP + height, Z], false);
    assert!(bodies.motor(id, &MOTOR));
    assert!(bodies.enable_rotorcraft(id));
    (bodies, id)
}

fn flight(bodies: &Bodies, id: u32) -> &FlyerState {
    the(bodies, id).live.as_ref().unwrap().flight().unwrap()
}

fn fly(bodies: &mut Bodies, id: u32, collective: f32, steps: usize) {
    for _ in 0..steps {
        assert!(bodies.drive_rotorcraft(id, collective, 0.0, 0.0, 0.0));
        bodies.out.clear();
        bodies.advance(STEP);
    }
}

fn park(slope: bool) -> (Bodies, u32) {
    let (mut bodies, id) = craft(roof(slope), 4);
    fly(&mut bodies, id, 1.0, 45);
    assert!(flight(&bodies, id).aloft && spot(&bodies, id)[1] > TOP as f32 + 9.0);
    fly(&mut bodies, id, -0.25, 360);
    let b = the(&bodies, id);
    assert!(!flight(&bodies, id).aloft, "still powered at {:?}, tilt {}°, velocity {:?}, apart {}",
        spot(&bodies, id), tipped(b), b.vel, b.apart);
    assert_eq!(flight(&bodies, id).rotorcraft.unwrap().thrust, 0.0);
    fly(&mut bodies, id, 0.0, 360);
    let rest = spot(&bodies, id);
    assert!(the(&bodies, id).asleep);
    assert!(clearance(&mut bodies, id).abs() < 0.15);
    fly(&mut bodies, id, 0.0, 240);
    assert_eq!(spot(&bodies, id), rest);
    (bodies, id)
}

#[test]
fn parks_on_level_skids_and_takes_off_again() {
    let (mut bodies, id) = park(false);
    let rest = spot(&bodies, id);
    fly(&mut bodies, id, 1.0, 90);
    assert!(flight(&bodies, id).aloft && spot(&bodies, id)[1] > rest[1] + 5.0);
}

#[test]
fn settles_across_a_one_cell_roof_step() {
    let (bodies, id) = park(true);
    let tilt = tipped(the(&bodies, id));
    assert!((3.0..9.0).contains(&tilt), "resting tilt {tilt}°");
}

#[test]
fn cutting_the_roof_wakes_and_restarts_the_rotor() {
    let (mut bodies, id) = park(false);
    let rest = spot(&bodies, id);
    let mut cut = roof(false);
    for r in &mut cut {
        r.kind = 0;
    }
    bodies.change(cut);
    assert!(!the(&bodies, id).asleep);
    bodies.advance(STEP);
    assert!(flight(&bodies, id).aloft && flight(&bodies, id).rotorcraft.unwrap().thrust > 0.0);
    fly(&mut bodies, id, 0.0, 240);
    assert!(spot(&bodies, id)[1] > rest[1] - 5.0 && the(&bodies, id).vel[1].abs() < 1.0);
}

// Hold a pose and a recent contact through repeated motor steps. This isolates the
// landing decision from the solver pushing a craft away from a wall or over an edge.
fn sample(bodies: &mut Bodies, id: u32, sink: f32, steps: usize) {
    for _ in 0..steps {
        bodies.list[0].apart = 0.0;
        bodies.list[0].vel[1] = -sink;
        assert!(bodies.drive_rotorcraft(id, -0.25, 0.0, 0.0, 0.0));
        bodies.motor_of(0, STEP);
    }
}

fn approaching(runs: Vec<Run>) -> (Bodies, u32) {
    let (mut bodies, id) = craft(runs, 0);
    assert!(bodies.drive_rotorcraft(id, 1.0, 0.0, 0.0, 0.0));
    bodies.motor_of(0, STEP);
    (bodies, id)
}

#[test]
fn wall_edge_and_air_do_not_count_as_a_landing() {
    let walls = (TOP - 1..TOP + 6).flat_map(|y| [Z + 1, Z + 10].map(|z| Run {
        x0: X - 10, x1: X + 30, y, z, kind: kind(BRICK, OWN),
    })).collect();
    let mut edge = roof(false);
    edge.retain(|r| r.z < Z + 6);
    for (runs, height) in [(walls, 0.0), (edge, 0.0), (roof(false), 0.5)] {
        let (mut bodies, id) = approaching(runs);
        bodies.list[0].pos[1] += height;
        sample(&mut bodies, id, 0.0, 60);
        assert!(flight(&bodies, id).aloft);
    }
}

#[test]
fn hovering_within_probe_reach_needs_real_contact() {
    let (mut bodies, id) = approaching(roof(false));
    bodies.list[0].pos[1] += 0.1;
    let live = bodies.list[0].live.as_mut().unwrap();
    live.flight_mut().unwrap().rotorcraft.as_mut().unwrap().thrust = G;
    bodies.list[0].vel = [0.0; 3];
    fly(&mut bodies, id, 0.0, 60);
    assert!(flight(&bodies, id).aloft);
    assert!(clearance(&mut bodies, id) > 0.05);
}

#[test]
fn yawed_skids_need_all_four_patches_after_an_origin_shift() {
    let (mut bodies, id) = approaching(roof(false));
    assert_ne!(bodies.origin, Origin::default());
    bodies.list[0].rot = about(1, std::f32::consts::FRAC_PI_2);
    let mut patch = Run { x0: X + 14, x1: X + 15, y: TOP - 1, z: Z + 12, kind: 0 };
    bodies.change(vec![patch]);
    sample(&mut bodies, id, 0.0, 60);
    assert!(flight(&bodies, id).aloft, "one end of a runner is hanging");
    patch.kind = kind(BRICK, OWN);
    bodies.change(vec![patch]);
    sample(&mut bodies, id, 0.0, 60);
    assert!(!flight(&bodies, id).aloft);
}

#[test]
fn too_steep_even_with_both_runners_supported() {
    let mut steep = roof(true);
    for row in &mut steep {
        if row.y == TOP {
            row.y += 2;
        }
    }
    let (mut bodies, id) = approaching(steep);
    // Three cells of rise across the nine cells between runner centres.
    let angle = -(3.0_f32 / 9.0).asin();
    let b = &mut bodies.list[0];
    b.rot = about(0, angle);
    b.pos[1] = TOP as f32 + 1.5 + angle.cos() * b.com[1];
    let landing = flight(&bodies, id).rotorcraft.unwrap().landing;
    assert!(landing.supported(&bodies.list[0], &mut bodies.ground, bodies.origin));
    sample(&mut bodies, id, 0.0, 60);
    assert!(flight(&bodies, id).aloft);
}

#[test]
fn only_continuous_gentle_support_counts_toward_touchdown() {
    let (mut bodies, id) = approaching(roof(false));
    sample(&mut bodies, id, 0.0, 10);
    assert!(flight(&bodies, id).aloft);
    sample(&mut bodies, id, 16.0, 60);
    assert!(flight(&bodies, id).aloft);
    sample(&mut bodies, id, 0.0, 10);
    assert!(flight(&bodies, id).aloft);
    sample(&mut bodies, id, 0.0, 50);
    assert!(!flight(&bodies, id).aloft);
}
