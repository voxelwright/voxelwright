use super::*;

#[test]
fn slender_bodies_in_water_decay_spin_without_runaway() {
    let g = city::ground(X, Z);
    let sea = (g + 250) as f32;
    for (size, mat) in [
        ([1, 1, 16], WOOD),
        ([1, 1, 16], crate::kinds::STEEL),
        ([2, 2, 16], crate::kinds::STEEL),
        ([2, 2, 24], CONCRETE),
    ] {
        let mut bodies = Bodies::new();
        bodies.set_env(Some(sea), 0.0);
        let y0 = g + 160;
        let mut b = Body::new(1, block(size, kind(mat, crate::kinds::OWN)), size, [X, y0, Z]);
        b.pos = bodies.origin.heard([X as f32, y0 as f32, Z as f32]);
        b.persist_sleep = true;
        b.spin = [0.5, 0.5, 5.0];
        let init_mag = dot(b.spin, b.spin).sqrt();
        bodies.list.push(b);
        let mut peak = init_mag;
        for _ in 0..60 {
            bodies.advance(1.0 / 60.0);
            let s = bodies.list[0].spin;
            let m = dot(s, s).sqrt();
            assert!(m.is_finite(), "slender {size:?} (mat {mat}) spin became non-finite: {s:?}");
            peak = peak.max(m);
        }
        let spin = bodies.list[0].spin;
        let mag = dot(spin, spin).sqrt();
        assert!(
            peak <= init_mag * 1.15 && mag < 1.0,
            "slender {size:?} (mat {mat}) must damp spin monotonically in water (peak={peak}, final={mag}, spin={spin:?})"
        );
    }
}

#[test]
fn non_finite_or_negative_dt_guards_do_not_poison_state() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    // Spawn a body, light a static fire, pour water, and spawn a ragdoll.
    let id = bodies.spawn(block([4, 4, 4], kind(WOOD, crate::kinds::OWN)), [4, 4, 4], [X, ground + 40, Z], false);
    bodies.water.pour_at(&mut bodies.ground, X + 20, ground + 2, Z + 20, 12.0, crate::water::FRESH);
    bodies.fire.alight.insert([X, ground, Z], 50);
    let rid = bodies.ragdoll_spawn([X as f32 + 12.0, (ground + 1) as f32, Z as f32], 0.0);
    let pos_before = bodies.list.iter().find(|b| b.id == id).unwrap().pos;

    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.5] {
        bodies.advance(bad);
    }
    assert!(bodies.owed.is_finite() && bodies.owed >= 0.0, "owed poisoned: {}", bodies.owed);
    assert_eq!(bodies.list.iter().find(|b| b.id == id).unwrap().pos, pos_before, "bad dt moved body");

    // A valid step after bad dts must still emit FLOW (not permanently silenced by NaN water.untold).
    bodies.out.clear();
    bodies.advance(0.06);
    assert!(has_record(&bodies.out, FLOW, 0) || {
        let mut found = false;
        let mut i = 0;
        while i < bodies.out.len() {
            if bodies.out[i] == FLOW { found = true; break; }
            i += 2 + bodies.out[i + 1] as usize;
        }
        found
    }, "FLOW was permanently silenced after NaN dt");

    // +Inf dt on beams_fire aimed at the ragdoll must not sever bones.
    let rpos = bodies.origin.told(bodies.ragdolls.iter().find(|r| r.id == rid).unwrap().ragdoll.bones[crate::ragdoll::BoneId::Chest.index()].pos);
    for bad in [f32::NAN, f32::INFINITY, -0.1] {
        bodies.beams_fire([rpos[0] - 10.0, rpos[1], rpos[2]], [1.0, 0.0, 0.0], 200.0, bad);
    }
    let r = bodies.ragdolls.iter().find(|r| r.id == rid).unwrap();
    assert!(r.detached.is_empty(), "non-finite/negative beam dt severed ragdoll limbs");
    assert!(r.ragdoll.is_finite(), "ragdoll became non-finite");
}

#[test]
fn quaternion_renormalisation_guards_zero_and_infinite_inputs() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let id = bodies.spawn(block([4, 4, 4], kind(WOOD, crate::kinds::OWN)), [4, 4, 4], [X, ground + 80, Z], false);
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().rot = [0.0, 0.0, 0.0, 0.0];
    bodies.advance(STEP);
    let rot = bodies.list.iter().find(|b| b.id == id).unwrap().rot;
    assert!(rot.iter().all(|v| v.is_finite()), "zero quaternion turned into NaN in step(): {rot:?}");
    assert!((dot([rot[0], rot[1], rot[2]], [rot[0], rot[1], rot[2]]) + rot[3] * rot[3] - 1.0).abs() < 1e-4);

    let pos = [X as f32, (ground + 80) as f32, Z as f32];
    assert!(bodies.set_pose(id, pos, [f32::INFINITY, 0.0, 0.0, 1.0], [0.0; 3], [0.0; 3]));
    let rot2 = bodies.list.iter().find(|b| b.id == id).unwrap().rot;
    assert_eq!(rot2, [0.0, 0.0, 0.0, 1.0], "infinite rot in set_pose must fall back to identity, got {rot2:?}");
}

#[test]
fn ragdoll_microsecond_remainder_does_not_launch_and_slowmo_matches_60hz() {
    let ground = city::ground(X, Z);
    let feet = [X as f32 + 0.5, ground as f32, Z as f32 + 0.5];

    // Part A: microsecond remainder after 1/30 s must not launch a settled ragdoll or exceed 40 rad/s.
    let mut bodies = Bodies::new();
    let rid = bodies.ragdoll_spawn(feet, 0.0);
    bodies.ragdoll_hit(rid, crate::ragdoll::BoneId::Chest.index() as u32, [60.0, 5.0, 0.0], 0.0);
    // Settle onto the street while still awake.
    for _ in 0..90 {
        bodies.advance(1.0 / 60.0);
    }
    assert!(!bodies.ragdolls[0].resting(), "ragdoll should still be awake at 1.5 s");
    bodies.advance(0.033336);
    let r = &bodies.ragdolls[0].ragdoll;
    let max_v = r.bones.iter().map(|b| dot(b.vel, b.vel).sqrt()).fold(0.0f32, f32::max);
    let max_w = r.bones.iter().map(|b| dot(b.ang_vel, b.ang_vel).sqrt()).fold(0.0f32, f32::max);
    assert!(
        max_v < 30.0 && max_w <= 40.0 + 1e-3,
        "microsecond remainder launched ragdoll: max_v={max_v:.2}, max_w={max_w:.2}"
    );

    // Part B: 2 s slow-motion drop (rate = 0.05) must match 60 Hz without skating.
    let run_drop = |steps: usize, dt: f32| {
        let mut b = Bodies::new();
        let id = b.ragdoll_spawn(feet, 0.0);
        b.ragdoll_hit(id, crate::ragdoll::BoneId::Chest.index() as u32, [40.0, 0.0, 0.0], 0.0);
        for _ in 0..steps {
            b.advance(dt);
        }
        b.origin.told(b.ragdolls[0].ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos)
    };
    let p_60 = run_drop(120, 1.0 / 60.0);
    let p_slow = run_drop(2400, (1.0 / 60.0) * 0.05);
    let drift = dot(sub(p_slow, p_60), sub(p_slow, p_60)).sqrt();
    assert!(
        drift < 0.25,
        "slow-motion ragdoll skated away from 60 Hz: drift={drift:.3} (60hz={p_60:?}, slow={p_slow:?})"
    );
}

