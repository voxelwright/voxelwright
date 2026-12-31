//! Lane pilot, damaged-wheel pull, steering rack and rear-slip assists.
use super::*;

/// A slide the driver holds (#2017): the rear slip angle (radians) the front wheels let it reach with the wheel centred
/// and at full lock (a heavy car goes wider), how far and to what wheel angle they catch what goes past it, and how many
/// times over the throttle takes rear grip while it lasts.
const SLIDE_LEAST: f32 = 0.22;
const SLIDE_MOST: f32 = 0.36;
const SLIDE_CATCH: f32 = 1.3;
const SLIDE_RACK: f32 = 1.1;
pub(super) const SLIDE_CUT: f32 = 2.2;

/// How far over the wheel is held, and how much throttle given, for a driver to be steering off a wall, and how fast such a
/// car may go along it (cells a second): faster, its tyres turn it.
const OFF_WHEEL: f32 = 0.3;
const OFF_GO: f32 = 0.2;
const OFF_SPEED: f32 = 45.0;
/// How fast it is brought round at full lock (radians a second), and how soon it gets to that (a second squared).
const OFF_SPIN: f32 = 2.2;
const OFF_GATHERS: f32 = 26.0;
/// How long after its nose last pressed on a wall it is still at it (seconds).
const NOSED: f32 = 0.35;

impl VehicleState {
    /// Its nose was pressed on a wall in this step: `n` is the way out of that, level.
    pub(crate) fn nose_on(&mut self, n: V) {
        (self.nosed, self.nosed_for) = (n, NOSED);
    }
}

/// Brings the nose round for a driver who holds the throttle and steers with it against a wall (#2590). A car met a wall at
/// 60 degrees with one corner and swung square to it; its nose then lay flat on the wall, and the thrust that pressed it
/// there held it straighter than the front tyres could push it aside. It stood there until it was put in reverse. This is
/// help and no tyre: it gives up what presses on the wall for turning, and is over once the car goes along it.
pub(super) fn steer_off(live: &Live, veh: &mut VehicleState, b: &mut Body, step: &Step) {
    veh.nosed_for = (veh.nosed_for - step.h).max(0.0);
    let by_hand = step.told && !step.flies && !step.stalled && veh.pilot_steer.is_none() && live.upright == 0.0;
    let (n, go, wheel) = (veh.nosed, step.go, step.turning);
    if veh.nosed_for <= 0.0 || !by_hand || live.on < 2 || go < OFF_GO || wheel.abs() < OFF_WHEEL || step.handbrake > 0.0 {
        return;
    }
    let along = b.vel[0] * n[2] - b.vel[2] * n[0];
    // Its nose has come round, or it goes already.
    if dot(step.flat, n) > -0.25 || along.abs() > OFF_SPEED {
        return;
    }
    let into = dot(b.vel, n).min(0.0);
    b.vel = sub(b.vel, scale(n, into));
    let (want, most) = (-wheel * OFF_SPIN, OFF_GATHERS * step.h);
    if (want - b.spin[1]) * want > 0.0 {
        b.spin[1] += (want - b.spin[1]).clamp(-most, most);
    }
}

/// Runs the autonomous lane pilot for a rolling vehicle if attached (#712).
pub(super) fn fly_pilot(live: &mut Live, veh: &mut VehicleState, b: &Body, o: Origin, h: f32) {
    veh.pilot_steer = None;
    let Some(pilot) = veh.pilot.as_mut() else { return };
    let front = turn(b.rot, FRONTS[live.front as usize]);
    let flat = if front[0] * front[0] + front[2] * front[2] > 1e-3 {
        unit([front[0], 0.0, front[2]])
    } else {
        [live.heading.cos(), 0.0, live.heading.sin()]
    };
    let (sum, n) = live
        .feet
        .iter()
        .filter(|f| f.steers)
        .fold((0.0f32, 0.0f32), |(s, c), f| (s + dot(sub(f.at, b.com), FRONTS[live.front as usize]), c + 1.0));
    let ahead = if n > 0.0 { sum / n } else { 0.5 * veh.wheelbase };
    let at = o.world(add(b.pos, scale(flat, ahead)));
    let (wheel, go) = pilot.fly([at[0], at[2]], [b.vel[0], b.vel[2]], -b.spin[1], veh.wheelbase.max(1.0), h);
    veh.pilot_steer = Some(wheel);
    (live.go, live.turn, live.rise) = (go, (wheel / live.steer.max(1e-3)).clamp(-1.0, 1.0), 0.0);
    live.heard = 0.0;
}

