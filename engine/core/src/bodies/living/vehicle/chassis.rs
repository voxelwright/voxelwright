//! Chassis drag and thrust, stability, rollover recovery, upright and flight modes.
use super::super::flyer::{step_flight_lift, step_upright_attitude};
use super::*;

pub(super) fn apply_drag_and_thrust(
    live: &Live,
    veh: &VehicleState,
    b: &mut Body,
    wheels: &[WheelPatch],
    step: &Step,
    load: &Load,
    steering: &Steering,
    jet: f32,
) {
    let Step { flat, flies, rolls, mass, n, h, .. } = *step;
    let Load { weight, .. } = *load;
    let Steering { pull_speed_scale, .. } = *steering;
    // Apply chassis aerodynamic / overspeed / offroad drag (along chassis heading) + arcade nitro jet.
    if jet > 0.0 {
        kick(b, [0.0; 3], scale(flat, jet));
    }
    for w in wheels {
        if w.chassis_drag_j != 0.0 {
            kick(b, [0.0; 3], scale(flat, w.chassis_drag_j));
        }
    }

    // One-sided hub scrape drag on detached front steering corners (#584).
    if !flies && rolls.abs() > 2.0 && live.grip > 0.0 {
        let drag_dir = scale(flat, -rolls.signum());
        let max_scrape = mass * rolls.abs() * 0.06;
        for (i, f) in live.feet.iter().enumerate().take(4) {
            if !f.steers || !veh.wheel_detached(i) {
                continue;
            }
            let r_hub = turn(b.rot, sub(f.at, b.com));
            let scrape_at = [r_hub[0], 0.0, r_hub[2]];
            let scrape_j = (0.16 * (weight / n) * h * pull_speed_scale * live.grip.min(1.5)).min(max_scrape);
            if scrape_j > 0.0 {
                kick(b, scrape_at, scale(drag_dir, scrape_j));
            }
        }
    }
}

pub(super) fn stabilize(
    live: &Live,
    veh: &mut VehicleState,
    b: &mut Body,
    step: &Step,
    steering: &Steering,
    surf: f32,
    yaw_budget: f32,
) {
    let Step { flat, right, told, sport, handbrake, h, turning, heavy, flies, go, mass, .. } = *step;
    let Steering { recent_hit, by_hand, slides, rear_slip, .. } = *steering;
    // Bounded driving assists & rollover recovery for actively driven (`told`) vehicles (#307 boxes 14 & 15).
    let new_rolls = dot(b.vel, flat);
    let body_up = turn(b.rot, [0.0, 1.0, 0.0]);
    if live.on >= 2 && body_up[1] > 0.85 {
        if told && !recent_hit {
            let slip_now = if new_rolls > 15.0 { dot(b.vel, right).atan2(new_rolls) } else { 0.0 };
            let slip_allow = 0.45 + (1.0 - surf).max(0.0) * 0.35 + 0.08 * sport;
            let inv_i_yy = dot(body_up, b.turn_resist(body_up));
            let i_yy = if inv_i_yy > 1e-8 { 1.0 / inv_i_yy } else { 0.0 };
            if i_yy > 0.0 && yaw_budget > 0.0 {
                let spin_y = dot(b.spin, body_up);
                let dw = if handbrake > 0.1 && veh.steer_now.abs() > 0.1 && new_rolls > 25.0 {
                    let over = slip_now.abs();
                    let hold = (1.0 - ((over - slip_allow) / 0.42).clamp(0.0, 1.0)) * handbrake;
                    let want_yaw = -veh.steer_now
                        * (1.1 + (new_rolls / live.top.max(1.0)).min(1.0) * 0.95)
                        * (1.0 + (1.0 - surf).max(0.0) * 0.35)
                        * hold;
                    // A slide held by hand is turned by its tyres alone.
                    if by_hand { 0.0 } else { (want_yaw - spin_y) * (h * 4.2).min(1.0) }
                } else if handbrake < 0.05
                    && (turning == 0.0 || slides > 0.0 && turning * rear_slip > 0.0 && spin_y * rear_slip > 0.0)
                {
                    // With the wheel let go. Opposite lock in a slide asks for no less, until the car stops turning into it.
                    let settle = (2.6 + 1.4 * heavy - 0.4 * sport).max(1.5);
                    -spin_y * (settle * h).min(1.0) * if turning == 0.0 { 1.0 } else { slides }
                } else {
                    0.0
                };
                if dw != 0.0 {
                    let j_yaw = (dw * i_yy).clamp(-yaw_budget, yaw_budget);
                    b.spin = add(b.spin, b.turn_resist(scale(body_up, j_yaw)));
                }
            }
        }
        veh.overturned = 0.0;
    } else if live.on == 0
        && !flies
        && body_up[1] < 0.45
        && dot(b.vel, b.vel) < 35.0 * 35.0
        && (b.apart < 0.15 || (veh.overturned >= 0.35 && b.apart < 0.45))
        && live.impact_cool <= 0.0
        && dot(b.spin, b.spin) <= 6.5 * 6.5
    {
        let settled = dot(b.vel, b.vel) < 20.0 * 20.0 && dot(b.spin, b.spin) < 2.25;
        if veh.overturned >= 0.35 || settled {
            veh.overturned += h;
        } else {
            veh.overturned = 0.0;
        }
        if told && veh.overturned >= 0.35 && (turning.abs() > 0.1 || (go.abs() > 0.1 && veh.overturned > 1.2)) {
            let side_up = dot(body_up, right);
            let dir = if side_up.abs() > 0.25 {
                if side_up >= 0.0 { -1.0 } else { 1.0 }
            } else if turning.abs() > 0.1 {
                turning.signum()
            } else if side_up >= 0.0 {
                -1.0
            } else {
                1.0
            };
            let inv_i_roll = dot(flat, b.turn_resist(flat));
            if inv_i_roll > 1e-8 {
                let i_roll = 1.0 / inv_i_roll;
                let blend = (h * 10.0).min(1.0);
                let dw_roll = (dir * 5.2 - dot(b.spin, flat)) * blend;
                let j_roll = (dw_roll * i_roll).clamp(-i_roll * 0.8, i_roll * 0.8);
                b.spin = add(b.spin, b.turn_resist(scale(flat, j_roll)));
            }
            if body_up[1] < 0.15 && b.vel[1] < 10.0 {
                let j_up = (16.0 - b.vel[1]).max(0.0) * mass;
                kick(b, [0.0; 3], [0.0, j_up, 0.0]);
            }
        }
    } else if live.on == 0 {
        veh.overturned = 0.0;
        if told && !recent_hit {
            let damp = (1.0 - 1.4 * h).max(0.0);
            b.spin[0] *= damp;
            b.spin[2] *= damp;
        }
    } else {
        veh.overturned = 0.0;
    }
}

