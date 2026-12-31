use super::*;

/// #529 review item 1: A loose cell whose kind changes mid-job (e.g. fire charring wood -> char,
/// or a build overwrite) must still detach with its current live kind instead of being dropped by
/// revalidation and left floating in `Ground`. Fails on 7411f340.
#[test]
fn kind_change_on_loose_cell_mid_job_detaches_with_live_kind_and_leaves_nothing_floating() {
    let ground = city::ground(X, Z);
    let y0 = ground + 120;
    let changed_at = [X, y0 + 6, Z];
    let concrete = kind(CONCRETE, OWN);
    let brick = kind(BRICK, OWN);

    let mut b = Bodies::new();
    let mut runs = Vec::new();
    for y in y0..y0 + 12 {
        for z in Z - 3..Z + 3 {
            runs.push(Run { x0: X - 12, x1: X + 12, y, z, kind: brick });
        }
    }
    b.ground.push(Edit::Runs(runs.clone()), false, None);
    b.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], Some(([X - 40, y0 + 6, Z], 24)));
    let mut g = 0;
    while !b.support_jobs.is_empty() && b.support_jobs[0].progress() < 0.20 && g < 40 {
        b.out.clear();
        b.advance(1.0 / 60.0);
        g += 1;
    }
    assert!(!b.support_jobs.is_empty(), "job must still be in flight after Gather");
    // Overwrite one cell inside the already-snapshotted loose slab (same edit shape as fire char).
    b.ground.push(
        Edit::Runs(vec![Run { x0: changed_at[0], x1: changed_at[0] + 1, y: changed_at[1], z: changed_at[2], kind: concrete }]),
        false,
        None,
    );
    let mut ticks = 0;
    while !b.support_jobs.is_empty() && ticks < 60 {
        b.out.clear();
        b.advance(1.0 / 60.0);
        ticks += 1;
    }
    assert!(b.support_jobs.is_empty(), "job must finish");

    let left = (y0..y0 + 12)
        .flat_map(|y| (Z - 3..Z + 3).flat_map(move |z| (X - 12..X + 12).map(move |x| (x, y, z))))
        .filter(|&(x, y, z)| b.ground.solid(x, y, z))
        .count();
    let sliced_cells: usize = b.list.iter().map(|body| body.count).sum();

    // Sync reference on the same world.
    let mut s = Bodies::new();
    s.ground.push(Edit::Runs(runs), false, None);
    s.ground.push(
        Edit::Runs(vec![Run { x0: changed_at[0], x1: changed_at[0] + 1, y: changed_at[1], z: changed_at[2], kind: concrete }]),
        false,
        None,
    );
    s.release_box_below_sync([X - 40, y0 + 6, Z], 24, [160, 128, 160], 38, usize::MAX);
    let sync_cells: usize = s.list.iter().map(|body| body.count).sum();

    assert_eq!(left, 0, "a loose cell whose kind changed mid-job must not be left floating in Ground");
    assert_eq!(b.list.len(), s.list.len(), "sliced body count must match sync");
    assert_eq!(sliced_cells, sync_cells, "sliced cell count must match sync ({sliced_cells} vs {sync_cells})");
    let body = &b.list[0];
    let local = [
        (changed_at[0] - body.born[0]) as usize,
        (changed_at[1] - body.born[1]) as usize,
        (changed_at[2] - body.born[2]) as usize,
    ];
    assert_eq!(
        body.cells[body.at(local[0], local[1], local[2])],
        concrete,
        "detached body must carry the cell's updated live kind"
    );
}

/// #529 review item 2: Release enqueue-to-completion must follow world time (`dt`) so low frame rates
/// (20 Hz, 10 Hz) finish within ~0.25 s of world time even under five charges 0.2 s apart, and the
/// queue must stay bounded under bursts. Fails on 7411f340 (0.50 s at 20 Hz, 1.60 s / maxq=5 at 10 Hz).
#[test]
fn release_latency_follows_world_time_at_low_frame_rates_and_bounds_queue() {
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
    let (bx, bz) = (-12..12)
        .flat_map(|bz| (-12..12).map(move |bx| (bx, bz)))
        .find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80)
        .unwrap();
    let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
    let at = [x, city::ground(x, z) + 14, z];

    let mut lat_10hz_5 = 0.0f32;
    let mut lat_20hz_5 = 0.0f32;
    let mut maxq_10hz_5 = 0usize;
    for &(phone, dt) in &[
        (false, 1.0f32 / 60.0),
        (false, 1.0 / 20.0),
        (false, 1.0 / 10.0),
        (true, 1.0 / 30.0),
        (true, 1.0 / 20.0),
    ] {
        for &charges in &[1usize, 5] {
            let mut b = Bodies::new();
            if phone {
                b.set_budget(Tier::Phone, 48, 48, 1_200);
            }
            let mut t = 0.0f32;
            let mut fired = 0usize;
            let mut seen: std::collections::HashMap<([i32; 3], [usize; 3]), f32> = std::collections::HashMap::new();
            let mut lat: Vec<f32> = Vec::new();
            let (mut maxq, mut worst_ms) = (0usize, 0.0f64);
            let mut calls = 0usize;
            while (fired < charges || !b.support_jobs.is_empty()) && calls < 4000 {
                while fired < charges && t >= fired as f32 * 0.2 - 1e-4 {
                    let px = at[0] - 240 + fired as i32 * 120;
                    let p = [px, city::ground(px, at[2]) + 14, at[2]];
                    b.blast(p, 16, None, false);
                    fired += 1;
                }
                for j in &b.support_jobs {
                    seen.entry((j.low(), j.size())).or_insert(t);
                }
                maxq = maxq.max(b.support_jobs.len());
                b.out.clear();
                let ts = std::time::Instant::now();
                b.advance(dt);
                worst_ms = worst_ms.max(ts.elapsed().as_secs_f64() * 1e3);
                t += dt;
                calls += 1;
                let live: std::collections::HashSet<_> = b.support_jobs.iter().map(|j| (j.low(), j.size())).collect();
                seen.retain(|k, t0| if live.contains(k) { true } else { lat.push(t - *t0); false });
                for j in &b.support_jobs {
                    seen.entry((j.low(), j.size())).or_insert(t);
                }
            }
            let maxlat = lat.iter().cloned().fold(0.0f32, f32::max);
            eprintln!(
                "[#529 latency] phone={phone} dt=1/{:.0} charges={charges}: done={} maxq={maxq} max_lat={maxlat:.3}s worst_advance={worst_ms:.2}ms",
                1.0 / dt,
                lat.len()
            );
            if !phone && charges == 5 && (dt - 0.1).abs() < 1e-4 {
                lat_10hz_5 = maxlat;
                maxq_10hz_5 = maxq;
            }
            if !phone && charges == 5 && (dt - 0.05).abs() < 1e-4 {
                lat_20hz_5 = maxlat;
            }
        }
    }
    assert!(
        lat_10hz_5 <= 0.25 + 1e-4,
        "enqueue-to-release at dt=1/10 with 5 charges must stay within 0.25 s of world time (got {lat_10hz_5:.3} s, maxq={maxq_10hz_5})"
    );
    assert!(
        lat_20hz_5 <= 0.25 + 1e-4,
        "enqueue-to-release at dt=1/20 with 5 charges must stay within 0.25 s of world time (got {lat_20hz_5:.3} s)"
    );

    // Part B: Queue bounds — overlapping nearby unstarted blasts merge into one job, and a burst of
    // non-overlapping blasts stays strictly bounded by the per-tier cap (`8` desktop, `4` phone).
    {
        let mut b = Bodies::new();
        b.release_box_below(at, 16, SETTLE, 48, usize::MAX);
        b.release_box_below([at[0] + 20, at[1], at[2] + 12], 16, SETTLE, 48, usize::MAX);
        assert_eq!(
            b.support_jobs.len(),
            1,
            "overlapping nearby unstarted release boxes within the merged ceiling must coalesce into one job"
        );
        assert!(b.support_jobs[0].size()[0] == SETTLE[0] + 20 && b.support_jobs[0].size()[2] == SETTLE[2] + 12);

        for k in 0..12 {
            let px = at[0] + k * 400;
            b.release_box_below([px, city::ground(px, at[2]) + 14, at[2]], 16, SETTLE, 48, usize::MAX);
            assert!(b.support_jobs.len() <= 8, "desktop support_jobs queue exceeded hard cap 8 (len={})", b.support_jobs.len());
        }

        let mut p = Bodies::new();
        p.set_budget(Tier::Phone, 48, 48, 1_200);
        for k in 0..8 {
            let px = at[0] + k * 400;
            p.release_box_below([px, city::ground(px, at[2]) + 14, at[2]], 16, SETTLE, 48, usize::MAX);
            assert!(p.support_jobs.len() <= 4, "phone support_jobs queue exceeded hard cap 4 (len={})", p.support_jobs.len());
        }
    }
}

/// SF-like Bay barrage benchmark: Salesforce Tower + Transamerica Pyramid heroes plus dense tall/medium
/// mapped Bay buildings, 48 overlapping r=40 rockets fired at 4/s sweeping foot faces and neighboring
/// buildings with Desktop sector cache budget (64). Measures sync (`main`) vs queued (`SupportJob`) at
/// both 60 Hz (`dt = 1/60`) and stressed 25 Hz (`dt = 1/25`, matching headless WebGPU frame gaps) with
/// an exact per-phase `advance()` split (gather, solve, revalidate, take, other).
#[test]
fn sf_like_bay_barrage_profile_and_worst_step() {
    struct ClearBay;
    impl Drop for ClearBay {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }
    let _guard = ClearBay;
    crate::bay::clear();

    // Build a 1280x1280 cell (128 m x 128 m) fine Bay pack with dense mapped medium (28-34 m,
    // `tall_owned = false` -> 160x224x160 boxes) and tall (46-58 m) buildings around two SF landmarks
    // (Salesforce Tower 326 m and Transamerica Pyramid 260 m).
    let (gstep, gw, tstep, tw) = (10i32, 129i32, 10i32, 129i32);
    let mut b_defs: Vec<(Vec<[i32; 3]>, i32)> = Vec::new();
    for gz in 0..4i32 {
        for gx in 0..4i32 {
            if (gx <= 1 && gz <= 1) || (gx >= 2 && gz == 0) {
                continue; // Reserve (0..640, 0..640) for Salesforce Tower and (640..1280, 0..380) for Transamerica.
            }
            let x0 = 40 + gx * 300;
            let z0 = 40 + gz * 300;
            // Mix of 28-34 m (below 36 m TallFar cutoff -> full 160x224x160 release box) and 48-58 m towers.
            let roof = match (gx + gz * 3) % 4 {
                0 => 300,
                1 => 340,
                2 => 480,
                _ => 580,
            };
            // 8-vertex stepped-L footprint so `bay::make` building polygon tests mirror real SF lots.
            let verts = vec![
                [x0, z0, 3 | 4],
                [x0 + 240, z0, 3 | 4],
                [x0 + 240, z0 + 110, 3 | 4],
                [x0 + 180, z0 + 110, 3 | 4],
                [x0 + 180, z0 + 240, 3 | 4],
                [x0, z0 + 240, 3 | 4],
            ];
            b_defs.push((verts, roof));
        }
    }
    let nb = b_defs.len() as i32;
    let nv: i32 = b_defs.iter().map(|(v, _)| v.len() as i32).sum();
    let mut bytes: Vec<u8> = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 1280, gstep, gw, 0, 0, tstep, tw, 0, 0, nb, nv, 0, 0] {
        bytes.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(20i16.to_le_bytes()); }
    for r in 0..tw {
        for c in 0..tw {
            let (wx, wz) = (c * tstep, r * tstep);
            let mut top = 20i16;
            for (verts, roof) in &b_defs {
                if wx >= verts[0][0] && wx <= verts[1][0] && wz >= verts[0][1] && wz <= verts[4][1] {
                    top = *roof as i16;
                    break;
                }
            }
            bytes.extend(top.to_le_bytes());
        }
    }
    bytes.extend(std::iter::repeat_n(1u8, (tw * tw) as usize));
    bytes.extend(vec![1u8; (tw * tw) as usize]);
    let wall = kind(CONCRETE, OWN) as i32;
    let trim = kind(PLASTER, OWN) as i32;
    let style = (30u32 | (30u32 << 8)) as i32;
    let mut off = 0i32;
    for (verts, _) in &b_defs {
        for w in [off, verts.len() as i32, wall, trim, style, 20] {
            bytes.extend(w.to_le_bytes());
        }
        off += verts.len() as i32;
    }
    for (verts, _) in &b_defs {
        for v in verts {
            for c in v { bytes.extend(c.to_le_bytes()); }
        }
    }
    crate::bay::begin();
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    crate::bay::hero(crate::heroes::SALESFORCE, 320, 320, 20, 0);
    crate::bay::hero(crate::heroes::TRANSAMERICA, 960, 220, 20, 0);
    assert!(crate::bay::on());

    // 48 rockets at 4/s:
    // - 20 sweeping Salesforce Tower's foot (-240..+240 wide, y = 35..55 so upper hero sectors sy=2,3 are cold),
    // - 12 sweeping Transamerica Pyramid's foot (y = 35..55),
    // - 16 sweeping the dense medium & tall buildings behind them (mixing 160x224x160 and 112x144x112 boxes).
    let mut targets: Vec<[i32; 3]> = Vec::new();
    for i in 0..20usize {
        let s = ((i as f32) * 0.618) % 1.0;
        let row = ((i as f32) * 0.381) % 1.0;
        let x = 320 + ((s - 0.5) * 480.0) as i32;
        let y = 35 + (row * 20.0) as i32;
        let z = 110 + ((i % 3) as i32) * 35;
        targets.push([x, y, z]);
    }
    for i in 0..12usize {
        let s = ((i as f32) * 0.618) % 1.0;
        let row = ((i as f32) * 0.381) % 1.0;
        let x = 960 + ((s - 0.5) * 380.0) as i32;
        let y = 35 + (row * 20.0) as i32;
        let z = 90 + ((i % 3) as i32) * 35;
        targets.push([x, y, z]);
    }
    for i in 0..16usize {
        let b_idx = i % b_defs.len();
        let v0 = b_defs[b_idx].0[0];
        let s = ((i as f32) * 0.618) % 1.0;
        let x = v0[0] + 20 + (s * 180.0) as i32;
        let y = 40 + ((i % 3) as i32) * 20;
        let z = v0[1] + 20 + (((i / 2) % 3) as i32) * 60;
        targets.push([x, y, z]);
    }

    // In debug builds (`cargo test --locked` on CI), run a fast 4-rocket smoke pass so CI stays quick;
    // in release builds, run the full 48-rocket barrage at both 60 Hz and 25 Hz and enforce the #259 bar.
    #[cfg(debug_assertions)]
    targets.truncate(4);

    let pct = |xs: &[f64], f: f64| -> f64 {
        if xs.is_empty() { return 0.0; }
        let mut s = xs.to_vec();
        s.sort_by(|a, b| a.total_cmp(b));
        s[((s.len() - 1) as f64 * f).round() as usize]
    };

    let run_barrage = |sync_mode: bool, dt: f32| {
        struct ResetSync;
        impl Drop for ResetSync {
            fn drop(&mut self) {
                SYNC_RELEASE_FOR_BENCH.with(|c| c.set(false));
            }
        }
        let _reset_sync = ResetSync;
        SYNC_RELEASE_FOR_BENCH.with(|c| c.set(sync_mode));
        SF_PROF.with(|p| *p.borrow_mut() = SfProf::default());
        let mut b = Bodies::new();
        b.set_budget(Tier::Desktop, 64, 320, 2_000);
        let mut blast_times = Vec::new();
        let mut adv_times = Vec::new();
        let mut worst_sup_call = (0.0f64, 0.0f64, 0usize, 0.0f64, 0.0f64, 0usize, 0.0f64);
        let mut worst_nosup_ms = 0.0f64;
        let mut max_sup_in_call = 0.0f64;
        let frames_per_rocket = ((0.25 / dt).round() as usize).max(1);

        let mut step_once = |b: &mut Bodies| {
            b.out.clear();
            let before = SF_PROF.with(|p| p.borrow().clone());
            let ta = std::time::Instant::now();
            b.advance(dt);
            let ams = ta.elapsed().as_secs_f64() * 1e3;
            let after = SF_PROF.with(|p| p.borrow().clone());
            let dg = after.gather_ms - before.gather_ms;
            let dcold = after.gather_cold_sectors - before.gather_cold_sectors;
            let ds = after.solve_ms - before.solve_ms;
            let dr = after.reval_ms - before.reval_ms;
            let drf = after.reval_fills - before.reval_fills;
            let dtake = after.take_ms - before.take_ms;
            let sup_ms = dg + ds + dr + dtake;
            let did_sup = after.gather_slices > before.gather_slices
                || after.solve_slices > before.solve_slices
                || after.jobs_done > before.jobs_done;
            if did_sup {
                max_sup_in_call = max_sup_in_call.max(sup_ms);
                if ams > worst_sup_call.0 {
                    worst_sup_call = (ams, dg, dcold, ds, dr, drf, dtake);
                }
            } else {
                worst_nosup_ms = worst_nosup_ms.max(ams);
            }
            adv_times.push(ams);
        };

        let mut max_q = 0usize;
        for &at in &targets {
            let tb = std::time::Instant::now();
            b.blast(at, 40, None, false);
            blast_times.push(tb.elapsed().as_secs_f64() * 1e3);
            max_q = max_q.max(b.support_jobs.len());
            for _ in 0..frames_per_rocket {
                step_once(&mut b);
                max_q = max_q.max(b.support_jobs.len());
            }
        }
        // Equal watch tail (2.0 s of world time) in BOTH sync and queued, plus drain any leftover jobs.
        let watch_frames = ((2.0 / dt).round() as usize).max(1);
        for _ in 0..watch_frames {
            step_once(&mut b);
            max_q = max_q.max(b.support_jobs.len());
        }
        let mut extra_drain = 0usize;
        while !b.support_jobs.is_empty() {
            step_once(&mut b);
            extra_drain += 1;
        }
        let prof = SF_PROF.with(|p| p.borrow().clone());
        let b_tot: f64 = blast_times.iter().sum();
        let a_tot: f64 = adv_times.iter().sum();
        let b_max = blast_times.iter().copied().fold(0.0f64, f64::max);
        let a_max = adv_times.iter().copied().fold(0.0f64, f64::max);
        let b_p50 = pct(&blast_times, 0.5);
        let b_p90 = pct(&blast_times, 0.9);
        let a_p90 = pct(&adv_times, 0.9);
        (b_tot, b_p50, b_p90, b_max, a_tot, a_p90, a_max, max_sup_in_call, worst_sup_call, worst_nosup_ms, adv_times.len(), extra_drain, max_q, b.ground.fills, prof)
    };

    #[cfg(debug_assertions)]
    let schedules: &[(&str, f32)] = &[("60Hz", 1.0f32 / 60.0)];
    #[cfg(not(debug_assertions))]
    let schedules: &[(&str, f32)] = &[("60Hz", 1.0f32 / 60.0), ("25Hz", 1.0f32 / 25.0)];

    for &(label, dt) in schedules {
        let (sb_tot, sb_p50, sb_p90, sb_max, sa_tot, sa_p90, sa_max, _, _, _, s_calls, _, _, s_fills, sprof) = run_barrage(true, dt);
        let (qb_tot, qb_p50, qb_p90, qb_max, qa_tot, qa_p90, qa_max, qsup_max, wsup, wnosup, q_calls, q_drain, q_maxq, q_fills, qprof) = run_barrage(false, dt);
        let q_other = qa_tot - (qprof.gather_ms + qprof.solve_ms + qprof.reval_ms + qprof.take_ms);
        eprintln!(
            "[SF {label} SYNC  ] blast p50/p90/max={sb_p50:.1}/{sb_p90:.1}/{sb_max:.1}ms tot={sb_tot:.1}ms | adv({s_calls}) p90/max={sa_p90:.1}/{sa_max:.1}ms tot={sa_tot:.1}ms | TOTAL={:.1}ms | jobs={} cold={} gfills={s_fills} gather={:.1}ms solve={:.1}ms take={:.1}ms",
            sb_tot + sa_tot, sprof.jobs_done, sprof.gather_cold_sectors, sprof.gather_ms, sprof.solve_ms, sprof.take_ms
        );
        eprintln!(
            "[SF {label} QUEUED] blast p50/p90/max={qb_p50:.1}/{qb_p90:.1}/{qb_max:.1}ms tot={qb_tot:.1}ms | adv({q_calls},drain={q_drain}) p90/max={qa_p90:.1}/{qa_max:.1}ms tot={qa_tot:.1}ms | TOTAL={:.1}ms | jobs={} maxq={q_maxq} flush={}({:.1}ms) cold={} gfills={q_fills} gather={:.1}ms(max={:.1}ms,{}sl) solve={:.1}ms(max={:.1}ms {:?},{}sl) reval={:.1}ms(max={:.1}ms,fills={}) take={:.1}ms(max={:.1}ms) other={q_other:.1}ms",
            qb_tot + qa_tot, qprof.jobs_done, qprof.forced_flushes, qprof.forced_flush_ms, qprof.gather_cold_sectors, qprof.gather_ms, qprof.gather_max_ms, qprof.gather_slices, qprof.solve_ms, qprof.solve_max_ms, qprof.solve_max_phase, qprof.solve_slices, qprof.reval_ms, qprof.reval_max_ms, qprof.reval_fills, qprof.take_ms, qprof.take_max_ms
        );
        let ratio = (qb_tot + qa_tot) / (sb_tot + sa_tot).max(1.0);
        eprintln!(
            "[SF {label} SPLIT ] worst_adv={qa_max:.1}ms (sup_call={:.1}ms [g={:.1}({}cold) s={:.1} r={:.1}({}f) t={:.1} rest={:.1}], nosup_call={wnosup:.1}ms, max_sup_only={qsup_max:.1}ms) vs sync_blast_max={sb_max:.1}ms | total_ratio={ratio:.2}x",
            wsup.0, wsup.1, wsup.2, wsup.3, wsup.4, wsup.5, wsup.6, (wsup.0 - (wsup.1 + wsup.3 + wsup.4 + wsup.6)).max(0.0)
        );
        assert_eq!(qprof.forced_flushes, 0, "SF {label} 4/s barrage must not hit queue-cap synchronous flushes");
        assert_eq!(q_drain, 0, "SF {label} support queue must finish within the watch tail");
        #[cfg(not(debug_assertions))]
        {
            assert!(
                qa_max <= sb_max,
                "SF {label} worst queued advance ({qa_max:.1} ms) must not exceed sync worst blast ({sb_max:.1} ms)"
            );
            assert!(
                ratio <= 1.20,
                "SF {label} total queued work ({:.1} ms) must stay within 20% of sync ({:.1} ms), got {ratio:.2}x",
                qb_tot + qa_tot,
                sb_tot + sa_tot
            );
        }
    }
}

