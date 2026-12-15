//! Phase 4B (#1777) deterministic regression checks:
//! - Brick-level 6-face disconnect & seam-brick component split (tier-invariant)
//! - Coarse load-bearing stress collapse (compression, bending/shear, alternate load path)
//! - `RegionHandle` strict `O(1)` instant & queued detach + `DynamicSbvDesc` export
//! - Heavy masonry slab stacking stability & clean sleep/wake
//! - Bounded active Dynamic SBV budgets (desktop vs phone)
//! - Heavy-slab-onto-2-ton-car mass-ratio impact (bounded impulse, no velocity spike/launch)
//! - Batched rubble re-stamping into paged bricks over a surveyed road spline (`#1406`) + car climb

use super::*;
use crate::kinds::{ASPHALT, BRICK, CONCRETE, OWN, STEEL, kind};
use crate::sbv::{
    DEFAULT_SBV_LIMIT_DESKTOP, DEFAULT_SBV_LIMIT_PHONE, L0_VOXEL_SCALE_M, RegionHandle,
    RegionState, SBV_FLAG_ACTIVE, SBV_FLAG_REGION_DETACHED, unpack_extents,
};
use crate::support::{
    BrickFailureReason, BrickGraph, FACE_YM, FACE_YP, face_abut_count, split_brick_components,
};

struct BayGuard;
impl Drop for BayGuard {
    fn drop(&mut self) {
        crate::bay::clear();
    }
}

fn load_flat_surveyed_street() -> BayGuard {
    crate::bay::clear();
    let guard = BayGuard;
    let mut bytes = Vec::new();
    for w in [
        0x3159_4142i32,
        0,
        0,
        1000,
        10,
        101,
        0,
        0,
        5,
        201,
        0,
        0,
        0,
        0,
        0,
        0,
    ] {
        bytes.extend(w.to_le_bytes());
    }
    for size in [101usize, 201usize] {
        for _ in 0..size * size {
            bytes.extend(20i16.to_le_bytes());
        }
    }
    bytes.resize(bytes.len() + 2 * 201 * 201, 0); // ROAD, no tint
    let ptr = crate::bay::room(bytes.len());
    // SAFETY: `bay::room` allocates `bytes.len()` writable bytes in the thread-local buffer.
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
    assert!(crate::bay::load() > 0, "surveyed street bay pack must load");
    guard
}

fn flat_asphalt_plain(bodies: &mut Bodies, y_top: i32) {
    let runs: Vec<Run> = (y_top - 2..=y_top)
        .flat_map(|y| {
            (3980..4160).map(move |z| Run {
                x0: 620,
                x1: 860,
                y,
                z,
                kind: kind(ASPHALT, OWN),
            })
        })
        .collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
}

fn spawn_two_ton_suv(bodies: &mut Bodies, low: [i32; 3]) -> u32 {
    const SIZE: [usize; 3] = [48, 16, 22];
    let mut cells = vec![0 as Kind; SIZE[0] * SIZE[1] * SIZE[2]];
    let at = |x: usize, y: usize, z: usize| x + SIZE[0] * (z + SIZE[2] * y);
    for y in 2..SIZE[1] {
        for z in 0..SIZE[2] {
            for x in 0..SIZE[0] {
                let shell_cell = y == 2
                    || y == SIZE[1] - 1
                    || z == 0
                    || z == SIZE[2] - 1
                    || x == 0
                    || x == SIZE[0] - 1;
                let window = (9..14).contains(&y)
                    && (14..34).contains(&x)
                    && (z == 0 || z == SIZE[2] - 1);
                if shell_cell && !window {
                    cells[at(x, y, z)] = kind(STEEL, OWN);
                }
            }
        }
    }
    let id = bodies.spawn(cells, SIZE, low, false);
    // Target ~2,000 kg SUV mass via ballast (`inv_mass ≈ 1/2000`).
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
    let mut numbers = vec![0.0, 0.88, 56.0, 420.0, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 280.0];
    for (x, z, reach, front) in [
        (38.56, 2.7, 5.94, true),
        (38.56, 19.3, 5.94, true),
        (9.62, 2.7, 7.09, false),
        (9.62, 19.3, 7.09, false),
    ] {
        numbers.extend([x, 3.88, z, reach, front as u32 as f32, 1.0]);
    }
    assert!(bodies.motor(id, &numbers));
    id
}

