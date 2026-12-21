//! Launch and boost, drive torque, limited-slip differential and traction control.
use super::super::DRIVE_OPPOSE_BLEND;
use super::*;

pub(super) fn launch(live: &Live, veh: &mut VehicleState, b: &Body, step: &Step) -> Power {
    let Step { h, flies, stalled, rolls, go, handbrake, down, boost_req, lat_vel, .. } = *step;
    // Burnout & launch control + nitrous boost reserve.
    let in_burnout = !flies && !stalled && live.on >= 2 && rolls.abs() < 18.0 && go > 0.5 && handbrake > 0.5;
    if !flies {
        if in_burnout {
            veh.burnout_charge = (veh.burnout_charge + h / 1.15).min(1.0);
            veh.launch_timer = 0.0;
        } else if veh.burnout_charge > 0.15 && handbrake < 0.2 && go > 0.3 && live.on >= 2 {
            veh.launch_power = veh.burnout_charge;
            veh.launch_timer = 0.8;
            veh.burnout_charge = 0.0;
        } else {
            veh.burnout_charge = (veh.burnout_charge - h * 2.2).max(0.0);
            if veh.launch_timer > 0.0 {
                let decay = if go > 0.1 { h } else { h * 3.0 };
                veh.launch_timer = (veh.launch_timer - decay).max(0.0);
            }
        }
        if live.on >= 2 {
            if veh.air_time >= 0.25 {
                let bonus = (veh.air_time * 0.28).clamp(0.12, 0.35);
                veh.boost_fuel = (veh.boost_fuel + bonus).min(1.0);
            }
            veh.air_time = 0.0;
        } else if live.on == 0 {
            if b.apart >= 0.05 && -down[1] > 0.35 {
                veh.air_time += h;
            } else {
                veh.air_time = 0.0;
            }
        }
        let want_boost = boost_req && go > 0.1 && !in_burnout;
        let min_fuel = if veh.boost_on { 0.001 } else { 0.08 };
        veh.boost_on = want_boost && veh.boost_fuel >= min_fuel;
        if veh.boost_on {
            veh.boost_fuel = (veh.boost_fuel - 0.36 * h).max(0.0);
            veh.boost_cd = 0.55;
            if veh.boost_fuel <= 0.001 {
                veh.boost_on = false;
            }
        } else {
            veh.boost_cd = (veh.boost_cd - h).max(0.0);
            if live.on >= 2 {
                let slip_abs = if rolls > 18.0 { lat_vel.abs().atan2(rolls.max(15.0)) } else { 0.0 };
                if slip_abs > 0.18 && rolls > 22.0 {
                    veh.boost_fuel = (veh.boost_fuel + 0.18 * (slip_abs / 0.45).min(1.5) * h).min(1.0);
                } else if veh.boost_cd <= 0.0 {
                    if rolls > live.top * 0.45 && slip_abs < 0.14 {
                        veh.boost_fuel = (veh.boost_fuel + 0.08 * (rolls / live.top.max(1.0)).min(1.2) * h).min(1.0);
                    } else if rolls.abs() > 1.0 {
                        veh.boost_fuel = (veh.boost_fuel + 0.025 * h).min(1.0);
                    }
                }
            }
        }
    } else {
        veh.burnout_charge = 0.0;
        veh.launch_timer = 0.0;
        veh.boost_on = false;
        veh.air_time = 0.0;
    }

    let launch_surge = if veh.launch_timer > 0.0 && go > 0.1 {
        (veh.launch_timer / 0.8).clamp(0.0, 1.0) * veh.launch_power
    } else {
        0.0
    };
    let boost_thrust = if veh.boost_on { 1.22 } else { 1.0 };
    let boost_jet = if veh.boost_on { 0.18 } else { 0.0 };
    let boost_top = if veh.boost_on { 1.24 } else { 1.0 };
    Power { in_burnout, launch_surge, boost_thrust, boost_jet, boost_top }
}

