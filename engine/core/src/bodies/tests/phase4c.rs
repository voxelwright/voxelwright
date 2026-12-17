//! Phase 4C (#1778) regression tests:
//! - Dynamic-vs-static domino crush carving (Tower-A-into-Tower-B cascading domino collapse + determinism)
//! - High-speed (120–150 mph) swept contact against 20–40 cm support legs (zero tunneling)
//! - Tagged breakaway support shear impulse cap (5–12% tactile speed dip without halting/wrecking + O(1) trap detach)
//! - Phase 4B -> 4A DynamicSbvDesc COM-relative `local_origin`, sub-voxel exactness, and f64 UTM precision

use super::*;
use crate::bodies::living::tests::records;
use crate::kinds::{ASPHALT, BRICK, CONCRETE, GLASS, OWN, STEEL, kind};
use crate::sbv::{RegionHandle, RegionState, SBV_FLAG_TRANSLUCENT, unpack_extents};
use crate::scratch::BoxRun;

fn flat_asphalt_plain(bodies: &mut Bodies, y_top: i32) {
    bodies.ground.push(
        Edit::Boxes(vec![BoxRun {
            x0: 600,
            x1: 960,
            y0: y_top - 4,
            y1: y_top + 1,
            z0: 3980,
            z1: 4140,
            kind: kind(ASPHALT, OWN),
        }]),
        false,
        None,
    );
}

fn spawn_test_car(bodies: &mut Bodies, low: [i32; 3], vx: f32) -> u32 {
    // Realistic 2-ton car box: 40 x 14 x 18 cells (4.0 m x 1.4 m x 1.8 m), facing +X.
    let size = [40usize, 14, 18];
    let cells = vec![kind(STEEL, OWN); size[0] * size[1] * size[2]];
    let id = bodies.spawn(cells, size, low, false);
    assert!(id > 0, "car must spawn");
    // Target ~2,000 kg car mass via ballast (`inv_mass ≈ 1/2000`).
    let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
    let cur_mass = 1.0 / bodies.list[idx].inv_mass;
    let target_mass = 2000.0f32;
    let scale_i = cur_mass / target_mass;
    bodies.list[idx].inv_mass = 1.0 / target_mass;
    for row in &mut bodies.list[idx].inv_inertia {
        for v in row {
            *v *= scale_i;
        }
    }
    // 4-wheel high-speed sports car motor (11 header floats + 4 * 6 wheel floats, front = 0 (+X)).
    let mut motor = vec![0.0, 0.88, 70.0, 750.0, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 420.0];
    for (x, z, reach, front) in [
        (32.0f32, 2.5f32, 5.2f32, true),
        (32.0, 15.5, 5.2, true),
        (8.0, 2.5, 5.8, false),
        (8.0, 15.5, 5.8, false),
    ] {
        motor.extend([x, 3.5, z, reach, front as u32 as f32, 1.0]);
    }
    assert!(bodies.motor(id, &motor));
    bodies.drive(id, 0.15, 0.0, 0.0, false, false);
    if let Some(car) = bodies.list.iter_mut().find(|b| b.id == id) {
        car.vel = [vx, 0.0, 0.0];
        car.asleep = false;
    }
    id
}

