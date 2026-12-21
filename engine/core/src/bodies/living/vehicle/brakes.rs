//! Rolling resistance, engine braking, service ABS, handbrake and free rotor speed.
use super::super::surface::surface_extra_rr;
use super::super::{DEMAND_THROTTLE, HOLD_RELEASE, HOLD_SPEED};
use super::*;

/// Values shared by all rotors for this pass. Wheel spin and the ABS flags remain live.
pub(super) struct Brakes<'a> {
    pub step: &'a Step,
    pub drive: &'a Drive,
    pub share: f32,
    pub on_share: f32,
    pub pull_speed_scale: f32,
    pub dv_drive_flat: f32,
    pub eng_max: f32,
    pub surface_grip: f32,
    pub wheel_health: &'a [f32; 4],
    pub abs_enabled: bool,
}

pub(super) struct Torque {
    pub p_pred: f32,
    pub j_chassis_drag: f32,
    pub caliper_reserve_j: f32,
    pub l_drive: f32,
    pub j_brake: f32,
    pub hb_lock_j: f32,
}

/// Balance torques before the tyre pushes back on the rotor.
pub(super) fn free_spin(
    live: &Live,
    brakes: &Brakes<'_>,
    abs_active: &mut bool,
    w: &mut WheelPatch,
    wd: &mut WheelDyn,
    rotor_comp: f32,
) -> Torque {
    let Brakes {
        step,
        drive,
        share,
        on_share,
        pull_speed_scale,
        dv_drive_flat,
        eng_max,
        surface_grip,
        wheel_health,
        abs_enabled,
    } = *brakes;
    let Step { flat, h, go, n, handbrake, .. } = *step;
    let Drive { top_dir_fwd, has_split_axles, steer_cnt, rear_cnt, rev_limit_speed, .. } = *drive;
    let v_abs = w.along.abs();
    let v_pred = w.along + dv_drive_flat * dot(w.wheel, flat);
    let p_pred = v_pred * on_share;
    let v_pred_abs = v_pred.abs();

    // 1. Rolling resistance + rough/curb/offroad drag + deflated/shredded tire drag + water displacement + damaged front alignment drag.
    let extra_rr = if surface_grip > 0.0 { 0.0 } else { surface_extra_rr(w.surf_class) };
    let j_rr = (ROLL_RESIST + extra_rr + w.tire_extra_rr + w.water_drag) * w.press * h;
    let j_dmg_drag = if w.steers && (w.foot_idx as usize) < 4 {
        let dmg = (1.0 - wheel_health[w.foot_idx as usize]).clamp(0.0, 1.0);
        dmg * 0.22 * w.press * h * pull_speed_scale
    } else {
        0.0
    };
    let j_offroad = if w.base < 0.72 { v_abs * 0.06 * (1.0 - w.base) * share * h } else { 0.0 };

    // 2. Aerodynamic drag + quadratic overspeed bleed above `top`.
    let j_aero = AERO_DRAG * v_abs * v_abs * share * h;
    let over_top = if w.along >= 0.0 { top_dir_fwd } else { live.top * 0.35 };
    let j_over = if v_abs > over_top {
        let a_over = 0.25 * (v_abs * v_abs - over_top * over_top) / over_top.max(1.0);
        (a_over * share * h - j_rr - j_aero).max(0.0).min((v_abs - over_top) * share)
    } else {
        0.0
    };

    // 3. Closed-throttle engine braking (overrun, independent of `power`, scaled down by `heavy`).
    let u_same = if v_pred * go > 0.0 { go.abs() } else { 0.0 };
    let top_dir = if v_pred >= 0.0 { top_dir_fwd } else { live.top * 0.35 };
    let v_demand = top_dir * (u_same * (1.0 + DEMAND_THROTTLE) / (u_same + DEMAND_THROTTLE));
    let overrun = (v_pred_abs - v_demand).max(0.0);
    let h2 = HOLD_SPEED * HOLD_SPEED;
    let h4 = h2 * h2;
    let o2 = overrun * overrun;
    let o4 = o2 * o2;
    let closed = (1.0 - u_same).clamp(0.0, 1.0);
    let j_eng = eng_max * closed * (o4 / (o4 + h4)) * share * h;

    // 4. Standstill / hill-start auto-hold brake (cancels slope creep smoothly up to `w.base_most`).
    let u_cmd = if p_pred > 0.0 {
        go.max(0.0)
    } else if p_pred < 0.0 {
        (-go).max(0.0)
    } else {
        0.0
    };
    let rel_r = u_cmd / HOLD_RELEASE;
    let v2 = v_pred_abs * v_pred_abs;
    let v4 = v2 * v2;
    let j_hold = w.base_most * (h4 / (v4 + h4)) / (1.0 + rel_r * rel_r * rel_r);

    let j_passive_wheel = j_rr + j_dmg_drag + j_eng + j_hold;
    let j_chassis_drag = j_aero + j_over + j_offroad;

    // 5. Service brake (with 62/38 front/rear brake bias and real ABS target-slip modulation)
    //    + rear handbrake (bypasses ABS for drifting unless stronger service braking is active).
    let brake_bias =
        if has_split_axles { if w.steers { 0.62 * n / steer_cnt } else { 0.38 * n / rear_cnt } } else { 1.0 };
    let raw_svc = if v_pred * go < 0.0 {
        go.abs() * (live.power * 2.5).max(live.grip * w.surf * G * 1.65) * share * brake_bias * h
    } else {
        0.0
    };
    let svc = if raw_svc > 0.0 && abs_enabled && w.along.abs() > ABS_MIN_SPEED {
        // Exact coupled ABS solution so `pushed_long == w.base_most` AND `omega_new` stays in the ~8% peak-slip window.
        let omega_target_abs = w.along.abs() * (1.0 - 0.80 * PEAK_SLIP_RATIO) / w.radius;
        let l_abs_total =
            (w.base_most * rotor_comp * w.radius + (wd.omega.abs() - omega_target_abs) * w.inertia).max(0.0);
        let j_abs_svc = (l_abs_total / (rotor_comp * w.radius) - j_passive_wheel).max(0.0);
        if raw_svc > j_abs_svc {
            wd.abs_active = true;
            *abs_active = true;
            j_abs_svc
        } else {
            raw_svc
        }
    } else {
        raw_svc
    };

    let hb = if !w.steers && handbrake > 0.0 {
        let drift_t = (go.max(0.0) / 0.25).min(1.0);
        let drift_coef = if w.drives { 0.14 } else { 0.16 };
        let hb_coef = 0.65 + (drift_coef - 0.65) * drift_t;
        live.grip * w.surf * G * hb_coef * share * h * handbrake
    } else {
        0.0
    };
    let service_governs = raw_svc > 0.0 && raw_svc >= hb;
    let j_brake = if service_governs { svc } else { svc.max(hb) };

    // Exact wheel-spin update (semi-implicit with coupled reduced mass `m_coupled`):
    // Drive torque accelerates `omega`, brake/hold/overrun torque decelerates `omega` without reversing it.
    let l_drive = w.drive_force * rotor_comp * h * w.radius;
    let brake_total_j = j_brake + j_passive_wheel;
    // Rear handbrake locks/high-slips the rear rotor for drifting when not overridden by stronger service ABS.
    let hb_lock_j = if !w.steers && handbrake > 0.05 && w.along.abs() > 15.0 && !service_governs {
        w.base_most * 1.45 * handbrake
    } else {
        0.0
    };
    let l_brake_mag = (brake_total_j.max(hb_lock_j) * rotor_comp) * w.radius;

    let omega_drv = wd.omega + l_drive / w.inertia;
    let (omega_free, caliper_clamped, caliper_reserve_j) = if omega_drv.abs() > 1e-4 {
        let d_brk = l_brake_mag / w.inertia;
        if d_brk >= omega_drv.abs() {
            let unused_l = l_brake_mag - omega_drv.abs() * w.inertia;
            (0.0, true, unused_l / (w.radius * rotor_comp))
        } else {
            (omega_drv - omega_drv.signum() * d_brk, false, 0.0)
        }
    } else if l_brake_mag > 0.0 {
        (0.0, true, l_brake_mag / (w.radius * rotor_comp))
    } else {
        (0.0, false, 0.0)
    };
    let omega_lim = rev_limit_speed / w.radius;
    let omega_free = omega_free.clamp(-omega_lim, omega_lim);
    w.omega_free = omega_free;
    w.caliper_clamped = caliper_clamped;
    w.brake_force = brake_total_j / h;
    w.caliper_force = (j_brake + j_hold) / h;
    Torque { p_pred, j_chassis_drag, caliper_reserve_j, l_drive, j_brake, hb_lock_j }
}
