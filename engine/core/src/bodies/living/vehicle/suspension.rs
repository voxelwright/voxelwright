//! Road plane from the previous contacts, anti-roll coupling and vertical impulses.
use super::*;

/// How fast the road climbs (cells/s) under a wheel that comes down on it at `at` going `v`, by the ground 24 cells on.
/// How hard a wheel lands is how fast it and the road meet: a car that comes down a hill as steep as it falls lands
/// softly, and the fall alone called it hard (#2017). Three looks for each wheel that lands: a road climbs in each third
/// of the way, and what climbs all in one is a wall, a barrier or an edge and says nothing of the road. Read as a hill, a
/// wall in front made a hard landing of a soft one.
pub(crate) fn road_climb(ground: &mut Ground, o: Origin, at: V, v: V) -> f32 {
    const AHEAD: f32 = 24.0;
    const HIGH: f32 = 16.0;
    // (A cell for where the steps of a hill fall, and one for a kerb.)
    const STEPS: f32 = 2.0;
    let speed = v[0].hypot(v[2]);
    if speed < 20.0 {
        return 0.0;
    }
    let (mut up, mut most) = (0.0f32, 0.0f32);
    for third in 1..=3 {
        let on = AHEAD * third as f32 / 3.0;
        let from = add(at, [v[0] / speed * on, HIGH, v[2] / speed * on]);
        let Some(far) = super::super::surface::ray(ground, o, from, [0.0, -1.0, 0.0], 2.0 * HIGH) else { return 0.0 };
        most = most.max((HIGH - far - up).abs());
        up = HIGH - far;
    }
    if most > up.abs() / 3.0 + STEPS { 0.0 } else { up / AHEAD * speed }
}

pub(super) fn road_plane(
    live: &Live,
    veh: &mut VehicleState,
    b: &Body,
    flat: V,
    right: V,
    attached_count: usize,
    h: f32,
) -> RoadPlane {
    // Fit 2D road plane y = road_grade * along + road_cross * across + c through grounded attached feet.
    let (share_on, road_grade, road_cross) = {
        let [k, a, r, y, aa, rr, ar, ay, ry] =
            live.feet.iter().enumerate().filter(|&(idx, f)| !veh.wheel_detached(idx) && f.road.is_finite()).fold(
                [0.0f32; 9],
                |[k, a, r, y, aa, rr, ar, ay, ry], (_, f)| {
                    let offset = turn(b.rot, sub(f.at, b.com));
                    let along = dot(offset, flat);
                    let across = dot(offset, right);
                    [
                        k + 1.0,
                        a + along,
                        r + across,
                        y + f.road,
                        aa + along * along,
                        rr + across * across,
                        ar + along * across,
                        ay + along * f.road,
                        ry + across * f.road,
                    ]
                },
            );
        let decay = (1.0 - 4.0 * h).max(0.0);
        if k > 0.0 {
            let sa = aa - a * a / k;
            let sr = rr - r * r / k;
            let sar = ar - a * r / k;
            let say = ay - a * y / k;
            let sry = ry - r * y / k;
            let det = sa * sr - sar * sar;
            let (rg, rc) = if det > 16.0 {
                ((say * sr - sry * sar) / det, (sry * sa - say * sar) / det)
            } else if sr < 4.0 && sa > 4.0 {
                (say / sa, veh.road_cross * decay)
            } else if sa < 4.0 && sr > 4.0 {
                (veh.road_grade * decay, sry / sr)
            } else {
                (veh.road_grade * decay, veh.road_cross * decay)
            };
            veh.road_grade = rg;
            veh.road_cross = rc;
            (k / attached_count.max(1) as f32, rg, rc)
        } else {
            veh.road_grade *= decay;
            veh.road_cross *= decay;
            (0.0, 0.0, 0.0)
        }
    };
    let slope_denom = 1.0 + road_grade * road_grade + road_cross * road_cross;
    RoadPlane { share_on, road_grade, road_cross, slope_denom }
}