/// #529 round-3 fix 1: Middle-inserted edits (`after = Some(0)`) and `forget_columns`/`world_regrow`
/// mid-solve must revalidate in-flight `SupportJob` pieces via `Ground::edit_gen` + `recent_mutations`
/// rather than assuming `Ground::edits` is append-only. Fails on `e5d64311` (spawns 1,200-cell phantom
/// body on mid-inserted clear, carries stale `BRICK` on mid-inserted `CONCRETE`, and misses `forget_columns`).
#[test]
fn middle_inserted_edit_and_regrow_revalidate_in_flight_support_job() {
    let ground = city::ground(X, Z);
    let y0 = ground + 120;
    let brick = kind(BRICK, OWN);
    let concrete = kind(CONCRETE, OWN);
    let make_slab = |k: Kind| {
        let mut runs = Vec::new();
        for y in y0..y0 + 12 {
            for z in Z - 2..Z + 3 {
                runs.push(Run { x0: X - 10, x1: X + 10, y, z, kind: k });
            }
        }
        runs // 20 * 12 * 5 = 1,200 cells
    };
    let marker = || vec![Run { x0: X + 220, x1: X + 221, y: y0, z: Z, kind: brick }];

    // Part A: Mid-solve clear inserted with `after = Some(0)` must produce 0 phantom bodies.
    {
        let mut b = Bodies::new();
        b.ground.push(Edit::Runs(make_slab(brick)), false, None);
        b.ground.push(Edit::Runs(marker()), true, None);
        b.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], None);

        let mut guard = 0;
        while !b.support_jobs.is_empty() && b.support_jobs[0].progress() < 0.20 && guard < 40 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            guard += 1;
        }
        assert!(
            !b.support_jobs.is_empty() && b.support_jobs[0].progress() >= 0.20,
            "job must be mid-solve after Gather"
        );

        // Insert clear BEFORE the `ours = true` marker (`after = Some(0)` inserts at index 1, shifting
        // the non-overlapping marker into index 2 = old `edits_at`).
        b.ground.push(Edit::Runs(make_slab(0)), false, Some(0));

        let mut ticks = 0;
        while !b.support_jobs.is_empty() && ticks < 60 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            ticks += 1;
        }
        assert!(b.support_jobs.is_empty());
        assert_eq!(
            b.list.len(),
            0,
            "middle-inserted clear (after = Some(0)) mid-solve must produce 0 phantom bodies (got {} bodies, {} cells)",
            b.list.len(),
            b.list.iter().map(|x| x.count).sum::<usize>()
        );
    }

    // Part B: Mid-solve kind-change (`BRICK` -> `CONCRETE`) inserted with `after = Some(0)` must be
    // reflected in the detached body instead of carrying stale `BRICK`.
    {
        let mut b = Bodies::new();
        b.ground.push(Edit::Runs(make_slab(brick)), false, None);
        b.ground.push(Edit::Runs(marker()), true, None);
        b.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], None);

        let mut guard = 0;
        while !b.support_jobs.is_empty() && b.support_jobs[0].progress() < 0.20 && guard < 40 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            guard += 1;
        }
        assert!(!b.support_jobs.is_empty() && b.support_jobs[0].progress() >= 0.20);

        // Drop `kept` so revalidation cannot mask the missed edit via the warm cache shortcut.
        b.ground.push(Edit::Runs(make_slab(concrete)), false, Some(0));
        b.ground.kept.clear();

        let mut ticks = 0;
        while !b.support_jobs.is_empty() && ticks < 60 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            ticks += 1;
        }
        assert!(b.support_jobs.is_empty());
        assert_eq!(b.list.len(), 1, "slab must detach as 1 body");
        let body = &b.list[0];
        assert_eq!(body.count, 1200);
        let sample_kind = body.cells.iter().copied().find(|&k| k != 0).unwrap_or(0);
        assert_eq!(
            sample_kind, concrete,
            "middle-inserted CONCRETE kind change must carry live CONCRETE instead of stale BRICK"
        );
    }

    // Part C: `forget_columns` (as called by `world_regrow` / `ground_came`) mid-solve mutates Ground
    // without changing `edits.len()`, and must still trigger revalidation cleanly.
    {
        let mut b = Bodies::new();
        b.ground.push(Edit::Runs(make_slab(brick)), false, None);
        b.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], None);

        let mut guard = 0;
        while !b.support_jobs.is_empty() && b.support_jobs[0].progress() < 0.20 && guard < 40 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            guard += 1;
        }
        assert!(!b.support_jobs.is_empty() && b.support_jobs[0].progress() >= 0.20);

        // Simulate underlying column data changing (e.g. Bay pack reload via `world_regrow`) with
        // `edits.len()` unchanged, followed by `forget_columns`.
        b.ground.edits[0] = Edit::Runs(Vec::new());
        b.ground.forget_columns(X - 24, Z - 24, X + 24, Z + 24);

        let mut ticks = 0;
        while !b.support_jobs.is_empty() && ticks < 60 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            ticks += 1;
        }
        assert!(b.support_jobs.is_empty());
        assert_eq!(
            b.list.len(),
            0,
            "forget_columns / world_regrow mid-solve must revalidate and spawn 0 phantom bodies"
        );
    }
}

