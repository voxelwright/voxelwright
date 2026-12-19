//! Deterministic Rung-2 wheel-spin vehicle dynamics & typed `Live` archetype regression tests (#1497).
use super::surface::{SurfaceClass, material_base_grip, surface_extra_rr, surface_slide_ratio};
use super::tests::{car, fast_car, level, person, run, shell, skidpad, spot, the};
use super::vehicle::{Axles, DrivetrainKind, PEAK_SLIP_ANGLE, PEAK_SLIP_RATIO, brush_tyre_envelope, load_sensitivity};
use super::*;
use crate::bodies::ballast::MassSpec;
use crate::kinds::{ASPHALT, CONCRETE, EARTH, GRASS, OWN, STEEL, kind};

#[test]
fn rung2_brush_curve_load_sensitivity_and_surface_tables() {
    // Brush/Pacejka envelope: zero at origin, C1 smooth peak = 1.0 at sigma = 1.0, progressive drop toward slide_ratio.
    assert_eq!(brush_tyre_envelope(0.0, 0.86), 0.0);
    assert_eq!(brush_tyre_envelope(-1.0, 0.86), 0.0);
    assert_eq!(brush_tyre_envelope(f32::NAN, 0.86), 0.0);
    assert!((brush_tyre_envelope(1.0, 0.86) - 1.0).abs() < 1e-6);
    assert!(brush_tyre_envelope(0.25, 0.86) < brush_tyre_envelope(0.5, 0.86));
    assert!(brush_tyre_envelope(0.5, 0.86) < brush_tyre_envelope(0.9, 0.86));
    assert!(brush_tyre_envelope(0.99, 0.86) > 0.999);
    // Above peak, strictly decreasing toward slide_ratio without sudden cliff.
    let p15 = brush_tyre_envelope(1.5, 0.86);
    let p25 = brush_tyre_envelope(2.5, 0.86);
    let p80 = brush_tyre_envelope(8.0, 0.86);
    assert!(p15 < 1.0 && p25 < p15 && p80 < p25 && p80 > 0.86, "p15={p15} p25={p25} p80={p80}");

    // Load sensitivity: normalized at 1.0, decreasing with load, and Fz * mu(Fz) is strictly concave
    // so lateral/longitudinal load transfer strictly reduces total axle grip.
    assert!((load_sensitivity(1.0) - 1.0).abs() < 1e-6);
    assert!(load_sensitivity(1.5) < load_sensitivity(1.0));
    assert!(load_sensitivity(0.5) > load_sensitivity(1.0));
    for d in [0.2f32, 0.4, 0.6] {
        let sum_transferred = (1.0 + d) * load_sensitivity(1.0 + d) + (1.0 - d) * load_sensitivity(1.0 - d);
        let sum_even = 2.0 * load_sensitivity(1.0);
        assert!(
            sum_transferred < sum_even - 1e-3,
            "load transfer must strictly lose net grip at delta={d}: {sum_transferred} vs {sum_even}"
        );
    }

    // Surface classification tables: dry asphalt > wet asphalt > wet paint, curb/offroad extra rolling drag.
    let s_dry = surface_slide_ratio(SurfaceClass::Asphalt, 0.0, 0.0);
    let s_wet = surface_slide_ratio(SurfaceClass::Asphalt, 0.85, 0.0);
    let s_paint = surface_slide_ratio(SurfaceClass::Asphalt, 0.85, 1.0);
    let s_off = surface_slide_ratio(SurfaceClass::Offroad, 0.0, 0.0);
    assert!(s_dry > s_wet && s_wet > s_paint, "slide ratios: dry={s_dry} wet={s_wet} paint={s_paint}");
    assert!(s_off < s_dry);
    assert!(surface_extra_rr(SurfaceClass::Offroad) > surface_extra_rr(SurfaceClass::Curb));
    assert!(surface_extra_rr(SurfaceClass::Curb) > surface_extra_rr(SurfaceClass::Asphalt));
    assert_eq!(material_base_grip(ASPHALT), 1.0);
    assert_eq!(material_base_grip(CONCRETE), 1.0);
    assert!(material_base_grip(EARTH) < material_base_grip(ASPHALT));
    assert!(material_base_grip(GRASS) < material_base_grip(ASPHALT));
}