#[test]
fn tower_a_into_tower_b_cascading_domino_collapse_and_determinism() {
    fn run_domino_scenario() -> (usize, u32, u32, u32, usize, usize) {
        let mut bodies = Bodies::with_unshifted_origin();
        flat_asphalt_plain(&mut bodies, 2400);

        // Tower B (static brick neighbour at x = 716..722, y = 2401..2449, z = 4041..4047):
        // A tall slender brick tower (6 x 48 x 6 cells = 0.6 m x 4.8 m x 0.6 m) standing next to
        // Tower A so when Tower A tips and crushes through Tower B's mid-section (~y=2428..2432),
        // BrickGraph severs Tower B and collapses its upper section as a cascading Dynamic SBV!
        bodies.ground.push(
            Edit::Boxes(vec![BoxRun {
                x0: 716,
                x1: 722,
                y0: 2401,
                y1: 2449,
                z0: 4041,
                z1: 4047,
                kind: kind(BRICK, OWN),
            }]),
            false,
            None,
        );

        // Tower A (heavy concrete Dynamic SBV slab at x = 700..708, y = 2403..2435, z = 4040..4048):
        // 8 x 32 x 8 = 2,048 cells (~4,915 kg), tipping and slamming into Tower B along +X!
        let tower_a_cells = vec![kind(CONCRETE, OWN); 8 * 32 * 8];
        let h_a = bodies
            .register_region(tower_a_cells, [8, 32, 8], [700, 2403, 4040], 0x4001, 0)
            .expect("register Tower A");
        // Tip Tower A hard into Tower B (+X velocity + gentle forward tilt into the pier).
        let id_a = bodies
            .detach_region(h_a, [58.0, -2.0, 0.0], [0.0, 0.0, -0.5])
            .expect("detach Tower A");
        assert!(id_a > 0);

        let mut peak_sbv_count = 1usize;
        for _ in 0..360 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let sbv_n = bodies.sync_dynamic_sbvs().len();
            peak_sbv_count = peak_sbv_count.max(sbv_n);
            for b in &bodies.list {
                assert!(b.pos.iter().all(|v| v.is_finite()), "non-finite pos on body {}", b.id);
                assert!(b.vel.iter().all(|v| v.is_finite()), "non-finite vel on body {}", b.id);
            }
        }
        assert_eq!(bodies.asleep_unsupported(), 0, "zero unsupported sleepers after domino collapse");

        let intents = bodies.domino_crush_intents();
        let n_intents = intents.len();
        let static_carved: u32 = intents.iter().map(|i| i.static_cells_carved).sum();
        let dyn_carved: u32 = intents.iter().map(|i| i.dynamic_cells_carved).sum();
        let detached_clusters: u32 = intents.iter().map(|i| i.detached_clusters).sum();
        // Count how many original upper Tower B cells (y = 2433..2449) remain standing at their initial static position.
        let mut remaining_upper_b = 0usize;
        for y in 2433..2449 {
            for z in 4041..4047 {
                for x in 716..722 {
                    if bodies.ground.solid(x, y, z) {
                        remaining_upper_b += 1;
                    }
                }
            }
        }
        (n_intents, static_carved, dyn_carved, detached_clusters, peak_sbv_count, remaining_upper_b)
    }

    let r1 = run_domino_scenario();
    let r2 = run_domino_scenario();
    assert_eq!(r1, r2, "Tower-A-into-Tower-B domino collapse must be bit-deterministic across runs");

    let (n_intents, static_carved, dyn_carved, detached_clusters, peak_sbvs, remaining_upper_b) = r1;
    assert!(n_intents >= 1, "expected >= 1 domino crush intent, got {n_intents}");
    assert!(static_carved > 0, "domino impact must carve struck static Tower B bricks (got {static_carved})");
    assert!(dyn_carved > 0, "domino impact must carve impacting Tower A leading edge (got {dyn_carved})");
    assert!(detached_clusters >= 1, "Tower B BrickGraph stress/connectivity must detach >= 1 cluster (got {detached_clusters})");
    assert!(peak_sbvs >= 2, "Tower B detachment must spawn a second active Dynamic SBV (peak={peak_sbvs})");
    assert!(
        remaining_upper_b < 6 * 16 * 6 / 4,
        "Tower B upper section must collapse out of its original static cells (remaining={remaining_upper_b})"
    );
}

