use super::*;
use crate::bodies::ballast::MassSpec;
use crate::bodies::living::tests::{car, level, person, records, spot};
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

fn body_speed(bodies: &Bodies, id: u32) -> f32 {
    let b = bodies.list.iter().find(|b| b.id == id).expect("body must exist");
    dot(b.vel, b.vel).sqrt()
}

fn body_mass(bodies: &Bodies, id: u32) -> f32 {
    let b = bodies.list.iter().find(|b| b.id == id).expect("body must exist");
    assert!(b.inv_mass > 0.0);
    1.0 / b.inv_mass
}

fn default_rig_spec() -> WreckerSpec {
    WreckerSpec {
        hinge_pivot: [781.0, 2415.0, 4063.5],
        boom_tip: [816.5, 2445.0, 4063.5],
        ball_anchor: [816.5, 2415.0, 4063.5],
        rope_len: ROPE_LEN_CELLS,
    }
}

#[test]
fn swing_hits_parked_car_with_momentum_and_attribution() {
    let (mut bodies, rig) = spawn_test_rig(false);
    // Parked car placed squarely across the ball's fast whip arc, clear of the crane chassis
    // (z = 4055..4073) and well below the boom jib (y = 2445..2447), ballasted to 1,500 kg curb mass.
    let parked = car(&mut bodies, [772, 2403, 4091]);
    assert!(bodies.set_mass_spec(
        parked,
        MassSpec {
            mass: Some(1500.0),
            ..Default::default()
        },
    ));

    // Settle both vehicles for 1.0 s with neutral controls.
    for _ in 0..120 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        bodies.drive(parked, 0.0, 0.0, 0.0, false, false);
        let _ = bodies.wrecker_slew(rig.hinge, 0.0);
        bodies.out.clear();
        bodies.advance(STEP);
        assert!(
            !records(&bodies.out, STRUCK).iter().any(|s| {
                (s[0] == rig.ball && s[1] == parked) || (s[0] == parked && s[1] == rig.ball)
            }),
            "settling must not trigger a ball/car collision"
        );
    }

    let settled_pos = spot(&bodies, parked);
    let settled_speed = body_speed(&bodies, parked);
    assert!(
        settled_speed < 2.0,
        "parked car must be settled before swing, got speed {settled_speed:.2}"
    );
    let parked_mass = body_mass(&bodies, parked);

    let mut peak_speed = 0.0f32;
    let mut max_disp = 0.0f32;
    let mut ball_car_hits = 0usize;
    let mut non_ball_rig_hits = 0usize;
    let mut max_hit_speed = 0.0f32;
    let mut max_hit_push = 0.0f32;
    let mut max_car_took = 0.0f32;

    for step_idx in 0..320 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        let cmd = if step_idx < 115 {
            -1.0
        } else if step_idx < 155 {
            0.75
        } else {
            0.0
        };
        assert!(bodies.wrecker_slew(rig.hinge, cmd));

        bodies.out.clear();
        bodies.advance(STEP);

        peak_speed = peak_speed.max(body_speed(&bodies, parked));
        let cur = spot(&bodies, parked);
        let cur_disp = ((cur[0] - settled_pos[0]).powi(2) + (cur[2] - settled_pos[2]).powi(2)).sqrt();
        max_disp = max_disp.max(cur_disp);
        for s in records(&bodies.out, STRUCK) {
            if s.len() < 12 {
                continue;
            }
            let (a, b) = (s[0], s[1]);
            if (a == rig.ball && b == parked) || (a == parked && b == rig.ball) {
                ball_car_hits += 1;
                max_hit_speed = max_hit_speed.max(f32::from_bits(s[5]));
                max_hit_push = max_hit_push.max(f32::from_bits(s[6]));
                let car_side = usize::from(b == parked);
                max_car_took = max_car_took.max(f32::from_bits(s[10 + car_side]));
            } else if ((a == rig.chassis || a == rig.boom) && b == parked)
                || (a == parked && (b == rig.chassis || b == rig.boom))
            {
                non_ball_rig_hits += 1;
            }
        }
    }

    let end_pos = spot(&bodies, parked);
    let disp = ((end_pos[0] - settled_pos[0]).powi(2) + (end_pos[2] - settled_pos[2]).powi(2)).sqrt();
    let peak_momentum = peak_speed * parked_mass;
    let joints_ok = bodies.joints.get(rig.hinge).is_some_and(|j| !j.broken)
        && bodies.joints.get(rig.rope).is_some_and(|j| !j.broken);

    eprintln!(
        "wrecker parked_car: hits={ball_car_hits}, non_ball_hits={non_ball_rig_hits}, peak_speed={peak_speed:.2}, mass={parked_mass:.1}, momentum={peak_momentum:.0}, disp={disp:.2}, hit_speed={max_hit_speed:.2}, push={max_hit_push:.0}, car_took={max_car_took:.2}, joints={joints_ok}"
    );

    assert!(joints_ok, "rig joints must survive parked car impact");
    assert_eq!(
        non_ball_rig_hits, 0,
        "only the swinging ball should strike the parked car, got {non_ball_rig_hits} chassis/boom hits"
    );
    assert!(
        ball_car_hits > 0,
        "expected STRUCK hit attribution pairing ball and parked car"
    );
    assert!(
        max_hit_speed >= living::STRUCK_FROM && max_hit_push > 0.0 && max_car_took > 1.0,
        "expected real recorded impact attribution (speed={max_hit_speed:.2}, push={max_hit_push:.1}, took={max_car_took:.2})"
    );
    assert!(
        peak_speed > 8.0 && peak_momentum > 12_000.0 && max_disp > 0.8,
        "expected real momentum transfer to parked car (speed={peak_speed:.2}, momentum={peak_momentum:.0}, disp={disp:.2}, max_disp={max_disp:.2})"
    );
}