/// #529 round-3 fix 2: `release_box_below` must NEVER depend on LRU `Ground::kept` warmth (`is_box_warm`)
/// or jump ahead of an overlapping queued blast `SupportJob`. An identical blast + `crush(..., 120_000.0, true)`
/// must yield the exact same rigid body wall (not dust) whether `kept` is warm or freshly cleared.
/// Fails on `e5d64311` (warm `kept` runs `crush`'s `remaining = 0` sync fast-path ahead of the blast's
/// `SupportJob`, vaporizing the ~979-cell wall to dust, while cleared `kept` keeps the rigid body).
#[test]
fn crush_near_queued_blast_is_cache_independent_and_preserves_rigid_body() {
    let ground = city::ground(X, Z);
    let base_y = ground + 1;
    let run_case = |clear_kept_before_crush: bool| -> (usize, usize, usize) {
        let mut b = Bodies::new();
        // Clear a clean envelope above the ground so city geometry never interferes.
        let mut clear = Vec::new();
        for y in base_y..base_y + 44 {
            for z in Z - 24..Z + 24 {
                clear.push(Run { x0: X - 28, x1: X + 28, y, z, kind: 0 });
            }
        }
        b.ground.push(Edit::Runs(clear), false, None);

        let mut wall = Vec::new();
        // Ground-anchored concrete plinth (`base_y..base_y + 4`).
        for y in base_y..base_y + 4 {
            for z in Z - 10..Z + 10 {
                wall.push(Run { x0: X - 20, x1: X + 20, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        // Narrow brick leg (`base_y + 4..base_y + 10`) that Blast 1 severs.
        for y in base_y + 4..base_y + 10 {
            for z in Z - 2..Z + 2 {
                wall.push(Run { x0: X - 2, x1: X + 2, y, z, kind: kind(BRICK, OWN) });
            }
        }
        // Upper brick wall: 30 x 14 x 4 = 1,680 cells (~1,000+ surviving after crush burst) standing on the leg.
        for y in base_y + 10..base_y + 24 {
            for z in Z - 2..Z + 2 {
                wall.push(Run { x0: X - 15, x1: X + 15, y, z, kind: kind(BRICK, OWN) });
            }
        }
        b.ground.push(Edit::Runs(wall), false, None);

        // Blast severs the narrow leg and enqueues a deferred `SupportJob` (`max_bodies = usize::MAX`),
        // and warm the local sectors in `Ground::kept` as a real rocket barrage does.
        b.blast([X, base_y + 6, Z], 5, None, false);
        assert!(!b.support_jobs.is_empty(), "blast must enqueue a deferred SupportJob");
        let _ = b.ground.region([X - 48, base_y - 48, Z - 48], [96, 128, 96]);

        if clear_kept_before_crush {
            b.ground.kept.clear();
        }

        // Fragmenting impact (`push = 120_000.0`, `fragments = true` -> `radius = 6`, `size = [48, 96, 48]`,
        // `vol = 221_184 <= 250_000`, `remaining = 0`) hitting the undermined upper wall while the blast's
        // `SupportJob` is still queued.
        b.crush([X + 6, base_y + 17, Z], 120_000.0, true);

        let mut ticks = 0;
        while !b.support_jobs.is_empty() && ticks < 120 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            ticks += 1;
        }
        assert!(b.support_jobs.is_empty(), "support jobs must drain");

        let max_body = b.list.iter().map(|x| x.count).max().unwrap_or(0);
        let total_cells: usize = b.list.iter().map(|x| x.count).sum();
        (b.list.len(), max_body, total_cells)
    };

    let warm = run_case(false);
    let cold = run_case(true);
    assert_eq!(
        warm, cold,
        "warm kept ({warm:?}) and cleared kept ({cold:?}) must produce identical physics outcomes"
    );
    assert!(
        warm.1 >= 700,
        "undermined wall must survive as a large rigid body, not be vaporized to dust by crush (got max_body={}, total_cells={})",
        warm.1,
        warm.2
    );
}

/// #529 round-3 fix 3: A `fill` edit (player build, `rest()`, `heap()`) landing between multi-slice
/// `Gather` slices straddling a sector seam (`x_seam = 768`, `sx 11 -> 12`) must repair the already-gathered
/// sector before `Gather -> Solve` so a 100%-grounded structure is never sheared and falsely detached.
/// Fails on `e5d64311` (falsely detaches the `sx = 12` cantilever half of a 192-cell grounded L-beam).
#[test]
fn multi_slice_gather_repairs_mid_gather_fill_across_sector_seam() {
    let mut b = Bodies::new();
    let x_seam = 768i32; // exact boundary between sx = 11 (`704..768`) and sx = 12 (`768..832`)
    let sz0 = Z.div_euclid(64);
    let z_pad_lo = sz0 * 64;
    let z_beam = (sz0 + 1) * 64 + 12; // inside `sz1 = sz0 + 1`
    let ground_y = city::ground(x_seam, z_beam).max(city::ground(x_seam - 8, z_beam)).max(city::ground(x_seam + 8, z_beam));
    let sy0 = (ground_y - 64).div_euclid(64);
    let y_low = sy0 * 64;

    // Place a clean ground pad at `y = ground_y` and touch all 4 `sy` layers across `(sz0..=sz0+1, 11..=12)`
    // with a benign edit so every sector in the 2x4x2 box is cold after `kept.clear()` (16 cold sectors total).
    let mut clear = Vec::new();
    for y in ground_y + 1..ground_y + 40 {
        for z in z_beam - 8..z_beam + 12 {
            clear.push(Run { x0: x_seam - 16, x1: x_seam + 16, y, z, kind: 0 });
        }
    }
    b.ground.push(Edit::Runs(clear), false, None);

    let mut pad = Vec::new();
    for z in z_beam - 8..z_beam + 12 {
        pad.push(Run { x0: x_seam - 16, x1: x_seam + 16, y: ground_y, z, kind: kind(EARTH, OWN) });
    }
    b.ground.push(Edit::Runs(pad), false, None);

    let mut cold_markers = Vec::new();
    for sy in sy0..=sy0 + 3 {
        for sz in sz0..=sz0 + 1 {
            for sx in 11..=12 {
                let wx = sx * 64 + 1;
                let wy = sy * 64 + 1;
                let wz = sz * 64 + 1;
                if !(wx >= x_seam - 16 && wx < x_seam + 16 && wz >= z_beam - 8 && wz < z_beam + 12) {
                    cold_markers.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind: 0 });
                }
            }
        }
    }
    cold_markers.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
    b.ground.push(Edit::Runs(cold_markers), false, None);
    b.ground.kept.clear();

    // Enqueue a 128x224x128 job spanning `sx = 11..=12`, `sy = sy0..=sy0+3` (4 layers), `sz = sz0..=sz0+1`
    // (16 cold sectors). At Desktop `gather_cold = 6`:
    // - Slice 1 gathers 6 sectors: `(sz0, 11)` (4) + half of `(sz0, 12)` (2).
    // - Slice 2 gathers 6 sectors: rest of `(sz0, 12)` (2) + ALL of `(sz1, 11)` (4).
    // Right after Slice 2, `(sz1, 11)` is already gathered while `(sz1, 12)` has NOT been gathered yet!
    b.enqueue_support_job([x_seam - 64, y_low, z_pad_lo], [128, 224, 128], None);
    b.advance(1.0 / 60.0);
    b.advance(1.0 / 60.0);
    assert!(
        !b.support_jobs.is_empty() && b.support_jobs[0].needs_gather(),
        "job must still be mid-Gather right across the sx=11 -> sx=12 seam"
    );

    // Add a 100%-grounded 192-cell brick L-beam straddling `x_seam = 768`:
    // - Vertical grounded leg in `sx = 11`: 4 x 8 x 4 = 128 cells (`y = ground_y + 1..ground_y + 9`).
    // - Attached horizontal arm in `sx = 12`: 4 x 4 x 4 = 64 cells (`y = ground_y + 5..ground_y + 9`).
    let mut beam = Vec::new();
    for y in ground_y + 1..ground_y + 5 {
        for z in z_beam..z_beam + 4 {
            beam.push(Run { x0: x_seam - 4, x1: x_seam, y, z, kind: kind(BRICK, OWN) });
        }
    }
    for y in ground_y + 5..ground_y + 9 {
        for z in z_beam..z_beam + 4 {
            beam.push(Run { x0: x_seam - 4, x1: x_seam + 4, y, z, kind: kind(BRICK, OWN) });
        }
    }
    b.ground.push(Edit::Runs(beam), false, None);

    let mut ticks = 0;
    while !b.support_jobs.is_empty() && ticks < 80 {
        b.out.clear();
        b.advance(1.0 / 60.0);
        ticks += 1;
    }
    assert!(b.support_jobs.is_empty(), "job must finish cleanly");

    let mut beam_remaining = 0usize;
    for y in ground_y + 1..ground_y + 9 {
        for z in z_beam..z_beam + 4 {
            for x in x_seam - 4..x_seam {
                if b.ground.solid(x, y, z) {
                    beam_remaining += 1;
                }
            }
        }
    }
    for y in ground_y + 5..ground_y + 9 {
        for z in z_beam..z_beam + 4 {
            for x in x_seam..x_seam + 4 {
                if b.ground.solid(x, y, z) {
                    beam_remaining += 1;
                }
            }
        }
    }
    let falsely_detached_cells = 192usize.saturating_sub(beam_remaining);
    assert_eq!(
        falsely_detached_cells, 0,
        "100%-grounded L-beam across sx 11->12 seam must stay intact (beam_remaining={beam_remaining}, falsely_detached_cells={falsely_detached_cells})"
    );
    assert_eq!(beam_remaining, 192);
}

/// #529 round-3 re-check: a symmetric clear (`is_fill == false`) straddling a sector seam mid-`Gather` must also
/// re-gather its affected sectors so a balanced T-tower never becomes lopsided in a torn `Region` and falsely topples.
#[test]
fn multi_slice_gather_repairs_mid_gather_clear_across_sector_seam() {
    let mut b = Bodies::new();
    let x_seam = 768i32; // exact boundary between sx = 11 (`704..768`) and sx = 12 (`768..832`)
    let sz0 = Z.div_euclid(64);
    let z_pad_lo = sz0 * 64;
    let z_t = (sz0 + 1) * 64 + 12;
    let ground_y = city::ground(x_seam, z_t).max(city::ground(x_seam - 16, z_t)).max(city::ground(x_seam + 16, z_t));
    let sy0 = (ground_y - 64).div_euclid(64);
    let y_low = sy0 * 64;

    let mut clear = Vec::new();
    for y in ground_y + 1..ground_y + 44 {
        for z in z_t - 8..z_t + 12 {
            clear.push(Run { x0: x_seam - 20, x1: x_seam + 20, y, z, kind: 0 });
        }
    }
    b.ground.push(Edit::Runs(clear), false, None);

    let mut pad = Vec::new();
    for z in z_t - 8..z_t + 12 {
        pad.push(Run { x0: x_seam - 20, x1: x_seam + 20, y: ground_y, z, kind: kind(EARTH, OWN) });
    }
    b.ground.push(Edit::Runs(pad), false, None);

    // Grounded symmetric brick T-tower centered on `x_seam = 768`:
    // - Vertical stem: 4 x 16 x 4 = 256 cells (`x = x_seam - 2 .. x_seam + 2`, `y = ground_y + 1 .. + 17`)
    // - Two symmetric arms: 10 x 4 x 4 = 160 cells each (`x = x_seam - 12 .. x_seam - 2` and `x_seam + 2 .. x_seam + 12`, `y = ground_y + 13 .. + 17`)
    let mut tower = Vec::new();
    for y in ground_y + 1..ground_y + 13 {
        for z in z_t..z_t + 4 {
            tower.push(Run { x0: x_seam - 2, x1: x_seam + 2, y, z, kind: kind(BRICK, OWN) });
        }
    }
    for y in ground_y + 13..ground_y + 17 {
        for z in z_t..z_t + 4 {
            tower.push(Run { x0: x_seam - 12, x1: x_seam + 12, y, z, kind: kind(BRICK, OWN) });
        }
    }
    b.ground.push(Edit::Runs(tower), false, None);

    let mut cold_markers = Vec::new();
    for sy in sy0..=sy0 + 3 {
        for sz in sz0..=sz0 + 1 {
            for sx in 11..=12 {
                let wx = sx * 64 + 1;
                let wy = sy * 64 + 1;
                let wz = sz * 64 + 1;
                if !(wx >= x_seam - 20 && wx < x_seam + 20 && wz >= z_t - 8 && wz < z_t + 12) {
                    cold_markers.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind: 0 });
                }
            }
        }
    }
    cold_markers.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
    b.ground.push(Edit::Runs(cold_markers), false, None);
    b.ground.kept.clear();

    // Advance 2 slices so `(sz1, 11)` is gathered while `(sz1, 12)` is NOT yet gathered.
    b.enqueue_support_job([x_seam - 64, y_low, z_pad_lo], [128, 224, 128], None);
    b.advance(1.0 / 60.0);
    b.advance(1.0 / 60.0);
    assert!(!b.support_jobs.is_empty() && b.support_jobs[0].needs_gather());

    // Symmetrically clear both arms mid-Gather across `x_seam` (`is_fill == false`).
    let mut arm_clear = Vec::new();
    for y in ground_y + 13..ground_y + 17 {
        for z in z_t..z_t + 4 {
            arm_clear.push(Run { x0: x_seam - 12, x1: x_seam - 2, y, z, kind: 0 });
            arm_clear.push(Run { x0: x_seam + 2, x1: x_seam + 12, y, z, kind: 0 });
        }
    }
    b.ground.push(Edit::Runs(arm_clear), false, None);

    let mut ticks = 0;
    while !b.support_jobs.is_empty() && ticks < 80 {
        b.out.clear();
        b.advance(1.0 / 60.0);
        ticks += 1;
    }
    assert!(b.support_jobs.is_empty());

    let mut stem_remaining = 0usize;
    for y in ground_y + 1..ground_y + 17 {
        for z in z_t..z_t + 4 {
            for x in x_seam - 2..x_seam + 2 {
                if b.ground.solid(x, y, z) {
                    stem_remaining += 1;
                }
            }
        }
    }
    assert_eq!(
        stem_remaining, 256,
        "symmetric T-tower stem must stay 100% standing after symmetric mid-gather clear (stem_remaining={stem_remaining}, bodies={})",
        b.list.len()
    );
    assert_eq!(b.list.len(), 0, "no false topple bodies should spawn from intact stem");
}

/// #529 round-3 fix 4: `SupportJob::try_merge_unstarted` must preserve the stronger/wider blast `shove`
/// (by radius) and the larger `max_bodies` so a `radius = 2` crush merging into an unstarted `radius = 40`
/// rocket job never overwrites `shove` or strands a 480-cell steel car 30 cells away.
/// Fails on `e5d64311` (`shove.or(self.shove)` overwrote `radius = 40` with `radius = 2`, leaving `car_rem == 480`).
#[test]
fn try_merge_unstarted_preserves_stronger_shove_and_detaches_car() {
    let mut b = Bodies::new();
    let blast_at = [700, 164, 4070];
    let gy = 160;
    // Clear above `gy` and place a solid flat `EARTH` road pad at `y = gy` around `[700, 160, 4070]`.
    let mut clear = Vec::new();
    for y in gy + 1..gy + 40 {
        for z in blast_at[2] - 48..blast_at[2] + 48 {
            clear.push(Run { x0: blast_at[0] - 48, x1: blast_at[0] + 56, y, z, kind: 0 });
        }
    }
    b.ground.push(Edit::Runs(clear), false, None);

    let mut pad = Vec::new();
    for z in blast_at[2] - 48..blast_at[2] + 48 {
        pad.push(Run { x0: blast_at[0] - 48, x1: blast_at[0] + 56, y: gy, z, kind: kind(EARTH, OWN) });
    }
    b.ground.push(Edit::Runs(pad), false, None);

    // 480-cell freestanding steel car (`12 x 5 x 8 = 480`) standing on the road 30 cells away from `blast_at`.
    let (cx0, cx1) = (blast_at[0] + 24, blast_at[0] + 36);
    let (cy0, cy1) = (gy + 1, gy + 6);
    let (cz0, cz1) = (blast_at[2] - 4, blast_at[2] + 4);
    let mut car = Vec::new();
    for y in cy0..cy1 {
        for z in cz0..cz1 {
            car.push(Run { x0: cx0, x1: cx1, y, z, kind: kind(crate::kinds::STEEL, OWN) });
        }
    }
    b.ground.push(Edit::Runs(car), false, None);
    b.ground.kept.clear();

    // Enqueue an unstarted `radius = 40` rocket release box (`max_bodies = usize::MAX`), then merge an
    // overlapping `radius = 2` fragmenting crush (`max_bodies = 1`).
    b.release_box_below(blast_at, 40, SETTLE, 48, usize::MAX);
    b.release_box_below([blast_at[0] + 2, blast_at[1], blast_at[2]], 2, [20, 32, 20], 16, 1);

    assert_eq!(b.support_jobs.len(), 1, "overlapping crush must coalesce into the unstarted rocket job");
    assert_eq!(
        b.support_jobs[0].shove(),
        Some((blast_at, 40)),
        "merging a radius=2 crush must preserve the stronger radius=40 shove"
    );
    assert_eq!(
        b.support_jobs[0].max_bodies(),
        usize::MAX,
        "merging a fragmenting crush must not downgrade max_bodies"
    );

    let mut ticks = 0;
    while !b.support_jobs.is_empty() && ticks < 80 {
        b.out.clear();
        b.advance(1.0 / 60.0);
        ticks += 1;
    }
    assert!(b.support_jobs.is_empty());

    let car_rem = (cy0..cy1)
        .flat_map(|y| (cz0..cz1).flat_map(move |z| (cx0..cx1).map(move |x| (x, y, z))))
        .filter(|&(x, y, z)| b.ground.solid(x, y, z))
        .count();
    assert_eq!(car_rem, 0, "480-cell steel car 30 cells away must detach under preserved radius=40 shove");
    assert!(
        !b.list.is_empty(),
        "detached 480-cell steel car must spawn as a rigid body (bodies={})",
        b.list.len()
    );
}

/// #529 round-3 fix 5: Support-job slice pacing must use a fractional accumulator (`support_owed`) rather
/// than per-call `ceil`, so routine 59.9 Hz `rAF` jitter (`dt = 16.700 ms`) runs 1 slice (same as `16.667 ms`)
/// and 10 frames at 50 Hz (`dt = 20.0 ms`) run 12 slices total (not 20). Fails on `e5d64311`.
#[test]
fn support_slices_accumulator_handles_60hz_jitter_and_50hz_pacing() {
    let ground = city::ground(X, Z);
    let base_y = ground + 1;

    let gather_slices_for_one_frame = |dt: f32| -> usize {
        let mut b = Bodies::new();
        b.enqueue_support_job([X - 80, base_y - 32, Z - 80], SETTLE, None);
        SF_PROF.with(|p| *p.borrow_mut() = SfProf::default());
        b.advance(dt);
        SF_PROF.with(|p| p.borrow().gather_slices)
    };

    let slices_exact_60 = gather_slices_for_one_frame(1.0 / 60.0);
    let slices_jitter_60 = gather_slices_for_one_frame(0.0167);
    assert_eq!(slices_exact_60, 1, "1 frame at 16.667 ms must run 1 gather slice");
    assert_eq!(
        slices_jitter_60, 1,
        "1 frame at 16.700 ms (+0.033 ms jitter) must run 1 gather slice, not 2 (got {slices_jitter_60})"
    );

    // 10 frames at 50 Hz (`dt = 20.0 ms` = 0.200 s total) must execute exactly `0.200 / (1/60) = 12`
    // total support slices (NOT `20` from per-frame `ceil`).
    let mut b = Bodies::new();
    for k in 0..4 {
        let px = X + k * 256;
        let py = city::ground(px, Z) + 1;
        b.enqueue_support_job([px - 80, py - 32, Z - 80], SETTLE, None);
    }
    SF_PROF.with(|p| *p.borrow_mut() = SfProf::default());
    for _ in 0..10 {
        b.out.clear();
        b.advance(0.020);
        assert!(!b.support_jobs.is_empty(), "test queue must stay non-empty across all 10 50 Hz frames");
    }
    let total_50hz_slices = SF_PROF.with(|p| {
        let p = p.borrow();
        p.gather_slices + p.solve_slices
    });
    assert_eq!(
        total_50hz_slices, 12,
        "10 frames at dt = 20.0 ms (50 Hz) must run 12 support slices total, not 20 (got {total_50hz_slices})"
    );

    // Draining the queue resets `support_owed` to 0.0 so a later blast starts cleanly.
    let mut guard = 0;
    while !b.support_jobs.is_empty() && guard < 200 {
        b.out.clear();
        b.advance(1.0 / 60.0);
        guard += 1;
    }
    assert!(b.support_jobs.is_empty());
    assert_eq!(b.support_owed, 0.0, "support_owed must reset to 0.0 when support_jobs drains");
}