#[test]
fn high_speed_120_to_150_mph_swept_breakaway_support_dips_without_tunneling_or_halting() {
    // Test both 120 mph (536.4 cells/s) against a 20 cm (2-cell) leg
    // and 150 mph (670.6 cells/s) against a 40 cm (4-cell) leg with linked O(1) RegionHandle trap.
    for (speed_cells_s, leg_thick, dip_target) in [(536.4f32, 2i32, 0.07f32), (670.6f32, 4i32, 0.10f32)] {
        let mut bodies = Bodies::with_unshifted_origin();
        flat_asphalt_plain(&mut bodies, 2400);

        // Build a 20–40 cm support leg at x = 760..760+leg_thick, y = 2401..2421, z = 4047..4047+leg_thick.
        let leg_lo = [760, 2401, 4047];
        let leg_hi = [760 + leg_thick, 2421, 4047 + leg_thick];
        bodies.ground.push(
            Edit::Boxes(vec![BoxRun {
                x0: leg_lo[0],
                x1: leg_hi[0],
                y0: leg_lo[1],
                y1: leg_hi[1],
                z0: leg_lo[2],
                z1: leg_hi[2],
                kind: kind(WOOD, OWN),
            }]),
            false,
            None,
        );
        // Register an overhead trap slab to detach in O(1) when the leg shears.
        let trap_h = bodies
            .register_region(vec![kind(CONCRETE, OWN); 8 * 4 * 8], [8, 4, 8], [758, 2421, 4044], 0x7701, 0)
            .expect("register overhead trap");
        let sup_id = bodies.register_breakaway_support(leg_lo, leg_hi, dip_target, trap_h);
        assert!(sup_id > 0);

        // Spawn car well ahead of the leg (x = 700..740 -> nose at 740, leg at 760 -> 20 cells = 2 m away).
        let car_id = spawn_test_car(&mut bodies, [700, 2404, 4039], speed_cells_s);

        let mut sheared_speed_ratio: Option<f32> = None;
        let mut prev_vx = speed_cells_s;
        for _ in 0..16 {
            bodies.out.clear();
            bodies.advance(STEP);
            let car = bodies.list.iter().find(|b| b.id == car_id).expect("car must not shatter/wreck on breakaway leg");
            assert!(car.wear < 0.5, "breakaway leg must not wreck the car (wear={})", car.wear);
            if !bodies.breakaway_supports()[0].intact && sheared_speed_ratio.is_none() {
                sheared_speed_ratio = Some(car.vel[0] / prev_vx);
            }
            prev_vx = car.vel[0];
        }

        // 1. Must never tunnel: the tagged 20-40 cm leg MUST be sheared and cleared from Ground.
        assert!(!bodies.breakaway_supports()[0].intact, "high-speed car at {speed_cells_s} cells/s tunneled {leg_thick}-cell leg");
        let still_solid = (leg_lo[0]..leg_hi[0]).any(|x| {
            (leg_lo[1]..leg_hi[1]).any(|y| (leg_lo[2]..leg_hi[2]).any(|z| bodies.ground.solid(x, y, z)))
        });
        assert!(!still_solid, "sheared breakaway leg cells must be cleared from Ground");

        // 2. Speed dip must be tuned ~5-12% (never halting the vehicle!).
        let ratio = sheared_speed_ratio.expect("must capture post-shear speed ratio");
        let dip_actual = 1.0 - ratio;
        assert!(
            (0.04..=0.14).contains(&dip_actual),
            "expected ~5-12% tactile speed dip (target {dip_target:.2}), got {:.1}% (ratio={ratio:.3})",
            dip_actual * 100.0
        );

        // 3. Car must pass cleanly beyond the leg position without halting.
        let car_final = bodies.list.iter().find(|b| b.id == car_id).expect("car survives");
        let car_world_x = bodies.origin.world(car_final.pos)[0];
        assert!(
            car_world_x > leg_hi[0] as f64 + 10.0,
            "car must continue past sheared leg (car_x={car_world_x:.1}, leg_hi={})",
            leg_hi[0]
        );
        assert!(
            car_final.vel[0] > speed_cells_s * 0.80,
            "car must not halt after shearing breakaway leg (vx={:.1} vs initial {speed_cells_s:.1})",
            car_final.vel[0]
        );

        // 4. Overhead RegionHandle trap must detach in O(1) into an active Dynamic SBV.
        assert!(
            matches!(bodies.regions.state(trap_h), Some(RegionState::Detached { .. })),
            "shearing breakaway support must detach linked overhead trap RegionHandle"
        );
        assert_eq!(bodies.regions.detach_brick_scans, 0, "triggered RegionHandle detach must stay O(1)");
    }
}