pub(super) fn distribute(
    live: &Live,
    veh: &mut VehicleState,
    b: &Body,
    wheels: &mut [WheelPatch],
    step: &Step,
    power: &Power,
    load: &Load,
) -> Drive {
    let Step { go, sport, handbrake, aloft, stalled, drivers, mass, .. } = *step;
    let Power { boost_top, in_burnout, boost_thrust, launch_surge, boost_jet, .. } = *power;
    let (mut drv_front, mut drv_rear) = (0.0f32, 0.0f32);
    let (mut steer_cnt, mut rear_cnt) = (0.0f32, 0.0f32);
    for (i, f) in live.feet.iter().enumerate() {
        if veh.wheel_detached(i) {
            continue;
        }
        if f.steers {
            steer_cnt += 1.0;
        } else {
            rear_cnt += 1.0;
        }
        if f.drives {
            if f.steers {
                drv_front += 1.0;
            } else {
                drv_rear += 1.0;
            }
        }
    }
    let awd_split = go > 0.0 && drv_front > 0.0 && drv_rear > 0.0;
    let rear_bias = 0.50 + 0.28 * sport;
    let has_split_axles = live.upright == 0.0 && steer_cnt > 0.0 && rear_cnt > 0.0;

    let mut yaw_budget = 0.0f32;
    let top_dir_fwd = live.top * boost_top;
    let rev_limit_speed = (top_dir_fwd * 1.45).max(80.0);

    for w in wheels.iter_mut() {
        let along = dot(b.speed_at(w.at_long), w.wheel);
        let v_lat = dot(b.speed_at(w.at_lat), w.across);
        w.along = along;
        w.v_lat = v_lat;
        yaw_budget += (w.r[0] * w.r[0] + w.r[2] * w.r[2]).sqrt() * w.base_most;

        // Clean touchdown sync & external impulse tracking:
        // - On first frame touching down from air, match un-driven wheel spin to road.
        // - If an external impulse/kick/collision shifted chassis velocity between motor steps,
        //   shift `omega` by `dv_ext / r` so external velocity changes never create a fake locked-wheel brake spike.
        let wd = &mut veh.wheels[w.foot_idx as usize];
        if !wd.was_grounded {
            if !in_burnout && (!w.drives || go.abs() < 0.05) && along * go >= -1.0 && handbrake < 0.05 {
                wd.omega = along / w.radius;
            } else if !in_burnout && w.drives && along * go > 0.0 && along.abs() > 20.0 && handbrake < 0.05 {
                // Clamp airborne free-spin overspeed on touchdown so a single landing rear wheel does not
                // fire an asymmetric spin-down impulse across the rear axle (#2017).
                let max_rim = along.abs() * (1.0 + 1.5 * PEAK_SLIP_RATIO);
                if wd.omega * go.signum() * w.radius > max_rim {
                    wd.omega = go.signum() * max_rim / w.radius;
                }
            }
            wd.was_grounded = true;
            wd.last_vx = along;
        } else {
            let dv_ext = along - wd.last_vx;
            let dv_excess = dv_ext.abs() - 2.0;
            if dv_excess > 0.0 {
                wd.omega = (wd.omega + dv_ext.signum() * dv_excess / w.radius)
                    .clamp(-rev_limit_speed / w.radius, rev_limit_speed / w.radius);
            }
        }

        // Base engine drive force demand on this wheel before differential & TC.
        let drive_f = if aloft || in_burnout || stalled || !w.drives {
            0.0
        } else {
            let v_opp = if along * go < 0.0 { along.abs() } else { 0.0 };
            let drive_gate = 1.0 - (v_opp / DRIVE_OPPOSE_BLEND).clamp(0.0, 1.0);
            let v_fwd = if along * go > 0.0 { along.abs() } else { 0.0 };
            let top_dir = if go > 0.0 { top_dir_fwd } else { live.top * 0.35 };
            let gear = 2.0 - (v_fwd / 30.0).min(1.0);
            let mult = if go > 0.0 { boost_thrust * (1.0 + 0.45 * launch_surge) } else { 1.0 };
            let hb_drive = if !w.steers && handbrake > 0.05 && go > 0.0 { 0.45 } else { 1.0 };
            let drag_top = ROLL_RESIST * G * live.fall.max(0.05) + AERO_DRAG * top_dir * top_dir;
            let total_power = live.power * (mult + if go > 0.0 { boost_jet } else { 0.0 });
            let v_zero = top_dir.max(1.0) / (1.0 - (drag_top / total_power.max(1.0)).min(0.45));
            let drive_share = if awd_split {
                if w.steers { (1.0 - rear_bias) / drv_front } else { rear_bias / drv_rear }
            } else {
                1.0 / drivers
            };
            go * live.power
                * mult
                * hb_drive
                * gear
                * (1.0 - v_fwd / v_zero).clamp(0.0, 1.0)
                * drive_gate
                * (mass * drive_share)
        };
        w.drive_force = drive_f;
    }

    differential(veh, wheels, step, in_burnout);
    let total_drive_flat = traction_control(live, veh, wheels, step, load, in_burnout);
    Drive { steer_cnt, rear_cnt, has_split_axles, yaw_budget, top_dir_fwd, rev_limit_speed, total_drive_flat }
}

