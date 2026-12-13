use std::f32::consts::PI;
use super::math::*;
use super::*;
use std::time::Instant;

const G: f32 = 98.0;
const DT: f32 = 1.0 / 120.0;

fn body_kinetic_energy(b: &SolverBody) -> f32 {
    if b.is_static() {
        return 0.0;
    }
    let mass = 1.0 / b.inv_mass;
    let lin_ke = 0.5 * mass * v_len_sq(b.vel);
    let i_world = m3_inv(&b.inv_inertia_world);
    let ang_ke = 0.5 * v_dot(b.spin, m3_mul_v(&i_world, b.spin));
    lin_ke + ang_ke
}

fn body_total_energy(b: &SolverBody, g: f32) -> f32 {
    if b.is_static() {
        return 0.0;
    }
    let mass = 1.0 / b.inv_mass;
    body_kinetic_energy(b) + mass * g * b.pos[1]
}

#[test]
fn pendulum_ball_and_hinge_conservation() {
    // Test BOTH Ball and Hinge pendulums over 5 full seconds at 120 Hz (600 steps):
    // anchor drift < 0.02 cells and mechanical energy conserved cleanly.
    let pivot = [0.0, 50.0, 0.0];
    let arm = 20.0;
    let mass = 10.0;
    let cfg = SolverConfig::default();

    for is_hinge in [false, true] {
        let mut bodies = vec![SolverBody::dynamic_box(
            1,
            [arm, pivot[1], 0.0],
            mass,
            [1.5, 1.5, 1.5],
        )];
        let mut set = JointSet::new();
        let local_b = [-arm, 0.0, 0.0];
        if is_hinge {
            let hj = HingeJoint::new([0.0, 0.0, 1.0], [0.0, 0.0, 1.0]);
            set.add(Joint::hinge(0, 1, pivot, local_b, hj));
        } else {
            set.add(Joint::ball(0, 1, pivot, local_b, BallJoint::default()));
        }

        let e0 = body_total_energy(&bodies[0], G);
        let mut max_drift = 0.0f32;
        let mut max_energy_rel_err = 0.0f32;
        let mut min_y = f32::MAX;
        let mut crossed_bottom = 0u32;
        let mut prev_x = bodies[0].pos[0];

        for _ in 0..600 {
            let events = set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
            assert!(events.is_empty());

            let b = &bodies[0];
            let anchor_b = v_add(b.pos, quat_rotate(b.rot, local_b));
            let drift = v_len(v_sub(anchor_b, pivot));
            max_drift = max_drift.max(drift);
            min_y = min_y.min(b.pos[1]);
            if prev_x > 0.0 && b.pos[0] <= 0.0 {
                crossed_bottom += 1;
            }
            prev_x = b.pos[0];

            let e = body_total_energy(b, G);
            let ref_swing_e = mass * G * arm; // Full potential-to-kinetic swing scale.
            let rel_err = (e - e0).abs() / ref_swing_e;
            max_energy_rel_err = max_energy_rel_err.max(rel_err);
            assert!(b.pos.iter().all(|v| v.is_finite()));
        }

        let label = if is_hinge { "Hinge" } else { "Ball" };
        eprintln!(
            "{label} pendulum (5s @ 120Hz): max_drift={max_drift:.5} cells, max_energy_err={:.2}%, crossings={crossed_bottom}",
            max_energy_rel_err * 100.0
        );
        assert!(
            max_drift < 0.02,
            "{label} pendulum anchor drift {max_drift:.5} >= 0.02 cells"
        );
        assert!(
            min_y < pivot[1] - arm * 0.95,
            "{label} pendulum did not swing through bottom: min_y={min_y:.3}"
        );
        assert!(
            crossed_bottom >= 1,
            "{label} pendulum did not complete swings (crossings={crossed_bottom})"
        );
        assert!(
            max_energy_rel_err < 0.05,
            "{label} pendulum energy drifted by {:.2}%",
            max_energy_rel_err * 100.0
        );
    }
}

#[test]
fn truck_towing_safe_unilateral_rope_and_snap() {
    // Heavy truck (mass 2000) towing a safe (mass 200) via unilateral Rope cable (max_dist 30):
    // 1. Slack when dist < 30 -> safe stays completely untouched.
    // 2. Goes taut at dist == 30 -> smoothly transfers momentum without exploding.
    // 3. Exceeding break_force snaps cleanly and emits JointEvent::Broken.
    let cfg = SolverConfig::default();
    let max_dist = 30.0;

    // Part A: Slack -> taut towing momentum transfer (unbreakable).
    {
        let mut truck = SolverBody::dynamic_box(1, [15.0, 0.0, 0.0], 2000.0, [15.0, 8.0, 8.0]);
        truck.vel = [40.0, 0.0, 0.0];
        let safe = SolverBody::dynamic_box(2, [0.0, 0.0, 0.0], 200.0, [4.0, 4.0, 4.0]);
        let mut bodies = vec![truck, safe];

        let mut set = JointSet::new();
        set.add(Joint::rope(1, 2, ZERO3, ZERO3, max_dist));

        // Step while slack (initial dist = 15.0, closing gap at 40 cells/s -> slack for ~0.35 s = 42 steps).
        for _ in 0..36 {
            set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
        }
        let dist_slack = v_len(v_sub(bodies[1].pos, bodies[0].pos));
        assert!(dist_slack < max_dist, "expected still slack, dist={dist_slack}");
        assert!(
            v_len(bodies[1].vel) < 1e-4,
            "safe moved while rope was slack: vel={:?}",
            bodies[1].vel
        );

        // Continue stepping past taut engagement for 1.5 seconds.
        let mut max_stretch = 0.0f32;
        for _ in 0..180 {
            set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
            let dist = v_len(v_sub(bodies[1].pos, bodies[0].pos));
            max_stretch = max_stretch.max((dist - max_dist).max(0.0));
            assert!(bodies[0].vel.iter().all(|v| v.is_finite()));
            assert!(bodies[1].vel.iter().all(|v| v.is_finite()));
        }

        // Expected common velocity by conservation of momentum: 2000*40 / (2000 + 200) = 36.3636 cells/s.
        let expected_v = (2000.0 * 40.0) / 2200.0;
        assert!(
            bodies[1].vel[0] > expected_v * 0.85 && bodies[1].vel[0] < expected_v * 1.15,
            "safe velocity {:.3} did not track towed speed {:.3}",
            bodies[1].vel[0],
            expected_v
        );
        assert!(
            (bodies[0].vel[0] - expected_v).abs() < 4.0,
            "truck velocity {:.3} diverged from momentum conservation {:.3}",
            bodies[0].vel[0],
            expected_v
        );
        assert!(
            max_stretch < 1.5,
            "taut tow cable stretched excessively: {max_stretch:.3} cells"
        );
    }

    // Part B: 100:1 mass ratio + snap when break_force is exceeded.
    {
        let mut truck = SolverBody::dynamic_box(1, [30.0, 0.0, 0.0], 2000.0, [15.0, 8.0, 8.0]);
        truck.vel = [120.0, 0.0, 0.0];
        let safe = SolverBody::dynamic_box(2, [0.0, 0.0, 0.0], 200.0, [4.0, 4.0, 4.0]);
        let mut bodies = vec![truck, safe];

        let mut set = JointSet::new();
        let break_force = 50_000.0;
        let rope_id = set.add(
            Joint::rope(1, 2, ZERO3, ZERO3, max_dist).with_break(break_force, f32::INFINITY),
        );

        let mut broken_event = None;
        for _ in 0..30 {
            let events = set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
            for ev in events {
                if broken_event.is_none() {
                    broken_event = Some(ev);
                }
            }
        }
        match broken_event {
            Some(JointEvent::Broken { id, impulse }) => {
                assert_eq!(id, rope_id);
                assert!(
                    impulse / DT > break_force,
                    "expected breaking force > {break_force}, got {}",
                    impulse / DT
                );
            }
            None => panic!("expected tow rope to snap under high impulse"),
        }
        assert!(set.get(rope_id).unwrap().broken);

        // After snapping, further separation applies zero force to the safe.
        let vel_after_snap = bodies[1].vel;
        for _ in 0..20 {
            let events = set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
            assert!(events.is_empty());
        }
        assert!(
            v_len(v_sub(bodies[1].vel, vel_after_snap)) < 1e-4,
            "broken rope continued pulling safe"
        );
    }
}