#[test]
fn far_streams_blocks_without_pinning_or_exceeding_sector_bits_cap() {
    // 1. Bit-exact parity between `sample_sector_blocks4` and `ready` + `blocks` on a mixed edited/unedited box.
    let s = SIDE as i32;
    let low = [(X - s).div_euclid(s) * s, 0, (Z - s).div_euclid(s) * s];
    let size = [SIDE * 2, SIDE * 2, SIDE * 2];
    let mut g_ref = Ground::new();
    let mut g_stream = Ground::new();
    let edit = Edit::Ball { centre: [low[0] + 40, 24, low[2] + 40], radius: 10, kind: 0 };
    g_ref.push(edit.clone(), false, None);
    g_stream.push(edit, false, None);
    let (_, all) = g_ref.ready(low, size, 100);
    assert!(all);
    let ref_blocks = g_ref.blocks(low, size);

    let by = support::BLOCK;
    let region = Region::new(low, [size[0] / by, size[1] / by, size[2] / by]);
    let count = vec![0u8; region.cells.len()];
    let mut stream_blocks = support::Blocks { region, count, by };
    let base = [low[0].div_euclid(s), low[1].div_euclid(s), low[2].div_euclid(s)];
    for sy in 0..2 {
        for sz in 0..2 {
            for sx in 0..2 {
                let key = [base[0] + sx as i32, base[1] + sy as i32, base[2] + sz as i32];
                g_stream.sample_sector_blocks4(key, sx, sy, sz, false, &mut stream_blocks);
            }
        }
    }
    assert_eq!(stream_blocks.region.cells, ref_blocks.region.cells, "streamed Blocks::region.cells must match ready+blocks bit-for-bit");
    assert_eq!(stream_blocks.count, ref_blocks.count, "streamed Blocks::count must match ready+blocks bit-for-bit");
    assert_eq!(g_stream.mem_stats().1, 0, "sample_sector_blocks4 must not allocate Sector::Bits slots");

    // 1b. Kept::Same(kind(GRASS, OWN)) must emit EARTH with count=0 (matching downsample_cells_to_blocks4 & make+blocks, #541).
    {
        let grass = kind(GRASS, OWN);
        let mut g_grass = Ground::new();
        let k_grass = [base[0], base[1], base[2]];
        g_grass.kept.insert(k_grass, (Kept::Same(grass), 1));
        // Add a dummy edit on k_grass so sample_sector_blocks4 enters the `self.kept` path rather than `city::span`.
        g_grass.sector_edits.insert(k_grass, Vec::new());
        let mut grass_blocks = support::Blocks {
            region: Region::new(low, [SIDE / by, SIDE / by, SIDE / by]),
            count: vec![99u8; (SIDE / by) * (SIDE / by) * (SIDE / by)],
            by,
        };
        let cold = g_grass.sample_sector_blocks4(k_grass, 0, 0, 0, true, &mut grass_blocks);
        assert!(!cold, "Kept::Same(GRASS) must be a warm cache hit");
        assert!(
            grass_blocks.region.cells.iter().all(|&c| c == EARTH as Kind),
            "Kept::Same(GRASS) must emit EARTH, not GRASS"
        );
        assert!(
            grass_blocks.count.iter().all(|&c| c == 0),
            "Kept::Same(GRASS) with overwrite=true must zero count"
        );
        let mut ref_grass = support::Blocks {
            region: Region::new(low, [SIDE / by, SIDE / by, SIDE / by]),
            count: vec![0u8; (SIDE / by) * (SIDE / by) * (SIDE / by)],
            by,
        };
        let full_grass = vec![grass; SIDE * SIDE * SIDE];
        Ground::downsample_cells_to_blocks4(&full_grass, 0, 0, 0, &mut ref_grass.region, &mut ref_grass.count);
        assert_eq!(grass_blocks.region.cells, ref_grass.region.cells);
        assert_eq!(grass_blocks.count, ref_grass.count);
        g_grass.kept.insert(k_grass, (Kept::Cells(full_grass.into_boxed_slice()), 2));
        assert!(g_grass.sample_sector_blocks4(k_grass, 0, 0, 0, true, &mut grass_blocks),
            "a full cached voxel scan must spend the far work budget");
    }

    // 2. Running `Bodies::far()` on Phone tier must never set `pinned_box` or exceed `sector_bits_limit()`.
    let mut b = Bodies::new();
    b.set_budget(Tier::Phone, 16, 48, 1200);
    let gy = city::ground(X, Z);
    b.ask_far([X, gy + 20, Z], 20);
    b.far[0].wait = 0.0;
    let limit = b.ground.sector_bits_limit();
    for _ in 0..120 {
        b.far(4);
        let (_, bits, _, _) = b.ground.mem_stats();
        assert!(
            bits <= limit,
            "Bodies::far() must never exceed phone sector_bits_limit ({limit}), got {bits}"
        );
        assert!(b.ground.pinned_box.is_none(), "Bodies::far() must not pin 100-sector boxes");
        if b.far.is_empty() {
            break;
        }
    }
    assert!(b.far.is_empty(), "Far job should complete within 120 ticks");
}

#[test]
fn kept_uniform_mark_air_and_latest_stay_bounded() {
    let mut g = Ground::new();
    g.set_keep_limit(16);
    let kept_cap = g.keep_limit() * 8;
    let sec_cap = g.sector_bits_limit() * 8;
    for i in 0..1_000 {
        g.mark_air([i, 2, i % 17]);
    }
    assert!(
        g.kept.len() <= kept_cap,
        "mark_air must keep Ground::kept bounded <= {kept_cap} (got {})",
        g.kept.len()
    );
    assert!(
        g.sectors.len() <= sec_cap,
        "mark_air must keep Ground::sectors bounded <= {sec_cap} (got {})",
        g.sectors.len()
    );
    for i in 0..1_000 {
        g.push(
            Edit::Runs(vec![Run { x0: i * 10, x1: i * 10 + 2, y: 12, z: 0, kind: 0 }]),
            false,
            None,
        );
    }
    assert!(
        g.latest.len() <= 512,
        "Ground::latest must stay bounded <= 512 on non-stepping cores (got {})",
        g.latest.len()
    );
}

#[test]
fn empty_edit_does_not_wrap_or_wake_distant_sleepers() {
    let mut b = Bodies::new();
    b.fixed = true;
    b.origin = Origin { x: 500_000, z: 600_000 };
    let body_cells = vec![kind(WOOD, OWN); 8];
    let mut body = Body::new(1, body_cells, [2, 2, 2], [500_010, 20, 600_010]).seat(b.origin);
    body.asleep = true;
    body.island_id = 1;
    b.list.push(body);
    b.broadphase_stale = true;

    // Empty edit reach `([i32::MAX; 3], [i32::MIN; 3])` must never wrap with positive SF origin or wake sleepers.
    let empty = Edit::Rows(Vec::new());
    let (lo, hi) = reach(&empty);
    b.wake_in_cells(lo, hi, 2);
    b.stir_edit(&empty);
    assert!(b.list[0].asleep, "empty PRUNED_WORDS edit must not wake sleeping bodies at SF origins");
}

/// QA batch 8 (#259 / #431): `region_sector` must compute `city::span` lazily on unedited cache misses only:
/// - 0 calls on warm `self.kept` hits (keeping `world_warm_sector` and warm `Ground::region` O(1))
/// - 0 calls on edited sectors (`sector_edits`)
/// - at most 1 call per `(sx, sz)` column across multiple cold `sy` slices in both `Ground::region` and
///   `SupportJob` gather (`Bodies::gather_support_job_slice`).
#[test]
fn region_sector_city_span_is_lazy_on_warm_kept_and_memoized_per_column() {
    let s = SIDE as i32;
    let g = city::ground(700, 4070);
    let (sx, sy, sz) = (700_i32.div_euclid(s), g.div_euclid(s), 4070_i32.div_euclid(s));
    let low = [sx * s, sy * s, sz * s];

    // 1. Cold single-sector `Ground::region` calls `city::span` once; warm repeat calls it 0 times with 0 fills.
    let mut ground = Ground::new();
    REGION_SPAN_CALLS.with(|c| c.set(0));
    let _ = ground.region(low, [1, 1, 1]);
    assert_eq!(REGION_SPAN_CALLS.with(|c| c.get()), 1, "cold unedited sector must call city::span once");
    assert_eq!(ground.kept_cells_count(), 1, "mixed ground-crossing sector must be kept");

    let fills_before = ground.fills;
    REGION_SPAN_CALLS.with(|c| c.set(0));
    let _ = ground.region(low, [1, 1, 1]);
    assert_eq!(
        REGION_SPAN_CALLS.with(|c| c.get()),
        0,
        "warm kept sector hit must NOT call city::span"
    );
    assert_eq!(ground.fills, fills_before, "warm kept sector hit must do 0 fills");

    // 2. Cold edited sector (`sector_edits`) must NOT call `city::span`.
    let mut edited_ground = Ground::new();
    edited_ground.push(
        Edit::Ball {
            centre: [sx * s + 8, sy * s + 8, sz * s + 8],
            radius: 2,
            kind: crate::kinds::kind(crate::kinds::BRICK, 1),
        },
        true,
        None,
    );
    REGION_SPAN_CALLS.with(|c| c.set(0));
    let _ = edited_ground.region(low, [1, 1, 1]);
    assert_eq!(
        REGION_SPAN_CALLS.with(|c| c.get()),
        0,
        "cold edited sector must NOT call city::span"
    );

    // 3. Cold multi-`sy` column in `Ground::region` (3 vertical sectors in 1 `(sx, sz)` column) computes
    //    `city::span` once via `last_col` memoization.
    let mut col_ground = Ground::new();
    REGION_SPAN_CALLS.with(|c| c.set(0));
    let _ = col_ground.region([sx * s, (sy - 1) * s, sz * s], [1, (SIDE * 3), 1]);
    assert_eq!(
        REGION_SPAN_CALLS.with(|c| c.get()),
        1,
        "3 cold sy slices in 1 (sx, sz) column must memoize city::span to 1 call"
    );

    // 4. Cold multi-`sy` column in `SupportJob` gather (`Bodies::gather_support_job_slice`) also memoizes
    //    `city::span` to 1 call for the column, and a second gather over the same kept sectors calls it 0 times
    //    for kept slices.
    let mut job_ground = Ground::new();
    let mut job = support::SupportJob::new_deferred(
        [sx * s, (sy - 1) * s, sz * s],
        [SIDE, SIDE * 3, SIDE],
        None,
        64,
        job_ground.edit_gen,
    );
    REGION_SPAN_CALLS.with(|c| c.set(0));
    let (done, _, _) = Bodies::gather_support_job_slice(&mut job, &mut job_ground, 16, 16, true, false);
    assert!(done, "3-sector single-column SupportJob gather must finish within budget=16");
    assert_eq!(
        REGION_SPAN_CALLS.with(|c| c.get()),
        1,
        "SupportJob cold multi-sy column gather must memoize city::span to 1 call"
    );
}

pub(crate) struct BayClearGuard;
impl Drop for BayClearGuard {
    fn drop(&mut self) {
        crate::bay::clear();
    }
}

pub(crate) fn make_test_bay_pack(gstep: i32, ground_y: i16, building: Option<([i32; 4], i16)>) -> Vec<u8> {
    let span = 640i32;
    let gw = span / gstep + 1;
    let tstep = gstep;
    let tw = gw;
    let (nb, nv) = if building.is_some() { (1i32, 4i32) } else { (0i32, 0i32) };
    let mut bytes: Vec<u8> = Vec::new();
    for w in [0x3159_4142i32, 0, 0, span, gstep, gw, 0, 0, tstep, tw, 0, 0, nb, nv, 0, 0] {
        bytes.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) {
        bytes.extend(ground_y.to_le_bytes());
    }
    for r in 0..tw {
        for c in 0..tw {
            let (wx, wz) = (c * tstep, r * tstep);
            let mut top = ground_y;
            if let Some(([x0, z0, x1, z1], roof)) = building {
                if wx >= x0 && wx <= x1 && wz >= z0 && wz <= z1 {
                    top = roof;
                }
            }
            bytes.extend(top.to_le_bytes());
        }
    }
    bytes.extend(std::iter::repeat_n(1u8, (tw * tw) as usize));
    bytes.extend(vec![1u8; (tw * tw) as usize]);
    if let Some(([x0, z0, x1, z1], _)) = building {
        let wall = kind(CONCRETE, OWN) as i32;
        let trim = kind(PLASTER, OWN) as i32;
        let style = (30u32 | (30u32 << 8)) as i32;
        for w in [0i32, 4, wall, trim, style, ground_y as i32] {
            bytes.extend(w.to_le_bytes());
        }
        // Only the final vertex closes the ring (bit 2). Closing every
        // vertex makes four zero-length sides and no building interior.
        for v in [[x0, z0, 3], [x1, z0, 3], [x1, z1, 3], [x0, z1, 7]] {
            for c in v {
                bytes.extend(c.to_le_bytes());
            }
        }
    }
    bytes
}

/// Finding 1a (#541): An L0 Bay pack arriving mid-`Far` streaming (after `sy = 0` was sampled under coarse L1
/// flat ground without buildings) must repair already-sampled sectors via `recent_mutations` and NEVER
/// spuriously collapse an intact building.
#[test]
fn far_mid_stream_bay_pack_arrival_does_not_collapse_intact_building() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();

    // Load coarse L1 pack (gstep=20, flat ground at y=20, no buildings) first so sy=0 has 25 cold sectors.
    let l1_bytes = make_test_bay_pack(20, 20, None);
    let ptr = crate::bay::room(l1_bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(l1_bytes.as_ptr(), ptr, l1_bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();

    let mut b = Bodies::new();
    b.set_budget(Tier::Phone, 16, 48, 1200);
    b.ask_far([200, 80, 200], 24);
    b.far[0].wait = 0.0;

    // Stream all 25 sectors of `sy = 0` under L1 (no building foundation in sy=0 yet) and stop before sy=1..3.
    let mut ticks = 0;
    while !b.far.is_empty() && b.far[0].next_sector < 25 && ticks < 40 {
        b.far(1);
        ticks += 1;
    }
    assert!(
        !b.far.is_empty() && b.far[0].blocks.is_some() && b.far[0].next_sector == 25,
        "expected Far paused right after sy=0 (next_sector={:?})",
        b.far.first().map(|f| f.next_sector)
    );

    // Now an L0 Bay pack arrives with ground at y=20 and an intact concrete building at x=120..260, z=120..260, y=20..180.
    let l0_bytes = make_test_bay_pack(10, 20, Some(([120, 120, 260, 260], 180)));
    let ptr = crate::bay::room(l0_bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(l0_bytes.as_ptr(), ptr, l0_bytes.len()) };
    assert_eq!(crate::bay::load(), 2);
    let (lo, hi, gstep) = crate::bay::came().expect("bay::came present");
    b.ground_came(lo, hi, Some(gstep));

    // Finish streaming `Far`: sy=0 must be re-sampled from L0 so the intact building does NOT collapse.
    let mut made = 0usize;
    for _ in 0..120 {
        made += b.far(4);
        if b.far.is_empty() {
            break;
        }
    }
    assert!(b.far.is_empty(), "Far job must finish cleanly");
    assert_eq!(made, 0, "intact L0 Bay building arriving mid-Far must not collapse (made={made})");
    assert!(b.list.is_empty(), "no bodies should spawn from an intact building");
}

/// Finding 1b (#541): A support-removing clear edit (`is_fill == false`, even inside a single already-sampled
/// sector) arriving mid-`Far` streaming must be re-sampled in place so the unsupported upper slab still drops.
#[test]
fn far_mid_stream_pillar_cut_still_drops_unsupported_slab() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();

    let bytes = make_test_bay_pack(10, 20, None);
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();

    let mut b = Bodies::new();
    b.set_budget(Tier::Phone, 16, 48, 1200);
    // Grounded brick pillar (y=20..136, spanning sy=0,1,2) holding up a brick slab in sy=2 (y=136..160).
    let brick = kind(BRICK, OWN);
    b.ground.push(
        Edit::Boxes(vec![
            crate::scratch::BoxRun { x0: 152, x1: 168, y0: 20, y1: 136, z0: 152, z1: 168, kind: brick },
            crate::scratch::BoxRun { x0: 136, x1: 184, y0: 136, y1: 160, z0: 136, z1: 184, kind: brick },
        ]),
        false,
        None,
    );
    assert!(b.ground.solid(160, 148, 160), "upper slab must be solid before Far");

    // Start Far covering [0, 0, 0]..[320, 256, 320] with scar near the pillar cut at y=96 (sy=1).
    b.ask_far([160, 96, 160], 24);
    b.far[0].wait = 0.0;
    // Pillar sector in sy=1 is (sx=2, sy=1, sz=2) -> lin = 25 + 2*5 + 2 = 37; slab sector in sy=2 is lin = 62.
    // Stream until sector 37 (sy=1 pillar) has been sampled, while sector 62 (sy=2 slab) is still unsampled.
    let mut ticks = 0;
    while !b.far.is_empty() && b.far[0].next_sector <= 37 && ticks < 80 {
        b.far(1);
        ticks += 1;
    }
    assert!(
        !b.far.is_empty() && b.far[0].blocks.is_some() && b.far[0].next_sector > 37 && b.far[0].next_sector <= 62,
        "expected Far paused after sy=1 pillar (lin=37) and before sy=2 slab (lin=62), got next_sector={:?}",
        b.far.first().map(|f| f.next_sector)
    );

    // Now sever the pillar strictly inside already-sampled sector sy=1 (x=128..192, y=64..128, z=128..192).
    b.ground.push(
        Edit::Boxes(vec![crate::scratch::BoxRun {
            x0: 148,
            x1: 172,
            y0: 84,
            y1: 108,
            z0: 148,
            z1: 172,
            kind: 0,
        }]),
        false,
        None,
    );

    // Complete Far: the severed pillar in sy=1 must be re-sampled and the unsupported slab must release.
    let mut made = 0usize;
    for _ in 0..120 {
        made += b.far(4);
        if b.far.is_empty() {
            break;
        }
    }
    assert!(b.far.is_empty(), "Far job must complete");
    assert!(made > 0 && !b.list.is_empty(), "severed pillar mid-Far must still drop the unsupported slab");
    assert!(!b.ground.solid(160, 148, 160), "unsupported upper slab cells must be removed from Ground");
}