#[test]
fn swing_hits_figure_with_momentum_and_attribution() {
    let (mut bodies, rig) = spawn_test_rig(false);
    // Stand a figure squarely in the ball's chest-high sweep arc, clear of chassis and well below boom.
    let fig = person(&mut bodies, [811, 2405, 4088], 45.0);

    for _ in 0..120 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        bodies.walk(fig, 0.0, 0.0, 0.0, 0.0, false);
        let _ = bodies.wrecker_slew(rig.hinge, 0.0);
        bodies.out.clear();
        bodies.advance(STEP);
    }

    let settled_pos = spot(&bodies, fig);
    let fig_mass = body_mass(&bodies, fig);
    let mut peak_speed = 0.0f32;
    let mut max_disp = 0.0f32;
    let mut ball_fig_hits = 0usize;
    let mut non_ball_rig_hits = 0usize;
    let mut max_hit_speed = 0.0f32;
    let mut max_hit_push = 0.0f32;
    let mut max_fig_took = 0.0f32;
    let mut min_ball_fig_dist = f32::MAX;

    for step_idx in 0..320 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        let cmd = if step_idx < 115 {
            -1.0
        } else if step_idx < 155 {
            0.75
        } else {
            0.0
        };
        assert!(bodies.wrecker_slew(rig.hinge, cmd));

        bodies.out.clear();
        bodies.advance(STEP);

        peak_speed = peak_speed.max(body_speed(&bodies, fig));
        let bp = spot(&bodies, rig.ball);
        let fp = spot(&bodies, fig);
        let cur_disp = ((fp[0] - settled_pos[0]).powi(2) + (fp[2] - settled_pos[2]).powi(2)).sqrt();
        max_disp = max_disp.max(cur_disp);
        let d = sub(bp, fp);
        min_ball_fig_dist = min_ball_fig_dist.min(dot(d, d).sqrt());

        for s in records(&bodies.out, STRUCK) {
            if s.len() < 12 {
                continue;
            }
            let (a, b, flags) = (s[0], s[1], s[9]);
            if (a == rig.ball && b == fig) || (a == fig && b == rig.ball) {
                ball_fig_hits += 1;
                // Figure flag bits: bit 3 (8) for side a, bit 4 (16) for side b.
                assert_eq!(
                    (flags & 8) != 0,
                    a == fig,
                    "figure flag bit 8 must match side a"
                );
                assert_eq!(
                    (flags & 16) != 0,
                    b == fig,
                    "figure flag bit 16 must match side b"
                );
                max_hit_speed = max_hit_speed.max(f32::from_bits(s[5]));
                max_hit_push = max_hit_push.max(f32::from_bits(s[6]));
                let fig_side = usize::from(b == fig);
                max_fig_took = max_fig_took.max(f32::from_bits(s[10 + fig_side]));
            } else if ((a == rig.chassis || a == rig.boom) && b == fig)
                || (a == fig && (b == rig.chassis || b == rig.boom))
            {
                non_ball_rig_hits += 1;
            }
        }
    }

    let end_pos = spot(&bodies, fig);
    let disp = ((end_pos[0] - settled_pos[0]).powi(2) + (end_pos[2] - settled_pos[2]).powi(2)).sqrt();
    let peak_momentum = peak_speed * fig_mass;
    let fig_alive = bodies.list.iter().any(|b| b.id == fig && b.live.is_some());
    let joints_ok = bodies.joints.get(rig.hinge).is_some_and(|j| !j.broken)
        && bodies.joints.get(rig.rope).is_some_and(|j| !j.broken);

    eprintln!(
        "wrecker figure: hits={ball_fig_hits}, non_ball_hits={non_ball_rig_hits}, min_dist={min_ball_fig_dist:.2}, peak_speed={peak_speed:.2}, mass={fig_mass:.1}, momentum={peak_momentum:.0}, disp={disp:.2}, hit_speed={max_hit_speed:.2}, push={max_hit_push:.0}, fig_took={max_fig_took:.2}, alive={fig_alive}, joints={joints_ok}"
    );

    assert!(fig_alive, "figure must remain a single living body");
    assert!(joints_ok, "rig joints must survive figure impact");
    assert_eq!(
        non_ball_rig_hits, 0,
        "only the swinging ball should strike the figure"
    );
    assert!(
        ball_fig_hits > 0,
        "expected STRUCK hit attribution pairing ball and figure (min_dist={min_ball_fig_dist:.2})"
    );
    assert!(
        max_hit_speed >= living::STRUCK_FROM && max_hit_push > 0.0 && max_fig_took > 1.0,
        "expected real recorded figure hit attribution (speed={max_hit_speed:.2}, push={max_hit_push:.1}, took={max_fig_took:.2})"
    );
    assert!(
        peak_speed > 10.0 && peak_momentum > 1_000.0 && max_disp > 0.5,
        "expected real momentum transfer to figure (speed={peak_speed:.2}, momentum={peak_momentum:.0}, disp={disp:.2}, max_disp={max_disp:.2})"
    );
}