#[test]
fn winch_reels_suspended_crate_upward_against_gravity() {
    let anchor = [0.0, 60.0, 0.0];
    let start_y = 20.0;
    let start_len = anchor[1] - start_y; // 40 cells
    let reel_speed = 10.0; // cells/s upward
    let min_len = 10.0;

    let mut bodies = vec![SolverBody::dynamic_box(1, [0.0, start_y, 0.0], 50.0, [3.0, 3.0, 3.0])];
    let mut set = JointSet::new();
    let winch_id = set.add(Joint::winch(0, 1, anchor, ZERO3, start_len, reel_speed, min_len));
    let cfg = SolverConfig::default();

    // Reel for 2.0 seconds -> crate should lift ~20 cells smoothly (y: 20 -> 40).
    let mut prev_y = start_y;
    let mut max_step_jump = 0.0f32;
    for step in 0..240 {
        let events = set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
        assert!(events.is_empty());
        let y = bodies[0].pos[1];
        if step > 10 {
            max_step_jump = max_step_jump.max((y - prev_y).abs());
        }
        prev_y = y;
    }
    assert!(
        (bodies[0].pos[1] - 40.0).abs() < 0.5,
        "winch crate at y={:.3}, expected ~40.0",
        bodies[0].pos[1]
    );
    assert!(
        max_step_jump < 0.25,
        "winch motion was jerky: max_step_jump={max_step_jump:.4}"
    );

    // Continue 1.5 seconds past winch_min_dist=10.0 -> stops cleanly at y ≈ 50.0.
    for _ in 0..180 {
        set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
    }
    if let JointKind::Distance(d) = set.get(winch_id).unwrap().kind {
        assert!((d.max_dist - min_len).abs() < 1e-4);
    }
    assert!(
        (bodies[0].pos[1] - (anchor[1] - min_len)).abs() < 0.5,
        "winch did not hold at min_dist: y={:.3}",
        bodies[0].pos[1]
    );
}

#[test]
fn motorized_hinge_and_swing_twist_pd_drive_converge_within_limits() {
    let cfg = SolverConfig::default();

    // 1. Motorized Hinge PD drive: target inside limits, then target beyond upper limit.
    {
        let mut bodies = vec![SolverBody::dynamic_box(1, [5.0, 0.0, 0.0], 12.0, [5.0, 8.0, 0.8])];
        let mut set = JointSet::new();
        let mut hj = HingeJoint::new([0.0, 1.0, 0.0], [0.0, 1.0, 0.0]);
        hj.ref_a = [1.0, 0.0, 0.0];
        hj.ref_b = [1.0, 0.0, 0.0];
        hj.limits = Some(Limits1D::new(-0.2, 1.8));
        hj.motor = Motor1D::position(1.2, Softness::new(6.0, 1.0), 80_000.0);
        let jid = set.add(Joint::hinge(0, 1, ZERO3, [-5.0, 0.0, 0.0], hj));

        let mut peak_angle = 0.0f32;
        for _ in 0..180 {
            set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
            let a = set.get(jid).unwrap().cache.hinge_angle;
            peak_angle = peak_angle.max(a);
            assert!(
                a >= -0.25 && a <= 1.85,
                "hinge angle {a:.4} violated limits [-0.2, 1.8]"
            );
        }
        let final_angle = set.get(jid).unwrap().cache.hinge_angle;
        assert!(
            (final_angle - 1.2).abs() < 0.02,
            "hinge PD failed to converge: angle={final_angle:.4}, target=1.2"
        );
        assert!(
            peak_angle < 1.28,
            "hinge PD overshot excessively: peak={peak_angle:.4}"
        );

        // Push target beyond upper limit (2.5 > 1.8) -> limits must hold at ~1.8.
        if let JointKind::Hinge(ref mut h) = set.get_mut(jid).unwrap().kind {
            h.motor.target_pos = Some(2.5);
        }
        for _ in 0..180 {
            set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
        }
        let clamped_angle = set.get(jid).unwrap().cache.hinge_angle;
        assert!(
            (clamped_angle - 1.8).abs() < 0.04,
            "hinge upper limit failed against motor: angle={clamped_angle:.4}"
        );
    }

    // 2. SwingTwist (Ball) 3-axis PD drive + elliptical swing cone + twist range.
    {
        let mut bodies = vec![SolverBody::dynamic_box(1, [4.0, 0.0, 0.0], 8.0, [4.0, 1.5, 1.5])];
        let mut set = JointSet::new();
        let target_in = quat_mul(
            quat_from_axis_angle([0.0, 1.0, 0.0], 0.5),
            quat_from_axis_angle([1.0, 0.0, 0.0], 0.35),
        );
        let bj = BallJoint {
            frame_a: ID_QUAT,
            frame_b: ID_QUAT,
            swing_cone: Some([0.8, 0.5]),
            twist_limits: Some(Limits1D::new(-0.6, 0.6)),
            drive: Some(AngularDrive3D::position(
                target_in,
                Softness::new(6.0, 1.0),
                60_000.0,
            )),
            softness: Softness::RIGID,
        };
        let jid = set.add(Joint::swing_twist(0, 1, ZERO3, [-4.0, 0.0, 0.0], bj));

        for _ in 0..180 {
            set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
        }
        let err_in = v_len(quat_error_vec(bodies[0].rot, target_in));
        assert!(
            err_in < 0.03,
            "SwingTwist 3-axis PD drive failed to converge: rot_err={err_in:.4}"
        );

        // Drive target outside elliptical Z swing limit (1.2 rad > 0.5 rad) and twist (1.1 > 0.6).
        let target_out = quat_mul(
            quat_from_axis_angle([0.0, 0.0, 1.0], 1.2),
            quat_from_axis_angle([1.0, 0.0, 0.0], 1.1),
        );
        if let JointKind::Ball(ref mut b) = set.get_mut(jid).unwrap().kind {
            b.drive.as_mut().unwrap().target_rot = target_out;
        }
        for _ in 0..180 {
            set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
        }
        // Decompose resulting orientation and verify elliptical cone & twist limits held!
        let mut qrel = bodies[0].rot;
        if qrel[3] < 0.0 {
            qrel = [-qrel[0], -qrel[1], -qrel[2], -qrel[3]];
        }
        let tl = (qrel[0] * qrel[0] + qrel[3] * qrel[3]).sqrt();
        let qt = [qrel[0] / tl, 0.0, 0.0, qrel[3] / tl];
        let qs = quat_mul(qrel, quat_conj(qt));
        let twist = 2.0 * qt[0].atan2(qt[3]);
        let sr = (qs[1] * qs[1] + qs[2] * qs[2]).sqrt();
        let swing_ang = 2.0 * sr.atan2(qs[3].abs());
        let (ay, az) = if sr > 1e-6 {
            (swing_ang * qs[1] / sr, swing_ang * qs[2] / sr)
        } else {
            (0.0, 0.0)
        };
        let ellipse = (ay / 0.8) * (ay / 0.8) + (az / 0.5) * (az / 0.5);
        assert!(
            ellipse <= 1.15,
            "elliptical swing cone violated: ellipse={ellipse:.3} (ay={ay:.3}, az={az:.3})"
        );
        assert!(
            twist <= 0.65 && twist >= -0.65,
            "twist limit violated: twist={twist:.3}"
        );
    }
}