/// Finding 3 (#541): `Ground::clear_runs_edit` must forget cached `sectors`/`kept` over `(lo, hi)` and bump
/// `edit_gen` so `solid`, `kind`, `live_kind_no_alloc`, and `under` agree 100% after pruning a resident sector.
#[test]
fn clear_runs_edit_keeps_ground_queries_consistent() {
    let mut g = Ground::new();
    let px = 40;
    let pz = 40;
    let base_under = g.under(px, 800, pz, 800);
    let py = base_under + 30;
    let concrete = kind(CONCRETE, OWN);
    assert!(!g.solid(px, py, pz), "platform height {py} must start as air above base_under {base_under}");

    g.push(
        Edit::Runs(vec![Run { x0: px - 2, x1: px + 3, y: py, z: pz, kind: concrete }]),
        false,
        None,
    );
    // Populate both `sectors` (via `solid`) and `kept` (via `kind` / `region`) on the resident sector.
    let _ = g.region([px - 2, py - 2, pz - 2], [5, 5, 5]);
    assert!(g.solid(px, py, pz));
    assert_eq!(g.kind(px, py, pz), concrete);
    assert_eq!(g.live_kind_no_alloc(px, py, pz), concrete);
    assert_eq!(g.under(px, py + 4, pz, 800), py + 1);

    let gen_before = g.edit_gen;
    let (freed, old_box) = g.clear_runs_edit(0);
    assert!(freed > 0 && old_box.is_some());
    assert!(g.edit_gen > gen_before, "clear_runs_edit must bump Ground::edit_gen");

    // All queries on the elevated platform must agree 100% after pruning.
    assert!(!g.solid(px, py, pz), "solid must not return stale cached 1 after clear_runs_edit");
    assert_eq!(g.kind(px, py, pz), 0, "kind must not return stale cached concrete after clear_runs_edit");
    assert_eq!(
        g.under(px, py + 4, pz, 800),
        base_under,
        "under must match underlying ground and agree with solid/kind"
    );

    // Also verify grounded surface parity between `kind` and `live_kind_no_alloc` (used by `living.rs` wheels):
    let gy = base_under - 1;
    let orig_kind = g.kind(px, gy, pz);
    let wood = kind(WOOD, OWN);
    assert_ne!(orig_kind, wood);
    g.push(
        Edit::Runs(vec![Run { x0: px - 2, x1: px + 3, y: gy, z: pz, kind: wood }]),
        false,
        None,
    );
    let _ = g.region([px - 2, gy - 2, pz - 2], [5, 5, 5]);
    assert_eq!(g.kind(px, gy, pz), wood);
    assert_eq!(g.live_kind_no_alloc(px, gy, pz), wood);
    let _ = g.clear_runs_edit(1);
    assert_eq!(g.kind(px, gy, pz), orig_kind, "kind must revert to underlying ground after clear_runs_edit");
    assert_eq!(
        g.live_kind_no_alloc(px, gy, pz),
        orig_kind,
        "live_kind_no_alloc must agree with kind after clear_runs_edit"
    );
}

/// Finding 4 (#541): `Ground::push_latest` ring cap (512 exact boxes) must preserve recent tank-breach AABBs
/// after >512 distant edits so `Water::changed` still detects and flows from procedural water tanks.
#[test]
fn water_tank_breach_detected_after_520_distant_edits() {
    let _guard = BayClearGuard;
    crate::bay::clear();

    // Locate a procedural town Yard water tank.
    let mut tank_at = None;
    'find: for bz in -4..=4 {
        for bx in -4..=4 {
            let x = bx * city::BLOCK_X + city::YARD_TOWER.0;
            let z = bz * city::BLOCK_Z + city::YARD_TOWER.1;
            if let Some(at) = city::tank_near(x, z) {
                tank_at = Some(at);
                break 'find;
            }
        }
    }
    let at = tank_at.expect("expected a Yard water tank in town");

    let mut b = Bodies::new();
    // Push 520 distant edits without stepping so `Ground::latest` hits and wraps its 512 cap.
    for i in 0..520i32 {
        b.ground.push(
            Edit::Runs(vec![Run {
                x0: at[0] + 50_000 + i * 16,
                x1: at[0] + 50_000 + i * 16 + 4,
                y: 20,
                z: at[2] + 50_000,
                kind: 0,
            }]),
            false,
            None,
        );
    }
    // Now breach the tank wall (edit #521): exact AABB must survive in the ring.
    b.ground.push(
        Edit::Ball { centre: [at[0] + 10, at[1] + 6, at[2]], radius: 8, kind: 0 },
        false,
        None,
    );
    assert!(b.ground.latest.len() <= 512, "Ground::latest must stay capped <= 512");

    let mut saw_flow = false;
    for _ in 0..45 {
        b.out.clear();
        b.advance(1.0 / 60.0);
        if b.water.wet() > 0 || b.water.flowing() {
            saw_flow = true;
        }
    }
    assert!(
        saw_flow && b.water.wet() > 0,
        "water tank breached after 520 distant edits must still detect and flow (wet={}, flowing={})",
        b.water.wet(),
        b.water.flowing()
    );
}

/// Round-2 review fix (#541): continuous per-tick local edits inside an active `Far` box must never
/// starve `next_sector` or livelock the post-pass `repair_rounds` cap (`most = 1` and `most = 2`).
#[test]
fn far_repair_rounds_bound_prevents_livelock_under_continuous_edits() {
    let _guard = BayClearGuard;
    crate::bay::clear();

    for most in [1usize, 2usize] {
        let mut b = Bodies::new();
        let low = [0, 0, 0];
        b.scars.push(([160, 80, 160], 12));
        b.far.push(Far::new(low, 0.0, false));
        // Pump one small edit per tick into already-sampled cold sectors inside `low..low+WIDE`.
        let mut finished = false;
        for tick in 0..240 {
            let x_base = 128 + (tick % 2) * 64;
            b.ground.push(
                Edit::Runs(vec![
                    Run { x0: x_base, x1: x_base + 2, y: 70, z: 128, kind: kind(WOOD, OWN) },
                    Run { x0: x_base + 64, x1: x_base + 66, y: 70, z: 128, kind: kind(WOOD, OWN) },
                ]),
                false,
                None,
            );
            let _ = b.far(most);
            if b.far.is_empty() || b.far[0].found.is_some() {
                finished = true;
                break;
            }
        }
        assert!(
            finished,
            "Bodies::far(most={most}) livelocked under continuous per-tick edits (next_sector={:?}, repair_rounds={:?})",
            b.far.first().map(|f| f.next_sector),
            b.far.first().map(|f| f.repair_rounds),
        );
    }
}

/// #544: Phone tier caps `sector_bits_limit()` to 32 (even at mover `keep_limit=16`), serializes `Far` behind
/// active `SupportJob`s so collapse buffers never overlap in linear memory, and trims `SUPPORT_SCRATCH` when idle.
#[test]
fn phone_tier_trims_support_scratch_and_serializes_far() {
    let _guard = BayClearGuard;
    crate::bay::clear();

    let mut b = Bodies::new();
    b.set_budget(Tier::Phone, 16, 48, 1_200);
    assert_eq!(b.ground.sector_bits_limit(), 32, "phone mover keep_limit=16 must cap Sector::Bits to 32");

    // Build a brick arch + cantilevered slab inside [128..192, 64..160, 128..192] so the phone SupportJob
    // exercises SeedBits, SeedFrontier, Propagate, LoadAccum, LoadTear, Topple, and ExtractPieces (#544).
    let brick = kind(BRICK, OWN);
    b.ground.push(
        Edit::Boxes(vec![
            crate::scratch::BoxRun { x0: 144, x1: 156, y0: 20, y1: 110, z0: 144, z1: 156, kind: brick },
            crate::scratch::BoxRun { x0: 144, x1: 184, y0: 100, y1: 112, z0: 144, z1: 156, kind: brick },
            crate::scratch::BoxRun { x0: 164, x1: 180, y0: 120, y1: 132, z0: 164, z1: 180, kind: brick },
        ]),
        false,
        None,
    );
    // Enqueue a phone SupportJob alongside a ready Far job: on phone tier `far()` must wait for `support_jobs`
    // to drain before allocating its Far region, and the finished phone SupportJob must NOT park solver/extraction
    // buffers in SUPPORT_SCRATCH while `far` is still pending (#544).
    crate::support::trim_phone_scratch();
    let low = [0, 0, 0];
    let mut job = crate::support::SupportJob::new_deferred(
        [128, 64, 128],
        [64, 96, 64],
        Some(([160, 80, 160], 14)),
        48,
        b.ground.edit_gen,
    );
    job.set_phone(true);
    b.support_jobs.push(job);
    b.scars.push(([160, 80, 160], 14));
    b.far.push(Far::new(low, 10.0, false));
    assert_eq!(b.far(4), 0, "phone far() must defer while a SupportJob is queued");
    assert!(b.far[0].blocks.is_none(), "phone far() must not allocate Blocks while a SupportJob is queued");

    // Drain the SupportJob while `far` is still waiting on its timer: SUPPORT_SCRATCH must remain <= 8 KiB
    // even before `far` runs (no intermediate phase may leak solver/extraction buffers back into SUPPORT_SCRATCH).
    for _ in 0..180 {
        b.out.clear();
        b.advance(1.0 / 30.0);
        if b.support_jobs.is_empty() {
            break;
        }
    }
    assert!(b.support_jobs.is_empty(), "queued SupportJob must drain cleanly");
    assert!(!b.far.is_empty(), "Far job should still be pending when verifying SupportJob scratch release");
    let scratch_mid = crate::support::scratch_mem_bytes();
    assert!(
        scratch_mid <= 8192,
        "phone SupportJob must not park intermediate buffers in SUPPORT_SCRATCH while Far is pending (got {scratch_mid} bytes)"
    );

    // Now let `far` run and drain; SUPPORT_SCRATCH must still be trimmed <= 8 KiB when idle.
    b.far[0].wait = 0.0;
    for _ in 0..180 {
        b.out.clear();
        b.advance(1.0 / 30.0);
        if b.support_jobs.is_empty() && b.far.is_empty() && b.tall_far.is_empty() {
            break;
        }
    }
    assert!(b.support_jobs.is_empty() && b.far.is_empty(), "queued jobs must drain cleanly");
    let scratch = crate::support::scratch_mem_bytes();
    assert!(
        scratch <= 8192,
        "phone SUPPORT_SCRATCH must trim back <= 8 KiB when idle (got {scratch} bytes)"
    );
}

/// Helper to parse all `SKIN_CLIP = 16` records from `bodies.out`.
fn collect_skin_clips(out: &[u32]) -> Vec<(u32, u32, [i32; 3], [u32; 3], u32, [f32; 8], Vec<u32>)> {
    let mut res = Vec::new();
    let mut i = 0;
    while i + 2 <= out.len() {
        let tag = out[i];
        let n = out[i + 1] as usize;
        let at = i + 2;
        if at + n > out.len() {
            break;
        }
        if tag == SKIN_CLIP {
            assert!(n >= 17, "SKIN_CLIP header must be >= 17 words");
            let child_id = out[at];
            let parent_id = out[at + 1];
            let off = [out[at + 2] as i32, out[at + 3] as i32, out[at + 4] as i32];
            let size = [out[at + 5], out[at + 6], out[at + 7]];
            let cut_kind = out[at + 8];
            let mut params = [0.0f32; 8];
            for p in 0..8 {
                params[p] = f32::from_bits(out[at + 9 + p]);
            }
            let expected_mask = (size[0] as usize * size[1] as usize * size[2] as usize).div_ceil(32);
            assert_eq!(n, 17 + expected_mask, "SKIN_CLIP length must equal 17 + ceil(sx*sy*sz/32)");
            res.push((child_id, parent_id, off, size, cut_kind, params, out[at + 17..at + n].to_vec()));
        }
        i = at + n;
    }
    res
}

/// Helper to parse all `DUST = 4` records `(kind, amount)` from `bodies.out`.
fn collect_dust(out: &[u32]) -> Vec<(Kind, u32)> {
    let mut res = Vec::new();
    let mut i = 0;
    while i + 2 <= out.len() {
        let tag = out[i];
        let n = out[i + 1] as usize;
        let at = i + 2;
        if at + n > out.len() {
            break;
        }
        if tag == DUST && n == 5 {
            res.push((out[at + 3] as Kind, out[at + 4]));
        }
        i = at + n;
    }
    res
}

#[test]
fn skin_clip_emitted_on_vehicle_carve_split_and_repeat_carve() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let orig_born = bodies.list.iter().find(|b| b.id == id).unwrap().orig_born;
    assert_eq!(orig_born, low);

    // 1. Slice the car cleanly across X = 20 (cuts through both steel body and glass cabin).
    let cut_world = {
        let b = bodies.list.iter().find(|b| b.id == id).unwrap();
        bodies.origin.told(carve::local_to_world(b, [20.0, 5.0, 9.0]))
    };
    bodies.out.clear();
    let removed = bodies.carve_plane(id, cut_world, [1.0, 0.0, 0.0], 2.2);
    assert!(removed > 0, "plane cut must remove cells");

    let clips = collect_skin_clips(&bodies.out);
    assert!(clips.len() >= 2, "plane split must emit SKIN_CLIP for surviving car and split island: got {}", clips.len());
    let dust = collect_dust(&bodies.out);
    assert!(
        dust.iter().any(|&(k, _)| material(k) == GLASS),
        "carving vehicle glass must emit explicit MAT_GLASS DUST: {dust:?}"
    );
    assert!(
        dust.iter().any(|&(k, _)| material(k) != GLASS),
        "carving vehicle steel must keep non-glass DUST separate: {dust:?}"
    );

    let mut island_id = 0u32;
    for &(cid, pid, off, sz, ck, params, ref mask) in &clips {
        assert_eq!(pid, id, "all split SKIN_CLIPs must reference original vehicle id");
        assert_eq!(ck, SKIN_CUT_PLANE);
        assert!((params[0] - 20.0).abs() < 0.2, "plane point X must be in orig_born coords: {}", params[0]);
        let b = bodies.list.iter().find(|b| b.id == cid).expect("child body exists");
        assert_eq!(b.orig_born, orig_born, "orig_born must be preserved across split");
        assert_eq!(b.skin_parent, id, "skin_parent must track root vehicle id");
        assert_eq!(off, [b.born[0] - orig_born[0], b.born[1] - orig_born[1], b.born[2] - orig_born[2]]);
        assert_eq!(sz, [b.size[0] as u32, b.size[1] as u32, b.size[2] as u32]);
        // Verify occupancy bitmask matches body.cells bit-for-bit.
        for (ci, &cell_k) in b.cells.iter().enumerate() {
            let bit = (mask[ci >> 5] >> (ci & 31)) & 1;
            assert_eq!(bit != 0, cell_k != 0, "bitmask mismatch at cell {ci}");
        }
        if cid != id {
            island_id = cid;
        }
    }
    assert_ne!(island_id, 0, "split must spawn at least one skinned island");

    // 2. Repeated carve on the already-skinned island (off != [0,0,0] or shifted) must emit SKIN_CLIP
    //    with `parent_id == id` and capsule endpoints in `orig_born` 10 cm cell coordinates.
    let (cap_a_w, cap_b_w, expected_a_orig, expected_b_orig) = {
        let isl = bodies.list.iter().find(|b| b.id == island_id).unwrap();
        let off = [
            (isl.born[0] - orig_born[0]) as f32,
            (isl.born[1] - orig_born[1]) as f32,
            (isl.born[2] - orig_born[2]) as f32,
        ];
        let la = [isl.size[0] as f32 * 0.5, 2.0, 2.0];
        let lb = [isl.size[0] as f32 * 0.5, 5.0, (isl.size[2].saturating_sub(2)) as f32];
        (
            bodies.origin.told(carve::local_to_world(isl, la)),
            bodies.origin.told(carve::local_to_world(isl, lb)),
            [la[0] + off[0], la[1] + off[1], la[2] + off[2]],
            [lb[0] + off[0], lb[1] + off[1], lb[2] + off[2]],
        )
    };
    bodies.out.clear();
    let rem2 = bodies.carve_capsule(island_id, cap_a_w, cap_b_w, 1.8);
    assert!(rem2 > 0, "capsule carve on skinned island must remove cells");
    let clips2 = collect_skin_clips(&bodies.out);
    assert!(!clips2.is_empty(), "carving an already-skinned vehicle chunk must emit SKIN_CLIP");
    for &(_, pid, _, _, ck, params, _) in &clips2 {
        assert_eq!(pid, id, "repeat carve on island must keep root vehicle parent_id");
        assert_eq!(ck, SKIN_CUT_CAPSULE);
        for a in 0..3 {
            assert!(
                (params[a] - expected_a_orig[a]).abs() < 0.25,
                "capsule A[{a}] must be in orig_born space: got {} vs {}",
                params[a],
                expected_a_orig[a]
            );
            assert!(
                (params[3 + a] - expected_b_orig[a]).abs() < 0.25,
                "capsule B[{a}] must be in orig_born space: got {} vs {}",
                params[3 + a],
                expected_b_orig[a]
            );
        }
    }
}