#[test]
fn smashing_pier_collapses_unsupported_lintel_after_support_drains() {
    let (mut bodies, rig) = spawn_test_rig(false);
    let brick = kind(BRICK, OWN);

    // Narrow freestanding brick pier centered on the ball's measured impact column (x ~ 809,
    // y ~ 2420, z = 4095) carrying a wider upper lintel beam at y = 2429..2435, above direct
    // ball contact and well below the boom jib (y = 2445..2447).
    let pier_x0 = 806;
    let pier_x1 = 812;
    let lintel_x0 = 802;
    let lintel_x1 = 816;
    let lintel_y0 = 2429;
    let lintel_y1 = 2435;
    let mut runs = Vec::new();
    for y in PANEL_Y0..lintel_y0 {
        runs.push(Run {
            x0: pier_x0,
            x1: pier_x1,
            y,
            z: PANEL_Z,
            kind: brick,
        });
    }
    for y in lintel_y0..lintel_y1 {
        runs.push(Run {
            x0: lintel_x0,
            x1: lintel_x1,
            y,
            z: PANEL_Z,
            kind: brick,
        });
    }
    bodies.ground.push(Edit::Runs(runs), false, None);

    let count_box = |bodies: &mut Bodies, x0: i32, x1: i32, y0: i32, y1: i32| -> usize {
        let mut n = 0usize;
        for y in y0..y1 {
            for x in x0..x1 {
                if bodies.ground.solid(x, y, PANEL_Z) {
                    n += 1;
                }
            }
        }
        n
    };

    let lintel_total = ((lintel_x1 - lintel_x0) * (lintel_y1 - lintel_y0)) as usize;
    let pier_total = ((pier_x1 - pier_x0) * (lintel_y0 - PANEL_Y0)) as usize;

    // Settle for 1.0 s and confirm the pier + lintel stand completely intact before impact.
    for _ in 0..120 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        let _ = bodies.wrecker_slew(rig.hinge, 0.0);
        bodies.out.clear();
        bodies.advance(STEP);
    }
    assert_eq!(
        count_box(&mut bodies, pier_x0, pier_x1, PANEL_Y0, lintel_y0),
        pier_total,
        "pier must stand before swing"
    );
    assert_eq!(
        count_box(&mut bodies, lintel_x0, lintel_x1, lintel_y0, lintel_y1),
        lintel_total,
        "lintel must stand before swing"
    );

    let crushes_before = bodies.crushes;
    let mut saw_support_activity = false;
    let mut max_loose_bodies = 0usize;

    // Swing into the pier, then keep advancing until all support jobs drain and detached lintel falls.
    for step_idx in 0..480 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        let cmd = if step_idx < 115 {
            -1.0
        } else if step_idx < 155 {
            0.75
        } else {
            0.0
        };
        assert!(bodies.wrecker_slew(rig.hinge, cmd));
        bodies.out.clear();
        bodies.advance(STEP);

        if !bodies.support_jobs.is_empty() || !bodies.far.is_empty() {
            saw_support_activity = true;
        }
        let loose_count = bodies.list.iter().filter(|b| b.live.is_none()).count();
        max_loose_bodies = max_loose_bodies.max(loose_count);
    }

    // Drain any remaining support jobs cleanly.
    let mut drain_steps = 0usize;
    while (!bodies.support_jobs.is_empty() || !bodies.far.is_empty()) && drain_steps < 600 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(STEP);
        drain_steps += 1;
    }

    let pier_after = count_box(&mut bodies, pier_x0, pier_x1, PANEL_Y0, lintel_y0);
    let lintel_after = count_box(&mut bodies, lintel_x0, lintel_x1, lintel_y0, lintel_y1);
    let crushes_delta = bodies.crushes.saturating_sub(crushes_before);

    eprintln!(
        "wrecker lintel_collapse: crushes={crushes_delta}, pier={pier_after}/{pier_total}, lintel={lintel_after}/{lintel_total}, saw_support={saw_support_activity}, loose_peak={max_loose_bodies}, drain_steps={drain_steps}, pending_support={}",
        bodies.support_jobs.len() + bodies.far.len()
    );

    assert!(
        bodies.support_jobs.is_empty() && bodies.far.is_empty(),
        "support jobs must finish draining"
    );
    assert!(
        saw_support_activity,
        "smashing the pier must enqueue structural support work"
    );
    assert!(crushes_delta > 0, "expected pier impact crush");
    assert!(
        pier_after < pier_total,
        "expected pier cells smashed beneath lintel ({pier_after}/{pier_total})"
    );
    assert_eq!(
        lintel_after, 0,
        "unsupported lintel above smashed pier must fall completely once support jobs drain, left {lintel_after}/{lintel_total} cells standing"
    );
    assert!(
        max_loose_bodies > 0,
        "expected fallen masonry to become loose rigid body debris"
    );
}

