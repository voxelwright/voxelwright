use super::*;
use crate::bodies::ballast::MassSpec;
use crate::bodies::living::tests::{car, level, records, spot};
use crate::kinds::{BRICK, OWN, STEEL, kind};

const CHASSIS_MASS_KG: f32 = 30_000.0;
const ROPE_LEN_CELLS: f32 = 30.0;
const BALL_RADIUS: usize = 4;
const PANEL_X0: i32 = 768;
const PANEL_X1: i32 = 832;
const PANEL_Y0: i32 = 2400;
const PANEL_Y1: i32 = 2428;
const PANEL_Z: i32 = 4095;

/// Solid voxel steel sphere of radius `radius` cells (`[2*radius + 1; 3]`, 257 solid cells at radius 4).
fn steel_ball_grid(radius: usize) -> (Vec<Kind>, [usize; 3]) {
    let side = radius * 2 + 1;
    let size = [side, side, side];
    let mut cells = vec![0; side * side * side];
    let c = radius as f32;
    let r2 = c * c;
    let steel = kind(STEEL, OWN);
    for y in 0..side {
        let dy = y as f32 - c;
        for z in 0..side {
            let dz = z as f32 - c;
            for x in 0..side {
                let dx = x as f32 - c;
                if dx * dx + dy * dy + dz * dz <= r2 {
                    cells[x + side * (z + side * y)] = steel;
                }
            }
        }
    }
    (cells, size)
}

/// L-shaped steel crane jib clear above the chassis roof (`y = 2415..2447`).
fn boom_grid() -> (Vec<Kind>, [usize; 3]) {
    let size = [40usize, 32, 2];
    let mut cells = vec![0; size[0] * size[1] * size[2]];
    let steel = kind(STEEL, OWN);
    let mut set = |x: usize, y: usize, z: usize| {
        cells[x + size[0] * (z + size[2] * y)] = steel;
    };
    // Vertical turntable mast column above chassis center.
    for y in 0..30 {
        for z in 0..2 {
            for x in 1..3 {
                set(x, y, z);
            }
        }
    }
    // Horizontal outboard jib arm well above the brick panel.
    for y in 30..32 {
        for z in 0..2 {
            for x in 0..40 {
                set(x, y, z);
            }
        }
    }
    (cells, size)
}

fn place_brick_panel(bodies: &mut Bodies) {
    let brick = kind(BRICK, OWN);
    let runs: Vec<Run> = (PANEL_Y0..PANEL_Y1)
        .map(|y| Run {
            x0: PANEL_X0,
            x1: PANEL_X1,
            y,
            z: PANEL_Z,
            kind: brick,
        })
        .collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
}

fn count_panel_bricks(bodies: &mut Bodies) -> usize {
    let mut intact = 0usize;
    for y in PANEL_Y0..PANEL_Y1 {
        for x in PANEL_X0..PANEL_X1 {
            if bodies.ground.solid(x, y, PANEL_Z) {
                intact += 1;
            }
        }
    }
    intact
}

/// Spawns an identical demolition rig on `living::tests::level` with optional 1-cell brick panel.
fn spawn_test_rig(with_panel: bool) -> (Bodies, WreckerRig) {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies); // [760, 2403, 4055]
    if with_panel {
        place_brick_panel(&mut bodies);
    }

    // 1. Heavy ballasted four-foot chassis taking Bodies::drive.
    let chassis = car(&mut bodies, low);
    assert!(bodies.set_mass_spec(
        chassis,
        MassSpec {
            mass: Some(CHASSIS_MASS_KG),
            com: Some([21.0, 3.0, 9.0]),
            ..Default::default()
        },
    ));
    assert!(bodies.set_traits(chassis, 0.0, 1.0));

    // 2. Clear-of-hull boom above chassis roof (chassis top at spawn is y = 2413; boom starts at y = 2415).
    let (boom_cells, boom_size) = boom_grid();
    let boom_low = [low[0] + 19, low[1] + 12, low[2] + 8]; // [779, 2415, 4063], center z = 4064.0
    let boom = bodies.spawn(boom_cells, boom_size, boom_low, false);
    assert_ne!(boom, 0);

    // 3. Heavy voxel steel sphere (radius 4 cells, 257 > 60 solid cells) hung directly beneath boom tip.
    let (ball_cells, ball_size) = steel_ball_grid(BALL_RADIUS);
    let solid_ball_cells = ball_cells.iter().filter(|&&k| k != 0).count();
    assert!(
        solid_ball_cells > 60,
        "wrecking ball must have > 60 solid cells, got {solid_ball_cells}"
    );
    // Tip at x = 816.5, y = 2445.0, z = 4063.5; ball top anchor 30 cells below at y = 2415.0.
    let ball_low = [812, 2406, 4059]; // center [816.5, 2410.5, 4063.5], top pole y = 2415.0
    let ball = bodies.spawn(ball_cells, ball_size, ball_low, false);
    assert_ne!(ball, 0);

    let spec = WreckerSpec {
        hinge_pivot: [781.0, 2415.0, 4063.5],
        boom_tip: [816.5, 2445.0, 4063.5],
        ball_anchor: [816.5, 2415.0, 4063.5],
        rope_len: ROPE_LEN_CELLS,
    };
    let rig = bodies
        .assemble_wrecker(chassis, boom, ball, spec)
        .expect("rig assembly must succeed");
    (bodies, rig)
}