#[test]
fn high_speed_150_mph_non_breakaway_20cm_pillar_never_tunnels() {
    let mut bodies = Bodies::with_unshifted_origin();
    flat_asphalt_plain(&mut bodies, 2400);

    // Rigid non-breakaway 20 cm (2x20x2) steel pillar dead-center in the car's path (between bumper corners!).
    let pillar_x = 760;
    bodies.ground.push(
        Edit::Boxes(vec![BoxRun {
            x0: pillar_x,
            x1: pillar_x + 2,
            y0: 2401,
            y1: 2425,
            z0: 4047,
            z1: 4049,
            kind: kind(STEEL, OWN),
        }]),
        false,
        None,
    );

    let v0 = 670.6f32; // 150 mph = 5.59 cells/step (> 2x pillar thickness!)
    let car_id = spawn_test_car(&mut bodies, [700, 2404, 4039], v0);
    // Keep vehicle intact (`keep = true`) so we can measure its post-impact velocity & position cleanly.
    if let Some(live) = bodies.list.iter_mut().find(|b| b.id == car_id).and_then(|b| b.live.as_mut()) {
        live.keep = true;
    }

    let mut min_vx = v0;
    let mut max_nose_x = 740.0f64;
    for _ in 0..10 {
        bodies.out.clear();
        bodies.advance(STEP);
        if let Some(car) = bodies.list.iter().find(|b| b.id == car_id) {
            min_vx = min_vx.min(car.vel[0]);
            let nose_x = bodies.origin.world(car.pos)[0] + 20.0;
            max_nose_x = max_nose_x.max(nose_x);
        }
    }
    // Without swept dense bumper CCD, a 150 mph car travels 55.9 cells in 10 steps (nose -> 795.9)
    // with vx staying ~670 cells/s, completely tunneling the 2-cell pillar at x=760..762!
    assert!(
        min_vx < v0 * 0.45,
        "150 mph car tunneled non-breakaway 20 cm steel pillar (min_vx={min_vx:.1}, v0={v0:.1}, max_nose_x={max_nose_x:.1})"
    );
    assert!(
        max_nose_x < (pillar_x + 12) as f64,
        "car nose passed through non-breakaway 20 cm pillar (max_nose_x={max_nose_x:.1}, pillar={pillar_x})"
    );
}