#[test]
fn slow_tap_leaves_brick_intact() {
    let (mut bodies, rig) = spawn_test_rig(true);
    for _ in 0..120 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        let _ = bodies.wrecker_slew(rig.hinge, 0.0);
        bodies.out.clear();
        bodies.advance(STEP);
    }

    let bricks_before = count_panel_bricks(&mut bodies);
    let crushes_before = bodies.crushes;
    let mut min_panel_gap = f32::MAX;
    let mut max_ball_speed_near_wall = 0.0f32;

    // Gentle low-speed slew (~0.11 rad/s -> ~4 cells/s at tip, well below crush thresholds)
    // long enough for the ball to reach and gently tap PANEL_Z = 4095.
    for _ in 0..1080 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        assert!(bodies.wrecker_slew(rig.hinge, -0.08));
        bodies.out.clear();
        bodies.advance(STEP);

        let bp = spot(&bodies, rig.ball);
        // Leading +Z face of the ball is bp[2] + BALL_RADIUS + 0.5 cells.
        let gap = (PANEL_Z as f32) - (bp[2] + BALL_RADIUS as f32 + 0.5);
        min_panel_gap = min_panel_gap.min(gap);
        if gap <= 2.0 {
            max_ball_speed_near_wall = max_ball_speed_near_wall.max(body_speed(&bodies, rig.ball));
        }
    }

    let bricks_after = count_panel_bricks(&mut bodies);
    let crushes_delta = bodies.crushes.saturating_sub(crushes_before);
    let joints_ok = bodies.joints.get(rig.hinge).is_some_and(|j| !j.broken)
        && bodies.joints.get(rig.rope).is_some_and(|j| !j.broken);

    eprintln!(
        "wrecker slow_tap: min_gap={min_panel_gap:.2}, near_wall_speed={max_ball_speed_near_wall:.2}, bricks={bricks_after}/{bricks_before}, crushes={crushes_delta}, joints={joints_ok}"
    );

    assert!(joints_ok, "joints must stay intact during slow tap");
    assert!(
        min_panel_gap <= 1.0,
        "slow slew must actually bring the ball into contact with the brick panel (min_gap={min_panel_gap:.2})"
    );
    assert_eq!(
        crushes_delta, 0,
        "slow tap must trigger zero crushes (global crush thresholds preserved), got {crushes_delta}"
    );
    assert_eq!(
        bricks_after, bricks_before,
        "slow tap must leave every brick intact ({bricks_after}/{bricks_before})"
    );
}

