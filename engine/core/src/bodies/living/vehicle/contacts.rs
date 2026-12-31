//! Wheel rays, road tracking, contact patches and spring compression.
use super::super::Foot;
use super::super::surface::{
    material_base_grip, ray_hit, road_contact, surface_class, surface_kind_at, surface_slide_ratio, wet_surface_factor,
};
use super::super::{DAMP, ROAD, STOP};
use super::*;

/// How far in under the car the road is looked for by a wheel that is in a wall (cells): a tyre's width.
const BESIDE: i32 = 3;

struct Hit {
    far: f32,
    hit_cell: [i32; 3],
    fx: f32,
    fz: f32,
    surface: Option<(f32, f32)>,
}

fn cast_wheel(
    ground: &mut Ground,
    o: Origin,
    foot: &mut Foot,
    mut start: V,
    inward: V,
    down: V,
    eff_reach: f32,
    refine: bool,
    surf_gen: u64,
) -> Option<Hit> {
    let far = eff_reach + if refine { 1.0 } else { 0.0 };
    let mut cast = ray_hit(ground, o, start, down, far);
    // A wheel that scrapes along a wall has its hub in the wall's cells now and then. The road under it is the one beside
    // the wall: taken for the road, the wall pressed that side's springs home and rolled the car over (#2590).
    if cast.is_some_and(|(far, _)| far == 0.0) {
        for by in 1..=BESIDE {
            let beside = add(start, scale(inward, by as f32));
            let met = ray_hit(ground, o, beside, down, far);
            if met.is_some_and(|(far, _)| far > 0.0) {
                (cast, start) = (met, beside);
                break;
            }
        }
    }
    let (mut fx, mut fz) = (0.0, 0.0);
    let mut surface = None;
    let hit = cast.and_then(|(mut far, cell)| {
        if cell != foot.surf_cell || surf_gen != foot.surf_gen {
            let kind = surface_kind_at(ground, cell);
            let mat = material(kind);
            foot.surf_cell = cell;
            foot.surf_gen = surf_gen;
            foot.surf_class = surface_class(mat);
            foot.surf_base = material_base_grip(mat);
            foot.rubble = rubble(kind);
            foot.laid = (!foot.rubble).then_some(kind);
            foot.sheltered = None;
        }
        if refine && let Some(laid) = foot.laid && far > 0.0 && !ground.solid_no_alloc(cell[0], cell[1] + 1, cell[2]) {
            let q = sub(add(start, scale(down, far)), o.corner(cell));
            (fx, fz) = (q[0], q[2]);
            surface = crate::bay::road::profile_on(laid, cell, fx, fz);
            if let Some((y, _)) = surface {
                far = ((start[1] - y) / -down[1]).max(0.0);
            }
        }
        (far <= eff_reach).then_some((far, cell))
    });
    let (far, hit_cell) = hit?;
    Some(Hit { far, hit_cell, fx, fz, surface })
}

fn track_road(
    ground: &mut Ground,
    foot: &mut Foot,
    road_pulse: &mut u32,
    hit: &Hit,
    start: V,
    refine: bool,
    relief: f32,
    step: &Step,
) -> f32 {
    let Hit { far, hit_cell, surface, .. } = *hit;
    let Step { down, h, rolls, lat_vel, .. } = *step;
    let mut relief_speed = 0.0;
    let met = start[1] + down[1] * far;
    let guess = foot.road + foot.rise * h;
    // The live ray already rejected the spline on a cut or on settled rubble above the road.
    // Don't carry the spline's height or smooth out a rubble step via the small-step filter (#1406, #1777).
    let [x, y, z] = hit_cell;
    let road_top =
        if refine && surface.is_none() && ground.edit_gen != 0 { crate::bay::road::original(x, z) } else { None };
    let crater = road_top
        .is_some_and(|top| y < top && ground.edited_box([x, top, z], [x, top, z]) && !ground.solid_no_alloc(x, top, z));
    let rubble_over_road = foot.rubble || road_top.is_some_and(|top| y > top);
    if crater {
        (foot.road, foot.rise) = (met, 0.0);
    } else if rubble_over_road {
        let prev = if foot.road.is_finite() { foot.road } else { met };
        let step_up = (met - prev).max(0.0);
        let climb_rate = if step_up > 0.05 { (step_up / h).clamp(0.0, 0.5 * rolls.abs() + 25.0) } else { 0.0 };
        foot.road = met;
        foot.rise = climb_rate;
        if step_up > 0.2 && rolls.abs().max(lat_vel.abs()) > 8.0 {
            *road_pulse = (*road_pulse).max(2);
        }
    } else if surface.is_some() && (guess - met).abs() < 1.5 {
        let rate = ((met - foot.road) / h).clamp(-0.5 * rolls.abs() - 5.0, 0.5 * rolls.abs() + 5.0);
        foot.rise += (rate - foot.rise) * (h * 45.0).min(1.0);
        foot.road = met;
        relief_speed = ((relief - foot.relief) / h).clamp(-5.0, 5.0);
        if rolls.abs().max(lat_vel.abs()) > 8.0 {
            let pulse = (relief_speed.abs().sqrt() * 1.34).round() as u32;
            *road_pulse = (*road_pulse).max(pulse);
        }
    } else if (guess - met).abs() < 1.5 {
        let e = met - guess;
        foot.road = guess + e * (2.0 * ROAD * h).min(1.0);
        let most = 0.5 * rolls.abs() + 5.0;
        foot.rise = (foot.rise + e * ROAD * ROAD * h).clamp(-most, most);
    } else {
        (foot.road, foot.rise) = (met, 0.0);
    }
    foot.relief = relief;
    relief_speed
}