#[test]
fn hang_tick_guards_non_finite_dt_rotates_orbits_and_hanging_counts_orbits() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let mut b = Body::new(1, block([4, 4, 4], kind(WOOD, crate::kinds::OWN)), [4, 4, 4], [X, ground + 40, Z]);
    b.pos = bodies.origin.heard(b.pos);
    let id = b.id;
    bodies.list.push(b);
    let center = bodies.origin.told(bodies.list[0].pos);
    assert_eq!(bodies.capture_orbit([center[0] + 10.0, center[1], center[2]], 30.0, 4), 1);
    assert!(bodies.hanging() >= 1, "hanging() must include active orbits so main.ts keeps ticking");

    // Non-finite and negative real_dt must not poison cleave_clock or body pose.
    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.5] {
        let _ = bodies.hang_tick(bad);
    }
    assert!(bodies.cleave_clock.is_finite(), "cleave_clock poisoned: {}", bodies.cleave_clock);
    let b0 = bodies.list.iter().find(|b| b.id == id).unwrap();
    assert!(b0.pos.iter().all(|v| v.is_finite()) && b0.rot.iter().all(|v| v.is_finite()));

    // Orbiting body must integrate orientation during hang_tick.
    let rot_before = b0.rot;
    bodies.hang_tick(0.2);
    let b1 = bodies.list.iter().find(|b| b.id == id).unwrap();
    let rot_diff = (0..4).map(|k| (b1.rot[k] - rot_before[k]).abs()).fold(0.0f32, f32::max);
    assert!(rot_diff > 1e-3, "orbiting body orientation froze during hang_tick: before={rot_before:?} after={:?}", b1.rot);

    // Very short real_dt must floor the velocity divisor to STEP instead of spiking velocity.
    bodies.hang_tick(1e-6);
    let b2 = bodies.list.iter().find(|b| b.id == id).unwrap();
    let speed = dot(b2.vel, b2.vel).sqrt();
    assert!(speed.is_finite() && speed < 50.0, "short hang_tick spiked orbit velocity to {speed}");
}

#[test]
fn coupled_subsystems_share_one_step_cap_under_heavy_load() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    // Spawn MANY + 2 (50) awake bodies so the shared step cap is STEPS * STEP = 0.025 s.
    for i in 0..(MANY + 2) {
        let mut b = Body::new(
            (i + 1) as u32,
            block([2, 2, 2], kind(WOOD, crate::kinds::OWN)),
            [2, 2, 2],
            [X + (i as i32) * 4, ground + 200, Z],
        );
        b.pos = bodies.origin.heard(b.pos);
        bodies.list.push(b);
    }
    bodies.fuses.push(([X, ground + 10, Z], 6, 0.10));
    let rid = bodies.ragdoll_spawn([X as f32, (ground + 1) as f32, Z as f32 + 20.0], 0.0);
    bodies.ragdoll_hit(rid, crate::ragdoll::BoneId::Chest.index() as u32, [40.0, 0.0, 0.0], 0.0);

    // One large dt = 0.20 s call must advance EVERY coupled subsystem by the same 0.025 s cap.
    bodies.advance(0.20);
    assert_eq!(bodies.steps, STEPS as u32, "bodies must take exactly STEPS steps");
    assert_eq!(bodies.fuses.len(), 1, "fuse with 0.10 s timer must not detonate under 0.025 s cap");
    assert!(
        (bodies.fuses[0].2 - 0.075).abs() < 0.02,
        "fuse timer must advance by shared ~0.025 s cap, remaining={}",
        bodies.fuses[0].2
    );
    assert!(
        (bodies.ragdolls[0].since_struck - 0.025).abs() < 0.005,
        "ragdoll clock must match shared 0.025 s cap, got {}",
        bodies.ragdolls[0].since_struck
    );
}

#[test]
fn advance_zero_flushes_without_pumping_queues_and_queues_scale_with_sim_time() {
    let ground = city::ground(X, Z);
    // Part A: advance(0.0) must emit FIRE + MOVES without advancing any queue.
    {
        let mut bodies = Bodies::new();
        let mut b = Body::new(1, block([4, 4, 4], kind(WOOD, crate::kinds::OWN)), [4, 4, 4], [X, ground + 40, Z]);
        b.pos = bodies.origin.heard(b.pos);
        bodies.list.push(b);
        bodies.outgoing.push((1, [10.0, 0.0, 0.0], [0.0; 3], 1.0));
        bodies.fuses.push(([X, ground + 10, Z], 6, 0.0));
        bodies.enqueue_support_job([X - 40, ground, Z - 40], [80, 64, 80], None);
        bodies.fire.alight.insert([X, ground, Z], 50);

        for _ in 0..10 {
            bodies.out.clear();
            bodies.advance(0.0);
        }
        assert_eq!(bodies.support_jobs.len(), 1);
        assert_eq!(bodies.support_jobs[0].progress(), 0.0, "advance(0) stepped support_jobs");
        assert_eq!(bodies.fuses.len(), 1, "advance(0) detonated fuses");
        assert_eq!(bodies.outgoing.len(), 1, "advance(0) popped outgoing via let_out");
        let mut saw_moves = false;
        let mut saw_fire = false;
        let mut i = 0;
        while i < bodies.out.len() {
            if bodies.out[i] == MOVES { saw_moves = true; }
            if bodies.out[i] == FIRE { saw_fire = true; }
            i += 2 + bodies.out[i + 1] as usize;
        }
        assert!(saw_moves && saw_fire, "advance(0) must still flush MOVES and FIRE records");
    }

    // Part B: 0.1 s of simulated time must advance support_jobs and fuses identically at 60, 120, and 240 Hz
    // (slow frames are bounded to `QUEUE_SLICES` a call and carry the rest: `slow_frames_keep_pace_with_bounded_calls`).
    let run_rate = |hz: usize| {
        let mut bodies = Bodies::new();
        bodies.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
        for k in 0..10 {
            bodies.fuses.push(([X + k * 2, ground + 20, Z], 2, 0.01));
        }
        let steps = hz / 10; // exact 0.1 s for 60, 120, 240 Hz
        let dt = 1.0 / hz as f32;
        for _ in 0..steps {
            bodies.advance(dt);
        }
        let prog = bodies.support_jobs.first().map_or(1.0, |j| j.progress());
        (prog, bodies.fuses.len())
    };
    let r60 = run_rate(60);
    let r120 = run_rate(120);
    let r240 = run_rate(240);
    assert!(
        (r120.0 - r60.0).abs() < 1e-4 && (r240.0 - r60.0).abs() < 1e-4,
        "support_job progress must not scale with high refresh rate: 60Hz={} 120Hz={} 240Hz={}",
        r60.0, r120.0, r240.0
    );
    assert_eq!(
        (r120.1, r240.1),
        (r60.1, r60.1),
        "due fuse detonations must not scale with high refresh rate: 60Hz={} 120Hz={} 240Hz={}",
        r60.1, r120.1, r240.1
    );
}

