use super::*;
    use std::f32::consts::{FRAC_1_SQRT_2, FRAC_PI_2, PI};
    use std::time::Instant;

    /// Flat solid floor at `y < 0` (top surface at `y = 0.0`).
    fn flat_floor(c: [i32; 3]) -> bool {
        c[1] < 0
    }

    /// Voxel staircase descending along `+Z`:
    /// - Landing at `z <= 4`: top at `y = 20`
    /// - 10 steps (`z = 5..35`, each tread 3 cells deep, drop 2 cells per step) down to `y = 0`
    /// - Flat bottom floor for `z >= 35`: top at `y = 0`.
    fn voxel_staircase(c: [i32; 3]) -> bool {
        let [_, y, z] = c;
        let top = if z <= 4 {
            20
        } else if z < 35 {
            let step = (z - 5) / 3 + 1; // 1..=10
            (20 - step * 2).max(0)
        } else {
            0
        };
        y < top
    }

    #[test]
    fn skeleton_proportions_match_people_ts() {
        let r = Ragdoll::standing([0.0, 0.0, 0.0], 0.0);
        let (lo, hi) = r.aabb();
        let height = hi[1] - lo[1];
        assert!(lo[1].abs() < 0.05, "soles should sit at y=0, got {}", lo[1]);
        assert!(
            (17.0..=18.5).contains(&height),
            "standing height should match people.ts (~17-18.1 cells), got {height}"
        );
        assert!(
            r.max_joint_drift() < 1e-5,
            "initial rest pose must have zero joint drift, got {}",
            r.max_joint_drift()
        );
    }

    #[test]
    fn active_standing_stability_3s() {
        let mut r = Ragdoll::standing([0.0, 0.0, 0.0], 0.0);
        let dt = 1.0 / 120.0;
        let mut max_drift = 0.0f32;

        for _ in 0..(120 * 3) {
            r.step(dt, flat_floor);
            assert!(r.is_finite(), "ragdoll produced NaN/Inf during standing");
            let drift = r.max_joint_drift();
            max_drift = max_drift.max(drift);
        }

        assert!(
            max_drift < 0.08,
            "max joint drift over 3s standing exceeded 0.08 cells: {max_drift:.4}"
        );
        assert!(
            r.pelvis_up_dot() > 0.96,
            "pelvis should remain upright, up_dot={:.4}",
            r.pelvis_up_dot()
        );
        assert!(
            r.chest_up_dot() > 0.95,
            "chest should remain upright, up_dot={:.4}",
            r.chest_up_dot()
        );
        assert!(
            (r.bones[BoneId::Pelvis.index()].pos[1] - STAND_PELVIS_COM_HEIGHT).abs() < 0.4,
            "pelvis height drifted unexpectedly: y={:.3}",
            r.bones[BoneId::Pelvis.index()].pos[1]
        );
    }

    #[test]
    fn hit_reaction_deflects_and_recovers_within_0_6s() {
        let mut r = Ragdoll::standing([0.0, 0.0, 0.0], 0.0);
        let dt = 1.0 / 120.0;

        // Settle briefly in Locomotion.
        for _ in 0..30 {
            r.step(dt, flat_floor);
        }
        let head_x_before = r.bones[BoneId::Head.index()].pos[0];

        // Side punch to the Head (+X lateral impulse, non-edged, below knockdown threshold).
        let head_pos = r.bones[BoneId::Head.index()].pos;
        let hit = r.apply_hit(BoneId::Head, head_pos, [180.0, 15.0, 0.0], 0.0, false);
        assert!(hit.applied && !hit.severed);
        assert_eq!(hit.mode, RagdollMode::HitReaction);
        assert!(
            r.bone_gain[BoneId::Head.index()] <= 0.35 && r.bone_gain[BoneId::Head.index()] >= 0.15,
            "struck bone gain should drop to 0.15..0.35, got {}",
            r.bone_gain[BoneId::Head.index()]
        );

        let mut max_head_dx = 0.0f32;
        let mut max_chest_tilt = 0.0f32;
        // Simulate 0.60 s (72 ticks at 120 Hz).
        for _ in 0..72 {
            r.step(dt, flat_floor);
            assert!(r.is_finite());
            let dx = (r.bones[BoneId::Head.index()].pos[0] - head_x_before).abs();
            max_head_dx = max_head_dx.max(dx);
            let tilt = 1.0 - r.chest_up_dot();
            max_chest_tilt = max_chest_tilt.max(tilt);
        }

        assert!(
            max_head_dx > 0.35,
            "side punch should visibly deflect Head physically, max_head_dx={max_head_dx:.4}"
        );
        assert!(
            max_chest_tilt > 0.005,
            "upper body should deflect from side punch, max_chest_tilt={max_chest_tilt:.5}"
        );
        assert_eq!(
            r.mode,
            RagdollMode::Locomotion,
            "ragdoll should return to Locomotion within 0.6s"
        );
        assert!(
            r.pelvis_up_dot() > 0.94 && r.chest_up_dot() > 0.92,
            "upper body should recover upright within 0.6s: pelvis_up={:.4}, chest_up={:.4}",
            r.pelvis_up_dot(),
            r.chest_up_dot()
        );
    }

    #[test]
    fn full_ragdoll_stair_tumble_respects_limits_and_settles() {
        let mut r = Ragdoll::standing([0.0, 20.0, 3.0], 0.0);
        let dt = 1.0 / 120.0;

        // Heavy knockdown shove pushing ragdoll down the staircase (+Z).
        let chest_pos = r.bones[BoneId::Chest.index()].pos;
        let hit = r.apply_hit(BoneId::Chest, chest_pos, [25.0, 40.0, 720.0], 0.0, false);
        assert!(hit.applied && !hit.severed);
        assert_eq!(hit.mode, RagdollMode::FullRagdoll);
        assert!(
            (0.03..=0.08).contains(&r.bone_gain[BoneId::Chest.index()]),
            "FullRagdoll should keep 0.03..0.08 muscular tone"
        );

        // Also impart forward momentum across the whole body so it tumbles all the way down.
        for b in &mut r.bones {
            b.vel[2] += 36.0;
        }

        let start_y = r.bones[BoneId::Pelvis.index()].pos[1];
        let mut max_knee_violation = 0.0f32;
        let mut max_elbow_violation = 0.0f32;

        // Tumble for 5.0 seconds (600 ticks at 120 Hz).
        for _ in 0..600 {
            r.step(dt, voxel_staircase);
            assert!(r.is_finite(), "ragdoll exploded/NaN during stair tumble");

            for knee in [BoneId::ShinL, BoneId::ShinR] {
                let a = r.hinge_angle(knee).unwrap();
                let viol = (0.0 - a).max(a - 2.4).max(0.0);
                max_knee_violation = max_knee_violation.max(viol);
            }
            for elbow in [BoneId::ForearmL, BoneId::ForearmR] {
                let a = r.hinge_angle(elbow).unwrap();
                let viol = (0.0 - a).max(a - 2.5).max(0.0);
                max_elbow_violation = max_elbow_violation.max(viol);
            }
        }

        let end_y = r.bones[BoneId::Pelvis.index()].pos[1];
        let end_speed = v_len(r.bones[BoneId::Pelvis.index()].vel);
        assert!(
            end_y < start_y - 10.0,
            "ragdoll should tumble down the staircase: start_y={start_y:.2}, end_y={end_y:.2}"
        );
        assert!(
            end_y > -1.0,
            "ragdoll should not tunnel through floor: end_y={end_y:.2}"
        );
        assert!(
            max_knee_violation < 0.08,
            "knees hyper-extended past [0, 2.4]: max_violation={max_knee_violation:.4} rad"
        );
        assert!(
            max_elbow_violation < 0.08,
            "elbows hyper-extended past [0, 2.5]: max_violation={max_elbow_violation:.4} rad"
        );
        assert!(
            end_speed < 12.0,
            "ragdoll should settle naturally at bottom of stairs, end_speed={end_speed:.2}"
        );
    }

    /// The hips let a leg go out straight sideways, and people flew and lay in splits.
    #[test]
    fn nobody_is_thrown_into_a_split() {
        let (mut open, mut out, mut back, mut kick) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
        for ch in [STRIDE, PoseChannels::default()] {
            for way in 0..8 {
                let (s, c) = (way as f32 * std::f32::consts::FRAC_PI_4).sin_cos();
                let mut r = Ragdoll::as_drawn([0.0, 0.0, 0.0], 0.0, &drawn(0.0, 0.0, &ch));
                // The push of a car at 50 km/h.
                r.apply_hit(BoneId::Pelvis, r.bones[0].pos, [8000.0 * c, 1800.0, 8000.0 * s], 0.0, false);
                for _ in 0..300 {
                    r.step(1.0 / 120.0, &flat_floor);
                    assert!(r.is_finite());
                    let hips = q_conj(r.bones[0].rot);
                    let [l, rt] = [BoneId::ThighL, BoneId::ThighR].map(|b| q_rotate(hips, q_rotate(r.bones[b.index()].rot, [0.0, -1.0, 0.0])));
                    open = open.max(v_dot(l, rt).clamp(-1.0, 1.0).acos());
                    out = out.max((-l[0]).max(rt[0]).clamp(-1.0, 1.0).asin());
                    // (Ahead is -Z. A thigh that points up is bent forward as far as it goes.)
                    for (d, shin) in [(l, BoneId::ShinL), (rt, BoneId::ShinR)] {
                        if r.hinge_angle(shin).is_some_and(|knee| knee < 0.35) {
                            kick = kick.max((-d[2]).atan2(-d[1]));
                        }
                    }
                    back = [l, rt].iter().filter(|d| d[1] < 0.0).fold(back, |m, d| m.max(d[2].atan2(-d[1])));
                }
            }
        }
        let [open, out, back, kick] = [open, out, back, kick].map(f32::to_degrees);
        println!("legs at most {open:.0} degrees apart, a thigh {out:.0} out to its side and {back:.0} behind, a straight leg {kick:.0} ahead");
        assert!(open < 110.0 && out < 52.0 && back < 38.0, "legs {open:.0} degrees apart, a thigh {out:.0} out and {back:.0} behind");
        assert!(kick < 105.0, "a straight leg kicks {kick:.0} degrees up in front of them");
    }

    /// Runs a bail-out until they are on their feet: (seconds until up, cells travelled, lowest pelvis, furthest x).
    fn bail(vel: Vec3, yaw: f32, most: f32, solid: impl Fn([i32; 3]) -> bool) -> (Option<f32>, f32, f32, f32) {
        let mut r = Ragdoll::bailing([0.0, 3.0, 0.0], yaw, vel);
        let (mut t, mut low, mut far) = (0.0, f32::INFINITY, f32::NEG_INFINITY);
        while t < most {
            r.step(1.0 / 120.0, &solid);
            t += 1.0 / 120.0;
            assert!(r.is_finite(), "a bail-out at {vel:?} came apart after {t:.2} s");
            assert!(r.max_joint_drift() < 1.0, "joints hold at {vel:?}: {:.2} cells after {t:.2} s", r.max_joint_drift());
            let p = r.bones[BoneId::Pelvis.index()].pos;
            (low, far) = (low.min(p[1]), far.max(p[0]));
            if r.mode == RagdollMode::Locomotion {
                return (Some(t), (p[0] * p[0] + p[2] * p[2]).sqrt(), low, far);
            }
        }
        let p = r.bones[BoneId::Pelvis.index()].pos;
        (None, (p[0] * p[0] + p[2] * p[2]).sqrt(), low, far)
    }

    #[test]
    fn a_bail_out_keeps_the_cars_speed_tumbles_and_gets_up() {
        // It starts at the speed it was given, whole.
        let v = [250.0, 12.0, 60.0];
        let r = Ragdoll::bailing([0.0, 3.0, 0.0], 0.0, v);
        let p = v_scale(r.linear_momentum(), 1.0 / r.active_mass());
        assert!(v_len(v_sub(p, v)) < 0.01, "left at {p:?}, not {v:?}");
        assert!(r.max_joint_drift() < 0.01, "and whole: {:.3} cells", r.max_joint_drift());
        // They leave the car diving, not standing up beside it: lower than they stand, and head first by the time they land.
        let up = |r: &Ragdoll| q_rotate(r.bones[BoneId::Chest.index()].rot, [0.0, 1.0, 0.0])[1];
        let (lo, hi) = r.aabb();
        assert!(hi[1] - lo[1] < 15.0 && up(&r) < 0.5, "leaves {:.1} cells tall, chest up {:.2}", hi[1] - lo[1], up(&r));
        let mut diving = Ragdoll::bailing([0.0, 3.0, 0.0], FRAC_PI_2, [278.0, 14.0, 0.0]);
        for _ in 0..24 { diving.step(1.0 / 120.0, &flat_floor) }
        assert!(up(&diving) < 0.0, "0.2 s later their chest still points up by {:.2}", up(&diving));
        let mut before = 0.0;
        // 30, 60, 100 and 140 km/h, facing along the way they go, then across it (a car sliding sideways).
        for kmh in [30.0f32, 60.0, 100.0, 140.0] {
            for yaw in [FRAC_PI_2, 0.0] {
                let (up, gone, low, _) = bail([kmh / 0.36, 10.0, 0.0], yaw, 12.0, flat_floor);
                println!("bail {kmh} km/h yaw {yaw:.2}: up after {up:?} s, {:.1} m, lowest pelvis {low:.2}", gone / 10.0);
                assert!(low > 0.0, "through the road at {kmh} km/h: {low:.2}");
                let up = up.expect("gets up by themselves");
                assert!(up < 6.0, "helpless for {up:.1} s at {kmh} km/h");
                if yaw == 0.0 {
                    assert!(gone > before, "faster goes further: {gone:.0} after {before:.0}");
                    before = gone;
                }
            }
        }
    }

    /// Every way out at every speed: whole all the way down, and nobody left lying.
    #[test]
    fn no_bail_out_pulls_anyone_apart() {
        let (mut worst, mut longest, mut ups) = (0.0f32, 0.0f32, Vec::new());
        for a in 0..12 {
            for b in 0..16 {
                for push in [0.0f32, 28.0] {
                    let mut r = Ragdoll::bailing([0.0, 3.0, 0.0], b as f32 * 0.2, [(30.0 + a as f32 * 17.0) / 0.36, 10.0 + (b % 3) as f32 * 2.0, push]);
                    let mut t = 0.0f32;
                    while t < 12.0 && r.mode != RagdollMode::Locomotion {
                        r.step(1.0 / 120.0, &flat_floor);
                        t += 1.0 / 120.0;
                        worst = worst.max(r.max_joint_drift());
                    }
                    longest = longest.max(t);
                    ups.push((t, 30 + a * 17, b, push));
                }
            }
        }
        ups.sort_by(|a, b| a.0.total_cmp(&b.0));
        let most = ups[ups.len() * 19 / 20].0;
        println!("bail sweep: half are up after {:.2} s, 19 in 20 after {most:.2} s; the last ones {:?}", ups[ups.len() / 2].0, &ups[ups.len() - 6..]);
        println!("bail sweep: joints apart by {worst:.2} cells at the worst, up after {longest:.2} s at the latest");
        assert!(worst < 1.0, "a joint came {worst:.2} cells apart");
        // (The last of 384 is one tumble at over 200 km/h. How long nearly everybody takes says more.)
        assert!(most < 5.5 && longest < 6.0, "one in 20 is helpless for {most:.1} s, the last for {longest:.1} s");
    }

    #[test]
    fn a_bail_out_is_stopped_by_a_wall() {
        for (speed, thick) in [(278.0, 1), (278.0, 2), (600.0, 1), (600.0, 2)] {
            let (_, _, low, far) = bail([speed, 10.0, 0.0], FRAC_PI_2, 4.0, |c| c[1] < 0 || (c[0] >= 40 && c[0] < 40 + thick));
            println!("bail at {speed} into a wall {thick} thick at 40: furthest {far:.1}, lowest {low:.2}");
            assert!(far < 40.0 && low > 0.0, "went through a wall {thick} thick at {speed}: {far:.1}");
        }
    }

    /// The fastest car on the street goes 590 cells/s (212 km/h): whoever leaves it goes as fast.
    #[test]
    fn a_bail_out_keeps_the_fastest_cars_speed() {
        let r = Ragdoll::bailing([0.0, 3.0, 0.0], FRAC_PI_2, [590.0, 14.0, 28.0]);
        let all: f32 = r.bones.iter().map(|b| b.mass).sum();
        let goes = r.bones.iter().map(|b| b.vel[0] * b.mass / all).sum::<f32>();
        assert!((goes - 590.0).abs() < 1.0, "left at {goes:.0} cells/s");
    }

    /// World turns of a pose told in channels, with both forearms rolled `off` round their upper arms, as recorded ones are.
    fn drawn(yaw: f32, off: f32, ch: &PoseChannels) -> Drawn {
        let local = pose_from_channels(yaw, ch);
        let mut turns = [QUAT_IDENTITY; BONE_COUNT];
        turns[0] = local[0];
        for j in &Ragdoll::standing([0.0; 3], yaw).joints {
            let (p, c) = (j.parent.index(), j.child.index());
            let rolled = if matches!(j.child, BoneId::ForearmL | BoneId::ForearmR) { q_from_axis_angle([0.0, 1.0, 0.0], off) } else { QUAT_IDENTITY };
            turns[c] = q_norm(q_mul(turns[p], q_mul(rolled, local[c])));
        }
        Drawn { hips: [0.0, 9.0, 0.0], vel: [0.0; 3], turns }
    }

    /// A stride, the arms bent as they swing.
    const STRIDE: PoseChannels = PoseChannels {
        lean: 0.15, twist: 0.1, tilt: 0.0, nod: 0.1, turn: 0.0, lift_l: 0.5, out_l: 0.1, bend_l: 1.1, lift_r: -0.4, out_r: 0.1, bend_r: 0.9,
        swing_l: -0.35, knee_l: 0.7, ankle_l: 0.1, swing_r: 0.45, knee_r: 0.15, ankle_r: 0.0, crouch: 0.0, sit: 0.0,
    };

    /// The most any limb of `r` points away from how it was drawn (radians).
    fn off_pose(r: &Ragdoll, d: &Drawn) -> f32 {
        r.bones.iter().zip(d.turns).map(|(b, q)| v_dot(q_rotate(b.rot, b.axis), q_rotate(q, b.axis)).clamp(-1.0, 1.0).acos()).fold(0.0, f32::max)
    }

    #[test]
    fn whoever_is_struck_falls_from_the_pose_they_were_drawn_in() {
        for off in [0.0, 0.4, -0.4, 0.85, -0.85] {
            for yaw in [0.0, 2.1] {
                let d = drawn(yaw, off, &STRIDE);
                let r = Ragdoll::as_drawn([0.0, 0.0, 0.0], yaw, &d);
                let (apart, drift) = (off_pose(&r, &d), r.max_joint_drift());
                println!("forearms rolled {off}: limbs point at most {:.1} degrees off, joints {drift:.3} cells apart", apart.to_degrees());
                assert!(apart < 0.12, "limbs {apart:.2} rad off how they were drawn, forearms rolled {off}");
                assert!(drift < 0.01, "in one piece: {drift:.3}");
                assert!(r.aabb().0[1] > 0.0, "out of the ground");
            }
        }
    }

    /// Put right by the solver, joints bent past what they allow threw the body about in its first step.
    #[test]
    fn a_drawn_pose_starts_without_a_kick() {
        let seated = PoseChannels { swing_l: 1.6, swing_r: 1.6, knee_l: 1.5, knee_r: 1.5, lift_l: 1.2, lift_r: 1.2, ..Default::default() };
        for (what, ch) in [("a stride", STRIDE), ("seated", seated)] {
            for off in [0.0, 0.85] {
                let mut d = drawn(0.4, off, &ch);
                d.hips[1] = 40.0;
                let mut r = Ragdoll::as_drawn([0.0, 30.0, 0.0], 0.4, &d);
                r.set_mode(RagdollMode::FullRagdoll);
                r.step(RAGDOLL_STEP, &|_| false);
                // (Falling for that long and no more.)
                let fell = [0.0, -G.abs() * RAGDOLL_STEP, 0.0];
                let most = r.bones.iter().map(|b| v_len(v_sub(b.vel, fell))).fold(0.0, f32::max);
                let spin = r.bones.iter().map(|b| v_len(b.ang_vel)).fold(0.0, f32::max);
                println!("{what}, forearms rolled {off}: {most:.2} cells/s and {spin:.2} rad/s after a step");
                assert!(most < 3.0 && spin < 3.0, "{what}, forearms rolled {off}: kicked to {most:.1} cells/s, {spin:.1} rad/s");
            }
        }
    }

    /// Somebody shorter in the leg than everybody was, on a thicker shoe.
    const SHORT: Legs = Legs { thigh: 3.7, shin: 3.6, ankle: 0.9, joint: [0.9, -0.4, 0.2], heel: 0.6, toe: 1.7 };

    /// Everybody fell on legs of one length, and whoever was drawn on shorter ones sank in the road as they were shot (#1405).
    #[test]
    fn they_fall_on_the_legs_they_are_drawn_on() {
        let straight = Drawn { hips: [0.0, SHORT.high(), 0.0], ..drawn(0.0, 0.0, &PoseChannels::default()) };
        let r = Ragdoll::as_drawn_on([0.0; 3], 0.0, &straight, Some(&SHORT));
        let (lo, drift) = (r.aabb().0[1], r.max_joint_drift());
        assert!(lo.abs() < 1e-3 && drift < 1e-3, "flat on the ground and in one piece: {lo:.4} cells over it, joints {drift:.4} apart");
        let at = |child: BoneId| {
            let j = r.joints.iter().find(|j| j.child == child).unwrap();
            r.bones[child.index()].world_point(j.child_anchor)
        };
        for (thigh, shin, foot, side) in [(BoneId::ThighL, BoneId::ShinL, BoneId::FootL, -1.0), (BoneId::ThighR, BoneId::ShinR, BoneId::FootR, 1.0)] {
            let (hip, knee, ankle) = (at(thigh), at(shin), at(foot));
            let told = [SHORT.joint[0] * side, SHORT.high() + SHORT.joint[1], SHORT.joint[2]];
            assert!(v_len(v_sub(hip, told)) < 1e-3, "{thigh:?} turns at {hip:?}, drawn at {told:?}");
            let long = [v_len(v_sub(hip, knee)), v_len(v_sub(knee, ankle)), ankle[1]];
            for (is, told) in long.iter().zip([SHORT.thigh, SHORT.shin, SHORT.ankle]) {
                assert!((is - told).abs() < 1e-3, "{thigh:?}, shin and ankle are {long:?} long");
            }
        }
        // (Without them they are lifted by what everybody's legs are longer: 4.5 and 4 on a foot 0.5 high, and 0.05 over the ground.)
        let lifted = Ragdoll::as_drawn([0.0; 3], 0.0, &straight).bones[0].pos[1] - r.bones[0].pos[1];
        assert!((lifted - (9.05 - SHORT.high())).abs() < 1e-3, "on everybody's legs they start {lifted:.3} cells higher");
        assert!((r.standing_pelvis_height() - SHORT.high() - 0.45).abs() < 1e-6);
    }

    /// Drawn with their soles in the road, as a cook who crouches is, they are let out of it: put out as fast as anybody else,
    /// their shins whip up under them (`kits/test/character-fall.mjs`).
    #[test]
    fn whoever_is_drawn_in_the_road_is_let_out_of_it() {
        let crouched = PoseChannels { swing_l: 1.0, swing_r: 1.0, knee_l: 1.5, knee_r: 1.5, ankle_l: 0.5, ankle_r: 0.5, ..Default::default() };
        let low = |r: &Ragdoll| [BoneId::FootL, BoneId::FootR].map(|b| r.bones[b.index()].aabb().0[1]).into_iter().fold(f32::INFINITY, f32::min);
        let mut d = Drawn { hips: [0.0, 20.0, 0.0], ..drawn(0.0, 0.0, &crouched) };
        d.hips[1] -= low(&Ragdoll::as_drawn_on([0.0; 3], 0.0, &d, Some(&SHORT))) + 0.5;
        let mut r = Ragdoll::as_drawn_on([0.0; 3], 0.0, &d, Some(&SHORT));
        assert!((low(&r) + 0.5).abs() < 0.01, "begun where they were drawn: {:.2}", low(&r));
        r.set_mode(RagdollMode::FullRagdoll);
        let after = |r: &mut Ragdoll, steps: usize| { for _ in 0..steps { r.step(1.0 / 120.0, &flat_floor) } low(r) };
        let (soon, late) = (after(&mut r, 2), after(&mut r, 58));
        println!("half a cell in the road, {:.2} after a sixtieth of a second and {:.2} after half of one", -soon, -late);
        assert!(soon < -0.25, "they shoot out of it");
        assert!(late > -0.05, "still {:.2} in the road", -late);
    }

    /// But whatever presses on them they go no deeper than anybody, and come out again. Let out of any ground for a while,
    /// whoever came down on a floor one cell thick, or was pressed down on it, went through with a foot and stayed under it.
    #[test]
    fn being_let_out_of_the_ground_lets_nobody_further_in() {
        let crouched = PoseChannels { swing_l: 1.0, swing_r: 1.0, knee_l: 1.5, knee_r: 1.5, ankle_l: 0.5, ankle_r: 0.5, ..Default::default() };
        let low = |r: &Ragdoll| [BoneId::FootL, BoneId::FootR].map(|b| r.bones[b.index()].aabb().0[1]).into_iter().fold(f32::INFINITY, f32::min);
        let boards = |c: [i32; 3]| c[1] == -1;
        // How high their soles begin over the boards, how they go, and how hard the chest is pressed down.
        for (over, down, press) in [(2.0, -100.0, 0.0), (0.05, 0.0, 2000.0), (-0.3, 0.0, 2000.0), (-0.45, -60.0, 1000.0)] {
            for ch in [crouched, STRIDE, PoseChannels::default()] {
                let mut d = Drawn { hips: [0.0, 20.0, 0.0], vel: [0.0, down, 0.0], ..drawn(0.0, 0.0, &ch) };
                d.hips[1] += over - low(&Ragdoll::as_drawn_on([0.0; 3], 0.0, &d, Some(&SHORT)));
                let fall = |as_anybody: bool| {
                    let mut r = Ragdoll::as_drawn_on([0.0; 3], 0.0, &d, Some(&SHORT));
                    if as_anybody {
                        r.deep = None;
                    }
                    r.apply_hit(BoneId::Chest, r.bones[1].pos, [0.0, -press, 500.0], 0.0, false);
                    let mut deepest = 0.0f32;
                    for _ in 0..240 {
                        r.step(1.0 / 120.0, boards);
                        deepest = deepest.max(-low(&r));
                    }
                    (deepest, -low(&r))
                };
                let ((deepest, end), (anybody, _)) = (fall(false), fall(true));
                println!("begun {over} over the boards at {down} cells/s, pressed by {press}: {deepest:.2} in them at most, {end:.2} in the end; put out as anybody is, {anybody:.2}");
                assert!(deepest < anybody.max(-over) + 0.15, "a foot goes {deepest:.2} into the boards, and {anybody:.2} put out as anybody is");
                assert!(end < 0.1, "a foot stays {end:.2} in the boards");
            }
        }
    }

    /// And what is built on somebody who lies there does not throw them out of it.
    #[test]
    fn whoever_is_built_on_is_let_out_too() {
        let built_on = |as_anybody: bool| {
            let mut r = Ragdoll::as_drawn_on([0.0; 3], 0.0, &drawn(0.0, 0.0, &STRIDE), Some(&SHORT));
            if as_anybody {
                r.deep = None;
            }
            r.apply_hit(BoneId::Chest, r.bones[1].pos, [0.0, 0.0, 900.0], 0.0, false);
            for _ in 0..360 { r.step(1.0 / 120.0, flat_floor) }
            let mut quick = 0.0f32;
            for _ in 0..120 {
                r.step(1.0 / 120.0, |c| c[1] < 1);
                quick = r.bones.iter().map(|b| v_len(b.vel)).fold(quick, f32::max);
            }
            (quick, 1.0 - r.aabb().0[1])
        };
        let ((quick, deep), (anybody, _)) = (built_on(false), built_on(true));
        println!("a cell of ground laid over them: they go at {quick:.1} cells/s at most, and lie {deep:.2} in it after a second; put out as anybody is, {anybody:.1}");
        assert!(quick < 40.0, "thrown out of it at {quick:.0} cells/s, and {anybody:.0} put out as anybody is");
        assert!(deep < 0.1, "still {deep:.2} in it");
    }

    /// Numbers that are no leg (a pack measured wrong) leave them everybody's, to the bit: nobody flies apart by one.
    #[test]
    fn legs_that_are_none_change_nothing() {
        let fall = |legs: Option<&Legs>| {
            let mut r = Ragdoll::as_drawn_on([0.0; 3], 0.0, &drawn(0.0, 0.0, &STRIDE), legs);
            r.apply_hit(BoneId::Chest, r.bones[1].pos, [3000.0, 400.0, 900.0], 0.0, false);
            for _ in 0..240 { r.step(1.0 / 120.0, &flat_floor) }
            r.bones.iter().flat_map(|b| b.pos.into_iter().chain(b.rot)).map(f32::to_bits).collect::<Vec<_>>()
        };
        let everybodys = fall(None);
        assert_ne!(everybodys, fall(Some(&SHORT)), "legs of their own are not heard");
        for bad in [f32::NAN, f32::INFINITY, -4.0, 0.0, 1e4] {
            for legs in [
                Legs { thigh: bad, ..SHORT }, Legs { shin: bad, ..SHORT }, Legs { ankle: bad, ..SHORT }, Legs { toe: bad, ..SHORT },
                Legs { joint: [bad, 0.0, 0.0], ..SHORT },
            ] {
                assert_eq!(everybodys, fall(Some(&legs)), "{legs:?}");
            }
        }
        for bad in [f32::NAN, f32::INFINITY, -4.0, 1e4] {
            for legs in [Legs { heel: bad, ..SHORT }, Legs { joint: [0.9, bad, 0.0], ..SHORT }, Legs { joint: [0.9, 0.0, bad], ..SHORT }] {
                assert_eq!(everybodys, fall(Some(&legs)), "{legs:?}");
            }
        }
    }

    #[test]
    fn two_struck_alike_in_different_strides_do_not_fall_alike() {
        let mirrored = PoseChannels {
            lift_l: STRIDE.lift_r, bend_l: STRIDE.bend_r, lift_r: STRIDE.lift_l, bend_r: STRIDE.bend_l,
            swing_l: STRIDE.swing_r, knee_l: STRIDE.knee_r, swing_r: STRIDE.swing_l, knee_r: STRIDE.knee_l, twist: -STRIDE.twist, ..STRIDE
        };
        let fall = |ch: &PoseChannels| {
            let mut r = Ragdoll::as_drawn([0.0, 0.0, 0.0], 0.0, &drawn(0.0, 0.0, ch));
            r.apply_hit(BoneId::Pelvis, r.bones[0].pos, [5200.0, 1400.0, 0.0], 0.0, false);
            let mut ways = Vec::new();
            for i in 0..180 {
                r.step(1.0 / 120.0, &flat_floor);
                assert!(r.is_finite() && r.max_joint_drift() < 1.0);
                if i % 30 == 29 { ways.push(r.bones[BoneId::Chest.index()].rot) }
            }
            ways
        };
        let (a, b) = (fall(&STRIDE), fall(&mirrored));
        let apart: Vec<f32> = a.iter().zip(&b).map(|(a, b)| q_angle_between(*a, *b).to_degrees()).collect();
        println!("chests apart every quarter second: {apart:.0?} degrees");
        assert!(apart.iter().fold(0.0f32, |m, v| m.max(*v)) > 30.0, "they fall as one: {apart:?}");
    }

    #[test]
    fn physical_get_up_from_prone_and_supine() {
        let dt = 1.0 / 120.0;
        for expected_orient in [GetUpOrientation::Supine, GetUpOrientation::Prone] {
            let mut r = Ragdoll::standing([0.0, 0.0, 0.0], 0.0);
            r.place_lying(0.0, expected_orient);

            // Let ragdoll settle on the floor for 0.4 s in FullRagdoll.
            for _ in 0..48 {
                r.step(dt, flat_floor);
            }
            assert_eq!(
                r.detect_get_up_orientation(),
                expected_orient,
                "failed to detect {expected_orient:?} from pelvis orientation"
            );
            assert!(
                r.pelvis_up_dot().abs() < 0.4,
                "ragdoll should be lying horizontally before GetUp, up_dot={:.3}",
                r.pelvis_up_dot()
            );

            // Trigger GetUp and simulate 1.2 s (0.8 s blend + 0.4 s stabilization).
            r.begin_get_up();
            assert_eq!(r.mode, RagdollMode::GetUp);
            assert_eq!(r.getup_orientation(), expected_orient);

            for _ in 0..144 {
                r.step(dt, flat_floor);
                assert!(r.is_finite(), "NaN during GetUp from {expected_orient:?}");
            }

            assert_eq!(
                r.mode,
                RagdollMode::Locomotion,
                "ragdoll should finish GetUp into Locomotion ({expected_orient:?})"
            );
            assert!(
                r.pelvis_up_dot() > 0.92,
                "pelvis should stand upright after GetUp ({expected_orient:?}): up_dot={:.4}",
                r.pelvis_up_dot()
            );
            assert!(
                r.bones[BoneId::Pelvis.index()].pos[1] > 7.5,
                "pelvis should rise to standing height ({expected_orient:?}): y={:.3}",
                r.bones[BoneId::Pelvis.index()].pos[1]
            );
        }
    }

    #[test]
    fn joint_boundary_severing_conserves_momentum_and_spawns_detached_limb() {
        let mut r = Ragdoll::standing([0.0, 0.0, 0.0], 0.0);
        // Give the ragdoll an initial velocity to verify full momentum conservation.
        for b in &mut r.bones {
            b.vel = [4.0, 0.0, -3.0];
        }
        let p_before = r.linear_momentum();
        let strike_pos = r.bones[BoneId::ForearmR.index()].pos;
        let impulse = [42.0, 24.0, -18.0];

        // Non-edged hit with same cut_energy must NOT sever.
        let mut blunt_copy = r.clone();
        let blunt = blunt_copy.apply_hit(BoneId::ForearmR, strike_pos, impulse, 140.0, false);
        assert!(blunt.applied && !blunt.severed && blunt.detached.is_none());
        assert_eq!(blunt_copy.missing_limbs, 0);

        // High cut_energy sword/lightsaber strike to ForearmR severs right elbow.
        let hit = r.apply_hit(BoneId::ForearmR, strike_pos, impulse, 140.0, true);
        assert!(hit.applied && hit.severed, "edged strike above threshold must sever ForearmR");
        assert!(r.is_missing(BoneId::ForearmR));
        assert!(!r.is_missing(BoneId::UpperArmR));
        assert_eq!(r.missing_limbs, BoneId::ForearmR.bit());

        let mut limb = hit.detached.expect("severing must spawn DetachedLimb");
        assert_eq!(limb.root_bone, BoneId::ForearmR);
        assert_eq!(limb.bones.len(), 1);

        // Verify exact linear momentum conservation: P_remaining + P_detached == P_before + impulse.
        let p_after = v_add(r.linear_momentum(), limb.linear_momentum());
        let p_expected = v_add(p_before, impulse);
        let err = v_len(v_sub(p_after, p_expected));
        assert!(
            err < 1e-3,
            "momentum not conserved across severing: got {p_after:?}, expected {p_expected:?}, err={err}"
        );

        // Step both remaining ragdoll and flying detached limb over 1.0 s cleanly.
        let start_limb_pos = limb.bones[0].pos;
        let dt = 1.0 / 120.0;
        for _ in 0..120 {
            r.step(dt, flat_floor);
            limb.step(dt, flat_floor);
            assert!(r.is_finite() && limb.is_finite());
        }
        let travel = v_len(v_sub(limb.bones[0].pos, start_limb_pos));
        assert!(travel > 3.0, "detached forearm should fly independently, travel={travel:.2}");
        assert!(limb.bones[0].pos[1] >= 0.0, "detached limb should collide with floor");

        // Multi-bone subtree severing (UpperArmL -> [UpperArmL, ForearmL]).
        let arm_hit = r.apply_hit(
            BoneId::UpperArmL,
            r.bones[BoneId::UpperArmL.index()].pos,
            [-35.0, 15.0, 10.0],
            160.0,
            true,
        );
        let mut arm_chain = arm_hit.detached.expect("shoulder sever must spawn 2-bone chain");
        assert_eq!(arm_chain.bones.len(), 2);
        assert_eq!(arm_chain.joints.len(), 1);
        assert!(r.is_missing(BoneId::UpperArmL) && r.is_missing(BoneId::ForearmL));
        for _ in 0..60 {
            arm_chain.step(dt, flat_floor);
            assert!(arm_chain.is_finite());
        }
    }

    #[test]
    fn mid_limb_voxel_slice_diagonal_cut_produces_two_valid_halves() {
        let mut r = Ragdoll::standing([0.0, 0.0, 0.0], 0.35);
        r.bones[BoneId::UpperArmL.index()].vel = [5.0, -2.0, 3.0];
        r.bones[BoneId::UpperArmL.index()].ang_vel = [1.0, 2.0, -1.5];

        let arm_center = r.bones[BoneId::UpperArmL.index()].pos;
        let diag_normal = v_unit_or([0.45, 0.75, -0.48], [0.0, 1.0, 0.0]);
        let slice = r.slice_limb(BoneId::UpperArmL, arm_center, diag_normal);

        assert!(slice.did_split, "diagonal cut through UpperArmL center must split into 2 halves");
        assert!(slice.is_finite(), "MidLimbSlice produced NaN/Inf");
        assert!(
            slice.proximal.voxel_count > 10 && slice.distal.voxel_count > 10,
            "both halves must be non-empty: prox={}, dist={}",
            slice.proximal.voxel_count,
            slice.distal.voxel_count
        );
        assert_eq!(slice.voxel_size, SLICE_PITCH_CELLS);
        // Combined mass must match original bone mass.
        let mass_err = (slice.proximal.mass + slice.distal.mass - r.bones[BoneId::UpperArmL.index()].mass).abs();
        assert!(mass_err < 1e-4, "slice mass not conserved: err={mass_err}");
        // Proximal and distal COMs should lie on opposite sides of the cut plane.
        let d_prox = v_dot(v_sub(slice.proximal.world_com, arm_center), diag_normal);
        let d_dist = v_dot(v_sub(slice.distal.world_com, arm_center), diag_normal);
        assert!(
            d_prox * d_dist < 0.0,
            "proximal and distal COMs should lie on opposite sides of cut plane: {d_prox}, {d_dist}"
        );
    }

    #[test]
    fn smallest_three_wire_packing_round_trip_under_0_003_rad() {
        // Test 13-bone pose wire packet + 5,000 pseudorandom orientations including [0.5, 0.5, 0.5, 0.5] corners.
        let mut max_err = 0.0f32;
        let corners: [Quat; 6] = [
            QUAT_IDENTITY,
            [0.5, 0.5, 0.5, 0.5],
            [-0.5, 0.5, -0.5, 0.5],
            [FRAC_1_SQRT_2, FRAC_1_SQRT_2, 0.0, 0.0],
            [0.0, -FRAC_1_SQRT_2, 0.0, FRAC_1_SQRT_2],
            [0.577_350_26, -0.577_350_26, 0.577_350_26, 0.0],
        ];
        for q in corners {
            let bits = pack_quat_smallest_three(q);
            let u = unpack_quat_smallest_three(bits);
            let err = q_angle_between(q_norm(q), u);
            max_err = max_err.max(err);
        }

        // Deterministic PRNG over SO(3).
        let mut seed = 0x1660_0166u64;
        let mut next_f = || -> f32 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let u = ((seed >> 40) as u32) as f32 / ((1u32 << 24) as f32);
            u * 2.0 - 1.0
        };
        for _ in 0..5000 {
            let q = q_norm([next_f(), next_f(), next_f(), next_f()]);
            let bits = pack_quat_smallest_three(q);
            let u = unpack_quat_smallest_three(bits);
            let err = q_angle_between(q, u);
            max_err = max_err.max(err);
        }
        assert!(
            max_err < 0.003,
            "smallest-three worst-case angular error exceeded 0.003 rad: {max_err:.6}"
        );

        // Full 67-byte Ragdoll pack_pose / unpack_pose round-trip.
        let mut r = Ragdoll::standing([12.5, 4.25, -33.75], 1.1);
        let pose = pose_from_channels(
            1.1,
            &PoseChannels {
                lean: 0.25,
                twist: -0.3,
                lift_r: 1.4,
                bend_r: 0.9,
                swing_l: 0.4,
                knee_l: 0.8,
                ..Default::default()
            },
        );
        r.set_target_pose(pose);
        for _ in 0..24 {
            r.step(1.0 / 120.0, flat_floor);
        }
        r.missing_limbs = BoneId::ForearmR.bit();
        r.mode = RagdollMode::HitReaction;

        let packet = r.pack_pose();
        assert_eq!(packet.len(), POSE_WIRE_BYTES);
        assert_eq!(POSE_WIRE_BYTES, 67);

        let unpacked = unpack_pose(&packet);
        assert_eq!(unpacked.pelvis_pos, r.bones[0].pos);
        assert_eq!(unpacked.missing_limbs, BoneId::ForearmR.bit());
        assert_eq!(unpacked.mode, RagdollMode::HitReaction);

        let mut pose_max_err = 0.0f32;
        for i in 0..BONE_COUNT {
            let err = q_angle_between(r.bones[i].rot, unpacked.bone_rots[i]);
            pose_max_err = pose_max_err.max(err);
        }
        assert!(
            pose_max_err < 0.003,
            "13-bone wire round-trip error exceeded 0.003 rad: {pose_max_err:.6}"
        );
    }

    #[test]
    fn capsule_vs_capsule_and_inter_ragdoll_collision() {
        let mut a = Ragdoll::standing([0.0, 0.0, 0.0], 0.0);
        let mut b = Ragdoll::standing([1.8, 0.0, 0.0], PI); // overlapping shoulders/hips
        let hits = Ragdoll::collide_ragdolls(&mut a, &mut b);
        assert!(hits > 0, "overlapping ragdolls must generate capsule-vs-capsule contacts");
        assert!(a.is_finite() && b.is_finite());

        // External weapon capsule swing into Chest.
        let chest = a.bones[BoneId::Chest.index()].pos;
        let contact = a.collide_capsule(
            [chest[0] - 2.0, chest[1], chest[2]],
            [chest[0] + 2.0, chest[1], chest[2]],
            0.4,
            [0.0, 0.0, -50.0],
            0.2,
        );
        assert!(contact.is_some(), "swept weapon capsule intersecting Chest must register contact");
    }

    #[test]
    fn performance_16_simultaneous_active_ragdolls_under_1_5ms() {
        let make = || -> Vec<Ragdoll> {
            (0..16)
                .map(|i| {
                    let x = (i % 4) as f32 * 12.0;
                    let z = (i / 4) as f32 * 12.0;
                    let mut r = Ragdoll::standing([x, 0.0, z], (i as f32) * 0.4);
                    if i % 4 == 3 {
                        // Mix in some tumbling ragdolls alongside active standing ones.
                        r.set_mode(RagdollMode::FullRagdoll);
                        r.bones[BoneId::Chest.index()].vel = [10.0, 5.0, -8.0];
                    }
                    r
                })
                .collect()
        };

        let dt = 1.0 / 120.0;
        const TICKS: usize = 60;
        // Best of five runs from the same start, as melee.rs and nav/mod.rs time theirs: one run judged alone fails
        // when `cargo test --release` has every core busy (#374). Each run is the same work: warm 10 ticks, time 60.
        let mut per_tick_ms = f64::INFINITY;
        let mut ragdolls: Vec<Ragdoll> = Vec::new();
        for _ in 0..5 {
            ragdolls = make();
            for _ in 0..10 {
                for r in &mut ragdolls {
                    r.step(dt, flat_floor);
                }
            }
            let began = Instant::now();
            for _ in 0..TICKS {
                for r in &mut ragdolls {
                    r.step(dt, flat_floor);
                }
            }
            per_tick_ms = per_tick_ms.min(began.elapsed().as_secs_f64() * 1000.0 / TICKS as f64);
        }
        eprintln!(
            "ragdoll_perf: 16 active ragdolls @ 120 Hz = {:.3} ms/tick ({:.1} us/ragdoll), best of 5",
            per_tick_ms,
            per_tick_ms * 1000.0 / 16.0
        );

        for r in &ragdolls {
            assert!(r.is_finite());
        }
        assert!(
            per_tick_ms < 1.5,
            "16 simultaneous active ragdolls exceeded 1.5 ms/tick budget: {per_tick_ms:.3} ms"
        );
    }

    #[test]
    fn detached_limb_step_ignores_nan_and_inf_dt() {
        let mut r = Ragdoll::standing([0.0, 0.0, 0.0], 0.0);
        let mut limb = r.sever_subtree(BoneId::UpperArmL);
        let before: Vec<[f32; 3]> = limb.bones.iter().map(|b| b.pos).collect();
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.05] {
            limb.step(bad, flat_floor);
        }
        let after: Vec<[f32; 3]> = limb.bones.iter().map(|b| b.pos).collect();
        assert!(limb.is_finite(), "detached limb became non-finite on bad dt");
        assert_eq!(before, after, "detached limb moved on non-finite/negative dt");
    }

    /// Somebody with their reflexes on thrown `dir` at `speed` from `feet`, for three seconds: the most steps on end they held
    /// on to something, and how high their hips are in the end.
    fn held_on(feet: Vec3, dir: f32, speed: f32, solid: impl Fn([i32; 3]) -> bool, going: impl Fn([i32; 3]) -> Option<Vec3>) -> (usize, f32) {
        let mut thrown = Ragdoll::standing_with_reflexes(feet, dir);
        thrown.set_mode(RagdollMode::FullRagdoll);
        for b in &mut thrown.bones {
            b.vel = [dir.cos() * speed, 30.0, dir.sin() * speed];
        }
        let (mut held, mut now) = (0, 0);
        for _ in 0..720 {
            thrown.step_substep_among(1.0 / 240.0, &solid, &going);
            now = if thrown.is_grabbing() { now + 1 } else { 0 };
            held = held.max(now);
        }
        (held, thrown.bones[BoneId::Pelvis.index()].pos[1])
    }

    #[test]
    fn nobody_thrown_down_holds_on_to_the_road_or_to_a_car() {
        // A road with a kerb, and a block as long and as high as a car that rolls along it.
        let road = |c: [i32; 3]| c[1] < 0 || c[1] < 2 && c[2] > 12;
        let car = |c: [i32; 3]| (-23..23).contains(&c[0]) && (2..12).contains(&c[1]) && (-11..11).contains(&c[2]);
        for k in 0..24 {
            let dir = k as f32 * std::f32::consts::TAU / 24.0;
            let (on_road, _) = held_on([0.0, 0.0, 0.0], dir, 60.0 + (k % 4) as f32 * 45.0, road, |_| None);
            assert_eq!(on_road, 0, "thrown {k} of 24 ways on a road they held on to it for {on_road} steps");
            let (on_car, _) = held_on([0.0, 12.0, 0.0], dir, 20.0 + (k % 4) as f32 * 20.0, |c| road(c) || car(c), |c| car(c).then_some([30.0, 0.0, 0.0]));
            assert_eq!(on_car, 0, "thrown {k} of 24 ways off a car they held on to it for {on_car} steps");
        }
    }

    #[test]
    fn whoever_drops_past_a_roof_edge_within_reach_hangs_from_it() {
        let house = |c: [i32; 3]| c[1] < 0 || c[0] < 0 && c[1] < 60;
        for k in 0..8 {
            let (held, high) = held_on([1.0 + k as f32 * 0.5, 62.0, 0.0], std::f32::consts::PI * k as f32 / 4.0, 4.0, house, |_| None);
            // Towards the house or along it they hang from its edge. Thrown out from it they come down on the road, and leave
            // go of that: on the old rule they held on to it for over a second.
            let (hangs, most) = if (2..=5).contains(&k) { (true, usize::MAX) } else { (false, 12) };
            assert!((high > 40.0) == hangs && (held > 240) == hangs && held <= most, "{k} of 8: held on for {held} steps, with their hips {high:.0} cells up in the end");
        }
    }

    /// The same edge over the same drop, once a roof's and once a car's that stands at the edge of a quay: the drop would let
    /// them hold on to either, so it is being a car's that does not.
    #[test]
    fn nobody_holds_on_to_a_car_over_a_drop() {
        let edge = |c: [i32; 3]| c[1] < 0 || c[0] < 0 && c[1] < 60;
        for k in 2..=5 {
            let thrown = |going: &dyn Fn([i32; 3]) -> Option<Vec3>| held_on([1.0 + k as f32 * 0.5, 62.0, 0.0], std::f32::consts::PI * k as f32 / 4.0, 4.0, edge, going).0;
            assert!(thrown(&|_| None) > 240, "{k}: a roof's edge is held on to");
            assert_eq!(thrown(&|c| (edge(c) && c[1] >= 45).then_some([0.0; 3])), 0, "{k}: a car's is not");
        }
    }

    #[test]
    fn survival_reflexes_stumble_blast_cover_grab_cling_and_auto_stand_up() {
        let dt = 1.0 / 120.0;

        // 1. Balance stumble recovery: strong lateral shove triggers catch-step & recovers upright.
        let mut stumbler = Ragdoll::standing_with_reflexes([0.0, 0.0, 0.0], 0.0);
        for b in &mut stumbler.bones {
            b.vel[0] = 22.0;
        }
        let mut saw_stumble = false;
        for _ in 0..90 {
            stumbler.step(dt, flat_floor);
            assert!(stumbler.is_finite());
            if stumbler.active_reflex() == SurvivalReflex::StumbleRecovery {
                saw_stumble = true;
            }
        }
        assert!(saw_stumble, "lateral shove must engage StumbleRecovery reflex");
        assert_eq!(stumbler.mode, RagdollMode::Locomotion, "stumbler must recover to Locomotion");
        assert!(
            stumbler.pelvis_up_dot() > 0.90,
            "stumbler must remain upright after catch-step: up_dot={:.3}",
            stumbler.pelvis_up_dot()
        );
        assert!(
            stumbler.bones[BoneId::Pelvis.index()].pos[0] > 1.0,
            "catch-step anchor must advance with shove rather than snapping back to 0: x={:.2}",
            stumbler.bones[BoneId::Pelvis.index()].pos[0]
        );

        // 2. Blast cover pose: nearby blast triggers crouch + raised elbow-bent head-shield pose.
        let mut cover = Ragdoll::standing_with_reflexes([0.0, 0.0, 0.0], 0.0);
        let stand_pelvis_y = cover.bones[BoneId::Pelvis.index()].pos[1];
        cover.trigger_blast_cover([0.0, 6.0, -25.0], 0.95);
        assert_eq!(cover.active_reflex(), SurvivalReflex::BlastCover);
        let mut min_pelvis_y = stand_pelvis_y;
        let mut max_elbow_bend = 0.0f32;
        for _ in 0..45 {
            cover.step(dt, flat_floor);
            assert!(cover.is_finite());
            min_pelvis_y = min_pelvis_y.min(cover.bones[BoneId::Pelvis.index()].pos[1]);
            if let Some(el) = cover.hinge_angle(BoneId::ForearmL) {
                max_elbow_bend = max_elbow_bend.max(el);
            }
        }
        assert!(
            min_pelvis_y < stand_pelvis_y - 1.0,
            "blast cover must crouch pelvis down: stand={stand_pelvis_y:.2}, min={min_pelvis_y:.2}"
        );
        assert!(
            max_elbow_bend > 1.0,
            "blast cover must bend elbows sharply to shield head: max_elbow={max_elbow_bend:.2}"
        );

        // 3. Grab & cling arrests fall in FullRagdoll and releases cleanly once stamina runs out.
        let mut climber = Ragdoll::standing_with_reflexes([0.0, 30.0, 0.0], 0.0);
        climber.reflexes.grab_stamina = 0.65;
        climber.set_mode(RagdollMode::FullRagdoll);
        let tip_l = climber.hand_tip_world(BoneId::ForearmL);
        let tip_r = climber.hand_tip_world(BoneId::ForearmR);
        let anchor_l = [tip_l[0], tip_l[1] + 0.5, tip_l[2]];
        let anchor_r = [tip_r[0], tip_r[1] + 0.5, tip_r[2]];
        assert!(climber.try_grab_anchor(BoneId::ForearmL, anchor_l));
        assert!(climber.try_grab_anchor(BoneId::ForearmR, anchor_r));
        assert_eq!(climber.active_reflex(), SurvivalReflex::GrabCling);

        let start_y = climber.bones[BoneId::Pelvis.index()].pos[1];
        // Step 0.30 s while clinging: free-fall would drop 0.5 * 98 * 0.30^2 = 4.41 cells (and climbing hands stay anchored).
        for _ in 0..36 {
            climber.step(dt, flat_floor);
            assert!(climber.is_finite());
        }
        assert!(climber.is_grabbing(), "hands must still be holding before stamina expires");
        let cling_drop = start_y - climber.bones[BoneId::Pelvis.index()].pos[1];
        assert!(
            cling_drop < 4.0,
            "latched hands must arrest hanging fall in FullRagdoll: drop={cling_drop:.2}"
        );
        // Exhaust stamina and verify grip lets go cleanly.
        for _ in 0..160 {
            climber.step(dt, flat_floor);
        }
        assert!(!climber.is_grabbing(), "grip must release cleanly once stamina depletes");

        // 4. Autonomous dynamic stand-up from settled FullRagdoll back into Locomotion.
        let mut riser = Ragdoll::standing_with_reflexes([0.0, 0.0, 0.0], 0.0);
        riser.reflexes.stand_up_delay = 0.25;
        riser.place_lying(0.0, GetUpOrientation::Supine);
        let mut saw_standing_up = false;
        for _ in 0..240 {
            riser.step(dt, flat_floor);
            assert!(riser.is_finite());
            if riser.active_reflex() == SurvivalReflex::StandingUp {
                saw_standing_up = true;
            }
        }
        assert!(saw_standing_up, "auto_stand_up must trigger StandingUp after settling on ground");
        assert_eq!(riser.mode, RagdollMode::Locomotion, "riser must recover to upright Locomotion");
        assert!(
            riser.pelvis_up_dot() > 0.90,
            "riser must stand upright after autonomous GetUp: up_dot={:.3}",
            riser.pelvis_up_dot()
        );
    }

    // ── Support (#1405): what may hold a body up ────────────────────────────

    /// Somebody who has stood on the flat floor for two seconds, with their reflexes on as the page has them.
    fn settled() -> Ragdoll {
        let mut r = Ragdoll::standing([0.0; 3], 0.0);
        r.enable_survival_reflexes();
        for _ in 0..240 {
            r.step(1.0 / 120.0, flat_floor);
        }
        r
    }

    /// What became of a body in two seconds of 120 Hz ticks, the first being 1.
    #[derive(Debug, Default)]
    struct Course {
        /// How far the pelvis came down in the first half second (cells). Falling freely it is 11.6.
        half: f32,
        /// The first tick that began to catch its balance, and the first that ended a blow's reaction or a getting up on its
        /// feet, with neither sole on a floor.
        catches: Option<usize>,
        recovers: Option<usize>,
        /// Ticks spent catching its balance.
        stumbles: usize,
        mode: Option<RagdollMode>,
        up: f32,
    }

    /// `hit`: a blow on the middle of a bone (kg cells/s). `floor`: whether the floor they stood on is still there.
    fn course(mut r: Ragdoll, hit: Option<(BoneId, Vec3)>, floor: bool) -> Course {
        if let Some((bone, impulse)) = hit {
            let at = r.bones[bone.index()].pos;
            assert!(r.apply_hit(bone, at, impulse, 0.0, false).applied);
        }
        let from = r.bones[BoneId::Pelvis.index()].pos[1];
        let (mut c, mut mode, mut stumbled) = (Course::default(), r.mode, false);
        for tick in 1..=240 {
            r.step(1.0 / 120.0, |cell| floor && flat_floor(cell));
            assert!(r.is_finite());
            let stands = floor && [BoneId::FootL, BoneId::FootR].iter().any(|b| r.bones[b.index()].aabb().0[1] < 0.05);
            let stumbles = r.active_reflex() == SurvivalReflex::StumbleRecovery;
            if stumbles && !stumbled && !stands {
                c.catches.get_or_insert(tick);
            }
            if r.mode == RagdollMode::Locomotion && mode != RagdollMode::Locomotion && !stands {
                c.recovers.get_or_insert(tick);
            }
            (mode, stumbled) = (r.mode, stumbles);
            c.stumbles += stumbles as usize;
            if tick == 60 {
                c.half = from - r.bones[BoneId::Pelvis.index()].pos[1];
            }
        }
        (c.mode, c.up) = (Some(r.mode), r.pelvis_up_dot());
        c
    }

    /// Shoves too weak to knock anybody down: to the side, and straight back.
    const SHOVES: [(BoneId, Vec3); 5] = [
        (BoneId::Chest, [300.0, 0.0, 0.0]),
        (BoneId::Chest, [440.0, 0.0, 0.0]),
        (BoneId::Chest, [0.0, 0.0, 375.0]),
        (BoneId::Pelvis, [300.0, 0.0, 0.0]),
        (BoneId::Pelvis, [440.0, 0.0, 0.0]),
    ];

    #[test]
    fn a_standing_body_keeps_its_stance_on_a_floor() {
        let r = settled();
        let c = course(r.clone(), None, true);
        assert!(r.missing_limbs == 0 && c.half.abs() < 0.02 && c.up > 0.999 && c.stumbles == 0, "{c:?}");
        assert_eq!(c.mode, Some(RagdollMode::Locomotion));
    }

    #[test]
    fn a_weak_shove_is_recovered_from_on_a_floor() {
        for (bone, impulse) in SHOVES {
            let c = course(settled(), Some((bone, impulse)), true);
            assert!(c.catches.is_none() && c.recovers.is_none() && c.up > 0.95, "{bone:?} {impulse:?}: {c:?}");
            assert_eq!(c.mode, Some(RagdollMode::Locomotion), "{bone:?} {impulse:?}");
            assert_eq!(c.stumbles > 0, bone == BoneId::Pelvis, "only a blow on the hips makes them step: {bone:?} {impulse:?}: {c:?}");
        }
    }

    #[test]
    fn a_blow_of_450_knocks_down_and_one_just_under_does_not() {
        for bone in [BoneId::Chest, BoneId::Pelvis] {
            for (impulse, falls) in [(449.9, false), (450.0, true), (500.0, true)] {
                let c = course(settled(), Some((bone, [impulse, 0.0, 0.0])), true);
                assert_eq!(c.mode == Some(RagdollMode::FullRagdoll), falls, "{bone:?} {impulse}: {c:?}");
            }
        }
    }

    #[test]
    fn a_limp_body_falls_when_its_floor_goes() {
        let mut limp = settled();
        limp.set_mode(RagdollMode::FullRagdoll);
        let c = course(limp, None, false);
        assert!(c.half > 11.0, "{c:?}");
        for bone in [BoneId::Chest, BoneId::Pelvis] {
            let c = course(settled(), Some((bone, [500.0, 0.0, 0.0])), false);
            assert!(c.half > 11.0 && c.catches.is_none() && c.recovers.is_none(), "{bone:?}: {c:?}");
        }
    }

    #[test]
    fn a_standing_body_falls_when_its_floor_goes() {
        let c = course(settled(), None, false);
        assert!(c.half > 5.0, "half a second after the floor went the hips are {:.2} cells lower: {c:?}", c.half);
    }

    #[test]
    fn a_shoved_body_falls_when_its_floor_goes() {
        for (bone, impulse) in SHOVES {
            let c = course(settled(), Some((bone, impulse)), false);
            assert!(c.half > 5.0, "{bone:?} {impulse:?}: half a second after the floor went the hips are {:.2} cells lower: {c:?}", c.half);
        }
    }

    #[test]
    fn nobody_catches_their_balance_with_no_floor() {
        for impulse in [300.0, 440.0] {
            let c = course(settled(), Some((BoneId::Pelvis, [impulse, 0.0, 0.0])), false);
            // (The floor goes in the very step they are struck in. They know of it a twentieth of a second later, as a foot is off
            // the ground for about so long in any step over a kerb, and begin to catch themselves until then.)
            assert!(c.stumbles <= 8, "{impulse}: caught their balance on nothing from tick {:?}, for {} ticks: {c:?}", c.catches, c.stumbles);
        }
    }

    #[test]
    fn nobody_recovers_from_a_blow_with_no_floor() {
        for (bone, impulse) in SHOVES {
            let c = course(settled(), Some((bone, impulse)), false);
            assert!(c.recovers.is_none(), "{bone:?} {impulse:?}: on their feet again in the air at tick {:?}: {c:?}", c.recovers);
        }
    }

    #[test]
    fn nobody_gets_up_with_no_floor() {
        let mut r = settled();
        r.place_lying(0.0, GetUpOrientation::Supine);
        r.begin_get_up();
        let c = course(r, None, false);
        assert!(c.recovers.is_none(), "stood up on nothing at tick {:?}: {c:?}", c.recovers);
    }

    /// Nor is it one to be struck in the middle of a stride, with both feet off the ground: they come down on it.
    #[test]
    fn who_is_struck_between_two_steps_comes_down_on_the_ground() {
        for over in [0.2, 0.5, 1.0, 1.5] {
            for legs in [None, Some(SHORT)] {
                for (bone, impulse) in SHOVES {
                    let mut d = Drawn { hips: [0.0, 20.0, 0.0], vel: [0.0, 0.0, -40.0], ..drawn(0.0, 0.0, &STRIDE) };
                    let low = |r: &Ragdoll| [BoneId::FootL, BoneId::FootR].map(|b| r.bones[b.index()].aabb().0[1]).into_iter().fold(f32::INFINITY, f32::min);
                    d.hips[1] += over - low(&Ragdoll::as_drawn_on([0.0; 3], 0.0, &d, legs.as_ref()));
                    let mut r = Ragdoll::as_drawn_on([0.0; 3], 0.0, &d, legs.as_ref());
                    r.enable_survival_reflexes();
                    let at = r.bones[bone.index()].pos;
                    r.apply_hit(bone, at, impulse, 0.0, false);
                    let mut down = f32::INFINITY;
                    for _ in 0..60 {
                        r.step(1.0 / 120.0, flat_floor);
                        down = down.min(low(&r));
                        assert_ne!(r.mode, RagdollMode::FullRagdoll, "{over} over the ground, struck on the {bone:?} by {impulse:?}, they went limp");
                    }
                    assert!(down < 0.1, "{over} over the ground, struck on the {bone:?}, they were held {down:.2} over it");
                }
            }
        }
    }

    /// Made too high over good ground they come down on it once, and stay, straight or with bent knees or with their feet gone. The
    /// hold still aimed at where they had been made: it would have lifted them off again as they touched, let go, and had them
    /// tremble there.
    #[test]
    fn who_is_made_too_high_comes_down_once_and_stays_down() {
        let crouched = PoseChannels { swing_l: 1.0, swing_r: 1.0, knee_l: 1.5, knee_r: 1.5, ankle_l: 0.5, ankle_r: 0.5, ..Default::default() };
        let mut wrong = Vec::new();
        for (what, ch, footless) in [("straight", PoseChannels::default(), false), ("in a stride", STRIDE, false), ("crouched", crouched, false), ("without feet", PoseChannels::default(), true)] {
            for over in [0.0, 0.5, 1.0, 1.9] {
                for legs in [None, Some(SHORT)] {
                    let soles = if footless { [BoneId::ShinL, BoneId::ShinR] } else { [BoneId::FootL, BoneId::FootR] };
                    let low = |r: &Ragdoll| soles.map(|b| r.bones[b.index()].aabb().0[1]).into_iter().fold(f32::INFINITY, f32::min);
                    let mut d = drawn(0.0, 0.0, &ch);
                    d.hips = [0.0, 20.0, 0.0];
                    d.hips[1] += over - low(&Ragdoll::as_drawn_on([0.0; 3], 0.0, &d, legs.as_ref()));
                    let mut r = Ragdoll::as_drawn_on([0.0; 3], 0.0, &d, legs.as_ref());
                    if footless {
                        for b in [BoneId::FootL, BoneId::FootR] {
                            let _ = r.sever_subtree(b);
                        }
                    }
                    let (mut lost, mut held, mut hips, mut off) = (0, true, (f32::INFINITY, f32::NEG_INFINITY), 0.0f32);
                    for step in 0..3 * 120 {
                        r.step(1.0 / 120.0, flat_floor);
                        // (A second to come down and come to rest in, and two more: a stagger lasts half a second.)
                        if step < 120 {
                            continue;
                        }
                        let holds = r.unborne <= sim::LETS_GO_AFTER;
                        lost += (held && !holds) as usize;
                        held = holds;
                        let y = r.bones[BoneId::Pelvis.index()].pos[1];
                        hips = (hips.0.min(y), hips.1.max(y));
                        off = off.max(low(&r));
                    }
                    let sways = hips.1 - hips.0;
                    println!("made {over} over the ground {what}: {off:.3} over it at most, off it {lost} times, hips go up and down by {sways:.3}, {:?}", r.mode);
                    if r.mode == RagdollMode::FullRagdoll || off > 0.1 || lost > 0 || sways > 0.15 {
                        wrong.push(format!("{what}, made {over} over the ground: {off:.2} over it at most, off it {lost} times, hips up and down by {sways:.2}, {:?}", r.mode));
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// A wall they fall along is no ground near under them: they were kept upright and held to where they had stood.
    #[test]
    fn whoever_falls_along_a_wall_falls() {
        for (bone, impulse) in SHOVES {
            for gap in [0, 1] {
                let mut r = settled();
                let side = [BoneId::FootL, BoneId::FootR].map(|b| r.bones[b.index()].aabb().1[0]).into_iter().fold(f32::NEG_INFINITY, f32::max).floor() as i32 + gap;
                let (at, from) = (r.bones[bone.index()].pos, r.bones[BoneId::Pelvis.index()].pos[1]);
                assert!(r.comes_down_to(&mut |c: [i32; 3]| c[0] >= side).is_none() && r.comes_down_to(&mut |c: [i32; 3]| c[0] >= side || flat_floor(c)).is_some());
                r.apply_hit(bone, at, impulse, 0.0, false);
                for _ in 0..60 {
                    r.step(1.0 / 120.0, |c| c[0] >= side);
                }
                let fell = from - r.bones[BoneId::Pelvis.index()].pos[1];
                assert!(r.mode == RagdollMode::FullRagdoll && fell > 5.0, "{bone:?} {impulse:?}, a wall {gap} cells beside them: {:?}, {fell:.1} cells lower after half a second", r.mode);
            }
        }
    }

    /// Cells of a ground to stagger on.
    type Ground = fn([i32; 3]) -> bool;

    /// But a foot is off the ground for a moment in any stagger over a kerb, a slope or rubble, and that is no fall: as long as
    /// one lasts they are held up, and nobody who was not knocked down goes limp.
    #[test]
    fn a_stagger_over_rough_ground_is_no_fall() {
        let grounds: [(&str, Ground); 9] = [
            ("flat", flat_floor),
            ("a kerb of one cell", |c| c[1] < (c[0] >= 0) as i32),
            ("a kerb of two", |c| c[1] < 2 * (c[0] >= 0) as i32),
            ("a slope of 1 in 6", |c| c[1] < c[2].div_euclid(6)),
            ("a slope of 1 in 3", |c| c[1] < c[2].div_euclid(3)),
            ("a slope of 1 in 2, across", |c| c[1] < c[0].div_euclid(2)),
            ("stairs", |c| c[1] < 2 * c[2].div_euclid(3)),
            ("rubble", |c| c[1] < (c[0] * 73 + c[2] * 151 + c[0] * c[2] * 7).rem_euclid(5) / 2),
            ("a hole under one foot", |c| c[1] < if (1..4).contains(&c[0]) && (-2..3).contains(&c[2]) { -3 } else { 0 }),
        ];
        const LONG: Legs = Legs { thigh: 5.0, shin: 4.6, ankle: 0.9, joint: [0.9, -0.4, 0.2], heel: 0.6, toe: 1.7 };
        for (name, solid) in grounds {
            for legs in [None, Some(SHORT), Some(LONG)] {
                let mut longest = 0.0f32;
                for (bone, impulse) in SHOVES.into_iter().chain([(BoneId::Chest, [0.0; 3]), (BoneId::Pelvis, [0.0, 0.0, 440.0]), (BoneId::Pelvis, [0.0, 200.0, -390.0]), (BoneId::ThighL, [440.0, 0.0, 0.0])]) {
                    // Their feet are where the page has them, on the top under their middle.
                    let top = (-20..20).rev().find(|&y| solid([0, y, 0])).unwrap() as f32 + 1.0;
                    let hip = legs.map_or(8.95, |l: Legs| l.thigh + l.shin + l.ankle - l.joint[1]);
                    let d = Drawn { hips: [0.0, top + hip, 0.0], ..drawn(0.0, 0.0, &PoseChannels::default()) };
                    let mut r = Ragdoll::as_drawn_on([0.0, top, 0.0], 0.0, &d, legs.as_ref());
                    r.enable_survival_reflexes();
                    let at = r.bones[bone.index()].pos;
                    r.apply_hit(bone, at, impulse, 0.0, false);
                    // (By then the page has taken them back for the street: no reaction to a blow lasts longer than half a second.)
                    for _ in 0..60 {
                        r.step(1.0 / 120.0, solid);
                        longest = longest.max(r.unborne);
                        assert_ne!(r.mode, RagdollMode::FullRagdoll, "on {name}, struck on the {bone:?} by {impulse:?}, they fell with nothing knocking them down");
                    }
                }
                println!("on {name}, {} legs: {:.0} ms at most with nothing under their feet", legs.map_or("everybody's", |l| if l.thigh < 4.0 { "short" } else { "long" }), 1000.0 * longest);
            }
        }
    }