#[test]
fn typed_live_archetypes_classify_cleanly_and_never_leak_state() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);

    // 1. Vehicle (RWD car).
    let vid = car(&mut bodies, low);
    let v_live = the(&bodies, vid).live.as_ref().unwrap();
    assert!(matches!(v_live.archetype, Archetype::Vehicle(_)));
    assert!(v_live.vehicle().is_some());
    assert!(v_live.walker().is_none());
    assert!(v_live.clinger().is_none());
    assert_eq!(v_live.vehicle().unwrap().drivetrain, DrivetrainKind::Rwd);

    // 2. AWD fast car.
    let awd_id = fast_car(&mut bodies, [low[0] + 80, low[1], low[2]], 2);
    assert_eq!(the(&bodies, awd_id).live.as_ref().unwrap().vehicle().unwrap().drivetrain, DrivetrainKind::Awd);

    // 3. Walker (human figure).
    let pid = bodies.figure([6, 17, 6], [low[0] + 150, low[1], low[2]]);
    let p_motor = [
        0.0, 1.6, 300.0, 45.0, 0.0, 0.0, 0.0, 30.0, 0.0, 52.0, 160.0,
        3.0, 4.0, 3.0, 5.0, 0.0, 1.0,
    ];
    assert!(bodies.motor(pid, &p_motor));
    let p_live = the(&bodies, pid).live.as_ref().unwrap();
    assert!(matches!(p_live.archetype, Archetype::Walker(_)));
    assert!(p_live.vehicle().is_none());
    assert!(p_live.walker().is_some());
    assert!(p_live.clinger().is_none());

    // 4. Flyer (no feet, lift > 0).
    let fid = bodies.spawn(shell([16, 8, 12], kind(STEEL, OWN)), [16, 8, 12], [low[0] + 200, low[1] + 5, low[2]], false);
    let f_motor = [0.0, 0.0, 90.0, 180.0, 0.0, 0.0, 140.0, 16.0, 2.5, 0.0, 160.0];
    assert!(bodies.motor(fid, &f_motor));
    let f_live = the(&bodies, fid).live.as_ref().unwrap();
    assert!(matches!(f_live.archetype, Archetype::Flyer(_)));
    assert!(f_live.vehicle().is_none());
    assert!(f_live.walker().is_none());
    assert!(f_live.flight().is_some());

    // 5. WallClinger (walker transitioned via `down(..., cling = true)`).
    assert!(bodies.down(pid, [0.0, -1.0, 0.0], true));
    let c_live = the(&bodies, pid).live.as_ref().unwrap();
    assert!(matches!(c_live.archetype, Archetype::WallClinger(_)));
    assert!(c_live.clinger().is_some());
    assert!(c_live.walker().is_some());
    assert!(c_live.vehicle().is_none());
    // Disabling cling transitions cleanly back to `Archetype::Walker`.
    assert!(bodies.down(pid, [0.0, 0.0, 0.0], false));
    assert!(matches!(the(&bodies, pid).live.as_ref().unwrap().archetype, Archetype::Walker(_)));
}

#[test]
fn rung2_dry_wet_paint_offroad_braking_and_abs_vs_lockup() {
    let measure_stop = |mat: u8, wetness: f32, abs_enabled: bool, steer_while_braking: f32| -> (f32, bool, f32, f32) {
        let mut bodies = Bodies::new();
        let runs: Vec<Run> = (2398..2400)
            .flat_map(|y| (3950..4180).map(move |z| Run { x0: 0, x1: 20000, y, z, kind: kind(mat, OWN) }))
            .collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        let low = [760, 2403, 4055];
        let id = car(&mut bodies, low);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            let v = b.live.as_mut().unwrap().vehicle_mut().unwrap();
            v.abs_enabled = abs_enabled;
        }
        run(&mut bodies, 1.0, id, [0.0; 3]);
        // Bring smoothly up to 180 cells/s (64.8 km/h) using `kick` so wheels sync via external-impulse tracking.
        assert!(bodies.kick(id, [180.0, 0.0, 0.0]));
        bodies.advance(1.0 / 60.0);
        bodies.out.clear();
        let x0 = spot(&bodies, id)[0];
        let z0 = spot(&bodies, id)[2];
        let mut abs_ever = false;
        let mut min_omega_at_speed = f32::MAX;
        for _ in 0..360 {
            bodies.drive_aux(id, 0.0, wetness, 0.0);
            bodies.drive(id, -1.0, steer_while_braking, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let v = b.live.as_ref().unwrap().vehicle().unwrap();
            abs_ever |= v.abs_active;
            if b.vel[0] > 40.0 {
                for w in &v.wheels[..4] {
                    min_omega_at_speed = min_omega_at_speed.min(w.omega);
                }
            }
            if b.vel[0] <= 2.0 {
                break;
            }
        }
        let p = spot(&bodies, id);
        let dist_m = (p[0] - x0) * 0.1;
        let lat_m = (p[2] - z0).abs() * 0.1;
        (dist_m, abs_ever, min_omega_at_speed, lat_m)
    };

    let (dry_m, dry_abs, dry_min_w, _) = measure_stop(ASPHALT, 0.0, true, 0.0);
    let (wet_m, wet_abs, wet_min_w, _) = measure_stop(ASPHALT, 0.85, true, 0.0);
    let (off_m, _, _, _) = measure_stop(EARTH, 0.0, true, 0.0);
    let (wet_no_abs_m, no_abs_flag, no_abs_min_w, _) = measure_stop(ASPHALT, 0.85, false, 0.0);
    let (_, _, _, abs_steer_m) = measure_stop(ASPHALT, 0.85, true, 0.8);
    let (_, _, _, no_abs_steer_m) = measure_stop(ASPHALT, 0.85, false, 0.8);

    eprintln!(
        "Rung-2 braking @ 64.8 km/h: dry={dry_m:.2}m (abs={dry_abs}), wet(ABS)={wet_m:.2}m (abs={wet_abs}, min_w={wet_min_w:.1}), \
         wet(no-ABS)={wet_no_abs_m:.2}m (min_w={no_abs_min_w:.1}), offroad={off_m:.2}m | wet steer-brake lat: ABS={abs_steer_m:.2}m vs locked={no_abs_steer_m:.2}m"
    );

    assert!(dry_m > 10.0 && dry_m < 18.0, "dry stopping distance out of range: {dry_m:.2}m");
    assert!(wet_m > dry_m * 1.20, "wet asphalt must take clearly longer than dry: wet={wet_m:.2}m vs dry={dry_m:.2}m");
    assert!(off_m > dry_m * 1.25, "off-road earth must stop longer than dry asphalt: off={off_m:.2}m vs dry={dry_m:.2}m");
    assert!(wet_abs && !no_abs_flag, "ABS must activate when enabled and stay off when disabled");
    assert!(wet_min_w > 5.0 && dry_min_w > 5.0, "ABS must keep wheels rotating instead of locking: wet_min_w={wet_min_w:.1}");
    assert!(no_abs_min_w < 0.5, "without ABS, full braking must lock wheels: no_abs_min_w={no_abs_min_w:.2}");
    assert!(
        wet_m < wet_no_abs_m * 0.94,
        "ABS holding peak slip must stop shorter on wet road than locked sliding wheels: ABS={wet_m:.2}m vs locked={wet_no_abs_m:.2}m"
    );
    assert!(
        abs_steer_m > no_abs_steer_m * 1.25,
        "ABS must retain much stronger steering authority under wet braking than locked wheels: ABS={abs_steer_m:.2}m vs locked={no_abs_steer_m:.2}m"
    );
}