#[test]
fn voxel_anchor_invalidation_snaps_door_joint() {
    let wall_cell = [10, 15, 20];
    let door_cell = [0, 5, 0];
    let mut bodies = vec![SolverBody::dynamic_box(7, [15.0, 15.0, 20.0], 25.0, [5.0, 10.0, 1.0])];
    let mut set = JointSet::new();
    let door_joint = set.add(
        Joint::hinge(
            0,
            7,
            [10.0, 15.0, 20.0],
            [-5.0, 0.0, 0.0],
            HingeJoint::new([0.0, 1.0, 0.0], [0.0, 1.0, 0.0]),
        )
        .with_anchors(
            VoxelAnchor::world_cell(wall_cell),
            VoxelAnchor::body_cell(7, door_cell),
        ),
    );
    let other_joint = set.add(
        Joint::fixed(0, 7, [10.0, 25.0, 20.0], [-5.0, 10.0, 0.0], FixedJoint::default())
            .with_anchors(
                VoxelAnchor::world_cell([10, 25, 20]),
                VoxelAnchor::body_cell(7, [0, 15, 0]),
            ),
    );

    let cfg = SolverConfig::default();
    // While both voxels are solid, nothing snaps and door stays held up against gravity.
    assert!(set.invalidate_world_cells(|_| true).is_empty());
    assert!(set.invalidate_body_cells(7, |_| true).is_empty());
    for _ in 0..30 {
        set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
    }
    assert!((bodies[0].pos[1] - 15.0).abs() < 0.1);

    // Carve/burn wall_cell -> door_joint snaps immediately; other_joint stays intact.
    let snapped = set.invalidate_world_cells(|c| c != wall_cell);
    assert_eq!(snapped, vec![door_joint]);
    assert!(set.get(door_joint).unwrap().broken);
    assert!(!set.get(other_joint).unwrap().broken);
    // Re-running invalidation does not double-report an already-broken joint.
    assert!(set.invalidate_world_cells(|c| c != wall_cell).is_empty());

    // Blow off body 7's upper hinge voxel -> other_joint snaps too, and door falls freely!
    let snapped_body = set.invalidate_body_cells(7, |c| c != [0, 15, 0]);
    assert_eq!(snapped_body, vec![other_joint]);
    assert!(set.get(other_joint).unwrap().broken);

    let y_before = bodies[0].pos[1];
    for _ in 0..30 {
        set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
    }
    assert!(
        bodies[0].pos[1] < y_before - 2.0,
        "unhinged door failed to fall under gravity: y_before={y_before:.3}, y_after={:.3}",
        bodies[0].pos[1]
    );
}