#[test]
fn dynamic_sbv_sync_local_origin_subvoxel_exact_and_f64_utm_precision() {
    let mut bodies = Bodies::with_unshifted_origin();
    // Place an odd-sized 7x5x9 mixed concrete+glass region at SF UTM scale (55 km East, 418 km North).
    let low = [550_000, 2420, 4_180_000];
    let size = [7usize, 5, 9];
    let mut cells = vec![kind(CONCRETE, OWN); size[0] * size[1] * size[2]];
    cells[0] = kind(GLASS, OWN);
    let h = bodies
        .register_region(cells, size, low, 0x3000, 0)
        .expect("register UTM-scale SBV");
    let id = bodies
        .detach_region(h, [0.0; 3], [0.0; 3])
        .expect("detach UTM-scale SBV");

    // Rotate by a non-trivial unit quaternion (37 deg about Y, 19 deg about X).
    let q_raw = [0.16f32, 0.31, 0.08, 0.933];
    let q_len = (q_raw[0] * q_raw[0] + q_raw[1] * q_raw[1] + q_raw[2] * q_raw[2] + q_raw[3] * q_raw[3]).sqrt();
    let q = q_raw.map(|v| v / q_len);
    {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.rot = q;
    }

    let descs = bodies.sync_dynamic_sbvs().to_vec();
    assert_eq!(descs.len(), 1);
    let d = descs[0];
    assert_eq!(d.body_id, id);
    assert_eq!(unpack_extents(d.extents_packed), [7, 5, 9]);
    assert_ne!(d.flags_lod & SBV_FLAG_TRANSLUCENT, 0, "glass voxel must set SBV_FLAG_TRANSLUCENT");
    // COM-relative signed local_origin must be around [-com] (NOT world 550000!).
    assert!(d.local_origin_x.abs() <= 7 && d.local_origin_y.abs() <= 5 && d.local_origin_z.abs() <= 9);

    // Check 4A GPU reconstruction formula (`pos_m * 10.0`) against exact physics voxel world position at UTM scale.
    assert_eq!(bodies.sbv_pos_f64.len(), 3);
    let pos_cells_4a = [
        bodies.sbv_pos_f64[0] * 10.0_f64,
        bodies.sbv_pos_f64[1] * 10.0_f64,
        bodies.sbv_pos_f64[2] * 10.0_f64,
    ];
    let b = bodies.list.iter().find(|b| b.id == id).unwrap();
    let phys_com_w = bodies.origin.world(b.pos);
    let lo = [d.local_origin_x as f32, d.local_origin_y as f32, d.local_origin_z as f32];
    for v in [[0.0f32, 0.0, 0.0], [7.0, 5.0, 9.0], [3.5, 2.5, 4.5]] {
        let off_phys = crate::math::quat_rotate(q, [v[0] - b.com[0], v[1] - b.com[1], v[2] - b.com[2]]);
        let off_4a = crate::math::quat_rotate(q, [v[0] + lo[0], v[1] + lo[1], v[2] + lo[2]]);
        for a in 0..3 {
            let w_phys = phys_com_w[a] + f64::from(off_phys[a]);
            let w_4a = pos_cells_4a[a] + f64::from(off_4a[a]);
            assert!(
                (w_phys - w_4a).abs() < 1e-3,
                "axis {a} mismatch at UTM scale for voxel {v:?}: phys={w_phys:.6} vs 4A={w_4a:.6}"
            );
        }
    }

    // Paged debris follows the same interpolated pose as MOVES, including at UTM scale.
    let before = bodies.sbv_pos_f64[0];
    let b = &mut bodies.list[0];
    b.prev_pose = Some((sub(b.pos, [2.0, 0.0, 0.0]), q));
    bodies.owed = STEP * 0.5;
    bodies.sync_dynamic_sbvs();
    assert!((bodies.sbv_pos_f64[0] - (before - 0.1)).abs() < 1e-6);

    // Verify sbv_rubble_batched mode suppresses duplicate EDIT records on rest() while capturing rubble_stamp_pending.
    let mut b_batched = Bodies::with_unshifted_origin();
    b_batched.sbv_rubble_batched = true;
    flat_asphalt_plain(&mut b_batched, 2400);
    let h2 = b_batched
        .register_region(vec![kind(BRICK, OWN); 4 * 4 * 4], [4, 4, 4], [700, 2403, 4040], 0x5000, 0)
        .unwrap();
    b_batched.detach_region(h2, [0.0, -2.0, 0.0], [0.0; 3]).unwrap();
    b_batched.out.clear();
    let mut saw_edit_record = false;
    for _ in 0..300 {
        b_batched.out.clear();
        b_batched.advance(1.0 / 60.0);
        let mut idx = 0;
        while idx + 2 <= b_batched.out.len() {
            if b_batched.out[idx] == EDIT {
                saw_edit_record = true;
            }
            idx += 2 + b_batched.out[idx + 1] as usize;
        }
        if b_batched.sync_dynamic_sbvs().is_empty() {
            break;
        }
    }
    assert!(!saw_edit_record, "sbv_rubble_batched must not emit duplicate EDIT records");
    assert!(b_batched.take_rubble_stamp_serials() >= 1, "batched rubble must record owned solver edit serials");
    let runs = b_batched.drain_rubble_stamp_runs();
    assert!(!runs.is_empty(), "batched settled SBV rubble must populate drain_rubble_stamp_runs");

    // Also verify tilted pour() path never emits duplicate EDITs when sbv_rubble_batched is true (#1778).
    let mut b_tilted = Bodies::with_unshifted_origin();
    b_tilted.sbv_rubble_batched = true;
    flat_asphalt_plain(&mut b_tilted, 2400);
    let h3 = b_tilted
        .register_region(vec![kind(BRICK, OWN); 4 * 3 * 4], [4, 3, 4], [700, 2404, 4040], 0x5002, 0)
        .unwrap();
    let tid = b_tilted.detach_region(h3, [0.0, -1.0, 0.0], [0.0; 3]).unwrap();
    if let Some(tb) = b_tilted.list.iter_mut().find(|b| b.id == tid) {
        // Tilt 25 degrees about Z so rest() takes the `pour()` path.
        let half = (25.0f32.to_radians()) * 0.5;
        tb.rot = [0.0, 0.0, half.sin(), half.cos()];
    }
    let mut saw_tilted_edit = false;
    for _ in 0..300 {
        b_tilted.out.clear();
        b_tilted.advance(1.0 / 60.0);
        let mut idx = 0;
        while idx + 2 <= b_tilted.out.len() {
            if b_tilted.out[idx] == EDIT {
                saw_tilted_edit = true;
            }
            idx += 2 + b_tilted.out[idx + 1] as usize;
        }
        if b_tilted.sync_dynamic_sbvs().is_empty() {
            break;
        }
    }
    assert!(!saw_tilted_edit, "tilted SBV pour() in batched mode must not emit duplicate EDIT records");
    assert!(b_tilted.take_rubble_stamp_serials() >= 1, "tilted SBV pour() must track owned solver serials");
    assert!(!b_tilted.drain_rubble_stamp_runs().is_empty(), "tilted SBV pour() must populate rubble stamp runs");
}