struct SwingOutcome {
    bricks_before: usize,
    bricks_after: usize,
    crushes_delta: u32,
    max_horiz_lag: f32,
    max_anchor_dist: f32,
    panel_contacts: usize,
    joints_intact: bool,
}

fn run_swing_scenario(commanded: bool) -> SwingOutcome {
    let (mut bodies, rig) = spawn_test_rig(true);

    // Hold still through settling (1.0 s = 120 steps at 120 Hz).
    for _ in 0..120 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        let _ = bodies.wrecker_slew(rig.hinge, 0.0);
        bodies.out.clear();
        bodies.advance(STEP);
    }

    let bricks_before = count_panel_bricks(&mut bodies);
    let expected_bricks = ((PANEL_X1 - PANEL_X0) * (PANEL_Y1 - PANEL_Y0)) as usize;
    assert_eq!(
        bricks_before, expected_bricks,
        "settling must not disturb the brick panel"
    );
    let crushes_before = bodies.crushes;

    let mut max_horiz_lag = 0.0f32;
    let mut max_anchor_dist = 0.0f32;
    let mut panel_contacts = 0usize;

    // Advance 360 * STEP (3.0 s): slew toward panel, reverse briefly to brake/whip the boom, then release neutral.
    for step_idx in 0..360 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        let cmd = if !commanded {
            0.0
        } else if step_idx < 115 {
            -1.0
        } else if step_idx < 155 {
            0.75
        } else {
            0.0
        };
        let _ = bodies.wrecker_slew(rig.hinge, cmd);

        bodies.out.clear();
        bodies.advance(STEP);

        if let Some((tip, bob)) = bodies.wrecker_rope_anchors_world(rig.rope) {
            let dx = bob[0] - tip[0];
            let dy = bob[1] - tip[1];
            let dz = bob[2] - tip[2];
            let horiz = (dx * dx + dz * dz).sqrt();
            let dist = (dx * dx + dy * dy + dz * dz).sqrt();
            max_horiz_lag = max_horiz_lag.max(horiz);
            max_anchor_dist = max_anchor_dist.max(dist);
        }

        for s in records(&bodies.out, STRUCK) {
            if s.len() >= 5 && s[0] == rig.ball && s[1] == 0 {
                let hx = f32::from_bits(s[2]);
                let hy = f32::from_bits(s[3]);
                let hz = f32::from_bits(s[4]);
                if hx >= (PANEL_X0 - 4) as f32
                    && hx <= (PANEL_X1 + 4) as f32
                    && hy >= (PANEL_Y0 - 2) as f32
                    && hy <= (PANEL_Y1 + 4) as f32
                    && (hz - PANEL_Z as f32).abs() <= 4.0
                {
                    panel_contacts += 1;
                }
            }
        }
    }

    let bricks_after = count_panel_bricks(&mut bodies);
    let hinge_ok = bodies.joints.get(rig.hinge).is_some_and(|j| !j.broken);
    let rope_ok = bodies.joints.get(rig.rope).is_some_and(|j| !j.broken);

    SwingOutcome {
        bricks_before,
        bricks_after,
        crushes_delta: bodies.crushes.saturating_sub(crushes_before),
        max_horiz_lag,
        max_anchor_dist,
        panel_contacts,
        joints_intact: hinge_ok && rope_ok,
    }
}

