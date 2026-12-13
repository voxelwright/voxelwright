use super::*;
use super::math::*;
use crate::kinds::{BRICK, CONCRETE, GLASS, PLASTER, STEEL, WOOD, kind};
use crate::tree::Kind;
    use std::collections::HashSet;
    use std::time::Instant;

    #[test]
    fn weapon_presets_have_valid_specs_and_orthonormal_axes() {
        let all = [
            WeaponKind::Fist,
            WeaponKind::Sledgehammer,
            WeaponKind::Knife,
            WeaponKind::Longsword,
            WeaponKind::BattleAxe,
            WeaponKind::Shield,
            WeaponKind::Lightsaber,
        ];
        for wk in all {
            let s = WeaponSpec::preset(wk);
            assert!(s.mass > 0.0 && (s.inv_mass * s.mass - 1.0).abs() < 1e-5);
            for i in 0..3 {
                assert!(s.inertia_local[i] > 0.0);
                assert!((s.inertia_local[i] * s.inv_inertia_local[i] - 1.0).abs() < 1e-5);
            }
            assert!(s.radius > 0.0);
            assert!((len(s.edge_normal) - 1.0).abs() < 1e-5);
            assert!((len(s.blade_axis) - 1.0).abs() < 1e-5);
            assert!((len(s.flat_normal) - 1.0).abs() < 1e-5);
            assert!(dot(s.edge_normal, s.blade_axis).abs() < 1e-5);
            assert!(dot(s.edge_normal, s.flat_normal).abs() < 1e-5);
            assert!(dot(s.blade_axis, s.flat_normal).abs() < 1e-5);
        }
    }

    #[test]
    fn heavy_vs_light_inertia_lag() {
        // Identical hand-target flick (translation + rotation) moves Knife significantly
        // faster than Sledgehammer under the same character arm strength.
        let params = HandSpringParams::default();
        let start_pos = [0.0, 10.0, 0.0];
        let start_rot = quat_identity();

        let mut knife = WeaponBody::new(1, WeaponKind::Knife, start_pos, start_rot);
        let mut hammer = WeaponBody::new(2, WeaponKind::Sledgehammer, start_pos, start_rot);

        let flick = HandTarget {
            target_pos: [8.0, 10.0, 4.0],
            target_rot: quat_from_axis_angle([0.0, 0.0, 1.0], -1.2),
            target_vel: [80.0, 0.0, 40.0],
            target_spin: [0.0, 0.0, -12.0],
        };

        let mut knife_peak_speed = 0.0f32;
        let mut hammer_peak_speed = 0.0f32;
        let mut knife_peak_spin = 0.0f32;
        let mut hammer_peak_spin = 0.0f32;

        // Run 8 substeps (~33 ms quick flick window).
        for _ in 0..8 {
            let r_k = drive_hand_spring(&mut knife, &flick, &params, SUBSTEP_DT);
            let r_h = drive_hand_spring(&mut hammer, &flick, &params, SUBSTEP_DT);
            assert!(len(r_k.force) > 0.0 && len(r_h.force) > 0.0);
            knife.pos = add(knife.pos, scale(knife.vel, SUBSTEP_DT));
            knife.rot = q_integrate(knife.rot, knife.spin, SUBSTEP_DT);
            hammer.pos = add(hammer.pos, scale(hammer.vel, SUBSTEP_DT));
            hammer.rot = q_integrate(hammer.rot, hammer.spin, SUBSTEP_DT);

            knife_peak_speed = knife_peak_speed.max(len(knife.vel));
            hammer_peak_speed = hammer_peak_speed.max(len(hammer.vel));
            knife_peak_spin = knife_peak_spin.max(len(knife.spin));
            hammer_peak_spin = hammer_peak_spin.max(len(hammer.spin));
        }

        let knife_disp = len(sub(knife.pos, start_pos));
        let hammer_disp = len(sub(hammer.pos, start_pos));
        let knife_err = len(q_error_vec(flick.target_rot, knife.rot));
        let hammer_err = len(q_error_vec(flick.target_rot, hammer.rot));

        assert!(
            knife_peak_speed > hammer_peak_speed * 2.5,
            "Knife ({knife_peak_speed:.1}) should accelerate much faster than Sledgehammer ({hammer_peak_speed:.1})"
        );
        assert!(
            knife_disp > hammer_disp * 2.5,
            "Knife displacement ({knife_disp:.2}) should outpace Sledgehammer ({hammer_disp:.2})"
        );
        assert!(
            knife_peak_spin > hammer_peak_spin * 2.0,
            "Knife spin ({knife_peak_spin:.2}) should greatly exceed Sledgehammer ({hammer_peak_spin:.2})"
        );
        assert!(
            knife_err < hammer_err,
            "Knife angular lag ({knife_err:.3} rad) must be smaller than Sledgehammer ({hammer_err:.3} rad)"
        );
        assert!(knife.pos[0].is_finite() && hammer.pos[0].is_finite());
    }

    #[test]
    fn swept_blade_ccd_no_tunneling_at_25ms() {
        // Fast 25 m/s (250 cells/s) sword swing across a 1-cell thin target never tunnels:
        // 0 misses across 200 swings (100 against 1-cell thin AABB/Capsule targets + 100 against 1-cell voxel wall).
        let mut misses = 0usize;

        for swing in 0..200usize {
            let mut world = MeleeWorld::with_config(MeleeConfig {
                gravity: [0.0; 3],
                ..MeleeConfig::default()
            });

            // Vary sub-cell starting X phase and slight blade tilt across all 200 swings.
            let phase = (swing as f32 / 200.0) * 2.3;
            let tilt = ((swing % 11) as f32 - 5.0) * 0.06;
            let start_x = -3.0 - phase;

            // Orient blade upright (+Y), edge pointing along +X (rotate +90° around Y).
            let rot = q_mul(
                quat_from_axis_angle([0.0, 1.0, 0.0], std::f32::consts::FRAC_PI_2),
                quat_from_axis_angle([1.0, 0.0, 0.0], tilt),
            );
            let mut sword = WeaponBody::new(1, WeaponKind::Longsword, [start_x, 5.0, 0.0], rot);
            sword.vel = [250.0, 0.0, 0.0]; // 25 m/s = 250 cells/s
            world.add_weapon(sword);

            let mut hit = false;
            if swing < 100 {
                // Alternate between 1-cell thin Capsule and 1-cell thin AABB targets at x = 0.
                let t_kind = if swing % 2 == 0 {
                    TargetKind::Ragdoll
                } else {
                    TargetKind::Aabb
                };
                let mut targets = [MeleeTarget {
                    id: 99,
                    kind: t_kind,
                    pos: [0.0, 6.0, 0.0],
                    vel: [0.0; 3],
                    mass: 20.0,
                    material: WOOD,
                    radius: 0.5, // 1 cell thick!
                    half_len: 5.0,
                    axis: [0.0, 1.0, 0.0],
                }];
                for _ in 0..5 {
                    let evts = world.step(TICK_DT, &mut targets, |_| 0);
                    if !evts.is_empty() {
                        hit = true;
                        break;
                    }
                }
            } else {
                // 1-cell thin solid voxel wall at x == 0.
                let mut targets = [];
                for _ in 0..5 {
                    let evts = world.step(TICK_DT, &mut targets, |[x, y, z]| {
                        if x == 0 && (0..=14).contains(&y) && (-4..=4).contains(&z) {
                            kind(WOOD, 0)
                        } else {
                            0
                        }
                    });
                    if !evts.is_empty() {
                        hit = true;
                        break;
                    }
                }
            }

            if !hit {
                misses += 1;
            }
        }

        assert_eq!(misses, 0, "swept-blade 240 Hz CCD missed {misses}/200 swings at 25 m/s");

        // Also verify fast rotational arc swings (tip > 28 m/s = 280 cells/s) across a 1-cell target.
        let mut rot_misses = 0usize;
        for swing in 0..50usize {
            let mut world = MeleeWorld::with_config(MeleeConfig {
                gravity: [0.0; 3],
                ..MeleeConfig::default()
            });
            let start_angle = -0.75 - (swing as f32 / 50.0) * 0.25;
            let rot = quat_from_axis_angle([0.0, 0.0, 1.0], start_angle);
            let mut sword = WeaponBody::new(1, WeaponKind::Longsword, [0.0, 0.0, 0.0], rot);
            // Tip at r = 9.5 cells spinning at 32 rad/s -> tip speed = 304 cells/s (30.4 m/s).
            sword.spin = [0.0, 0.0, 32.0];
            world.add_weapon(sword);
            let mut targets = [MeleeTarget {
                id: 77,
                kind: TargetKind::Capsule,
                pos: [0.0, 8.5, 0.0],
                vel: [0.0; 3],
                mass: 15.0,
                material: WOOD,
                radius: 0.5,
                half_len: 1.5,
                axis: [0.0, 0.0, 1.0],
            }];
            let mut hit = false;
            for _ in 0..8 {
                if !world.step(TICK_DT, &mut targets, |_| 0).is_empty() {
                    hit = true;
                    break;
                }
            }
            if !hit {
                rot_misses += 1;
            }
        }
        assert_eq!(rot_misses, 0, "rotational 30 m/s swept-blade CCD missed {rot_misses}/50 swings");
    }

    #[test]
    fn steel_on_steel_parry_clash() {
        let mut world = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });

        // Two crossed longswords clashing cleanly near mid-blade (center of percussion).
        let rot_a = quat_from_axis_angle([1.0, 0.0, 0.0], 0.20);
        let rot_b = quat_from_axis_angle([1.0, 0.0, 0.0], -0.20);
        let mut sword_a = WeaponBody::new(1, WeaponKind::Longsword, [-1.4, 5.0, 0.0], rot_a);
        sword_a.vel = [75.0, 0.0, 0.0];
        sword_a.hand_target = Some(HandTarget::stationary([2.0, 5.0, 0.0], rot_a));

        let mut sword_b = WeaponBody::new(2, WeaponKind::Longsword, [1.4, 5.0, 0.0], rot_b);
        sword_b.vel = [-75.0, 0.0, 0.0];
        sword_b.hand_target = Some(HandTarget::stationary([-2.0, 5.0, 0.0], rot_b));

        world.add_weapon(sword_a);
        world.add_weapon(sword_b);

        let mut clash_event = None;
        let mut a_recoil_ang = 0.0f32;
        let mut b_recoil_ang = 0.0f32;
        let mut targets = [];

        for _ in 0..10 {
            let evts = world.step(TICK_DT, &mut targets, |_| 0);
            for e in evts {
                if let MeleeEvent::ParryClash {
                    pos,
                    normal,
                    impulse,
                    spark_count,
                } = *e
                {
                    clash_event = Some((pos, normal, impulse, spark_count));
                }
            }
            a_recoil_ang = a_recoil_ang.max(len(world.weapons[0].arm_recoil.shock_angular_impulse));
            b_recoil_ang = b_recoil_ang.max(len(world.weapons[1].arm_recoil.shock_angular_impulse));
            if clash_event.is_some() {
                break;
            }
        }

        let (pos, normal, impulse, sparks) =
            clash_event.expect("expected ParryClash between colliding longswords");
        assert!(impulse > 50.0, "expected strong steel parry impulse, got {impulse}");
        assert!(sparks >= 4, "expected sparks on parry clash, got {sparks}");
        assert!((len(normal) - 1.0).abs() < 1e-4);
        assert!(pos[0].abs() < 1.0);

        // Contact-point velocity and CoM velocity must deflect cleanly with reciprocal recoil.
        let v_a_after = world.weapons[0].point_velocity(pos);
        let v_b_after = world.weapons[1].point_velocity(pos);
        assert!(
            v_a_after[0] < 0.0,
            "sword A contact velocity should deflect toward -X, got vx={}",
            v_a_after[0]
        );
        assert!(
            v_b_after[0] > 0.0,
            "sword B contact velocity should deflect toward +X, got vx={}",
            v_b_after[0]
        );
        assert!(
            a_recoil_ang > 0.0 && b_recoil_ang > 0.0,
            "both wielders should receive angular recoil (A={a_recoil_ang}, B={b_recoil_ang})"
        );

        // Shield parry check: Longsword striking a broad Shield deflects sharply while Shield stays steadier.
        let mut shield_world = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });
        let mut attacker = WeaponBody::new(10, WeaponKind::Longsword, [-3.2, 5.0, 0.0], quat_identity());
        attacker.vel = [85.0, 0.0, 0.0];
        let shield = WeaponBody::new(11, WeaponKind::Shield, [0.5, 6.0, 0.0], quat_identity());
        shield_world.add_weapon(attacker);
        shield_world.add_weapon(shield);
        let mut shield_parried = false;
        for _ in 0..8 {
            let evts = shield_world.step(TICK_DT, &mut targets, |_| 0);
            if evts.iter().any(|e| matches!(e, MeleeEvent::ParryClash { .. })) {
                shield_parried = true;
                break;
            }
        }
        assert!(shield_parried, "shield must parry incoming longsword with ParryClash");
        assert!(
            shield_world.weapons[0].vel[0].abs() > shield_world.weapons[1].vel[0].abs() * 2.0
                || shield_world.weapons[0].vel[0] < 0.0,
            "shield should remain far steadier than the deflected longsword"
        );
    }

    #[test]
    fn wood_stab_binding_and_pullout() {
        let mut world = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });

        // Rotate Longsword -90° around Z so local blade_axis (+Y) points along +X.
        let rot = quat_from_axis_angle([0.0, 0.0, 1.0], -std::f32::consts::FRAC_PI_2);
        let mut sword = WeaponBody::new(1, WeaponKind::Longsword, [0.0, 5.0, 0.0], rot);
        // Tip is at x = 9.5; place wood wall at x >= 11.
        sword.vel = [75.0, 0.0, 0.0]; // aligned 1.0 > 0.72 along +X blade axis
        world.add_weapon(sword);

        let wood_wall = |[x, y, z]: [i32; 3]| -> Kind {
            if x >= 11 && x <= 18 && (0..=12).contains(&y) && (-6..=6).contains(&z) {
                kind(WOOD, 0)
            } else {
                0
            }
        };

        let mut targets = [];
        let mut entered = false;
        for _ in 0..10 {
            let evts = world.step(TICK_DT, &mut targets, wood_wall);
            if evts
                .iter()
                .any(|e| matches!(e, MeleeEvent::StabEntered { weapon_id: 1, .. }))
            {
                entered = true;
                break;
            }
        }
        assert!(entered, "aligned wood thrust must emit StabEntered");
        let bind0 = world.weapons[0]
            .stab_bind
            .expect("blade must enter StabBind after penetrating wood");
        assert!(bind0.depth > 0.3 && bind0.depth <= bind0.max_depth);
        assert!(dot(bind0.axis, [1.0, 0.0, 0.0]) > 0.99);

        // Phase 2: Lateral tug perpendicular to the embedded blade (+Z) must be locked by the wood.
        let z_before = world.weapons[0].pos[2];
        let y_before = world.weapons[0].pos[1];
        world.weapons[0].hand_target = Some(HandTarget::stationary(
            [world.weapons[0].pos[0], y_before, z_before + 8.0],
            rot,
        ));
        for _ in 0..15 {
            world.step(TICK_DT, &mut targets, wood_wall);
        }
        assert!(
            world.weapons[0].stab_bind.is_some(),
            "lateral tug must not release stab binding"
        );
        assert!(
            (world.weapons[0].pos[2] - z_before).abs() < 1e-3,
            "lateral displacement must remain locked (was {}, now {})",
            z_before,
            world.weapons[0].pos[2]
        );
        assert!(
            world.weapons[0].arm_recoil.force[2].abs() > 100.0,
            "wood channel must push back against lateral tug"
        );

        // Phase 3: Axial backward pull (-X) fights sliding friction and smoothly extracts (depth -> 0).
        let pull_x = world.weapons[0].pos[0] - 12.0;
        world.weapons[0].hand_target = Some(HandTarget::stationary([pull_x, y_before, z_before], rot));
        let mut prev_depth = world.weapons[0].stab_bind.unwrap().depth;
        let mut saw_decrease = false;
        let mut released = false;

        for _ in 0..60 {
            let evts = world.step(TICK_DT, &mut targets, wood_wall);
            if evts
                .iter()
                .any(|e| matches!(e, MeleeEvent::StabReleased { weapon_id: 1, .. }))
            {
                released = true;
                break;
            }
            if let Some(b) = world.weapons[0].stab_bind {
                if b.depth < prev_depth - 1e-4 {
                    saw_decrease = true;
                }
                assert!(
                    b.depth <= prev_depth + 1e-4,
                    "depth should monotonically decrease during axial pullout"
                );
                prev_depth = b.depth;
            }
        }

        assert!(saw_decrease, "depth should smoothly decrease before release");
        assert!(released, "axial backward pull must emit StabReleased");
        assert!(
            world.weapons[0].stab_bind.is_none(),
            "blade must be cleanly unbound after depth <= 0"
        );
    }

    #[test]
    fn edged_velocity_decomposition_slice_vs_flat_slap() {
        let mut world = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });

        // Sword upright: edge_normal = +Z, blade_axis = +Y, flat_normal = +X.
        let mut chop_sword = WeaponBody::new(1, WeaponKind::Longsword, [0.0, 5.0, -1.5], quat_identity());
        chop_sword.vel = [0.0, 15.0, 80.0]; // strong v_chop (+Z) + v_draw (+Y)
        let ev = chop_sword.decompose_velocity(chop_sword.vel);
        assert!((ev.v_chop - 80.0).abs() < 1e-4);
        assert!((ev.v_draw - 15.0).abs() < 1e-4);
        assert!(ev.v_slap.abs() < 1e-4);

        let mut slap_sword = WeaponBody::new(2, WeaponKind::Longsword, [18.5, 5.0, 0.0], quat_identity());
        slap_sword.vel = [80.0, 0.0, 0.0]; // pure flat slap along +X (flat_normal)

        world.add_weapon(chop_sword);
        world.add_weapon(slap_sword);

        let mut targets = [
            MeleeTarget {
                id: 10,
                kind: TargetKind::Ragdoll,
                pos: [0.0, 6.0, 0.0],
                vel: [0.0; 3],
                mass: 12.0,
                material: WOOD,
                radius: 0.7,
                half_len: 4.0,
                axis: [0.0, 1.0, 0.0],
            },
            MeleeTarget {
                id: 20,
                kind: TargetKind::Ragdoll,
                pos: [20.0, 6.0, 0.0],
                vel: [0.0; 3],
                mass: 12.0,
                material: WOOD,
                radius: 0.7,
                half_len: 4.0,
                axis: [0.0, 1.0, 0.0],
            },
        ];

        let mut saw_chop_slice = false;
        let mut saw_slap_slice = false;
        let mut saw_slap_blunt = false;

        for _ in 0..8 {
            let evts = world.step(TICK_DT, &mut targets, |_| 0);
            for e in evts {
                match *e {
                    MeleeEvent::SliceCut {
                        target_id: Some(10),
                        plane_normal,
                        cut_energy,
                        is_plasma: false,
                        ..
                    } => {
                        assert!(cut_energy > 1000.0);
                        assert!(plane_normal[0].abs() > 0.99, "slice plane normal must align with flat_normal");
                        saw_chop_slice = true;
                    }
                    MeleeEvent::SliceCut { target_id: Some(20), .. } => {
                        saw_slap_slice = true;
                    }
                    MeleeEvent::BluntImpact { target_id: Some(20), impulse, .. } => {
                        assert!(impulse > 10.0);
                        saw_slap_blunt = true;
                    }
                    _ => {}
                }
            }
        }

        assert!(saw_chop_slice, "edge-aligned chop+draw must emit SliceCut");
        assert!(!saw_slap_slice, "flat slap must not emit SliceCut");
        assert!(saw_slap_blunt, "flat slap must emit BluntImpact");
    }

    #[test]
    fn blunt_sledgehammer_crushes_brick_but_not_steel() {
        let run = |mat: u8| -> Vec<MeleeEvent> {
            let mut world = MeleeWorld::with_config(MeleeConfig {
                gravity: [0.0; 3],
                ..MeleeConfig::default()
            });
            let mut hammer = WeaponBody::new(1, WeaponKind::Sledgehammer, [-1.5, 5.0, 0.0], quat_identity());
            hammer.vel = [90.0, 0.0, 0.0];
            world.add_weapon(hammer);
            let mut targets = [];
            let mut all = Vec::new();
            for _ in 0..6 {
                all.extend(
                    world
                        .step(TICK_DT, &mut targets, |[x, y, z]| {
                            if x >= 1 && x <= 4 && (0..=12).contains(&y) && (-4..=4).contains(&z) {
                                kind(mat, 0)
                            } else {
                                0
                            }
                        })
                        .iter()
                        .cloned(),
                );
            }
            all
        };

        let brick_evts = run(BRICK);
        let glass_evts = run(GLASS);
        let concrete_evts = run(CONCRETE);
        let steel_evts = run(STEEL);

        assert!(brick_evts.iter().any(|e| matches!(e, MeleeEvent::CrushVoxel { .. })));
        assert!(glass_evts.iter().any(|e| matches!(e, MeleeEvent::CrushVoxel { .. })));
        assert!(concrete_evts.iter().any(|e| matches!(e, MeleeEvent::CrushVoxel { .. })));
        assert!(!steel_evts.iter().any(|e| matches!(e, MeleeEvent::CrushVoxel { .. })));
    }

    #[test]
    fn lightsaber_viscous_resistance_kerf_cooling_and_plasma_clash() {
        // Helper: sweep an ignited lightsaber through a 4-cell thick wall of `mat` (x = 3..=6)
        // using a mutable voxel grid so carved PlasmaKerf cells are removed from the wall.
        let run_wall_sweep = |mat: u8| -> (HashSet<[i32; 3]>, f32, f32, usize, CoolingGlowMap) {
            let mut world = MeleeWorld::with_config(MeleeConfig {
                gravity: [0.0; 3],
                ..MeleeConfig::default()
            });
            let mut saber = WeaponBody::new(1, WeaponKind::Lightsaber, [0.0, 2.0, 0.0], quat_identity())
                .with_plasma_color([0.1, 0.95, 0.3]);
            saber.hand_params.max_force = 3500.0;
            world.add_weapon(saber);

            let mut wall: HashSet<[i32; 3]> = HashSet::new();
            for x in 3..=6 {
                for y in 0..=14 {
                    for z in -1..=1 {
                        wall.insert([x, y, z]);
                    }
                }
            }

            let mut carved = HashSet::new();
            let mut total_drag_force = 0.0f32;
            let mut ignited_count = 0usize;
            let mut targets = [];

            // Drive hand target smoothly across the wall from x = 0 to x = 10 over 30 ticks (0.25 s).
            for step_i in 1..=30 {
                let tx = (step_i as f32 / 30.0) * 10.0;
                world.weapons[0].hand_target = Some(HandTarget {
                    target_pos: [tx, 2.0, 0.0],
                    target_rot: quat_identity(),
                    target_vel: [40.0, 0.0, 0.0],
                    target_spin: [0.0; 3],
                });

                let mut to_remove = Vec::new();
                {
                    let evts = world.step(TICK_DT, &mut targets, |c| {
                        if wall.contains(&c) { kind(mat, 0) } else { 0 }
                    });
                    for e in evts {
                        match e {
                            MeleeEvent::PlasmaKerf { cells, heat_cells, .. } => {
                                assert!(!heat_cells.is_empty());
                                for &c in cells {
                                    carved.insert(c);
                                    to_remove.push(c);
                                }
                            }
                            MeleeEvent::IgniteCell { .. } => {
                                ignited_count += 1;
                            }
                            _ => {}
                        }
                    }
                }
                for c in to_remove {
                    wall.remove(&c);
                }
                total_drag_force += len(world.weapons[0].last_plasma_drag);
            }

            let final_x = world.weapons[0].pos[0];
            (carved, total_drag_force, final_x, ignited_count, world.cooling_glow)
        };

        let (wood_carved, wood_drag, wood_x, wood_ignites, mut glow) = run_wall_sweep(WOOD);
        let (steel_carved, steel_drag, steel_x, steel_ignites, _) = run_wall_sweep(STEEL);

        // Continuous kerf carving across the wall layers.
        assert!(
            wood_carved.len() >= 20,
            "expected continuous wood kerf, carved {} cells",
            wood_carved.len()
        );
        assert!(
            steel_carved.len() >= 10,
            "expected steel kerf carving, carved {} cells",
            steel_carved.len()
        );
        // Check continuity across x = 3, 4, 5, 6 in wood.
        for x in 3..=6 {
            assert!(
                wood_carved.iter().any(|c| c[0] == x),
                "wood kerf missing layer x={x}"
            );
        }

        // Steel produces markedly higher viscous drag force and slows progress relative to wood.
        assert!(
            steel_drag > wood_drag * 1.8,
            "steel viscous drag ({steel_drag:.1}) must significantly exceed wood ({wood_drag:.1})"
        );
        assert!(
            steel_x < wood_x,
            "steel resistance should lag saber position (steel x={steel_x:.2}, wood x={wood_x:.2})"
        );

        // Flammable wood neighbors ignite; non-flammable steel does not.
        assert!(wood_ignites > 0, "plasma cut in wood must emit IgniteCell for flammable neighbors");
        assert_eq!(steel_ignites, 0, "steel must not emit IgniteCell");

        // CoolingGlowMap records incandescent faces (~1.0) and cools to 0.0 over 4.0 s.
        assert!(!glow.is_empty(), "CoolingGlowMap must record glowing kerf rim cells");
        let (&sample_cell, sample_glow) = glow.iter().next().unwrap();
        let initial_heat = sample_glow.heat;
        assert!(initial_heat > 0.85, "fresh kerf rim heat should be near 1.0, got {initial_heat}");
        glow.tick(2.0);
        let mid_heat = glow.heat_at(sample_cell);
        assert!(
            mid_heat > 0.25 && mid_heat < initial_heat - 0.35,
            "heat should cool halfway after 2.0 s (was {initial_heat}, now {mid_heat})"
        );
        glow.tick(2.1);
        assert_eq!(glow.heat_at(sample_cell), 0.0, "heat must cool to 0.0 after 4.0 s");
        assert!(glow.is_empty(), "all glow entries should clear after 4.0 s");

        // Retractable / ignitable lightsaber transitions cleanly.
        let mut saber = WeaponBody::new(7, WeaponKind::Lightsaber, [0.0; 3], quat_identity());
        assert!(saber.is_plasma_active());
        saber.retract();
        let mut retract_world = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });
        retract_world.add_weapon(saber);
        let mut empty_t = [];
        for _ in 0..40 {
            retract_world.step(TICK_DT, &mut empty_t, |_| 0);
        }
        assert!(!retract_world.weapons[0].is_plasma_active());
        assert_eq!(retract_world.weapons[0].blade_extension, 0.0);
        retract_world.weapons[0].ignite();
        for _ in 0..40 {
            retract_world.step(TICK_DT, &mut empty_t, |_| 0);
        }
        assert!(retract_world.weapons[0].is_plasma_active());
        assert!((retract_world.weapons[0].blade_extension - 1.0).abs() < 1e-5);

        // Opposing lightsabers clash with PlasmaClash (magnetic repulsion + hum pitch shift).
        let mut clash_world = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });
        let mut s_blue = WeaponBody::new(10, WeaponKind::Lightsaber, [-1.2, 5.0, 0.0], quat_identity())
            .with_plasma_color([0.1, 0.6, 1.0]);
        s_blue.vel = [55.0, 0.0, 0.0];
        s_blue.hand_target = Some(HandTarget::stationary([1.5, 5.0, 0.0], quat_identity()));

        let mut s_red = WeaponBody::new(11, WeaponKind::Lightsaber, [1.2, 5.0, 0.0], quat_identity())
            .with_plasma_color([1.0, 0.1, 0.1]);
        s_red.vel = [-55.0, 0.0, 0.0];
        s_red.hand_target = Some(HandTarget::stationary([-1.5, 5.0, 0.0], quat_identity()));

        clash_world.add_weapon(s_blue);
        clash_world.add_weapon(s_red);

        let mut clashes = 0usize;
        let mut max_intensity = 0.0f32;
        let mut max_pitch = 0.0f32;
        for _ in 0..16 {
            let evts = clash_world.step(TICK_DT, &mut empty_t, |_| 0);
            for e in evts {
                if let MeleeEvent::PlasmaClash {
                    intensity,
                    hum_pitch_shift,
                    ..
                } = *e
                {
                    clashes += 1;
                    max_intensity = max_intensity.max(intensity);
                    max_pitch = max_pitch.max(hum_pitch_shift);
                }
            }
        }

        assert!(clashes >= 2, "opposing lightsabers must sustain PlasmaClash lock, got {clashes}");
        assert!(max_intensity > 0.15 && max_pitch > 0.05);
        // Magnetic repulsion must prevent the two opposing blades from passing through each other.
        assert!(
            clash_world.weapons[0].pos[0] < clash_world.weapons[1].pos[0],
            "lightsabers must remain locked on their own sides (blue x={}, red x={})",
            clash_world.weapons[0].pos[0],
            clash_world.weapons[1].pos[0]
        );
    }

    #[test]
    fn dynamic_target_fist_shock_ragdoll_stab_and_plasma_slice() {
        // 1. Fist punch imparts rigid shock impulse to a dynamic MeleeTarget.
        let mut w_fist = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });
        let mut fist = WeaponBody::new(1, WeaponKind::Fist, [-1.5, 5.0, 0.0], quat_identity());
        fist.vel = [65.0, 0.0, 0.0];
        w_fist.add_weapon(fist);
        let mut target = [MeleeTarget {
            id: 42,
            kind: TargetKind::Ragdoll,
            pos: [0.5, 5.0, 0.0],
            vel: [0.0; 3],
            mass: 5.0,
            material: PLASTER,
            radius: 0.8,
            half_len: 2.0,
            axis: [0.0, 1.0, 0.0],
        }];
        let mut saw_blunt = false;
        for _ in 0..6 {
            let evts = w_fist.step(TICK_DT, &mut target, |_| 0);
            if evts
                .iter()
                .any(|e| matches!(e, MeleeEvent::BluntImpact { target_id: Some(42), shock_impulse, .. } if *shock_impulse > 10.0))
            {
                saw_blunt = true;
                break;
            }
        }
        assert!(saw_blunt, "fist punch must emit BluntImpact with shock impulse");
        assert!(target[0].vel[0] > 5.0, "fist impulse must accelerate target in +X");

        // 2. Knife thrust binds to a moving Ragdoll target and carries with it until pulled out.
        let mut w_stab = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });
        let rot = quat_from_axis_angle([0.0, 0.0, 1.0], -std::f32::consts::FRAC_PI_2);
        let mut knife = WeaponBody::new(2, WeaponKind::Knife, [-2.5, 5.0, 0.0], rot);
        knife.vel = [55.0, 0.0, 0.0];
        w_stab.add_weapon(knife);
        let mut ragdoll = [MeleeTarget {
            id: 55,
            kind: TargetKind::Ragdoll,
            pos: [1.0, 5.0, 0.0],
            vel: [0.0, 10.0, 0.0],
            mass: 12.0,
            material: WOOD,
            radius: 0.8,
            half_len: 3.0,
            axis: [0.0, 1.0, 0.0],
        }];
        for _ in 0..8 {
            w_stab.step(TICK_DT, &mut ragdoll, |_| 0);
            if w_stab.weapons[0].stab_bind.is_some() {
                break;
            }
        }
        let bind = w_stab.weapons[0]
            .stab_bind
            .expect("knife thrust into ragdoll must enter StabBind");
        assert_eq!(bind.target_id, Some(55));
        let y_entry = w_stab.weapons[0].pos[1];
        for _ in 0..6 {
            w_stab.step(TICK_DT, &mut ragdoll, |_| 0);
        }
        assert!(
            w_stab.weapons[0].pos[1] > y_entry + 0.3,
            "bound knife must ride along with moving ragdoll target"
        );

        // 3. Lightsaber sweeping a dynamic target emits SliceCut { is_plasma: true }.
        let mut w_plasma = MeleeWorld::with_config(MeleeConfig {
            gravity: [0.0; 3],
            ..MeleeConfig::default()
        });
        let mut saber = WeaponBody::new(3, WeaponKind::Lightsaber, [-1.5, 2.0, 0.0], quat_identity());
        saber.vel = [60.0, 0.0, 0.0];
        w_plasma.add_weapon(saber);
        let mut prop = [MeleeTarget {
            id: 88,
            kind: TargetKind::Aabb,
            pos: [0.5, 6.0, 0.0],
            vel: [0.0; 3],
            mass: 10.0,
            material: STEEL,
            radius: 0.6,
            half_len: 3.0,
            axis: [0.0, 1.0, 0.0],
        }];
        let mut saw_plasma_slice = false;
        for _ in 0..8 {
            let evts = w_plasma.step(TICK_DT, &mut prop, |_| 0);
            if evts
                .iter()
                .any(|e| matches!(e, MeleeEvent::SliceCut { target_id: Some(88), is_plasma: true, .. }))
            {
                saw_plasma_slice = true;
                break;
            }
        }
        assert!(saw_plasma_slice, "lightsaber sweep through target must emit SliceCut with is_plasma: true");
    }

    #[test]
    fn perf_16_dueling_weapons_one_second() {
        // 16 simultaneous dueling weapons (8 active pairs across all weapon presets) stepped
        // for 1 full second (120 ticks = 240 substeps) must take < 1.5 ms total in release mode.
        let mut world = MeleeWorld::new();
        let kinds = [
            WeaponKind::Longsword,
            WeaponKind::Longsword,
            WeaponKind::Lightsaber,
            WeaponKind::Lightsaber,
            WeaponKind::BattleAxe,
            WeaponKind::Shield,
            WeaponKind::Knife,
            WeaponKind::Longsword,
            WeaponKind::Sledgehammer,
            WeaponKind::Shield,
            WeaponKind::Lightsaber,
            WeaponKind::Lightsaber,
            WeaponKind::Fist,
            WeaponKind::Fist,
            WeaponKind::Knife,
            WeaponKind::Knife,
        ];

        for (idx, &wk) in kinds.iter().enumerate() {
            let pair = idx / 2;
            let side = if idx % 2 == 0 { -1.0 } else { 1.0 };
            let base_x = (pair as f32) * 30.0 + side * 1.4;
            let base_z = ((pair % 2) as f32) * 30.0;
            let pos = [base_x, 12.0, base_z];
            let rot = quat_from_axis_angle([0.0, 0.0, 1.0], side * 0.25);
            let mut w = WeaponBody::new(idx as u32 + 1, wk, pos, rot);
            w.hand_target = Some(HandTarget::stationary(pos, rot));
            world.add_weapon(w);
        }

        let mut targets: Vec<MeleeTarget> = (0..8)
            .map(|p| MeleeTarget {
                id: 100 + p as u32,
                kind: TargetKind::Ragdoll,
                pos: [(p as f32) * 30.0, 12.0, ((p % 2) as f32) * 30.0 + 4.5],
                vel: [0.0; 3],
                mass: 15.0,
                material: PLASTER,
                radius: 0.7,
                half_len: 3.5,
                axis: [0.0, 1.0, 0.0],
            })
            .collect();

        // Precompute per-pair guard offsets so all 8 weapon pairs swing cleanly between guard
        // stance and active blade clashes without staying permanently embedded inside shields.
        let mut guard_sep = [0.0f32; 8];
        for p in 0..8 {
            let r_sum = world.weapons[p * 2].spec.radius + world.weapons[p * 2 + 1].spec.radius;
            guard_sep[p] = 0.5 * r_sum + 0.70;
        }

        // Warm up briefly before timing.
        for _ in 0..4 {
            world.step(TICK_DT, &mut targets, |[_, y, _]| if y <= 0 { kind(CONCRETE, 0) } else { 0 });
        }

        // Measure 1 full second (120 ticks = 240 substeps); best of 5 runs avoids single-run OS
        // scheduler preemption spikes when `cargo test --release` saturates all cores in parallel.
        let mut best_ms = f64::INFINITY;
        let mut total_events = 0usize;
        for _ in 0..5 {
            let start = Instant::now();
            let mut run_events = 0usize;
            for tick in 0..120u32 {
                let swing = ((tick as f32) * 0.15).sin();
                let a_swing = swing.abs();
                let ang = 0.18 + 0.32 * swing;
                let (s_half, c_half) = (ang * 0.5).sin_cos();
                for (idx, w) in world.weapons.iter_mut().enumerate() {
                    let pair = idx >> 1;
                    let side = if idx & 1 == 0 { -1.0 } else { 1.0 };
                    let cx = (pair as f32) * 30.0;
                    let cz = ((pair & 1) as f32) * 30.0;
                    let offset = side * (guard_sep[pair] - 0.85 * a_swing);
                    w.hand_target = Some(HandTarget {
                        target_pos: [cx + offset, 12.0, cz],
                        target_rot: [0.0, 0.0, side * s_half, c_half],
                        target_vel: [-side * 25.0 * swing, 0.0, 0.0],
                        target_spin: [0.0, 0.0, side * 3.0],
                    });
                }
                let evts = world.step(TICK_DT, &mut targets, |[_, y, _]| {
                    if y <= 0 { kind(CONCRETE, 0) } else { 0 }
                });
                run_events += evts.len();
            }
            let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
            if elapsed_ms < best_ms {
                best_ms = elapsed_ms;
            }
            total_events = run_events;
        }
        println!(
            "melee perf: 16 dueling weapons x 120 ticks (240 substeps) = {best_ms:.3} ms ({total_events} events)"
        );
        assert!(total_events > 0, "dueling arena should produce real clashes/impacts");

        // Enforce strict < 1.5 ms budget in release (opt-level 3), generous margin under debug.
        #[cfg(not(debug_assertions))]
        assert!(
            best_ms < 1.5,
            "16 dueling weapons x 120 ticks (240 substeps) took {best_ms:.3} ms (budget < 1.5 ms; {total_events} events)"
        );
        #[cfg(debug_assertions)]
        assert!(
            best_ms < 15.0,
            "16 dueling weapons x 120 ticks took {best_ms:.3} ms under debug assertions"
        );
    }