/// #334: queued work and water keep the pace of simulated time at 30 frames a second and on a sped-up clock, while
/// one call still does a bounded amount: `QUEUE_SLICES` slices of queued work and six water ticks at most, with what
/// is owed beyond that carried to the next call. Held to one slice and three ticks a call, at 30 frames a second
/// collapses settled at half pace, and water flowed at half pace on calls of a tenth of a second.
#[test]
fn slow_frames_keep_pace_with_bounded_calls() {
    let ground = city::ground(X, Z);
    // Due fuses go off one a slice.
    let fuses_after = |dt: f32, calls: usize| {
        let mut bodies = Bodies::new();
        for k in 0..40 {
            bodies.fuses.push(([X + k * 4, ground + 30, Z], 1, 0.0));
        }
        let mut most = 0;
        for _ in 0..calls {
            let before = bodies.fuses.len();
            bodies.advance(dt);
            most = most.max(before - bodies.fuses.len());
        }
        (40 - bodies.fuses.len(), most)
    };
    assert_eq!(fuses_after(0.1, 1), (QUEUE_SLICES as usize, QUEUE_SLICES as usize), "one call of a tenth of a second");
    let (at60, _) = fuses_after(1.0 / 60.0, 30);
    assert_eq!(at60, 30, "half a second at 60 frames a second");
    assert_eq!(fuses_after(1.0 / 30.0, 15), (at60, 2), "half a second at 30 frames a second");
    // Behind after slow calls, `queue_owed` carries what `QUEUE_SLICES` held back and catches up on the next calls.
    let mut slow_fuses = Bodies::new();
    let mut paced_fuses = Bodies::new();
    for k in 0..40 {
        slow_fuses.fuses.push(([X + k * 4, ground + 30, Z], 1, 0.0));
        paced_fuses.fuses.push(([X + k * 4, ground + 30, Z], 1, 0.0));
    }
    for _ in 0..3 {
        slow_fuses.advance(0.1);
    }
    for _ in 0..18 {
        paced_fuses.advance(1.0 / 60.0);
    }
    assert!(40 - slow_fuses.fuses.len() < 40 - paced_fuses.fuses.len(), "three calls of a tenth of a second ran more than six fuse slices");
    for _ in 0..12 {
        slow_fuses.advance(1.0 / 60.0);
        paced_fuses.advance(1.0 / 60.0);
    }
    assert_eq!(slow_fuses.fuses.len(), paced_fuses.fuses.len(), "what three slow calls owed was not made up");

    // `support_jobs` follows world time at 10 Hz (`dt = 0.1` matches 6 calls of `1/60`) while enforcing a per-call
    // ceiling of 6 slices so a larger stall (`dt = 0.2`) remains bounded against 12 calls of `1/60` (#259).
    let progress = |b: &Bodies| b.support_jobs.first().map_or(1.0, |j| j.progress());
    let mut at_10hz = Bodies::new();
    at_10hz.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
    let mut at_60hz = Bodies::new();
    at_60hz.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
    at_10hz.advance(0.1);
    for _ in 0..6 {
        at_60hz.advance(1.0 / 60.0);
    }
    assert!(
        (progress(&at_10hz) - progress(&at_60hz)).abs() < 1e-4,
        "support_jobs at 10 Hz must match 60 Hz world-time pace ({} vs {})",
        progress(&at_10hz),
        progress(&at_60hz)
    );
    let mut stalled = Bodies::new();
    stalled.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
    let mut steady = Bodies::new();
    steady.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
    stalled.advance(0.2);
    for _ in 0..12 {
        steady.advance(1.0 / 60.0);
    }
    assert!(
        progress(&stalled) < progress(&steady),
        "a 0.2 s stall call must be bounded by the 6-slice per-call ceiling ({} vs {})",
        progress(&stalled),
        progress(&steady)
    );

    // Water steps the ticks its time holds, whatever the frame rate or the clock's rate, and six a call at most.
    let water_after = |dt: f32, calls: usize| {
        let mut wb = Bodies::new();
        wb.water.pour_at(&mut wb.ground, X + 20, ground + 2, Z + 20, 12.0, crate::water::FRESH);
        let mut most = 0;
        for _ in 0..calls {
            let before = wb.water.steps;
            wb.advance(dt);
            most = most.max(wb.water.steps - before);
        }
        (wb.water.steps, most)
    };
    let (at60, _) = water_after(1.0 / 60.0, 60);
    assert_eq!(at60, 60, "a second of water at 60 frames a second");
    for (dt, calls, what) in [(1.0 / 30.0, 30, "30 frames a second"), (4.0 / 60.0, 15, "a clock four times as fast"), (0.1, 10, "calls of a tenth of a second")] {
        let (ticks, most) = water_after(dt, calls);
        eprintln!("water at {what}: {ticks} ticks in a second against {at60} at 60 frames a second, at most {most} a call");
        assert!(ticks + 1 >= at60 && ticks <= at60, "a second of water at {what} stepped {ticks} ticks, against {at60}");
        assert!(most <= 6, "a call at {what} stepped {most} water ticks");
    }
}

/// Probe (#334): what each call costs after the Cleave through a six-storey building on a phone's budgets, at
/// `CLEAVE_HZ` calls a second (60 when unset): the worst call in milliseconds and in words told, from the cut until
/// everything it freed is gathered (two seconds at least, ten at most), and how long that took.
#[test]
#[ignore]
fn probe_cleave_call_cost() {
    let hz: f32 = std::env::var("CLEAVE_HZ").ok().and_then(|v| v.parse().ok()).unwrap_or(60.0);
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Phone, 16, 120, 1200);
    let g = city::ground(X, Z);
    cleave_building(&mut bodies, [X, g + 1, Z], [220, 260, 220]);
    let cut_y = (g + 67) as f32;
    let eye = [(X - 100) as f32, cut_y, (Z + 110) as f32];
    let (c, s) = (0.9f32.cos(), 0.9f32.sin());
    bodies.out.clear();
    bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [c, 0.0, -s], [s, 0.0, c], 1.8, 450.0, [0.0; 3]);
    let dt = 1.0 / hz;
    // The worst call (hang_tick and advance together, ms), its share in `hang_tick`, and the words it told.
    let (mut worst, mut worst_hang, mut worst_words, mut gathered) = (0f32, 0f32, 0usize, None);
    let mut f = 0;
    while f < (10.0 * hz) as usize && (f < (2.0 * hz) as usize || gathered.is_none()) {
        bodies.out.clear();
        let t = std::time::Instant::now();
        bodies.hang_tick(dt);
        let hang = t.elapsed().as_secs_f32() * 1e3;
        bodies.advance(dt);
        let ms = t.elapsed().as_secs_f32() * 1e3;
        if ms > worst {
            (worst, worst_hang) = (ms, hang);
        }
        worst_words = worst_words.max(bodies.out.len());
        f += 1;
        if gathered.is_none() && bodies.cleave_waiting() == 0 {
            gathered = Some(f);
        }
    }
    eprintln!("CLEAVE {hz} Hz phone: worst call {worst:.1} ms ({worst_hang:.1} in hang_tick), {worst_words} words; gathered after {:?} calls = {:?} s", gathered, gathered.map(|f| f as f32 / hz));
}