pub(super) fn upright_and_flight(
    live: &mut Live,
    veh: &mut VehicleState,
    b: &mut Body,
    ground: &mut Ground,
    o: Origin,
    step: &Step,
) {
    let Step { rise, flat, right, front, h, go, turning, side, .. } = *step;
    let RoadPlane { road_grade, road_cross, .. } = step.road;
    // Optional flight mode (for flying cars) + upright two-wheeler stabilization + jump.
    let touching = live.on > 0 || b.apart < 0.05;
    if let Some(fl) = veh.flight.as_mut() {
        if fl.can_fly() {
            if fl.hover > 0.0 || rise > 0.0 {
                fl.aloft = true;
            } else if rise < 0.0 && touching {
                fl.aloft = false;
            }
        }
    }
    let aloft_now = veh.flight.is_some_and(|fl| fl.can_fly() && fl.aloft);
    let rolling_barrel = veh.flight.is_some_and(|fl| fl.rolling > 0.0);

    if live.upright > 0.0 {
        if !aloft_now && !rolling_barrel {
            live.heading = flat[2].atan2(flat[0]);
            let want_up = if live.on >= 1 {
                unit(add([0.0, 1.0, 0.0], add(scale(flat, -road_grade), scale(right, -road_cross))))
            } else {
                [0.0, 1.0, 0.0]
            };
            let body_up = turn(b.rot, [0.0, 1.0, 0.0]);
            let k = (live.upright * h).min(1.0);
            if live.on >= 1 {
                let body_right = cross(front, body_up);
                let roll_angle = dot(want_up, body_right).atan2(dot(want_up, body_up));
                let want_roll = (roll_angle * 10.0).clamp(-12.0, 12.0);
                let spin_roll = dot(b.spin, front);
                let new_roll = spin_roll + (want_roll - spin_roll) * k;

                const PITCH_FREE: f32 = 0.42;
                let pitch_angle = (-dot(want_up, front)).atan2(dot(want_up, body_up));
                let spin_pitch = dot(b.spin, body_right);
                let new_pitch = if pitch_angle.abs() > PITCH_FREE {
                    let excess = pitch_angle - pitch_angle.signum() * PITCH_FREE;
                    let want_pitch = (excess * 10.0).clamp(-12.0, 12.0);
                    spin_pitch + (want_pitch - spin_pitch) * k
                } else {
                    spin_pitch
                };

                let spin_yaw = dot(b.spin, body_up);
                b.spin = add(add(scale(front, new_roll), scale(body_up, spin_yaw)), scale(body_right, new_pitch));
            } else {
                let axis = cross(body_up, want_up);
                let sin_t = dot(axis, axis).sqrt();
                let cos_t = dot(body_up, want_up);
                let tilt_angle = if sin_t > 1e-5 {
                    sin_t.atan2(cos_t)
                } else if cos_t < 0.0 {
                    std::f32::consts::PI
                } else {
                    0.0
                };
                let tilt_err = if sin_t > 1e-5 {
                    scale(axis, tilt_angle / sin_t)
                } else if cos_t < 0.0 {
                    scale(flat, tilt_angle)
                } else {
                    [0.0; 3]
                };
                let mut want_tilt = scale(tilt_err, 10.0);
                let fast = dot(want_tilt, want_tilt).sqrt();
                if fast > 12.0 {
                    want_tilt = scale(want_tilt, 12.0 / fast);
                }
                let spin_yaw = scale(want_up, dot(b.spin, want_up));
                let spin_tilt = sub(b.spin, spin_yaw);
                b.spin = add(spin_yaw, add(spin_tilt, scale(sub(want_tilt, spin_tilt), k)));
            }
        } else {
            step_upright_attitude(
                b,
                live.front,
                live.upright,
                live.turns,
                live.steer,
                !live.feet.is_empty(),
                &mut live.heading,
                flat,
                go,
                turning,
                veh.flight.as_mut(),
                h,
            );
        }
    }

    if let Some(fl) = veh.flight.as_mut() {
        step_flight_lift(fl, b, ground, o, None, live.heading, live.power, live.top, go, side, rise, touching, h);
    }
    if live.fall != 1.0 && !aloft_now {
        b.vel[1] += G * h * (1.0 - live.fall);
    }
    if live.hop {
        live.hop = false;
        if live.jump > 0.0 && touching && !aloft_now {
            b.vel[1] = b.vel[1].max(0.0) + live.jump;
        }
    }
}