#[test]
fn domino_destruction_swap_remove_and_born_header_invariants() {
    let mut bodies = Bodies::with_unshifted_origin();
    flat_asphalt_plain(&mut bodies, 2400);
    // 2x6x6 glass wall (reproduces reviewer's Critical #1 crash: 2x4x4 brick launched at 110 cells/s into glass).
    bodies.ground.push(
        Edit::Boxes(vec![BoxRun {
            x0: 716,
            x1: 718,
            y0: 2401,
            y1: 2407,
            z0: 4040,
            z1: 4046,
            kind: kind(GLASS, OWN),
        }]),
        false,
        None,
    );
    let h1 = bodies
        .register_region(vec![kind(BRICK, OWN); 2 * 4 * 4], [2, 4, 4], [700, 2402, 4041], 0x8001, 0)
        .unwrap();
    bodies.detach_region(h1, [110.0, 0.0, 0.0], [0.0; 3]).unwrap();
    // Spawn a trailing second body so swap_remove exercises intermediate-slot index aliasing too.
    let h2 = bodies
        .register_region(vec![kind(CONCRETE, OWN); 4 * 4 * 4], [4, 4, 4], [690, 2404, 4041], 0x8002, 0)
        .unwrap();
    bodies.detach_region(h2, [45.0, 0.0, 0.0], [0.0; 3]).unwrap();

    for _ in 0..90 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        // Validate every emitted BORN record header matches told.ts 11-word layout (Finding #6).
        let mut idx = 0;
        while idx + 2 <= bodies.out.len() {
            let tag = bodies.out[idx];
            let len = bodies.out[idx + 1] as usize;
            assert!(idx + 2 + len <= bodies.out.len());
            if tag == BORN {
                assert!(len >= 11, "BORN payload must have >= 11 header words");
                let w = &bodies.out[idx + 2..idx + 2 + len];
                let count = (w[1] & 0x7fff_ffff) as usize;
                let (sx, sy, sz) = (w[2] as usize, w[3] as usize, w[4] as usize);
                assert!(sx <= 256 && sy <= 256 && sz <= 256, "BORN dims must be sane: [{sx},{sy},{sz}]");
                assert!(count <= sx * sy * sz, "BORN count {count} must fit in dims {sx}x{sy}x{sz}");
            }
            idx += 2 + len;
        }
    }
}