#[test]
fn partial_assembly_rolls_back_and_rejects_invalid_inputs() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let chassis = car(&mut bodies, low);
    let (boom_cells, boom_size) = boom_grid();
    let boom = bodies.spawn(boom_cells, boom_size, [low[0] + 19, low[1] + 12, low[2] + 8], false);
    let (ball_cells, ball_size) = steel_ball_grid(BALL_RADIUS);
    let ball = bodies.spawn(ball_cells, ball_size, [812, 2406, 4059], false);
    let fig = person(&mut bodies, [840, 2405, 4060], 45.0);
    let other_car = car(&mut bodies, [860, 2403, 4055]);
    let spec = default_rig_spec();

    let boom_tough_before = bodies.list.iter().find(|b| b.id == boom).unwrap().live.as_ref().unwrap().tough;
    let ball_tough_before = bodies.list.iter().find(|b| b.id == ball).unwrap().live.as_ref().unwrap().tough;

    // Reject zero/duplicate/missing/wrong-type body IDs and invalid specs with zero side effects.
    assert!(bodies.assemble_wrecker(0, boom, ball, spec).is_none());
    assert!(bodies.assemble_wrecker(chassis, 0, ball, spec).is_none());
    assert!(bodies.assemble_wrecker(chassis, boom, 0, spec).is_none());
    assert!(bodies.assemble_wrecker(chassis, chassis, ball, spec).is_none());
    assert!(bodies.assemble_wrecker(chassis, boom, boom, spec).is_none());
    assert!(bodies.assemble_wrecker(chassis, boom, chassis, spec).is_none());
    assert!(bodies.assemble_wrecker(chassis, boom, 999_999, spec).is_none());
    assert!(bodies.assemble_wrecker(boom, other_car, ball, spec).is_none()); // non-vehicle chassis
    assert!(bodies.assemble_wrecker(fig, boom, ball, spec).is_none()); // figure chassis
    assert!(bodies.assemble_wrecker(chassis, fig, ball, spec).is_none()); // figure boom
    assert!(bodies.assemble_wrecker(chassis, boom, fig, spec).is_none()); // figure ball
    assert!(bodies.assemble_wrecker(chassis, other_car, ball, spec).is_none()); // vehicle boom
    assert!(bodies.assemble_wrecker(chassis, boom, other_car, spec).is_none()); // vehicle ball
    assert!(bodies.assemble_wrecker(chassis, boom, ball, WreckerSpec { rope_len: 0.0, ..spec }).is_none());
    assert!(bodies.assemble_wrecker(chassis, boom, ball, WreckerSpec { rope_len: -5.0, ..spec }).is_none());
    assert!(bodies.assemble_wrecker(chassis, boom, ball, WreckerSpec { rope_len: f32::NAN, ..spec }).is_none());
    assert!(bodies.assemble_wrecker(chassis, boom, ball, WreckerSpec { hinge_pivot: [f32::INFINITY, 0.0, 0.0], ..spec }).is_none());

    assert_eq!(bodies.joints.joints().len(), 0);
    assert_eq!(bodies.joints.active_count(), 0);
    assert!(!bodies.joints.body_has_active_joint(chassis));
    assert!(!bodies.joints.body_has_active_joint(boom));
    assert!(!bodies.joints.body_has_active_joint(ball));
    assert_eq!(
        bodies.list.iter().find(|b| b.id == boom).unwrap().live.as_ref().unwrap().tough,
        boom_tough_before
    );
    assert_eq!(
        bodies.list.iter().find(|b| b.id == ball).unwrap().live.as_ref().unwrap().tough,
        ball_tough_before
    );

    // Mid-assembly failure: hinge succeeds, rope returns 0 -> hinge MUST be rolled back cleanly
    // with zero dangling joints and zero motor mutation on boom/ball.
    let failed = bodies.assemble_wrecker_inner(chassis, boom, ball, spec, |_, _, _, _, _, _| 0);
    assert!(failed.is_none());
    assert_eq!(
        bodies.joints.joints().len(),
        0,
        "partial assembly failure must roll back the hinge joint completely"
    );
    assert_eq!(bodies.joints.active_count(), 0);
    assert!(!bodies.joints.body_has_active_joint(chassis));
    assert!(!bodies.joints.body_has_active_joint(boom));
    assert!(!bodies.joints.body_has_active_joint(ball));
    assert_eq!(
        bodies.list.iter().find(|b| b.id == boom).unwrap().live.as_ref().unwrap().tough,
        boom_tough_before
    );
    assert_eq!(
        bodies.list.iter().find(|b| b.id == ball).unwrap().live.as_ref().unwrap().tough,
        ball_tough_before
    );

    // Real assembly succeeds afterwards, and duplicate assembly on already-jointed attachments is rejected.
    let rig = bodies
        .assemble_wrecker(chassis, boom, ball, spec)
        .expect("clean assembly after rollback must succeed");
    assert_eq!(bodies.joints.active_count(), 2);
    assert!(
        bodies.assemble_wrecker(chassis, boom, ball, spec).is_none(),
        "duplicate assembly on already-jointed attachments must be rejected"
    );
    assert_eq!(bodies.joints.active_count(), 2);
    assert_ne!(rig.hinge, 0);
    assert_ne!(rig.rope, 0);
}