#[test]
fn high_stress_ten_link_chain_mass_ratio_and_perf() {
    // 10-link hanging chain with 10:1 mass ratio (light links holding 10x heavier weight at tip
    // AND alternating heavy/light links): must remain finite, bounded drift, < 0.5 ms/step.
    let link_len = 6.0;
    let half = link_len * 0.5;
    // Check both 1-substep (8 iters @ 120 Hz) and 2-substep TGS-Soft (2x4 iters @ 120 Hz).
    let mut drifts = [0.0f32; 2];
    for (run_idx, (substeps, vel_iters, pos_iters, max_allowed_drift)) in
        [(1u32, 8u32, 4u32, 0.5f32), (2u32, 4u32, 2u32, 0.35f32)]
            .into_iter()
            .enumerate()
    {
        let mut bodies = Vec::with_capacity(10);
        let mut set = JointSet::new();

        for i in 0..10u32 {
            // Alternating 10 / 100 mass ratio (54:1 cumulative root load ratio!), ending in heavy wrecking ball.
            let mass = if i % 2 == 0 { 10.0 } else { 100.0 };
            let x = (i as f32 + 0.5) * link_len;
            bodies.push(SolverBody::dynamic_box(i + 1, [x, 100.0, 0.0], mass, [half, 1.0, 1.0]));
            if i == 0 {
                set.add(Joint::ball(0, 1, [0.0, 100.0, 0.0], [-half, 0.0, 0.0], BallJoint::default()));
            } else {
                set.add(Joint::ball(
                    i,
                    i + 1,
                    [half, 0.0, 0.0],
                    [-half, 0.0, 0.0],
                    BallJoint::default(),
                ));
            }
        }

        let cfg = SolverConfig {
            substeps,
            velocity_iters: vel_iters,
            position_iters: pos_iters,
            relaxation_iters: 1,
            ..SolverConfig::default()
        };

        let steps = 360; // 3 full seconds of swinging under gravity
        let t0 = Instant::now();
        let mut max_anchor_drift = 0.0f32;
        for _ in 0..steps {
            set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
            for b in &bodies {
                assert!(b.pos.iter().all(|v| v.is_finite()));
                assert!(b.vel.iter().all(|v| v.is_finite()));
                assert!(b.spin.iter().all(|v| v.is_finite()));
            }
            let p0 = v_add(bodies[0].pos, quat_rotate(bodies[0].rot, [-half, 0.0, 0.0]));
            max_anchor_drift = max_anchor_drift.max(v_len(v_sub(p0, [0.0, 100.0, 0.0])));
            for i in 0..9 {
                let pa = v_add(bodies[i].pos, quat_rotate(bodies[i].rot, [half, 0.0, 0.0]));
                let pb = v_add(bodies[i + 1].pos, quat_rotate(bodies[i + 1].rot, [-half, 0.0, 0.0]));
                max_anchor_drift = max_anchor_drift.max(v_len(v_sub(pb, pa)));
            }
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let ms_per_step = elapsed_ms / steps as f64;
        eprintln!(
            "10-link 10:1 chain (substeps={substeps}, vel_iters={vel_iters}): {ms_per_step:.4} ms/step ({steps} steps in {elapsed_ms:.2} ms), max_drift={max_anchor_drift:.4} cells"
        );
        assert!(
            max_anchor_drift < max_allowed_drift,
            "10-link 10:1 chain (substeps={substeps}) drifted too far: {max_anchor_drift:.4} >= {max_allowed_drift}"
        );
        assert!(
            ms_per_step < 0.5,
            "10-link chain (substeps={substeps}) exceeded 0.5 ms/step budget: {ms_per_step:.4} ms/step"
        );
        drifts[run_idx] = max_anchor_drift;
    }
    assert!(
        drifts[1] < drifts[0],
        "expected 2-substep TGS-Soft drift ({:.4}) < 1-substep drift ({:.4})",
        drifts[1],
        drifts[0]
    );
}

#[test]
fn breakable_fixed_weld_holds_under_load_and_breaks_under_impact() {
    let mut bodies = vec![SolverBody::dynamic_box(1, [5.0, 20.0, 0.0], 20.0, [5.0, 2.0, 2.0])];
    let mut set = JointSet::new();
    // Normal static weight = m * g = 20 * 98 = 1960; cantilever torque = 1960 * 5 = 9800.
    // Set thresholds safely above normal load (force 8000, torque 40000).
    let weld_id = set.add(
        Joint::fixed(0, 1, [0.0, 20.0, 0.0], [-5.0, 0.0, 0.0], FixedJoint::default())
            .with_break(8_000.0, 40_000.0),
    );
    let cfg = SolverConfig::default();

    // Phase 1: 1.0 second under normal gravity -> weld holds, minimal sag.
    for _ in 0..120 {
        let events = set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
        assert!(events.is_empty(), "weld broke prematurely under normal gravity");
    }
    assert!(!set.get(weld_id).unwrap().broken);
    assert!(
        (bodies[0].pos[1] - 20.0).abs() < 0.15,
        "cantilever weld sagged too much: y={:.3}",
        bodies[0].pos[1]
    );

    // Phase 2: Deliver sharp downward impact (delta-V = 100 cells/s -> impulse = 2000, force = 240,000 >> 8000).
    bodies[0].vel[1] -= 100.0;
    let events = set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
    assert_eq!(events.len(), 1);
    match events[0] {
        JointEvent::Broken { id, impulse } => {
            assert_eq!(id, weld_id);
            assert!(impulse > 0.0);
        }
    }
    assert!(set.get(weld_id).unwrap().broken);

    // Detached beam now falls freely.
    let y_detach = bodies[0].pos[1];
    for _ in 0..30 {
        let events = set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
        assert!(events.is_empty());
    }
    assert!(bodies[0].pos[1] < y_detach - 5.0);
}

#[test]
fn slider_prismatic_friction_limits_and_motor() {
    // Covers cranes/pistons AND sword-stab prismatic binding (sliding friction + limits).
    let mut bodies = vec![SolverBody::dynamic_box(1, [2.0, 0.0, 0.0], 10.0, [2.0, 1.0, 1.0])];
    let mut set = JointSet::new();
    let mut sj = SliderJoint::new([1.0, 0.0, 0.0]);
    sj.limits = Some(Limits1D::new(0.0, 10.0));
    sj.friction = 400.0; // Blade embedded friction.
    let jid = set.add(Joint::prismatic(0, 1, ZERO3, ZERO3, sj));
    let cfg = SolverConfig::default();

    // Give an impulse along the slide axis + perpendicular knock.
    bodies[0].vel = [30.0, 25.0, -15.0];
    for _ in 0..120 {
        set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
    }
    // Perpendicular motion must be locked near 0, and friction must stop sliding smoothly inside [0, 10].
    assert!(bodies[0].pos[1].abs() < 0.05 && bodies[0].pos[2].abs() < 0.05);
    assert!(bodies[0].pos[0] >= -0.05 && bodies[0].pos[0] <= 10.05);
    assert!(
        bodies[0].vel[0].abs() < 0.5,
        "sliding friction failed to halt blade: vx={:.3}",
        bodies[0].vel[0]
    );

    // Engage linear PD motor toward x = 8.0.
    if let JointKind::Slider(ref mut s) = set.get_mut(jid).unwrap().kind {
        s.friction = 0.0;
        s.motor = Motor1D::position(8.0, Softness::new(6.0, 1.0), 20_000.0);
    }
    for _ in 0..180 {
        set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
    }
    assert!(
        (bodies[0].pos[0] - 8.0).abs() < 0.05,
        "slider PD motor failed to reach 8.0: x={:.3}",
        bodies[0].pos[0]
    );
}

#[test]
fn spring_6dof_melee_weapon_tracks_target_with_capped_force() {
    // Physics-driven melee weapon held by a kinematic hand via Spring6Dof.
    let hand = SolverBody {
        id: 1,
        pos: [10.0, 5.0, 0.0],
        rot: quat_from_axis_angle([0.0, 0.0, 1.0], 0.6),
        vel: ZERO3,
        spin: ZERO3,
        inv_mass: 0.0, // kinematic hand
        inv_inertia_local: ZERO_M3,
        inv_inertia_world: ZERO_M3,
        asleep: false,
    };
    let weapon = SolverBody::dynamic_box(2, [0.0, 0.0, 0.0], 5.0, [1.0, 4.0, 0.5]);
    let mut bodies = vec![hand, weapon];
    let mut set = JointSet::new();
    let sp = Spring6DofJoint::isotropic(
        Softness::new(8.0, 1.0),
        Softness::new(8.0, 1.0),
        12_000.0,
        25_000.0,
    );
    set.add(Joint::spring_6dof(1, 2, ZERO3, ZERO3, sp));
    let cfg = SolverConfig::default();

    for _ in 0..180 {
        set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
        assert!(bodies[1].pos.iter().all(|v| v.is_finite()));
    }
    // Weapon converges close to hand position (with tiny static gravity sag m*g/k < 0.1 cells) & target rot.
    assert!(
        v_len(v_sub(bodies[1].pos, bodies[0].pos)) < 0.2,
        "weapon failed to track hand: pos={:?}",
        bodies[1].pos
    );
    assert!(
        v_len(quat_error_vec(bodies[1].rot, bodies[0].rot)) < 0.05,
        "weapon orientation failed to track hand"
    );
}

#[test]
fn simd_batch_primitives_and_multi_cable_parity() {
    // 1. Direct verification of dot4, cross4, quat_rotate4 against scalar equivalents.
    let ax = [1.0, -2.5, 0.3, 4.0];
    let ay = [2.0, 3.0, -1.2, 0.5];
    let az = [-0.5, 1.5, 2.2, -3.0];
    let bx = [-3.0, 0.5, 4.1, 1.2];
    let by = [0.25, -1.0, 2.0, -2.5];
    let bz = [2.0, 4.0, -0.7, 3.3];

    let d4 = dot4(ax, ay, az, bx, by, bz);
    let (cx, cy, cz) = cross4(ax, ay, az, bx, by, bz);
    for i in 0..4 {
        let a = [ax[i], ay[i], az[i]];
        let b = [bx[i], by[i], bz[i]];
        assert!((d4[i] - v_dot(a, b)).abs() < 1e-6);
        let c = v_cross(a, b);
        assert!((cx[i] - c[0]).abs() < 1e-6);
        assert!((cy[i] - c[1]).abs() < 1e-6);
        assert!((cz[i] - c[2]).abs() < 1e-6);
    }

    let qs = [
        quat_from_axis_angle([1.0, 0.0, 0.0], 0.4),
        quat_from_axis_angle([0.0, 1.0, 0.0], -1.1),
        quat_from_axis_angle([0.0, 0.0, 1.0], 2.2),
        quat_from_axis_angle([1.0, 2.0, 3.0], 0.9),
    ];
    let (rx, ry, rz) = quat_rotate4(
        [qs[0][0], qs[1][0], qs[2][0], qs[3][0]],
        [qs[0][1], qs[1][1], qs[2][1], qs[3][1]],
        [qs[0][2], qs[1][2], qs[2][2], qs[3][2]],
        [qs[0][3], qs[1][3], qs[2][3], qs[3][3]],
        ax,
        ay,
        az,
    );
    for i in 0..4 {
        let r = quat_rotate(qs[i], [ax[i], ay[i], az[i]]);
        assert!((rx[i] - r[0]).abs() < 1e-5);
        assert!((ry[i] - r[1]).abs() < 1e-5);
        assert!((rz[i] - r[2]).abs() < 1e-5);
    }

    // 2. End-to-end verification of 4 disjoint taut cables exercising `dist_batch_quads` + `solve_distance_batch_4`.
    let mut bodies = Vec::new();
    let mut set = JointSet::new();
    for i in 0..4u32 {
        let x = i as f32 * 20.0;
        bodies.push(SolverBody::dynamic_box(i + 1, [x, 10.0, 0.0], 20.0, [2.0, 2.0, 2.0]));
        set.add(Joint::rope(0, i + 1, [x, 40.0, 0.0], ZERO3, 30.0));
    }
    let cfg = SolverConfig::default();
    for _ in 0..120 {
        set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
    }
    assert_eq!(set.dist_batch_quads.len(), 1, "expected 4 disjoint taut cables to form 1 SIMD quad");
    for i in 0..4 {
        assert!(
            (bodies[i].pos[1] - 10.0).abs() < 0.05,
            "SIMD cable {i} drifted: y={:.4}",
            bodies[i].pos[1]
        );
    }
}

#[test]
fn active_ragdoll_thirteen_bone_stability() {
    // 13-bone active ragdoll (pelvis -> torso -> head, 2 arms x3, 2 legs x2 = 13 bodies, 12 joints)
    // with SwingTwist shoulders/hips/neck/spine and Hinge elbows/knees driven by PD muscles at 120 Hz.
    let mut bodies = Vec::with_capacity(13);
    let mut set = JointSet::new();
    // 1: pelvis (root), 2: chest, 3: head
    bodies.push(SolverBody::dynamic_box(1, [0.0, 50.0, 0.0], 20.0, [2.0, 1.5, 1.5]));
    bodies.push(SolverBody::dynamic_box(2, [0.0, 54.0, 0.0], 25.0, [2.5, 2.5, 1.5]));
    bodies.push(SolverBody::dynamic_box(3, [0.0, 58.0, 0.0], 6.0, [1.5, 1.5, 1.5]));
    // 4,5,6: left upper arm, forearm, hand; 7,8,9: right upper arm, forearm, hand
    bodies.push(SolverBody::dynamic_box(4, [-4.0, 55.0, 0.0], 4.0, [1.5, 0.8, 0.8]));
    bodies.push(SolverBody::dynamic_box(5, [-7.0, 55.0, 0.0], 3.0, [1.5, 0.7, 0.7]));
    bodies.push(SolverBody::dynamic_box(6, [-9.5, 55.0, 0.0], 1.5, [1.0, 0.6, 0.6]));
    bodies.push(SolverBody::dynamic_box(7, [4.0, 55.0, 0.0], 4.0, [1.5, 0.8, 0.8]));
    bodies.push(SolverBody::dynamic_box(8, [7.0, 55.0, 0.0], 3.0, [1.5, 0.7, 0.7]));
    bodies.push(SolverBody::dynamic_box(9, [9.5, 55.0, 0.0], 1.5, [1.0, 0.6, 0.6]));
    // 10,11: left thigh, shin; 12,13: right thigh, shin
    bodies.push(SolverBody::dynamic_box(10, [-1.5, 46.5, 0.0], 8.0, [1.0, 2.0, 1.0]));
    bodies.push(SolverBody::dynamic_box(11, [-1.5, 42.5, 0.0], 5.0, [0.9, 2.0, 0.9]));
    bodies.push(SolverBody::dynamic_box(12, [1.5, 46.5, 0.0], 8.0, [1.0, 2.0, 1.0]));
    bodies.push(SolverBody::dynamic_box(13, [1.5, 42.5, 0.0], 5.0, [0.9, 2.0, 0.9]));

    let muscle = |hz: f32, max_t: f32| BallJoint {
        frame_a: ID_QUAT,
        frame_b: ID_QUAT,
        swing_cone: Some([0.9, 0.7]),
        twist_limits: Some(Limits1D::new(-0.5, 0.5)),
        drive: Some(AngularDrive3D::position(ID_QUAT, Softness::new(hz, 1.0), max_t)),
        softness: Softness::RIGID,
    };
    let hinge_pd = |axis: V3, lo: f32, hi: f32, target: f32| {
        let mut h = HingeJoint::new(axis, axis);
        h.limits = Some(Limits1D::new(lo, hi));
        h.motor = Motor1D::position(target, Softness::new(8.0, 1.0), 15_000.0);
        h
    };

    // Suspend pelvis softly from world so ragdoll hangs in air under gravity.
    set.add(Joint::rope(0, 1, [0.0, 65.0, 0.0], ZERO3, 15.0));
    set.add(Joint::swing_twist(1, 2, [0.0, 1.5, 0.0], [0.0, -2.5, 0.0], muscle(10.0, 30_000.0)));
    set.add(Joint::swing_twist(2, 3, [0.0, 2.5, 0.0], [0.0, -1.5, 0.0], muscle(10.0, 10_000.0)));
    set.add(Joint::swing_twist(2, 4, [-2.5, 1.0, 0.0], [1.5, 0.0, 0.0], muscle(8.0, 12_000.0)));
    set.add(Joint::hinge(4, 5, [-1.5, 0.0, 0.0], [1.5, 0.0, 0.0], hinge_pd([0.0, 1.0, 0.0], 0.0, 2.2, 0.4)));
    set.add(Joint::swing_twist(5, 6, [-1.5, 0.0, 0.0], [1.0, 0.0, 0.0], muscle(8.0, 4_000.0)));
    set.add(Joint::swing_twist(2, 7, [2.5, 1.0, 0.0], [-1.5, 0.0, 0.0], muscle(8.0, 12_000.0)));
    set.add(Joint::hinge(7, 8, [1.5, 0.0, 0.0], [-1.5, 0.0, 0.0], hinge_pd([0.0, 1.0, 0.0], -2.2, 0.0, -0.4)));
    set.add(Joint::swing_twist(8, 9, [1.5, 0.0, 0.0], [-1.0, 0.0, 0.0], muscle(8.0, 4_000.0)));
    set.add(Joint::swing_twist(1, 10, [-1.5, -1.5, 0.0], [0.0, 2.0, 0.0], muscle(9.0, 25_000.0)));
    set.add(Joint::hinge(10, 11, [0.0, -2.0, 0.0], [0.0, 2.0, 0.0], hinge_pd([1.0, 0.0, 0.0], 0.0, 2.2, 0.2)));
    set.add(Joint::swing_twist(1, 12, [1.5, -1.5, 0.0], [0.0, 2.0, 0.0], muscle(9.0, 25_000.0)));
    set.add(Joint::hinge(12, 13, [0.0, -2.0, 0.0], [0.0, 2.0, 0.0], hinge_pd([1.0, 0.0, 0.0], 0.0, 2.2, 0.2)));

    let cfg = SolverConfig::default();
    for _ in 0..240 {
        set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
        for b in &bodies {
            assert!(b.pos.iter().all(|v| v.is_finite()));
            assert!(b.vel.iter().all(|v| v.is_finite() && v.abs() < 500.0));
            assert!(b.spin.iter().all(|v| v.is_finite() && v.abs() < 100.0));
        }
    }
}

#[test]
fn split_solve_velocities_and_positions_matches_external_integrator() {
    // Exercises the exact split API (`solve_velocities` -> external integration -> `solve_positions`)
    // that Wave 2 will wire into `Bodies::step()`, including sleeping body wake propagation.
    let mut bodies = vec![
        SolverBody::dynamic_box(10, [10.0, 40.0, 0.0], 10.0, [2.0, 2.0, 2.0]),
        SolverBody::dynamic_box(11, [20.0, 40.0, 0.0], 10.0, [2.0, 2.0, 2.0]),
    ];
    bodies[1].asleep = true; // Sleeping partner must be woken by connected awake body.

    let mut set = JointSet::new();
    set.add(Joint::ball(0, 10, [0.0, 40.0, 0.0], [-10.0, 0.0, 0.0], BallJoint::default()));
    set.add(Joint::ball(10, 11, [5.0, 0.0, 0.0], [-5.0, 0.0, 0.0], BallJoint::default()));
    let cfg = SolverConfig::default();

    for _ in 0..120 {
        for b in &mut bodies {
            b.integrate_forces([0.0, -G, 0.0], DT);
        }
        let events = set.solve_velocities(&mut bodies, DT, &cfg);
        assert!(events.is_empty());
        assert!(!bodies[1].asleep, "connected sleeping body should wake");
        for b in &mut bodies {
            b.integrate_positions(DT);
        }
        set.solve_positions(&mut bodies, DT, &cfg);
    }

    let p0 = v_add(bodies[0].pos, quat_rotate(bodies[0].rot, [-10.0, 0.0, 0.0]));
    let pa = v_add(bodies[0].pos, quat_rotate(bodies[0].rot, [5.0, 0.0, 0.0]));
    let pb = v_add(bodies[1].pos, quat_rotate(bodies[1].rot, [-5.0, 0.0, 0.0]));
    assert!(v_len(v_sub(p0, [0.0, 40.0, 0.0])) < 0.05);
    assert!(v_len(v_sub(pb, pa)) < 0.05);
}

/// A 20-mass beam 10 cells long cantilevered off the world at its root: standing torque 20 * 98 * 5 = 9800.
fn cantilever(cfg: FixedJoint) -> (Vec<SolverBody>, JointSet, u32) {
    let bodies = vec![SolverBody::dynamic_box(1, [5.0, 20.0, 0.0], 20.0, [5.0, 2.0, 2.0])];
    let mut set = JointSet::new();
    let id = set.add(Joint::fixed(0, 1, [0.0, 20.0, 0.0], [-5.0, 0.0, 0.0], cfg));
    (bodies, set, id)
}

fn fixed_cfg(set: &JointSet, id: u32) -> FixedJoint {
    match set.get(id).unwrap().kind {
        JointKind::Fixed(cfg) => cfg,
        _ => unreachable!(),
    }
}

#[test]
fn plastic_cantilever_sags_under_overload_and_keeps_its_bend() {
    let (mut bodies, mut set, id) = cantilever(FixedJoint::default().plastic(15_000.0, f32::INFINITY));
    let cfg = SolverConfig::default();
    for _ in 0..120 {
        assert!(set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg).is_empty());
    }
    let standing = fixed_cfg(&set, id).yielded_angle;
    assert!(standing < 0.005, "a weld under its yield must not bend: {standing}");
    // Two and a half times its weight: 24,500 of torque against a yield of 15,000.
    for _ in 0..30 {
        assert!(set.step_bodies(&mut bodies, [0.0, -2.5 * G, 0.0], DT, &cfg).is_empty());
    }
    assert!(fixed_cfg(&set, id).yielded_angle > 0.05, "overloaded weld must yield");
    // Back under its own weight it comes to rest bent (its swing carries it a little further first).
    for _ in 0..240 {
        assert!(set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg).is_empty());
    }
    let bent = fixed_cfg(&set, id).yielded_angle;
    assert!(bodies[0].pos[1] < 19.5, "the tip must sag: y={}", bodies[0].pos[1]);
    // Unloaded: it does not spring back.
    for _ in 0..120 {
        assert!(set.step_bodies(&mut bodies, ZERO3, DT, &cfg).is_empty());
    }
    let held = fixed_cfg(&set, id);
    let turned = quat_angle(ID_QUAT, bodies[0].rot);
    assert!((held.yielded_angle - bent).abs() < 0.02, "the bend must be kept: {} then {}", bent, held.yielded_angle);
    assert!((turned - held.yielded_angle).abs() < 0.03, "the beam stays where it bent: {turned} vs {}", held.yielded_angle);
    assert!(!set.get(id).unwrap().broken);
}

