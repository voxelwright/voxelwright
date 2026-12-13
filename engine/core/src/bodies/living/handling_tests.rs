//! Vehicle handling, Greenwich crest, and #307 regression suites.
use super::surface::*;
use super::vehicle::*;
use super::*;
#[cfg(test)]
mod tune {
    use super::*;
    use super::tests::*;

    /// How a car turns at each speed: `cargo test --release how_a_car_turns -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn how_a_car_turns() {
        let ground = city::ground(700, 4070);
        for seconds in [0.5f32, 1.0, 2.0, 3.0] {
            let mut bodies = Bodies::new();
            let id = car(&mut bodies, [700, ground + 6, 4070]);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            run(&mut bodies, seconds, id, [1.0, 0.0, 0.0]);
            let speed = the(&bodies, id).vel[0];
            let mut line = format!("after {seconds} s at {speed:.0}:");
            for _ in 0..5 {
                let was = the(&bodies, id).rot;
                run(&mut bodies, 0.2, id, [1.0, 1.0, 0.0]);
                let b = the(&bodies, id);
                let (f0, f1) = (turn(was, [1.0, 0.0, 0.0]), turn(b.rot, [1.0, 0.0, 0.0]));
                let rate = (f1[2].atan2(f1[0]) - f0[2].atan2(f0[0])) / 0.2;
                line += &format!(" {rate:.2} rad/s (on {}, tipped {:.0})", b.live.as_ref().unwrap().on, tipped(b));
            }
            eprintln!("{line}");
        }
    }

    /// A car that has broken a block of brick, then told to back off: what holds it.
    /// `cargo test --release stuck_on_rubble -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn stuck_on_rubble() {
        use crate::kinds::{BRICK, OWN, kind};
        let ground = city::ground(700, 4070);
        let mut bodies = Bodies::new();
        let id = car(&mut bodies, [700, ground + 6, 4070]);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let at = the(&bodies, id).pos;
        let x = at[0] as i32 + 130;
        bodies.ground.push(Edit::Ball { centre: [x, city::ground(x, 4079) + 4, 4079], radius: 10, kind: kind(BRICK, OWN) }, false, None);
        run(&mut bodies, 3.0, id, [1.0, 0.0, 0.0]);
        run(&mut bodies, 2.0, id, [0.0; 3]);
        for k in 0..8 {
            run(&mut bodies, 0.25, id, [-1.0, 0.0, 0.0]);
            let Some(b) = bodies.list.iter().find(|b| b.id == id) else { eprintln!("gone"); break };
            let live = b.live.as_ref().unwrap();
            let mine = bodies.touches.iter().filter(|t| bodies.list[t.a].id == id || (t.b != NONE && bodies.list[t.b].id == id)).map(|t| (t.ra.map(|v| v.round()), t.n.map(|v| (v * 10.0).round() / 10.0), t.depth, if t.b == NONE { 0 } else { bodies.list[t.b].id })).collect::<Vec<_>>();
            eprintln!("{k}: at {:?} vel {:?} on {} pressed {:?} tipped {:.0} bodies {} touches {:?}", b.pos.map(|v| v.round()), b.vel.map(|v| v.round()), live.on, live.feet.iter().map(|f| (f.pressed * 10.0).round() / 10.0).collect::<Vec<_>>(), tipped(b), bodies.list.len(), mine);
        }
    }

    /// The town's main street from x 760, z 4065 eastward: how high, how steep, and whether the lane is clear.
    /// `cargo test --release the_main_street -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn the_main_street() {
        let mut bodies = Bodies::new();
        let mut line = String::new();
        for k in 0..60 {
            let x = 760 + k * 150;
            let g = city::ground(x, 4065);
            let blocked = (4046..4094).step_by(4).filter(|&z| (1..20).any(|y| bodies.ground.solid(x, city::ground(x, z) + y, z))).count();
            let slope = (city::ground(x + 50, 4065) - city::ground(x - 50, 4065)) as f32 / 100.0;
            line += &format!("x {x}: {g} ({:.1}%) blocked {blocked}\n", slope * 100.0);
        }
        eprintln!("{line}");
    }

    /// Flat out up the main street, and on a level strip: `cargo test --release up_the_main_street -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn up_the_main_street() {
        for (name, fast) in [("the engine's car", false), ("a fast car", true)] {
            for flat in [false, true] {
                let mut bodies = Bodies::new();
                let low = if flat { level(&mut bodies) } else { street() };
                let id = if fast { fast_car(&mut bodies, low, 2) } else { car(&mut bodies, low) };
                eprintln!("{name}{}:", if flat { " on the level" } else { " up the main street" });
                let d = flat_out(&mut bodies, id, 25.0, true);
                eprintln!("  fastest {:.0} km/h, went {:.0} m in {:.1} s, its lowest point {:.2} over the road (at rest {:.2}), on its feet {:.2} lower at most for a second, {} strikes, broke {}, {:.1} m off its line", d.fastest * 0.36, d.went / 10.0, d.seconds, d.lowest, d.rest, d.sank, d.struck, d.broke, d.off / 10.0);
            }
        }
    }

    /// How far a car goes off its line on the level as it is made lopsided:
    /// `cargo test --release lopsided_lines -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn lopsided_lines() {
        let whole = { let mut bodies = Bodies::new(); let id = car(&mut bodies, [760, 2403, 4055]); the(&bodies, id).cells.iter().filter(|&&k| k != 0).count() };
        // A third more on one side than the other: (half + x) / (half) = 4 / 3 with x laid on that side.
        for load in [0, 100, 200, whole / 6] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = laden(&mut bodies, low, load);
            let com = the(&bodies, id).com;
            let d = flat_out(&mut bodies, id, 20.0, false);
            eprintln!("{load} cells more on one side (of {whole}; its middle at z {:.2}): {:.0} m, {:.2} m off its line", com[2], d.went / 10.0, d.off / 10.0);
        }
    }

    /// What a living thing costs the solver: `cargo test --release what_a_car_costs -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn what_a_car_costs() {
        let ground = city::ground(700, 4070);
        for cars in [1usize, 8] {
            let mut bodies = Bodies::new();
            let ids: Vec<u32> = (0..cars).map(|k| car(&mut bodies, [700, ground + 6 + 20 * k as i32, 4070])).collect();
            let (mut steps, t0) = (0, std::time::Instant::now());
            for _ in 0..240 {
                for &id in &ids {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                }
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                steps += bodies.steps;
            }
            eprintln!("{cars} driven for 4 s: {:.1} us a step, {:.3} ms a frame of two steps", t0.elapsed().as_secs_f64() * 1e6 / steps as f64, t0.elapsed().as_secs_f64() * 1e3 / steps as f64 * 2.0);
        }
    }

    /// Handling table for Prius, Turbo, and Scooter:
    /// `cargo test --lib handling_table -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn handling_table() {
        eprintln!("| Vehicle | 0-100 km/h (s) | Stop brake (m) | Stop hb (m) | Stop both (m) | Top (km/h) | 40m skidpad (g) | Side recovery (s) |");
        eprintln!("|---|---:|---:|---:|---:|---:|---:|---:|");
        for name in ["prius", "turbo", "scooter"] {
            // 1. 0-100 km/h (or 0-50 km/h for scooter) and top speed.
            let (t_accel, top_kmh, brake_from_kmh) = {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                run(&mut bodies, 1.5, id, [0.0; 3]);
                let target_kmh = if name == "scooter" { 50.0 } else { 100.0 };
                let target_cells = target_kmh / 0.36;
                let mut t_hit = f32::NAN;
                for k in 1..=(20 * 60) {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    let spd = the(&bodies, id).vel[0];
                    if t_hit.is_nan() && spd >= target_cells {
                        t_hit = k as f32 / 60.0;
                    }
                }
                let top = the(&bodies, id).vel[0] * 0.36;
                (t_hit, top, target_kmh)
            };

            // 2. Stopping distances from 100 km/h (50 km/h for scooter): brake, handbrake, both.
            let stop = |go: f32, hb: f32| {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                run(&mut bodies, 1.0, id, [0.0; 3]);
                let target_cells = brake_from_kmh / 0.36;
                for _ in 0..(15 * 60) {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    if the(&bodies, id).vel[0] >= target_cells { break; }
                }
                let x0 = spot(&bodies, id)[0];
                for _ in 0..(20 * 60) {
                    bodies.drive(id, go, 0.0, hb, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    if the(&bodies, id).vel[0] <= 1.0 { break; }
                }
                (spot(&bodies, id)[0] - x0) / 10.0
            };
            let d_brake = stop(-1.0, 0.0);
            let d_hb = stop(0.0, 1.0);
            let d_both = stop(-1.0, 1.0);

            // 3. Lateral g on a 40 m radius (400 cells) skidpad: sweep target speeds with closed-loop path tracking.
            let mut best_g = 0.0f32;
            let radius = 400.0f32; // 40 m radius
            let speeds: &[f32] = if name == "scooter" {
                &[80.0, 100.0, 120.0, 140.0, 155.0, 165.0]
            } else {
                &[120.0, 160.0, 200.0, 220.0, 240.0, 260.0, 280.0, 300.0, 320.0]
            };
            for &v_target in speeds {
                let mut bodies = Bodies::new();
                let low = skidpad(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                run(&mut bodies, 0.8, id, [0.0; 3]);
                let p0 = spot(&bodies, id);
                let cx = p0[0];
                let cz = p0[2] + radius;
                let mut lat_g_sum = 0.0f32;
                let mut lat_g_n = 0usize;
                let mut max_err = 0.0f32;
                let mut ok = true;
                for k in 0..(12 * 60) {
                    let b = the(&bodies, id);
                    let p = spot(&bodies, id);
                    let dx = p[0] - cx;
                    let dz = p[2] - cz;
                    let dist = (dx * dx + dz * dz).sqrt().max(1.0);
                    // Unit tangent clockwise (+x at z = cz - radius -> tangent = [-dz/dist, +dx/dist])
                    let tx = -dz / dist;
                    let tz = dx / dist;
                    let f = turn(b.rot, FRONTS[0]);
                    let flat = unit([f[0], 0.0, f[2]]);
                    // Heading error: cross(flat, tangent).y = flat.z * tx - flat.x * tz (Wait: flat=[1,0,0], right=[0,0,1];
                    // positive turn steers toward +right. Dot(tangent, right) = -flat.z * tx + flat.x * tz.)
                    let right = [-flat[2], 0.0, flat[0]];
                    let head_err = (tx * right[0] + tz * right[2]).atan2(tx * flat[0] + tz * flat[2]);
                    let rad_err = dist - radius; // > 0 means outside circle -> steer more right (+)
                    let turn_cmd = (0.35 + head_err * 2.5 + rad_err * 0.015).clamp(-1.0, 1.0);
                    let spd = dot(b.vel, flat);
                    let go_cmd = ((v_target - spd) * 0.05).clamp(-0.5, 1.0);
                    bodies.drive(id, go_cmd, turn_cmd, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    if k >= 7 * 60 {
                        let b = the(&bodies, id);
                        let p = spot(&bodies, id);
                        let r_now = ((p[0] - cx).powi(2) + (p[2] - cz).powi(2)).sqrt();
                        max_err = max_err.max((r_now - radius).abs());
                        let f = turn(b.rot, FRONTS[0]);
                        let flat = unit([f[0], 0.0, f[2]]);
                        let spd = dot(b.vel, flat);
                        let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
                        if up_y < 0.7 || b.live.as_ref().unwrap().on < 2 {
                            ok = false;
                            break;
                        }
                        // Steady-state centripetal acceleration v * |yaw_rate| / G
                        let a_lat = (spd * b.spin[1].abs()) / G;
                        lat_g_sum += a_lat;
                        lat_g_n += 1;
                    }
                }
                if ok && lat_g_n > 60 && max_err < 45.0 {
                    let g = lat_g_sum / lat_g_n as f32;
                    if g > best_g { best_g = g; }
                }
            }

            // 4. Time to recover from lying on the right side while steering right (+1.0).
            let rec_s = {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                assert!(bodies.place(id, [low[0] as f32 + 120.0, 2410.0, low[2] as f32 + 9.0], about(0, std::f32::consts::FRAC_PI_2)));
                run(&mut bodies, 0.6, id, [0.0; 3]);
                let mut t = f32::NAN;
                for step in 1..=(10 * 60) {
                    bodies.drive(id, 0.0, 1.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    let b = the(&bodies, id);
                    if turn(b.rot, [0.0, 1.0, 0.0])[1] > 0.85 && b.live.as_ref().unwrap().on >= 2 {
                        t = step as f32 / 60.0;
                        break;
                    }
                }
                t
            };

            let accel_str = if name == "scooter" { format!("N/A (0-50: {t_accel:.2})") } else { format!("{t_accel:.2}") };
            let rec_str = if rec_s.is_nan() { ">10.0".to_string() } else { format!("{rec_s:.2}") };
            eprintln!("| {name} | {accel_str} | {d_brake:.2} | {d_hb:.2} | {d_both:.2} | {top_kmh:.1} | {best_g:.2} | {rec_str} |");
        }
    }
}

#[cfg(test)]
mod greenwich_shatter_tests {
    use super::*;
    use super::tests::*;
    use crate::kinds::{ASPHALT, BRICK, OWN, STEEL, kind};

    /// Greenwich St west of Leavenworth as release 28814519 has it: cells above the intersection, 1 sample/m.
    const GREENWICH: [i32; 45] = [
        0, 1, 2, 4, 6, 12, 18, 23, 27, 31, 34, 37, 40, 42, 46, 56, 66, 79, 89, 94, 101, 106, 111,
        116, 121, 127, 133, 134, 135, 138, 140, 142, 144, 150, 156, 161, 165, 168, 173, 175, 178,
        179, 180, 181, 182,
    ];
    const START: i32 = 1400;

    /// SF fleet SUV (`engine/sf/fleet.mjs` suv: 4.8 m × 1.6 m × 2.2 m steel shell, `tough` 460 in source, 280 in release 28814519).
    fn suv_with_tough(bodies: &mut Bodies, low: [i32; 3], tough: f32) -> u32 {
        const SIZE: [usize; 3] = [48, 16, 22];
        let mut cells = shell(SIZE, kind(STEEL, OWN));
        let at = |x: usize, y: usize, z: usize| x + SIZE[0] * (z + SIZE[2] * y);
        for y in 0..2 { for z in 0..SIZE[2] { for x in 0..SIZE[0] { cells[at(x, y, z)] = 0; } } }
        for y in 9..14 { for x in 14..34 { for z in [0, SIZE[2] - 1] { cells[at(x, y, z)] = 0; } } }
        let id = bodies.spawn(cells, SIZE, low, false);
        let mut numbers = vec![0.0, 1.48, 96.0, 420.0, 0.54, 0.0, 0.0, 0.0, 0.0, 0.0, tough];
        for (x, z, reach, front) in [
            (38.56, 2.7, 5.94, true),
            (38.56, 19.3, 5.94, true),
            (9.62, 2.7, 7.09, false),
            (9.62, 19.3, 7.09, false),
        ] {
            numbers.extend([x, 3.88, z, reach, front as u32 as f32, 1.0]);
        }
        assert!(bodies.motor(id, &numbers));
        id
    }

    pub(super) fn build_profile(bodies: &mut Bodies, base: i32, x_lo: i32, x_hi: i32, low_y: i32, top_y: i32, h: impl Fn(i32) -> i32) {
        let mut runs = Vec::new();
        for dy in low_y..=top_y {
            let y = base + dy;
            let mut x = x_lo;
            while x < x_hi {
                let want = if dy < h(x) { kind(ASPHALT, OWN) } else { 0 };
                let x0 = x;
                while x < x_hi && (if dy < h(x) { kind(ASPHALT, OWN) } else { 0 }) == want {
                    x += 1;
                }
                for z in 3980..4130 {
                    runs.push(Run { x0, x1: x, y, z, kind: want });
                }
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
    }

    /// Reproduces #364: an SUV launching off the 21% crest east of Leavenworth over ~15 m onto the >45° Greenwich
    /// ramp at 120–130 km/h (~340 cells/s). Before #364, `way_back` missed air beyond 3 cells and fell back to
    /// `unit(-r)`, pinching left/right corners inward along ±Z (`knock` 351–371 vs `closing` 309–339, 1.20× ratio)
    /// and snapping 45°–52° ramps to 90° vertical faces, shattering release 28814519's SUV (`tough` 280 -> limit 336).
    #[test]
    fn greenwich_crest_flight_does_not_inflate_knock_or_shatter_suv() {
        let base = 2400;
        let cases: &[(i32, i32, f32, f32)] = &[
            (120, 40, 125.0, 460.0),
            (150, 40, 130.0, 460.0),
            (120, 40, 125.0, 280.0),
            (150, 40, 130.0, 280.0),
        ];
        for &(flat_len, crest_y, kmh, tough) in cases {
            let mut bodies = Bodies::new();
            let crest_x = START - flat_len;
            let climb_len = 500;
            let climb_start = crest_x - climb_len;
            let h = |x: i32| -> i32 {
                if x < climb_start {
                    return crest_y - (climb_len as f32 * 0.21).round() as i32;
                }
                if x < crest_x {
                    return crest_y - ((crest_x - x) as f32 * 0.21).round() as i32;
                }
                let s = x - START;
                if s < 0 {
                    return 0;
                }
                let i = (s / 10) as usize;
                if i + 1 >= GREENWICH.len() {
                    return *GREENWICH.last().unwrap();
                }
                let f = (s % 10) as f32 / 10.0;
                (GREENWICH[i] as f32 * (1.0 - f) + GREENWICH[i + 1] as f32 * f).round() as i32
            };
            let low_y = crest_y - (climb_len as f32 * 0.21).round() as i32 - 8;
            let top_y = (*GREENWICH.last().unwrap()).max(crest_y) + 80;
            build_profile(&mut bodies, base, climb_start - 100, START + 500, low_y, top_y, h);

            let spawn_x = crest_x - 250;
            let spawn_y = base + h(spawn_x + 24) + 5;
            let id = suv_with_tough(&mut bodies, [spawn_x, spawn_y, 4045], tough);
            let grade_rad = 0.21f32.atan();
            let want = kmh / 0.36;
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.asleep = false;
                b.rot = about(2, grade_rad);
                b.vel = [want * grade_rad.cos(), want * grade_rad.sin(), 0.0];
            }
            let (mut worst_k, mut worst_c) = (0.0f32, 0.0f32);
            for _ in 0..(3 * 120) {
                let b = bodies.list.iter_mut().find(|b| b.id == id && b.live.is_some())
                    .unwrap_or_else(|| panic!("SUV (tough={tough}) shattered on Greenwich flight ({kmh} km/h, flat={flat_len})"));
                let spd = dot(b.vel, b.vel).sqrt();
                b.live.as_mut().unwrap().jolt = 0.0;
                bodies.drive(id, if spd < want { 1.0 } else { 0.0 }, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let c = bodies.touches.iter().map(|t| -t.closing).fold(0.0f32, f32::max);
                if let Some(b) = bodies.list.iter().find(|b| b.id == id && b.live.is_some()) {
                    let k = b.live.as_ref().unwrap().jolt;
                    if k > worst_k {
                        (worst_k, worst_c) = (k, c);
                    }
                } else {
                    panic!("SUV (tough={tough}) shattered on Greenwich flight ({kmh} km/h, flat={flat_len}, closing={c:.1})");
                }
            }
            assert!(worst_k > 100.0, "SUV must actually hit the ramp ({kmh} km/h, worst_k={worst_k:.1})");
            assert!(
                worst_k < 310.0 && worst_k <= worst_c * 1.12,
                "Greenwich ramp knock must stay physical, not inflated (tough={tough}, {kmh} km/h: knock={worst_k:.1} vs closing={worst_c:.1})"
            );
        }

        // Direct landings onto a 52° ramp at ~346 cells/s across launch pitches (-10°, 0°, +10°).
        for &pitch_deg in &[-10.0f32, 0.0, 10.0] {
            let mut bodies = Bodies::new();
            build_profile(&mut bodies, base, 1200, 1800, -10, 190, |x| {
                if x < 1500 { 0 } else { (((x - 1500) as f32 * 1.3).round() as i32).min(180) }
            });
            let id = suv_with_tough(&mut bodies, [1460, base + 45, 4045], 460.0);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.asleep = false;
                b.rot = about(2, pitch_deg.to_radians());
                b.vel = [346.0, 0.0, 0.0];
            }
            let (mut worst_k, mut worst_c) = (0.0f32, 0.0f32);
            for _ in 0..90 {
                let b = bodies.list.iter_mut().find(|b| b.id == id && b.live.is_some())
                    .unwrap_or_else(|| panic!("SUV shattered on 52° ramp at pitch {pitch_deg}°"));
                b.live.as_mut().unwrap().jolt = 0.0;
                bodies.out.clear();
                bodies.advance(STEP);
                let c = bodies.touches.iter().map(|t| -t.closing).fold(0.0f32, f32::max);
                if let Some(b) = bodies.list.iter().find(|b| b.id == id && b.live.is_some()) {
                    let k = b.live.as_ref().unwrap().jolt;
                    if k > worst_k {
                        (worst_k, worst_c) = (k, c);
                    }
                } else {
                    panic!("SUV shattered on 52° ramp at pitch {pitch_deg}° (closing={c:.1})");
                }
            }
            assert!(
                worst_k > 150.0 && worst_k < 336.0 && worst_k <= worst_c * 1.18,
                "52° ramp pitch={pitch_deg}°: knock={worst_k:.1} vs closing={worst_c:.1} must stay physical"
            );
        }
    }

    /// Entering a legal 21% San Francisco hill at 120 km/h must climb smoothly rather than falling back to
    /// `unit(-r)` and suffering a brick-wall knock (`341` cells/s before #364).
    #[test]
    fn car_climbs_21_percent_hill_at_road_speed_without_wall_knock() {
        let mut bodies = Bodies::new();
        let base = 2400;
        build_profile(&mut bodies, base, 1200, 1900, -10, 140, |x| {
            if x < 1500 { 0 } else { (((x - 1500) as f32 * 0.21).round() as i32).min(120) }
        });
        let id = suv_with_tough(&mut bodies, [1430, base + 4, 4045], 460.0);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.asleep = false;
            b.vel = [333.0, 0.0, 0.0];
        }
        let mut worst_k = 0.0f32;
        for _ in 0..80 {
            let b = bodies.list.iter_mut().find(|b| b.id == id && b.live.is_some()).expect("SUV stays whole on 21% hill");
            b.live.as_mut().unwrap().jolt = 0.0;
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            let b = bodies.list.iter().find(|b| b.id == id && b.live.is_some()).expect("SUV stays whole on 21% hill");
            worst_k = worst_k.max(b.live.as_ref().unwrap().jolt);
        }
        let b = the(&bodies, id);
        assert!(worst_k < 100.0, "21% hill at 120 km/h had wall-like knock {worst_k:.1}");
        assert!(b.vel[0] > 220.0, "SUV must keep climbing the 21% hill, not stop dead (vx={:.1})", b.vel[0]);
    }

    /// #704: a race keeps its driver in. The head-on wall crash that breaks a car (above) leaves a kept car whole and
    /// marked wrecked (LIVE flag 32); a repair clears the mark, and the wear set after it is what stays spent.
    #[test]
    fn kept_car_is_spared_and_marked_wrecked() {
        let base = 2400;
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for dy in -4..=0 {
            for z in 3980..4130 {
                runs.push(Run { x0: 1200, x1: 1650, y: base + dy, z, kind: kind(ASPHALT, OWN) });
            }
        }
        for dy in 1..=60 {
            for z in 3980..4130 {
                runs.push(Run { x0: 1500, x1: 1520, y: base + dy, z, kind: kind(BRICK, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = suv_with_tough(&mut bodies, [1430, base + 4, 4045], 280.0);
        assert!(bodies.keep(id, true), "a rolling vehicle can be kept");
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.asleep = false;
            b.vel = [347.0, 0.0, 0.0];
        }
        let mut flagged = false;
        for _ in 0..40 {
            bodies.out.clear();
            bodies.advance(STEP);
            assert!(bodies.list.iter().any(|b| b.id == id && b.live.is_some()), "a kept car is never broken");
            assert!(super::tests::records(&bodies.out, BROKE).iter().all(|r| r[0] != id), "nor told broken");
            if bodies.list.iter().find(|b| b.id == id).unwrap().live.as_ref().unwrap().wrecked { flagged = true; break; }
        }
        assert!(flagged, "the blow that breaks an unkept car marks a kept one wrecked");
        let flags = |bodies: &mut Bodies| {
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().asleep = false;
            bodies.out.clear();
            bodies.tell_live();
            super::tests::records(&bodies.out, LIVE).iter().flat_map(|r| r.as_chunks::<12>().0.iter().map(|c| c.to_vec()).collect::<Vec<_>>()).find(|c| c[0] == id).map(|c| c[7]).unwrap_or(0)
        };
        assert_ne!(flags(&mut bodies) & 32, 0, "LIVE tells the page it is wrecked");
        assert!(bodies.repair(id) && bodies.set_wear(id, 0.5));
        let b = the(&bodies, id);
        assert!(!b.live.as_ref().unwrap().wrecked && (b.wear - 0.5).abs() < 1e-6, "a repair clears the mark; the wear set after it stays");
        assert_eq!(flags(&mut bodies) & 32, 0, "and LIVE says so");
        assert_eq!(flags(&mut bodies) >> 28, 8, "LIVE tells the wear left spent, in fifteenths: 0.5 of 15 is 8");
        // Unkept again, the same car breaks as any other would.
        assert!(bodies.keep(id, false));
    }

    /// Guardrails for #364: vertical building walls still wreck cars when physical delta-V exceeds their limit,
    /// and a 2-cell bridge/overpass hit from below blocks the car downward instead of pulling it upward.
    #[test]
    fn vertical_wall_crash_still_wrecks_and_overpass_blocks_from_below() {
        let base = 2400;
        // 1. Vertical brick wall head-on: tough=280 at 125 km/h (347 cells/s) and tough=460 at 200 km/h (556 cells/s) both shatter.
        for &(tough, speed) in &[(280.0f32, 347.0f32), (460.0, 556.0)] {
            let mut bodies = Bodies::new();
            let mut runs = Vec::new();
            for dy in -4..=0 {
                for z in 3980..4130 {
                    runs.push(Run { x0: 1200, x1: 1650, y: base + dy, z, kind: kind(ASPHALT, OWN) });
                }
            }
            for dy in 1..=60 {
                for z in 3980..4130 {
                    runs.push(Run { x0: 1500, x1: 1520, y: base + dy, z, kind: kind(BRICK, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(runs), false, None);
            let id = suv_with_tough(&mut bodies, [1430, base + 4, 4045], tough);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.asleep = false;
                b.vel = [speed, 0.0, 0.0];
            }
            let mut broke = false;
            for _ in 0..40 {
                bodies.out.clear();
                bodies.advance(STEP);
                if !bodies.list.iter().any(|b| b.id == id && b.live.is_some()) {
                    broke = true;
                    break;
                }
            }
            assert!(broke, "head-on vertical wall hit at {speed:.0} cells/s must still wreck tough={tough}");
        }

        // 2. Overpass slab (2 cells thick) struck from underneath pushes the car back down, never up through the deck.
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for dy in -2..0 {
            for z in 3980..4130 {
                runs.push(Run { x0: 1350, x1: 1550, y: base + dy, z, kind: kind(ASPHALT, OWN) });
            }
        }
        // Overpass deck at y = base + 30..base + 32 (2 cells thick).
        for dy in 30..32 {
            for z in 3980..4130 {
                runs.push(Run { x0: 1350, x1: 1550, y: base + dy, z, kind: kind(ASPHALT, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = suv_with_tough(&mut bodies, [1420, base + 8, 4045], 460.0);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.asleep = false;
            b.vel = [0.0, 180.0, 0.0];
        }
        let mut max_y = f32::MIN;
        for _ in 0..30 {
            bodies.out.clear();
            bodies.advance(STEP);
            if bodies.list.iter().any(|b| b.id == id) {
                max_y = max_y.max(spot(&bodies, id)[1]);
            }
        }
        assert!(
            max_y < (base + 28) as f32,
            "overpass hit from below must block downward, not pull the car through the deck (max_y={max_y:.1}, deck={})",
            base + 30
        );
    }
}

#[cfg(test)]
mod handling_307_tests {
    use super::*;
    use super::tests::*;
    use super::greenwich_shatter_tests::build_profile;
    use crate::kinds::{ASPHALT, GRASS, OWN, kind};

    /// #307 box 16a: core `rain_intensity` is the single owner of rain wetness for all vehicles — an NPC/resident
    /// car driven only with `drive()` (no page `drive_aux` wetness) gets the same wet grip reduction as a player car.
    #[test]
    fn box16_rain_intensity_applies_to_npc_cars() {
        let drift_slip = |env_rain: f32, page_wetness: Option<f32>| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            run(&mut bodies, 2.2, id, [1.0, 0.0, 0.0]);
            bodies.set_env(Some(0.0), env_rain);
            if let Some(w) = page_wetness {
                bodies.drive_aux(id, 0.0, w, 0.0);
            }
            let mut max_slip = 0.0f32;
            for _ in 0..75 {
                bodies.drive(id, 1.0, 1.0, 1.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                let b = the(&bodies, id);
                let f = turn(b.rot, FRONTS[0]);
                let flat = unit([f[0], 0.0, f[2]]);
                let right = [-flat[2], 0.0, flat[0]];
                let fwd = dot(b.vel, flat);
                let lat = dot(b.vel, right).abs();
                if fwd > 10.0 {
                    max_slip = max_slip.max(lat.atan2(fwd));
                }
            }
            max_slip.to_degrees()
        };
        let dry_npc = drift_slip(0.0, None);
        let wet_npc = drift_slip(1.0, None);
        let wet_player = drift_slip(0.0, Some(1.0));
        assert!(
            wet_npc > dry_npc + 2.0,
            "NPC car under core rain_intensity=1.0 must lose wet grip without page wetness: wet_npc={wet_npc:.2} deg vs dry_npc={dry_npc:.2} deg"
        );
        assert!(
            (wet_npc - wet_player).abs() < 0.5,
            "NPC car under core rain_intensity=1.0 must match player wet grip: wet_npc={wet_npc:.2} deg vs wet_player={wet_player:.2} deg"
        );
    }

    /// #307 box 16b: `drive()` clears `boost_ask` cleanly so boost never sticks when a caller updates driving input
    /// without a follow-up `drive_aux` boost request.
    #[test]
    fn box16_drive_clears_boost_ask() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        assert!(bodies.drive_aux(id, 1.0, f32::NAN, f32::NAN));
        assert!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_ask);
        assert!(bodies.drive(id, 0.5, 0.0, 0.0, false, false));
        assert!(
            !the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().boost_ask,
            "drive() must clear boost_ask when called without a subsequent drive_aux boost"
        );
        for _ in 0..15 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let live = the(&bodies, id).live.as_ref().unwrap();
        assert!(!live.vehicle().unwrap().boost_on && live.vehicle().unwrap().boost_fuel >= 0.99, "cleared boost must not burn fuel: on={}, fuel={:.3}", live.vehicle().unwrap().boost_on, live.vehicle().unwrap().boost_fuel);
    }

    /// #307 box 17a: hill gravity pull is not artificially capped at 15% — a steep 28% San Francisco grade pulls
    /// significantly harder than a 15% grade without double-counting vertical gravity.
    #[test]
    fn box17_steep_sf_grade_above_15_percent_not_capped() {
        let base = 2400;
        let slope_accel_x = |grade: f32| {
            let mut bodies = Bodies::new();
            build_profile(&mut bodies, base, 1200, 1800, -10, 220, |x| {
                (((x - 1200) as f32 * grade).round() as i32).max(0)
            });
            let y0 = base + (250.0 * grade).round() as i32 + 6;
            let id = fleet(&mut bodies, "prius", [1450, y0, 4050]);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
                b.live.as_mut().unwrap().grip = 0.0;
            }
            for _ in 0..30 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
            }
            -the(&bodies, id).vel[0] / (30.0 * STEP)
        };
        let a15 = slope_accel_x(0.15);
        let a28 = slope_accel_x(0.28);
        eprintln!("box17 steep grade accel: 15%={a15:.2} cells/s^2, 28%={a28:.2} cells/s^2");
        assert!(
            a15 > 11.0 && a28 > 21.0 && a28 > a15 * 1.45,
            "28% SF hill pull must not be capped at 15%: a15={a15:.2} cells/s^2, a28={a28:.2} cells/s^2"
        );
    }

    /// #307 box 17b: 3D road-plane gravity pull acts laterally on cross-slopes (not heading-only).
    #[test]
    fn box17_cross_slope_pulls_laterally_downhill() {
        let base = 2400;
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for z in 4000..4180 {
            let top = base + ((z - 4000) as f32 * 0.25).round() as i32;
            for y in (top - 3)..=top {
                runs.push(Run { x0: 1350, x1: 1650, y, z, kind: kind(ASPHALT, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let y0 = base + (90.0f32 * 0.25).round() as i32 + 6;
        let id = fleet(&mut bodies, "prius", [1450, y0, 4082]);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let z_before = spot(&bodies, id)[2];
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
            b.vel = [0.0; 3];
            b.spin = [0.0; 3];
            b.live.as_mut().unwrap().grip = 0.10;
        }
        for _ in 0..48 {
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let b = the(&bodies, id);
        let dz = spot(&bodies, id)[2] - z_before;
        eprintln!("box17 25% cross-slope: vz={:.2} cells/s, dz={dz:.2} cells", b.vel[2]);
        assert!(
            b.vel[2] < -2.5 && dz < -0.5,
            "25% cross-slope must pull a low-grip car downhill laterally (-z): vz={:.2} cells/s, dz={dz:.2} cells",
            b.vel[2]
        );
    }

    /// #307 box 18a: live `Ground` sampling reflects edited surface materials (e.g. a placed GRASS patch over a town
    /// ASPHALT street) instead of reading unedited `city::top`.
    #[test]
    fn box18_edited_ground_reflects_live_material() {
        let mut bodies = Bodies::new();
        let s = street();
        let mut runs = Vec::new();
        for z in (s[2] - 20)..(s[2] + 40) {
            for x in (s[0] - 20)..(s[0] + 80) {
                let g = city::ground(x, z);
                for y in (g - 1)..=(g + 1) {
                    runs.push(Run { x0: x, x1: x + 1, y, z, kind: kind(GRASS, OWN) });
                }
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = car(&mut bodies, [s[0], s[1] + 2, s[2]]);
        run(&mut bodies, 0.6, id, [0.0; 3]);
        let sb = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().surf_base;
        assert!(
            (sb - 0.64).abs() < 0.02,
            "car on edited GRASS patch over asphalt street must read edited grass grip (~0.64), got surf_base={sb:.3}"
        );
    }

    /// #307 box 18b: split-mu (left wheels on ASPHALT, right wheels on GRASS) produces distinct per-wheel grip and
    /// intermediate braking deceleration between uniform grass and uniform asphalt.
    #[test]
    fn box18_split_mu_gives_distinct_per_wheel_grip() {
        let brake_on = |mode: u8| {
            let mut bodies = Bodies::new();
            let mut runs = Vec::new();
            for y in 2398..2400 {
                for z in 3980..4150 {
                    let k = match mode {
                        0 => kind(ASPHALT, OWN),
                        1 => if z >= 4064 { kind(GRASS, OWN) } else { kind(ASPHALT, OWN) },
                        _ => kind(GRASS, OWN),
                    };
                    runs.push(Run { x0: 600, x1: 2000, y, z, kind: k });
                }
            }
            bodies.ground.push(Edit::Runs(runs), false, None);
            // Prius width is 18 cells; low z = 4054 puts COM at z = 4063 (in asphalt), left wheels on asphalt (< 4064), right on grass (>= 4064).
            let id = fleet(&mut bodies, "prius", [760, 2403, 4054]);
            {
                let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
                live.grip = 0.65;
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let live = the(&bodies, id).live.as_ref().unwrap();
            let sb = live.vehicle().unwrap().surf_base;
            let foot_surfs: Vec<f32> = live.feet.iter().map(|f| f.surf).collect();
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [180.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            run(&mut bodies, 0.3, id, [-1.0, 0.0, 0.0]);
            let decel = (180.0 - the(&bodies, id).vel[0]) / 0.3;
            (decel, sb, foot_surfs)
        };
        let (decel_asphalt, sb_asphalt, _) = brake_on(0);
        let (decel_split, sb_split, split_surfs) = brake_on(1);
        let (decel_grass, sb_grass, _) = brake_on(2);
        assert!(
            (sb_asphalt - 1.0).abs() < 0.02 && (sb_split - 0.82).abs() < 0.03 && (sb_grass - 0.64).abs() < 0.02,
            "split-mu mean base grip must sit midway between asphalt and grass: asphalt={sb_asphalt:.3}, split={sb_split:.3}, grass={sb_grass:.3}"
        );
        let (min_w, max_w) = split_surfs.iter().copied().fold((f32::MAX, f32::MIN), |(lo, hi), s| (lo.min(s), hi.max(s)));
        assert!(
            (min_w - 0.64).abs() < 0.02 && (max_w - 1.0).abs() < 0.02,
            "split-mu must give distinct per-wheel grip (left asphalt 1.0 vs right grass 0.64): foot_surfs={split_surfs:?}"
        );
        assert!(
            decel_split < decel_asphalt - 5.0 && decel_split > decel_grass + 5.0,
            "split-mu braking deceleration must sit between grass and asphalt: grass={decel_grass:.2}, split={decel_split:.2}, asphalt={decel_asphalt:.2}"
        );
    }

    /// #307 box 18c: wet grip decreases meaningfully at highway speed vs low speed (hydroplaning), and rain still
    /// reduces grip when an explicit `surface_grip` override is active.
    #[test]
    fn box18_wet_grip_drops_with_speed_and_applies_to_override() {
        let brake_decel = |start_speed: f32, env_rain: f32, grip_override: f32| {
            let mut bodies = Bodies::new();
            bodies.set_env(Some(0.0), env_rain);
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            {
                let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
                live.grip = 0.65;
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            if grip_override > 0.0 {
                bodies.drive_aux(id, 0.0, f32::NAN, grip_override);
            }
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [start_speed, 0.0, 0.0];
            }
            run(&mut bodies, 0.15, id, [-1.0, 0.0, 0.0]);
            (start_speed - the(&bodies, id).vel[0]) / 0.15
        };
        let decel_slow_wet = brake_decel(60.0, 1.0, 0.0);
        let decel_fast_wet = brake_decel(340.0, 1.0, 0.0);
        eprintln!("box18 wet speed decel: 60 cells/s={decel_slow_wet:.2}, 340 cells/s={decel_fast_wet:.2}");
        assert!(
            decel_fast_wet < decel_slow_wet * 0.80,
            "wet braking deceleration must drop at highway speed due to hydroplaning: slow={decel_slow_wet:.2}, fast={decel_fast_wet:.2} cells/s^2"
        );
        let decel_ovr_dry = brake_decel(220.0, 0.0, 1.0);
        let decel_ovr_wet = brake_decel(220.0, 1.0, 1.0);
        eprintln!("box18 override rain decel: dry={decel_ovr_dry:.2}, wet={decel_ovr_wet:.2}");
        assert!(
            decel_ovr_wet < decel_ovr_dry * 0.80,
            "rain must still reduce grip when a surface_grip override is active: dry={decel_ovr_dry:.2}, wet={decel_ovr_wet:.2} cells/s^2"
        );
    }

    /// #307 review fix 1: 12 cars spanning 12 edited sectors at phone-tier `keep_limit = 8` must not thrash
    /// 512 KB `Ground::kept` sectors during per-wheel surface sampling.
    #[test]
    fn box18_edited_sectors_phone_tier_no_kept_thrash() {
        let mut bodies = Bodies::new();
        bodies.ground.set_keep_limit(8);
        let mut runs = Vec::new();
        for y in 2398..2400 {
            for z in 4020..4100 {
                runs.push(Run { x0: 0, x1: 820, y, z, kind: kind(ASPHALT, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let mut ids = Vec::new();
        for i in 0..12i32 {
            let id = fleet(&mut bodies, "prius", [8 + i * 64, 2403, 4050]);
            ids.push(id);
        }
        // Settle wheels onto the edited road and warm `Sector::Bits`.
        for _ in 0..30 {
            for &id in &ids {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            }
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let fills_before = bodies.ground.fills;
        let t0 = std::time::Instant::now();
        for _ in 0..20 {
            for &id in &ids {
                bodies.drive(id, 0.5, 0.0, 0.0, false, false);
            }
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let ms_per_step = t0.elapsed().as_secs_f64() * 1e3 / 20.0;
        let delta_fills = bodies.ground.fills - fills_before;
        let kept_cells = bodies.ground.kept_cells_count();
        eprintln!("box18 12-car phone tier: delta_fills={delta_fills}, kept_cells={kept_cells}, {ms_per_step:.3} ms/step");
        assert!(
            delta_fills <= 12,
            "12 cars across 12 edited sectors at keep_limit=8 must not thrash sector fills: delta_fills={delta_fills}"
        );
        assert_eq!(kept_cells, 0, "per-wheel surface reads must not allocate 512 KB Ground::kept sectors");
        #[cfg(not(debug_assertions))]
        assert!(
            ms_per_step < 0.5,
            "12 cars across 12 edited sectors must stay < 0.5 ms/step in release: got {ms_per_step:.3} ms/step"
        );
    }

    /// #307 review fix 2: diagonal 2-wheel grounding (FL+RR) on a straight 30% grade (zero cross-slope) must not
    /// fabricate a phantom cross-slope that pulls a Prius sideways or rolls a scooter.
    #[test]
    fn box17_diagonal_two_wheel_grounding_no_phantom_cross_slope() {
        let base = 2400;
        let grade = 0.30f32;
        // Part A: Prius on straight 30% grade with only FL (idx 2) + RR (idx 1) grounded.
        {
            let mut bodies = Bodies::new();
            build_profile(&mut bodies, base, 1200, 1800, -10, 220, |x| {
                (((x - 1200) as f32 * grade).round() as i32).max(0)
            });
            let y0 = base + (250.0 * grade).round() as i32 + 6;
            let id = fleet(&mut bodies, "prius", [1450, y0, 4050]);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
                let live = b.live.as_mut().unwrap();
                live.grip = 0.0;
                // Detach RL (0) and FR (3), leaving diagonal FL (2) + RR (1).
                live.vehicle_mut().unwrap().detached_wheels = (1 << 0) | (1 << 3);
                live.feet[0].road = f32::NAN;
                live.feet[3].road = f32::NAN;
            }
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            let dv_z = the(&bodies, id).vel[2];
            eprintln!("box17 diagonal FL+RR Prius on straight 30% grade: dv_z={dv_z:.4} cells/step");
            assert!(
                dv_z.abs() < 0.01,
                "diagonal 2-wheel grounding on straight 30% grade must not pull Prius sideways: dv_z={dv_z:.4}"
            );
        }
        // Part B: 4-wheel upright vehicle on straight 30% grade with only FL (idx 2) + RR (idx 1) grounded stays upright
        // without rolling from a phantom cross-slope.
        {
            let mut bodies = Bodies::new();
            build_profile(&mut bodies, base, 1200, 1800, -10, 220, |x| {
                (((x - 1200) as f32 * grade).round() as i32).max(0)
            });
            let y0 = base + (250.0 * grade).round() as i32 + 6;
            let id = fleet(&mut bodies, "prius", [1450, y0, 4050]);
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().upright = 16.0;
            run(&mut bodies, 1.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
                let live = b.live.as_mut().unwrap();
                live.vehicle_mut().unwrap().detached_wheels = (1 << 0) | (1 << 3);
                live.feet[0].road = f32::NAN;
                live.feet[3].road = f32::NAN;
            }
            let mut max_up_z = 0.0f32;
            for _ in 0..30 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let up = turn(the(&bodies, id).rot, [0.0, 1.0, 0.0]);
                max_up_z = max_up_z.max(up[2].abs());
            }
            eprintln!("box17 diagonal FL+RR upright 4-wheel on straight 30% grade: max |up[2]|={max_up_z:.4}");
            assert!(
                max_up_z < 0.05,
                "diagonal 2-wheel grounding on straight 30% grade must not roll upright vehicle: max |up[2]|={max_up_z:.4}"
            );
        }
    }

    /// #307 review fix 3: `j_offroad` must gate on dry base grip (`w_base < 0.72`), never wet paved `w.surf < 0.72` —
    /// coasting across 165..170 cells/s in rain=1.0 is smooth and wet flat asphalt top speed stays within 2% of dry.
    #[test]
    fn box18_wet_paved_asphalt_no_offroad_cliff_and_keeps_top_speed() {
        // Part A: smooth monotonic deceleration across 170 -> 165 cells/s in rain = 1.0.
        {
            let mut bodies = Bodies::new();
            bodies.set_env(Some(0.0), 1.0);
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [174.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            let mut prev_v = 174.0f32;
            let mut prev_decel: Option<f32> = None;
            let mut max_jump = 0.0f32;
            let mut crossed = false;
            for _ in 0..120 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let v = the(&bodies, id).vel[0];
                let decel = (prev_v - v) / STEP;
                if v <= 171.0 && prev_v >= 162.0 {
                    crossed = true;
                    if let Some(pd) = prev_decel {
                        max_jump = max_jump.max((decel - pd).abs());
                    }
                    prev_decel = Some(decel);
                }
                prev_v = v;
                if v < 160.0 {
                    break;
                }
            }
            eprintln!("box18 rain coast 171->162 cells/s max step decel jump={max_jump:.3} cells/s^2");
            assert!(crossed, "must cross 171..162 cells/s window");
            assert!(
                max_jump < 0.5,
                "wet paved asphalt coasting must not hit a discontinuous j_offroad cliff near 167 cells/s: max_jump={max_jump:.3} cells/s^2"
            );
        }
        // Part B: flat paved asphalt top speed in rain=1.0 stays within 2% of dry.
        let top_at = |rain: f32| {
            let mut bodies = Bodies::new();
            bodies.set_env(Some(0.0), rain);
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            run(&mut bodies, 14.0, id, [1.0, 0.0, 0.0]);
            the(&bodies, id).vel[0]
        };
        let dry_top = top_at(0.0);
        let wet_top = top_at(1.0);
        eprintln!("box18 flat asphalt top speed: dry={dry_top:.2}, wet={wet_top:.2} cells/s");
        assert!(
            wet_top >= dry_top * 0.98,
            "wet flat paved asphalt top speed must stay within 2% of dry: dry={dry_top:.2}, wet={wet_top:.2}"
        );
    }

    /// #307 review fix 4: Prius climbing unedited procedural town main street (`x = 3050..3250, z = 4069`) must keep
    /// `foot.surf == 1.0` across 1-cell street risers and allocate 0 `Ground::kept` sectors.
    #[test]
    fn box18_unedited_town_street_riser_keeps_asphalt_grip_and_zero_kept() {
        let mut bodies = Bodies::new();
        let id = fleet(&mut bodies, "prius", [3050, city::ground(3072, 4069) + 4, 4060]);
        let mut min_surf = 1.0f32;
        for step in 0..460 {
            let go = if step < 40 { 0.0 } else { 0.8 };
            bodies.drive(id, go, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            let live = the(&bodies, id).live.as_ref().unwrap();
            for f in &live.feet {
                if f.road.is_finite() {
                    min_surf = min_surf.min(f.surf);
                }
            }
        }
        let end_x = spot(&bodies, id)[0];
        let kept = bodies.ground.kept_count();
        eprintln!("box18 unedited town hill climb: end_x={end_x:.1}, min_surf={min_surf:.4}, kept={kept}");
        assert!(end_x > 3200.0, "Prius must climb past x=3200 on town main street: end_x={end_x:.1}");
        assert!(
            (min_surf - 1.0).abs() < 1e-4,
            "unedited town street 1-cell risers must keep foot.surf == 1.0 (not drop to EARTH 0.64): min_surf={min_surf:.4}"
        );
        assert_eq!(kept, 0, "unedited town street climb must allocate 0 Ground::kept sectors: kept={kept}");
    }

    /// #307 review fix 5: a one-time `drive_aux` wetness override must clear on `place()`, on `HOLD` expiry (> 1.0 s),
    /// and when `drive_aux` is called with `wetness = NaN` ("follow core `rain_intensity`").
    #[test]
    fn box16_drive_aux_wetness_override_clears_on_place_hold_and_nan() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        bodies.set_env(Some(0.0), 0.0);
        run(&mut bodies, 1.0, id, [0.0; 3]);

        // Path 1: cleared by place().
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        assert!(bodies.drive_aux(id, 0.0, 1.0, f32::NAN));
        bodies.advance(STEP);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().wetness, 1.0);
        assert!(the(&bodies, id).live.as_ref().unwrap().feet.iter().all(|f| !f.road.is_finite() || f.surf < 0.9));
        let p = spot(&bodies, id);
        assert!(bodies.place(id, p, [0.0, 0.0, 0.0, 1.0]));
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().wetness, 0.0, "place() must clear wetness override");
        for _ in 0..10 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        assert!(
            the(&bodies, id).live.as_ref().unwrap().feet.iter().all(|f| !f.road.is_finite() || (f.surf - 1.0).abs() < 1e-4),
            "grounded feet must return to dry grip 1.0 after place()"
        );

        // Path 2: cleared after 1.5 s > HOLD without drive().
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        assert!(bodies.drive_aux(id, 0.0, 1.0, f32::NAN));
        bodies.advance(STEP);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().wetness, 1.0);
        for _ in 0..90 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert_eq!(
            the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().wetness,
            0.0,
            "1.5 s > HOLD without drive() must clear wetness override"
        );
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
        }
        bodies.advance(STEP);
        assert!(
            the(&bodies, id).live.as_ref().unwrap().feet.iter().all(|f| !f.road.is_finite() || (f.surf - 1.0).abs() < 1e-4),
            "grounded feet must return to dry grip 1.0 after HOLD expiry"
        );

        // Path 3: cleared by drive_aux(id, 0.0, NaN, NaN).
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        assert!(bodies.drive_aux(id, 0.0, 1.0, f32::NAN));
        bodies.advance(STEP);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().wetness, 1.0);
        assert!(bodies.drive_aux(id, 0.0, f32::NAN, f32::NAN));
        assert_eq!(
            the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().wetness,
            0.0,
            "drive_aux with wetness=NaN must clear override to follow core rain_intensity"
        );
        bodies.advance(STEP);
        assert!(
            the(&bodies, id).live.as_ref().unwrap().feet.iter().all(|f| !f.road.is_finite() || (f.surf - 1.0).abs() < 1e-4),
            "grounded feet must return to dry grip 1.0 after drive_aux(NaN)"
        );
    }

    #[test]
    fn box18_exposed_crater_floor_at_g_minus_1_reads_earth_not_asphalt() {
        let mut ground = Ground::new();
        // Find a procedural asphalt street column where `city::top` is ASPHALT.
        let (sx, sz) = (-400..=400)
            .step_by(4)
            .find_map(|x| {
                (-400..=400).step_by(4).find_map(|z| {
                    (material(crate::city::top(x, z)) == ASPHALT).then_some((x, z))
                })
            })
            .expect("procedural town should contain an asphalt street");
        let g = crate::city::ground(sx, sz);

        // Unedited column: `y = g` and its intact 1-cell riser face `y = g - 1` both read ASPHALT.
        assert_eq!(material(ground.live_kind_no_alloc(sx, g, sz)), ASPHALT);
        assert_eq!(material(ground.live_kind_no_alloc(sx, g - 1, sz)), ASPHALT);

        // Clear a 1-cell-deep patch at `y = g` (exposing `y = g - 1`, without touching `y = g - 1`).
        ground.push(
            Edit::Runs((-1..=1).map(|dz| crate::scratch::Run { x0: sx - 1, x1: sx + 2, y: g, z: sz + dz, kind: 0 }).collect()),
            true,
            None,
        );
        let cold_patch = material(ground.live_kind_no_alloc(sx, g - 1, sz));
        assert_eq!(cold_patch, EARTH, "exposed floor at y = g - 1 after clearing y = g must read EARTH when cold");
        let warm_patch = material(ground.kind(sx, g - 1, sz));
        assert_eq!(warm_patch, EARTH, "Ground::kind at exposed y = g - 1 must be EARTH");
        let kept_patch = material(ground.live_kind_no_alloc(sx, g - 1, sz));
        assert_eq!(kept_patch, cold_patch, "live_kind_no_alloc must agree across warm kept and cold scan");

        // Also check a blast whose AABB covers `y = g - 1` when `kept` is cold (evicted):
        // every cell in `(sx-4..=sx+4, g-1, sz)` must match `Ground::kind`, including both blown-out (0) and
        // intact crater-floor (`EARTH`) cells.
        let mut ground2 = Ground::new();
        ground2.push(Edit::Ball { centre: [sx, g + 2, sz], radius: 3, kind: 0 }, true, None);
        assert!(ground2.kept.is_empty());
        let mut saw_earth = false;
        let mut saw_air = false;
        for dx in -6..=6 {
            let cold = material(ground2.live_kind_no_alloc(sx + dx, g - 1, sz));
            assert!(ground2.kept.is_empty(), "live_kind_no_alloc must not populate kept");
            let mut ground_ref = Ground::new();
            ground_ref.push(Edit::Ball { centre: [sx, g + 2, sz], radius: 3, kind: 0 }, true, None);
            let warm = material(ground_ref.kind(sx + dx, g - 1, sz));
            assert_eq!(cold, warm, "cold blast crater at dx={dx}, y=g-1 must match Ground::kind");
            if cold == EARTH { saw_earth = true; }
            if cold == 0 { saw_air = true; }
        }
        assert!(saw_earth && saw_air, "blast profile across y = g - 1 should exercise both blown-out air and intact EARTH floor");
    }

    #[test]
    fn box18_bay_pack_drop_invalidates_foot_surface_cache() {
        struct BayReset;
        impl Drop for BayReset {
            fn drop(&mut self) {
                crate::bay::clear();
            }
        }
        let _reset = BayReset;
        crate::bay::clear();

        let load_flat_pack = |gstep: i32, gw: i32, tstep: i32, tw: i32, cls: u8| {
            let wide = (gw - 1) * gstep;
            let mut bytes = Vec::new();
            for w in [0x3159_4142i32, 0, 0, wide, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
                bytes.extend(w.to_le_bytes());
            }
            for _ in 0..(gw * gw) {
                bytes.extend(20i16.to_le_bytes());
            }
            for _ in 0..(tw * tw) {
                bytes.extend(20i16.to_le_bytes());
            }
            bytes.extend(vec![cls; (tw * tw) as usize]);
            bytes.extend(vec![0u8; (tw * tw) as usize]);
            let ptr = crate::bay::room(bytes.len());
            // SAFETY: `bay::room(bytes.len())` returns a writable slice of `bytes.len()` bytes in thread-local `ROOM`.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()); }
            assert!(crate::bay::load() > 0, "synthetic Bay pack should load");
        };

        // Load a coarse GRASS pack (`cls = 2`) and a fine ROAD pack (`cls = 0`) covering `(0..=160, 0..=160)` at `y = 20`.
        load_flat_pack(40, 5, 10, 17, 2);
        load_flat_pack(10, 17, 5, 33, 0);

        let mut bodies = Bodies::new();
        let id = fleet(&mut bodies, "prius", [80, 22, 80]);
        for _ in 0..30 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let asphalt_surf: Vec<f32> = the(&bodies, id).live.as_ref().unwrap().feet.iter().filter(|f| f.road.is_finite()).map(|f| f.surf).collect();
        assert!(!asphalt_surf.is_empty() && asphalt_surf.iter().all(|&s| (s - 1.0).abs() < 1e-3),
            "fine ROAD Bay pack should yield asphalt grip 1.0, got {asphalt_surf:?}");

        // Drop the fine ROAD pack so the underlying coarse GRASS pack answers without changing `ground.edit_gen` or `bay::on()`.
        let edit_gen_before = bodies.ground.edit_gen;
        assert_eq!(crate::bay::drop(0, 0, 10), 1);
        assert_eq!(bodies.ground.edit_gen, edit_gen_before);
        assert!(crate::bay::on());
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
        }
        bodies.advance(STEP);
        let grass_surf: Vec<f32> = the(&bodies, id).live.as_ref().unwrap().feet.iter().filter(|f| f.road.is_finite()).map(|f| f.surf).collect();
        assert!(!grass_surf.is_empty() && grass_surf.iter().all(|&s| (s - 0.64).abs() < 1e-3),
            "dropping fine ROAD Bay pack must invalidate per-foot surface cache to coarse GRASS 0.64, got {grass_surf:?}");
    }

    /// #307 PR #559 Finding 1: a rear-heavy 2-foot upright two-wheeler (`xFrac = 0.40..0.45`, as with a rear cargo
    /// rack or lighter front paint) must settle to static pitch/weight equilibrium (`press_r * b ≈ press_f * a`)
    /// instead of fighting upright pitch-lock, and must hold clean full-lock turns with zero backwards spinout,
    /// as well as surviving hard braking and a steep 25% SF hill without endo or wheelie-over.
    #[test]
    fn rear_heavy_two_wheeler_reaches_pitch_equilibrium_and_corners_without_spinout() {
        let spawn_rear_heavy_scooter = |bodies: &mut Bodies, low: [i32; 3]| {
            let size = [14usize, 13, 7];
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for y in 0..1 {
                for z in 0..size[2] {
                    for x in 0..size[0] {
                        cells[x + size[0] * (z + size[2] * y)] = 0;
                    }
                }
            }
            // Add solid rear cargo mass behind the rear axle to pull COM rearward to xFrac ~ 0.41.
            for y in 2..8 {
                for z in 1..6 {
                    for x in 0..4 {
                        cells[x + size[0] * (z + size[2] * y)] = kind(crate::kinds::STEEL, OWN);
                    }
                }
            }
            let id = bodies.spawn(cells, size, low, false);
            let cz = size[2] as f32 * 0.5;
            let numbers = vec![
                0.0, 0.88, 72.0, 165.0, 0.68, 0.0, 0.0, 16.0, 0.0, 0.0, 320.0,
                2.8, 2.2, cz, 4.5, 0.0, 1.0,
                11.2, 2.2, cz, 4.5, 1.0, 0.0,
            ];
            assert!(bodies.motor(id, &numbers));
            id
        };

        // Part A: static weight equilibrium `press_r * b ≈ press_f * a` + clean full-lock turn at ~80% top.
        let mut bodies = Bodies::new();
        let low = skidpad(&mut bodies);
        let id = spawn_rear_heavy_scooter(&mut bodies, low);
        let (x_frac, b_lever, a_lever) = {
            let b = the(&bodies, id);
            let live = b.live.as_ref().unwrap();
            let xr = live.feet[0].at[0];
            let xf = live.feet[1].at[0];
            let b_lev = b.com[0] - xr;
            let a_lev = xf - b.com[0];
            (b_lev / (xf - xr), b_lev, a_lev)
        };
        assert!(
            (0.38..=0.45).contains(&x_frac),
            "fixture COM xFrac must lie in 0.38..=0.45 (got {x_frac:.3})"
        );
        run(&mut bodies, 1.5, id, [0.0; 3]);
        {
            let b = the(&bodies, id);
            let live = b.live.as_ref().unwrap();
            let mass = 1.0 / b.inv_mass;
            let weight = mass * G * live.fall.max(0.05);
            let spring_force = |f: &Foot| {
                let k_s = weight / (2.0 * SAG * f.reach);
                let more = (f.pressed - SAG * f.reach).max(0.0);
                let stop = k_s * more * more / (STOP * f.reach);
                (k_s * f.pressed + stop).clamp(0.0, weight * 2.0)
            };
            let press_r = spring_force(&live.feet[0]);
            let press_f = spring_force(&live.feet[1]);
            let moment_r = press_r * b_lever;
            let moment_f = press_f * a_lever;
            let rel_err = (moment_r - moment_f).abs() / moment_r.max(moment_f).max(1e-3);
            eprintln!(
                "rear-heavy scooter (xFrac={x_frac:.3}): press_r={press_r:.1}, press_f={press_f:.1}, press_r*b={moment_r:.1} vs press_f*a={moment_f:.1} (err={:.2}%)",
                rel_err * 100.0
            );
            assert!(
                rel_err < 0.05 && press_r > press_f * 1.15,
                "grounded 2-wheeler must settle to static weight equilibrium press_r*b ≈ press_f*a: err={:.2}%, press_r={press_r:.1}, press_f={press_f:.1}",
                rel_err * 100.0
            );
        }

        // Accelerate to ~80% top, then hold full-lock turn for 3.0 s.
        for _ in 0..180 {
            bodies.drive(id, 0.85, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if the(&bodies, id).vel[0] >= 132.0 { break; }
        }
        let mut min_rolls = f32::MAX;
        let mut max_yaw_rate = 0.0f32;
        let mut min_up_y = 1.0f32;
        let mut min_on = 99u32;
        let mut yaw_flips = 0usize;
        let mut prev_sign = 0.0f32;
        for _ in 0..180 {
            bodies.drive(id, 0.8, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let live = b.live.as_ref().unwrap();
            let f = turn(b.rot, FRONTS[0]);
            let flat = unit([f[0], 0.0, f[2]]);
            let rolls = dot(b.vel, flat);
            let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
            min_rolls = min_rolls.min(rolls);
            max_yaw_rate = max_yaw_rate.max(b.spin[1].abs());
            min_up_y = min_up_y.min(up_y);
            min_on = min_on.min(live.on);
            if b.spin[1].abs() > 0.15 {
                let sg = b.spin[1].signum();
                if prev_sign != 0.0 && sg != prev_sign { yaw_flips += 1; }
                prev_sign = sg;
            }
        }
        eprintln!(
            "rear-heavy scooter full-lock 3s: min_rolls={min_rolls:.1}, max_yaw={max_yaw_rate:.2} rad/s ({:.0} deg/s), min_up_y={min_up_y:.3}, min_on={min_on}, flips={yaw_flips}",
            max_yaw_rate.to_degrees()
        );
        assert!(min_rolls > 30.0, "must never spin out backwards: min_rolls={min_rolls:.1}");
        assert!(max_yaw_rate < 4.5, "yaw rate must stay bounded (no 450-575 deg/s spinout): max={max_yaw_rate:.2} rad/s");
        assert_eq!(yaw_flips, 0, "must have zero yaw sign flips");
        assert!(min_up_y > 0.85 && min_on == 2, "must stay upright & grounded: min_up_y={min_up_y:.3}, min_on={min_on}");

        // Part B: hard braking from top speed & steep 25% hill climb stay upright (no endo / wheelie-over).
        let mut bodies_hill = Bodies::new();
        let base = 2400;
        build_profile(&mut bodies_hill, base, 1000, 1600, -10, 220, |x| {
            if x <= 1200 { 0 } else { (((x - 1200) as f32 * 0.25).round() as i32).min(75) }
        });
        let hid = spawn_rear_heavy_scooter(&mut bodies_hill, [1080, base + 3, 4050]);
        run(&mut bodies_hill, 0.8, hid, [0.0; 3]);
        let mut hill_min_up = 1.0f32;
        for _ in 0..360 {
            bodies_hill.drive(hid, 1.0, 0.0, 0.0, false, false);
            bodies_hill.out.clear();
            bodies_hill.advance(1.0 / 60.0);
            hill_min_up = hill_min_up.min(turn(the(&bodies_hill, hid).rot, [0.0, 1.0, 0.0])[1]);
        }
        let hill_x = spot(&bodies_hill, hid)[0];
        assert!(hill_x > 1400.0 && hill_min_up > 0.80, "rear-heavy scooter must climb 25% hill cleanly without wheelie-over: x={hill_x:.1}, min_up_y={hill_min_up:.3}");

        // Hard braking from speed on flat.
        for _ in 0..180 {
            bodies.drive(id, -1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let up_y = turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1];
            assert!(up_y > 0.85, "hard braking must not endo two-wheeler: up_y={up_y:.3}");
        }
    }

    /// #307 PR #559 Finding 3: `lateral_effective_mass` must be continuous across `share * row_sum = 1.85`
    /// (zero step discontinuity), untouched below 1.85 for cars, and strictly guarantee Jacobi convergence
    /// (`lat_mass * row_sum < 2.0` everywhere, `<= 1.0` for upright two-wheelers).
    #[test]
    fn lateral_effective_mass_is_continuous_across_gershgorin_threshold() {
        let share = 100.0f32;
        let mut prev_car = lateral_effective_mass(share, 0.5 / share, 0.0);
        let mut prev_upright = lateral_effective_mass(share, 0.5 / share, 16.0);
        let mut max_jump_car = 0.0f32;
        let mut max_jump_upright = 0.0f32;
        for step in 1..=700 {
            let ratio = 0.5 + step as f32 * 0.005;
            let row_sum = ratio / share;
            let m_car = lateral_effective_mass(share, row_sum, 0.0);
            let m_up = lateral_effective_mass(share, row_sum, 16.0);
            if ratio <= 1.85 {
                assert!((m_car - share).abs() < 1e-5, "cars below 1.85 must stay at share: ratio={ratio}, m={m_car}");
            }
            assert!(m_car * row_sum <= 1.85 + 1e-5, "car Jacobi spectral bound must stay <= 1.85 < 2.0: {}", m_car * row_sum);
            assert!(m_up * row_sum <= 1.0 + 1e-5, "upright Jacobi bound must stay <= 1.0: {}", m_up * row_sum);
            max_jump_car = max_jump_car.max((m_car - prev_car).abs() / share);
            max_jump_upright = max_jump_upright.max((m_up - prev_upright).abs() / share);
            prev_car = m_car;
            prev_upright = m_up;
        }
        assert!(max_jump_car < 0.01, "car lat_mass must be continuous across 1.85 (no 46% cliff): max_step_jump={:.4}", max_jump_car);
        assert!(max_jump_upright < 0.01, "upright lat_mass must be continuous: max_step_jump={:.4}", max_jump_upright);
    }

    /// #307 box 13: combined-slip friction ellipse caps `(J_long / long_cap)^2 + (J_lat / lat_cap)^2 <= 1.0` on every
    /// wheel every step, and slamming full brakes mid-corner visibly trades lateral grip for braking (widening
    /// instantaneous turn radius vs coasting-while-cornering).
    #[test]
    fn box13_friction_circle_caps_combined_grip_and_trail_braking_widens_turn() {
        // Part A: combined-slip ellipse invariant holds across braking+turning, WOT+turning, and handbrake drift.
        for &(go, turn_in, hb) in &[(-1.0f32, 1.0f32, 0.0f32), (1.0, 1.0, 0.0), (1.0, 1.0, 1.0)] {
            let mut bodies = Bodies::new();
            let low = skidpad(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [210.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            let mut peak_ellipse = 0.0f32;
            for _ in 0..90 {
                bodies.drive(id, go, turn_in, hb, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let e = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().last_max_ellipse;
                assert!(
                    e <= 1.0 + 1e-4,
                    "combined-slip ellipse exceeded 1.0 (go={go}, turn={turn_in}, hb={hb}): {e:.5}"
                );
                peak_ellipse = peak_ellipse.max(e);
            }
            assert!(
                peak_ellipse >= 0.98,
                "maneuver (go={go}, turn={turn_in}, hb={hb}) must actually saturate the friction ellipse: peak={peak_ellipse:.4}"
            );
        }

        // Part B: slamming full brakes mid-corner trades cornering grip for braking, reducing lateral g and
        // widening instantaneous turn radius (v^2 / a_lat) compared to coasting into the same corner.
        let corner_entry = |go: f32| {
            let mut bodies = Bodies::new();
            let low = skidpad(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [220.0, 0.0, 0.0];
                b.spin = [0.0; 3];
                b.live.as_mut().unwrap().vehicle_mut().unwrap().steer_now = 1.0;
            }
            let mut lat_g_sum = 0.0f32;
            let mut radius_sum = 0.0f32;
            let mut samples = 0usize;
            for step in 0..48 {
                let v_before = the(&bodies, id).vel;
                bodies.drive(id, go, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                if (12..36).contains(&step) {
                    let b = the(&bodies, id);
                    let v = (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt();
                    let dv_x = (b.vel[0] - v_before[0]) / STEP;
                    let dv_z = (b.vel[2] - v_before[2]) / STEP;
                    // Perpendicular (centripetal) acceleration = |v x a| / |v|.
                    let a_lat = (b.vel[0] * dv_z - b.vel[2] * dv_x).abs() / v.max(1.0);
                    if a_lat > 1.0 {
                        lat_g_sum += a_lat / G;
                        radius_sum += (v * v) / a_lat;
                        samples += 1;
                    }
                }
            }
            (lat_g_sum / samples.max(1) as f32, radius_sum / samples.max(1) as f32)
        };
        let (coast_lat_g, coast_r) = corner_entry(0.0);
        let (brake_lat_g, brake_r) = corner_entry(-1.0);
        eprintln!(
            "box13 corner entry: coast lat_g={coast_lat_g:.3}g (R={coast_r:.1}), full brake lat_g={brake_lat_g:.3}g (R={brake_r:.1})"
        );
        assert!(
            brake_lat_g < coast_lat_g * 0.80,
            "full braking mid-corner must trade lateral grip for braking: brake={brake_lat_g:.3}g vs coast={coast_lat_g:.3}g"
        );
        assert!(
            brake_r > coast_r * 1.15,
            "full braking mid-corner must widen instantaneous turn radius vs coasting: brake R={brake_r:.1} vs coast R={coast_r:.1}"
        );
    }

    /// #307 box 14: un-driven (`!told`) cars and recently struck vehicles preserve collision-imparted spin without
    /// yaw-settle or airborne damping overriding `b.spin`.
    #[test]
    fn box14_undriven_car_keeps_collision_spin_without_yaw_settle_override() {
        // Part A: un-driven (`!told`) grounded car with zero tyre grip must retain its yaw spin at natural
        // solver damping (`~exp(-0.4*t)`), never killed by motor yaw-settle (`~exp(-2.6*t)`).
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0, 2.0, 0.0];
                let live = b.live.as_mut().unwrap();
                live.heard = HOLD + 1.0; // un-driven (!told)
                live.grip = 0.0; // isolate motor yaw-settle from tyre friction
            }
            for _ in 0..120 {
                bodies.out.clear();
                bodies.advance(STEP);
            }
            let spin_y = the(&bodies, id).spin[1];
            eprintln!("box14 un-driven (!told) grounded yaw spin after 1.0 s (init 2.0): {spin_y:.3} rad/s");
            assert!(
                spin_y > 1.20,
                "un-driven car must not run motor yaw-settle (expected ~1.34 rad/s from 0.4/s damping, got {spin_y:.3})"
            );
        }

        // Part B: un-driven (`!told`) airborne car retains pitch/roll tumble from blast/collision without airborne damp.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, [low[0], low[1] + 180, low[2]]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0, 40.0, 0.0];
                b.spin = [2.5, 0.0, 2.0];
                b.live.as_mut().unwrap().heard = HOLD + 1.0;
            }
            for _ in 0..60 {
                bodies.out.clear();
                bodies.advance(STEP);
            }
            let s = the(&bodies, id).spin;
            let mag_xz = (s[0] * s[0] + s[2] * s[2]).sqrt();
            let init_xz = (2.5f32 * 2.5 + 2.0 * 2.0).sqrt();
            eprintln!("box14 un-driven airborne pitch/roll after 0.5 s: {mag_xz:.3} / {init_xz:.3}");
            assert!(
                mag_xz > init_xz * 0.72,
                "un-driven airborne car must not apply driven airborne damp: {mag_xz:.3} vs init {init_xz:.3}"
            );
        }

        // Part C: off-center physical collision on a driven car going straight (`drive(0, 0, 0)`) sets impact_cool
        // and preserves collision rebound spin without yaw-settle erasing it immediately after impact.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.live.as_mut().unwrap().grip = 0.05; // low grip so yaw-settle vs rebound is unmistakable
            }
            let p = spot(&bodies, id);
            // Throw a heavy steel ball into the front-right fender to impart yaw spin.
            bodies.throw_ball([p[0] + 18.0, p[1], p[2] + 35.0], [0.0, 0.0, -320.0], 4, kind(crate::kinds::STEEL, OWN));
            let mut hit_spin = 0.0f32;
            let mut hit_step = None;
            for step in 0..80 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let sy = the(&bodies, id).spin[1].abs();
                if hit_step.is_none() && sy > 0.25 {
                    hit_spin = sy;
                    hit_step = Some(step);
                }
                if let Some(hs) = hit_step {
                    if step == hs + 24 {
                        // 0.20 s after impact: yaw-settle must still be yielding to collision spin.
                        let after_spin = the(&bodies, id).spin[1].abs();
                        eprintln!("box14 collision spin: at hit={hit_spin:.3}, +0.20s={after_spin:.3} rad/s");
                        assert!(
                            after_spin > hit_spin * 0.70,
                            "recent collision spin must not be erased by yaw-settle: hit={hit_spin:.3}, +0.20s={after_spin:.3}"
                        );
                        break;
                    }
                }
            }
            assert!(hit_step.is_some(), "off-center steel ball hit must impart measurable yaw spin");
        }
    }

    /// #307 box 15: squat, dive, and cornering roll emerge from physical load transfer & spring-coupled anti-roll
    /// bars (zero scripted `b.spin` pitch/roll injection), `heavy` anti-roll bars stiffen roll physically, and no
    /// vehicle flips on dry or wet full-lock cornering.
    #[test]
    fn box15_physical_load_transfer_squat_dive_roll_without_scripted_spin_and_no_flip() {
        // Part A: zero tyre grip produces zero phantom squat/dive even when chassis speed changes (proves no scripted
        // acceleration-to-spin lean injection).
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.live.as_mut().unwrap().grip = 0.0;
            }
            let pitch0 = turn(the(&bodies, id).rot, FRONTS[0])[1];
            let mut max_dpitch = 0.0f32;
            for _ in 0..30 {
                {
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    b.vel[0] += 1.5; // external COM acceleration with zero tyre force
                }
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let pitch = turn(the(&bodies, id).rot, FRONTS[0])[1];
                max_dpitch = max_dpitch.max((pitch - pitch0).abs());
            }
            assert!(
                max_dpitch < 0.004,
                "zero-grip COM acceleration must not inject scripted pitch lean: max_dpitch={max_dpitch:.5}"
            );
        }

        // Part B: real tyres produce physical spring load transfer on launch (rear squat), braking (front dive),
        // and cornering (outward roll), and explicit `heavy` anti-roll bar stiffness reduces cornering roll.
        let measure_corner_roll = |heavy: f32| {
            let mut bodies = Bodies::new();
            let low = skidpad(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            assert!(bodies.set_traits(id, 0.0, heavy));
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [200.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            let mut max_roll = 0.0f32;
            for _ in 0..60 {
                bodies.drive(id, 0.6, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                let b = the(&bodies, id);
                let up = turn(b.rot, [0.0, 1.0, 0.0]);
                let f = turn(b.rot, FRONTS[0]);
                let flat = unit([f[0], 0.0, f[2]]);
                let r = [-flat[2], 0.0, flat[0]];
                max_roll = max_roll.max(dot(up, r).abs());
            }
            max_roll
        };
        let roll_light = measure_corner_roll(0.0);
        let roll_heavy = measure_corner_roll(0.9);
        eprintln!("box15 physical ARB roll: heavy=0.0 -> {roll_light:.4} rad, heavy=0.9 -> {roll_heavy:.4} rad");
        assert!(roll_light > 0.015, "car must exhibit real physical cornering roll: {roll_light:.4}");
        assert!(
            roll_heavy < roll_light * 0.70,
            "physical anti-roll bar for heavy=0.9 must visibly reduce roll vs heavy=0.0: {roll_heavy:.4} vs {roll_light:.4}"
        );

        // Part C: no flips across prius, turbo, stock car, fast car, bus, kart, scooter, moped on dry & wet full-lock turns.
        let spawn_kart = |bodies: &mut Bodies, low: [i32; 3]| {
            let size = [18usize, 6, 12];
            let cells = shell(size, kind(crate::kinds::STEEL, OWN));
            let id = bodies.spawn(cells, size, low, false);
            let mut n = vec![0.0, 1.25, 80.0, 260.0, 0.65, 0.0, 0.0, 0.0, 0.0, 0.0, 300.0];
            for (x, z, front) in [(3.5, 1.0, false), (3.5, 11.0, false), (14.5, 1.0, true), (14.5, 11.0, true)] {
                n.extend([x, 1.5, z, 3.5, front as u32 as f32, (!front) as u32 as f32]);
            }
            n.extend([0.9, 0.0]);
            assert!(bodies.motor(id, &n));
            id
        };
        let spawn_bus = |bodies: &mut Bodies, low: [i32; 3]| {
            let size = [72usize, 18, 22];
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for y in 0..2 { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
            let id = bodies.spawn(cells, size, low, false);
            let mut n = vec![0.0, 1.35, 70.0, 265.0, 0.45, 0.0, 0.0, 0.0, 0.0, 0.0, 720.0];
            for (x, z, front) in [(10.0, 2.5, false), (10.0, 19.5, false), (62.0, 2.5, true), (62.0, 19.5, true)] {
                n.extend([x, 4.0, z, 7.0, front as u32 as f32, (!front) as u32 as f32]);
            }
            n.extend([0.0, 1.0]);
            assert!(bodies.motor(id, &n));
            id
        };
        for &rain in &[0.0f32, 1.0] {
            for name in ["prius", "turbo", "stock", "fast", "bus", "kart", "scooter", "moped"] {
                let mut bodies = Bodies::new();
                bodies.set_env(Some(0.0), rain);
                let low = skidpad(&mut bodies);
                let id = match name {
                    "stock" => car(&mut bodies, low),
                    "fast" => fast_car(&mut bodies, low, 2),
                    "bus" => spawn_bus(&mut bodies, low),
                    "kart" => spawn_kart(&mut bodies, low),
                    _ => fleet(&mut bodies, name, low),
                };
                run(&mut bodies, 1.0, id, [0.0; 3]);
                let entry_v = (the(&bodies, id).live.as_ref().unwrap().top * 0.78).min(300.0);
                {
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    b.rouse();
                    b.vel = [entry_v, 0.0, 0.0];
                    b.spin = [0.0; 3];
                }
                let mut min_up_y = 1.0f32;
                for _ in 0..120 {
                    bodies.drive(id, 0.9, 1.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    min_up_y = min_up_y.min(turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1]);
                }
                assert!(
                    min_up_y > 0.82,
                    "{name} (rain={rain}) must not flip on full-lock cornering: min_up_y={min_up_y:.3}"
                );
            }
        }
    }

    /// #307 box 19: `sport` and `heavy` handling traits are explicit on `Live` and decoupled from `top` and
    /// `wheelbase` — changing `top` alone does not alter steering ramp, engine braking, or roll stiffness.
    #[test]
    fn box19_explicit_sport_and_heavy_traits_independent_of_top_speed() {
        let make_custom = |bodies: &mut Bodies, low: [i32; 3], top: f32, traits: Option<(f32, f32)>, long_wb: bool| {
            let size = if long_wb { [72usize, 18, 22] } else { [45usize, 15, 18] };
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for y in 0..2 { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
            let id = bodies.spawn(cells, size, low, false);
            let mut n = vec![0.0, 1.1, 60.0, top, 0.60, 0.0, 0.0, 0.0, 0.0, 0.0, 440.0];
            let (xr, xf, z0, z1, fy, reach) = if long_wb {
                (10.0, 62.0, 2.5, 19.5, 4.0, 7.0)
            } else {
                (9.2, 35.0, 1.0, 17.0, 3.1, 5.8)
            };
            for (x, z, front) in [(xr, z0, false), (xr, z1, false), (xf, z0, true), (xf, z1, true)] {
                n.extend([x, fy, z, reach, front as u32 as f32, (!front) as u32 as f32]);
            }
            if let Some((sport, heavy)) = traits {
                n.extend([sport, heavy]);
            }
            assert!(bodies.motor(id, &n));
            id
        };

        // 1. Legacy motor (omitting trailing traits) defaults to sport=0, heavy=0 regardless of top=650 or wheelbase=52.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = make_custom(&mut bodies, low, 650.0, None, true);
            let live = the(&bodies, id).live.as_ref().unwrap();
            assert_eq!(live.vehicle().unwrap().sport, 0.0, "legacy motor must not infer sport from top=650");
            assert_eq!(live.vehicle().unwrap().heavy, 0.0, "legacy motor must not infer heavy from wheelbase=52");
        }

        // 2. Changing `top` (220 vs 650) with identical explicit `sport=0.2, heavy=0.0` produces identical standstill
        // steering ramp, whereas changing explicit `sport` (0.0 -> 1.0) at the same `top` visibly speeds turn-in.
        let steer_after_ramp = |top: f32, sport: f32, heavy: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = make_custom(&mut bodies, low, top, Some((sport, heavy)), false);
            run(&mut bodies, 0.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
            }
            for _ in 0..10 {
                bodies.drive(id, 0.0, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().steer_rad
        };
        let s_low_top = steer_after_ramp(220.0, 0.2, 0.0);
        let s_high_top = steer_after_ramp(650.0, 0.2, 0.0);
        let s_sport0 = steer_after_ramp(350.0, 0.0, 0.0);
        let s_sport1 = steer_after_ramp(350.0, 1.0, 0.0);
        eprintln!(
            "box19 steer ramp: top=220 -> {s_low_top:.5}, top=650 -> {s_high_top:.5} | sport=0 -> {s_sport0:.5}, sport=1 -> {s_sport1:.5}"
        );
        assert!(
            (s_low_top - s_high_top).abs() < 1e-4,
            "retuning top must not change explicit sport steering ramp: top=220 ({s_low_top:.5}) vs top=650 ({s_high_top:.5})"
        );
        assert!(
            s_sport1 > s_sport0 * 1.15,
            "explicit sport=1.0 must turn in faster than sport=0.0 at same top: {s_sport1:.5} vs {s_sport0:.5}"
        );

        // 3. On a long-wheelbase bus chassis (wb=52), engine braking and cornering roll depend on explicit `heavy`,
        // NOT on `top` (180 vs 500) or wheelbase.
        let coast_drop = |top: f32, heavy: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = make_custom(&mut bodies, low, top, Some((0.0, heavy)), true);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [180.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            180.0 - the(&bodies, id).vel[0]
        };
        let d_top180_h0 = coast_drop(180.0, 0.0);
        let d_top500_h0 = coast_drop(500.0, 0.0);
        let d_top500_h1 = coast_drop(500.0, 1.0);
        eprintln!(
            "box19 bus coast drop: top=180 h=0 -> {d_top180_h0:.2}, top=500 h=0 -> {d_top500_h0:.2}, top=500 h=1 -> {d_top500_h1:.2}"
        );
        assert!(
            (d_top180_h0 - d_top500_h0).abs() < 0.2,
            "retuning top on long wheelbase must not alter engine braking when heavy=0: {d_top180_h0:.2} vs {d_top500_h0:.2}"
        );
        assert!(
            d_top500_h1 < d_top500_h0 * 0.78,
            "explicit heavy=1.0 must reduce engine braking independently of top: {d_top500_h1:.2} vs {d_top500_h0:.2}"
        );
    }

    /// #307 review finding 1: rollover recovery must not self-abort via `impact_cool` from its own roof-edge ground
    /// contacts on `prius` and `turbo` under either steer or throttle recovery, while external body-vs-body impacts
    /// and blasts mid-rollover still abort recovery cleanly.
    #[test]
    fn rollover_recovery_rights_fleet_without_self_abort_and_aborts_on_external_hit() {
        // Part A: prius and turbo recover cleanly onto wheels with BOTH steer (`turn=1`) and throttle (`go=1`),
        // with zero `impact_cool` self-abort resets of `overturned`.
        for vehicle in ["prius", "turbo"] {
            for (mode, cmd, duration) in [
                ("steer", [0.0f32, 1.0, 0.0], 3.0f32),
                ("throttle", [1.0f32, 0.0, 0.0], 4.5f32),
            ] {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, vehicle, low);
                let pos = spot(&bodies, id);
                assert!(bodies.place(id, [pos[0], low[1] as f32 + 8.0, pos[2]], [1.0, 0.0, 0.0, 0.0]));
                let _ = run(&mut bodies, 0.9, id, [0.0; 3]);
                let before_up = turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1];
                assert!(
                    before_up < -0.5,
                    "{vehicle} ({mode}) should settle upside down before recovery (up.y={before_up:.3})"
                );
                let mut resets = 0u32;
                let mut prev_ov = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().overturned;
                let steps = (duration / (1.0 / 60.0)).round() as usize;
                for _ in 0..steps {
                    bodies.drive(id, cmd[0], cmd[1], cmd[2], false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    let b = the(&bodies, id);
                    let l = b.live.as_ref().unwrap();
                    let ov = l.vehicle().unwrap().overturned;
                    if prev_ov >= 0.35 && ov == 0.0 && l.on == 0 && turn(b.rot, [0.0, 1.0, 0.0])[1] < 0.45 {
                        resets += 1;
                    }
                    prev_ov = ov;
                }
                let after = the(&bodies, id);
                let after_up = turn(after.rot, [0.0, 1.0, 0.0])[1];
                let after_on = after.live.as_ref().unwrap().on;
                eprintln!("rollover {vehicle} ({mode}): up.y {before_up:.3} -> {after_up:.3}, on={after_on}, resets={resets}");
                assert_eq!(
                    resets, 0,
                    "{vehicle} ({mode}) must not self-abort rollover via impact_cool from ground contact"
                );
                assert!(
                    after_up > 0.85,
                    "{vehicle} ({mode}) must recover cleanly onto its wheels (up.y={after_up:.3})"
                );
                assert!(
                    after_on >= 2,
                    "{vehicle} ({mode}) should land on its wheels after recovery (on={after_on})"
                );
            }
        }

        // Part B: body-vs-body collision mid-rollover arms `impact_cool` and aborts `overturned`.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            let pos = spot(&bodies, id);
            assert!(bodies.place(id, [pos[0], low[1] as f32 + 8.0, pos[2]], [1.0, 0.0, 0.0, 0.0]));
            let _ = run(&mut bodies, 1.4, id, [0.0; 3]);
            // Engage steer briefly so rollover is actively underway before the collision hits.
            let _ = run(&mut bodies, 0.1, id, [0.0, 1.0, 0.0]);
            assert!(
                the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().overturned >= 0.35,
                "prius mid-rollover should have armed overturned >= 0.35 (got {})",
                the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().overturned
            );
            let p = spot(&bodies, id);
            bodies.throw_ball([p[0] + 5.0, p[1] + 2.0, p[2] + 22.0], [0.0, 0.0, -240.0], 4, kind(crate::kinds::STEEL, OWN));
            let mut aborted = false;
            for _ in 0..40 {
                bodies.drive(id, 0.0, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let live = the(&bodies, id).live.as_ref().unwrap();
                if live.impact_cool > 0.0 {
                    // One more step so Live::step observes `impact_cool > 0.0` and resets `overturned`.
                    bodies.drive(id, 0.0, 1.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(STEP);
                    let live_after = the(&bodies, id).live.as_ref().unwrap();
                    assert_eq!(
                        live_after.vehicle().unwrap().overturned, 0.0,
                        "body-vs-body collision mid-rollover must reset overturned to 0.0"
                    );
                    aborted = true;
                    break;
                }
            }
            assert!(aborted, "body-vs-body collision mid-rollover must arm impact_cool and abort recovery");
        }

        // Part C: blast (`shove`) mid-rollover arms `impact_cool` and aborts `overturned`.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "turbo", low);
            let pos = spot(&bodies, id);
            assert!(bodies.place(id, [pos[0], low[1] as f32 + 8.0, pos[2]], [1.0, 0.0, 0.0, 0.0]));
            let _ = run(&mut bodies, 1.4, id, [0.0; 3]);
            let _ = run(&mut bodies, 0.1, id, [0.0, 1.0, 0.0]);
            assert!(
                the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().overturned >= 0.35,
                "turbo mid-rollover should have armed overturned >= 0.35 (got {})",
                the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().overturned
            );
            let p = spot(&bodies, id);
            // Blast outside lethal shatter radius (`r + b.radius * 0.5`) so the car is shoved without breaking.
            bodies.shove([p[0].round() as i32, p[1].round() as i32, (p[2] + 40.0).round() as i32], 15);
            assert!(
                the(&bodies, id).live.as_ref().unwrap().impact_cool > 0.0,
                "blast shove mid-rollover must arm impact_cool"
            );
            bodies.drive(id, 0.0, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            assert_eq!(
                the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().overturned, 0.0,
                "blast shove mid-rollover must reset overturned to 0.0"
            );
        }
    }

    /// #307 review finding 3: `Bodies::meetings()` must arm `impact_cool` before `found.truncate(STRUCK_MOST)` so a
    /// busy step with > `STRUCK_MOST` heavier impacts cannot drop a vehicle's `impact_cool`.
    #[test]
    fn busy_step_sets_impact_cool_beyond_struck_most_cap() {
        let mut bodies = Bodies::new();
        let low = skidpad(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 0.8, id, [0.0; 3]);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().impact_cool, 0.0);

        // Spawn 10 heavy 12x12x12 steel blocks poised 1 cell above the pad (`y = 2400`) so all 10 slam into the
        // ground on step 0 with huge impulse (`push`), crowding out the `STRUCK_MOST = 8` cosmetic STRUCK output.
        let p = spot(&bodies, id);
        let block_size = [12usize, 12, 12];
        let block_cells = vec![kind(crate::kinds::STEEL, OWN); block_size[0] * block_size[1] * block_size[2]];
        for i in 0..10 {
            let bx = low[0] + 150 + i * 24;
            let bid = bodies.spawn(block_cells.clone(), block_size, [bx, 2401, low[2] + 80], false);
            let b = bodies.list.iter_mut().find(|b| b.id == bid).unwrap();
            b.live = None; // pure heavy dynamic steel block
            b.rouse();
            b.vel = [0.0, -240.0, 0.0];
        }

        // Launch a small light glass ball right next to the car's side so it impacts on the exact same step with
        // much smaller impulse than any of the 10 heavy steel blocks.
        bodies.throw_ball(
            [p[0] + 8.0, p[1], p[2] + 11.5],
            [0.0, 0.0, -240.0],
            2,
            kind(crate::kinds::GLASS, OWN),
        );

        let decode_struck = |out: &[u32]| -> Vec<(u32, u32)> {
            let mut pairs = Vec::new();
            let mut i = 0;
            while i + 1 < out.len() {
                let tag = out[i];
                let n = out[i + 1] as usize;
                if tag == STRUCK && n >= 2 && i + 2 + n <= out.len() {
                    pairs.push((out[i + 2], out[i + 3]));
                }
                i += 2 + n;
            }
            pairs
        };

        let mut hit_with_evicted_struck = false;
        for step in 0..5 {
            bodies.out.clear();
            bodies.advance(STEP);
            let struck_pairs = decode_struck(&bodies.out);
            let live_cool = the(&bodies, id).live.as_ref().unwrap().impact_cool;
            let struck_has_car = struck_pairs.iter().any(|&(a, b)| a == id || b == id);
            eprintln!(
                "busy step {step}: emitted STRUCK={}, has_car={struck_has_car}, car_cool={live_cool:.3}",
                struck_pairs.len()
            );
            if live_cool > 0.0 {
                assert_eq!(
                    struck_pairs.len(),
                    STRUCK_MOST,
                    "busy step should saturate STRUCK_MOST={STRUCK_MOST} emitted STRUCK records"
                );
                assert!(
                    !struck_has_car,
                    "vehicle's lighter hit should be evicted from STRUCK[..STRUCK_MOST] by the 10 heavy steel blocks"
                );
                hit_with_evicted_struck = true;
                break;
            }
        }
        assert!(
            hit_with_evicted_struck,
            "vehicle must receive impact_cool > 0.0 even when > STRUCK_MOST heavier impacts evict its STRUCK event"
        );
    }

    /// #307 review finding 4: `BallisticEvent::BodyHit` and `BallisticEvent::ShockwaveHit` must arm `impact_cool`
    /// on riding vehicles so driving assists yield to ballistic spin and blast launches.
    #[test]
    fn ballistic_body_hit_and_shockwave_hit_arm_impact_cool() {
        // Part A: off-center Heavy50Cal ballistic hit sets `impact_cool >= 0.40` and imparts yaw spin.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 0.8, id, [0.0; 3]);
            assert_eq!(the(&bodies, id).live.as_ref().unwrap().impact_cool, 0.0);
            let p = spot(&bodies, id);
            bodies.ballistics_fire(
                crate::ballistics::Caliber::Heavy50Cal,
                [p[0] + 15.0, p[1], p[2] + 40.0],
                [0.0, 0.0, -1.0],
            );
            let mut got_cool = 0.0f32;
            let mut got_spin = 0.0f32;
            for _ in 0..30 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let b = the(&bodies, id);
                let cool = b.live.as_ref().unwrap().impact_cool;
                if cool > 0.0 {
                    got_cool = cool;
                    got_spin = b.spin[1].abs();
                    break;
                }
            }
            eprintln!("BodyHit Heavy50Cal: impact_cool={got_cool:.3}, spin_y={got_spin:.4}");
            assert!(
                got_cool >= 0.40,
                "BallisticEvent::BodyHit must set impact_cool (~0.45), got {got_cool:.3}"
            );
            assert!(
                got_spin > 1e-4,
                "off-center Heavy50Cal hit must impart measurable yaw spin (got {got_spin:.5})"
            );
        }

        // Part B: `shockwave_blast` (`ShockwaveHit`, 0 shrapnel) sets `impact_cool >= 0.45` and launches vehicle.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "turbo", low);
            run(&mut bodies, 0.8, id, [0.0; 3]);
            assert_eq!(the(&bodies, id).live.as_ref().unwrap().impact_cool, 0.0);
            let p = spot(&bodies, id);
            let waves = bodies.shockwave_blast([p[0], p[1] + 2.0, p[2] + 25.0], 80.0, 600.0, 0);
            assert!(waves > 0);
            let mut got_cool = 0.0f32;
            let mut got_speed = 0.0f32;
            for _ in 0..40 {
                bodies.out.clear();
                bodies.advance(STEP);
                let b = the(&bodies, id);
                let cool = b.live.as_ref().unwrap().impact_cool;
                if cool > 0.0 {
                    got_cool = cool;
                    got_speed = dot(b.vel, b.vel).sqrt();
                    break;
                }
            }
            eprintln!("ShockwaveHit: impact_cool={got_cool:.3}, speed={got_speed:.2}");
            assert!(
                got_cool >= 0.45,
                "BallisticEvent::ShockwaveHit must set impact_cool (~0.50), got {got_cool:.3}"
            );
            assert!(
                got_speed > 0.1,
                "ShockwaveHit must impart measurable velocity (got {got_speed:.3})"
            );
        }
    }

    #[test]
    fn panel_local_box_supports_all_four_front_axes() {
        for front in 0u8..4 {
            let size = if front < 2 { [45usize, 13, 19] } else { [19usize, 13, 45] };
            let fwd = FRONTS[front as usize];
            let right = [-fwd[2], 0.0, fwd[0]];
            let center = |p: usize| -> V {
                let (lo, hi) = panel_local_box(size, front, p);
                for a in 0..3 {
                    assert!(lo[a] < hi[a] && hi[a] <= size[a], "front={front} panel={p} axis={a} invalid ({lo:?}..{hi:?})");
                }
                [
                    (lo[0] + hi[0]) as f32 * 0.5,
                    (lo[1] + hi[1]) as f32 * 0.5,
                    (lo[2] + hi[2]) as f32 * 0.5,
                ]
            };
            let fb = center(0);
            let rb = center(1);
            let hood = center(2);
            let trunk = center(3);
            let dl = center(4);
            let dr = center(5);
            assert!(dot(sub(fb, rb), fwd) > 20.0, "front={front}: frontBumper must be ahead of rearBumper");
            assert!(dot(sub(hood, trunk), fwd) > 15.0, "front={front}: hood must be ahead of trunk");
            assert!(hood[1] > fb[1], "front={front}: hood must be above frontBumper");
            assert!(dot(sub(dr, dl), right) > 10.0, "front={front}: doorR must be to the right of doorL");
        }
    }

    #[test]
    fn severe_impact_detaches_breakaway_panel_and_emits_dual_skin_clips() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);

        // Moderate bump below tough * 0.48 (57.6) leaves panels intact.
        {
            let b = the(&bodies, id);
            let wp = add(b.pos, turn(b.rot, sub([41.0, 3.0, 9.0], b.com)));
            let wn = turn(b.rot, [1.0, 0.0, 0.0]);
            let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
            let parts = bodies.apply_vehicle_impact(VehicleImpact {
                body: idx,
                point: wp,
                outward: wn,
                speed: 52.0,
                push: 8_000.0,
            });
            assert!(parts.is_empty(), "bump below tough * 0.48 must not detach panels");
            let live = the(&bodies, id).live.as_ref().unwrap();
            assert_eq!(live.vehicle().unwrap().detached_panels, 0);
            assert_eq!(live.vehicle().unwrap().panel_health, [1.0; 6]);
        }

        // Severe nose impact detaches frontBumper (panel 0) and emits dual SKIN_CLIP records.
        let (wp, wn) = {
            let b = the(&bodies, id);
            (add(b.pos, turn(b.rot, sub([41.0, 3.0, 9.0], b.com))), turn(b.rot, [1.0, 0.0, 0.0]))
        };
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        let parts = bodies.apply_vehicle_impact(VehicleImpact {
            body: idx,
            point: wp,
            outward: wn,
            speed: 140.0,
            push: 28_000.0,
        });
        let panel_part = parts.iter().find(|p| p.panel == Some(0)).expect("frontBumper (panel 0) must detach on severe nose crash");
        assert_eq!(panel_part.wheel, u8::MAX);
        assert_ne!(the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().detached_panels & (1 << 0), 0);

        bodies.out.clear();
        let panel_body_id = bodies.spawn_detached_part(id, panel_part).expect("spawn detached frontBumper body");
        let p_body = the(&bodies, panel_body_id);
        assert!(p_body.persist_sleep && !p_body.passing && p_body.live.is_none());
        assert_eq!(p_body.skin_parent, id);

        // Scan `bodies.out` for both SKIN_CLIP (cut_kind = 5) records:
        // 1) child_id = panel_body_id, parent_id = id, p0 = 0.0, p1 = 0.0
        // 2) child_id = id, parent_id = id, p0 = 0.0, p1 = 1.0
        let mut saw_child = false;
        let mut saw_parent_strip = false;
        let mut i = 0;
        while i + 2 <= bodies.out.len() {
            let tag = bodies.out[i];
            let n = bodies.out[i + 1] as usize;
            let at = i + 2;
            if tag == SKIN_CLIP && n >= 17 {
                let cid = bodies.out[at];
                let pid = bodies.out[at + 1];
                let ck = bodies.out[at + 8];
                let p0 = f32::from_bits(bodies.out[at + 9]);
                let p1 = f32::from_bits(bodies.out[at + 10]);
                if ck == SKIN_CUT_BREAKAWAY_PANEL && pid == id && p0 == 0.0 {
                    if cid == panel_body_id && p1 == 0.0 {
                        saw_child = true;
                    } else if cid == id && p1 == 1.0 {
                        saw_parent_strip = true;
                    }
                }
            }
            i = at + n;
        }
        assert!(saw_child, "must emit SKIN_CLIP (cut_kind=5, p1=0) for detached panel body");
        assert!(saw_parent_strip, "must emit SKIN_CLIP (cut_kind=5, p1=1) to strip panel from parent vehicle");

        // Repair restores detached_panels and panel_health.
        assert!(bodies.repair(id));
        let live = the(&bodies, id).live.as_ref().unwrap();
        assert_eq!(live.vehicle().unwrap().detached_panels, 0);
        assert_eq!(live.vehicle().unwrap().panel_health, [1.0; 6]);
    }

    #[test]
    fn car_vs_car_impact_shortens_collision_hull() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        // Wide level road so two cars can collide head-on/rear-end cleanly.
        let pad: Vec<Run> = (low[2] - 40..low[2] + 60)
            .map(|z| Run { x0: low[0] - 40, x1: low[0] + 220, y: low[1] - 1, z, kind: kind(CONCRETE, OWN) })
            .collect();
        bodies.ground.push(Edit::Runs(pad), false, None);
        let striker = car(&mut bodies, low);
        let parked = car(&mut bodies, [low[0] + 70, low[1], low[2]]);
        run(&mut bodies, 1.0, striker, [0.0; 3]);
        let (_, striker_hi_before) = the(&bodies, striker).live.as_ref().unwrap().hull_bounds().unwrap();
        let (parked_lo_before, _) = the(&bodies, parked).live.as_ref().unwrap().hull_bounds().unwrap();

        assert!(bodies.kick(striker, [180.0, 0.0, 0.0]));
        for _ in 0..45 {
            bodies.out.clear();
            bodies.advance(STEP);
        }

        let striker_hull = the(&bodies, striker).live.as_ref().unwrap().hull.as_ref().unwrap();
        let (_, striker_hi_after) = striker_hull.bounds();
        assert!(
            striker_hull.is_crushed() && striker_hi_before[0] - striker_hi_after[0] > 0.25,
            "car-vs-car impact must shorten striker collision hull: before={:.3}, after={:.3}, crushed={}",
            striker_hi_before[0], striker_hi_after[0], striker_hull.is_crushed()
        );
        let parked_hull = the(&bodies, parked).live.as_ref().unwrap().hull.as_ref().unwrap();
        let (parked_lo_after, _) = parked_hull.bounds();
        assert!(
            parked_hull.is_crushed() && parked_lo_after[0] - parked_lo_before[0] > 0.25,
            "car-vs-car impact must shorten struck car's rear collision hull: before={:.3}, after={:.3}, crushed={}",
            parked_lo_before[0], parked_lo_after[0], parked_hull.is_crushed()
        );
    }

    #[test]
    fn detached_panel_clears_parent_coarse_cells_and_repair_restores_them() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);

        let (size, front, count_before, com_before, pos_before, hi_before) = {
            let b = the(&bodies, id);
            (
                b.size,
                b.live.as_ref().unwrap().front,
                b.count,
                b.com,
                b.pos,
                b.live.as_ref().unwrap().hull_bounds().unwrap().1,
            )
        };
        let (lo, hi) = panel_local_box(size, front, 0);
        let panel_non_glass_before = {
            let b = the(&bodies, id);
            let mut n = 0usize;
            for y in lo[1]..hi[1] {
                for z in lo[2]..hi[2] {
                    for x in lo[0]..hi[0] {
                        let k = b.cells[b.at(x, y, z)];
                        if k != 0 && material(k) != GLASS {
                            n += 1;
                        }
                    }
                }
            }
            n
        };
        assert!(panel_non_glass_before > 0, "frontBumper panel box must hold solid cells before detach");

        let (wp, wn) = {
            let b = the(&bodies, id);
            (add(b.pos, turn(b.rot, sub([41.0, 3.0, 9.0], b.com))), turn(b.rot, [1.0, 0.0, 0.0]))
        };
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        let parts = bodies.apply_vehicle_impact(VehicleImpact {
            body: idx,
            point: wp,
            outward: wn,
            speed: 140.0,
            push: 28_000.0,
        });
        assert!(parts.iter().any(|p| p.panel == Some(0)), "frontBumper must detach");

        bodies.out.clear();
        for part in &parts {
            if part.panel.is_some() {
                bodies.spawn_detached_part(id, part).expect("spawn detached panel");
            }
        }

        // Detached panel cells (and any stranded slivers) must be cleared from the parent's 10 cm coarse grid,
        // COM and world pos stay invariant, hull/points shrink, and parent BORN is emitted.
        let parent_after = the(&bodies, id);
        assert!(parent_after.count <= count_before - panel_non_glass_before);
        assert_eq!(parent_after.com, com_before, "panel detach must not shift parent COM");
        assert_eq!(parent_after.pos, pos_before, "panel detach must not jump parent pos");
        let mut remaining_in_panel = 0usize;
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    let k = parent_after.cells[parent_after.at(x, y, z)];
                    if k != 0 && material(k) != GLASS {
                        remaining_in_panel += 1;
                    }
                }
            }
        }
        assert_eq!(remaining_in_panel, 0, "detached frontBumper cells must be cleared in parent coarse grid");
        // Verify single connected component remains (zero stranded slivers).
        let mut visited = vec![false; parent_after.cells.len()];
        let first_solid = parent_after.cells.iter().position(|&k| k != 0).unwrap();
        let mut q = vec![first_solid];
        visited[first_solid] = true;
        let [sx, sy, sz] = parent_after.size;
        let stride_y = sx * sz;
        let mut head = 0;
        while head < q.len() {
            let cur = q[head];
            head += 1;
            let x = cur % sx;
            let rem = cur / sx;
            let z = rem % sz;
            let y = rem / sz;
            let mut push = |ni: usize| {
                if parent_after.cells[ni] != 0 && !visited[ni] {
                    visited[ni] = true;
                    q.push(ni);
                }
            };
            if x > 0 { push(cur - 1); }
            if x + 1 < sx { push(cur + 1); }
            if z > 0 { push(cur - sx); }
            if z + 1 < sz { push(cur + sx); }
            if y > 0 { push(cur - stride_y); }
            if y + 1 < sy { push(cur + stride_y); }
        }
        assert_eq!(q.len(), parent_after.count, "parent chassis must remain a single connected component after panel detach");
        let (_, hi_after) = parent_after.live.as_ref().unwrap().hull_bounds().unwrap();
        assert!(hi_after[0] < hi_before[0] - 0.5, "parent front hull must shrink after front panel detach: {hi_before:?} -> {hi_after:?}");
        let max_pt_x = parent_after.points.iter().map(|p| p[0]).fold(f32::MIN, f32::max);
        assert!(max_pt_x <= hi_after[0] + 1e-4, "parent collision points must not protrude past shrunk front hull");
        let saw_parent_born = records(&bodies.out, BORN).iter().any(|r| r[0] == id);
        assert!(saw_parent_born, "detaching a panel must emit BORN for the updated parent chassis");

        // Repair restores the cleared panel cells back into the parent's coarse grid even after a motor retune.
        let retune = [0.0, 1.0, 90.0, 180.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0,
            6.0, 2.0, 3.0, 4.0, 0.0, 1.0, 6.0, 2.0, 15.0, 4.0, 0.0, 1.0,
            34.0, 2.0, 3.0, 4.0, 1.0, 1.0, 34.0, 2.0, 15.0, 4.0, 1.0, 1.0];
        assert!(bodies.motor(id, &retune), "retuning motor must succeed");
        bodies.out.clear();
        assert!(bodies.repair(id));
        let parent_repaired = the(&bodies, id);
        assert_eq!(parent_repaired.count, count_before, "repair must restore parent cell count");
        let mut restored_in_panel = 0usize;
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    let k = parent_repaired.cells[parent_repaired.at(x, y, z)];
                    if k != 0 && material(k) != GLASS {
                        restored_in_panel += 1;
                    }
                }
            }
        }
        assert_eq!(restored_in_panel, panel_non_glass_before, "repair must restore detached frontBumper cells");
        assert!(records(&bodies.out, BORN).iter().any(|r| r[0] == id), "repair restoring panel cells must emit BORN");
    }

    #[test]
    fn damaged_front_wheel_pulls_steering_toward_damaged_side_all_fronts() {
        // Build a car with configurable `front` axis (`0` = +x with right=+z; `2` = +z with right=-x)
        // and verify damaged/detached front wheel biases `steer_rad` and pulls trajectory toward that wheel.
        for front in [0u8, 2u8] {
            let fwd = FRONTS[front as usize];
            let right = [-fwd[2], 0.0, fwd[0]];
            let make_car = |bodies: &mut Bodies| -> u32 {
                let low = level(bodies);
                // Add a wide level pad in both X and Z so `front = 2` (+Z) has plenty of runway too.
                let pad: Vec<Run> = (low[2] - 40..low[2] + 350)
                    .map(|z| Run { x0: low[0] - 80, x1: low[0] + 400, y: low[1] - 1, z, kind: kind(CONCRETE, OWN) })
                    .collect();
                bodies.ground.push(Edit::Runs(pad), false, None);
                let size = if front == 0 { [42usize, 10, 18] } else { [18usize, 10, 42] };
                let cells = shell(size, kind(crate::kinds::STEEL, OWN));
                let id = bodies.spawn(cells, size, [low[0], low[1] + 2, low[2]], false);
                // Foot order: 0=RL, 1=RR, 2=FL (steers), 3=FR (steers)
                let mut numbers = vec![front as f32, 1.3, 60.0, 200.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
                let feet_coords: [(f32, f32, bool); 4] = if front == 0 {
                    // +x forward, +z right: left is z=1, right is z=17
                    [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)]
                } else {
                    // +z forward, -x right: left is x=17, right is x=1
                    [(17.0, 7.0, false), (1.0, 7.0, false), (17.0, 35.0, true), (1.0, 35.0, true)]
                };
                for (x, z, steers) in feet_coords {
                    numbers.extend([x, 3.0, z, 6.0, steers as u32 as f32, (!steers) as u32 as f32]);
                }
                assert!(bodies.motor(id, &numbers));
                run(bodies, 0.8, id, [0.0; 3]);
                id
            };

            let drive_drift = |damage_fl: f32, damage_fr: f32, detach_fr: bool| -> (f32, f32) {
                let mut bodies = Bodies::new();
                let id = make_car(&mut bodies);
                {
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    let live = b.live.as_mut().unwrap();
                    live.vehicle_mut().unwrap().wheel_health[2] = 1.0 - damage_fl;
                    live.vehicle_mut().unwrap().wheel_health[3] = 1.0 - damage_fr;
                    if detach_fr {
                        live.vehicle_mut().unwrap().detached_wheels |= 1 << 3;
                        live.vehicle_mut().unwrap().wheel_health[3] = 0.0;
                    }
                }
                // At standstill, steering pull must be 0.0.
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.advance(STEP);
                assert!(
                    the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().steer_rad.abs() < 1e-4,
                    "front={front}: standstill car must have zero steering pull"
                );

                let start_pos = spot(&bodies, id);
                run(&mut bodies, 1.8, id, [0.8, 0.0, 0.0]);
                let end_pos = spot(&bodies, id);
                let steer = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().steer_rad;
                let lateral = dot(sub(end_pos, start_pos), right);
                (steer, lateral)
            };

            let (steer_ok, lat_ok) = drive_drift(0.0, 0.0, false);
            let (steer_fr_dmg, lat_fr_dmg) = drive_drift(0.0, 0.8, false);
            let (steer_fl_dmg, lat_fl_dmg) = drive_drift(0.8, 0.0, false);
            let (steer_fr_det, lat_fr_det) = drive_drift(0.0, 1.0, true);
            let (steer_sym, _) = drive_drift(0.8, 0.8, false);

            assert!(steer_ok.abs() < 0.01 && lat_ok.abs() < 3.0, "front={front}: healthy car drives straight (steer={steer_ok:.4}, lat={lat_ok:.2})");
            assert!(steer_sym.abs() < 0.01, "front={front}: equal front damage cancels steering pull (steer={steer_sym:.4})");
            assert!(steer_fr_dmg > 0.05 && steer_fr_dmg <= 0.16, "front={front}: damaged FR biases steering right (steer={steer_fr_dmg:.4})");
            assert!(lat_fr_dmg > 8.0, "front={front}: damaged FR pulls car right (lat={lat_fr_dmg:.2})");
            assert!(steer_fl_dmg < -0.05 && steer_fl_dmg >= -0.16, "front={front}: damaged FL biases steering left (steer={steer_fl_dmg:.4})");
            assert!(lat_fl_dmg < -8.0, "front={front}: damaged FL pulls car left (lat={lat_fl_dmg:.2})");
            assert!(steer_fr_det > 0.08 && lat_fr_det > 10.0, "front={front}: detached FR pulls car right (steer={steer_fr_det:.4}, lat={lat_fr_det:.2})");
        }
    }

    /// #900: Small-arms ballistic hits and tiny wake nudges must neither arm `impact_cool`
    /// (preserving driven yaw/airborne stabilization) nor topple/roll vehicles, even under sustained bursts
    /// beside a kerb or on a steep slope, while heavy anti-materiel rounds and large kicks still arm `impact_cool`.
    #[test]
    fn small_arms_ballistic_hits_preserve_vehicle_stability_and_stay_upright() {
        // Part A: Small-arms calibers (Pistol9mm, Pistol57, Rifle556, Shrapnel) do not arm `impact_cool`
        // on riding vehicles, while Heavy50Cal and Sniper338 still do.
        for (cal, expect_cool) in [
            (crate::ballistics::Caliber::Pistol9mm, false),
            (crate::ballistics::Caliber::Pistol57, false),
            (crate::ballistics::Caliber::Rifle556, false),
            (crate::ballistics::Caliber::Shrapnel, false),
            (crate::ballistics::Caliber::Sniper338, true),
            (crate::ballistics::Caliber::Heavy50Cal, true),
        ] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 0.8, id, [0.0; 3]);
            assert_eq!(the(&bodies, id).live.as_ref().unwrap().impact_cool, 0.0);
            let p = spot(&bodies, id);
            let top_world = bodies.origin.told(the(&bodies, id).aabb().max)[1];
            bodies.ballistics_fire(cal, [p[0] + 15.0, top_world - 1.5, p[2] + 35.0], [0.0, 0.0, -1.0]);
            let mut peak_cool = 0.0f32;
            for _ in 0..30 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                peak_cool = peak_cool.max(the(&bodies, id).live.as_ref().unwrap().impact_cool);
            }
            if expect_cool {
                assert!(
                    peak_cool >= 0.40,
                    "{cal:?} heavy ballistic hit must arm impact_cool (>= 0.40), got {peak_cool:.3}"
                );
            } else {
                assert_eq!(
                    peak_cool, 0.0,
                    "{cal:?} small-arms ballistic hit must not arm impact_cool (got {peak_cool:.3})"
                );
            }
        }

        // Part B: 20-round Rifle556 burst into upper side of parked car next to a curb and on a 13% SF slope stays upright.
        for on_slope in [false, true] {
            let mut bodies = Bodies::new();
            let low = if on_slope { street() } else { level(&mut bodies) };
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            if !on_slope {
                let cz = low[2] - 4;
                let runs: Vec<Run> = (2400..2402)
                    .flat_map(|y| (cz - 20..cz).map(move |z| Run { x0: low[0] - 100, x1: low[0] + 200, y, z, kind: kind(crate::kinds::CONCRETE, OWN) }))
                    .collect();
                bodies.ground.push(Edit::Runs(runs), false, None);
            }
            let start = spot(&bodies, id);
            let mut min_up_y = 1.0f32;
            for _ in 0..20 {
                let p = spot(&bodies, id);
                let top_world = bodies.origin.told(the(&bodies, id).aabb().max)[1];
                bodies.ballistics_fire(
                    crate::ballistics::Caliber::Rifle556,
                    [p[0], top_world - 1.2, p[2] + 35.0],
                    [0.0, 0.0, -1.0],
                );
                for _ in 0..6 {
                    bodies.out.clear();
                    bodies.advance(STEP);
                    min_up_y = min_up_y.min(turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1]);
                }
            }
            for _ in 0..60 {
                bodies.out.clear();
                bodies.advance(STEP);
                min_up_y = min_up_y.min(turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1]);
            }
            let end = spot(&bodies, id);
            let drift = dot(sub(end, start), sub(end, start)).sqrt();
            assert!(min_up_y > 0.98, "on_slope={on_slope}: 20-round small-arms burst must not tilt/roll car (min_up_y={min_up_y:.3})");
            assert!(drift < 0.25, "on_slope={on_slope}: 20-round small-arms burst must not shove car off spot (drift={drift:.3})");
        }

        // Part C: Tiny wake nudges via `kick` do not arm `impact_cool`, whereas heavy shoves still do.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 0.8, id, [0.0; 3]);
            assert!(bodies.kick(id, [0.5, 0.0, 0.0]));
            assert_eq!(
                the(&bodies, id).live.as_ref().unwrap().impact_cool,
                0.0,
                "tiny wake kick (< 5 cells/s) must not arm impact_cool"
            );
            assert!(bodies.kick(id, [150.0, 0.0, 0.0]));
            assert!(
                the(&bodies, id).live.as_ref().unwrap().impact_cool >= 0.30,
                "heavy kick must arm impact_cool"
            );
        }

        // Part D (#1132): Gentle on-foot contact kicks (< 15 cells/s) must NOT arm `reel` (disabling leg
        // braking), whereas heavy blows/vaults (>= 15 cells/s) still arm `reel = 0.35`.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let p = person(&mut bodies, [low[0] + 10, low[1] + 5, low[2] + 10], 45.0);
            run(&mut bodies, 0.4, p, [0.0; 3]);
            assert!(bodies.kick(p, [8.0, 0.0, 0.0]));
            assert_eq!(
                the(&bodies, p).live.as_ref().unwrap().walker().unwrap().reel,
                0.0,
                "gentle contact separation kick (< 15 cells/s) must not arm reel"
            );
            assert!(bodies.kick(p, [25.0, 0.0, 0.0]));
            assert!(
                the(&bodies, p).live.as_ref().unwrap().walker().unwrap().reel >= 0.30,
                "heavy blow kick (>= 15 cells/s) must still arm reel"
            );
        }
    }

    #[test]
    fn damage_snapshot_and_restore_round_trips_hull_wheels_panels_and_cuts() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 0.5, id, [0.0; 3]);

        // Inflict physical hull crush, wheel damage, panel detachment, and wear.
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.wear = 0.62;
            let live = b.live.as_mut().unwrap();
            live.vehicle_mut().unwrap().wheel_health = [1.0, 0.45, 0.0, 0.8];
            live.vehicle_mut().unwrap().detached_wheels = 1 << 2;
            live.vehicle_mut().unwrap().panel_health = [1.0, 1.0, 0.3, 1.0, 1.0, 0.7];
            live.vehicle_mut().unwrap().detached_panels = 0;
            live.hull.as_mut().unwrap().crush_local([1.0, 0.0, 0.0], 3.2);
            fit_points_to_hull(b);
        }
        // Also apply a plane cut on the front nose and capture its SKIN_CLIP params.
        let nose = {
            let b = the(&bodies, id);
            bodies.origin.told(add(b.pos, turn(b.rot, [14.0, 0.0, 0.0])))
        };
        bodies.out.clear();
        assert!(bodies.carve_plane(id, nose, [1.0, 0.0, 0.0], 2.0) > 0);
        let clip_params = {
            let mut found = None;
            let mut i = 0;
            while i + 2 <= bodies.out.len() {
                let tag = bodies.out[i];
                let n = bodies.out[i + 1] as usize;
                let at = i + 2;
                if tag == SKIN_CLIP && n >= 17 && bodies.out[at] == id && bodies.out[at + 1] == id && bodies.out[at + 8] == SKIN_CUT_PLANE {
                    let mut p = [0.0f32; 8];
                    for k in 0..8 {
                        p[k] = f32::from_bits(bodies.out[at + 9 + k]);
                    }
                    found = Some(p);
                }
                i = at + n;
            }
            found.expect("carve_plane must emit self SKIN_CLIP")
        };
        let orig_count = the(&bodies, id).count;
        let orig_bounds = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        let snap = bodies.damage_snapshot(id).expect("damage_snapshot must succeed");

        // Spawn a fresh car in a brand-new Bodies world, replay the cut and restore damage.
        let mut restored = Bodies::new();
        let r_low = level(&mut restored);
        let r_id = car(&mut restored, r_low);
        let before_bodies = restored.list.len();
        restored.out.clear();
        assert!(restored.restore_cut(r_id, SKIN_CUT_PLANE, clip_params) > 0);
        assert_eq!(restored.list.len(), before_bodies, "restore_cut must not spawn duplicate debris bodies");
        assert!(restored.restore_damage(r_id, &snap));

        // Reject malformed inputs (wrong length or NaN) without mutating state.
        assert!(!restored.restore_damage(r_id, &snap[..10]));
        let mut bad = snap;
        bad[LIVING_DAMAGE_WEAR] = f32::NAN.to_bits();
        assert!(!restored.restore_damage(r_id, &bad));

        let rb = the(&restored, r_id);
        let rl = rb.live.as_ref().unwrap();
        assert_eq!(rb.count, orig_count, "restored carved cell count matches");
        assert!((rb.wear - 0.62).abs() < 1e-5);
        let rv = rl.vehicle().unwrap();
        assert_eq!(rv.detached_wheels, 1 << 2);
        assert_eq!(rv.detached_panels, 0);
        assert!((rv.wheel_health[1] - 0.45).abs() < 1e-5);
        assert_eq!(rv.wheel_health[2], 0.0);
        assert!((rv.panel_health[2] - 0.3).abs() < 1e-5);
        let r_bounds = rl.hull_bounds().unwrap();
        for a in 0..3 {
            assert!((r_bounds.0[a] - orig_bounds.0[a]).abs() < 1e-4, "hull lo[{a}] matches");
            assert!((r_bounds.1[a] - orig_bounds.1[a]).abs() < 1e-4, "hull hi[{a}] matches");
        }
        // Part B: Detach a REAL frontBumper panel via `apply_vehicle_impact` + `spawn_detached_part`,
        // snapshot, restore onto a pristine car, verify cleared collision geometry matches, and verify `repair()` restores it.
        {
            let mut src_bodies = Bodies::new();
            let s_low = level(&mut src_bodies);
            let s_id = car(&mut src_bodies, s_low);
            run(&mut src_bodies, 0.5, s_id, [0.0; 3]);
            let intact_count = the(&src_bodies, s_id).count;
            let (wp, wn) = {
                let b = the(&src_bodies, s_id);
                (add(b.pos, turn(b.rot, sub([41.0, 3.0, 9.0], b.com))), turn(b.rot, [1.0, 0.0, 0.0]))
            };
            let idx = src_bodies.list.iter().position(|b| b.id == s_id).unwrap();
            let parts = src_bodies.apply_vehicle_impact(VehicleImpact {
                body: idx,
                point: wp,
                outward: wn,
                speed: 140.0,
                push: 28_000.0,
            });
            assert!(parts.iter().any(|p| p.panel == Some(0)), "frontBumper must detach");
            for part in &parts {
                src_bodies.spawn_detached_part(s_id, part);
            }
            let detached_count = the(&src_bodies, s_id).count;
            assert!(detached_count < intact_count, "real panel detach must clear parent chassis cells");
            let detached_bounds = the(&src_bodies, s_id).live.as_ref().unwrap().hull_bounds().unwrap();
            let p_snap = src_bodies.damage_snapshot(s_id).expect("damage_snapshot after real panel detach");

            let mut dst_bodies = Bodies::new();
            let d_low = level(&mut dst_bodies);
            let d_id = car(&mut dst_bodies, d_low);
            let intact_mass = the(&dst_bodies, d_id).inv_mass;
            let intact_com = the(&dst_bodies, d_id).com;
            assert!(dst_bodies.restore_damage(d_id, &p_snap));
            let db = the(&dst_bodies, d_id);
            let dl = db.live.as_ref().unwrap();
            assert_eq!(db.count, detached_count, "restore_damage must clear detached panel cells from coarse grid");
            assert!(!dl.vehicle().unwrap().detached_panel_cells[0].is_empty(), "restore_damage must populate repair cells for detached panel");
            assert!((db.inv_mass - intact_mass).abs() < 1e-7, "first restore preserves chassis mass");
            assert_eq!(db.com, intact_com, "first restore preserves chassis COM");
            let d_bounds = dl.hull_bounds().unwrap();
            for a in 0..3 {
                assert!((d_bounds.0[a] - detached_bounds.0[a]).abs() < 1e-4, "panel-cleared hull lo[{a}] matches");
                assert!((d_bounds.1[a] - detached_bounds.1[a]).abs() < 1e-4, "panel-cleared hull hi[{a}] matches");
            }
            // Reapplying the same snapshot (as on a motor retune) must also preserve mass & COM!
            assert!(dst_bodies.restore_damage(d_id, &p_snap));
            assert!((the(&dst_bodies, d_id).inv_mass - intact_mass).abs() < 1e-7, "reapplying damage after retune preserves mass");
            assert_eq!(the(&dst_bodies, d_id).com, intact_com, "reapplying damage after retune preserves COM");
            assert!(dst_bodies.repair(d_id));
            assert_eq!(the(&dst_bodies, d_id).count, intact_count, "repair after restore_damage must restore full intact panel cells");
        }
        // Part C: `restore_cut` operates directly in local grid coordinates, giving identical cells at solver X=0 vs X=512.
        {
            let mut b0 = Bodies::new();
            let l0 = level(&mut b0);
            let id0 = car(&mut b0, l0);
            let mut b512 = Bodies::new();
            let l512 = level(&mut b512);
            let id512 = car(&mut b512, l512);
            b512.list.iter_mut().find(|b| b.id == id512).unwrap().pos[0] += 512.0;
            let params = [10.49999, 5.0, 9.0, 1.0, 0.0, 0.0, 1.0, 0.0];
            assert!(b0.restore_cut(id0, SKIN_CUT_PLANE, params) > 0);
            assert!(b512.restore_cut(id512, SKIN_CUT_PLANE, params) > 0);
            assert_eq!(the(&b0, id0).cells, the(&b512, id512).cells, "local restore_cut is invariant to solver world position");
        }
        // Part D: Detaching frontBumper BEFORE a structural crop restores identical cells when `restore_cut` runs before `restore_damage`.
        {
            let mut live_b = Bodies::new();
            let l_low = level(&mut live_b);
            let l_id = car(&mut live_b, l_low);
            let front_pos = {
                let b = the(&live_b, l_id);
                let nose = [b.size[0] as f32 - 1.0, b.size[1] as f32 * 0.4, b.size[2] as f32 * 0.5];
                add(b.pos, turn(b.rot, sub(nose, b.com)))
            };
            let parts = live_b.apply_vehicle_impact(VehicleImpact {
                body: live_b.list.iter().position(|b| b.id == l_id).unwrap(),
                point: front_pos,
                outward: [1.0, 0.0, 0.0],
                speed: 140.0,
                push: 40_000.0,
            });
            assert!(parts.iter().any(|p| p.panel == Some(0)), "frontBumper detached before cleave");
            for part in &parts {
                live_b.spawn_detached_part(l_id, part);
            }
            let cut_params = [5.0, 5.0, 9.0, 1.0, 0.0, 0.0, 1.0, 0.0];
            assert!(live_b.restore_cut(l_id, SKIN_CUT_PLANE, cut_params) > 0);
            let orig_occupied = |b: &Body| -> Vec<([i32; 3], Kind)> {
                let mut out = Vec::new();
                for y in 0..b.size[1] {
                    for z in 0..b.size[2] {
                        for x in 0..b.size[0] {
                            let k = b.cells[b.at(x, y, z)];
                            if k != 0 {
                                out.push(([
                                    x as i32 + b.born[0] - b.orig_born[0],
                                    y as i32 + b.born[1] - b.orig_born[1],
                                    z as i32 + b.born[2] - b.orig_born[2],
                                ], k));
                            }
                        }
                    }
                }
                out.sort_unstable();
                out
            };
            let expected_count = the(&live_b, l_id).count;
            let expected_cells = orig_occupied(the(&live_b, l_id));
            let snap_d = live_b.damage_snapshot(l_id).unwrap();

            let mut rec_b = Bodies::new();
            let r_low = level(&mut rec_b);
            let r_id = car(&mut rec_b, r_low);
            assert!(rec_b.restore_cut(r_id, SKIN_CUT_PLANE, cut_params) > 0);
            assert!(rec_b.restore_damage(r_id, &snap_d));
            assert_eq!(the(&rec_b, r_id).count, expected_count, "panel-then-cut recovery preserves exact cell count");
            assert_eq!(orig_occupied(the(&rec_b, r_id)), expected_cells, "panel-then-cut recovery preserves exact world-anchored cells");
        }
    }
}