pub(super) fn anti_roll(live: &Live, wheels: &mut [WheelPatch], step: &Step) {
    let n_wheels = wheels.len();
    let Step { sport, heavy, .. } = *step;
    // Physical spring-coupled anti-roll bars across left/right axle pairs (#307 box 15).
    if live.upright == 0.0 && n_wheels >= 2 {
        let arb_ratio = 0.35 + 0.35 * sport + 2.8 * heavy;
        let arb_damp_ratio = arb_ratio.sqrt();
        let mut paired = [false; MAX_FEET];
        for i in 0..n_wheels {
            if paired[i] {
                continue;
            }
            let mut best_j = None;
            let mut best_da = 4.0f32;
            for j in (i + 1)..n_wheels {
                if paired[j] || wheels[i].steers != wheels[j].steers {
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
                let k_arb = arb_ratio * 0.5 * (wheels[i].spring + wheels[j].spring);
                let c_arb = arb_damp_ratio * 0.5 * (wheels[i].damp + wheels[j].damp);
                let raw_arb =
                    k_arb * (wheels[i].pressed - wheels[j].pressed) - c_arb * (wheels[i].v_up - wheels[j].v_up);
                let lo_arb = (-wheels[i].press).max(wheels[j].press - wheels[j].most);
                let hi_arb = wheels[j].press.min(wheels[i].most - wheels[i].press);
                let f_arb = raw_arb.clamp(lo_arb, hi_arb);
                wheels[i].press += f_arb;
                wheels[j].press -= f_arb;
            }
        }
    }
}

pub(super) fn apply_loads(
    live: &Live,
    veh: &mut VehicleState,
    b: &mut Body,
    wheels: &mut [WheelPatch],
    step: &Step,
    load: &Load,
    surfaces: Surfaces,
) -> f32 {
    let n_wheels = wheels.len();
    let Surfaces { surf_base_sum, surf_sum } = surfaces;
    let Step { h, flat, right, down, road, .. } = *step;
    let RoadPlane { share_on, road_grade, road_cross, slope_denom } = road;
    let Load { fz_nom, .. } = *load;
    let mut sum_f_y = 0.0f32;
    let mut pushes = [([0.0f32; 3], [0.0f32; 3]); MAX_FEET * 2];
    let mut n_pushes = 0usize;
    let mut held = [0.0; 3];
    // Emit post-ARB suspension pushes and compute load-sensitive per-wheel grip budget `mu(Fz) * Fz * h`.
    for w in wheels.iter_mut() {
        let f = scale(down, -w.press * h);
        if n_pushes < pushes.len() {
            pushes[n_pushes] = (w.r, f);
            n_pushes += 1;
        }
        sum_f_y += f[1].max(0.0);
        held = add(held, [f[0], 0.0, f[2]]);

        let load_ratio = w.press / fz_nom;
        w.load_mu = load_sensitivity(load_ratio);
        veh.wheels[w.foot_idx as usize].load_mu = w.load_mu;
        w.base_most = live.grip * w.surf * w.load_mu * w.press * h * w.tire_long_mul;
        w.long_cap = w.base_most;
        w.lat_cap = live.grip * w.surf * w.load_mu * w.press * h * w.tire_lat_mul;
    }

    veh.surf_base = if n_wheels > 0 {
        surf_base_sum / n_wheels as f32
    } else if veh.surface_grip > 0.0 {
        veh.surface_grip.clamp(0.3, 1.5)
    } else {
        1.0
    };
    let surf = if n_wheels > 0 { surf_sum / n_wheels as f32 } else { 1.0 };

    // Apply suspension pushes, strip horizontal spring push (`held`), and apply exact 3D road-plane hill gravity.
    for &(at, push) in &pushes[..n_pushes] {
        kick(b, at, push);
    }
    b.vel = sub(b.vel, scale(held, b.inv_mass));
    if n_wheels > 0 {
        let dv_load = (sum_f_y * b.inv_mass).min(G * live.fall * share_on * h);
        let hill_pull = dv_load / slope_denom;
        b.vel = sub(b.vel, add(scale(flat, hill_pull * road_grade), scale(right, hill_pull * road_cross)));
    }
    surf
}