#[test]
fn rigid_fixed_joint_is_unchanged_by_the_plastic_fields() {
    let (mut a, mut sa, _) = cantilever(FixedJoint::default());
    let (mut b, mut sb, _) = cantilever(FixedJoint::default().break_on_pull(false));
    let cfg = SolverConfig::default();
    for _ in 0..60 {
        sa.step_bodies(&mut a, [0.0, -2.5 * G, 0.0], DT, &cfg);
        sb.step_bodies(&mut b, [0.0, -2.5 * G, 0.0], DT, &cfg);
    }
    assert_eq!(a[0].pos, b[0].pos);
    assert!((a[0].pos[1] - 20.0).abs() < 0.3, "a rigid weld holds: y={}", a[0].pos[1]);
}

#[test]
fn plastic_weld_snaps_at_its_bend_limit() {
    let (mut bodies, mut set, id) = cantilever(FixedJoint::default().plastic(15_000.0, 0.1));
    let cfg = SolverConfig::default();
    let mut broke = None;
    for step in 0..240 {
        let events = set.step_bodies(&mut bodies, [0.0, -2.5 * G, 0.0], DT, &cfg);
        if let Some(JointEvent::Broken { id: got, .. }) = events.first() {
            broke = Some((*got, step));
            break;
        }
    }
    let (got, step) = broke.expect("bent past its limit, the weld must break");
    assert_eq!(got, id);
    assert!(step > 2, "it bends first, then breaks (broke at step {step})");
    assert!(set.get(id).unwrap().broken);
    assert!(fixed_cfg(&set, id).yielded_angle >= 0.1);
}