#[test]
fn skin_clip_two_intersecting_cuts_preserve_orig_born_and_cumulative_crop_offsets() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let (orig_born, orig_size, orig_cells) = {
        let b = bodies.list.iter().find(|b| b.id == id).unwrap();
        (b.orig_born, b.size, b.cells.clone())
    };
    assert_eq!(orig_born, low);

    // Cut 1: X = 12 plane removes low-X tail so the surviving car's own `born` shifts to `orig_born + [>=13, 0, 0]`.
    let cut1_world = {
        let b = bodies.list.iter().find(|b| b.id == id).unwrap();
        bodies.origin.told(carve::local_to_world(b, [12.0, 5.0, 9.0]))
    };
    bodies.out.clear();
    let rem1 = bodies.carve_plane(id, cut1_world, [1.0, 0.0, 0.0], 2.0);
    assert!(rem1 > 0, "Cut 1 must remove cells");
    let clips1 = collect_skin_clips(&bodies.out);
    let self1 = clips1.iter().find(|c| c.0 == id && c.1 == id).expect("Cut 1 self SKIN_CLIP");
    assert_eq!(self1.4, SKIN_CUT_PLANE);
    assert!(self1.2[0] >= 12, "Cut 1 must crop surviving car's low-X corner: off={:?}", self1.2);
    let cut1_params = self1.5;
    assert!((cut1_params[0] - 12.0).abs() < 0.25, "Cut 1 plane X in orig_born coords: {}", cut1_params[0]);

    let off1 = self1.2;
    let body_after_1 = bodies.list.iter().find(|b| b.id == id).unwrap();
    assert_eq!(body_after_1.orig_born, orig_born, "orig_born unchanged after Cut 1 crop");
    assert_eq!(
        off1,
        [
            body_after_1.born[0] - orig_born[0],
            body_after_1.born[1] - orig_born[1],
            body_after_1.born[2] - orig_born[2],
        ]
    );

    // Cut 2: intersecting Z = 6 plane through the ALREADY-CROPPED surviving car (in orig_born coords: X = 26, Z = 6).
    // Convert orig_born point to the cropped body's local frame, then to world, mirroring live gameplay input.
    let cut2_world = {
        let b = bodies.list.iter().find(|b| b.id == id).unwrap();
        let local_in_cropped = [26.0 - off1[0] as f32, 5.0 - off1[1] as f32, 6.0 - off1[2] as f32];
        bodies.origin.told(carve::local_to_world(b, local_in_cropped))
    };
    bodies.out.clear();
    let rem2 = bodies.carve_plane(id, cut2_world, [0.0, 0.0, 1.0], 2.0);
    assert!(rem2 > 0, "Cut 2 must remove cells from already-cropped car");
    let clips2 = collect_skin_clips(&bodies.out);
    assert!(clips2.len() >= 2, "Cut 2 must emit SKIN_CLIP for surviving car and split island: got {}", clips2.len());

    let self2 = clips2.iter().find(|c| c.0 == id && c.1 == id).expect("Cut 2 self SKIN_CLIP");
    let island2 = clips2.iter().find(|c| c.0 != id && c.1 == id).expect("Cut 2 split island SKIN_CLIP");
    assert_eq!(self2.4, SKIN_CUT_PLANE);
    assert_eq!(island2.4, SKIN_CUT_PLANE);
    let cut2_params = self2.5;
    // Cut 2's emitted params MUST be in orig_born space (X ~ 26, Z ~ 6), never cropped local space (X ~ 13).
    assert!((cut2_params[0] - 26.0).abs() < 0.25, "Cut 2 plane X must be in orig_born coords: {}", cut2_params[0]);
    assert!((cut2_params[2] - 6.0).abs() < 0.25, "Cut 2 plane Z must be in orig_born coords: {}", cut2_params[2]);
    // Cumulative crop offset on surviving car: X stayed >= off1[0] AND Z shifted to >= 6.
    assert!(self2.2[0] >= off1[0], "Cut 2 self off.x must stay cumulative: {:?} vs off1={:?}", self2.2, off1);
    assert!(self2.2[2] >= 6, "Cut 2 self off.z must shift after low-Z removal: {:?}", self2.2);
    // Split island from already-cropped car also carries cumulative off.x >= off1[0].
    assert!(island2.2[0] >= off1[0], "Cut 2 island off.x must stay cumulative: {:?} vs off1={:?}", island2.2, off1);

    // Every set bit in both Cut 2 SKIN_CLIP masks must map via (coord + off) to an original solid cell in orig_cells
    // and sit on the kept side of both Cut 1 (x >= 13) and its own side of Cut 2 (|z + 0.5 - 6| > 1).
    let [ow, _oh, od] = orig_size;
    for &(cid, pid, off, sz, _, _, ref mask) in [self2, island2] {
        assert_eq!(pid, id);
        let b = bodies.list.iter().find(|b| b.id == cid).unwrap();
        assert_eq!(b.orig_born, orig_born);
        assert_eq!(b.skin_parent, id);
        assert_eq!(off, [b.born[0] - orig_born[0], b.born[1] - orig_born[1], b.born[2] - orig_born[2]]);
        let [sw, sh, sd] = [sz[0] as usize, sz[1] as usize, sz[2] as usize];
        for y in 0..sh {
            for z in 0..sd {
                for x in 0..sw {
                    let ci = (y * sd + z) * sw + x;
                    let bit = (mask[ci >> 5] >> (ci & 31)) & 1;
                    assert_eq!(bit != 0, b.cells[ci] != 0, "bitmask parity on body {cid}");
                    if bit != 0 {
                        let ox = (x as i32 + off[0]) as usize;
                        let oy = (y as i32 + off[1]) as usize;
                        let oz = (z as i32 + off[2]) as usize;
                        assert_eq!(
                            b.cells[ci],
                            orig_cells[(oy * od + oz) * ow + ox],
                            "surviving cell at ({x},{y},{z}) + off {off:?} must match original cell kind"
                        );
                        assert!((ox as f32 + 0.5) > 13.0, "surviving cell must lie past Cut 1 kerf: ox={ox}");
                        assert!(((oz as f32 + 0.5) - 6.0).abs() > 1.0 - 1e-4, "surviving cell must lie outside Cut 2 kerf: oz={oz}");
                    }
                }
            }
        }
    }

    // Replaying Cut 1 then Cut 2 via `restore_cut` with the emitted orig_born params must reproduce exact born/size/cells.
    let mut replay = Bodies::new();
    let low_r = living::tests::level(&mut replay);
    let id_r = living::tests::car(&mut replay, low_r);
    assert!(replay.restore_cut(id_r, SKIN_CUT_PLANE, cut1_params) > 0, "restore_cut Cut 1");
    replay.out.clear();
    assert!(replay.restore_cut(id_r, SKIN_CUT_PLANE, cut2_params) > 0, "restore_cut Cut 2");
    let replay_clips = collect_skin_clips(&replay.out);
    let replay_self = replay_clips.iter().find(|c| c.0 == id_r && c.1 == id_r).expect("restore_cut self SKIN_CLIP");
    assert_eq!(replay_self.2, self2.2, "restore_cut Cut 2 off must match live intersecting cut");
    assert_eq!(replay_self.3, self2.3, "restore_cut Cut 2 size must match live intersecting cut");
    assert_eq!(replay_self.6, self2.6, "restore_cut Cut 2 occupancy mask must match live intersecting cut");
}

/// A page crumples a wreck from the side the blast came from, so its hulk says which side that was, in the car's own axes
/// however the car stood; one that broke in a crash says none (#2590).
#[test]
fn a_wreck_says_which_side_the_blast_was_on() {
    let hulk_of = |out: &[u32]| collect_skin_clips(out).into_iter().find(|c| c.4 == SKIN_CUT_WRECK_HULK).expect("a hulk").5;
    for (yaw, away) in [(0.0f32, [0.0f32, 0.0, 30.0]), (0.0, [-30.0, 0.0, 0.0]), (0.9, [0.0, 0.0, -30.0])] {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let i = bodies.list.iter().position(|b| b.id == id).unwrap();
        bodies.list[i].rot = [0.0, (yaw * 0.5).sin(), 0.0, (yaw * 0.5).cos()];
        let (rot, pos) = (bodies.list[i].rot, bodies.list[i].pos);
        let at = bodies.origin.cell(add(pos, turn(rot, away)));
        bodies.shove(at, 24);
        assert!(bodies.list[i].live.as_ref().unwrap().hurt, "near enough to kill it");
        let whole = bodies.list.remove(i);
        bodies.out.clear();
        bodies.shatter(whole);
        let p = hulk_of(&bodies.out);
        let told = [p[1], p[2], p[3]];
        assert!(dot(told, unit(away)) > 0.98, "blast at {away:?} in its own axes, told {told:?}");
    }
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let i = bodies.list.iter().position(|b| b.id == id).unwrap();
    let whole = bodies.list.remove(i);
    bodies.out.clear();
    bodies.shatter(whole);
    assert_eq!(hulk_of(&bodies.out)[1..4], [0.0; 3], "a crash is no blast");
}

#[test]
fn fatal_vehicle_shatter_spawns_intact_hulk_and_breakaway_panels_not_voronoi() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
    // Pre-mark frontBumper (panel 0) as already detached so shatter skips it.
    bodies.list[idx].live.as_mut().unwrap().vehicle_mut().unwrap().detached_panels = 1 << 0;
    let total_non_glass = bodies.list[idx]
        .cells
        .iter()
        .filter(|&&c| c != 0 && material(c) != GLASS)
        .count();
    let total_glass = bodies.list[idx]
        .cells
        .iter()
        .filter(|&&c| c != 0 && material(c) == GLASS)
        .count();
    assert!(total_glass > 0, "test car must contain glass cells");

    let whole = bodies.list.remove(idx);
    bodies.out.clear();
    bodies.shatter(whole);

    assert!(has_record(&bodies.out, BROKE, id), "fatal shatter must emit BROKE for vehicle");
    let dust = collect_dust(&bodies.out);
    assert!(
        dust.iter().any(|&(k, _)| material(k) == GLASS),
        "fatal vehicle shatter must emit MAT_GLASS DUST bursts for stripped glass"
    );

    let clips = collect_skin_clips(&bodies.out);
    let hulks: Vec<_> = clips.iter().filter(|c| c.4 == SKIN_CUT_WRECK_HULK).collect();
    let panels: Vec<_> = clips.iter().filter(|c| c.4 == SKIN_CUT_BREAKAWAY_PANEL).collect();

    assert_eq!(hulks.len(), 1, "fatal vehicle shatter must spawn exactly 1 intact wreck hulk, not Voronoi chunks");
    assert!(
        (2..=4).contains(&panels.len()),
        "fatal vehicle shatter must eject 2-4 breakaway panels (got {})",
        panels.len()
    );

    let hulk_clip = hulks[0];
    assert_eq!(hulk_clip.1, id, "hulk parent_id must be vehicle id");
    let hulk = bodies.list.iter().find(|b| b.id == hulk_clip.0).expect("hulk body exists");
    assert!(hulk.persist_sleep && !hulk.passing, "wreck hulk must persist_sleep in place without passing/vanishing");
    assert_eq!(hulk.count, total_non_glass, "wreck hulk must preserve all non-glass chassis cells intact");
    assert!(!hulk.cells.iter().any(|&c| material(c) == GLASS), "wreck hulk must strip all GLASS cells");
    assert!(!hulk.cells.iter().any(|&c| material(c) == crate::kinds::LAMP), "wreck hulk must extinguish all LAMP cells");
    assert!(hulk.vel[1] > 15.0, "wreck hulk must receive upward blast kick (vy={})", hulk.vel[1]);
    for (ci, &cell_k) in hulk.cells.iter().enumerate() {
        let bit = (hulk_clip.6[ci >> 5] >> (ci & 31)) & 1;
        assert_eq!(bit != 0, cell_k != 0, "hulk SKIN_CLIP mask mismatch at {ci}");
    }

    let hulk_id = hulk_clip.0;
    let mut seen_panels = 0u8;
    let mut panel_ids: Vec<u32> = Vec::with_capacity(panels.len());
    for p_clip in panels {
        assert_eq!(p_clip.1, id, "ejected panel parent_id must be vehicle id");
        let p_idx = p_clip.5[0].round() as u8;
        assert_ne!(p_idx, 0, "already-detached panel 0 (frontBumper) must be skipped");
        assert_eq!(seen_panels & (1 << p_idx), 0, "ejected panels must be distinct");
        seen_panels |= 1 << p_idx;
        panel_ids.push(p_clip.0);
        let p_body = bodies.list.iter().find(|b| b.id == p_clip.0).expect("panel body exists");
        assert!(p_body.persist_sleep && !p_body.passing, "ejected panel must persist_sleep in place without passing/vanishing");
        assert!(p_body.vel[1] > 15.0, "ejected panel must have upward blast impulse (vy={})", p_body.vel[1]);
    }
    // Ejected panels must not self-collide/trap inside the sibling hulk; after settling they scatter >= 15 cells clear.
    for _ in 0..90 {
        bodies.advance(1.0 / 60.0);
    }
    let hulk_end = bodies.list.iter().find(|b| b.id == hulk_id).expect("hulk persists after settle").pos;
    let max_sep = panel_ids
        .iter()
        .filter_map(|&pid| bodies.list.iter().find(|b| b.id == pid))
        .map(|pb| ((pb.pos[0] - hulk_end[0]).powi(2) + (pb.pos[2] - hulk_end[2]).powi(2)).sqrt())
        .fold(0.0f32, f32::max);
    assert!(
        max_sep >= 15.0,
        "at least one ejected breakaway panel must scatter >= 15 cells clear of hulk (max_sep={max_sep:.2})"
    );
}

#[test]
fn cleave_wedge_cuts_living_vehicle_and_emits_skin_clips() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    bodies.advance(0.2);

    let car_world = {
        let b = bodies.list.iter().find(|b| b.id == id).expect("car alive");
        bodies.origin.told(b.pos)
    };
    // Cast a vertical Cleave wedge across the car mid-body from beside the vehicle.
    let eye = [car_world[0], car_world[1] + 5.0, car_world[2] - 40.0];
    let dir1 = [0.0, 0.25, 1.0];
    let dir2 = [0.0, -0.25, 1.0];
    let theta = 0.5;
    let normal = [1.0, 0.0, 0.0];
    bodies.out.clear();
    let _ = bodies.cleave_wedge(eye, normal, dir1, dir2, theta, 100.0, [0.0; 3]);

    let clips = collect_skin_clips(&bodies.out);
    assert!(
        clips.iter().any(|c| c.4 == SKIN_CUT_PLANE && c.0 == id),
        "cleave_wedge must emit SKIN_CUT_PLANE for surviving living vehicle (got clips={:?})",
        clips.iter().map(|c| (c.0, c.1, c.4)).collect::<Vec<_>>()
    );
    let split_id = clips
        .iter()
        .find(|c| c.4 == SKIN_CUT_PLANE && c.0 != id && c.1 == id)
        .map(|c| c.0)
        .expect("cleave_wedge must emit SKIN_CUT_PLANE for split vehicle chunk");

    // Advance past hang + rest settle timeout (3 s): split skinned chunk must sleep in place, never pour/GONE!
    for _ in 0..180 {
        bodies.advance(1.0 / 60.0);
    }
    let persisted = bodies.list.iter().find(|b| b.id == split_id);
    assert!(
        persisted.is_some_and(|b| b.persist_sleep && b.skin_parent == id),
        "split vehicle chunk must persist_sleep in place after settling instead of pouring into world blocks"
    );
}

#[test]
fn snapped_trolley_cable_electrifies_floodwater_and_stalls_vehicle() {
    use crate::kinds::STEEL;
    let mut bodies = Bodies::with_unshifted_origin();
    let (x0, z0) = (700, 4070);
    let g = city::ground(x0, z0);

    // Flat concrete road basin holding a shallow flood puddle.
    let mut runs = Vec::new();
    for z in (z0 - 12)..(z0 + 12) {
        runs.push(Run { x0: x0 - 10, x1: x0 + 60, y: g + 8, z, kind: kind(CONCRETE, OWN) });
    }
    // Low curbs around the flooded street section so shallow water stays pooled.
    for x in (x0 - 10)..(x0 + 60) {
        runs.push(Run { x0: x, x1: x + 1, y: g + 9, z: z0 - 12, kind: kind(CONCRETE, OWN) });
        runs.push(Run { x0: x, x1: x + 1, y: g + 9, z: z0 + 11, kind: kind(CONCRETE, OWN) });
    }
    for z in (z0 - 12)..(z0 + 12) {
        runs.push(Run { x0: x0 - 10, x1: x0 - 9, y: g + 9, z, kind: kind(CONCRETE, OWN) });
        runs.push(Run { x0: x0 + 59, x1: x0 + 60, y: g + 9, z, kind: kind(CONCRETE, OWN) });
    }
    bodies.ground.push(Edit::Runs(runs), false, None);

    // Flood the channel between x0 and x0 + 30.
    for dx in (0..30).step_by(2) {
        for dz in (-4..=4).step_by(2) {
            bodies.water.seed_column(x0 + dx, z0 + dz, (g + 9) as f32, 0.9, [0.0, 0.0]);
        }
    }

    // String a 600V energized trolley wire overhead and sever it so its live tips swing down into the flood puddle.
    let cid = bodies.add_cable_span(
        [(x0 + 2) as f32, (g + 14) as f32, z0 as f32],
        [(x0 + 14) as f32, (g + 14) as f32, z0 as f32],
        6,
        crate::joints::CableKind::TrolleyWire,
        None,
    );
    assert!(cid > 0);
    assert!(
        bodies.sever_cables_at([(x0 + 8) as f32, (g + 14) as f32, z0 as f32], 4.0) > 0,
        "sever_cables_at must sever the overhead trolley cable in world coordinates"
    );
    let snaps = bodies.drain_cable_snaps();
    assert!(snaps.iter().any(|s| s.energized), "severing trolley wire must emit energized CableSnapEvent");
    assert!(!bodies.water.live_wires().is_empty(), "severed energized trolley wire must auto-register live wire sources");
    // Advance briefly so the severed live tip swings down into the flooded street and propagates electricity.
    for _ in 0..30 {
        bodies.advance(1.0 / 60.0);
    }
    // Spawn a rolling car inside the energized flood channel and command full throttle.
    let size = [16usize, 6, 8];
    let cells = vec![kind(STEEL, OWN); size[0] * size[1] * size[2]];
    let car_id = bodies.spawn(cells, size, [x0 + 10, g + 11, z0 - 4], false);
    assert!(car_id > 0);
    let motor = [
        0.0, 1.2, 140.0, 220.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 400.0,
        2.0, 1.0, 1.0, 3.0, 0.0, 1.0,
        2.0, 1.0, 7.0, 3.0, 0.0, 1.0,
        14.0, 1.0, 1.0, 3.0, 1.0, 0.0,
        14.0, 1.0, 7.0, 3.0, 1.0, 0.0,
    ];
    assert!(bodies.motor(car_id, &motor));
    bodies.drive(car_id, 1.0, 0.0, 0.0, false, false);
    for _ in 0..10 {
        bodies.advance(1.0 / 60.0);
    }

    let car = bodies.list.iter().find(|b| b.id == car_id).expect("car alive");
    assert!(
        car.live.as_ref().unwrap().is_stalled(),
        "rolling vehicle in energized floodwater must stall"
    );
    let arcs = bodies.drain_electric_arcs();
    assert!(
        arcs.iter().any(|a| a.target_body_id == car_id && a.water_conducted),
        "conductive floodwater must emit an ElectricArcEvent targeting the stalled vehicle"
    );
}