#[test]
fn slew_breaks_brick() {
    let active = run_swing_scenario(true);
    let neutral = run_swing_scenario(false);
    let active_removed = active.bricks_before.saturating_sub(active.bricks_after);
    let neutral_removed = neutral.bricks_before.saturating_sub(neutral.bricks_after);

    eprintln!(
        "wrecker slew_breaks_brick: active(removed={active_removed}, crushes={}, contacts={}, lag={:.2}, rope={:.2}, joints={}) neutral(removed={neutral_removed}, crushes={}, lag={:.2}, rope={:.2}, joints={})",
        active.crushes_delta,
        active.panel_contacts,
        active.max_horiz_lag,
        active.max_anchor_dist,
        active.joints_intact,
        neutral.crushes_delta,
        neutral.max_horiz_lag,
        neutral.max_anchor_dist,
        neutral.joints_intact,
    );

    assert!(active.joints_intact, "active slew must keep both rig joints intact");
    assert!(
        active.max_horiz_lag > 3.0,
        "expected lagging pendulum swing (horizontal bob-to-tip offset > 3 cells), got {:.2}",
        active.max_horiz_lag
    );
    assert!(
        active.max_anchor_dist <= 32.0,
        "rope anchor distance must stay <= 32 cells, got {:.2}",
        active.max_anchor_dist
    );
    assert!(
        active.panel_contacts > 0,
        "expected ball/world contact at the brick panel"
    );
    assert!(
        active.crushes_delta > 0,
        "expected Bodies::crushes to advance, got delta {}",
        active.crushes_delta
    );
    assert!(
        active_removed >= 1,
        "expected >= 1 brick cell removed from panel, got {active_removed}"
    );

    // Neutral twin from identical start pose must leave every brick standing.
    assert!(neutral.joints_intact, "neutral twin must keep both rig joints intact");
    assert_eq!(
        neutral_removed, 0,
        "neutral twin must leave every brick intact, removed {neutral_removed}"
    );
    assert_eq!(
        neutral.crushes_delta, 0,
        "neutral twin must trigger zero crushes, got {}",
        neutral.crushes_delta
    );

    // Separate throttle check on clear road: > 5 cells chassis travel with both joints intact.
    let (mut road_bodies, road_rig) = spawn_test_rig(false);
    for _ in 0..120 {
        road_bodies.drive(road_rig.chassis, 0.0, 0.0, 0.0, false, false);
        road_bodies.advance(STEP);
    }
    let start_pos = spot(&road_bodies, road_rig.chassis);
    for _ in 0..240 {
        road_bodies.drive(road_rig.chassis, 1.0, 0.0, 0.0, false, false);
        road_bodies.advance(STEP);
    }
    let end_pos = spot(&road_bodies, road_rig.chassis);
    let travel = ((end_pos[0] - start_pos[0]).powi(2) + (end_pos[2] - start_pos[2]).powi(2)).sqrt();
    let road_hinge_ok = road_bodies.joints.get(road_rig.hinge).is_some_and(|j| !j.broken);
    let road_rope_ok = road_bodies.joints.get(road_rig.rope).is_some_and(|j| !j.broken);
    eprintln!(
        "wrecker clear_road_drive: travel={travel:.2} cells, hinge_ok={road_hinge_ok}, rope_ok={road_rope_ok}"
    );
    assert!(
        travel > 5.0,
        "expected > 5 cells of chassis travel under throttle on clear road, got {travel:.2}"
    );
    assert!(
        road_hinge_ok && road_rope_ok,
        "both rig joints must stay intact while driving"
    );
}

#[test]
fn slew_command_clamps_wakes_and_releases_at_neutral() {
    let (mut bodies, rig) = spawn_test_rig(false);

    // Non-finite commands and wrong joint kinds must be rejected without mutating motor state.
    assert!(!bodies.wrecker_slew(rig.hinge, f32::NAN));
    assert!(!bodies.wrecker_slew(rig.hinge, f32::INFINITY));
    assert!(!bodies.wrecker_slew(rig.hinge, f32::NEG_INFINITY));
    assert!(!bodies.wrecker_slew(rig.rope, 1.0));
    assert!(!bodies.wrecker_slew(0, 1.0));

    // Put both hinge endpoints to sleep, then send an over-range command: must clamp speed,
    // bound torque, and wake both ends.
    for b in &mut bodies.list {
        if b.id == rig.chassis || b.id == rig.boom {
            b.asleep = true;
        }
    }
    assert!(bodies.wrecker_slew(rig.hinge, 4.5));
    let motor = match bodies.joints.get(rig.hinge).unwrap().kind {
        crate::joints::JointKind::Hinge(h) => h.motor,
        _ => panic!("expected hinge joint"),
    };
    assert!(motor.enabled);
    assert!((motor.target_vel - SLEW_MAX_SPEED).abs() < 1e-6);
    assert!((motor.max_effort - SLEW_MAX_TORQUE).abs() < 1e-3);
    assert!(!bodies.list.iter().find(|b| b.id == rig.chassis).unwrap().asleep);
    assert!(!bodies.list.iter().find(|b| b.id == rig.boom).unwrap().asleep);

    // Negative over-range command clamps symmetrically.
    assert!(bodies.wrecker_slew(rig.hinge, -9.0));
    let motor = match bodies.joints.get(rig.hinge).unwrap().kind {
        crate::joints::JointKind::Hinge(h) => h.motor,
        _ => panic!("expected hinge joint"),
    };
    assert!(motor.enabled);
    assert!((motor.target_vel + SLEW_MAX_SPEED).abs() < 1e-6);

    // Neutral releases the motor cleanly.
    assert!(bodies.wrecker_slew(rig.hinge, 0.0));
    let motor = match bodies.joints.get(rig.hinge).unwrap().kind {
        crate::joints::JointKind::Hinge(h) => h.motor,
        _ => panic!("expected hinge joint"),
    };
    assert!(!motor.enabled);
    assert_eq!(motor.target_vel, 0.0);
    assert_eq!(motor.max_effort, 0.0);
}