#[test]
fn break_on_pull_breaks_in_tension_and_holds_the_same_push() {
    // A 10-mass block welded to the world 4 cells above (hanging) or below (standing) its middle.
    let run = |hanging: bool| {
        let mut bodies = vec![SolverBody::dynamic_box(1, [0.0, 10.0, 0.0], 10.0, [2.0, 2.0, 2.0])];
        let mut set = JointSet::new();
        let (world, local) = if hanging { ([0.0, 14.0, 0.0], [0.0, 4.0, 0.0]) } else { ([0.0, 6.0, 0.0], [0.0, -4.0, 0.0]) };
        let id = set.add(Joint::fixed(0, 1, world, local, FixedJoint::default().break_on_pull(true)).with_break(1_500.0, f32::INFINITY));
        let cfg = SolverConfig::default();
        // Twice its weight: 1,960 along the line, over 1,500 but under 2 * 1,500.
        for _ in 0..60 {
            if !set.step_bodies(&mut bodies, [0.0, -2.0 * G, 0.0], DT, &cfg).is_empty() {
                break;
            }
        }
        set.get(id).unwrap().broken
    };
    assert!(run(true), "a pull past break_force must break a break_on_pull weld");
    assert!(!run(false), "the same load as a push must hold (PUSH_SHARE)");
}

#[test]
fn settled_and_armed_weld_stands_and_breaks_under_overload() {
    let (mut bodies, mut set, id) = cantilever(FixedJoint::default());
    let cfg = SolverConfig::default();
    let armed = set.calibrate_and_arm(&mut bodies, [0.0, -G, 0.0], DT, 90, &cfg, &[(id, WeldRule::JOINERY)]);
    assert_eq!(armed, 1);
    let j = set.get(id).unwrap();
    let weld = fixed_cfg(&set, id);
    assert!(j.break_torque.is_finite() && weld.yield_torque.is_finite());
    assert!(weld.yield_torque > 9_800.0, "yield must clear the standing torque: {}", weld.yield_torque);
    assert!(weld.yield_torque < j.break_torque);
    assert_eq!(weld.break_bend, WeldRule::JOINERY.bend);
    // Standing: it never brings itself down.
    for _ in 0..360 {
        assert!(set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg).is_empty());
    }
    assert!(fixed_cfg(&set, id).yielded_angle < 0.01);
    // Asked to carry three times what it was built for, it sags and snaps.
    let mut broke = false;
    for _ in 0..360 {
        if !set.step_bodies(&mut bodies, [0.0, -3.0 * G, 0.0], DT, &cfg).is_empty() {
            broke = true;
            break;
        }
    }
    assert!(broke, "overloaded armed joinery must break (bend {})", fixed_cfg(&set, id).yielded_angle);
}