#[test]
fn fire_thermal_updraft_lifts_light_debris_and_thruster_accelerates_vehicle() {
    use crate::kinds::STEEL;
    let mut bodies = Bodies::with_unshifted_origin();
    let (x, z) = (740, 4120);
    let y = city::ground(x, z) + 8;
    bodies.ground.push(
        Edit::Runs(vec![Run { x0: x - 4, x1: x + 4, y, z, kind: kind(WOOD, OWN) }]),
        false,
        None,
    );
    assert!(bodies.ignite([x, y, z], 6, false) > 0);
    // Spawn a lightweight leaves debris cluster hovering inside the thermal updraft column above the fire.
    let debris_cells = vec![kind(LEAVES, OWN); 2 * 2 * 2];
    let mut debris = Body::new(bodies.next, debris_cells, [2, 2, 2], [x - 1, y + 6, z - 1]).seat(bodies.origin);
    bodies.next += 1;
    let debris_id = debris.id;
    debris.vel = [0.0; 3];
    bodies.list.push(debris);

    // Also test a contraption directional thruster bolted onto a dynamic sled accelerating it along +X.
    let sled_cells = vec![kind(STEEL, OWN); 4 * 2 * 4];
    let sled_id = bodies.spawn(sled_cells, [4, 2, 4], [x + 60, y + 10, z], false);
    let tid = bodies.add_thruster(sled_id, [-2.0, 0.0, 0.0], [1.0, 0.0, 0.0], 60_000.0, 1.0);
    assert!(tid > 0);

    for _ in 0..20 {
        bodies.advance(1.0 / 60.0);
    }
    let d_body = bodies.list.iter().find(|b| b.id == debris_id).expect("debris alive");
    // Free-fall over 1/3 s would drop vy to -32.7 cells/s; thermal updraft column lifts leaves strongly upward!
    assert!(
        d_body.vel[1] > -5.0,
        "thermal updraft column above blazing fire must lift light leaves debris: vy={:.2}",
        d_body.vel[1]
    );
    let sled = bodies.list.iter().find(|b| b.id == sled_id).expect("sled alive");
    assert!(
        sled.vel[0] > 8.0,
        "bolted contraption thruster must accelerate host body along +X: vx={:.2}",
        sled.vel[0]
    );
}

#[test]
fn heavy_detached_chunk_pancakes_lower_brittle_slab_on_impact() {
    use crate::kinds::STEEL;
    let mut bodies = Bodies::with_unshifted_origin();
    let (x, z) = (760, 4160);
    let g = city::ground(x, z) + 2;

    // Lower brittle brick floor slab resting near ground.
    let lower_size = [8usize, 2, 8];
    let lower_cells = vec![kind(BRICK, OWN); lower_size[0] * lower_size[1] * lower_size[2]];
    let lower = Body::new(bodies.next, lower_cells, lower_size, [x, g + 1, z]).seat(bodies.origin);
    bodies.next += 1;
    let lower_id = lower.id;
    bodies.list.push(lower);

    // Heavy upper concrete/steel storey chunk slamming downward onto the lower slab.
    let upper_size = [8usize, 4, 8];
    let upper_cells = vec![kind(STEEL, OWN); upper_size[0] * upper_size[1] * upper_size[2]];
    let mut upper = Body::new(bodies.next, upper_cells, upper_size, [x, g + 6, z]).seat(bodies.origin);
    bodies.next += 1;
    upper.vel = [0.0, -45.0, 0.0];
    bodies.list.push(upper);

    for _ in 0..20 {
        bodies.advance(1.0 / 60.0);
    }
    let pancakes = bodies.drain_pancake_events();
    assert!(
        pancakes.iter().any(|e| e.target_body_id == lower_id),
        "heavy upper chunk impact must trigger PancakeEvent on lower brittle slab"
    );
    assert!(
        !bodies.list.iter().any(|b| b.id == lower_id),
        "pancaked lower brittle slab must shatter under heavy upper-floor impact"
    );
}

#[test]
fn bay_no_alloc_queries_match_full_sector_fills_across_all_edit_kinds() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, 20, None);
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();

    let brick = kind(BRICK, OWN);
    let wood = kind(WOOD, OWN);
    let glass = kind(GLASS, OWN);
    let steel = kind(crate::kinds::STEEL, OWN);

    // 1) Sorted Runs (>16 entries -> RunIndex::Direct)
    let mut sorted_runs = Vec::new();
    for y in 20..26 {
        for z in 100..106 {
            sorted_runs.push(Run { x0: 100, x1: 112, y, z, kind: brick });
        }
    }
    // 2) Unsorted overlapping Runs (>16 entries -> RunIndex::Sorted, last-writer-wins)
    let mut unsorted_runs = Vec::new();
    for z in (100..106).rev() {
        for y in (20..26).rev() {
            unsorted_runs.push(Run { x0: 104, x1: 114, y, z, kind: wood });
        }
    }
    // Later overlapping air carve & solid patch on the same (y, z) scanlines
    unsorted_runs.push(Run { x0: 106, x1: 110, y: 22, z: 102, kind: 0 });
    unsorted_runs.push(Run { x0: 107, x1: 109, y: 22, z: 102, kind: glass });

    // 3) Boxes, 4) Ball add, 5) Ball blast, 6) Post-blast Runs patch
    let edits = vec![
        Edit::Runs(sorted_runs),
        Edit::Runs(unsorted_runs),
        Edit::Boxes(vec![
            crate::scratch::BoxRun { x0: 102, x1: 108, y0: 24, y1: 28, z0: 101, z1: 105, kind: steel },
        ]),
        Edit::Ball { centre: [108, 25, 103], radius: 3, kind: brick },
        Edit::Ball { centre: [105, 23, 102], radius: 4, kind: 0 },
        Edit::Runs(vec![Run { x0: 105, x1: 107, y: 23, z: 102, kind: wood }]),
    ];

    let mut fast = Ground::new();
    let mut ref_g = Ground::new();
    for e in edits {
        fast.push(e.clone(), false, None);
        ref_g.push(e, false, None);
    }
    assert!(matches!(fast.run_index[0], RunIndex::Direct));
    assert!(matches!(fast.run_index[1], RunIndex::Sorted(_)));

    for y in 18..31 {
        for z in 99..107 {
            for x in 99..116 {
                let k_fast = fast.kind_no_alloc(x, y, z);
                let s_fast = fast.solid_no_alloc(x, y, z);
                let k_ref = ref_g.kind(x, y, z);
                let s_ref = ref_g.solid(x, y, z);
                assert_eq!(k_fast, k_ref, "kind mismatch at ({x}, {y}, {z})");
                assert_eq!(s_fast, s_ref, "solid mismatch at ({x}, {y}, {z})");
                assert_eq!(s_fast, k_fast != 0, "solid != (kind != 0) at ({x}, {y}, {z})");
            }
        }
    }
    assert_eq!(fast.fills, 0, "kind_no_alloc / solid_no_alloc must perform 0 sector fills in Bay mode");
    assert_eq!(fast.kept_cells_count(), 0);
    assert!(fast.sectors.is_empty());

    // Clearing the unsorted Runs edit frees RunIndex::Sorted and matches ref_g after the same clear.
    let (freed, _) = fast.clear_runs_edit(1);
    let _ = ref_g.clear_runs_edit(1);
    assert!(freed > 0);
    assert!(matches!(fast.run_index[1], RunIndex::None));
    for y in 20..26 {
        for x in 100..115 {
            assert_eq!(fast.kind_no_alloc(x, y, 102), ref_g.kind(x, y, 102));
            assert_eq!(fast.solid_no_alloc(x, y, 102), ref_g.solid(x, y, 102));
        }
    }
    assert_eq!(fast.fills, 0);
}

#[test]
fn bay_no_alloc_queries_across_many_edited_sectors_trigger_zero_fills() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, 20, None);
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();

    let mut g = Ground::new();
    g.set_keep_limit(8); // iPhone main-thread budget

    let brick = kind(BRICK, OWN);
    // Lay 24 walk-in-style Runs edits across 24 distinct 64³ sectors (3x mainKeeps=8).
    for s in 0..24 {
        let sx = (s % 6) * 64 + 8;
        let sz = (s / 6) * 64 + 8;
        let mut runs = Vec::new();
        for y in 20..30 {
            for z in sz..(sz + 8) {
                runs.push(Run { x0: sx, x1: sx + 12, y, z, kind: brick });
            }
        }
        g.push(Edit::Runs(runs), false, None);
    }

    // Sweep across all 24 sectors twice (would thrash 48 full 64³ fills under the old LRU path).
    for _pass in 0..2 {
        for s in 0..24 {
            let sx = (s % 6) * 64 + 10;
            let sz = (s / 6) * 64 + 10;
            assert_eq!(g.kind_no_alloc(sx, 24, sz), brick);
            assert!(g.solid_no_alloc(sx, 24, sz));
            assert_eq!(g.under(sx, 35, sz, 20), 30);
        }
    }
    // Also run an acoustics room probe right through the edited corridor.
    let _ = crate::acoustics::probe_room_with(&mut g, [74.5, 25.5, 74.5], 0.0, 32, 320.0);

    assert_eq!(g.fills, 0, "Bay no-alloc queries + acoustics probe must perform 0 full-sector fills");
    assert_eq!(g.kept_cells_count(), 0, "Bay no-alloc queries must not populate 512 KB Ground::kept");
    assert!(g.sectors.is_empty(), "Bay no-alloc queries must not allocate 172 KB Sector::Bits slots");
}

#[test]
fn ped_blocked_matches_27_call_kind_loop_and_populates_solid_cache_without_fills() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, 20, None);
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();

    let mut g = Ground::new();
    let brick = kind(BRICK, OWN);
    // Add an edited wall + carved doorway + overhang across one sector, leaving neighboring sectors unedited.
    let mut runs = Vec::new();
    for y in 20..40 {
        for z in 96..112 {
            let k = if z >= 102 && z <= 105 && y < 38 { 0 } else { brick };
            runs.push(Run { x0: 100, x1: 102, y, z, kind: k });
        }
    }
    // Overhang at head height (fy + 16) in an adjacent column.
    runs.push(Run { x0: 108, x1: 109, y: 36, z: 104, kind: brick });
    g.push(Edit::Runs(runs), false, None);

    let js_round = |v: f64| -> i32 {
        let f = v.floor();
        (if v - f >= 0.5 { f + 1.0 } else { f }) as i32
    };
    assert_eq!(Ground::js_round(0.49999999999999994), 0);
    assert_eq!(Ground::js_round(0.5), 1);
    assert_eq!(Ground::js_round(-0.5), 0);
    assert_eq!(Ground::js_round(-0.5000000000000001), -1);
    assert_eq!(Ground::js_round(509881.49999999994), 509881);
    // Place a single cell at x=1, y=23, z=0 so 0.49999999999999994 (rounds to 0 in JS) stays clear with pad=0.
    g.push(Edit::Runs(vec![Run { x0: 1, x1: 2, y: 23, z: 0, kind: brick }]), false, None);
    assert!(!g.ped_blocked(0.49999999999999994, 20, 0.0, 0.0), "0.49999999999999994 rounds to 0, must not hit obstacle at x=1");
    assert!(g.ped_blocked(0.5, 20, 0.0, 0.0), "0.5 rounds to 1, must hit obstacle at x=1");
    let reference = |ground: &mut Ground, px: f64, fy: i32, pz: f64, pad: f64| -> bool {
        let ix = js_round(px);
        let iz = js_round(pz);
        for h in 3..=17 {
            if ground.kind_no_alloc(ix, fy + h, iz) != 0 {
                return true;
            }
        }
        if pad > 0.0 {
            for (ox, oz) in [(pad, 0.0), (-pad, 0.0), (0.0, pad), (0.0, -pad)] {
                let sx = js_round(px + ox);
                let sz = js_round(pz + oz);
                if sx == ix && sz == iz {
                    continue;
                }
                if ground.kind_no_alloc(sx, fy + 6, sz) != 0
                    || ground.kind_no_alloc(sx, fy + 12, sz) != 0
                    || ground.kind_no_alloc(sx, fy + 16, sz) != 0
                {
                    return true;
                }
            }
        }
        false
    };

    // Test unedited open columns, edited wall/doorway/overhang, half-integer rounding, negative coords, and repeated passes.
    let cases = [
        (40.2, 20, 40.7, 1.4),
        (40.5, 20, 40.5, 1.4),
        (40.2, 10, 40.7, 1.4), // underground -> blocked
        (100.4, 20, 98.3, 1.4), // solid edited wall -> blocked
        (100.4, 20, 103.5, 1.4), // carved doorway center, padded into solid jamb -> check parity
        (100.4, 20, 103.5, 0.0), // carved doorway with pad=0 -> clear
        (108.0, 20, 104.0, 1.4), // head-height overhang at fy+16 -> blocked
        (106.7, 20, 104.0, 1.4), // padded +x touches overhang at x=108 -> blocked
        (-0.5, 20, -0.5, 1.4), // negative half-integer rounding parity with JS Math.round
        (40.2, 20, 40.7, 0.0),
    ];
    for pass in 0..2 {
        for &(px, fy, pz, pad) in &cases {
            let got = g.ped_blocked(px, fy, pz, pad);
            let want = reference(&mut g, px, fy, pz, pad);
            assert_eq!(got, want, "ped_blocked mismatch pass {pass} at ({px}, {fy}, {pz}, pad={pad})");
        }
    }
    assert_eq!(g.fills, 0, "ped_blocked must perform 0 full-sector fills in Bay mode");
    assert_eq!(g.kept_cells_count(), 0, "ped_blocked must not populate Ground::kept");
    assert!(g.sectors.is_empty(), "ped_blocked must not allocate Sector::Bits slots");
}

/// #1924. Four radius-32 rockets at parked cars and the wall behind them.
/// Count actual 120 Hz steps, not last_dt or busy() (which includes queued jobs).
#[test]
fn city_rocket_burst_keeps_time_with_165_awake_bodies() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, 80, Some(([100, 300, 540, 510], 310)));
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let mut b = Bodies::new();
    b.set_budget(Tier::Desktop, 48, 165, 12_000);
    let targets = [160, 265, 370, 475];
    for x in targets {
        living::tests::car(&mut b, [x - 21, 84, 269]);
    }
    let (mut peak, mut worst_blast, mut worst_tick) = (0, 0.0f64, 0.0f64);
    for x in targets {
        b.out.clear();
        let start = std::time::Instant::now();
        b.blast([x, 81, 286], 32, None, true);
        worst_blast = worst_blast.max(start.elapsed().as_secs_f64());
        let mut steps = 0;
        for i in 0..30 {
            peak = peak.max(b.list.iter().filter(|body| !body.asleep).count());
            b.out.clear();
            let start = std::time::Instant::now();
            b.advance(if i == 4 { 0.1 } else { 1.0 / 30.0 });
            worst_tick = worst_tick.max(start.elapsed().as_secs_f64());
            steps += b.steps;
        }
        assert!(steps >= 127, "only {steps} of 128 steps at peak {peak}");
    }
    eprintln!("peak {peak}, worst blast {:.2} ms, tick {:.2} ms", worst_blast * 1000.0, worst_tick * 1000.0);
    assert_eq!(peak, 165);
    if !cfg!(debug_assertions) {
        assert!(worst_blast.max(worst_tick) < 0.1);
    }
}