/// Flag 2 (#334): gathering a Cleave's freed pieces belongs on the wall clock (`hang_tick(real_dt)`),
/// not simulated time, so slow motion (0.3 -> 0.16) or stopped world time never stalls the Cleave beat.
#[test]
fn cleave_gather_runs_on_wall_clock_under_slow_motion() {
    let setup = || {
        let mut bodies = Bodies::with_unshifted_origin();
        bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
        let g = city::ground(X, Z);
        cleave_building(&mut bodies, [X, g + 1, Z], [220, 260, 220]);
        let cut_y = (g + 67) as f32;
        let eye = [(X - 100) as f32, cut_y, (Z + 110) as f32];
        let (c, s) = (0.9f32.cos(), 0.9f32.sin());
        bodies.out.clear();
        bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [c, 0.0, -s], [s, 0.0, c], 1.8, 450.0, [0.0; 3]);
        bodies
    };

    // Part A: real cleave.ts rate schedule (0.3 for 0.30 s, then 0.16 until 0.80 s, ramping to 1.0 over 0.45 s).
    let mut bodies = setup();
    let dt = 1.0f32 / 60.0;
    let mut since = 0.0f32;
    let mut frames_sched = 0usize;
    while bodies.cleave_waiting() > 0 && frames_sched < 300 {
        let rate = if since < 9.0 / 30.0 {
            0.3
        } else if since < 0.8 + 0.45 {
            let u = ((since - 0.8).max(0.0)) / 0.45;
            0.16 + 0.84 * u * u
        } else {
            1.0
        };
        bodies.out.clear();
        bodies.advance(dt * rate);
        bodies.hang_tick(dt);
        since += dt;
        frames_sched += 1;
    }
    let sec_sched = frames_sched as f32 / 60.0;
    assert!(
        bodies.cleave_waiting() == 0 && sec_sched <= 1.05,
        "Cleave gather under real slow-mo schedule took {sec_sched:.2} s ({frames_sched} frames; expected <= 1.05 s)"
    );

    // Part B: constant 0.16 slow motion must gather in the same wall-clock frames (~50, not 313).
    let mut bodies = setup();
    let mut frames_016 = 0usize;
    while bodies.cleave_waiting() > 0 && frames_016 < 300 {
        bodies.out.clear();
        bodies.advance(dt * 0.16);
        bodies.hang_tick(dt);
        frames_016 += 1;
    }
    assert!(
        bodies.cleave_waiting() == 0 && frames_016 <= 65,
        "Cleave gather at constant 0.16 took {frames_016} frames (expected <= 65)"
    );

    // Part C: stopped world time (`advance(0.0)`) must still gather via `hang_tick(1/60)`.
    let mut bodies = setup();
    let mut frames_zero = 0usize;
    while bodies.cleave_waiting() > 0 && frames_zero < 120 {
        bodies.out.clear();
        bodies.hang_tick(dt);
        bodies.advance(0.0);
        frames_zero += 1;
    }
    assert!(
        bodies.cleave_waiting() == 0 && frames_zero <= 65,
        "Cleave gather with world time stopped took {frames_zero} frames (waiting={})",
        bodies.cleave_waiting()
    );
}

/// #334: a body is made of the commonest material among its cells, by one rule (`made_of`) whether it was born
/// whole or is what a carve left. A 1,000-cell chunk of 34% wood, 30% brick, 20% roofing and 16% plaster was born
/// brick (a masonry vote in `Body::new`) and turned wood when a carve took three cells out of it. A wood slab still
/// holds together where it stops, on a floor: stopped in the air with nothing under it, as this had it until
/// #420, it comes down like anything else (`a_big_piece_stopped_with_nothing_under_it_comes_down_whatever_it_is_made_of`).
#[test]
fn a_body_is_made_of_the_same_stuff_born_and_carved() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let slab_size = [40, 20, 22];
    let slab = Body::new(1, block(slab_size, kind(WOOD, OWN)), slab_size, [X, ground + 60, Z]).seat(bodies.origin);
    assert_eq!(slab.stuff, WOOD);
    let floor: Vec<Run> = (Z..Z + 22).map(|z| Run { x0: X, x1: X + 40, y: ground + 59, z, kind: kind(CONCRETE, OWN) }).collect();
    bodies.ground.push(Edit::Runs(floor), false, None);
    bodies.next = 2;
    bodies.rest(slab);
    assert!(bodies.list.is_empty(), "a wood slab came apart into {} bodies where it stopped", bodies.list.len());

    let size = [10, 10, 10];
    let cells: Vec<Kind> = (0..1000)
        .map(|i| if i < 340 { kind(WOOD, OWN) } else if i < 640 { kind(BRICK, OWN) } else if i < 840 { kind(ROOFING, OWN) } else { kind(PLASTER, OWN) })
        .collect();
    let mut chunk = Body::new(1, cells, size, [X, ground + 60, Z]);
    assert_eq!(chunk.stuff, WOOD, "born of 34% wood, 30% brick, 20% roofing and 16% plaster");
    // A few cells off one top corner (plaster), well short of changing which material is commonest.
    let corner = add(sub(chunk.pos, chunk.com), [10.0, 10.0, 10.0]);
    let mut next = 2;
    let report = carve::carve_sphere(&mut chunk, corner, 1.7, &mut next);
    assert!(report.removed > 0 && report.removed < 10 && !report.destroyed, "the carve took {} cells", report.removed);
    assert_eq!(chunk.stuff, WOOD, "a carve that took {} cells changed what the body is made of", report.removed);
}

/// Flag 5 (#334): published ragdoll `POSE` motion at 144 Hz must interpolate smoothly across the 240 Hz
/// substep accumulator without 2:1 frame-to-frame judder.
#[test]
fn ragdoll_144hz_pose_is_smooth_without_two_to_one_judder() {
    let ground = city::ground(X, Z);
    let feet = [X as f32 + 0.5, (ground + 80) as f32, Z as f32 + 0.5];
    let mut bodies = Bodies::new();
    let rid = bodies.ragdoll_spawn(feet, 0.0);
    bodies.ragdoll_hit(rid, crate::ragdoll::BoneId::Chest.index() as u32, [450.0, 120.0, 0.0], 0.0);
    let read_pelvis = |out: &[u32]| -> Option<V> {
        let mut i = 0;
        while i + 2 <= out.len() {
            let (tag, n) = (out[i], out[i + 1] as usize);
            if tag == POSE && n >= 18 && out[i + 2] == rid {
                return Some([f32::from_bits(out[i + 3]), f32::from_bits(out[i + 4]), f32::from_bits(out[i + 5])]);
            }
            i += 2 + n;
        }
        None
    };
    let mut prev = bodies.origin.told(bodies.ragdolls[0].ragdoll.bones[0].pos);
    let mut deltas = Vec::new();
    for _ in 0..24 {
        bodies.out.clear();
        bodies.advance(1.0 / 144.0);
        let p = read_pelvis(&bodies.out).expect("POSE record emitted");
        deltas.push(dot(sub(p, prev), sub(p, prev)).sqrt());
        prev = p;
    }
    // Skip frame 0 (initial impulse settling); adjacent airborne frames must not jump by 2:1.
    let mut worst_ratio = 1.0f32;
    for w in deltas[1..18].windows(2) {
        let hi = w[0].max(w[1]);
        let lo = w[0].min(w[1]).max(1e-6);
        worst_ratio = worst_ratio.max(hi / lo);
    }
    assert!(
        worst_ratio < 1.25,
        "144 Hz ragdoll POSE judders with {worst_ratio:.2}x adjacent-frame step ratio: deltas={:?}",
        &deltas[..18]
    );
}