#[test]
fn warm_start_snapshot_restores_convergence() {
    let (mut bodies, mut set, _) = cantilever(FixedJoint::default());
    let cfg = SolverConfig::default();
    for _ in 0..60 {
        set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
    }
    let snap = set.snapshot_impulses();
    assert_eq!(snap.len(), 1);
    let fresh = || {
        let mut s = JointSet::new();
        s.add(Joint::fixed(0, 1, [0.0, 20.0, 0.0], [-5.0, 0.0, 0.0], FixedJoint::default()));
        s
    };
    let (mut restored, mut cold) = (fresh(), fresh());
    assert_eq!(restored.restore_impulses(&snap), 1);
    let (mut a, mut b, mut c) = (bodies.clone(), bodies.clone(), bodies.clone());
    for _ in 0..5 {
        set.step_bodies(&mut a, [0.0, -G, 0.0], DT, &cfg);
        restored.step_bodies(&mut b, [0.0, -G, 0.0], DT, &cfg);
        cold.step_bodies(&mut c, [0.0, -G, 0.0], DT, &cfg);
    }
    assert_eq!(a[0].pos, b[0].pos, "restored impulses must step exactly as the original");
    assert_eq!(a[0].vel, b[0].vel);
    assert_ne!(a[0].pos, c[0].pos, "a cold start differs, so the snapshot is what carried it");
}

#[test]
fn joint_entry_points_ignore_non_finite_and_non_positive_dt() {
    let (mut bodies, mut set, _) = cantilever(FixedJoint::default());
    let cfg = SolverConfig::default();
    let before = bodies[0];
    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.01, 0.0] {
        let _ = set.step_bodies(&mut bodies, [0.0, -G, 0.0], bad, &cfg);
        let _ = set.solve_velocities(&mut bodies, bad, &cfg);
        set.solve_positions(&mut bodies, bad, &cfg);
        let mut ev = Vec::new();
        set.evaluate_plastic_yield(&bodies, bad, &mut ev);
        let sc = Softness::RIGID.coeffs(bad);
        assert!(sc.bias_rate.is_finite() && sc.mass_coeff.is_finite() && sc.impulse_coeff.is_finite());
        assert!(Softness::RIGID.pos_factor(bad).is_finite());
    }
    assert_eq!(bodies[0].pos, before.pos);
    assert_eq!(bodies[0].vel, before.vel);
    assert_eq!(bodies[0].rot, before.rot);
}

#[test]
fn quat_norm_guards_zero_and_non_finite() {
    for bad in [
        [0.0, 0.0, 0.0, 0.0],
        [f32::INFINITY, 0.0, 0.0, 1.0],
        [f32::NEG_INFINITY, 0.0, 0.0, 1.0],
        [f32::NAN, 0.0, 0.0, 1.0],
        [1e25, 0.0, 0.0, 0.0],
    ] {
        assert_eq!(quat_norm(bad), ID_QUAT, "bad quat {bad:?} must fall back to identity");
    }
}

#[test]
fn unlimited_motorized_hinge_angle_stays_bounded() {
    // wrap_pi must terminate in O(1) on ±Inf, NaN, and huge angles where f32 `a - TAU == a`.
    assert_eq!(wrap_pi(f32::INFINITY), 0.0);
    assert_eq!(wrap_pi(f32::NEG_INFINITY), 0.0);
    assert_eq!(wrap_pi(f32::NAN), 0.0);
    assert_eq!(wrap_pi(1e-7), 1e-7);
    assert!((wrap_pi(-PI) - PI).abs() < 1e-6);
    assert!((wrap_pi(3.0 * PI) - PI).abs() < 1e-5);
    for huge in [1e9_f32, -1e9_f32, 268_435_456.0_f32] {
        let w = wrap_pi(huge);
        assert!(w.is_finite() && w > -PI && w <= PI, "wrap_pi({huge}) = {w}");
    }

    let mut bodies = vec![SolverBody::dynamic_box(1, [0.0, 10.0, 0.0], 5.0, [2.0, 1.0, 1.0])];
    let mut set = JointSet::new();
    let mut hj = HingeJoint::new([0.0, 0.0, 1.0], [0.0, 0.0, 1.0]);
    hj.motor = Motor1D::velocity(60.0, 1e6);
    let jid = set.add(Joint::hinge(0, 1, [0.0, 10.0, 0.0], ZERO3, hj));
    let cfg = SolverConfig::default();
    for _ in 0..240 {
        set.step_bodies(&mut bodies, ZERO3, DT, &cfg);
    }
    let a = set.get(jid).unwrap().cache.hinge_angle;
    assert!(
        a.is_finite() && a.abs() <= PI + 1e-4,
        "unlimited hinge_angle must stay bounded in [-PI, PI], got {a}"
    );
}

#[test]
fn solver_body_world_inertia_matches_rot_without_drift_or_staleness() {
    // 1. Position projection must update inv_inertia_world when rotating an anisotropic body.
    let mut bodies = vec![SolverBody::dynamic_box(1, [5.0, 20.0, 0.0], 20.0, [0.5, 0.5, 4.0])];
    let inv_local = bodies[0].inv_inertia_world;
    bodies[0].rot = quat_from_axis_angle([0.3, 0.7, 0.6], 0.8);
    bodies[0].refresh_world_inertia(inv_local);
    let mut set = JointSet::new();
    set.add(Joint::fixed(0, 1, [0.0, 20.0, 0.0], [-5.0, 0.0, 0.0], FixedJoint::default()));
    let cfg = SolverConfig::default();
    set.solve_positions(&mut bodies, DT, &cfg);
    let expected_after_proj = world_inv_inertia(bodies[0].rot, inv_local);
    let mut proj_err = 0.0f32;
    for r in 0..3 {
        for c in 0..3 {
            proj_err = proj_err.max((bodies[0].inv_inertia_world[r][c] - expected_after_proj[r][c]).abs());
        }
    }
    assert!(proj_err < 1e-5, "solve_positions left inv_inertia_world stale by {proj_err}");

    // 2. Repeated integrate_positions + step_bodies on a fast-spinning anisotropic body must not drift.
    let mut bodies2 = [SolverBody::dynamic_box(1, [0.0, 20.0, 0.0], 10.0, [0.5, 0.5, 4.0])];
    let inv_local2 = bodies2[0].inv_inertia_world;
    bodies2[0].spin = [12.0, 18.0, 25.0];
    for _ in 0..240 {
        bodies2[0].integrate_positions(DT);
    }
    let expected2 = world_inv_inertia(bodies2[0].rot, inv_local2);
    let mut drift_err = 0.0f32;
    for r in 0..3 {
        for c in 0..3 {
            drift_err = drift_err.max((bodies2[0].inv_inertia_world[r][c] - expected2[r][c]).abs());
        }
    }
    assert!(drift_err < 1e-5, "integrate_positions drifted inv_inertia_world by {drift_err}");
}

#[test]
fn ductile_steel_yields_and_creaks_while_brittle_brick_shears() {
    use crate::kinds::{BRICK, STEEL};
    let cfg = SolverConfig::default();

    // 1. Ductile steel cantilever bends plastically and emits yield + creak events before breaking.
    let (steel_cfg, steel_bf, steel_bt) = FixedJoint::for_material(STEEL, 1.0);
    let mut steel_bodies = vec![SolverBody::dynamic_box(1, [5.0, 20.0, 0.0], 80.0, [5.0, 1.0, 1.0])];
    let mut steel_set = JointSet::new();
    let steel_id = steel_set.add(
        Joint::fixed(0, 1, [0.0, 20.0, 0.0], [-5.0, 0.0, 0.0], steel_cfg).with_break(steel_bf, steel_bt),
    );
    for _ in 0..80 {
        let _ = steel_set.step_bodies(&mut steel_bodies, [0.0, -G, 0.0], DT, &cfg);
    }
    let yields = steel_set.drain_yield_events();
    let creaks = steel_set.drain_creak_events();
    assert!(!yields.is_empty(), "overloaded steel weld must emit PlasticYieldEvent");
    assert!(!creaks.is_empty(), "stressed steel weld must emit JointCreakEvent");
    assert!(!steel_set.get(steel_id).unwrap().broken, "ductile steel must bend rather than immediately shatter");

    // 2. Brittle brick weld snaps cleanly in transverse shear without yielding.
    let (brick_cfg, brick_bf, brick_bt) = FixedJoint::for_material(BRICK, 1.0);
    assert!(!brick_cfg.is_plastic(), "brick weld must be brittle");
    let mut brick_bodies = vec![SolverBody::dynamic_box(1, [5.0, 20.0, 0.0], 80.0, [5.0, 1.0, 1.0])];
    let mut brick_set = JointSet::new();
    let brick_id = brick_set.add(
        Joint::fixed(0, 1, [0.0, 20.0, 0.0], [-5.0, 0.0, 0.0], brick_cfg).with_break(brick_bf, brick_bt),
    );
    let mut snapped = false;
    for _ in 0..30 {
        if !brick_set.step_bodies(&mut brick_bodies, [0.0, -G, 0.0], DT, &cfg).is_empty() {
            snapped = true;
            break;
        }
    }
    assert!(snapped && brick_set.get(brick_id).unwrap().broken, "overloaded brick weld must fail by brittle shear");
    assert!(brick_set.drain_yield_events().is_empty(), "brittle brick must never emit PlasticYieldEvent");
}