#[test]
fn wrong_and_dead_joint_handles_are_rejected() {
    let (mut bodies, rig) = spawn_test_rig(false);

    // Add a static world-anchored hinge and a fixed weld to verify wrong-kind / world-hinge rejection.
    let world_hinge = bodies.add_hinge(0, rig.chassis, [781.0, 2415.0, 4063.5], [0.0, 1.0, 0.0], [i32::MIN; 3]);
    let weld = bodies.add_fixed(rig.chassis, rig.boom, [0.0; 3], [0.0; 3], 0.0, 0.0, 0.0, 0.0);
    assert_ne!(world_hinge, 0);
    assert_ne!(weld, 0);

    // Wrong handles to slew & rope queries.
    assert!(!bodies.wrecker_slew(rig.rope, 1.0));
    assert!(!bodies.wrecker_slew(weld, 1.0));
    assert!(!bodies.wrecker_slew(world_hinge, 1.0));
    assert!(!bodies.wrecker_slew(999_999, 1.0));
    assert!(bodies.wrecker_rope_anchors_world(rig.hinge).is_none());
    assert!(bodies.wrecker_rope_anchors_world(weld).is_none());
    assert!(bodies.wrecker_rope_anchors_world(0).is_none());
    assert!(bodies.wrecker_rope_anchors_world(999_999).is_none());

    // Wrong handles passed to stop/remove must fail without mutating active rig motor or joints.
    assert!(bodies.wrecker_slew(rig.hinge, 0.8));
    let swapped = WreckerRig {
        hinge: rig.rope,
        rope: rig.hinge,
        ..rig
    };
    assert!(!bodies.wrecker_stop(swapped));
    assert!(!bodies.wrecker_remove(swapped, false));
    assert!(!bodies.wrecker_remove(WreckerRig { hinge: world_hinge, ..rig }, false));
    assert!(
        matches!(
            bodies.joints.get(rig.hinge).unwrap().kind,
            crate::joints::JointKind::Hinge(h) if h.motor.enabled
        ),
        "rejected wrong handles must not mutate active hinge motor"
    );
    assert!(bodies.joints.get(rig.hinge).is_some_and(|j| !j.broken));
    assert!(bodies.joints.get(rig.rope).is_some_and(|j| !j.broken));

    // Clean up extra test joints before testing dead-body & broken-joint rejection.
    assert!(bodies.joints.remove(world_hinge));
    assert!(bodies.joints.remove(weld));

    // Raw body removal (even without breaking the joint first) must make slew & anchor query reject.
    let boom_idx = bodies.list.iter().position(|b| b.id == rig.boom).unwrap();
    let _removed_boom = bodies.take_out(boom_idx, false);
    assert!(!bodies.wrecker_slew(rig.hinge, -1.0));
    assert!(bodies.wrecker_rope_anchors_world(rig.rope).is_none());

    // Broken joints (e.g. after vanish/detach) must also be rejected cleanly.
    let (mut bodies2, rig2) = spawn_test_rig(false);
    assert!(bodies2.vanish(rig2.ball));
    assert!(bodies2.wrecker_rope_anchors_world(rig2.rope).is_none());
    assert!(bodies2.joints.break_joint(rig2.hinge));
    assert!(!bodies2.wrecker_slew(rig2.hinge, 1.0));
}