#[test]
fn rung2_wheelspin_acceleration_tc_and_split_mu_lsd() {
    // Part A: High-power RWD launch with TC off produces real wheelspin (`slip_ratio > 0.15`, `foot.spun > distance`);
    // TC on engages `tc_active`, trims torque (`tc_cut > 0`), and caps peak slip ratio.
    let launch_rwd = |tc_enabled: bool| -> (f32, f32, bool, f32, f32) {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        // High-power RWD sports setup on wet asphalt so wheel torque exceeds tyre grip.
        let mut numbers = vec![0.0, 1.15, 220.0, 480.0, 0.60, 0.0, 0.0, 0.0, 0.0, 0.0, 240.0];
        for (x, z, front) in [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)] {
            numbers.extend([x, 3.0, z, 6.0, front as u32 as f32, !front as u32 as f32]);
        }
        numbers.extend([0.85, 0.0]);
        assert!(bodies.motor(id, &numbers));
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.live.as_mut().unwrap().vehicle_mut().unwrap().tc_enabled = tc_enabled;
        }
        run(&mut bodies, 0.8, id, [0.0; 3]);
        let x0 = spot(&bodies, id)[0];
        let spun0 = the(&bodies, id).live.as_ref().unwrap().feet[0].spun;
        let mut peak_slip = 0.0f32;
        let mut peak_cut = 0.0f32;
        let mut tc_ever = false;
        for _ in 0..90 {
            bodies.drive_aux(id, 0.0, 0.85, 0.0);
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let v = b.live.as_ref().unwrap().vehicle().unwrap();
            tc_ever |= v.tc_active;
            for idx in 0..2 {
                peak_slip = peak_slip.max(v.wheels[idx].slip_ratio);
                peak_cut = peak_cut.max(v.wheels[idx].tc_cut);
            }
        }
        let dist = spot(&bodies, id)[0] - x0;
        let spun = the(&bodies, id).live.as_ref().unwrap().feet[0].spun - spun0;
        (peak_slip, peak_cut, tc_ever, dist, spun)
    };

    let (slip_no_tc, cut_no_tc, tc_flag_off, dist_no_tc, spun_no_tc) = launch_rwd(false);
    let (slip_tc, cut_tc, tc_flag_on, dist_tc, _) = launch_rwd(true);
    eprintln!(
        "Rung-2 wheelspin: TC off slip={slip_no_tc:.3}, spun={spun_no_tc:.1} vs dist={dist_no_tc:.1} | \
         TC on slip={slip_tc:.3}, cut={cut_tc:.2}, active={tc_flag_on}, dist={dist_tc:.1}"
    );
    assert!(!tc_flag_off && cut_no_tc == 0.0);
    assert!(slip_no_tc > 0.25, "high-power wet RWD launch without TC must break traction and spin: slip={slip_no_tc:.3}");
    assert!(spun_no_tc > dist_no_tc * 1.10, "spinning wheels must travel farther along tread than chassis: spun={spun_no_tc:.1} vs dist={dist_no_tc:.1}");
    assert!(tc_flag_on && cut_tc > 0.15, "TC must engage and trim torque under wheelspin: active={tc_flag_on}, cut={cut_tc:.2}");
    assert!(slip_tc < slip_no_tc * 0.85, "TC must hold wheelspin lower than TC off: {slip_tc:.3} vs {slip_no_tc:.3}");

    // Part B: Split-mu launch (left wheels on asphalt, right wheels on low-grip grass/earth):
    // Locked LSD (`lsd_lock_override = Some(0.85)`) shifts torque to the gripping wheel and beats open diff (`0.0`).
    let split_mu_launch = |lsd_lock: f32| -> f32 {
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for y in 2398..2400 {
            for z in 4000..4064 {
                runs.push(Run { x0: 600, x1: 6000, y, z, kind: kind(ASPHALT, OWN) });
            }
            for z in 4064..4130 {
                runs.push(Run { x0: 600, x1: 6000, y, z, kind: kind(GRASS, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        // Car spans z = 4055..4073, straddling the asphalt/grass seam at z = 4064.
        let id = car(&mut bodies, [760, 2403, 4055]);
        let mut numbers = vec![0.0, 1.15, 190.0, 420.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 240.0];
        for (x, z, front) in [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)] {
            numbers.extend([x, 3.0, z, 6.0, front as u32 as f32, !front as u32 as f32]);
        }
        numbers.extend([0.5, 0.0]);
        assert!(bodies.motor(id, &numbers));
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            let v = b.live.as_mut().unwrap().vehicle_mut().unwrap();
            v.tc_enabled = false;
            v.lsd_lock_override = Some(lsd_lock);
        }
        run(&mut bodies, 0.8, id, [0.0; 3]);
        let x0 = spot(&bodies, id)[0];
        for _ in 0..90 {
            bodies.drive_aux(id, 0.0, 0.7, 0.0);
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        spot(&bodies, id)[0] - x0
    };

    let open_dist = split_mu_launch(0.0);
    let lsd_dist = split_mu_launch(0.85);
    eprintln!("Rung-2 split-mu launch (1.5s): open={open_dist:.1} cells vs LSD(0.85)={lsd_dist:.1} cells");
    assert!(
        lsd_dist > open_dist + 2.0,
        "LSD must transfer torque from spinning slick wheel to gripping wheel and out-accelerate open diff: LSD={lsd_dist:.1} vs open={open_dist:.1}"
    );
}

#[test]
fn rung2_progressive_drift_breakaway_and_recovery() {
    let mut bodies = Bodies::new();
    let low = skidpad(&mut bodies);
    let id = car(&mut bodies, low);
    // Tuned RWD sports coupe for controlled drift breakaway.
    let mut numbers = vec![0.0, 1.24, 142.0, 520.0, 0.62, 0.0, 0.0, 0.0, 0.0, 0.0, 320.0];
    for (x, z, front) in [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)] {
        numbers.extend([x, 3.0, z, 6.0, front as u32 as f32, !front as u32 as f32]);
    }
    numbers.extend([0.90, 0.0]);
    assert!(bodies.motor(id, &numbers));
    run(&mut bodies, 1.0, id, [0.0; 3]);
    run(&mut bodies, 1.6, id, [1.0, 0.0, 0.0]);

    // Initiate progressive drift: turn + brief handbrake kick, then hold throttle + steer, then release to recover.
    let mut max_rear_sa = 0.0f32;
    let mut max_dyaw_step = 0.0f32;
    let mut prev_yaw = the(&bodies, id).spin[1];
    let mut crossed_peak = false;
    for step in 0..90 {
        let hb = if step < 24 { 0.85 } else { 0.0 };
        bodies.drive(id, 0.85, 0.85, hb, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        let v = b.live.as_ref().unwrap().vehicle().unwrap();
        let rear_sa = v.wheels[0].slip_angle.abs().max(v.wheels[1].slip_angle.abs());
        max_rear_sa = max_rear_sa.max(rear_sa);
        if rear_sa > PEAK_SLIP_ANGLE {
            crossed_peak = true;
        }
        max_dyaw_step = max_dyaw_step.max((b.spin[1] - prev_yaw).abs());
        prev_yaw = b.spin[1];
        assert!(b.vel.iter().all(|x| x.is_finite()) && b.spin.iter().all(|x| x.is_finite()));
    }
    // Recover straight for 1.5 s: slip angle and yaw rate must damp cleanly back toward straight tracking.
    for _ in 0..90 {
        bodies.drive(id, 0.6, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let b = the(&bodies, id);
    let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
    let v = b.live.as_ref().unwrap().vehicle().unwrap();
    let end_sa = v.wheels[0].slip_angle.abs().max(v.wheels[1].slip_angle.abs());
    eprintln!(
        "Rung-2 progressive drift: max_rear_sa={:.1} deg, max_dyaw/step={max_dyaw_step:.3} rad/s, end_sa={:.1} deg, end_yaw={:.2} rad/s, up_y={up_y:.3}",
        max_rear_sa.to_degrees(),
        end_sa.to_degrees(),
        b.spin[1]
    );
    assert!(crossed_peak && max_rear_sa > 0.30, "drift must cross Brush peak smoothly: max_rear_sa={max_rear_sa:.3}");
    assert!(max_dyaw_step < 0.35, "breakaway must be progressive without binary yaw snap: max_dyaw_step={max_dyaw_step:.3}");
    assert!(up_y > 0.92 && b.live.as_ref().unwrap().on == 4, "drift recovery must stay upright on all 4 wheels");
    assert!(end_sa < 0.14 && b.spin[1].abs() < 0.45, "releasing drift must recover smoothly: end_sa={end_sa:.3}, yaw={:.2}", b.spin[1]);
}

#[test]
fn rung2_ramp_landing_stability_with_wheel_spin_and_ccd() {
    let mut bodies = Bodies::new();
    let base = 2400i32;
    let mut runs = Vec::new();
    // Flat approach (x: 600..960), smooth 16.7% launch ramp (x: 960..1110 -> +25 cells), landing deck (x: 1110..2600 at base).
    for z in 4010..4120 {
        for y in (base - 3)..base {
            runs.push(Run { x0: 600, x1: 2600, y, z, kind: kind(ASPHALT, OWN) });
        }
        for step in 0..25 {
            let x0 = 960 + step * 6;
            let y = base + step;
            runs.push(Run { x0, x1: 1110, y, z, kind: kind(ASPHALT, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);

    let id = fast_car(&mut bodies, [680, base + 4, 4055], 2);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let hull_before = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();

    let mut went_airborne = false;
    let mut max_air_time = 0.0f32;
    let mut landed_after_flight = false;
    for _ in 0..360 {
        bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        let v = live.vehicle().unwrap();
        assert!(b.pos.iter().all(|x| x.is_finite()) && b.vel.iter().all(|x| x.is_finite()));
        if live.on == 0 {
            went_airborne = true;
            max_air_time = max_air_time.max(v.air_time);
        } else if went_airborne && live.on == 4 && max_air_time > 0.15 {
            landed_after_flight = true;
        }
    }
    let b = the(&bodies, id);
    let live = b.live.as_ref().unwrap();
    let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
    let fwd = turn(b.rot, FRONTS[0]);
    let fwd_spd = dot(b.vel, unit([fwd[0], 0.0, fwd[2]]));
    let hull_after = live.hull_bounds().unwrap();
    eprintln!(
        "Rung-2 ramp jump: airborne={went_airborne}, max_air={max_air_time:.2}s, landed={landed_after_flight}, \
         up_y={up_y:.3}, on={}, fwd_spd={fwd_spd:.1}, yaw={:.2}",
        live.on, b.spin[1]
    );
    assert!(went_airborne && max_air_time > 0.15, "car must launch off the ramp: air_time={max_air_time:.2}s");
    assert!(landed_after_flight && live.on == 4, "car must land cleanly on all 4 wheels: on={}", live.on);
    assert!(up_y > 0.88, "ramp landing must stay upright: up_y={up_y:.3}");
    assert!(fwd_spd > 80.0 && b.spin[1].abs() < 0.8, "ramp landing must keep heading without spinout: fwd={fwd_spd:.1}, yaw={:.2}", b.spin[1]);
    assert_eq!(hull_before, hull_after, "clean ramp landing must not crush the collision hull");
}

#[test]
fn rung2_ballast_mass_spec_shifts_weight_distribution_and_load_sensitivity() {
    let settle_with_com = |com_x: f32, target_mass_kg: f32| -> (f32, f32, f32, f32) {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        let base_com = the(&bodies, id).com;
        assert!(bodies.set_mass_spec(
            id,
            MassSpec {
                mass: Some(target_mass_kg),
                com: Some([com_x, base_com[1], base_com[2]]),
                ..Default::default()
            }
        ));
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        let v = live.vehicle().unwrap();
        let mass_kg = 1.0 / b.inv_mass;
        let rear_press = 0.5 * (live.feet[0].pressed + live.feet[1].pressed);
        let front_press = 0.5 * (live.feet[2].pressed + live.feet[3].pressed);
        let front_load_mu = 0.5 * (v.wheels[2].load_mu + v.wheels[3].load_mu);
        (mass_kg, rear_press, front_press, front_load_mu)
    };

    // Front-heavy (x = 26) vs rear-heavy (x = 16) on a 42-cell car (wheels at x = 7 and x = 35).
    let (m_front, r_press_f, f_press_f, f_mu_f) = settle_with_com(26.0, 1650.0);
    let (m_rear, r_press_r, f_press_r, f_mu_r) = settle_with_com(16.0, 2400.0);
    eprintln!(
        "Rung-2 ballast: front-biased (m={m_front:.0}kg) rear_p={r_press_f:.2} front_p={f_press_f:.2} f_mu={f_mu_f:.3} | \
         rear-biased (m={m_rear:.0}kg) rear_p={r_press_r:.2} front_p={f_press_r:.2} f_mu={f_mu_r:.3}"
    );
    assert!((m_front - 1650.0).abs() < 20.0, "ballast mass must hit 1650 kg target: {m_front:.1}");
    assert!((m_rear - 2400.0).abs() < 20.0, "ballast mass must hit 2400 kg target: {m_rear:.1}");
    assert!(f_press_f > r_press_f * 1.15, "forward COM must load front suspension harder");
    assert!(r_press_r > f_press_r * 1.15, "rearward COM must load rear suspension harder");
    assert!(f_mu_f < f_mu_r, "heavier front corner load must exhibit lower load-sensitive mu(Fz): {f_mu_f:.3} vs {f_mu_r:.3}");
    // Verify PEAK_SLIP_RATIO constant stays in real road tyre window (0.08..0.14).
    assert!((0.08..=0.14).contains(&PEAK_SLIP_RATIO));
}

#[test]
fn a_car_told_what_its_front_axle_carries_stands_level_on_springs_made_for_it() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    let own = the(&bodies, id).com;
    let nose = |bodies: &Bodies| turn(the(bodies, id).rot, [1.0, 0.0, 0.0])[1];
    for share in [0.40, 0.46, 0.60] {
        assert!(bodies.set_mass_spec(id, MassSpec { mass: Some(1600.0), front: Some(share), ..Default::default() }));
        run(&mut bodies, 2.0, id, [0.0; 3]);
        let b = the(&bodies, id);
        // Its wheels are at x = 7 and x = 35. Its height and its side stay where its cells have them.
        assert!((b.com[0] - (7.0 + share * 28.0)).abs() < 0.05, "{share}: its middle is at {}", b.com[0]);
        assert!((b.com[1] - own[1]).abs() < 0.05 && (b.com[2] - own[2]).abs() < 0.05, "{share}: {:?} against {own:?}", b.com);
        assert!(nose(&bodies).abs() < 0.004, "{share}: it stands with its nose up {}", nose(&bodies));
    }
    // A new grip tells its whole motor again, with new feet. It is the same car on the same springs.
    let mut numbers = vec![0.0, 0.9, 90.0, 400.0, 0.6, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
    for f in &the(&bodies, id).live.as_ref().unwrap().feet {
        numbers.extend([f.at[0], f.at[1], f.at[2], f.reach, f.steers as u8 as f32, f.drives as u8 as f32]);
    }
    assert!(bodies.motor(id, &numbers));
    run(&mut bodies, 2.0, id, [0.0; 3]);
    assert!(nose(&bodies).abs() < 0.004 && (the(&bodies, id).com[0] - 23.8).abs() < 0.05, "told its motor again: {}", nose(&bodies));
    // Told its mass and no share, it is as its cells give it again. So it is told a share that is no number.
    for front in [None, Some(f32::NAN)] {
        assert!(bodies.set_mass_spec(id, MassSpec { mass: Some(1600.0), front: Some(0.4), ..Default::default() }));
        assert!(bodies.set_mass_spec(id, MassSpec { mass: Some(1600.0), front, ..Default::default() }));
        assert!((the(&bodies, id).com[0] - own[0]).abs() < 1e-3 && the(&bodies, id).live.as_ref().unwrap().told.as_ref().unwrap().share.is_none());
    }
    // A place wins over a share, and its springs are then as they always were.
    assert!(bodies.set_mass_spec(id, MassSpec { com: Some([20.0, own[1], own[2]]), front: Some(0.7), ..Default::default() }));
    assert!((the(&bodies, id).com[0] - 20.0).abs() < 0.05 && the(&bodies, id).live.as_ref().unwrap().told.as_ref().unwrap().share.is_none());
}

/// A motor for `car`, facing `front` (0 is +x, 1 is -x), with these wheels: x, z, steers, drives. They stand it two cells
/// clear of the road, so nothing but its springs holds it up.
fn on_wheels(front: f32, feet: &[(f32, f32, bool, bool)]) -> Vec<f32> {
    let mut numbers = vec![front, 0.9, 90.0, 400.0, 0.6, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
    for &(x, z, steers, drives) in feet {
        numbers.extend([x, 1.0, z, 5.0, steers as u8 as f32, drives as u8 as f32]);
    }
    numbers
}

fn kg(bodies: &Bodies, id: u32) -> f32 {
    1.0 / the(bodies, id).inv_mass
}

fn nose_up(bodies: &Bodies, id: u32) -> f32 {
    turn(the(bodies, id).rot, [1.0, 0.0, 0.0])[1]
}

#[test]
fn a_car_with_a_panel_off_is_told_the_weight_of_the_whole_of_it() {
    // It is told its weight before its front bumper comes off, or after. Nothing it goes through then tells the two apart.
    let told = |front| MassSpec { mass: Some(1600.0), front, ..Default::default() };
    for (front, cut) in [(None, false), (Some(0.40), false), (None, true), (Some(0.40), true)] {
        let ends = [true, false].map(|first| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            let cells = the(&bodies, id).count;
            assert!(!first || bodies.set_mass_spec(id, told(front)));
            let mut damage = bodies.damage_snapshot(id).unwrap();
            damage[LIVING_DAMAGE_DETACHED_PANELS] |= 1;
            assert!(bodies.restore_damage(id, &damage) && the(&bodies, id).count < cells, "its bumper is off");
            assert!(first || bodies.set_mass_spec(id, told(front)));
            let off = (kg(&bodies, id), the(&bodies, id).com);
            assert!((off.0 - 1600.0).abs() < 0.5 && the(&bodies, id).count < cells, "it weighs {} kg with its bumper off", off.0);
            if cut {
                let b = the(&bodies, id);
                let roof = add(bodies.origin.told(b.pos), turn(b.rot, sub([20.0, 9.0, 9.0], b.com)));
                assert!(bodies.carve_sphere(id, roof, 4.0) > 0 && the(&bodies, id).live.as_ref().is_some_and(|l| l.carved));
            }
            assert!(bodies.repair(id));
            let b = the(&bodies, id);
            if !cut {
                assert!(b.count == cells && (kg(&bodies, id) - 1600.0).abs() < 0.5, "whole again it weighs {} kg", kg(&bodies, id));
            }
            if let (Some(share), false) = (front, cut) {
                assert!((b.com[0] - (7.0 + share * 28.0)).abs() < 0.05, "its middle is at {}", b.com[0]);
            }
            (off, kg(&bodies, id), b.com)
        });
        assert_eq!(ends[0], ends[1], "front {front:?}, cut {cut}: told before, and told after");
    }
}

#[test]
fn a_share_goes_with_the_axles_it_is_of() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    assert!(bodies.set_mass_spec(id, MassSpec { mass: Some(1600.0), front: Some(0.40), ..Default::default() }));
    // Its wheels moved three cells on, and then the other end made its front.
    for (front, middle) in [(0.0, 10.0 + 0.40 * 28.0), (1.0, 38.0 - 0.40 * 28.0)] {
        let ahead = front == 0.0;
        let feet = [(10.0, 1.0, !ahead, ahead), (10.0, 17.0, !ahead, ahead), (38.0, 1.0, ahead, !ahead), (38.0, 17.0, ahead, !ahead)];
        assert!(bodies.motor(id, &on_wheels(front, &feet)));
        run(&mut bodies, 2.0, id, [0.0; 3]);
        let b = the(&bodies, id);
        assert!((b.com[0] - middle).abs() < 0.05 && (kg(&bodies, id) - 1600.0).abs() < 0.5, "facing {front}: {} kg at {}", kg(&bodies, id), b.com[0]);
        assert!(nose_up(&bodies, id).abs() < 0.004, "facing {front}: it stands with its nose up {}", nose_up(&bodies, id));
    }
    // It is on one axle for a while, and then has no wheels and flies. It weighs the same and no axle has a share, until
    // it stands on two again.
    let feet = [(7.0, 1.0, false, true), (7.0, 17.0, false, true), (35.0, 1.0, true, false), (35.0, 17.0, true, false)];
    let mut flies = on_wheels(0.0, &[]);
    flies[5] = 6.0;
    for between in [on_wheels(0.0, &[(21.0, 1.0, true, true), (21.0, 17.0, true, true)]), flies] {
        assert!(bodies.motor(id, &between) && bodies.motor(id, &on_wheels(0.0, &feet)));
        let own = the(&bodies, id).com[0];
        assert!((own - (7.0 + 0.40 * 28.0)).abs() < 0.05, "its middle is at {own}");
        assert!(bodies.motor(id, &between));
        assert!((the(&bodies, id).com[0] - own).abs() > 1.0 && (kg(&bodies, id) - 1600.0).abs() < 0.5, "{} kg at {}", kg(&bodies, id), the(&bodies, id).com[0]);
        let further = feet.map(|(x, z, steers, drives)| (x + 2.0, z, steers, drives));
        assert!(bodies.motor(id, &on_wheels(0.0, &further)));
        run(&mut bodies, 2.0, id, [0.0; 3]);
        assert!((the(&bodies, id).com[0] - own - 2.0).abs() < 0.05 && (kg(&bodies, id) - 1600.0).abs() < 0.5, "{} kg at {}", kg(&bodies, id), the(&bodies, id).com[0]);
        assert!(nose_up(&bodies, id).abs() < 0.004, "it stands with its nose up {}", nose_up(&bodies, id));
    }
}

#[test]
fn one_wheel_can_carry_the_share_its_axle_is_told() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    // One wheel ahead and five behind, with three quarters of the weight on the one: past four times an even part.
    let feet = [(35.0, 9.0, true, false), (7.0, 1.0, false, true), (7.0, 5.0, false, true), (7.0, 9.0, false, true), (7.0, 13.0, false, true), (7.0, 17.0, false, true)];
    assert!(bodies.motor(id, &on_wheels(0.0, &feet)));
    assert!(bodies.set_mass_spec(id, MassSpec { mass: Some(1600.0), front: Some(0.75), ..Default::default() }));
    run(&mut bodies, 3.0, id, [0.0; 3]);
    assert!(nose_up(&bodies, id).abs() < 0.004, "it stands with its nose up {}", nose_up(&bodies, id));
}

#[test]
fn a_car_with_its_weight_behind_comes_down_level() {
    // Each axle's springs and dampers are made for what it carries, so dropped level both sink and rise as one.
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    assert!(bodies.set_mass_spec(id, MassSpec { mass: Some(1600.0), front: Some(0.35), ..Default::default() }));
    run(&mut bodies, 2.0, id, [0.0; 3]);
    let b = bodies.living(id).unwrap();
    b.pos[1] += 4.0;
    b.rouse();
    let (mut most, mut sank) = (0.0f32, f32::MAX);
    for _ in 0..90 {
        run(&mut bodies, 1.0 / 60.0, id, [0.0; 3]);
        most = most.max(nose_up(&bodies, id).abs());
        sank = sank.min(the(&bodies, id).vel[1]);
    }
    assert!(sank < -15.0, "it came down at {sank}");
    assert!(most < 0.004, "its nose went {most} up or down");
}

#[test]
fn axles_are_read_the_way_a_car_faces() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    let feet = &the(&bodies, id).live.as_ref().unwrap().feet;
    // Facing +x its front axle is at 35, facing -x at 7: 0.4 of the weight on it is 0.4 of the way there from the other.
    for (front, at) in [(0u8, 18.2f32), (1, 23.8)] {
        let place = Axles::of(feet, front).unwrap().middle(0.4) * FRONTS[front as usize][0];
        assert!((place - at).abs() < 1e-3, "facing {front}: {place}");
    }
    // Wheels side by side, one wheel, and none: no axle is ahead of another.
    assert!(Axles::of(&feet[..2], 0).is_none() && Axles::of(&feet[..1], 0).is_none() && Axles::of(&[], 0).is_none());
}

#[test]
fn rung2_front_heavy_two_wheeler_full_lock_turn_never_spins_out() {
    // Regression guard for fleet-handling stock & cargoRack:1 scooter full-lock turns under Rung-2 wheel spin:
    // narrow front-heavy two-wheelers (`upright > 0`) must carve full-lock turns at cruise speed without rear snap-spin.
    let mut bodies = Bodies::new();
    let low = skidpad(&mut bodies);
    let size = [14usize, 13, 7];
    let mut cells = vec![0u16; size[0] * size[1] * size[2]];
    let at = |x: usize, y: usize, z: usize| x + size[0] * (z + size[2] * y);
    for y in 1..3 {
        for z in 2..5 {
            for x in 2..11 {
                cells[at(x, y, z)] = kind(STEEL, OWN);
            }
        }
    }
    for y in 2..11 {
        cells[at(10, y, 3)] = kind(STEEL, OWN);
    }
    for z in 1..6 {
        cells[at(9, 11, z)] = kind(STEEL, OWN);
    }
    let id = bodies.spawn(cells, size, low, false);
    let numbers = [
        0.0, 0.88, 72.0, 165.0, 0.68, 0.0, 0.0, 16.0, 0.0, 0.0, 320.0,
        2.8, 2.2, 3.5, 4.5, 0.0, 1.0,
        11.2, 2.2, 3.5, 4.5, 1.0, 0.0,
    ];
    assert!(bodies.motor(id, &numbers));
    run(&mut bodies, 1.0, id, [0.0; 3]);
    run(&mut bodies, 3.0, id, [1.0, 0.0, 0.0]);
    let mut min_fwd = f32::MAX;
    let mut max_yaw = 0.0f32;
    for _ in 0..180 {
        bodies.drive(id, 0.8, 1.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        let f = turn(b.rot, FRONTS[0]);
        let fwd = dot(b.vel, unit([f[0], 0.0, f[2]]));
        min_fwd = min_fwd.min(fwd);
        max_yaw = max_yaw.max(b.spin[1].abs());
    }
    assert!(min_fwd > 20.0, "front-heavy scooter full-lock turn must stay forward: min_fwd={min_fwd:.1}");
    assert!(max_yaw < 4.5, "front-heavy scooter yaw rate must stay bounded: max_yaw={max_yaw:.2} rad/s");
}

#[test]
fn rung2_motor_retune_preserves_live_vehicle_and_flyer_state_and_down_guards_vehicle() {
    let mut bodies = Bodies::new();
    let low = skidpad(&mut bodies);
    let cid = car(&mut bodies, low);
    run(&mut bodies, 0.5, cid, [0.0; 3]);
    // Spin up the car, attach a pilot line, trigger electrical stall, wetness, boost, and surface grip override.
    run(&mut bodies, 1.0, cid, [1.0, 0.0, 0.0]);
    let line = [low[0] as f32, low[2] as f32, low[0] as f32 + 500.0, low[2] as f32];
    assert!(bodies.pilot(cid, &line, 0.0, 100.0));
    bodies.drive_aux(cid, 1.0, 0.65, 0.72);
    bodies.living(cid).unwrap().live.as_mut().unwrap().apply_electrical_shock(1.0, 2.5);
    let omega_before = the(&bodies, cid).live.as_ref().unwrap().vehicle().unwrap().wheels[0].omega;
    assert!(omega_before > 1.0, "driven wheel should be spinning before retune: {omega_before}");

    // Mid-drive motor retune (e.g. tellGrip): must preserve wheel omega, pilot, stall, wetness, surface grip, boost.
    let mut retuned = vec![0.0, 1.12, 60.0, 200.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
    for (x, z, front) in [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)] {
        retuned.extend([x, 3.0, z, 6.0, front as u32 as f32, !front as u32 as f32]);
    }
    assert!(bodies.motor(cid, &retuned));
    {
        let veh = the(&bodies, cid).live.as_ref().unwrap().vehicle().expect("stays Vehicle after retune");
        assert!((veh.wheels[0].omega - omega_before).abs() < 1e-4, "wheel omega preserved across retune");
        assert!(veh.pilot.is_some(), "pilot preserved across motor retune");
        assert!(veh.elec_stall > 0.0, "electrical stall preserved across retune");
        assert!((veh.wetness - 0.65).abs() < 1e-4, "wetness preserved across retune");
        assert!((veh.surface_grip - 0.72).abs() < 1e-4, "surface_grip preserved across retune");
        assert!(veh.boost_ask, "boost request preserved across retune");
    }

    // Calling down() on a Vehicle must be refused without destroying VehicleState.
    assert!(!bodies.down(cid, [1.0, 0.0, 0.0], true), "down() must refuse Vehicle archetype");
    assert!(matches!(the(&bodies, cid).live.as_ref().unwrap().archetype, Archetype::Vehicle(_)));

    // Flying figure motor retune must preserve `flight.aloft`, `climb`, and `reel`.
    let pid = person(&mut bodies, [low[0] + 60, low[1] + 5, low[2]], 50.0);
    let mut fig_motor = [
        0.0, 1.0, 300.0, 90.0, 0.0, 0.0, 120.0, 30.0, 6.0, 110.0, 400.0,
        2.5, 0.5, 2.5, 6.0, 0.0, 1.0,
    ];
    assert!(bodies.motor(pid, &fig_motor));
    bodies.ways(pid, 100.0, 12.0);
    // Lift off into flight, then re-send motor (as person.ts does when switching canopy/fly speed).
    for _ in 0..30 {
        bodies.walk(pid, 0.0, 0.0, 0.0, 1.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert!(
        the(&bodies, pid).live.as_ref().unwrap().flight().is_some_and(|f| f.aloft),
        "figure should be aloft before retune"
    );
    fig_motor[3] = 75.0; // e.g. canopy glide pace update
    fig_motor[6] = 40.0; // canopy sink rate
    assert!(bodies.motor(pid, &fig_motor));
    let live_p = the(&bodies, pid).live.as_ref().unwrap();
    let fl = live_p.flight().expect("walker retains flight after retune");
    assert!(fl.aloft, "flying figure must stay aloft across motor retune");
    assert!((fl.lift - 40.0).abs() < 1e-4, "flight lift updated to retuned value");
    assert!((live_p.walker().unwrap().climb - 12.0).abs() < 1e-4, "walker climb preserved across retune");
}