fn differential(veh: &VehicleState, wheels: &mut [WheelPatch], step: &Step, in_burnout: bool) {
    let n_wheels = wheels.len();
    let Step { h, stalled, aloft, sport, .. } = *step;
    // Limited-slip axle differential (open diff when `lsd_lock == 0`, sport/LSD transfers torque
    // from the faster-spinning wheel to the slower gripping wheel while conserving total axle torque).
    if n_wheels >= 2 && !in_burnout && !stalled && !aloft {
        let lsd_lock = veh.lsd_lock_override.unwrap_or_else(|| (0.25 + 0.55 * sport).clamp(0.0, 0.90)).clamp(0.0, 0.95);
        let mut paired = [false; MAX_FEET];
        for i in 0..n_wheels {
            if paired[i] || !wheels[i].drives {
                continue;
            }
            let mut best_j = None;
            let mut best_da = 4.0f32;
            for j in (i + 1)..n_wheels {
                if paired[j] || !wheels[j].drives || wheels[i].steers != wheels[j].steers {
                    continue;
                }
                if wheels[i].local_lat * wheels[j].local_lat >= -1.0 {
                    continue;
                }
                let da = (wheels[i].local_along - wheels[j].local_along).abs();
                if da < best_da {
                    best_da = da;
                    best_j = Some(j);
                }
            }
            if let Some(j) = best_j {
                paired[i] = true;
                paired[j] = true;
                let ti = wheels[i].drive_force * wheels[i].radius;
                let tj = wheels[j].drive_force * wheels[j].radius;
                let t_axle = ti + tj;
                if t_axle.abs() > 1e-4 {
                    let sgn = t_axle.signum();
                    let t_abs = t_axle.abs();
                    let t_half = 0.5 * t_abs;
                    // Real open-differential vs LSD split-mu physics:
                    // Each wheel's road traction ceiling is `c = base_most * r / h`.
                    // - Open diff (`lsd_lock == 0`): spider gears equalize reaction torque at the lower-grip wheel's
                    //   ceiling `c_min`, dumping excess torque into spinning up the slipping wheel.
                    // - LSD (`lsd_lock > 0`): clutch/helical bias transfers up to `lsd_lock` of the excess axle torque
                    //   away from the slipping wheel onto the gripping wheel while conserving total axle torque.
                    let ci = (wheels[i].base_most / h) * wheels[i].radius;
                    let cj = (wheels[j].base_most / h) * wheels[j].radius;
                    let c_min = ci.min(cj);
                    let c_max = ci.max(cj);
                    let (mut out_i, mut out_j) = if t_half > c_min && c_min < 0.85 * c_max {
                        let grip_target = (c_min + lsd_lock * (t_abs - 2.0 * c_min).max(0.0)).min(t_abs);
                        if ci < cj {
                            // Wheel `i` is on the slick/unloaded side; wheel `j` has higher traction.
                            let tj_new = grip_target.min(cj.max(t_half));
                            (t_abs - tj_new, tj_new)
                        } else {
                            let ti_new = grip_target.min(ci.max(t_half));
                            (ti_new, t_abs - ti_new)
                        }
                    } else {
                        (t_half, t_half)
                    };
                    // Additional excess-spin bias when one wheel is already spinning faster above kinematic roll.
                    let wi = veh.wheels[wheels[i].foot_idx as usize].omega;
                    let wj = veh.wheels[wheels[j].foot_idx as usize].omega;
                    let spin_i = wi - wheels[i].along / wheels[i].radius;
                    let spin_j = wj - wheels[j].along / wheels[j].radius;
                    let d_spin = (spin_i - spin_j) * sgn;
                    if d_spin.abs() > 0.5 && lsd_lock > 0.0 {
                        let denom = (spin_i.abs() + spin_j.abs() + 4.0).max(4.0);
                        let shift = (d_spin / denom).clamp(-1.0, 1.0) * lsd_lock * 0.35 * t_half;
                        out_i = (out_i - shift).clamp(0.0, t_abs);
                        out_j = (t_abs - out_i).clamp(0.0, t_abs);
                    }
                    wheels[i].drive_force = (sgn * out_i) / wheels[i].radius;
                    wheels[j].drive_force = (sgn * out_j) / wheels[j].radius;
                }
            }
        }
    }
}