/// Flag 6 (#334): rest budget must persist across calls when solver steps and 60 Hz queue ticks fall on
/// different frames (e.g. 120/165 Hz in 0.05x slow motion), and sleeping bodies must not desync `owed`/`queue_owed`.
#[test]
fn dropped_block_rests_in_slow_motion_at_high_hz_and_sleeper_keeps_clocks_synced() {
    let ground = city::ground(X, Z);
    // Part A: sleeping body present must not desync owed and queue_owed.
    {
        let mut bodies = Bodies::new();
        let mut sleeper = Body::new(1, block([4, 4, 4], kind(WOOD, OWN)), [4, 4, 4], [X + 40, ground + 1, Z]).seat(bodies.origin);
        sleeper.persist_sleep = true;
        sleeper.asleep = true;
        bodies.list.push(sleeper);
        bodies.next = 2;
        bodies.advance(0.01);
        assert_eq!(bodies.owed, 0.0);
        assert_eq!(bodies.queue_owed, 0.0, "sleeping body must not leave stale queue_owed ({})", bodies.queue_owed);
    }

    // Part B: dropped non-persistent brick block at 120 Hz and 165 Hz in 0.05x slow motion must rest within 12 s.
    for hz in [120usize, 165] {
        let mut bodies = Bodies::new();
        // Include a sleeping body to mirror a street with a parked car.
        let mut sleeper = Body::new(1, block([4, 4, 4], kind(WOOD, OWN)), [4, 4, 4], [X + 60, ground + 1, Z]).seat(bodies.origin);
        sleeper.persist_sleep = true;
        sleeper.asleep = true;
        bodies.list.push(sleeper);
        // Offset phase slightly via one idle tick if desynced, then drop block 2 cells above street.
        let dropped = Body::new(2, block([4, 4, 4], kind(BRICK, OWN)), [4, 4, 4], [X, ground + 3, Z]).seat(bodies.origin);
        bodies.list.push(dropped);
        bodies.next = 3;
        let dt = (1.0 / hz as f32) * 0.05;
        let max_frames = (12.0 / dt).ceil() as usize;
        let mut rested = false;
        for _ in 0..max_frames {
            bodies.out.clear();
            bodies.advance(dt);
            if !bodies.list.iter().any(|b| b.id == 2) {
                rested = true;
                break;
            }
        }
        assert!(rested, "dropped block at {hz} Hz in 0.05x slow motion never rested within 12 s of sim time");
    }
}

/// Flag 9 (#334): ragdoll clock clears debt when all ragdolls sleep, moves immediately on a first slow-mo
/// frame (`dt < 1/240`), and resolves inter-ragdoll collisions on every substep (no `% 4` delay).
#[test]
fn ragdoll_clock_clears_asleep_debt_moves_first_slowmo_frame_and_collides_every_substep() {
    use crate::ragdoll::BoneId;
    let ground = city::ground(X, Z);
    let feet = [X as f32 + 0.5, (ground + 1) as f32, Z as f32 + 0.5];

    // 1. All-asleep ragdoll must clear ragdoll_owed (no stale debt carried into a later strike).
    {
        let mut bodies = Bodies::new();
        let rid = bodies.ragdoll_spawn(feet, 0.0);
        bodies.ragdolls[0].asleep = true;
        bodies.ragdoll_owed = 0.003;
        bodies.advance(0.002);
        assert_eq!(bodies.ragdoll_owed, 0.0, "all-asleep ragdoll retained stale ragdoll_owed={}", bodies.ragdoll_owed);
        assert!(bodies.ragdoll_hit(rid, BoneId::Chest.index() as u32, [50.0, 0.0, 0.0], 0.0));
    }

    // 2. First frame in 0.05x slow-motion at 60 Hz (`dt = 1/1200 < 1/240`) must move immediately (no 67 ms freeze).
    {
        let mut bodies = Bodies::new();
        let rid = bodies.ragdoll_spawn([feet[0], feet[1] + 40.0, feet[2]], 0.0);
        bodies.ragdoll_hit(rid, BoneId::Chest.index() as u32, [600.0, 0.0, 0.0], 0.0);
        let p0 = bodies.origin.told(bodies.ragdolls[0].ragdoll.bones[0].pos);
        bodies.out.clear();
        bodies.advance((1.0 / 60.0) * 0.05);
        let mut p1 = None;
        let mut i = 0;
        while i + 2 <= bodies.out.len() {
            if bodies.out[i] == POSE && bodies.out[i + 1] >= 18 && bodies.out[i + 2] == rid {
                p1 = Some([f32::from_bits(bodies.out[i + 3]), f32::from_bits(bodies.out[i + 4]), f32::from_bits(bodies.out[i + 5])]);
                break;
            }
            i += 2 + bodies.out[i + 1] as usize;
        }
        let p1 = p1.expect("POSE emitted on frame 1");
        let disp = dot(sub(p1, p0), sub(p1, p0)).sqrt();
        assert!(disp > 1e-3, "first 0.05x slow-mo frame froze ragdoll (disp={disp})");
    }

    // 3. An awake ragdoll overlapping a sleeping ragdoll must collide and wake it on substep 1 (no `% 4` lag).
    {
        let mut bodies = Bodies::new();
        let a = bodies.ragdoll_spawn([feet[0], feet[1] + 20.0, feet[2]], 0.0);
        let _b = bodies.ragdoll_spawn([feet[0] + 0.5, feet[1] + 20.0, feet[2]], 0.0);
        bodies.ragdolls[1].asleep = true;
        bodies.ragdoll_hit(a, BoneId::Chest.index() as u32, [50.0, 0.0, 0.0], 0.0);
        bodies.advance(crate::ragdoll::RAGDOLL_STEP);
        assert!(
            !bodies.ragdolls[1].asleep,
            "overlapping ragdoll must collide and wake on substep 1 instead of publishing 3 uncollided substeps"
        );
    }
}

/// Flag 10 (#334): carry-over in accumulators must never allow `STEPS + 1` rigid steps (4 vs 3)
/// or `25` ragdoll substeps (25 vs 24) in a single call.
#[test]
fn carry_over_never_exceeds_max_steps_per_call() {
    let ground = city::ground(X, Z);
    // 1. Rigid bodies with > MANY awake: carry-over + large dt must take at most STEPS (3), never 4.
    let mut bodies = Bodies::new();
    for i in 0..(MANY + 2) {
        let b = Body::new(
            (i + 1) as u32,
            block([2, 2, 2], kind(WOOD, OWN)),
            [2, 2, 2],
            [X + (i as i32) * 4, ground + 200, Z],
        ).seat(bodies.origin);
        bodies.list.push(b);
    }
    bodies.advance(f32::from_bits(STEP.to_bits() - 1)); // 1 ULP below STEP: `owed + cap` rounds up to `4 * STEP` under `min(cap + STEP)`
    bodies.advance(0.10);
    assert!(
        bodies.steps <= STEPS as u32,
        "rigid body carry-over ran {} steps (must not exceed STEPS={})",
        bodies.steps, STEPS as u32
    );

    // 2. Ragdolls: carry-over + large dt must run at most 24 substeps (0.1 s), never 25.
    let mut rb = Bodies::new();
    let rid = rb.ragdoll_spawn([X as f32, (ground + 20) as f32, Z as f32], 0.0);
    rb.ragdoll_hit(rid, crate::ragdoll::BoneId::Chest.index() as u32, [50.0, 0.0, 0.0], 0.0);
    rb.advance(f32::from_bits(crate::ragdoll::RAGDOLL_STEP.to_bits() - 1)); // 1 ULP below H: `owed + 24*H` rounds up to `25 * H`
    let t_before = rb.ragdolls[0].since_struck;
    rb.advance(0.20);
    let advanced = rb.ragdolls[0].since_struck - t_before;
    assert!(
        advanced <= STEP * FEW_STEPS + 1e-5,
        "ragdoll carry-over advanced {advanced:.6} s (> 24 substeps = {:.6} s)",
        STEP * FEW_STEPS
    );

    // 3. Standalone Ragdoll::step: carry-over + large dt must run at most 8 substeps (1/30 s), never 9.
    let mut solo = crate::ragdoll::Ragdoll::standing([0.0, 100.0, 0.0], 0.0);
    let mut calls = 0usize;
    solo.step(f32::from_bits(crate::ragdoll::RAGDOLL_STEP.to_bits() - 1), |_| false);
    let vy_before = solo.bones[0].vel[1];
    solo.step(0.20, |_| { calls += 1; false });
    // Each substep adds `-G * RAGDOLL_STEP` to free-falling pelvis vy; 8 substeps vs 9 differs by `G * H` (~0.409 cells/s).
    let dv_y = (vy_before - solo.bones[0].vel[1]).abs();
    let max_dv_8 = 98.1 * crate::ragdoll::RAGDOLL_STEP * 8.0 + 0.05;
    assert!(
        dv_y <= max_dv_8,
        "standalone Ragdoll::step ran >8 substeps on carry-over (dv_y={dv_y:.3}, 8-step bound={max_dv_8:.3}, solid calls={calls})"
    );
}