#[test]
fn breakable_xpbd_trolley_cable_snaps_with_sparks_and_anchor_invalidation() {
    let cfg = SolverConfig::default();
    let mut set = JointSet::new();
    let cid = set.add_cable_span(
        CableKind::TrolleyWire,
        [0.0, 30.0, 0.0],
        [40.0, 30.0, 0.0],
        8,
        1.02,
        1.0,
        6_000.0,
    );
    set.cable_mut(cid)
        .unwrap()
        .nodes[0]
        .voxel_anchor = VoxelAnchor::world_cell([0, 30, 0]);
    let mut bodies: Vec<SolverBody> = Vec::new();

    // Settle gently in catenary under normal gravity: must not snap.
    for _ in 0..60 {
        let _ = set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
    }
    assert!(!set.cables()[0].has_snapped(), "trolley wire must hold under its own weight");
    let mid_y = set.cables()[0].nodes[4].pos[1];
    assert!(mid_y < 30.0 && mid_y > 20.0, "catenary sag should be realistic, got y={mid_y}");

    // Tall truck snags the midpoint at high speed -> stretches wire past max_tension -> snaps with energized sparks!
    let mut snapped_events = Vec::new();
    for step in 0..60 {
        let truck_pos = [20.0, 29.0, -5.0 + step as f32 * 0.9];
        set.cable_mut(cid).unwrap().collide_sphere(truck_pos, 4.5, [0.0, 0.0, 120.0]);
        let _ = set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
        snapped_events.extend(set.drain_cable_snaps());
        if !snapped_events.is_empty() {
            break;
        }
    }
    assert!(!snapped_events.is_empty(), "snagged trolley wire must snap and emit CableSnapEvent");
    assert!(snapped_events[0].energized, "TrolleyWire snap must be energized for spark/arc hazard");
    assert!(v_len(snapped_events[0].recoil_vel) > 10.0, "snapped cable must impart whip recoil");
    assert!(!set.cables()[0].live_loose_tips().is_empty(), "snapped energized wire must expose live loose tips");

    // Blasting the pole voxel detaches node 0 into a free swinging wire end.
    let _ = set.invalidate_world_cells(|c| c != [0, 30, 0]);
    assert!(set.cables()[0].nodes[0].inv_mass > 0.0, "invalidated pole anchor must free cable endpoint");
}

#[test]
fn contraption_thrusters_pistons_axles_and_sensors_drive_rocketry_and_crane() {
    let cfg = SolverConfig::default();

    // 1. Staged rocket: booster welded to payload, thruster pushes upward, speed sensor decouples & cuts thrust.
    let mut bodies = vec![
        SolverBody::dynamic_box(1, [0.0, 10.0, 0.0], 10.0, [2.0, 2.0, 2.0]),
        SolverBody::dynamic_box(2, [0.0, 14.0, 0.0], 10.0, [2.0, 2.0, 2.0]),
    ];
    let mut set = JointSet::new();
    let stage_weld = set.add_weld(1, 2, [0.0, 2.0, 0.0], [0.0, -2.0, 0.0], crate::kinds::STEEL, 2.0);
    let thruster_id = set.add_thruster(
        Thruster::new(1, [0.0, -2.0, 0.0], [0.0, 1.0, 0.0], 9_000.0)
            .with_throttle(1.0)
            .with_fuel(2.0),
    );
    let _decouple_sensor = set.add_sensor(
        1,
        SensorKind::Speed { threshold: 60.0, axis_local: Some([0.0, 1.0, 0.0]), trigger_above: true },
        SensorAction::BreakJoint { joint_id: stage_weld },
    );
    let _cutoff_sensor = set.add_sensor(
        1,
        SensorKind::Speed { threshold: 60.0, axis_local: Some([0.0, 1.0, 0.0]), trigger_above: true },
        SensorAction::SetThrusterThrottle { thruster_id, on_throttle: 0.0, off_throttle: 1.0 },
    );

    for _ in 0..90 {
        set.step_bodies(&mut bodies, [0.0, -G, 0.0], DT, &cfg);
    }
    assert!(bodies[1].pos[1] > 20.0, "rocket thruster must lift welded payload: y={}", bodies[1].pos[1]);
    assert!(set.get(stage_weld).unwrap().broken, "speed sensor must trigger stage decoupler weld");
    assert!(set.thrusters()[0].throttle < 0.01, "speed sensor must throttle down booster after stage separation");

    // 2. Crane assembly: motorized axle + hydraulic piston + winch + proximity sensor.
    let mut crane_bodies = vec![
        SolverBody::dynamic_box(10, [0.0, 20.0, 0.0], 12.0, [2.0, 2.0, 2.0]),
        SolverBody::dynamic_box(11, [10.0, 20.0, 0.0], 8.0, [2.0, 1.0, 1.0]),
        SolverBody::dynamic_box(12, [10.0, 10.0, 0.0], 5.0, [1.0, 1.0, 1.0]),
    ];
    let mut cset = JointSet::new();
    let _axle = cset.add_motorized_axle(0, 10, [0.0, 20.0, 0.0], ZERO3, [0.0, 1.0, 0.0], [0.0, 1.0, 0.0], 0.4, 25_000.0);
    let _piston = cset.add_piston(10, 11, [2.0, 0.0, 0.0], [-2.0, 0.0, 0.0], [1.0, 0.0, 0.0], Limits1D::new(0.0, 15.0), 8.0, 40_000.0);
    let winch = cset.add_winch_cable(11, 12, [0.0, -1.0, 0.0], [0.0, 1.0, 0.0], 10.0, 0.0, 2.0, 80_000.0);
    let _prox = cset.add_sensor(
        11,
        SensorKind::Proximity { local_origin: [0.0, -1.0, 0.0], local_dir: [0.0, -1.0, 0.0], range: 14.0, cone_cos: 0.4 },
        SensorAction::SetWinchSpeed { joint_id: winch, on_speed: 8.0, off_speed: 0.0 },
    );
    let hook_y0 = crane_bodies[2].pos[1];
    let mut ever_triggered = false;
    for _ in 0..90 {
        cset.step_bodies(&mut crane_bodies, [0.0, -G, 0.0], DT, &cfg);
        ever_triggered |= cset.sensors()[0].last_triggered;
    }
    assert!(ever_triggered, "proximity sensor must detect hook below boom");
    assert!(crane_bodies[2].pos[1] > hook_y0 + 1.5, "proximity-triggered winch must hoist hook: {} -> {}", hook_y0, crane_bodies[2].pos[1]);
}
