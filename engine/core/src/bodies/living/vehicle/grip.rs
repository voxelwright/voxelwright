//! Simultaneous friction ellipse solve and equal-and-opposite wheel reaction.
use super::super::GRIPS;
use super::*;

pub(super) fn solve(
    live: &mut Live,
    veh: &mut VehicleState,
    b: &mut Body,
    wheels: &[WheelPatch],
    step: &Step,
    load: &Load,
    power: &Power,
    drive: &Drive,
) {
    let n_wheels = wheels.len();
    let Step { h, n, tells, .. } = *step;
    let Load { share, weight, .. } = *load;
    let Power { in_burnout, .. } = *power;
    let Drive { rev_limit_speed, .. } = *drive;
    // Simultaneous Jacobi combined-slip friction ellipse solve (`GRIPS` rounds, Rule 14 order-independent).
    let mut lat_mass = [share; MAX_FEET];
    let mut cross_r = [[0.0f32; 3]; MAX_FEET];
    let mut inv_i_cr = [[0.0f32; 3]; MAX_FEET];
    for i in 0..n_wheels {
        cross_r[i] = cross(wheels[i].at_lat, wheels[i].across);
        inv_i_cr[i] = b.turn_resist(cross_r[i]);
    }
    for i in 0..n_wheels {
        let mut row_sum = 0.0f32;
        for j in 0..n_wheels {
            let g_ij = b.inv_mass * dot(wheels[i].across, wheels[j].across) + dot(cross_r[i], inv_i_cr[j]);
            row_sum += g_ij.abs();
        }
        lat_mass[i] = lateral_effective_mass(share, row_sum, live.upright);
    }

    let mut pushed_long = [0.0f32; MAX_FEET];
    let mut gripped = [0.0f32; MAX_FEET];
    let mut d_long = [0.0f32; MAX_FEET];
    let mut d_lat = [0.0f32; MAX_FEET];
    for _ in 0..GRIPS {
        for i in 0..n_wheels {
            let w = &wheels[i];
            let t_lat = (gripped[i] - dot(b.speed_at(w.at_lat), w.across) * lat_mass[i])
                .clamp(-w.lat_curve_cap, w.lat_curve_cap);
            let (new_long, new_lat) =
                project_friction_ellipse(w.want_long, t_lat, w.long_cap, w.lat_cap, w.braking_mode);
            d_long[i] = new_long - pushed_long[i];
            d_lat[i] = new_lat - gripped[i];
        }
        for i in 0..n_wheels {
            let w = &wheels[i];
            if d_long[i] != 0.0 {
                kick(b, w.at_long, scale(w.wheel, d_long[i]));
                pushed_long[i] += d_long[i];
            }
            if d_lat[i] != 0.0 {
                kick(b, w.at_lat, scale(w.across, d_lat[i]));
                gripped[i] += d_lat[i];
            }
        }
    }

    // Newton's 3rd law wheel angular velocity reaction + visual `foot.spun` integration.
    for i in 0..n_wheels {
        let w = &wheels[i];
        let foot = &mut live.feet[w.foot_idx as usize];
        let wd = &mut veh.wheels[w.foot_idx as usize];
        let v_x_new = dot(b.speed_at(w.at_long), w.wheel);
        let v_y_new = dot(b.speed_at(w.at_lat), w.across);
        let omega_lim = rev_limit_speed / w.radius;

        let omega_new = if in_burnout {
            w.omega_free
        } else if w.caliper_clamped && w.caliper_force * h >= pushed_long[i].abs() * 0.98 {
            // Caliper torque holds the wheel locked at zero spin (standstill hold or locked brake).
            0.0
        } else {
            let candidate = w.omega_free - (pushed_long[i] * w.radius) / w.inertia;
            // In non-saturated adhesion, prevent small multi-wheel cross-coupling overshoot across `v_x_new / r`.
            let saturated = (w.want_long - pushed_long[i]).abs() > 1e-2 * w.long_cap.max(1.0);
            if !saturated && w.caliper_force == 0.0 && w.drive_force.abs() < 1e-3 {
                v_x_new / w.radius
            } else {
                candidate.clamp(-omega_lim, omega_lim)
            }
        };
        wd.omega = omega_new;
        wd.last_vx = v_x_new;

        // Update telemetry slip ratio & slip angle from post-solve wheel & chassis state.
        let v_w_new = omega_new * w.radius;
        let active = w.drive_force.abs() > 1e-2 || w.brake_force > 1e-2;
        let v_denom_x =
            v_x_new.abs().max(v_w_new.abs()).max(if active { MIN_ACTIVE_LONG_DENOM } else { MIN_PASSIVE_LONG_DENOM });
        wd.slip_ratio = ((v_w_new - v_x_new) / v_denom_x).clamp(-2.0, 2.0);
        wd.slip_angle = (-v_y_new).atan2(v_x_new.abs().max(MIN_LAT_DENOM));
        wd.load = w.press * n / weight;
        if tells {
            wd.note((v_w_new - v_x_new).hypot(v_y_new));
        }
        foot.spun += omega_new * w.radius * h;
        wd.wobble_phase = (wd.wobble_phase + omega_new * h).rem_euclid(std::f32::consts::TAU);

        // Tire shredding: sustained fast driving on a flat tire (`<= 0.05` pressure above ~30 km/h) shreds rubber off the rim (#2168).
        let fi = w.foot_idx as usize;
        if fi < 4 && !veh.tire_shredded(fi) && veh.tire_pressure[fi] <= TIRE_FLAT_PRESSURE {
            let roll_speed = v_x_new.abs().max(v_w_new.abs());
            if roll_speed >= TIRE_SHRED_MIN_SPEED {
                veh.tire_flat_dist[fi] += roll_speed.min(TIRE_SHRED_RATE_CAP) * h;
                if veh.tire_flat_dist[fi] >= TIRE_SHRED_DIST_CELLS {
                    veh.tire_shredded |= 1u8 << fi;
                    veh.tire_punctured |= 1u8 << fi;
                    veh.tire_pressure[fi] = 0.0;
                }
            }
        }
    }

    #[cfg(test)]
    {
        let mut max_e = 0.0f32;
        for i in 0..n_wheels {
            let w = &wheels[i];
            let nx = if w.long_cap > 1e-9 { pushed_long[i] / w.long_cap } else { 0.0 };
            let ny = if w.lat_cap > 1e-9 { gripped[i] / w.lat_cap } else { 0.0 };
            max_e = max_e.max((nx * nx + ny * ny).sqrt());
        }
        veh.last_max_ellipse = max_e;
    }
}