/// Fill a contiguous prefix in foot order. Only grounded wheels enter the coupled solve.
pub(super) fn gather<'a>(
    live: &mut Live,
    veh: &mut VehicleState,
    b: &Body,
    ground: &mut Ground,
    o: Origin,
    step: &Step,
    steering: &Steering,
    wheels: &'a mut [WheelPatch; MAX_FEET],
) -> (&'a mut [WheelPatch], Surfaces, Load) {
    let Step { down, h, mass, n, tells, flat, right, sport, heavy, go, stalled, aloft, env_rain, wet, .. } = *step;
    let Steering { local_fwd, local_right, sin, cos, .. } = *steering;
    let mut n_wheels = 0usize;
    let mut surf_base_sum = 0.0f32;
    let mut surf_sum = 0.0f32;
    let anti_pitch_base = if live.upright > 0.0 { 1.0 } else { 0.61 + 0.11 * sport + 0.13 * heavy };
    let roll_center = if live.upright > 0.0 { 1.0 } else { 0.55 + 0.05 * sport + 0.10 * heavy };
    let detached_wheels = veh.detached_wheels;
    let bay_on = crate::bay::on();
    let surveyed = bay_on;
    let surf_gen = ((ground.edit_gen & 0x7FFF_FFFF) << 33)
        | (u64::from(if bay_on { crate::bay::pack_gen() } else { 0 }) << 1)
        | u64::from(bay_on);
    let weight = mass * G * live.fall.max(0.05);
    let fz_nom = (weight / n).max(1.0);
    let share = mass / n;
    // A car told where its weight is has springs made for what each axle carries, and stands level on them.
    let sprung = live.told.as_ref().and_then(|t| Some((t.share?, Axles::of(&live.feet, live.front)?)));

    // Suspension ray casts, road-profile tracking, surface & wetness sampling.
    for (idx, foot) in live.feet.iter_mut().enumerate() {
        let tire_drop = veh.tire_radius_drop(idx, foot.reach);
        let eff_reach = (foot.reach - tire_drop).max(1.0);
        let shredded = veh.tire_shredded(idx);
        let tire_deflate = if idx < 4 && !veh.wheel_detached(idx) {
            if shredded { 1.0 } else { (1.0 - veh.tire_pressure[idx]).clamp(0.0, 1.0) }
        } else {
            0.0
        };
        let wd = &mut veh.wheels[idx.min(MAX_FEET - 1)];
        let r_wheel = (WheelDyn::radius_from_reach(foot.reach) - tire_drop * 0.70).max(1.4);
        wd.radius = r_wheel;
        wd.inertia = (0.042 * share * r_wheel * r_wheel).max(4.0);

        if idx < 8 && (detached_wheels & (1u8 << idx)) != 0 {
            foot.pressed = 0.0;
            foot.road = f32::NAN;
            foot.rise = 0.0;
            foot.surf = 1.0;
            wd.reset_motion();
            continue;
        }
        if down[1] > -0.35 {
            foot.pressed += (0.0 - foot.pressed) * (h * 30.0).min(1.0);
            foot.road = f32::NAN;
            foot.rise = 0.0;
            foot.surf = 1.0;
            wd.omega *= (1.0 - 2.0 * h).max(0.0);
            wd.slip_ratio = 0.0;
            wd.slip_angle = 0.0;
            wd.abs_active = false;
            wd.tc_cut = 0.0;
            wd.was_grounded = false;
            continue;
        }
        let local_r = sub(foot.at, b.com);
        let r = turn(b.rot, local_r);
        let start = add(b.pos, r);
        let refine = surveyed && down[1] < -0.7;
        let across = turn(b.rot, [0.0, 0.0, if local_r[2] > 0.0 { -1.0 } else { 1.0 }]);
        let inward = [across[0], 0.0, across[2]];
        let hit = cast_wheel(ground, o, foot, start, inward, down, eff_reach, refine, surf_gen);
        let Some(hit) = hit else {
            foot.pressed += (0.0 - foot.pressed) * (h * 30.0).min(1.0);
            foot.road = f32::NAN;
            foot.rise = 0.0;
            foot.relief = 0.0;
            foot.surf = 1.0;
            // Airborne wheel spins down under bearing drag (or free-spins softly under throttle, rev-limited).
            if foot.drives && !stalled && go.abs() > 0.05 && !aloft {
                let target_w = go * live.top * 0.65 / r_wheel;
                wd.omega += (target_w - wd.omega) * (h * 3.0).min(1.0);
            } else {
                wd.omega *= (1.0 - 1.5 * h).max(0.0);
            }
            wd.slip_ratio = 0.0;
            wd.slip_angle = 0.0;
            wd.abs_active = false;
            wd.tc_cut = 0.0;
            wd.was_grounded = false;
            foot.spun += wd.omega * r_wheel * h;
            wd.wobble_phase = (wd.wobble_phase + wd.omega * h).rem_euclid(std::f32::consts::TAU);
            continue;
        };
        live.on += 1;
        let Hit { far, hit_cell, fx, fz, surface } = hit;
        let contact = if surface.is_some() && !matches!(foot.laid, Some(crate::bay::road::PAVING | crate::bay::road::COPING)) {
            let v = b.speed_at(r);
            road_contact(ground, hit_cell, fx, fz, [v[0] * h, v[2] * h])
        } else {
            crate::bay::road::Contact::default()
        };
        let foot_wet = if surface.is_some() && env_rain > 0.0 && veh.surface_grip <= 0.0 {
            let covered = foot.sheltered.get_or_insert_with(|| {
                let [x, y, z] = hit_cell;
                ground.under(x, y + 320, z, 317) != i32::MIN
            });
            if *covered { veh.wetness.clamp(0.0, 1.0) } else { wet }
        } else {
            wet
        };
        let relief = contact.lift();
        let relief_speed = track_road(ground, foot, &mut veh.road_pulse, &hit, start, refine, relief, step);
        // Speed-coupled rhythmic flat/rim thump (zero at standstill; oscillates at wheel revolution frequency when moving).
        let wobble_bump = if tire_deflate > 0.05 {
            let v_hub = b.speed_at(r);
            let hub_spd = (v_hub[0] * v_hub[0] + v_hub[2] * v_hub[2]).sqrt();
            let wobble_spd = (hub_spd / 25.0).clamp(0.0, 1.0);
            if wobble_spd > 0.1 {
                veh.road_pulse = veh.road_pulse.max(if shredded { 3 } else { 2 });
            }
            let amp = if shredded { 0.16 } else { 0.12 * tire_deflate };
            amp * wobble_spd * flat_wobble_wave(wd.wobble_phase)
        } else {
            0.0
        };
        foot.pressed =
            (eff_reach - (start[1] - foot.road - relief) / -down[1].min(-0.2) + wobble_bump).clamp(0.0, eff_reach);

        // Keep spring stiffness & critical damping anchored to nominal `foot.reach` (Rule 8: spring period unchanged).
        let made_for = sprung.as_ref().map_or(1.0, |(s, axles)| axles.carries(dot(foot.at, local_fwd), *s));
        let spring = weight * made_for / (n * SAG * foot.reach);
        let damp = 2.0 * DAMP * (spring * mass * made_for / n).sqrt();
        let rising = foot.rise + relief_speed;
        let v_up = dot(b.speed_at(r), [0.0, 1.0, 0.0]) - rising;
        if tells && !wd.was_grounded {
            let v = b.speed_at(r);
            wd.peak.land = wd.peak.land.max(road_climb(ground, o, add(start, scale(down, far)), v) - v[1]);
        }
        let more = (foot.pressed - SAG * foot.reach).max(0.0);
        let stop = spring * more * more / (STOP * foot.reach);
        // Four times an even part, and as much more as its spring is made for.
        let most = weight * 4.0 / n * made_for.max(1.0);
        let press = (spring * foot.pressed + stop - damp * v_up).clamp(0.0, most);

        let foot_at = add(r, scale(down, far));
        let h_cg = dot(foot_at, down);
        let h_pitch = if live.upright > 0.0 { 0.0 } else { (h_cg * (1.0 - anti_pitch_base)).min(veh.wheelbase * 0.28) };
        let at_long = sub(foot_at, scale(down, (h_cg - h_pitch).max(0.0)));
        let at_lat = sub(foot_at, scale(down, h_cg * roll_center));

        let (wheel, across) = if foot.steers {
            (add(scale(flat, cos), scale(right, sin)), sub(scale(right, cos), scale(flat, sin)))
        } else {
            (flat, right)
        };
        let v_at = b.speed_at(at_lat);
        let w_base = if veh.surface_grip > 0.0 { veh.surface_grip.clamp(0.3, 1.5) } else { foot.surf_base };
        let w_speed = (v_at[0] * v_at[0] + v_at[2] * v_at[2]).sqrt();
        let mut w_surf = wet_surface_factor(w_base, foot_wet, w_speed);
        let mut water_drag = 0.0;
        let mut paint_factor = 0.0;
        if let Some((_, runoff)) = surface
            && veh.surface_grip <= 0.0
        {
            let pool = contact.pooling(hit_cell, fx, fz, foot_wet, runoff);
            let speed = (w_speed / 278.0).min(1.25);
            let damage = 1.0 - veh.wheel_health.get(idx).copied().unwrap_or(1.0);
            let film = 1.0 - pool * foot_wet * (0.05 + 0.29 * speed * speed);
            water_drag = 0.019 * pool * foot_wet * speed * speed;
            w_surf *= contact.grip(foot_wet) * film * (1.0 - damage * (0.18 + 0.24 * foot_wet));
            paint_factor = contact.paint.max(contact.steel).max(if contact.on_iron() { 1.0 } else { 0.0 });
        }
        foot.surf = w_surf;
        surf_base_sum += w_base;
        surf_sum += w_surf;
        let (tire_long_mul, tire_lat_mul, tire_extra_rr, tire_slide_mul) = if shredded {
            // Bare forged rim scraping on road: severe traction loss & high metallic drag (#2168).
            (0.22f32, 0.18f32, 0.34f32, 0.65f32)
        } else if tire_deflate > 0.0 {
            // Deflated rubber sidewall: sharp lateral collapse + longitudinal grip loss + heavy rolling resistance.
            (1.0 - 0.50 * tire_deflate, 1.0 - 0.65 * tire_deflate, 0.24 * tire_deflate, 1.0 - 0.22 * tire_deflate)
        } else {
            (1.0, 1.0, 0.0, 1.0)
        };
        // Continuous bare-rim scrape telemetry for driven vehicles rolling on a shredded rim (#2168).
        if shredded && tells && w_speed > 22.0 {
            let rim_drag = (w_speed * 0.35).min(60.0);
            if rim_drag > veh.rub.drag {
                veh.rub = Rub {
                    at: add(start, scale(down, far)),
                    slid: w_speed,
                    drag: rim_drag,
                    kind: surface_kind_at(ground, hit_cell),
                };
            }
        }
        if n_wheels < MAX_FEET {
            wheels[n_wheels] = WheelPatch {
                foot_idx: idx as u8,
                r,
                at_long,
                at_lat,
                wheel,
                across,
                local_along: dot(local_r, local_fwd),
                local_lat: dot(local_r, local_right),
                pressed: foot.pressed,
                spring,
                damp,
                v_up,
                press,
                most,
                base: w_base,
                surf: w_surf,
                surf_class: foot.surf_class,
                water_drag,
                load_mu: 1.0,
                base_most: 0.0,
                along: 0.0,
                v_lat: 0.0,
                drive_force: 0.0,
                brake_force: 0.0,
                caliper_force: 0.0,
                chassis_drag_j: 0.0,
                omega_free: 0.0,
                radius: r_wheel,
                inertia: wd.inertia,
                slip_ratio: 0.0,
                slip_angle: 0.0,
                slide_ratio: (surface_slide_ratio(foot.surf_class, foot_wet, paint_factor) * tire_slide_mul)
                    .clamp(0.45, 0.98),
                want_long: 0.0,
                long_cap: 0.0,
                lat_cap: 0.0,
                lat_curve_cap: 0.0,
                tire_long_mul,
                tire_lat_mul,
                tire_extra_rr,
                braking_mode: false,
                caliper_clamped: false,
                steers: foot.steers,
                drives: foot.drives,
            };
            n_wheels += 1;
        }
    }
    (&mut wheels[..n_wheels], Surfaces { surf_base_sum, surf_sum }, Load { weight, fz_nom, share })
}