#[test]
fn stop_on_driver_loss_releases_motor_and_chassis_drive() {
    let (mut bodies, rig) = spawn_test_rig(false);
    for _ in 0..120 {
        bodies.drive(rig.chassis, 0.0, 0.0, 0.0, false, false);
        bodies.advance(STEP);
    }

    // Actively drive chassis and slew turntable for 0.75 s.
    for _ in 0..90 {
        assert!(bodies.drive(rig.chassis, 1.0, 0.2, 0.0, false, false));
        assert!(bodies.wrecker_slew(rig.hinge, -1.0));
        bodies.out.clear();
        bodies.advance(STEP);
    }
    let speed_at_exit = body_speed(&bodies, rig.chassis);
    let boom_yaw_at_exit = bodies
        .list
        .iter()
        .find(|b| b.id == rig.boom)
        .unwrap()
        .spin[1]
        .abs();
    assert!(
        speed_at_exit > 10.0 && boom_yaw_at_exit > 0.3,
        "rig must be actively moving before driver loss (speed={speed_at_exit:.2}, boom_yaw={boom_yaw_at_exit:.2})"
    );

    // Driver leaves / loses seat -> wrecker_stop must release motor and zero chassis drive.
    assert!(bodies.wrecker_stop(rig));
    match bodies.joints.get(rig.hinge).unwrap().kind {
        crate::joints::JointKind::Hinge(h) => {
            assert!(!h.motor.enabled);
            assert_eq!(h.motor.target_vel, 0.0);
            assert_eq!(h.motor.max_effort, 0.0);
        }
        _ => panic!("expected hinge"),
    }
    assert!(
        bodies
            .list
            .iter()
            .find(|b| b.id == rig.chassis)
            .unwrap()
            .live
            .as_ref()
            .unwrap()
            .idle(),
        "chassis drive controls must be zeroed on driver loss"
    );

    // Advance without any further commands: rig slows down naturally instead of running away.
    for _ in 0..360 {
        bodies.out.clear();
        bodies.advance(STEP);
    }
    let speed_after = body_speed(&bodies, rig.chassis);
    let boom_yaw_after = bodies
        .list
        .iter()
        .find(|b| b.id == rig.boom)
        .unwrap()
        .spin[1]
        .abs();
    eprintln!(
        "wrecker driver_loss: chassis speed {speed_at_exit:.2} -> {speed_after:.2}, boom yaw {boom_yaw_at_exit:.2} -> {boom_yaw_after:.2}"
    );
    assert!(
        speed_after < speed_at_exit * 0.5,
        "chassis must decelerate after driver loss ({speed_at_exit:.2} -> {speed_after:.2})"
    );
    assert!(
        boom_yaw_after < boom_yaw_at_exit * 0.5,
        "boom slew must decay after driver loss ({boom_yaw_at_exit:.2} -> {boom_yaw_after:.2})"
    );

    // Driver loss after hinge loss still stops the live chassis cleanly, then fails once chassis is gone.
    assert!(bodies.drive(rig.chassis, 1.0, 0.0, 0.0, false, false));
    assert!(bodies.joints.break_joint(rig.hinge));
    assert!(bodies.wrecker_stop(rig));
    assert!(
        bodies
            .list
            .iter()
            .find(|b| b.id == rig.chassis)
            .unwrap()
            .live
            .as_ref()
            .unwrap()
            .idle()
    );
    assert!(bodies.vanish(rig.chassis));
    assert!(!bodies.wrecker_stop(rig));
}

