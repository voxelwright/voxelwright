use super::super::tests::{car, fast_car, level, run, skidpad, the};
use super::super::{LIVING_DAMAGE_TIRE_PRESSURE, LIVING_DAMAGE_TIRE_PUNCTURED, LIVING_DAMAGE_TIRE_SHREDDED};
use super::*;

/// Foot index of Front-Left on `car(...)` (`feet = [RL, RR, FL, FR]` with `front = +X`, left = `-Z`).
const CAR_FL: usize = 2;
const CAR_FR: usize = 3;

fn world_hub(bodies: &Bodies, id: u32, foot_idx: usize) -> V {
    let b = the(bodies, id);
    let f = &b.live.as_ref().unwrap().feet[foot_idx];
    let susp = if f.road.is_finite() { f.pressed - SAG * f.reach } else { 0.0 };
    let local = [f.at[0], f.at[1] + susp, f.at[2]];
    bodies.origin.world(add(b.pos, turn(b.rot, sub(local, b.com)))).map(|v| v as f32)
}

fn world_corner(bodies: &Bodies, id: u32, foot_idx: usize) -> V {
    let b = the(bodies, id);
    let f = &b.live.as_ref().unwrap().feet[foot_idx];
    bodies.origin.world(add(b.pos, turn(b.rot, sub(f.at, b.com)))).map(|v| v as f32)
}

#[test]
fn tire_annulus_hit_punctures_only_struck_corner_and_rejects_hub_or_body() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 0.5, id, [0.0; 3]);

    let fl_hub = world_hub(&bodies, id, CAR_FL);
    let r_outer = WheelDyn::radius_from_reach(the(&bodies, id).live.as_ref().unwrap().feet[CAR_FL].reach);

    // Shot directly at hub center (alloy rim/hub): must NOT puncture rubber.
    assert_eq!(bodies.puncture_tire_at(id, fl_hub), None, "hub center shot must not puncture tire");
    assert_eq!(
        bodies.puncture_tire_at(id, [fl_hub[0] + r_outer * 0.3, fl_hub[1], fl_hub[2]]),
        None,
        "inner alloy rim shot must not puncture tire"
    );
    // Shot outside tire outer crown (chassis body): must NOT puncture.
    assert_eq!(
        bodies.puncture_tire_at(id, [fl_hub[0], fl_hub[1] + r_outer * 1.35, fl_hub[2]]),
        None,
        "fender shot must not puncture tire"
    );
    // NaN / invalid body / out-of-range wheel rejected safely.
    assert_eq!(bodies.puncture_tire_at(id, [f32::NAN, fl_hub[1], fl_hub[2]]), None);
    assert!(!bodies.puncture_tire(id, 4));
    assert!(!bodies.puncture_tire(999_999, 0));

    // Shot into FL rubber sidewall annulus (0.80 * r_outer above hub): punctures ONLY FL.
    let hit_pt = [fl_hub[0] + r_outer * 0.80, fl_hub[1], fl_hub[2] - 0.5];
    assert_eq!(bodies.puncture_tire_at(id, hit_pt), Some(CAR_FL), "rubber annulus shot must puncture FL");
    // Repeat shot into an already-punctured tire returns None/false (no repeat hiss).
    assert_eq!(bodies.puncture_tire_at(id, hit_pt), None, "repeat shot into punctured tire must not re-puncture");
    assert!(!bodies.puncture_tire(id, CAR_FL), "repeat puncture_tire on punctured wheel returns false");
    let veh = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap();
    assert_eq!(veh.tire_punctured, 1u8 << CAR_FL, "only FL punctured bit set");
    assert_eq!(veh.tire_shredded, 0);
}