#[test]
fn breakaway_overflow_guard_rotated_clearance_and_stacked_dip_cap() {
    let mut bodies = Bodies::with_unshifted_origin();
    flat_asphalt_plain(&mut bodies, 2400);

    // 1. Overflow guard (Finding #8): 609 * 36760123 * 823996703 wraps to 5 in unchecked i64!
    assert_eq!(
        bodies.register_breakaway_support([0, 0, 0], [609, 36_760_123, 823_996_703], 0.08, RegionHandle::NONE),
        0,
        "overflowing breakaway volume must be rejected"
    );

    // 2. Rotated car with > 1.2 m lateral clearance must NOT false-positive shear a leg (Finding #9).
    let leg_lo = [750, 2401, 4058];
    let leg_hi = [752, 2421, 4060];
    bodies.ground.push(
        Edit::Boxes(vec![BoxRun {
            x0: leg_lo[0], x1: leg_hi[0], y0: leg_lo[1], y1: leg_hi[1], z0: leg_lo[2], z1: leg_hi[2],
            kind: kind(WOOD, OWN),
        }]),
        false,
        None,
    );
    let sid_clear = bodies.register_breakaway_support(leg_lo, leg_hi, 0.08, RegionHandle::NONE);
    assert!(sid_clear > 0);
    // Car centered at (710, 2411, 4030), rotated 45 deg about Y, driving along (+X, +Z) passing ~15 cells clear of (751, 4059).
    let car_id = spawn_test_car(&mut bodies, [690, 2404, 4021], 400.0);
    {
        let c = bodies.list.iter_mut().find(|b| b.id == car_id).unwrap();
        let half = std::f32::consts::FRAC_PI_4 * 0.5;
        c.rot = [0.0, -half.sin(), 0.0, half.cos()]; // +X rotated toward +Z (45 deg)
        c.vel = [400.0, 0.0, 400.0];
        // Shift car so closest approach to (751, 4059) is along perpendicular offset > 14 cells (1.4 m clear of 0.9 m half-width!)
        c.pos = bodies.origin.heard([710.0, 2411.0, 4046.0]);
    }
    // Wait: at (710, 4046) moving (1, 1): at x=751 (dx=41), z = 4046 + 41 = 4087 -> distance to 4059 is 28/sqrt(2) = 19.8 cells (> 9 + 1.5)!
    for _ in 0..8 {
        bodies.out.clear();
        bodies.advance(STEP);
    }
    assert!(
        bodies.breakaway_supports().iter().find(|s| s.id == sid_clear).unwrap().intact,
        "45-deg rotated car clearing support by > 1.2 m must not false-positive shear it"
    );

    // 3. Simultaneous hit on two breakaway supports must cap total speed dip <= 12% (Finding #9).
    let mut b2 = Bodies::with_unshifted_origin();
    flat_asphalt_plain(&mut b2, 2400);
    for z0 in [4043, 4051] {
        b2.ground.push(
            Edit::Boxes(vec![BoxRun {
                x0: 750, x1: 752, y0: 2401, y1: 2421, z0, z1: z0 + 2, kind: kind(WOOD, OWN),
            }]),
            false,
            None,
        );
        assert!(b2.register_breakaway_support([750, 2401, z0], [752, 2421, z0 + 2], 0.09, RegionHandle::NONE) > 0);
    }
    let v0 = 600.0f32;
    let cid2 = spawn_test_car(&mut b2, [700, 2404, 4039], v0);
    let mut dip_after_both: Option<f32> = None;
    let mut prev_vx = v0;
    for _ in 0..10 {
        b2.out.clear();
        b2.advance(STEP);
        let car = b2.list.iter().find(|b| b.id == cid2).unwrap();
        if b2.breakaway_supports().iter().all(|s| !s.intact) && dip_after_both.is_none() {
            dip_after_both = Some(1.0 - car.vel[0] / prev_vx);
        }
        prev_vx = car.vel[0];
    }
    let dip = dip_after_both.expect("both simultaneous legs must shear");
    assert!(
        dip <= 0.135,
        "simultaneous breakaway legs must not stack speed dip past 12% cap (got {:.1}%)",
        dip * 100.0
    );
}