/// A second after ignition the burnt supports used to trigger a synchronous
/// 160 × 224 × 160 region gather and solve inside a single mover reply.
#[test]
fn burnt_supports_schedule_a_sliced_check() {
    let mut b = Bodies::new();
    let y = city::ground(X, Z) + 150;
    let mut runs = Vec::new();
    for z in Z..Z + 12 {
        runs.push(Run { x0: X, x1: X + 12, y, z, kind: kind(crate::kinds::ROOFING, OWN) });
        runs.push(Run { x0: X, x1: X + 12, y: y + 1, z, kind: kind(BRICK, OWN) });
        for x in X..X + 12 {
            b.fire.alight.insert([x, y, z], 11);
        }
    }
    b.ground.push(Edit::Runs(runs), false, None);
    // A saturated queue must not turn the check back into a synchronous
    // solve, even if the final flames disappear before a slot opens.
    for i in 0..b.support_job_limit() {
        b.enqueue_support_job([X + 500 + 200 * i as i32, y, Z], SETTLE, None);
    }
    for _ in 0..11 {
        b.burn(0.1);
    }
    assert_eq!(b.support_jobs[0].low(), [X + 500, y, Z]);
    assert_eq!(b.support_jobs.len(), b.support_job_limit());
    b.support_jobs.clear();
    b.burn(0.1);
    assert_eq!(b.support_jobs.len(), 1);
    assert!(b.ground.solid(X, y + 1, Z));
    for _ in 0..90 {
        b.advance(1.0 / 30.0);
        if b.support_jobs.is_empty() {
            assert!(!b.ground.solid(X, y + 1, Z), "unsupported bricks stayed in the air");
            return;
        }
    }
    panic!("fire support check never completed");
}

#[test]
fn cold_bay_blast_matches_full_sectors_across_seams_and_repairs() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, 60, Some(([192, 192, 380, 380], 190)));
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();
    let mut cold = Bodies::new();
    let mut full = Bodies::new();
    let at = [192, 68, 192];
    for b in [&mut cold, &mut full] {
        b.set_budget(Tier::Desktop, 48, 180, 12000);
    }
    for x in 2..=3 {
        for z in 2..=3 {
            for y in 0..=2 { full.ground.keep([x, y, z]); }
        }
    }
    assert_ne!(full.ground.kind(214, 90, 214), 0, "fixture needs a solid wall");
    for y in 66..=120 {
        // Well inside the building, compare the fast wall column with
        // the independent point query before the wall is damaged.
        assert_eq!(full.ground.kind(214, y, 214), crate::bay::kind_single(214, y, 214));
    }
    cold.blast(at, 32, None, true);
    full.blast(at, 32, None, true);
    assert_eq!(cold.out, full.out);
    assert!(!cold.list.is_empty(), "fixture must throw debris");
    assert_eq!(cold.fire.alight, full.fire.alight);
    assert!(cold.ground.kept_cells_count() < full.ground.kept_cells_count());
    assert!(!cold.support_jobs.is_empty());
    for x in (144..=240).step_by(3) {
        for z in (144..=240).step_by(3) {
            for y in (20..=116).step_by(3) {
                let want = full.ground.kind(x, y, z);
                assert_eq!(cold.ground.solid(x, y, z), want != 0, "{x},{y},{z}");
                assert_eq!(cold.ground.kind(x, y, z), want, "{x},{y},{z}");
            }
        }
    }
    // A warm gather needs fewer slices. Finish both gathers before the
    // same simulated instant so released pieces meet the same moving debris.
    for b in [&mut cold, &mut full] {
        for job in &mut b.support_jobs {
            for _ in 0..128 {
                if !job.needs_gather() { break; }
                Bodies::gather_support_job_slice(job, &mut b.ground, 1, 24, false, false);
            }
            assert!(!job.needs_gather());
        }
    }
    for tick in 0..1800 {
        if cold.busy() == 0 && full.busy() == 0 { break; }
        for b in [&mut cold, &mut full] {
            b.out.clear();
            b.advance(1.0 / 30.0);
        }
        assert!(cold.out == full.out, "different collapse on tick {tick}");
    }
    assert_eq!((cold.busy(), full.busy()), (0, 0));
    for x in (144..=240).step_by(4) {
        for z in (144..=240).step_by(4) {
            for y in (20..=116).step_by(4) {
                assert_eq!(cold.ground.kind(x, y, z), full.ground.kind(x, y, z), "{x},{y},{z}");
            }
        }
    }
    let repair = Run { x0: 189, x1: 196, y: 68, z: 192, kind: kind(WOOD, OWN) };
    cold.ground.push(Edit::Runs(vec![repair]), false, None);
    for x in 189..196 {
        assert_eq!(cold.ground.kind(x, 68, 192), repair.kind);
        assert!(cold.ground.fuel(x, 68, 192));
    }
    cold.ground.forget_all();
    assert!(cold.ground.blast_patch.is_none());
}

#[test]
fn voronoi_runs_match_cell_choices_including_negative_coordinates() {
    for apart in [CHUNK, PART] {
        let mut grid = VoronoiGrid::new(apart);
        for y in (-48..48).step_by(5) {
            for z in (-70..70).step_by(7) {
                let mut x = -149;
                while x < 150 {
                    let (key, end) = grid.run([x, y, z], 150);
                    assert!(end > x && end <= 150);
                    for i in x..end { assert_eq!(key, grid.nearest([i, y, z])); }
                    x = end;
                }
            }
        }
    }
}

#[test]
fn resting_rows_match_individual_queries_for_air_leaves_and_solid_fuels() {
    let mut g = Ground::new();
    let y = city::ground(X, Z) + 120;
    let x0 = X & !63;
    let rows = (0..64).map(|i| Run {
        x0: x0 + i, x1: x0 + i + 1, y, z: Z,
        kind: [0, kind(WOOD, OWN), kind(LEAVES, OWN), kind(BRICK, OWN), kind(GRASS, OWN)][i as usize % 5],
    }).collect();
    g.push(Edit::Runs(rows), false, None);
    let key = [x0 >> 6, y >> 6, Z >> 6];
    g.keep(key);
    assert!(!g.sectors.contains_key(&key));
    let uniform = [key[0] + 1, key[1], key[2]];
    for (k, want) in [(0, 0), (kind(LEAVES, OWN), 0), (kind(WOOD, OWN), u64::MAX)] {
        g.kept.insert(uniform, (Kept::Same(k), 0));
        assert_eq!(g.stopping_row(x0 + 64, y, Z), Some(want));
    }
    let kept = g.stopping_row(x0, y, Z).expect("a kept row needs no per-cell queries");
    assert!(!g.sectors.contains_key(&key));
    g.slot(key);
    let bits = g.stopping_row(x0, y, Z).unwrap();
    assert_eq!(kept, bits);
    for i in 0..64 {
        assert_eq!(bits >> i & 1 != 0, g.stops(x0 + i, y, Z));
    }
}

#[test]
fn large_pour_keeps_fire_and_tracked_rubble_with_their_slice() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let mut b = Bodies::new();
    let y = 120;
    let lo = [X, y, Z];
    let hi = [X + 64, y + 1, Z + 33];
    b.ground.push(Edit::Runs((Z - 4..Z + 37).map(|z| Run {
        x0: X - 4, x1: X + 68, y: y - 1, z, kind: kind(BRICK, OWN),
    }).collect()), false, None);
    let body = Body::new(1, vec![kind(WOOD, OWN); 64 * 33], [64, 1, 33], lo).seat(b.origin);
    let last = [X + 63, y, Z + 32];
    b.fire.laying.extend([lo, last]);
    b.capturing_sbv_rubble = true;
    b.pour(&body, lo, hi, None);
    b.capturing_sbv_rubble = false;
    assert!(b.fire.laying.is_empty());
    assert!(b.rubble_stamp_pending.is_empty());
    assert_eq!(b.busy(), 1);
    b.lay_spilt(HEAPS * 6);
    assert_eq!(b.fire.settled, [lo]);
    assert_eq!(b.rubble_stamp_pending.iter().map(|r| r.x1 - r.x0).sum::<i32>(), HEAPS as i32);
    b.lay_spilt(HEAPS);
    assert_eq!(b.fire.settled, [lo, last]);
    assert_eq!(b.rubble_stamp_pending.iter().map(|r| r.x1 - r.x0).sum::<i32>(), 64 * 33);
    assert!(!b.capturing_sbv_rubble);
    assert_eq!(b.busy(), 0);
}

/// #1924: with every slot of the cap pinned under loose bodies, what is asked of two sectors by turns makes each of them
/// once. Each question used to evict the sector the last one made: 189 to 197 made again in one step of a city's fall.
#[test]
fn pinned_sectors_leave_room_for_what_is_asked_elsewhere() {
    let mut b = Bodies::new();
    b.set_budget(Tier::Desktop, 20, 0, 0);
    let limit = b.ground.sector_bits_limit();
    assert_eq!(limit, 128);
    let s = SIDE as i32;
    // One brick in each of the cap's number of sectors, well over the city, and in two more.
    let key = |i: i32| [40 + i % 16, 40, 40 + i / 16];
    let n = limit as i32 + 2;
    let rows = (0..n).map(|i| key(i).map(|v| v * s + 8)).map(|c| Run { x0: c[0], x1: c[0] + 4, y: c[1], z: c[2], kind: kind(BRICK, OWN) }).collect();
    b.ground.push(Edit::Runs(rows), false, None);
    let ask = |b: &mut Bodies, i: i32| {
        let c = key(i).map(|v| v * s + 8);
        assert!(b.ground.solid(c[0], c[1], c[2]), "the brick of sector {i} stands");
    };
    for i in 0..limit as i32 {
        ask(&mut b, i);
        b.ground.pinned_body_sectors.push(key(i));
    }
    b.ground.pinned_body_sectors.sort_unstable();
    let from = crate::bodies::stats::sector_builds();
    for _ in 0..20 {
        ask(&mut b, limit as i32);
        ask(&mut b, limit as i32 + 1);
    }
    let made = crate::bodies::stats::sector_builds().wrapping_sub(from);
    assert_eq!(made, 2, "two sectors asked by turns are each made once");
    // And what is pinned does not lift the cap for good: let go, it is back under it.
    b.ground.pinned_body_sectors.clear();
    b.ground.evict_sectors(None);
    assert!(b.ground.mem_stats().1 <= limit);
    // A phone's cap is its memory, whatever is pinned.
    b.set_budget(Tier::Phone, 16, 0, 0);
    assert_eq!(b.ground.sector_bits_room(), b.ground.sector_bits_limit());
}

/// #1924: slabs that stop faster than rubble is laid do not pile up without end: 5.4 million cells waited, in 119 MB. What
/// is being laid is finished, and the newest are kept.
#[test]
fn rubble_waiting_to_be_laid_is_bounded() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, 20, None);
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    for (tier, keeps, most) in [(Tier::Desktop, 64, RUBBLE_WAITS[1]), (Tier::Phone, 16, RUBBLE_WAITS[0])] {
        let mut b = Bodies::new();
        b.set_budget(tier, keeps, 0, 0);
        let body = Body::new(1, vec![kind(BRICK, OWN); 8], [2, 2, 2], [100, 60, 100]).seat(b.origin);
        let side = 50usize;
        let cells = vec![kind(BRICK, OWN); side.pow(3)];
        let slabs = 2 * most / cells.len();
        for i in 0..slabs as i32 {
            b.pour(&body, [100, 60 + i, 100], [100 + side as i32, 60 + i + side as i32, 100 + side as i32], Some(&cells));
        }
        // The first has been begun.
        b.lay_spilt(HEAPS);
        let left = |b: &Bodies| b.pours.iter().map(settle::Pour::left).sum::<usize>();
        let first = b.pours[0].left();
        assert!(first < cells.len() && left(&b) > most);
        b.bound_rubble();
        assert!(left(&b) <= most, "{tier:?}: {} cells wait, and {most} may", left(&b));
        assert!(left(&b) + cells.len() > most, "{tier:?}: no more is given up than must be");
        assert_eq!(b.pours[0].left(), first, "{tier:?}: the slab begun is finished");
        assert!(b.pours.iter().map(settle::Pour::bytes).sum::<usize>() < most * 17);
        // Loose cells the same, and it is the highest of them that go.
        b.spilt = (0..most as i32 * 2).rev().map(|i| ([100 + i % 64, 60 + i / 64, 100], kind(BRICK, OWN))).collect();
        b.bound_rubble();
        assert!(b.spilt.len() <= most && b.spilt.len() > most / 2, "{tier:?}: {} loose cells wait", b.spilt.len());
        assert!(b.spilt.capacity() <= most * 2);
        assert!(b.spilt.iter().all(|c| ((c.0[1] - 60) * 64) < most as i32), "{tier:?}: the lowest are kept");
    }
}

/// The 40 m floor plate extends through the sides of both ordinary support
/// windows. A previous cut leaves one pier for a volley of rockets to sever.
#[test]
fn rocket_grid_removes_the_roof_only_after_the_tower_is_severed() {
    let _guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(4, 20, Some(([120, 120, 520, 520], 620)));
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();
    let mut b = Bodies::new();
    b.set_budget(Tier::Desktop, 64, 128, 12_000);
    // Drain the actual wide gathers, without unrelated contact and fire jobs.
    let drain = |b: &mut Bodies| {
        let mut tall = false;
        for _ in 0..1500 {
            for job in &mut b.far { job.wait = 0.0; }
            b.far(2);
            tall |= !b.tall_far.is_empty();
            for job in &mut b.tall_far { job.wait = 0.0; }
            b.tall_far_step(1);
            if b.tall_far.is_empty() && b.far.is_empty() { return tall; }
        }
        panic!("the tower cascade did not finish");
    };
    let slice = |b: &mut Bodies, y| {
        (298..339).flat_map(|z| (298..339).map(move |x| (x, z))).filter(|&(x, z)| {
            let k = b.ground.kind_no_alloc(x, y, z);
            k != 0 && !crate::kinds::rubble(k)
        }).count()
    };
    // A neighboring pier is inside the tall gather but outside the crater.
    let neighbor = crate::scratch::BoxRun {
        x0: 560, x1: 568, y0: 20, y1: 220, z0: 320, z1: 328, kind: kind(BRICK, OWN),
    };
    b.ground.push(Edit::Boxes(vec![neighbor]), false, None);
    let roof = slice(&mut b, 617);
    assert!(roof > 0);
    b.blast([123, 100, 123], 12, None, false);
    assert!(!drain(&mut b), "ordinary facade damage needs no tower solve");
    assert_eq!(slice(&mut b, 617), roof, "a corner hit must not bring the tower down");
    let cut = |x0, z0, x1, z1| crate::scratch::BoxRun { x0, x1, y0: 88, y1: 112, z0, z1, kind: 0 };
    b.ground.push(Edit::Boxes(vec![
        cut(112, 112, 300, 528), cut(336, 112, 528, 528),
        cut(300, 112, 336, 300), cut(300, 336, 336, 528),
    ]), false, None);
    assert!(slice(&mut b, 100) > 0, "the last pier is present");
    for z in (303..336).step_by(6) {
        for x in (303..336).step_by(6) {
            b.blast([x, 100, z], 12, None, false);
        }
    }
    assert_eq!(slice(&mut b, 100), 0, "fixture must sever the whole floor");
    // The ring of causes says that it was the wide box that handed the tower on (#2883).
    let on = super::anomalies::On::new();
    assert!(drain(&mut b), "a cut through the side anchors must reach the tower solver");
    let handed_on = crate::bodies::anomalies::snapshot().0.into_iter()
        .find(|r| r.box_cells == stats::count(TALL_WIDE.iter().product()))
        .expect("a tower's box was queued");
    assert_eq!(handed_on.cause_tag, crate::bodies::anomalies::CAUSE_FAR_RELEASE);
    drop(on);
    assert_eq!(slice(&mut b, 617), 0, "roof still hanging above a complete cut");
    assert!(slice(&mut b, 48) > 0, "the stump still stands");
    assert_eq!(b.ground.kind_no_alloc(563, 219, 323), kind(BRICK, OWN), "the neighbor still stands");
}

/// A tower wave can clear several full storeys and a narrow strip all the way to
/// the sky. The page must be able to replay every solver edit through BMD2.
#[test]
fn tower_boxes_fit_the_paged_edit_limit() {
    let mut bodies = Bodies::new();
    let s = SIDE as i32;
    let low = [-12 * s, -s, 3 * s];
    let slab = BoxRun { x0: low[0] + 8, x1: 0, y0: low[1] + 8, y1: 3 * s, z0: low[2], z1: 13 * s, kind: 0 };
    let strip = BoxRun { x0: -8, y0: slab.y1, y1: 15 * s - 1, z1: low[2] + 8, ..slab };
    bodies.change_tower_boxes(low, vec![slab, strip]);
    let mut joined = [slab.y0, strip.y0];
    let mut total = 0;
    for edit in &bodies.ground.edits {
        let Edit::Boxes(boxes) = edit else { panic!("expected box edit") };
        let mut sectors = std::collections::BTreeSet::new();
        for b in boxes {
            let i = usize::from(b.x0 == strip.x0);
            let original = [slab, strip][i];
            assert_eq!(*b, BoxRun { y0: joined[i], y1: b.y1, ..original });
            assert!(b.y0 < b.y1 && b.y1 <= original.y1);
            joined[i] = b.y1;
            for y in b.y0.div_euclid(s)..=(b.y1 - 1).div_euclid(s) {
                for z in b.z0.div_euclid(s)..=(b.z1 - 1).div_euclid(s) {
                    for x in b.x0.div_euclid(s)..=(b.x1 - 1).div_euclid(s) {
                        sectors.insert([x, y, z]);
                    }
                }
            }
        }
        assert!((1..=256).contains(&sectors.len()), "paged edit spans {} sectors", sectors.len());
        total += sectors.len();
    }
    assert_eq!(joined, [slab.y1, strip.y1]);
    assert_eq!(total, 492);
    assert_eq!(bodies.ground.edits.len(), 2);
}