#[test]
fn tire_deflation_is_deterministic_tilts_chassis_and_recovers_on_repair() {
    let sim_deflate = || {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 0.5, id, [0.0; 3]);
        let fl_y_before = world_corner(&bodies, id, CAR_FL)[1];
        let fr_y_before = world_corner(&bodies, id, CAR_FR)[1];
        assert!((fl_y_before - fr_y_before).abs() < 0.05, "intact car stands level");

        assert!(bodies.puncture_tire(id, CAR_FL));
        // Mid-deflation check (~0.40 s): pressure strictly in (0, 1).
        run(&mut bodies, 0.40, id, [0.0; 3]);
        let p_mid = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().tire_pressure[CAR_FL];
        assert!(p_mid > 0.25 && p_mid < 0.75, "progressive deflation mid-way expected in (0.25, 0.75), got {p_mid}");

        // Complete deflation (~1.2 s total) + settle.
        run(&mut bodies, 1.10, id, [0.0; 3]);
        let veh = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap();
        let p_end = veh.tire_pressure[CAR_FL];
        assert_eq!(p_end, 0.0, "deflation finishes at 0.0 within 1.5 s");
        assert_eq!(veh.tire_pressure[CAR_FR], 1.0, "unpunctured FR stays 1.0");
        let fl_y_after = world_corner(&bodies, id, CAR_FL)[1];
        let fr_y_after = world_corner(&bodies, id, CAR_FR)[1];
        (p_mid, fl_y_before - fl_y_after, fr_y_after - fl_y_after, bodies, id)
    };

    let (p_mid_a, fl_drop_a, tilt_a, mut bodies, id) = sim_deflate();
    let (p_mid_b, fl_drop_b, tilt_b, _, _) = sim_deflate();
    assert_eq!(p_mid_a.to_bits(), p_mid_b.to_bits(), "deflation must be bit-exact deterministic");
    assert_eq!(fl_drop_a.to_bits(), fl_drop_b.to_bits(), "ride-height drop must be deterministic");
    assert!(
        fl_drop_a >= 0.75 && fl_drop_a <= 1.20,
        "FL corner must drop ~8-10 cm when flat (dropped {fl_drop_a:.3} cells)"
    );
    assert!(tilt_a >= 0.45 && tilt_b >= 0.45, "chassis must visibly tilt toward flat FL (FR - FL = {tilt_a:.3} cells)");

    // Snapshot round-trip & repair.
    let snap = bodies.damage_snapshot(id).expect("damage_snapshot succeeds");
    assert_eq!(f32::from_bits(snap[LIVING_DAMAGE_TIRE_PRESSURE + CAR_FL]), 0.0);
    assert_eq!(snap[LIVING_DAMAGE_TIRE_PUNCTURED], 1u32 << CAR_FL);
    assert_eq!(snap[LIVING_DAMAGE_TIRE_SHREDDED], 0);

    let mut bad = snap;
    bad[LIVING_DAMAGE_TIRE_PRESSURE] = f32::NAN.to_bits();
    assert!(!bodies.restore_damage(id, &bad), "NaN tire_pressure must be rejected");

    assert!(bodies.repair(id), "repair succeeds");
    run(&mut bodies, 0.6, id, [0.0; 3]);
    let veh = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap();
    assert_eq!(veh.tire_pressure, [1.0; 4]);
    assert_eq!(veh.tire_punctured, 0);
    assert_eq!(veh.tire_shredded, 0);
    let fl_y_rep = world_corner(&bodies, id, CAR_FL)[1];
    let fr_y_rep = world_corner(&bodies, id, CAR_FR)[1];
    assert!((fl_y_rep - fr_y_rep).abs() < 0.08, "repaired car stands level again (diff={:.3})", fl_y_rep - fr_y_rep);
}