/// #259: A blast's release box on fresh city sectors must be time-sliced across `advance()` calls so
/// no single call stalls doing `Ground::region` + `support::release` at once, while still releasing
/// the exact same pieces within ~0.2 s of world time. Fails on main (where `release_box_below` ran
/// synchronously in one call and left `support_jobs` empty).
#[test]
fn blast_release_slices_fresh_sectors_without_stall_and_finishes_within_200ms() {
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
    let (bx, bz) = (-12..12)
        .flat_map(|bz| (-12..12).map(move |bx| (bx, bz)))
        .find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80)
        .unwrap();
    let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
    let y = city::ground(x, z) + 14;
    let at = [x, y, z];
    let low = [at[0] - SETTLE[0] as i32 / 2, at[1] - 48, at[2] - SETTLE[2] as i32 / 2];

    let seed_blasts = |bodies: &mut Bodies| {
        for i in 0..5 {
            for j in 0..3 {
                bodies.ground.push(
                    Edit::Ball { centre: [x - 40 + i * 20, y, z + j * 30], radius: 16, kind: 0 },
                    false,
                    None,
                );
            }
        }
    };

    // 1. Synchronous baseline on completely fresh sectors (split between Ground::region, support::release, and take).
    let mut sync_bodies = Bodies::new();
    seed_blasts(&mut sync_bodies);
    let t0 = std::time::Instant::now();
    let mut region = sync_bodies.ground.region(low, SETTLE);
    let gather_ms = t0.elapsed().as_secs_f64() * 1e3;
    let t1 = std::time::Instant::now();
    let (pieces, dust) = support::release(&mut region, Some((at, 16)));
    let solve_ms = t1.elapsed().as_secs_f64() * 1e3;
    let sync_pieces = pieces.len();
    let sync_cells: usize = pieces.iter().map(|p| p.cells).sum();
    let t2 = std::time::Instant::now();
    sync_bodies.take(pieces, dust, Some((at, 16)), usize::MAX);
    let take_ms = t2.elapsed().as_secs_f64() * 1e3;
    let sync_release_ms = gather_ms + solve_ms;
    let sync_call_ms = sync_release_ms + take_ms;
    assert!(sync_pieces > 0 && sync_cells > 1000, "test house must actually detach pieces ({sync_pieces} pieces, {sync_cells} cells)");
    // Advance one tick so `sync_bodies` runs the same post-`take()` physics step as the final slice of `sliced`.
    sync_bodies.out.clear();
    sync_bodies.advance(1.0 / 60.0);
    let sync_after_step_bodies = sync_bodies.list.len();
    let sync_after_step_cells: usize = sync_bodies.list.iter().map(|b| b.count).sum();

    // 2. Time-sliced `release_box_below` on completely fresh sectors.
    let mut sliced = Bodies::new();
    seed_blasts(&mut sliced);
    let te = std::time::Instant::now();
    sliced.release_box_below(at, 16, SETTLE, 48, usize::MAX);
    let enqueue_ms = te.elapsed().as_secs_f64() * 1e3;
    assert_eq!(
        sliced.support_jobs.len(),
        1,
        "release_box_below must enqueue a deferred SupportJob instead of stalling synchronously"
    );
    let mut slices = 0usize;
    let mut gather_slices = 0usize;
    let mut solve_slices = 0usize;
    let mut max_work_slice_ms = enqueue_ms;
    let mut max_slice_ms = enqueue_ms;
    let mut total_slice_ms = enqueue_ms;
    // Stop once Job 1 has detached its pieces (a falling piece may enqueue a secondary crush job on that final tick).
    while sliced.list.is_empty() && !sliced.support_jobs.is_empty() && slices < 60 {
        let was_gather = sliced.support_jobs[0].progress() < 0.20;
        sliced.out.clear();
        let ts = std::time::Instant::now();
        sliced.advance(1.0 / 60.0);
        let ms = ts.elapsed().as_secs_f64() * 1e3;
        if was_gather { gather_slices += 1 } else { solve_slices += 1 }
        if sliced.list.is_empty() {
            max_work_slice_ms = max_work_slice_ms.max(ms);
        }
        max_slice_ms = max_slice_ms.max(ms);
        total_slice_ms += ms;
        slices += 1;
    }
    let sliced_cells: usize = sliced.list.iter().map(|b| b.count).sum();
    eprintln!(
        "[#259 fresh 160x224x160] sync: gather={gather_ms:.2}ms solve={solve_ms:.2}ms take={take_ms:.2}ms (release={sync_release_ms:.2}ms, call={sync_call_ms:.2}ms, {sync_pieces} pcs, {sync_cells} cells) | \
         sliced: enqueue={enqueue_ms:.3}ms, {slices} slices ({gather_slices} gather + {solve_slices} solve), max_work_slice={max_work_slice_ms:.2}ms, max_slice={max_slice_ms:.2}ms, total={total_slice_ms:.2}ms, bodies={} ({sliced_cells} cells)",
        sliced.list.len()
    );
    assert!(!sliced.list.is_empty(), "time-sliced release must detach pieces");
    assert!(slices > 1, "fresh-sector release must span multiple slices (got {slices})");
    assert!(slices <= 12, "pieces must detach within 0.2 s of world time (took {slices} slices = {:.3} s)", slices as f32 / 60.0);
    assert_eq!(sliced.list.len(), sync_after_step_bodies, "time-sliced release must match sync body count");
    assert_eq!(sliced_cells, sync_after_step_cells, "time-sliced release must match sync cell count");
    #[cfg(not(debug_assertions))]
    assert!(
        max_slice_ms < sync_call_ms * 0.5,
        "worst single-call release time ({max_slice_ms:.2} ms) must drop well below synchronous release ({sync_call_ms:.2} ms)"
    );

    // 3. End-to-end `Bodies::blast` on fresh sectors also defers release into `support_jobs` and finishes within 0.2 s.
    let mut live = Bodies::new();
    let _ = live.blast(at, 32, None, false);
    assert!(
        !live.support_jobs.is_empty(),
        "Bodies::blast must defer its release box into support_jobs"
    );
    let mut blast_slices = 0usize;
    let mut max_blast_adv_ms = 0.0f64;
    while !live.support_jobs.is_empty() && blast_slices < 60 {
        live.out.clear();
        let ts = std::time::Instant::now();
        live.advance(1.0 / 60.0);
        max_blast_adv_ms = max_blast_adv_ms.max(ts.elapsed().as_secs_f64() * 1e3);
        blast_slices += 1;
    }
    eprintln!(
        "[#259 live blast r=32] {blast_slices} slices ({:.3} s), max_advance={max_blast_adv_ms:.2}ms, bodies={}",
        blast_slices as f32 / 60.0,
        live.list.len()
    );
    assert!(live.support_jobs.is_empty() && blast_slices <= 12, "live blast release must finish within 0.2 s (took {blast_slices} slices)");
}