#[test]
fn brick_6face_disconnect_and_seam_split_are_deterministic_and_tier_invariant() {
    // 1. Verify bit-parallel face abutment counts and internal seam splitting.
    assert_eq!(face_abut_count(u64::MAX, u64::MAX, 3), 16);
    assert_eq!(face_abut_count(1u64 << 48, 1u64 << 0, 3), 1);
    assert_eq!(face_abut_count(FACE_YM, FACE_YP, 3), 0);
    let sliced = FACE_YM | FACE_YP; // y=0 and y=3 solid, y=1..2 air -> 2 disconnected halves in one brick
    let (_, n_comps) = split_brick_components(sliced);
    assert_eq!(n_comps, 2, "horizontally sliced seam brick must split into 2 internal components");

    // 2. Build a 3-brick-tall tower whose middle brick (by=1) is horizontally sliced in half,
    //    plus a fully disconnected floating brick at (bx=3, by=2).
    let make_graph = || {
        let mut g = BrickGraph::new([0, 0, 0], [5, 4, 3]);
        g.set_brick(1, 0, 1, u64::MAX, CONCRETE, true);
        g.set_brick(1, 1, 1, FACE_YM | FACE_YP, BRICK, false); // fractured seam brick
        g.set_brick(1, 2, 1, u64::MAX, BRICK, false); // rests on upper half of seam brick -> disconnected!
        g.set_brick(3, 2, 1, u64::MAX, BRICK, false); // floating disconnected brick
        g
    };

    let res_a = make_graph().evaluate();
    let res_b = make_graph().evaluate();
    assert_eq!(res_a, res_b, "brick-level structural evaluation must be bit-exact deterministic");
    assert_eq!(res_a.seam_bricks_split, 1, "exactly one fractured seam brick must split");
    assert_eq!(res_a.detached.len(), 2, "both the upper tower above the seam slice and the floating brick must detach");
    assert!(
        res_a.detached.iter().all(|c| c.reason == BrickFailureReason::Disconnected),
        "all detached islands here should fail via Disconnected, got {:?}",
        res_a.detached
    );
    // Upper tower cluster = 16 cells (FACE_YP of seam brick) + 64 cells (by=2) = 80 cells.
    assert!(
        res_a.detached.iter().any(|c| c.cell_count == 80),
        "upper tower above seam slice must carry 80 cells, got {:?}",
        res_a.detached.iter().map(|c| c.cell_count).collect::<Vec<_>>()
    );
    assert!(res_a.detached.iter().any(|c| c.cell_count == 64));

    // 3. Tier-invariance across Desktop / Tablet / Phone on Bodies::evaluate_brick_structure.
    let run_tier = |tier: Tier| {
        let mut bodies = Bodies::new();
        bodies.set_budget(tier, 16, 0, 0);
        flat_asphalt_plain(&mut bodies, 2400);
        // Grounded pillar at x=640..644, y=2401..2405 + detached upper block separated by a 2-cell cut at y=2406..2407.
        let mut runs = Vec::new();
        for y in 2401..=2405 {
            for z in 4000..4004 {
                runs.push(Run { x0: 640, x1: 644, y, z, kind: kind(BRICK, OWN) });
            }
        }
        for y in 2408..=2411 {
            for z in 4000..4004 {
                runs.push(Run { x0: 640, x1: 644, y, z, kind: kind(BRICK, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        bodies.evaluate_brick_structure([640, 2400, 4000], [3, 4, 3], true)
    };
    let r_desk = run_tier(Tier::Desktop);
    let r_tab = run_tier(Tier::Tablet);
    let r_phone = run_tier(Tier::Phone);
    assert_eq!(r_desk, r_tab, "desktop and tablet must agree bit-for-bit");
    assert_eq!(r_desk, r_phone, "desktop and phone must agree bit-for-bit");
    assert_eq!(r_desk.detached.len(), 1);
    assert_eq!(r_desk.detached[0].cell_count, 64);
}

#[test]
fn load_bearing_compressive_bending_and_redistribution_collapse() {
    // 1. Bending/shear overload on an overlong brick cantilever BEFORE the last voxel is severed:
    //    Wall at bx=0 grounded; solid 4x4 brick cantilever extending bx=1..=5 at by=2.
    let mut cant = BrickGraph::new([0, 0, 0], [8, 4, 3]);
    for by in 0..=2 {
        cant.set_brick(0, by, 1, u64::MAX, CONCRETE, by == 0);
    }
    // 2-brick cantilever holds cleanly under brick moment capacity (6,720 kg*cells).
    for bx in 1..=2 {
        cant.set_brick(bx, 2, 1, u64::MAX, BRICK, false);
    }
    let short_res = cant.evaluate();
    assert!(
        short_res.detached.is_empty(),
        "short 2-brick masonry cantilever should stand intact, got {:?}",
        short_res.detached
    );
    // Extending to 6 bricks overloads bending moment at the root -> collapses despite full 6-face connectivity!
    for bx in 3..=6 {
        cant.set_brick(bx, 2, 1, u64::MAX, BRICK, false);
    }
    let long_res = cant.evaluate();
    assert!(
        !long_res.detached.is_empty() && !long_res.overloaded_edges.is_empty(),
        "overlong masonry cantilever must fail via load-bearing stress before final severing"
    );
    assert!(
        long_res
            .overloaded_edges
            .iter()
            .any(|e| matches!(e.reason, BrickFailureReason::BendingOverload | BrickFailureReason::ShearOverload)),
        "expected bending or shear failure edge, got {:?}",
        long_res.overloaded_edges
    );

    // 2. Compressive overload on a notched 1-voxel glass/brick neck carrying a heavy steel/concrete mass:
    //    Glass compressive capacity = 2,400 kg/voxel. A 4x4x4 steel block weighs 64 * 7.8 = 499.2 kg;
    //    6 steel bricks = ~3,000 kg > 2,400 kg on a 1-voxel glass pillar (`area = 1`),
    //    whereas a full 4x4 glass pillar (`area = 16`, capacity = 38,400 kg) easily carries it!
    let build_neck = |neck_occ: u64| {
        let mut g = BrickGraph::new([0, 0, 0], [5, 5, 5]);
        g.set_brick(2, 0, 2, u64::MAX, CONCRETE, true);
        g.set_brick(2, 1, 2, neck_occ, crate::kinds::GLASS, false);
        // Heavy steel load sitting on top of the neck across a 3x2x1 cap (6 bricks = ~3,000 kg).
        for bx in 1..=3 {
            for by in 2..=3 {
                g.set_brick(bx, by, 2, u64::MAX, STEEL, false);
            }
        }
        g
    };
    let full_pillar = build_neck(u64::MAX).evaluate();
    assert!(
        full_pillar.detached.is_empty(),
        "full 16-voxel pillar must support 3-ton load, got {:?}",
        full_pillar.overloaded_edges
    );
    // Single vertical column of 4 voxels at (x=0, z=0, y=0..4) -> contact area = 1 voxel!
    let single_col = (1u64 << 0) | (1u64 << 16) | (1u64 << 32) | (1u64 << 48);
    let notched = build_neck(single_col).evaluate();
    assert!(
        !notched.detached.is_empty(),
        "notched 1-voxel glass neck under 3-ton steel load must crush in compression"
    );
    assert!(
        notched
            .overloaded_edges
            .iter()
            .any(|e| e.reason == BrickFailureReason::CompressionOverload),
        "expected CompressionOverload on notched neck, got {:?}",
        notched.overloaded_edges
    );

    // 3. Alternate load path redistribution: two columns hold a 3-brick steel deck;
    //    notching ONE column redistributes load to the intact column without collapse.
    let mut bridge = BrickGraph::new([0, 0, 0], [6, 5, 3]);
    bridge.set_brick(1, 0, 1, u64::MAX, CONCRETE, true);
    bridge.set_brick(3, 0, 1, u64::MAX, CONCRETE, true);
    bridge.set_brick(1, 1, 1, single_col, crate::kinds::GLASS, false); // notched weak column
    bridge.set_brick(3, 1, 1, u64::MAX, STEEL, false); // strong intact column
    for bx in 1..=3 {
        for by in 2..=3 {
            bridge.set_brick(bx, by, 1, u64::MAX, STEEL, false);
        }
    }
    let bridge_res = bridge.evaluate();
    let deck_detached = bridge_res
        .detached
        .iter()
        .any(|c| c.dominant_mat == STEEL || c.high_cell[1] > 8);
    assert!(
        !deck_detached,
        "intact alternate steel column must carry redistributed steel bridge deck even after weak glass column snaps, got {:?}",
        bridge_res.detached
    );
}

#[test]
fn region_handle_o1_instant_and_queued_detach() {
    let mut bodies = Bodies::new();
    flat_asphalt_plain(&mut bodies, 2400);

    // Small 1-brick (4x4x4 = 64 cells) region AND large 512-brick (32x32x32 = 32,768 cells) region.
    let small_h = bodies
        .register_region(vec![kind(BRICK, OWN); 4 * 4 * 4], [4, 4, 4], [660, 2420, 4020], 0x1001, 0)
        .expect("small region must register");
    let big_h = bodies
        .register_region(vec![kind(CONCRETE, OWN); 32 * 32 * 32], [32, 32, 32], [720, 2420, 4020], 0x2002, 0)
        .expect("large 512-brick region must register");
    assert_eq!(bodies.regions.state(small_h), Some(RegionState::Attached));
    assert_eq!(bodies.regions.state(big_h), Some(RegionState::Attached));

    // Invalid / non-finite detach inputs must fail cleanly without mutating state.
    assert_eq!(bodies.detach_region(RegionHandle::NONE, [0.0; 3], [0.0; 3]), None);
    assert_eq!(bodies.detach_region(small_h, [f32::NAN, 0.0, 0.0], [0.0; 3]), None);
    assert_eq!(bodies.regions.state(small_h), Some(RegionState::Attached));

    // Instant O(1) detach of the large 512-brick region.
    let big_id = bodies
        .detach_region(big_h, [0.0, -5.0, 0.0], [0.0; 3])
        .expect("large region must detach in O(1)");
    assert_eq!(bodies.regions.detach_count, 1);
    assert_eq!(bodies.regions.detach_brick_scans, 0, "O(1) detach must perform zero brick scans");
    assert_eq!(bodies.regions.state(big_h), Some(RegionState::Detached { body_id: big_id }));
    // Double-detach rejected.
    assert_eq!(bodies.detach_region(big_h, [0.0; 3], [0.0; 3]), None);

    // Queued O(1) detach executes on the next physics tick.
    assert!(bodies.queue_region_detach(small_h, [2.0, 0.0, 0.0], [0.0; 3]));
    assert!(!bodies.queue_region_detach(small_h, [0.0; 3], [0.0; 3]), "duplicate queue must be rejected");
    assert_eq!(bodies.regions.state(small_h), Some(RegionState::QueuedDetach));
    bodies.advance(STEP);
    assert_eq!(bodies.regions.detach_count, 2);
    assert_eq!(bodies.regions.detach_brick_scans, 0);
    let small_id = match bodies.regions.state(small_h) {
        Some(RegionState::Detached { body_id }) => body_id,
        other => panic!("expected Detached after advance, got {other:?}"),
    };

    // Sync DynamicSbvDesc export and verify every ABI field.
    let descs = bodies.sync_dynamic_sbvs().to_vec();
    assert_eq!(descs.len(), 2);
    let d_big = descs.iter().find(|d| d.body_id == big_id).expect("big SBV exported");
    assert_eq!(d_big.region_handle, big_h.raw());
    assert_eq!(d_big.pool_root, 0x2002);
    assert_ne!(d_big.flags_lod & SBV_FLAG_ACTIVE, 0);
    assert_ne!(d_big.flags_lod & SBV_FLAG_REGION_DETACHED, 0);
    assert!((d_big.voxel_scale - L0_VOXEL_SCALE_M).abs() < 1e-6);
    assert_eq!([d_big.local_origin_x, d_big.local_origin_y, d_big.local_origin_z], [720, 2420, 4020]);
    assert_eq!(unpack_extents(d_big.extents_packed), [32, 32, 32]);
    // World position in metres (720 + 16 = 736 cells -> 73.6 m).
    assert!((d_big.pos_x - 73.6).abs() < 0.25, "pos_x metres mismatch: {}", d_big.pos_x);
    let q_len = (d_big.quat_x.powi(2) + d_big.quat_y.powi(2) + d_big.quat_z.powi(2) + d_big.quat_w.powi(2)).sqrt();
    assert!((q_len - 1.0).abs() < 1e-4, "quaternion must be unit length, got {q_len}");

    let d_small = descs.iter().find(|d| d.body_id == small_id).expect("small SBV exported");
    assert_eq!(d_small.region_handle, small_h.raw());
    assert_eq!(d_small.pool_root, 0x1001);
    assert_eq!(unpack_extents(d_small.extents_packed), [4, 4, 4]);
}

#[test]
fn heavy_slab_stacking_stability_and_clean_sleep_wake() {
    let mut bodies = Bodies::new();
    bodies.persist_debris = true;
    flat_asphalt_plain(&mut bodies, 2400);

    // Stack 4 heavy concrete slabs (12x4x12 = 576 cells, ~1,382 kg each) vertically.
    let mut ids = Vec::new();
    for level in 0..4 {
        let y0 = 2401 + level * 4;
        let id = bodies.spawn(vec![kind(CONCRETE, OWN); 12 * 4 * 12], [12, 4, 12], [700, y0, 4040], false);
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        bodies.list[idx].persist_sleep = true;
        bodies.list[idx].sbv_dynamic = true;
        ids.push(id);
    }

    // Step 4 seconds so the stack settles and sleeps cleanly.
    for _ in 0..240 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }

    let mut prev_y = 2400.0f64;
    for (level, &id) in ids.iter().enumerate() {
        let b = bodies.list.iter().find(|b| b.id == id).expect("slab must survive stack");
        let wy = bodies.origin.world(b.pos)[1];
        let expected = 2401.0 + (level as f64) * 4.0 + 2.0;
        assert!(
            (wy - expected).abs() < 0.85,
            "slab {level} drifted from stacked height {expected:.2}: got {wy:.2}"
        );
        assert!(wy > prev_y + 2.5, "slab {level} collapsed into slab below ({wy:.2} vs {prev_y:.2})");
        assert!(b.asleep, "slab {level} should sleep cleanly at rest");
        prev_y = wy;
    }
    assert_eq!(bodies.asleep_unsupported(), 0, "no stacked sleeper may be unsupported");

    // Disturb the bottom slab -> entire stacked island must wake cleanly.
    assert!(bodies.kick(ids[0], [45.0, 0.0, 0.0]));
    bodies.advance(STEP);
    let awake_count = ids
        .iter()
        .filter(|&&id| bodies.list.iter().any(|b| b.id == id && !b.asleep))
        .count();
    assert_eq!(awake_count, ids.len(), "kicking bottom slab must wake the entire stacked island");
}

#[test]
fn bounded_active_sbv_budget_desktop_and_phone() {
    for (tier, expected_cap, to_detach) in [
        (Tier::Phone, DEFAULT_SBV_LIMIT_PHONE, 36usize),
        (Tier::Desktop, DEFAULT_SBV_LIMIT_DESKTOP, 76usize),
    ] {
        let mut bodies = Bodies::new();
        bodies.set_budget(tier, 16, 0, 0);
        assert_eq!(bodies.active_sbv_limit, expected_cap);
        flat_asphalt_plain(&mut bodies, 2400);

        for i in 0..to_detach {
            let ox = 640 + (i as i32 % 12) * 8;
            let oz = 4000 + (i as i32 / 12) * 8;
            let h = bodies
                .register_region(vec![kind(BRICK, OWN); 4 * 4 * 4], [4, 4, 4], [ox, 2420, oz], 100 + i as u32, 0)
                .expect("region register");
            assert!(bodies.detach_region(h, [0.0; 3], [0.0; 3]).is_some());
            assert!(
                bodies.active_sbv_count() <= expected_cap,
                "{tier:?} active SBV count {} exceeded cap {expected_cap}",
                bodies.active_sbv_count()
            );
        }
        assert!(bodies.sync_dynamic_sbvs().len() <= expected_cap);
    }
}

#[test]
fn heavy_slab_onto_2ton_car_mass_ratio_impact_is_bounded() {
    // Test both 10:1 (20-ton slab) and 20:1 (40-ton slab) onto a parked 2-ton SUV.
    for (label, slab_mass_kg) in [("20-ton (10:1)", 20_000.0f32), ("40-ton (20:1)", 40_000.0f32)] {
        let mut bodies = Bodies::new();
        flat_asphalt_plain(&mut bodies, 2400);
        let car_id = spawn_two_ton_suv(&mut bodies, [700, 2403, 4055]);

        // Settle the car onto its suspension.
        for _ in 0..90 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let car_stands_y = {
            let c = bodies.list.iter().find(|b| b.id == car_id).unwrap();
            assert_eq!(c.live.as_ref().unwrap().on, 4, "{label}: car must settle on 4 wheels");
            bodies.origin.world(c.pos)[1]
        };

        // Drop a heavy concrete slab centered over the car roof from ~2.5 m above.
        let slab_id = bodies.spawn(
            vec![kind(CONCRETE, OWN); 24 * 6 * 24],
            [24, 6, 24],
            [712, 2440, 4054],
            false,
        );
        {
            let s_idx = bodies.list.iter().position(|b| b.id == slab_id).unwrap();
            let cur_m = 1.0 / bodies.list[s_idx].inv_mass;
            let ratio = cur_m / slab_mass_kg;
            bodies.list[s_idx].inv_mass = 1.0 / slab_mass_kg;
            for row in &mut bodies.list[s_idx].inv_inertia {
                for v in row {
                    *v *= ratio;
                }
            }
            bodies.list[s_idx].persist_sleep = true;
            bodies.list[s_idx].sbv_dynamic = true;
        }

        let mut max_car_speed = 0.0f32;
        let mut max_car_up_vel = 0.0f32;
        let mut max_car_y = car_stands_y;
        let mut min_car_y = car_stands_y;
        let mut hit_seen = false;

        for _ in 0..180 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            for b in &bodies.list {
                assert!(b.pos.iter().all(|v| v.is_finite()), "{label}: non-finite pos on body {}", b.id);
                assert!(b.vel.iter().all(|v| v.is_finite()), "{label}: non-finite vel on body {}", b.id);
                assert!(b.spin.iter().all(|v| v.is_finite()), "{label}: non-finite spin on body {}", b.id);
                assert!(b.rot.iter().all(|v| v.is_finite()), "{label}: non-finite rot on body {}", b.id);
            }
            if let Some(car) = bodies.list.iter().find(|b| b.id == car_id) {
                let spd = (car.vel[0].powi(2) + car.vel[1].powi(2) + car.vel[2].powi(2)).sqrt();
                max_car_speed = max_car_speed.max(spd);
                max_car_up_vel = max_car_up_vel.max(car.vel[1]);
                let wy = bodies.origin.world(car.pos)[1];
                max_car_y = max_car_y.max(wy);
                min_car_y = min_car_y.min(wy);
                if wy < car_stands_y - 0.1 || spd > 5.0 {
                    hit_seen = true;
                }
            }
        }

        assert!(hit_seen, "{label}: heavy slab must physically impact the parked 2-ton car");
        assert!(
            max_car_speed < 220.0,
            "{label}: car suffered velocity spike/launch: max_car_speed={max_car_speed:.1} cells/s"
        );
        assert!(
            max_car_up_vel < 75.0,
            "{label}: car launched upward on slab impact: max_car_up_vel={max_car_up_vel:.1} cells/s"
        );
        assert!(
            max_car_y < car_stands_y + 12.0,
            "{label}: car popped skyward: max_y={max_car_y:.1} vs stands={car_stands_y:.1}"
        );
        assert!(
            min_car_y > 2398.0,
            "{label}: car tunneled through road asphalt: min_y={min_car_y:.1}"
        );
        let slab = bodies.list.iter().find(|b| b.id == slab_id).expect("slab must remain alive");
        let slab_y = bodies.origin.world(slab.pos)[1];
        assert!(slab_y > 2400.0 && slab_y < 2450.0, "{label}: slab out of bounds at y={slab_y:.1}");
    }
}

#[test]
fn batched_rubble_restamping_over_surveyed_road_spline_and_car_climb() {
    let _street = load_flat_surveyed_street();
    let mut bodies = Bodies::new();
    let mut store = crate::paged::Store::new(1 << 20);
    let mut scratch = Scratch::new();
    let mut packet = Vec::new();

    // Register and detach 3 masonry Dynamic SBV slabs above the intact surveyed road (y=20 -> surface y=21.0)
    // with tumble spin so they impact askew and pour into a sloped driveable rubble heap on the street.
    let mut handles = Vec::new();
    for (i, x0) in [156, 162, 168].into_iter().enumerate() {
        let h = bodies
            .register_region(
                vec![kind(BRICK, OWN); 6 * 3 * 24],
                [6, 3, 24],
                [x0, 32, 98],
                500 + i as u32,
                0,
            )
            .expect("register rubble slab over road");
        assert!(bodies.detach_region(h, [0.0, -4.0, 0.0], [2.4, 0.2, 1.8]).is_some());
        handles.push(h);
    }
    assert_eq!(bodies.active_sbv_count(), 3);

    // Step until all 3 detached Dynamic SBVs hit the surveyed road and settle back into static rubble.
    for _ in 0..360 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if bodies.active_sbv_count() == 0 {
            break;
        }
    }
    assert_eq!(
        bodies.active_sbv_count(),
        0,
        "resting masonry Dynamic SBVs must free active rigid-body slots on rest"
    );
    for h in handles {
        assert_eq!(bodies.regions.state(h), Some(RegionState::Settled));
    }

    // Batch-stamp settled rubble into paged::Store and verify world_rev + collision update.
    let rev_before = store.revision;
    let stamped_cells = bodies
        .stamp_settled_rubble_into_paged(&mut store, 1, &mut scratch, &mut packet)
        .expect("batched rubble re-stamp into paged store must succeed");
    assert!(stamped_cells > 50, "expected substantial settled rubble cells, got {stamped_cells}");
    assert!(
        store.revision > rev_before,
        "batched rubble re-stamp must advance paged world_rev ({} -> {})",
        rev_before,
        store.revision
    );
    assert_eq!(store.ack, 1);
    assert!(!packet.is_empty(), "BMD2 delta packet must be emitted for settled rubble");

    // Verify static collision sees settled rubble above the surveyed asphalt (`y = 20`)!
    let mut rubble_cols = 0usize;
    for x in 140..176 {
        for z in 94..128 {
            if bodies.ground.solid_no_alloc(x, 21, z) {
                rubble_cols += 1;
            }
        }
    }
    assert!(rubble_cols > 20, "settled rubble must occupy static collision above road y=20, got {rubble_cols} cols");

    // Spawn a car on the intact surveyed street before the rubble pile, settle it, then drive across the rubble.
    let car_id = spawn_two_ton_suv(&mut bodies, [96, 22, 100]);
    for _ in 0..90 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let baseline_y = {
        let c = bodies.list.iter().find(|b| b.id == car_id).unwrap();
        let feet = &c.live.as_ref().unwrap().feet;
        assert_eq!(c.live.as_ref().unwrap().on, 4);
        assert!(
            (feet[0].road - 21.0).abs() < 0.25,
            "intact surveyed road before rubble must ride at y=21.0, got {}",
            feet[0].road
        );
        bodies.origin.world(c.pos)[1]
    };

    assert!(bodies.kick(car_id, [110.0, 0.0, 0.0]));
    let mut max_foot_road = 21.0f32;
    let mut max_chassis_y = baseline_y;
    let mut max_up_vel = 0.0f32;

    for _ in 0..240 {
        bodies.drive(car_id, 0.55, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(STEP);
        let c = bodies.list.iter().find(|b| b.id == car_id).unwrap();
        let wy = bodies.origin.world(c.pos)[1];
        max_chassis_y = max_chassis_y.max(wy);
        max_up_vel = max_up_vel.max(c.vel[1]);
        for f in &c.live.as_ref().unwrap().feet {
            if f.road.is_finite() {
                max_foot_road = max_foot_road.max(f.road);
            }
        }
    }

    assert!(
        max_foot_road >= 22.0,
        "tyre contact must override surveyed spline (21.0) onto higher settled rubble, max_foot_road={max_foot_road:.2}"
    );
    assert!(
        max_chassis_y > baseline_y + 0.35 && max_up_vel > 1.0,
        "car must climb/bounce over settled rubble rather than clipping flat through it: max_y={max_chassis_y:.2} vs base={baseline_y:.2}, max_up_vel={max_up_vel:.2}"
    );
}