#[test]
fn flat_tire_pulls_asymmetrically_loses_grip_and_shreds_at_speed() {
    let drive_straight = |flat_fl: bool| -> (f32, f32, f32) {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fast_car(&mut bodies, low, 2);
        run(&mut bodies, 0.4, id, [0.0; 3]);
        if flat_fl {
            // `fast_car` feet are front-first: `[FL=0, FR=1, RL=2, RR=3]`.
            assert!(bodies.puncture_tire(id, 0));
            run(&mut bodies, 1.1, id, [0.0; 3]);
        }
        let z0 = the(&bodies, id).pos[2];
        // Accelerate straight (turn = 0) for 2.0 s, then brake for 1.0 s.
        run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
        let z_after_drive = the(&bodies, id).pos[2] - z0;
        let spd_drive = the(&bodies, id).vel[0];
        run(&mut bodies, 1.0, id, [-1.0, 0.0, 0.0]);
        let z_after_brake = the(&bodies, id).pos[2] - z0;
        (z_after_drive, z_after_brake, spd_drive)
    };

    let (z_drv_ok, _, spd_ok) = drive_straight(false);
    let (z_drv_flat, z_brk_flat, spd_flat) = drive_straight(true);
    // Front = +X, right = +Z, left = -Z -> flat FL pulls strongly toward -Z (left)!
    assert!(z_drv_ok.abs() < 1.5, "intact car drives straight (dz={z_drv_ok:.2})");
    assert!(z_drv_flat < -4.0, "flat FL must pull left under throttle (dz={z_drv_flat:.2})");
    assert!(
        z_brk_flat < z_drv_flat - 1.0,
        "flat FL must continue pulling left under braking (z_drv={z_drv_flat:.2}, z_brk={z_brk_flat:.2})"
    );
    assert!(
        spd_flat < spd_ok * 0.96,
        "flat FL rolling drag must reduce acceleration (flat={spd_flat:.1} vs ok={spd_ok:.1})"
    );

    // Sustained fast driving on flat FL shreds the rubber off the rim; slow limping does not!
    let mut slow_b = Bodies::new();
    let slow_low = level(&mut slow_b);
    let slow_id = car(&mut slow_b, slow_low);
    run(&mut slow_b, 0.4, slow_id, [0.0; 3]);
    assert!(slow_b.puncture_tire(slow_id, CAR_FL));
    run(&mut slow_b, 1.2, slow_id, [0.0; 3]);
    run(&mut slow_b, 3.0, slow_id, [0.22, 0.0, 0.0]);
    let slow_veh = the(&slow_b, slow_id).live.as_ref().unwrap().vehicle().unwrap();
    assert_eq!(slow_veh.tire_shredded, 0, "slow limping (<30 km/h) must not shred flat tire");

    let mut fast_b = Bodies::new();
    let fast_low = skidpad(&mut fast_b);
    let fast_id = fast_car(&mut fast_b, fast_low, 2);
    run(&mut fast_b, 0.4, fast_id, [0.0; 3]);
    assert!(fast_b.puncture_tire(fast_id, 0));
    run(&mut fast_b, 1.1, fast_id, [0.0; 3]);
    let fl_y_flat = world_corner(&fast_b, fast_id, 0)[1];
    // Drive hard at speed (~4–6 s above 30 km/h, plus ~2 s acceleration from rest) on the wide skidpad so flat-roll distance reaches TIRE_SHRED_DIST_CELLS.
    run(&mut fast_b, 6.5, fast_id, [0.95, 0.35, 0.0]);
    let fast_b_ref = the(&fast_b, fast_id);
    let fast_live = fast_b_ref.live.as_ref().unwrap();
    let fast_veh = fast_live.vehicle().unwrap();
    assert_ne!(
        fast_veh.tire_shredded & 1,
        0,
        "sustained high-speed flat driving must shred FL tire (pos={:?}, vel={:?}, on={}, p={:?}, dist={:?})",
        fast_b_ref.pos,
        fast_b_ref.vel,
        fast_live.on,
        fast_veh.tire_pressure,
        fast_veh.tire_flat_dist
    );
    // Step one more frame while rolling on the shredded rim and verify a real SCRAPE wire record is emitted with live surface kind.
    fast_b.out.clear();
    fast_b.drive(fast_id, 0.95, 0.35, 0.0, false, false);
    fast_b.advance(1.0 / 60.0);
    let mut saw_scrape = false;
    let mut wi = 0usize;
    while wi + 2 <= fast_b.out.len() {
        let tag = fast_b.out[wi];
        let len = fast_b.out[wi + 1] as usize;
        if tag == SCRAPE && len >= SCRAPE_WORDS && fast_b.out[wi + 2] == fast_id {
            let kind = fast_b.out[wi + 2 + 6] as u16;
            assert_eq!(
                crate::kinds::material(kind),
                crate::kinds::ASPHALT,
                "asphalt skidpad rim scrape reports ASPHALT"
            );
            saw_scrape = true;
        }
        wi += 2 + len;
    }
    assert!(saw_scrape, "rolling on shredded bare rim must emit SCRAPE wire telemetry");
    // Verify rolling on a shredded bare rim over GRASS reports GRASS (not hardcoded asphalt).
    {
        let mut grass_b = Bodies::new();
        let grass_runs: Vec<crate::scratch::Run> = (2398..2400)
            .flat_map(|y| {
                (3800..4400).map(move |z| crate::scratch::Run {
                    x0: 0,
                    x1: 2000,
                    y,
                    z,
                    kind: crate::kinds::kind(crate::kinds::GRASS, 0),
                })
            })
            .collect();
        grass_b.ground.push(crate::Edit::Runs(grass_runs), false, None);
        let gid = fast_car(&mut grass_b, [200, 2403, 4100], 2);
        run(&mut grass_b, 0.4, gid, [0.0; 3]);
        let mut snap = grass_b.damage_snapshot(gid).unwrap();
        snap[LIVING_DAMAGE_TIRE_PRESSURE] = 0.0f32.to_bits();
        snap[LIVING_DAMAGE_TIRE_PUNCTURED] = 1;
        snap[LIVING_DAMAGE_TIRE_SHREDDED] = 1;
        assert!(grass_b.restore_damage(gid, &snap));
        run(&mut grass_b, 1.5, gid, [1.0, 0.0, 0.0]);
        grass_b.out.clear();
        grass_b.drive(gid, 1.0, 0.0, 0.0, false, false);
        grass_b.advance(1.0 / 60.0);
        let mut saw_grass = false;
        let mut gi = 0usize;
        while gi + 2 <= grass_b.out.len() {
            let tag = grass_b.out[gi];
            let len = grass_b.out[gi + 1] as usize;
            if tag == SCRAPE && len >= SCRAPE_WORDS && grass_b.out[gi + 2] == gid {
                let kind = grass_b.out[gi + 2 + 6] as u16;
                assert_eq!(crate::kinds::material(kind), crate::kinds::GRASS, "grass bare-rim scrape reports GRASS");
                saw_grass = true;
            }
            gi += 2 + len;
        }
        assert!(saw_grass, "rolling on shredded bare rim over grass must emit GRASS SCRAPE telemetry");
    }
    // Come to rest and check extra ~2 cm bare-rim radius drop vs flat rubber.
    run(&mut fast_b, 3.0, fast_id, [0.0; 3]);
    let fl_y_shred = world_corner(&fast_b, fast_id, 0)[1];
    assert!(
        fl_y_shred < fl_y_flat - 0.14,
        "shredded bare rim must drop ~2 cm lower than flat rubber (flat={fl_y_flat:.3}, shred={fl_y_shred:.3})"
    );
    assert!(!fast_b.puncture_tire(fast_id, 0), "shredded bare rim rejects repeat puncture");

    // Opposite lock (+0.9 right steer) with flat or shredded FL must STILL turn right (negative spin[1] in +X fwd/+Z right frame, i.e., yaw into +Z) at 80 km/h!
    let check_opposite_lock_80kmh = |shredded: bool| -> f32 {
        let mut b = Bodies::new();
        let lo = skidpad(&mut b);
        let id = fast_car(&mut b, lo, 2);
        run(&mut b, 0.4, id, [0.0; 3]);
        // Accelerate to ~80 km/h (~222 cells/s) intact first.
        run(&mut b, 2.0, id, [1.0, 0.0, 0.0]);
        let mut snap = b.damage_snapshot(id).unwrap();
        snap[LIVING_DAMAGE_TIRE_PRESSURE] = 0.0f32.to_bits();
        snap[LIVING_DAMAGE_TIRE_PUNCTURED] = 1;
        snap[LIVING_DAMAGE_TIRE_SHREDDED] = u32::from(shredded);
        assert!(b.restore_damage(id, &snap));
        let z0 = the(&b, id).pos[2];
        run(&mut b, 1.0, id, [0.6, 0.9, 0.0]);
        the(&b, id).pos[2] - z0
    };
    let dz_opp_flat = check_opposite_lock_80kmh(false);
    let dz_opp_shred = check_opposite_lock_80kmh(true);
    assert!(dz_opp_flat > 8.0, "opposite lock at 80 km/h with flat FL must turn right (+z), got dz={dz_opp_flat:.2}");
    assert!(
        dz_opp_shred > 2.0,
        "opposite lock at 80 km/h with shredded FL must still turn right (+z), got dz={dz_opp_shred:.2}"
    );

    // Compare sustained turning lateral acceleration (intact > flat front axle > shredded front axle).
    let turn_lat_g = |flat_front: bool, shred_front: bool| -> f32 {
        let mut b = Bodies::new();
        let lo = skidpad(&mut b);
        let id = fast_car(&mut b, lo, 2);
        run(&mut b, 0.4, id, [0.0; 3]);
        if flat_front || shred_front {
            let mut snap = b.damage_snapshot(id).unwrap();
            snap[LIVING_DAMAGE_TIRE_PRESSURE] = 0.0f32.to_bits();
            snap[LIVING_DAMAGE_TIRE_PRESSURE + 1] = 0.0f32.to_bits();
            snap[LIVING_DAMAGE_TIRE_PUNCTURED] = 0b0011;
            snap[LIVING_DAMAGE_TIRE_SHREDDED] = if shred_front { 0b0011 } else { 0 };
            assert!(b.restore_damage(id, &snap));
        }
        run(&mut b, 1.4, id, [0.85, 0.0, 0.0]);
        run(&mut b, 1.2, id, [0.75, 0.85, 0.0]);
        let body = the(&b, id);
        let speed = (body.vel[0] * body.vel[0] + body.vel[2] * body.vel[2]).sqrt();
        (speed * body.spin[1].abs()) / G
    };
    let g_intact = turn_lat_g(false, false);
    let g_flat = turn_lat_g(true, false);
    let g_shred = turn_lat_g(true, true);
    assert!(
        g_intact > g_flat + 0.08 && g_flat > g_shred + 0.04,
        "cornering lateral grip must drop intact > flat > shredded (intact={g_intact:.3}g, flat={g_flat:.3}g, shredded={g_shred:.3}g)"
    );

    // Snapshot preserves shredded bit cleanly.
    let snap = fast_b.damage_snapshot(fast_id).unwrap();
    assert_eq!(snap[LIVING_DAMAGE_TIRE_SHREDDED], 1);
    let mut fresh = Bodies::new();
    let f_low = level(&mut fresh);
    let f_id = fast_car(&mut fresh, f_low, 2);
    assert!(fresh.restore_damage(f_id, &snap));
    let rv = the(&fresh, f_id).live.as_ref().unwrap().vehicle().unwrap();
    assert_eq!(rv.tire_shredded, 1);
    assert_eq!(rv.tire_punctured, 1);
    assert_eq!(rv.tire_pressure[0], 0.0);
}