#[test]
fn rereview_regressions_zero_root_born_pitch_yaw_obb_energy_and_edit_skip() {
    let mut bodies = Bodies::with_unshifted_origin();
    flat_asphalt_plain(&mut bodies, 2400);

    // 1. Finding #7: zero-root detach_region MUST emit a valid 11-word BORN record for pieces.ts fallback.
    let h0 = bodies
        .register_region(vec![kind(BRICK, OWN); 4 * 4 * 4], [4, 4, 4], [700, 2410, 4040], 0, 0)
        .expect("zero-root region must register");
    bodies.out.clear();
    let id0 = bodies.detach_region(h0, [0.0, -2.0, 0.0], [0.0; 3]).expect("zero-root detach");
    let born_recs = records(&bodies.out, BORN);
    assert_eq!(born_recs.len(), 1, "zero-root detach_region must emit exactly one BORN record");
    assert!(born_recs[0].len() >= 11, "BORN header must have >= 11 words");
    assert_eq!(born_recs[0][0], id0, "BORN id must match detached body_id");
    assert_eq!(born_recs[0][1] & 0x7fff_ffff, 64, "BORN cell count must be 64");
    assert_eq!([born_recs[0][2], born_recs[0][3], born_recs[0][4]], [4, 4, 4]);

    // 2. Finding #7: release_brick_structure MUST emit BORN records for detached BrickGraph clusters.
    bodies.ground.push(
        Edit::Boxes(vec![BoxRun {
            x0: 740, x1: 748, y0: 2420, y1: 2428, z0: 4040, z1: 4048, kind: kind(BRICK, OWN),
        }]),
        false,
        None,
    );
    bodies.out.clear();
    let (detached, spawned) = bodies.release_brick_structure([736, 2416, 4036], [4, 4, 4], true);
    assert_eq!(detached, 1);
    assert_eq!(spawned.len(), 1);
    let struct_borns = records(&bodies.out, BORN);
    assert_eq!(struct_borns.len(), 1, "release_brick_structure must emit BORN for pieces.ts fallback");
    assert_eq!(struct_borns[0][0], spawned[0]);

    // 3. Finding #4: batched SBV settle emits EDIT_SKIP (tag 20, len 0) and zero EDIT records.
    let mut b_skip = Bodies::with_unshifted_origin();
    flat_asphalt_plain(&mut b_skip, 2400);
    b_skip.sbv_rubble_batched = true;
    let hs = b_skip
        .register_region(vec![kind(BRICK, OWN); 4 * 4 * 4], [4, 4, 4], [700, 2402, 4040], 0x33, 0)
        .unwrap();
    b_skip.detach_region(hs, [0.0, -2.0, 0.0], [0.0; 3]).unwrap();
    let mut edit_skips = 0usize;
    let mut plain_edits = 0usize;
    for _ in 0..240 {
        b_skip.out.clear();
        b_skip.advance(STEP);
        edit_skips += records(&b_skip.out, EDIT_SKIP).len();
        plain_edits += records(&b_skip.out, EDIT).len();
        if edit_skips > 0 {
            break;
        }
    }
    assert!(edit_skips >= 1, "batched SBV settle must emit EDIT_SKIP serial marker");
    assert_eq!(plain_edits, 0, "batched SBV settle must emit zero duplicate EDIT records");

    // 4. Finding #9: combined pitch + yaw OBB breakaway narrow phase projects support extents along rows of inv_rot.
    let mut b_py = Bodies::with_unshifted_origin();
    flat_asphalt_plain(&mut b_py, 2400);
    // Tall thin support at x=730..732, y=2401..2431, z=4044..4046.
    let s_lo = [730, 2401, 4044];
    let s_hi = [732, 2431, 4046];
    b_py.ground.push(
        Edit::Boxes(vec![BoxRun {
            x0: s_lo[0], x1: s_hi[0], y0: s_lo[1], y1: s_hi[1], z0: s_lo[2], z1: s_hi[2],
            kind: kind(WOOD, OWN),
        }]),
        false,
        None,
    );
    let sid_py = b_py.register_breakaway_support(s_lo, s_hi, 0.08, RegionHandle::NONE);
    assert!(sid_py > 0);
    let car_py = spawn_test_car(&mut b_py, [700, 2408, 4036], 500.0);
    {
        // Combined pitch (35 deg about Z) + yaw (35 deg about Y), moving directly through the support column.
        let p = 35.0_f32.to_radians() * 0.5;
        let y = 35.0_f32.to_radians() * 0.5;
        let qp = [0.0, 0.0, p.sin(), p.cos()];
        let qy = [0.0, y.sin(), 0.0, y.cos()];
        let q = [
            qy[3] * qp[0] + qy[0] * qp[3] + qy[1] * qp[2] - qy[2] * qp[1],
            qy[3] * qp[1] - qy[0] * qp[2] + qy[1] * qp[3] + qy[2] * qp[0],
            qy[3] * qp[2] + qy[0] * qp[1] - qy[1] * qp[0] + qy[2] * qp[3],
            qy[3] * qp[3] - qy[0] * qp[0] - qy[1] * qp[1] - qy[2] * qp[2],
        ];
        let c = b_py.list.iter_mut().find(|b| b.id == car_py).unwrap();
        c.rot = q;
        c.pos = b_py.origin.heard([716.0, 2418.0, 4045.0]);
        c.vel = [500.0, 0.0, 0.0];
    }
    b_py.step_breakaway_supports(STEP);
    assert!(
        !b_py.breakaway_supports().iter().find(|s| s.id == sid_py).unwrap().intact,
        "combined pitch+yaw car passing through tall support column must shear it via row-projected OBB"
    );
}