#[test]
fn rig_sleeps_supported_and_wakes_cleanly_after_rest() {
    let (mut bodies, rig) = spawn_test_rig(false);
    // Place a 3-cell resting crib on the road beneath the parked ball so the undamped 3 m
    // pendulum settles cleanly onto solid support while coupled to the boom and chassis.
    let crib: Vec<Run> = (2400..2403)
        .flat_map(|y| {
            (4056..4070).map(move |z| Run {
                x0: 810,
                x1: 824,
                y,
                z,
                kind: kind(BRICK, OWN),
            })
        })
        .collect();
    bodies.ground.push(Edit::Runs(crib), false, None);

    // Advance with neutral controls until the whole rig settles to sleep naturally.
    let mut slept_step = None;
    for step_idx in 0..1800 {
        bodies.out.clear();
        bodies.advance(STEP);
        let all_asleep = [rig.chassis, rig.boom, rig.ball].iter().all(|&id| {
            bodies.list.iter().find(|b| b.id == id).is_some_and(|b| b.asleep)
        });
        if all_asleep {
            slept_step = Some(step_idx);
            break;
        }
    }
    let slept_at = slept_step.expect("rig must sleep naturally when parked at rest");
    assert_eq!(
        bodies.asleep_unsupported(),
        0,
        "sleeping rig must report zero unsupported sleepers"
    );

    // Neutral slew while already neutral & asleep must NOT spuriously wake the rig.
    assert!(bodies.wrecker_slew(rig.hinge, 0.0));
    for id in [rig.chassis, rig.boom, rig.ball] {
        assert!(
            bodies.list.iter().find(|b| b.id == id).unwrap().asleep,
            "neutral slew must not wake sleeping body {id}"
        );
    }

    // Active slew wakes chassis, boom, AND ball immediately and swings the ball clear of the crib.
    assert!(bodies.wrecker_slew(rig.hinge, -1.0));
    for id in [rig.chassis, rig.boom, rig.ball] {
        assert!(
            !bodies.list.iter().find(|b| b.id == id).unwrap().asleep,
            "active slew must wake body {id} after rest"
        );
    }

    let mut max_horiz_lag = 0.0f32;
    for _ in 0..140 {
        assert!(bodies.wrecker_slew(rig.hinge, -1.0));
        bodies.out.clear();
        bodies.advance(STEP);
        if let Some((tip, bob)) = bodies.wrecker_rope_anchors_world(rig.rope) {
            let horiz = ((bob[0] - tip[0]).powi(2) + (bob[2] - tip[2]).powi(2)).sqrt();
            max_horiz_lag = max_horiz_lag.max(horiz);
        }
    }
    eprintln!("wrecker wake_after_rest: slept_at={slept_at}, post_wake_lag={max_horiz_lag:.2}");
    assert!(
        max_horiz_lag > 3.0,
        "woken rig must swing ball after rest, got lag {max_horiz_lag:.2}"
    );
}

#[test]
fn removal_leaves_zero_dangling_constraints_and_wakes_survivors() {
    // Case 1: dismantle constraints only from a sleeping rig -> zero dangling joints, survivors wake and ball drops.
    let (mut bodies, rig) = spawn_test_rig(false);
    for _ in 0..1800 {
        bodies.out.clear();
        bodies.advance(STEP);
        if [rig.chassis, rig.boom, rig.ball]
            .iter()
            .all(|&id| bodies.list.iter().find(|b| b.id == id).unwrap().asleep)
        {
            break;
        }
    }
    let ball_y_before = spot(&bodies, rig.ball)[1];
    assert!(bodies.wrecker_remove(rig, false));
    assert!(
        bodies.joints.joints().is_empty(),
        "dismantle must leave zero joints (active or broken), left {}",
        bodies.joints.joints().len()
    );
    assert_eq!(bodies.joints.active_count(), 0);
    for id in [rig.chassis, rig.boom, rig.ball] {
        assert!(!bodies.joints.body_has_active_joint(id));
        assert!(
            !bodies.list.iter().find(|b| b.id == id).unwrap().asleep,
            "surviving body {id} must wake on rig dismantle"
        );
    }
    assert_eq!(bodies.asleep_unsupported(), 0);
    assert!(!bodies.wrecker_slew(rig.hinge, 1.0));
    assert!(bodies.wrecker_rope_anchors_world(rig.rope).is_none());
    assert!(!bodies.wrecker_remove(rig, false), "second dismantle must be a no-op");

    // Stepping lets the detached hanging ball fall freely onto the road.
    for _ in 0..60 {
        bodies.out.clear();
        bodies.advance(STEP);
    }
    let ball_y_after = spot(&bodies, rig.ball)[1];
    assert!(
        ball_y_after < ball_y_before - 1.5,
        "detached ball must fall under gravity ({ball_y_before:.2} -> {ball_y_after:.2})"
    );
    assert_eq!(bodies.asleep_unsupported(), 0);

    // Case 2: full removal after partial body death (broken rope already left behind by vanish).
    let (mut bodies2, rig2) = spawn_test_rig(false);
    assert!(bodies2.vanish(rig2.ball));
    assert!(bodies2.wrecker_remove(rig2, true));
    assert!(
        bodies2.joints.joints().is_empty(),
        "full removal must clear both active and broken joints, left {}",
        bodies2.joints.joints().len()
    );
    assert_eq!(bodies2.joints.active_count(), 0);
    for id in [rig2.chassis, rig2.boom, rig2.ball] {
        assert!(!bodies2.joints.body_has_active_joint(id));
        assert!(
            !bodies2.list.iter().any(|b| b.id == id),
            "full removal must vanish body {id}"
        );
    }
    assert!(!bodies2.wrecker_remove(rig2, true), "repeat full removal must be a no-op");
    for _ in 0..30 {
        bodies2.out.clear();
        bodies2.advance(STEP);
    }
    assert_eq!(bodies2.asleep_unsupported(), 0);
}