/// #259 / #332: A second blast (or clearing edit) hitting cells already snapshotted by an in-flight
/// `SupportJob` must neither duplicate destroyed cells into phantom bodies nor lose surviving cells,
/// and `SupportJob`'s `shove` impulse must be forwarded to `take()`. Fails on main (which passed stale
/// cells to `take()` without revalidating against `ground.solid` and dropped `job.shove`).
#[test]
fn overlapping_blast_before_first_release_finishes_makes_no_phantom_bodies() {
    let ground = city::ground(X, Z);
    let y0 = ground + 120;

    // Part A: Exact cell conservation + split revalidation + shove forwarding when a mid-flight job's
    // already-snapshotted slab is carved in half before the job finishes.
    {
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for y in y0..y0 + 12 {
            for z in Z - 3..Z + 3 {
                runs.push(Run { x0: X - 12, x1: X + 12, y, z, kind: kind(BRICK, OWN) });
            }
        }
        let initial_cells = 24 * 12 * 6; // 1728 cells
        bodies.ground.push(Edit::Runs(runs), false, None);

        // Blast centre offset to -X so shove imparts +X horizontal velocity to detached bodies.
        let shove_at = [X - 40, y0 + 6, Z];
        bodies.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], Some((shove_at, 24)));
        assert_eq!(bodies.support_jobs.len(), 1);

        // Advance until Gather has snapshotted the full 1728-cell slab, while the job is still in-flight.
        let mut guard = 0;
        while !bodies.support_jobs.is_empty() && bodies.support_jobs[0].progress() < 0.20 && guard < 40 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            guard += 1;
        }
        assert!(
            !bodies.support_jobs.is_empty() && bodies.support_jobs[0].progress() >= 0.20,
            "job must be mid-solve after Gather with the slab snapshotted"
        );

        // Carve a 6-cell-wide gap (432 cells) right through the middle of the snapshotted slab.
        let mut carve = Vec::new();
        for y in y0..y0 + 12 {
            for z in Z - 3..Z + 3 {
                carve.push(Run { x0: X - 3, x1: X + 3, y, z, kind: 0 });
            }
        }
        let carved_cells = 6 * 12 * 6; // 432 cells
        bodies.ground.push(Edit::Runs(carve), false, None);

        // Finish the in-flight job.
        let mut finish_ticks = 0;
        while !bodies.support_jobs.is_empty() && finish_ticks < 60 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            finish_ticks += 1;
        }
        assert!(bodies.support_jobs.is_empty(), "job must finish cleanly");

        let remaining_ground = (y0..y0 + 12)
            .flat_map(|y| (Z - 3..Z + 3).flat_map(move |z| (X - 12..X + 12).map(move |x| (x, y, z))))
            .filter(|&(x, y, z)| bodies.ground.solid(x, y, z))
            .count();
        let spawned_cells: usize = bodies.list.iter().map(|b| b.count).sum();
        assert_eq!(remaining_ground, 0, "no surviving unsupported slab cells may be left in Ground");
        assert_eq!(
            spawned_cells,
            initial_cells - carved_cells,
            "cell count must be conserved with zero phantom cells (got {spawned_cells}, expected {})",
            initial_cells - carved_cells
        );
        assert_eq!(bodies.list.len(), 2, "mid-flight cut must split the surviving slab into two bodies");
        assert!(
            bodies.list.iter().all(|b| b.vel[0] > 1.0),
            "SupportJob shove must be forwarded to take() (velocities: {:?})",
            bodies.list.iter().map(|b| b.vel).collect::<Vec<_>>()
        );
    }

    // Part B: Two back-to-back overlapping `Bodies::blast()` calls on an anchored brick wall while Job 1
    // has already snapshotted the wall: every cell spawned by Job 1/Job 2 must actually exist in live
    // `Ground` after Blast 2 (zero phantom cells from cells Blast 2 cleared), zero cells may be claimed
    // twice across jobs, and no upper-wall cells may remain floating.
    {
        let mut bodies = Bodies::new();
        let base_y = ground + 1;
        let mut runs = Vec::new();
        // Ground-anchored concrete plinth (`base_y..base_y + 4`), narrow brick leg (`base_y + 4..base_y + 12`),
        // and 28x18x4 brick upper wall (`base_y + 12..base_y + 30`).
        for y in base_y..base_y + 4 {
            for z in Z - 10..Z + 10 {
                runs.push(Run { x0: X - 18, x1: X + 18, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        for y in base_y + 4..base_y + 12 {
            for z in Z - 2..Z + 2 {
                runs.push(Run { x0: X - 2, x1: X + 2, y, z, kind: kind(BRICK, OWN) });
            }
        }
        for y in base_y + 12..base_y + 30 {
            for z in Z - 2..Z + 2 {
                runs.push(Run { x0: X - 14, x1: X + 14, y, z, kind: kind(BRICK, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);

        // Blast 1 severs the narrow leg, enqueueing Job 1.
        bodies.blast([X, base_y + 8, Z], 6, None, false);
        assert!(!bodies.support_jobs.is_empty(), "Blast 1 must enqueue a time-sliced SupportJob");

        // Advance until Job 1 has completed Gather (snapshotting the whole unblasted upper wall) and is mid-solve.
        let mut guard = 0;
        while !bodies.support_jobs.is_empty() && bodies.support_jobs[0].progress() < 0.20 && guard < 30 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            guard += 1;
        }
        assert!(
            !bodies.support_jobs.is_empty() && bodies.support_jobs[0].progress() >= 0.20,
            "Job 1 must be mid-solve when Blast 2 hits the upper wall"
        );

        // Blast 2 blows out the middle of the upper wall that Job 1 already snapshotted.
        bodies.blast([X, base_y + 21, Z], 8, None, false);

        // Record every upper-wall cell that is genuinely solid in live `Ground` right after Blast 2.
        let mut solid_after_blast2: std::collections::HashSet<[i32; 3]> = std::collections::HashSet::new();
        for y in base_y + 12..base_y + 30 {
            for z in Z - 2..Z + 2 {
                for x in X - 14..X + 14 {
                    if bodies.ground.solid(x, y, z) {
                        solid_after_blast2.insert([x, y, z]);
                    }
                }
            }
        }
        let total_upper = 28 * 18 * 4;
        assert!(
            solid_after_blast2.len() < total_upper - 200,
            "Blast 2 must clear a substantial hole in the upper wall (remaining {} of {total_upper})",
            solid_after_blast2.len()
        );

        // Track only bodies newly spawned by Job 1 / Job 2 during drain.
        let mut seen_ids: std::collections::HashSet<u32> = bodies.list.iter().map(|b| b.id).collect();
        let mut claimed: std::collections::HashSet<[i32; 3]> = std::collections::HashSet::new();
        let mut phantom_cells = 0usize;
        let mut duplicate_claims = 0usize;

        let mut ticks = 0;
        while !bodies.support_jobs.is_empty() && ticks < 60 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            for b in &bodies.list {
                if !seen_ids.insert(b.id) {
                    continue;
                }
                let [nx, ny, nz] = b.size;
                for ly in 0..ny {
                    for lz in 0..nz {
                        for lx in 0..nx {
                            if b.cells[lx + nx * (lz + nz * ly)] != 0 {
                                let wc = [b.born[0] + lx as i32, b.born[1] + ly as i32, b.born[2] + lz as i32];
                                if wc[0] >= X - 14 && wc[0] < X + 14
                                    && wc[1] >= base_y + 12 && wc[1] < base_y + 30
                                    && wc[2] >= Z - 2 && wc[2] < Z + 2
                                {
                                    if !solid_after_blast2.contains(&wc) {
                                        phantom_cells += 1;
                                    }
                                    if !claimed.insert(wc) {
                                        duplicate_claims += 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            ticks += 1;
        }
        assert!(bodies.support_jobs.is_empty(), "all queued support jobs must finish");
        assert_eq!(phantom_cells, 0, "Job 1 must not spawn cells already destroyed by Blast 2 as phantom bodies");
        assert_eq!(duplicate_claims, 0, "overlapping blasts must never duplicate cells across support jobs");

        let remaining_upper: Vec<[i32; 3]> = (base_y + 12..base_y + 30)
            .flat_map(|y| (Z - 2..Z + 2).flat_map(move |z| (X - 14..X + 14).map(move |x| [x, y, z])))
            .filter(|c| bodies.ground.solid(c[0], c[1], c[2]))
            .collect();
        // Count unsupported cells directly (not `bodies.release(..., 0)`, whose `quiet` mode turns `< SMALL`
        // pieces into heaps and returns 0 bodies even when floating remnants exist).
        let check_low = [X - 24, base_y - 4, Z - 24];
        let check_size = [48usize, 48, 48];
        let check_region = bodies.ground.region(check_low, check_size);
        let mut check_loose = support::loose(&check_region);
        support::topple(&check_region, &mut check_loose);
        let mut floating_cells = 0usize;
        for y in base_y..base_y + 32 {
            for z in Z - 10..Z + 10 {
                for x in X - 18..X + 18 {
                    let idx = check_region.at(
                        (x - check_low[0]) as usize,
                        (y - check_low[1]) as usize,
                        (z - check_low[2]) as usize,
                    );
                    if check_loose[idx] {
                        floating_cells += 1;
                    }
                }
            }
        }
        assert_eq!(
            floating_cells, 0,
            "no unsupported cells (including < SMALL remnants) may remain floating in Ground after both blasts finish"
        );
        // Any upper cell still in Ground must be grounded rubble heaped by Blast 2, never floating;
        // and every cell in `solid_after_blast2` is accounted for as either claimed by a body, grounded, or dust (<= 3 cells per crumb).
        assert!(
            remaining_upper.iter().all(|c| solid_after_blast2.contains(c)),
            "remaining cells must come from solid_after_blast2"
        );
        assert!(
            claimed.len() + remaining_upper.len() <= solid_after_blast2.len()
                && claimed.len() + remaining_upper.len() + 32 >= solid_after_blast2.len(),
            "surviving upper-wall cells must be conserved without loss or duplication (claimed={}, grounded={}, dust={}, solid_after_blast2={})",
            claimed.len(),
            remaining_upper.len(),
            solid_after_blast2.len().saturating_sub(claimed.len() + remaining_upper.len()),
            solid_after_blast2.len()
        );
    }
}

/// #1924: the distance in the draw record must track the frame interval, even on a frame
/// shorter than one solver step. Drive the same level road at each cadence.
#[test]
fn driven_car_poses_follow_frame_time() {
    use living::tests::{car, level, records, run, the};
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    run(&mut bodies, 4.0, id, [1.0, 0.0, 0.0]);
    let mut prev = None;
    for fps in [30, 48, 60, 120, 144, 0, 15, 20, -1] {
        for i in 0..36 {
            // Alternate either side of the step boundary, without changing the mean.
            let dt = if fps < 0 {
                [0.033, 0.067, 0.1, 0.033, 0.133, 0.05, 0.083, 0.033, 0.267][i % 9]
            } else if fps == 0 {
                1.0 / [25.0, 45.0, 31.0, 39.0, 28.0][i % 5]
            } else {
                1.0 / fps as f32 + if i % 2 == 0 { -0.0007 } else { 0.0007 }
            };
            bodies.out.clear();
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            let elapsed = dt.min(FEW_STEPS * STEP - bodies.owed);
            bodies.advance(dt);
            assert!((bodies.last_pose_dt - elapsed).abs() < 1e-7);
            let moves = records(&bodies.draw_moves, DRAWN);
            let car = moves.last().unwrap().as_chunks::<10>().0.iter().find(|m| m[0] == id).unwrap();
            let x = f32::from_bits(car[1]);
            let speed = the(&bodies, id).vel[0];
            assert!(speed > 100.0);
            if let Some(last) = prev {
                let ratio: f32 = (x - last) / (speed * elapsed);
                assert!((ratio - 1.0).abs() < 0.03, "{fps} fps frame {i}: published/actual speed {ratio}");
            }
            prev = Some(x);
        }
    }
}

#[test]
fn rigid_pose_clock_counts_fractional_steps_and_dropped_time() {
    for (crowded, cap) in [(false, FEW_STEPS), (true, STEPS)] {
        let mut bodies = Bodies::new();
        living::tests::car(&mut bodies, [X, 2400, Z]);
        if crowded {
            for i in 0..MANY {
                bodies.throw_ball([X as f32 + i as f32 * 6.0, 2500.0, Z as f32], [0.0; 3], 1, kind(BRICK, OWN));
            }
        }
        bodies.advance(1.5 * STEP);
        bodies.advance(0.25 * STEP);
        assert_eq!(bodies.steps, 0);
        assert!((bodies.last_pose_dt - 0.25 * STEP).abs() < 1e-7);
        bodies.flush();
        assert_eq!(bodies.last_pose_dt, 0.0);
        let horizon = bodies.pose_horizon();
        bodies.advance(0.25);
        assert!((horizon - bodies.last_pose_dt).abs() < 1e-7);
        assert!((bodies.last_pose_dt - (cap - 0.75) * STEP).abs() < 1e-7);
        assert!(bodies.last_dt > bodies.last_pose_dt);
        bodies.advance(STEP);
        assert!((bodies.last_pose_dt - STEP).abs() < 1e-7);
    }
}

#[test]
fn rigid_pose_history_tracks_placement_sleep_and_origin_without_changing_solver_state() {
    let mut bodies = Bodies::new();
    let id = living::tests::car(&mut bodies, [X, 2400, Z]);
    let published = |bodies: &mut Bodies| {
        bodies.out.clear();
        bodies.flush();
        living::tests::records(&bodies.draw_moves, DRAWN).pop().unwrap()[..8].to_vec()
    };
    assert_eq!(published(&mut bodies), bodies.origin.placed(&bodies.list[0]));
    bodies.advance(STEP * 1.5);
    let q = [0.0, 1.0, 0.0, 0.0];
    assert!(bodies.place(id, [810.0, 2400.0, 4100.0], q));
    assert_eq!(published(&mut bodies), bodies.origin.placed(&bodies.list[0]));
    bodies.advance(STEP);
    assert!(bodies.set_pose(id, [870.0, 2410.0, 4100.0], q, [0.0; 3], [0.0; 3]));
    assert_eq!(published(&mut bodies), bodies.origin.placed(&bodies.list[0]));
    let b = &mut bodies.list[0];
    b.prev_pose = Some((sub(b.pos, [2.0, 0.0, 0.0]), q.map(|v| -v)));
    let solver = bodies.origin.placed(b);
    bodies.recentre_on(Origin { x: 512, z: 4096 });
    let pose = published(&mut bodies);
    assert_eq!(f32::from_bits(pose[1]), 869.0);
    assert_eq!(f32::from_bits(pose[5]).abs(), 1.0);
    assert_eq!(bodies.origin.placed(&bodies.list[0]), solver);
    bodies.list[0].asleep = true;
    assert_eq!(published(&mut bodies), solver);
    bodies.list[0].rouse();
    assert_eq!(published(&mut bodies), solver);
}