pub(super) fn steer(live: &Live, veh: &mut VehicleState, b: &Body, step: &Step) -> Steering {
    let Step { h, flies, rolls, lat_vel, heavy, sport, handbrake, turning, go, told, .. } = *step;
    let local_fwd = FRONTS[live.front as usize];
    let local_right = [-local_fwd[2], 0.0, local_fwd[0]];

    // Damaged/detached or deflated/shredded front steering wheel alignment pull + speed-coupled shimmy (#584, #2168).
    let mut front_pull_asym = 0.0f32;
    let mut front_wobble = 0.0f32;
    let mut front_severe = false;
    if !flies {
        for (i, f) in live.feet.iter().enumerate().take(4) {
            if !f.steers {
                continue;
            }
            let lat = dot(sub(f.at, b.com), local_right);
            let side_sign = if lat > 0.25 {
                1.0
            } else if lat < -0.25 {
                -1.0
            } else {
                0.0
            };
            if side_sign == 0.0 {
                continue;
            }
            let shredded = veh.tire_shredded(i);
            let detached = veh.wheel_detached(i);
            let deflate = if shredded { 1.0 } else { (1.0 - veh.tire_pressure[i]).clamp(0.0, 1.0) };
            let flat_pull = if shredded { 1.05 } else { deflate * 0.88 };
            if shredded || detached {
                front_severe = true;
            }
            let dmg = if detached { 1.0 } else { (1.0 - veh.wheel_health[i]).clamp(0.0, 1.0).max(flat_pull) };
            front_pull_asym += side_sign * dmg;
            if !detached && deflate > 0.05 {
                let amp = if shredded { 1.0 } else { deflate };
                front_wobble += side_sign * amp * flat_wobble_wave(veh.wheels[i].wobble_phase);
            }
        }
        front_pull_asym = front_pull_asym.clamp(-1.05, 1.05);
        front_wobble = front_wobble.clamp(-1.0, 1.0);
    }
    let pull_speed_scale = (rolls.abs() / 35.0).clamp(0.0, 1.0);
    // Bound steering pull + wobble to a share of the speed-limited steering authority so opposite lock
    // always retains positive control at highway speeds (50-120 km/h) while keeping strong hands-off pull.
    let steer_pull_for = |avail_steer: f32| -> f32 {
        let avail = avail_steer.abs();
        let base_cap = (avail * if front_severe { 0.46 } else { 0.36 }).min(0.14);
        let wobble_cap = (avail * 0.12).min(0.035);
        let base = (front_pull_asym * 0.14 * pull_speed_scale).clamp(-base_cap, base_cap);
        let wobble = (front_wobble * 0.035 * pull_speed_scale).clamp(-wobble_cap, wobble_cap);
        (base + wobble).clamp(-avail * 0.58, avail * 0.58)
    };

    let (rear_sum, rear_n) = live
        .feet
        .iter()
        .enumerate()
        .filter(|&(idx, f)| !veh.wheel_detached(idx) && !f.steers)
        .fold((0.0f32, 0.0f32), |(s, c), (_, f)| (s + dot(sub(f.at, b.com), local_fwd), c + 1.0));
    let rear_along = if rear_n > 0.0 { rear_sum / rear_n } else { -0.5 * veh.wheelbase };
    let rear_lat = lat_vel - b.spin[1] * rear_along;
    let recent_hit = b.apart < 0.35 || b.touched > 0 || live.impact_cool > 0.0;
    let assisted = live.upright == 0.0 && !flies && veh.tc_enabled && veh.pilot_steer.is_none();
    let by_hand = assisted && veh.slides;
    // A car well round still goes as fast, though little of it is along its nose.
    let pace = crate::math::fast_hypot(rolls, lat_vel);
    let rear_slip =
        if rolls > 20.0 || by_hand && rolls > 0.0 && pace > 20.0 { rear_lat.atan2(rolls.max(15.0)) } else { 0.0 };

    // Let a handbrake tap start a powered slide without making normal throttle a drift command. It builds over 0.2 s.
    // How wide the slide may go before the front wheels hold it: as far as the driver steers into it.
    let lean = if veh.steer_now * rear_slip <= 0.0 { veh.steer_now.abs() } else { 0.0 };
    let wide = SLIDE_LEAST + (SLIDE_MOST + 0.20 * heavy + 0.05 * sport - SLIDE_LEAST) * lean;
    // How far this is a slide and not a corner: nothing in ordinary driving reaches 9 degrees at the rear.
    let slides = if by_hand { ((rear_slip.abs() - 0.15) / 0.07).clamp(0.0, 1.0) } else { 0.0 };
    veh.drift = if by_hand && !recent_hit {
        // A slide lives on what the driver does: steering the way it was begun, on the throttle, with the rear sliding.
        // Straightened up, lifted off or steered against it is over in a third of a second, and a blow ends it at once.
        // It has to begin with the handbrake: a corner taken after it is a corner.
        let moves = rolls > 0.0 && pace > 35.0 && live.on >= 2;
        let mut start = if moves { handbrake * (turning.abs() / 0.3).min(1.0) } else { 0.0 };
        if start > 0.0 && turning * veh.drift_way <= 0.0 {
            // The other way: what is held this way fades first, and then that one begins from nothing.
            if veh.drift > 0.0 { start = 0.0 } else { veh.drift_way = turning.signum() }
        }
        let asks = if turning * veh.drift_way > 0.0 {
            (turning.abs() / 0.3).min(1.0) * ((go - 0.1) / 0.3).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let keep = if moves { asks * ((rear_slip.abs() - 0.10) / 0.10).clamp(0.0, 1.0) } else { 0.0 };
        let want = start.max(veh.drift.min(keep));
        want.clamp(veh.drift - (3.0 - 2.5 * asks) * h, veh.drift + 5.0 * h)
    } else if assisted
        && !recent_hit
        && turning * veh.steer_now >= 0.0
        && turning.abs() > 0.1
        && go > 0.25
        && rolls > 35.0
        && live.on >= 2
    {
        (veh.drift - 0.5 * h).max(handbrake.min(veh.drift + 5.0 * h))
    } else {
        0.0
    };

    // The friction ellipse already trades thrust for cornering. Reserve the extra rear
    // grip cut for intentional slides. Preserve the existing unassisted and pilot paths.
    let mut power_slide = if assisted { veh.drift } else { 1.0 };

    // Progressive steering ramp, speed falloff, and rear-axle counter-steer assist.
    let steer_rad = {
        let rate = if turning == 0.0 {
            8.5 + 2.0 * sport - 1.0 * heavy
        } else if turning * veh.steer_now < 0.0 {
            12.5 + 2.5 * sport - 1.5 * heavy
        } else {
            (6.5 + 3.0 * sport - 1.6 * heavy).max(3.5)
        };
        veh.steer_now += (turning - veh.steer_now) * (rate * h).min(1.0);
        if turning == 0.0 && veh.steer_now.abs() < 1e-4 {
            veh.steer_now = 0.0;
        }
        // In a slide the wheels are turned for how fast the car goes, not for how little of it is ahead.
        let goes = rolls + (pace - rolls) * slides;
        let ratio = (goes.abs() / live.top.max(1.0)).min(1.5);
        let fall = 1.15 - 0.18 * sport + 0.15 * heavy;
        let curve = 1.0 / (1.0 + ratio * fall + ratio * ratio * 0.55);
        let speed_fade = ((goes - 20.0) / 25.0).clamp(0.0, 1.0);
        let hb_fade = 1.0 - ((handbrake - 0.5) / 0.3).clamp(0.0, 1.0);
        if let Some(wheel) = veh.pilot_steer {
            let wheel = wheel.clamp(-live.steer * 1.1, live.steer * 1.1);
            veh.steer_now = (wheel / (live.steer * curve).max(1e-3)).clamp(-1.0, 1.0);
            wheel
        } else if assisted && rolls > 0.0 {
            // Bicycle model: wheel angle ≈ wheelbase / radius, with radius = v² / (μg).
            // Keep 15% extra lock for turn-in. Use nominal dry grip so slick surfaces still push wide.
            let lock = live.steer * curve;
            let corner = (1.15 * veh.wheelbase * G * live.grip / (goes * goes).max(1.0)).min(lock);
            // Give steering back to the driver during a drift. Catch slides beyond 0.30..0.40 rad.
            power_slide *= if by_hand {
                ((wide - rear_slip.abs()) / 0.15).clamp(0.0, 1.0)
            } else {
                ((0.40 - rear_slip.abs()) / 0.10).clamp(0.0, 1.0)
            };
            let hb_fade =
                if by_hand { hb_fade.max(((rear_slip.abs() - wide) / 0.15).clamp(0.0, 1.0)) } else { hb_fade };
            let blend = hb_fade * (1.0 - power_slide);
            let angle = lock + (corner - lock) * blend;
            // Ignore uneven-road chatter on straights. At speed, even a small slip angle
            // can sustain a turn after release. Keep correcting while speed × yaw rate
            // implies real cornering, blending in from 0.25 g to 0.65 g.
            let slip_response = ((rear_slip.abs() - 0.015) / 0.025).clamp(0.0, 1.0);
            let corner_g = rolls * b.spin[1].abs() / G;
            let engagement = slip_response.max(((corner_g - 0.25) / 0.40).clamp(0.0, 1.0));
            // Steer slightly past the rear travel direction to unwind yaw, bounded
            // by rack travel and a 7 rad/s reversal rate.
            let catch_max = if by_hand { SLIDE_CATCH } else { 0.55 };
            let rack = if by_hand { SLIDE_RACK.max(live.steer * 1.1) } else { live.steer * 1.1 };
            let catch = if told && !recent_hit {
                (rear_slip * 1.25).clamp(-catch_max, catch_max) * engagement * speed_fade * blend
            } else {
                0.0
            };
            let asked = angle * veh.steer_now;
            let mut steered = asked + catch;
            // Opposite lock and the catch turn the same way. In a slide the larger is enough: added up they go past the
            // angle the front tyres grip best at.
            if slides > 0.0 && steered * catch > 0.0 {
                steered -= (steered.abs() - asked.abs().max(catch.abs())).max(0.0) * slides * catch.signum();
            }
            let target = (steered + steer_pull_for(angle)).clamp(-rack, rack);
            let slew = 7.0 * h;
            target.clamp(veh.steer_rad - slew, veh.steer_rad + slew)
        } else {
            let excess_slip = (rear_slip.abs() - 0.14).max(0.0);
            let assist = rear_slip.signum() * (excess_slip * 0.45).min(0.22) * speed_fade * hb_fade;
            let unassisted_avail = live.steer * curve;
            let target = (unassisted_avail * veh.steer_now + assist + steer_pull_for(unassisted_avail))
                .clamp(-live.steer * 1.1, live.steer * 1.1);
            // A car that goes round past side on gets here with its wheels still turned to catch it. They take their time.
            if by_hand && pace > 20.0 && (lat_vel.abs() > rolls.abs() || veh.steer_rad.abs() > live.steer * 1.1) {
                let slew = 7.0 * h;
                target.clamp(veh.steer_rad - slew, veh.steer_rad + slew)
            } else {
                target
            }
        }
    };
    veh.steer_rad = steer_rad;
    let (sin, cos) = steer_rad.sin_cos();

    Steering { local_fwd, local_right, sin, cos, pull_speed_scale, recent_hit, by_hand, rear_slip, slides, power_slide }
}