fn traction_control(
    live: &Live,
    veh: &mut VehicleState,
    wheels: &mut [WheelPatch],
    step: &Step,
    load: &Load,
    in_burnout: bool,
) -> f32 {
    let Step { h, aloft, go, handbrake, mass, drivers, sport, flat, .. } = *step;
    let Load { share, .. } = *load;
    let mut total_drive_flat = 0.0f32;
    // Traction Control (TC): symmetric closed-loop counterpart to ABS, capping excess drive torque so
    // driven wheels hold right at the Brush peak-slip window instead of spinning past breakaway
    // (bypassed during intentional burnout or active launch-control surge).
    for w in wheels.iter_mut() {
        let wd = &mut veh.wheels[w.foot_idx as usize];
        if veh.tc_enabled
            && !in_burnout
            && veh.launch_timer <= 0.0
            && !aloft
            && w.drives
            && w.drive_force * go > 0.0
            && handbrake < 0.05
        {
            let m_rim = w.inertia / (w.radius * w.radius);
            let rotor_comp = (m_rim + share) / share;
            let share_drv = mass / drivers;
            let rotor_comp_drv = (m_rim + share_drv) / share_drv;
            let sgn = go.signum();
            let v_x_dir = (w.along * sgn).max(0.0);
            // Cornering-aware TC: when lateral slip is using the friction ellipse, trim available longitudinal
            // traction budget along the circle `sqrt(1 - sy^2)` so driven rear wheels do not spin up mid-corner
            // and steal rear lateral grip (bypassed on handbrake or when `tc_enabled == false`).
            let lat_frac = if live.upright > 0.0 {
                (wd.slip_angle.abs() / 0.16).clamp(0.0, 1.0)
            } else {
                (wd.slip_angle.abs() / PEAK_SLIP_ANGLE).clamp(0.0, 0.95)
            };
            let corner_avail = if live.upright > 0.0 {
                (1.0 - lat_frac * lat_frac).max(0.0).sqrt()
            } else {
                (1.0 - lat_frac * lat_frac).sqrt().max(0.18)
            };
            // Hold wheel rim speed right at peak traction (`1.00..1.25 * PEAK_SLIP_RATIO`, allowing slightly more slip on sport cars).
            let kappa_tc = (1.0 + 0.25 * sport) * PEAK_SLIP_RATIO * corner_avail;
            let v_target_tc = v_x_dir + v_x_dir.max(MIN_ACTIVE_LONG_DENOM) * kappa_tc;
            let omega_target_tc = v_target_tc / w.radius;
            // Exact coupled solution so `pushed_long <= w.base_most * corner_avail` AND `omega_new == (v_x_new + v_slip) / r`.
            let l_tc_max = ((w.base_most * corner_avail * rotor_comp_drv + ROLL_RESIST * w.press * h * rotor_comp)
                * w.radius
                + (omega_target_tc - wd.omega * sgn) * w.inertia)
                .max(0.0);
            let f_tc_max = l_tc_max / (rotor_comp * h * w.radius);
            let raw_f = w.drive_force.abs();
            if raw_f > f_tc_max && raw_f > 1e-4 {
                wd.tc_cut = (1.0 - f_tc_max / raw_f).clamp(0.0, 0.96);
                veh.tc_active = true;
                w.drive_force = sgn * f_tc_max;
            } else {
                wd.tc_cut = (wd.tc_cut - 16.0 * h).max(0.0);
            }
        } else {
            wd.tc_cut = (wd.tc_cut - 16.0 * h).max(0.0);
        }
        total_drive_flat += w.drive_force * h * dot(w.wheel, flat);
    }
    total_drive_flat
}

pub(super) fn jet_impulse(live: &Live, step: &Step, power: &Power, drive: &Drive, n_wheels: usize) -> f32 {
    let Step { flies, stalled, go, rolls, n, mass, h, .. } = *step;
    let Power { in_burnout, boost_jet, boost_thrust, launch_surge, .. } = *power;
    let Drive { top_dir_fwd, .. } = *drive;
    // Arcade nitro rear jet impulse along chassis forward (bounded by grounded wheel share).
    if !flies && !in_burnout && !stalled && boost_jet > 0.0 && go > 0.0 {
        let v_fwd = rolls.max(0.0);
        let v_opp = (-rolls).max(0.0);
        let drive_gate = 1.0 - (v_opp / DRIVE_OPPOSE_BLEND).clamp(0.0, 1.0);
        let drag_top = ROLL_RESIST * G * live.fall.max(0.05) + AERO_DRAG * top_dir_fwd * top_dir_fwd;
        let mult = boost_thrust * (1.0 + 0.45 * launch_surge);
        let total_power = live.power * (mult + boost_jet);
        let v_zero = top_dir_fwd.max(1.0) / (1.0 - (drag_top / total_power.max(1.0)).min(0.45));
        go * live.power
            * boost_jet
            * (1.0 - v_fwd / v_zero).clamp(0.0, 1.0)
            * drive_gate
            * (n_wheels as f32 / n)
            * mass
            * h
    } else {
        0.0
    }
}
