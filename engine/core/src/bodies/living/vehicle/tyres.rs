//! Slip, breakaway and requested tyre impulses before the coupled solve.
use super::super::ENGINE_BRAKE;
use super::brakes::{Brakes, Torque, free_spin};
use super::steering::SLIDE_CUT;
use super::*;

pub(super) fn prepare(
    live: &Live,
    veh: &mut VehicleState,
    b: &Body,
    wheels: &mut [WheelPatch],
    step: &Step,
    power: &Power,
    steering: &Steering,
    load: &Load,
    drive: &Drive,
) -> f32 {
    let n_wheels = wheels.len();
    let Step { heavy, sport, go, handbrake, rolls, aloft, h, mass, drivers, tells, .. } = *step;
    let Power { in_burnout, launch_surge, .. } = *power;
    let Steering { pull_speed_scale, power_slide, by_hand, .. } = *steering;
    let Drive { total_drive_flat, .. } = *drive;
    let Load { share, .. } = *load;
    let on_share = mass / n_wheels as f32;
    let jet = drivetrain::jet_impulse(live, step, power, drive, n_wheels);
    let dv_drive_flat = (total_drive_flat + jet) * b.inv_mass;
    let eng_max = ENGINE_BRAKE * (1.0 - 0.38 * heavy);
    // Peak lateral slip angle:
    // - Rear tyres peak at textbook road-tyre `PEAK_SLIP_ANGLE` (0.115 rad / ~6.6 deg) for progressive drift breakaway.
    // - Front steered tyres tolerate slightly higher turn-in angles (0.24..0.30 rad) so digital full-lock steering
    //   stays crisp instead of washing out into immediate understeer.
    // - Rounded-profile two-wheeler tyres (`upright > 0`) peak broadly around 0.32 rad (~18 deg).
    let alpha_peak_rear = if live.upright > 0.0 { 0.32 } else { PEAK_SLIP_ANGLE };
    let alpha_peak_front = if live.upright > 0.0 { 0.32 } else { 0.24 + 0.06 * sport };

    let brakes = Brakes {
        step,
        drive,
        share,
        on_share,
        pull_speed_scale,
        dv_drive_flat,
        eng_max,
        surface_grip: veh.surface_grip,
        wheel_health: &veh.wheel_health,
        abs_enabled: veh.abs_enabled,
    };
    // Per-wheel torque balance -> free wheel angular velocity -> slip ratio/angle -> Brush curve caps.
    for w in wheels.iter_mut() {
        let wd = &mut veh.wheels[w.foot_idx as usize];
        wd.abs_active = false;

        let m_rim = w.inertia / (w.radius * w.radius);
        let m_coupled = (m_rim * share) / (m_rim + share);
        // Compensate rotor inertia ratio so motor `power` delivers its calibrated chassis acceleration in adhesion.
        let rotor_comp = (m_rim + share) / share;

        // Peak friction caps before Brush sliding drop-off (lateral grip uses `tire_lat_mul` so flat sidewalls collapse laterally).
        let lat_base = if w.tire_long_mul > 1e-4 { w.base_most * (w.tire_lat_mul / w.tire_long_mul) } else { 0.0 };
        let lat_cap_peak = if !w.steers {
            if handbrake > 0.05 {
                lat_base * (1.0 - 0.50 * handbrake)
            } else if live.upright == 0.0
                && w.drives
                && go > 0.5
                && veh.steer_now.abs() > 0.4
                && rolls > 45.0 - 10.0 * sport
            {
                lat_base
                    * (1.0
                        - (0.18 + 0.12 * sport)
                            * (go - 0.5)
                            * 2.0
                            * veh.steer_now.abs()
                            * power_slide
                            * if by_hand { SLIDE_CUT } else { 1.0 })
            } else {
                lat_base
            }
        } else if w.along * go < 0.0 {
            lat_base * (1.0 + 0.06 * sport)
        } else {
            lat_base * (1.0 + 0.08 * sport)
        };
        let long_cap_peak =
            if go > 0.0 && w.drives && !in_burnout { w.base_most * (1.0 + 0.45 * launch_surge) } else { w.base_most };

        if aloft {
            w.want_long = 0.0;
            w.long_cap = long_cap_peak;
            w.lat_cap = lat_cap_peak;
            w.lat_curve_cap = lat_cap_peak;
            w.omega_free = wd.omega * (1.0 - 1.5 * h).max(0.0);
            continue;
        }

        if in_burnout {
            if w.steers {
                let pin = live.grip * w.surf * w.load_mu * G * 0.95 * on_share * h;
                w.want_long = (-w.along * on_share).clamp(-pin, pin);
                w.omega_free = 0.0;
                w.caliper_clamped = true;
                w.slip_ratio = 0.0;
            } else {
                // Driven rear wheels spin up naturally under full engine torque during burnout.
                let t_burn = live.power * (1.2 + 0.8 * veh.burnout_charge) * (mass / drivers) * w.radius;
                let w_next = (wd.omega + (t_burn / w.inertia) * h) / (1.0 + 2.8 * h);
                w.omega_free = w_next.clamp(0.0, (92.0 / w.radius).max(16.0));
                w.want_long = 0.0;
                w.slip_ratio = ((w.omega_free * w.radius - w.along)
                    / (w.omega_free * w.radius).max(MIN_ACTIVE_LONG_DENOM))
                .clamp(-2.0, 2.0);
            }
            w.slip_angle = (-w.v_lat).atan2(w.along.abs().max(MIN_LAT_DENOM));
            w.long_cap = long_cap_peak;
            w.lat_cap = lat_cap_peak;
            w.lat_curve_cap = lat_cap_peak;
            continue;
        }

        let Torque { p_pred, j_chassis_drag, caliper_reserve_j, l_drive, j_brake, hb_lock_j } =
            free_spin(live, &brakes, &mut veh.abs_active, w, wd, rotor_comp);

        // Compute longitudinal slip ratio from the wheel's real angular velocity `wd.omega` (not un-reacted
        // `omega_free`) and lateral slip angle with low-speed denominator guards (Rule 3).
        let v_w = w.omega_free * w.radius;
        let v_w_real = wd.omega * w.radius;
        let active_torque = l_drive.abs() > 1e-3 || j_brake > 1e-4 || hb_lock_j > 1e-4;
        let v_denom_x = w.along.abs().max(v_w_real.abs()).max(if active_torque {
            MIN_ACTIVE_LONG_DENOM
        } else {
            MIN_PASSIVE_LONG_DENOM
        });
        let slip_ratio = ((v_w_real - w.along) / v_denom_x).clamp(-2.0, 2.0);
        let slip_angle = (-w.v_lat).atan2(w.along.abs().max(MIN_LAT_DENOM));
        w.slip_ratio = slip_ratio;
        w.slip_angle = slip_angle;

        // Combined-slip Brush/Pacejka envelope `phi(sigma)`.
        let alpha_peak = if w.steers { alpha_peak_front } else { alpha_peak_rear };
        let sx_n = slip_ratio / PEAK_SLIP_RATIO;
        let sy_n = slip_angle / alpha_peak;
        let sigma = (sx_n * sx_n + sy_n * sy_n).sqrt();
        let env = brush_tyre_envelope(sigma, w.slide_ratio);
        if tells {
            wd.peak.over = wd.peak.over.max(sigma);
        }
        // Above peak slip (`sigma > 1`), 4-wheel vehicle tyres drop progressively toward `w.slide_ratio`
        // for realistic drift breakaway and locked-wheel braking. Upright single-track two-wheelers
        // (`upright > 0`) keep flat toroidal-tyre grip across full-lock lean angles so narrow front-heavy
        // scooters cannot snap-spin under counter-steer assist.
        let breakaway_scale = if live.upright == 0.0 && sigma > 1.0 { env } else { 1.0 };

        // A locked braking wheel (`slip_ratio << -0.35` with ABS off) slides along its travel vector and
        // loses directional steering authority compared to an ABS-modulated wheel rolling near peak slip.
        let lock_lat_loss = if !veh.abs_enabled && slip_ratio < -0.35 && w.along.abs() > ABS_MIN_SPEED {
            let lock_t = ((-slip_ratio - 0.35) / 0.65).clamp(0.0, 1.0);
            1.0 - 0.72 * lock_t
        } else {
            1.0
        };

        let impact_lat_mul = if live.upright == 0.0 && veh.impact_slip_loss > 0.0 {
            1.0 - 0.50 * veh.impact_slip_loss
        } else {
            1.0
        };
        w.long_cap = long_cap_peak * breakaway_scale;
        w.lat_cap = lat_cap_peak * breakaway_scale * lock_lat_loss * impact_lat_mul;
        w.lat_curve_cap = w.lat_cap;

        // Coupled longitudinal tyre impulse demand:
        // - From rim-vs-road slip velocity `(v_w - v_x) * m_coupled`
        // - Plus caliper clamp reserve when brakes hold the wheel locked/at standstill
        // - Plus passive chassis aero/overspeed/offroad drag applied cleanly without reversing travel.
        let j_from_spin = (v_w - w.along) * m_coupled;
        let j_caliper = if w.caliper_clamped && w.along.abs() > 1e-6 {
            let stop_need = w.along.abs() * on_share;
            let extra = caliper_reserve_j.min((stop_need - j_from_spin.abs()).max(0.0));
            -w.along.signum() * extra
        } else {
            0.0
        };
        let raw_long = j_from_spin + j_caliper;
        // Clamp braking/passive opposition so it never reverses `p_pred` in one step.
        let want_long = if w.drive_force * raw_long <= 0.0 && raw_long * p_pred < 0.0 {
            let cap_stop = p_pred.abs();
            raw_long.clamp(-cap_stop, cap_stop)
        } else {
            raw_long
        };
        let chassis_drag = j_chassis_drag.min((p_pred.abs() - want_long.abs()).max(0.0));
        w.chassis_drag_j = if p_pred > 0.0 {
            -chassis_drag
        } else if p_pred < 0.0 {
            chassis_drag
        } else {
            0.0
        };
        w.want_long = want_long;
        w.braking_mode = want_long * w.along < 0.0;
    }
    jet
}
