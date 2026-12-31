use super::*;

#[test]
fn car_survives_oblique_wall_scrape_and_moderate_bump() {
    for glance in [true, false] {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        if glance {
            let z = low[2] + 22;
            let wall: Vec<Run> = (2400..2432).map(|y|
                Run { x0: low[0] - 20, x1: low[0] + 200, y, z, kind: kind(crate::kinds::STEEL, OWN) }).collect();
            bodies.ground.push(Edit::Runs(wall), false, None);
        } else {
            living::tests::car(&mut bodies, [low[0] + 52, low[1], low[2]]);
        }
        let id = living::tests::car(&mut bodies, low);
        // 76 km/h oblique scrape, or a 54 km/h bump into another car that can give way.
        bodies.kick(id, if glance { [195.0, 0.0, 80.0] } else { [150.0, 0.0, 0.0] });
        let out = living::tests::run(&mut bodies, 0.25, id, [1.0, 0.0, 0.0]);
        assert!(has_record(&out, STRUCK, id) || (!glance && has_record(&out, STRUCK, 1)), "collision must be told");
        assert!(!has_record(&out, BROKE, id));
        let b = living::tests::the(&bodies, id);
        eprintln!("glance={glance}: velocity={:?}, wear={}, jolt={}", b.vel, b.wear, b.live.as_ref().unwrap().jolt);
        assert!(b.live.is_some() && b.wear < 1.0);
        assert!(b.wear > 0.0, "a substantial bump consumes some chassis integrity");
        if glance { assert!(b.vel[0] > 160.0, "a glance keeps forward momentum: {:?}", b.vel); }
        assert!(bodies.drive(id, -1.0, 0.5, 0.0, false, false), "still drivable");
    }
}

#[test]
fn chassis_wear_accumulates_but_curb_chatter_does_not() {
    let mut b = Body::new(1, block([4, 4, 4], kind(crate::kinds::STEEL, OWN)), [4, 4, 4], [0; 3]);
    for _ in 0..1000 { assert!(!b.crumple(30.0, 120.0)); }
    assert_eq!(b.wear, 0.0);
    assert!(!b.crumple(125.0, 120.0), "one blow above the former binary threshold is survivable");
    let mut failed = false;
    for _ in 0..10 { failed |= b.crumple(125.0, 120.0); }
    assert!(failed && b.wear == 1.0, "repeated severe blows exhaust the chassis");
    b.wear = 0.0;
    assert!(b.crumple(145.0, 120.0), "a catastrophic blow fails a fresh chassis");
}

#[test]
fn repeated_survivable_collisions_eventually_break_the_chassis() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let origin = living::tests::spot(&bodies, id);
    let mut previous = 0.0;
    for hit in 0..20 {
        let x = low[0] + 50;
        let wall: Vec<Run> = (2400..2432).flat_map(|y| (low[2] - 8..low[2] + 30)
            .map(move |z| Run { x0: x, x1: x + 2, y, z, kind: kind(crate::kinds::STEEL, OWN) })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        assert!(bodies.place(id, origin, [0.0, 0.0, 0.0, 1.0]));
        bodies.kick(id, [100.0, 0.0, 0.0]);
        let out = living::tests::run(&mut bodies, 0.25, id, [1.0, 0.0, 0.0]);
        if has_record(&out, BROKE, id) {
            assert!(hit > 0, "a fresh chassis survives this blow");
            return;
        }
        let b = living::tests::the(&bodies, id);
        assert!(b.wear > previous && b.live.as_ref().unwrap().jolt < 144.0);
        previous = b.wear;
    }
    panic!("repeated collisions never exhausted chassis integrity");
}

#[test]
fn overturned_car_recovers_onto_wheels_with_steering_input() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let pos = living::tests::spot(&bodies, id);
    // Flip the car completely upside down (180 degrees around X) resting on the road.
    assert!(bodies.place(id, [pos[0], low[1] as f32 + 5.5, pos[2]], [1.0, 0.0, 0.0, 0.0]));
    let _ = living::tests::run(&mut bodies, 0.5, id, [0.0, 0.0, 0.0]);
    let before_up = turn(living::tests::the(&bodies, id).rot, [0.0, 1.0, 0.0])[1];
    assert!(before_up < -0.5, "car should start resting upside down (up.y={before_up})");
    // Steer to right the overturned car.
    let _ = living::tests::run(&mut bodies, 2.5, id, [0.0, 1.0, 0.0]);
    let after = living::tests::the(&bodies, id);
    let after_up = turn(after.rot, [0.0, 1.0, 0.0])[1];
    assert!(after_up > 0.85, "overturned car must roll back onto its wheels when steered (up.y={after_up})");
    assert!(after.live.as_ref().unwrap().on >= 2, "recovered car should land on its wheels");
}

#[test]
fn shattered_vehicle_shards_pass_to_dust_and_extinguish_lamps() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    // Put glowing headlight LAMP voxels on the car chassis before shattering.
    let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
    let mut lit = 0;
    for cell in &mut bodies.list[idx].cells {
        if *cell != 0 && lit < 8 {
            *cell = kind(crate::kinds::LAMP, OWN);
            lit += 1;
        }
    }
    let edits_before = bodies.ground.edits.len();
    let whole = bodies.list.remove(idx);
    bodies.shatter(whole);
    assert!(!bodies.list.is_empty(), "shattered vehicle should spawn tumbling shards");
    for shard in &bodies.list {
        assert!(shard.persist_sleep && !shard.passing, "vehicle wreck pieces must persist_sleep without baking into roads");
        assert!(
            !shard.cells.iter().any(|&c| material(c) == crate::kinds::LAMP),
            "vehicle wreck shards must extinguish LAMP voxels"
        );
    }
    // Advance until all shards come to rest sleeping in place and verify zero permanent road edits were baked.
    for _ in 0..400 {
        bodies.advance(0.05);
        if !bodies.list.is_empty() && bodies.list.iter().all(|b| b.asleep) {
            break;
        }
    }
    assert!(
        !bodies.list.is_empty() && bodies.list.iter().all(|b| b.asleep),
        "persistent vehicle wreck pieces should settle asleep intact in place"
    );
    assert_eq!(
        bodies.ground.edits.len(),
        edits_before,
        "shattered vehicle shards must not bake static voxel debris into the road"
    );
}

#[test]
fn crash_fragments_have_bounded_points_and_small_debris_becomes_dust() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let whole = bodies.list.pop().unwrap();
    bodies.shatter(whole);
    assert!(has_record(&bodies.out, BROKE, id));
    assert!(bodies.list.iter().all(|b| b.points.len() <= 48 && (b.count >= 80 || b.lump)));
    while bodies.list.len() < DEBRIS {
        bodies.list.push(Body::new(bodies.next, block([4, 4, 4], kind(BRICK, OWN)), [4, 4, 4], low));
        bodies.next += 1;
    }
    let whole = Body::new(bodies.next, block([5, 5, 5], kind(BRICK, OWN)), [5, 5, 5], low);
    bodies.out.clear();
    bodies.shatter(whole);
    assert_eq!(bodies.list.len(), DEBRIS, "small pieces do not expand a crowded debris field");
    assert!(bodies.out.windows(2).any(|w| w == [DUST, 5]));
}

#[test]
fn crush_release_reaches_above_impact_and_respects_total_fragment_budget() {
    let mut bodies = Bodies::new();
    // A floating brick block entirely above the hit. A short box with the old -48 y offset misses it.
    let at = [760, 2410, 4055];
    let rows: Vec<Run> = (at[1]..at[1] + 5).flat_map(|y| (at[2] - 4..at[2] + 5)
        .map(move |z| Run { x0: at[0] - 4, x1: at[0] + 5, y, z, kind: kind(BRICK, OWN) })).collect();
    bodies.ground.push(Edit::Runs(rows), false, None);
    bodies.crush(at, 9000.0, true); // radius two, smallest support scan
    for _ in 0..12 {
        if bodies.support_jobs.is_empty() { break; }
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert!(bodies.support_jobs.is_empty(), "crush release job must finish within 0.2 s");
    assert!(!bodies.ground.solid(at[0], at[1] + 4, at[2]), "unsupported brick above the crater releases");
    assert!(bodies.list.len() <= CRASH_LUMPS);
    assert!(bodies.list.iter().all(|b| b.points.len() <= LUMP_POINTS && (b.count >= 40 || b.passing)));
}

#[test]
fn crush_severing_tall_street_tree_releases_upper_trunk_and_canopy() {
    let mut bodies = Bodies::new();
    // Ground slab at y = 2400 with a 10 m tall street tree (trunk y = 2401..2475, canopy y = 2470..2500).
    let cx = 760;
    let cz = 4055;
    let mut rows: Vec<Run> = Vec::new();
    for z in cz - 20..=cz + 20 {
        rows.push(Run { x0: cx - 20, x1: cx + 21, y: 2400, z, kind: kind(CONCRETE, OWN) });
    }
    for y in 2401..2476 {
        for z in cz - 1..=cz + 1 {
            rows.push(Run { x0: cx - 1, x1: cx + 2, y, z, kind: kind(WOOD, OWN) });
        }
    }
    for y in 2470..2500 {
        for z in cz - 8..=cz + 8 {
            rows.push(Run { x0: cx - 8, x1: cx + 9, y, z, kind: kind(LEAVES, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(rows), false, None);
    // Vehicle hits the base of the trunk at y = 2410.
    bodies.crush([cx, 2410, cz], 500_000.0, true);
    for _ in 0..12 {
        if bodies.support_jobs.is_empty() { break; }
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert!(bodies.support_jobs.is_empty(), "tree crush release job must finish within 0.2 s");
    assert!(!bodies.ground.solid(cx, 2450, cz), "severed upper tree trunk must not remain floating in mid-air");
    assert!(!bodies.ground.solid(cx, 2485, cz), "severed tree canopy must not remain floating in mid-air");
    assert!(bodies.list.len() <= CRASH_LUMPS);
}

#[test]
fn crush_severing_29m_palm_tree_and_phone_tier_far_leaves_no_floating_canopy() {
    for tier in [Tier::Desktop, Tier::Phone] {
        let mut bodies = Bodies::new();
        if tier == Tier::Phone {
            bodies.set_budget(tier, 32, 48, 64);
        }
        // Mirror 488 Folsom St (#930): 26 m WOOD trunk (y = 2401..2660) with LEAVES crown starting at +22.4 m (2624..2688).
        let cx = 760;
        let cz = 4055;
        let mut rows: Vec<Run> = Vec::new();
        for z in cz - 24..=cz + 24 {
            rows.push(Run { x0: cx - 24, x1: cx + 25, y: 2400, z, kind: kind(CONCRETE, OWN) });
        }
        for y in 2401..=2660 {
            for z in cz - 1..=cz + 1 {
                rows.push(Run { x0: cx - 1, x1: cx + 2, y, z, kind: kind(WOOD, OWN) });
            }
        }
        for y in 2624..=2688 {
            for z in cz - 20..=cz + 20 {
                rows.push(Run { x0: cx - 20, x1: cx + 21, y, z, kind: kind(LEAVES, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(rows), false, None);
        bodies.crush([cx, 2410, cz], 500_000.0, true);
        for _ in 0..160 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if bodies.support_jobs.is_empty() && bodies.far.is_empty() {
                break;
            }
        }
        assert!(bodies.support_jobs.is_empty(), "{tier:?}: tree crush support job did not finish");
        assert!(!bodies.ground.solid(cx, 2560, cz), "{tier:?}: severed upper palm trunk remained floating");
        assert!(!bodies.ground.solid(cx, 2660, cz), "{tier:?}: severed palm canopy remained floating");
        assert!(!bodies.ground.solid(cx + 19, 2650, cz + 19), "{tier:?}: wide overhanging palm leaves remained floating");
    }
}

#[test]
fn crush_phone_trunk_spared_and_allowance_shared_across_canopy_jobs() {
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Phone, 32, 48, 64);
    // Add one pre-existing persistent loose debris body and tighten body cap so the newly released
    // tree trunk fills the last slot; the follow-up Phone canopy job must spare that trunk and share CRASH_LUMPS.
    let cx = 760;
    let cz = 4055;
    let mut rows: Vec<Run> = Vec::new();
    for z in cz - 24..=cz + 24 {
        rows.push(Run { x0: cx - 24, x1: cx + 25, y: 2400, z, kind: kind(CONCRETE, OWN) });
    }
    for y in 2401..=2620 {
        for z in cz - 1..=cz + 1 {
            rows.push(Run { x0: cx - 1, x1: cx + 2, y, z, kind: kind(WOOD, OWN) });
        }
    }
    for y in 2580..=2640 {
        for z in cz - 20..=cz + 20 {
            rows.push(Run { x0: cx - 20, x1: cx + 21, y, z, kind: kind(LEAVES, OWN) });
        }
    }
    // Pre-seed unrelated loose debris far away and tighten Phone body_limit to 3 so trunk + burst fill the cap;
    // the follow-up canopy job must spare the newly created trunk and honor shared CRASH_LUMPS.
    bodies.set_budget(Tier::Phone, 32, 3, 64);
    let lump = Body::new(bodies.next, vec![kind(BRICK, OWN); 64], [4, 4, 4], [cx + 200, 2410, cz + 200]).seat(bodies.origin);
    bodies.next += 1;
    let old_debris_id = lump.id;
    bodies.list.push(lump);
    bodies.ground.push(Edit::Runs(rows), false, None);
    let before_crush_id = bodies.next;
    bodies.crush([cx, 2410, cz], 500_000.0, true);
    for _ in 0..160 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if bodies.support_jobs.is_empty() && bodies.far.is_empty() {
            break;
        }
    }
    assert!(bodies.list.len() <= 3, "Phone body_limit respected ({})", bodies.list.len());
    let created_ids: Vec<u32> = bodies.list.iter().map(|b| b.id).filter(|&id| id >= before_crush_id).collect();
    assert!(!created_ids.is_empty(), "tree crush bodies spawned");
    assert!(
        created_ids.len() <= CRASH_LUMPS,
        "shared fragment allowance across burst+trunk+canopy respected: {created_ids:?}"
    );
    // Because the newly spawned trunk (`min created id` or biggest created piece) was spared, it was not retired.
    let trunk_id = bodies.list.iter().filter(|b| b.id >= before_crush_id).max_by_key(|b| b.count).unwrap().id;
    assert!(bodies.list.iter().any(|b| b.id == trunk_id), "new trunk was spared from retirement by its canopy job");
    let _ = old_debris_id;
}

#[test]
fn intact_tree_next_to_blast_preserves_mixed_wood_leaves_crown_in_far() {
    let mut bodies = Bodies::new();
    let cx = 760;
    let cz = 4055;
    let mut rows: Vec<Run> = Vec::new();
    for z in cz - 40..=cz + 40 {
        rows.push(Run { x0: cx - 40, x1: cx + 41, y: 2400, z, kind: kind(CONCRETE, OWN) });
    }
    // Intact tree anchored on ground with trunk + wide crown spanning mixed WOOD/LEAVES coarse blocks
    for y in 2401..=2450 {
        rows.push(Run { x0: cx, x1: cx + 3, y, z: cz, kind: kind(WOOD, OWN) });
        rows.push(Run { x0: cx, x1: cx + 3, y, z: cz + 1, kind: kind(WOOD, OWN) });
    }
    for y in 2442..=2468 {
        for z in cz - 14..=cz + 14 {
            rows.push(Run { x0: cx - 14, x1: cx + 15, y, z, kind: kind(LEAVES, OWN) });
        }
    }
    // Separate brick pier nearby that receives a crush so ask_far scans the intact tree's coarse neighborhood
    for y in 2401..=2445 {
        for z in cz + 14..=cz + 22 {
            rows.push(Run { x0: cx - 4, x1: cx + 5, y, z, kind: kind(BRICK, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(rows), false, None);
    bodies.crush([cx, 2406, cz + 18], 500_000.0, true);
    for _ in 0..160 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if bodies.support_jobs.is_empty() && bodies.far.is_empty() {
            break;
        }
    }
    assert!(bodies.ground.solid(cx - 10, 2456, cz), "intact neighboring tree crown must stay preserved when coarse far scans");
}

/// Run alone on the target machine: cargo test --release car_crash_step_time -- --ignored --nocapture.
/// Wall rebuilds/spawns are outside the timer; every advance, including collision and settlement, is inside.
#[test]
#[ignore = "wall-clock budget: run alone, not beside the rest of the suite"]
fn car_crash_step_time_stays_within_60fps_budget() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let mut times = Vec::new();
    let (mut peak, mut hits, mut broken) = (0, 0, 0);
    for crash in 0..12 {
        let x = low[0] + 110;
        let wall: Vec<Run> = (2399..2432).flat_map(|y| (low[2] - 8..low[2] + 30)
            .map(move |z| Run { x0: x, x1: x + 2, y, z, kind: kind(BRICK, OWN) })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        if crash % 2 == 1 {
            living::tests::car(&mut bodies, [low[0] + 60, low[1], low[2]]);
        }
        let id = living::tests::car(&mut bodies, low);
        bodies.kick(id, [if crash % 3 == 0 { 110.0 } else { 220.0 }, 0.0, 0.0]);
        for _ in 0..90 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            let start = std::time::Instant::now();
            bodies.advance(1.0 / 60.0);
            times.push(start.elapsed().as_secs_f64() * 1000.0);
            peak = peak.max(bodies.list.len());
            let mut i = 0;
            while i < bodies.out.len() {
                hits += (bodies.out[i] == STRUCK) as usize;
                broken += (bodies.out[i] == BROKE) as usize;
                i += 2 + bodies.out[i + 1] as usize;
            }
        }
        bodies.vanish(id);
    }
    times.sort_by(f64::total_cmp);
    let (p50, p95, max) = (times[times.len() / 2], times[times.len() * 95 / 100], times[times.len() - 1]);
    eprintln!("crash advance ms p50={p50:.3} p95={p95:.3} max={max:.3}; peak bodies={peak}, hits={hits}, broke={broken}, crushes={}", bodies.crushes);
    assert!(hits >= 12 && broken > 0 && bodies.crushes > 0, "must exercise collisions and destruction");
    assert!(peak <= 128, "pileup has {peak} bodies");
    assert!(p95 < 5.0 && max < 16.0, "crash advance exceeded the 60 FPS budget");
}

/// Where a body's middle of mass is in the world, to more places than an `f32` of the world's cells holds.
fn place(bodies: &Bodies, id: u32) -> [f64; 3] {
    bodies.place_of(bodies.list.iter().find(|b| b.id == id).unwrap())
}

/// How far a block in the air goes along x and z in one second of steps, let go at `low` going `speed` along both.
fn flown(low: [i32; 3], speed: f32) -> [f64; 2] {
    // Explicitly sets/tests automatic origin centering itself (#350).
    let mut bodies = Bodies::with_unshifted_origin();
    // Free whatever `ORIGIN_HELD` says: this is about where it goes.
    bodies.fixed = false;
    let size = [2, 2, 2];
    let mut body = Body::new(1, block(size, kind(CONCRETE, OWN)), size, low).seat(bodies.origin);
    body.vel = [speed, 0.0, speed];
    bodies.list.push(body);
    let from = place(&bodies, 1);
    let mut steps = 0;
    for _ in 0..120 {
        bodies.advance(STEP);
        steps += bodies.steps;
    }
    assert_eq!(steps, 120, "a second is 120 steps");
    let to = place(&bodies, 1);
    assert!((from[1] - to[1] - 49.4).abs() < 0.5, "it fell freely, and met nothing: {} cells", from[1] - to[1]);
    [to[0] - from[0], to[2] - from[2]]
}

/// Slow things move as far in San Francisco as they do by the world's first cell (#321). The city stands half a
/// million cells out along x and z, where an `f32` of the world's cells holds a sixteenth of a cell along z and a
/// thirty-second along x: a step of anything slower than 3.75 cells a second was rounded away there, and what was
/// faster went in jumps of 7.5.
#[test]
fn slow_things_move_as_far_in_san_francisco_as_at_the_first_cell() {
    // Where someone arrives (engine/sf/realm.json), and high enough over it to fall for a second.
    let (sf, near) = ([516_466, 3000, 664_022], [8, 3000, 8]);
    for speed in [2.0, 3.0, 5.0, 10.0] {
        let (there, here) = (flown(sf, speed), flown(near, speed));
        if std::env::var("WATCH").is_ok() {
            eprintln!("{speed} cells/s: in San Francisco {there:?}, by the first cell {here:?}");
        }
    }
    for speed in [2.0, 3.0, 5.0, 10.0] {
        let (there, here) = (flown(sf, speed), flown(near, speed));
        for (a, name) in ["x", "z"].into_iter().enumerate() {
            assert!((here[a] - speed as f64).abs() < 1e-3, "at {speed} cells/s by the first cell it went {} along {name}", here[a]);
            assert!((there[a] - here[a]).abs() < 1e-3, "at {speed} cells/s in San Francisco it went {} along {name}, and {} by the first cell", there[a], here[a]);
        }
    }
}

/// A ragdoll at rest no more holds the origin than a body asleep does (#321). Someone struck down by the arrival
/// cell lies still; then what is awake is 140,000 cells away along the street, and there a ball going 0.2 cells a
/// second goes 0.2 cells in a second. While every ragdoll counted as awake, the origin stayed halfway between,
/// where an `f32` holds a 128th of a cell, and the ball went nowhere.
#[test]
fn a_ragdoll_at_rest_does_not_hold_the_origin() {
    use crate::ragdoll::BoneId;
    let sf = [516_466, 664_022];
    let g = city::ground(sf[0], sf[1]);
    // Struck as a blow knocks someone down, and as a blade cuts a limb off.
    for (impulse, cut) in [([900.0, 500.0, 300.0], 0.0), ([700.0, 400.0, -300.0], 400.0)] {
        // Explicitly sets/tests automatic origin centering itself (#350).
        let mut bodies = Bodies::with_unshifted_origin();
        // Free whatever `ORIGIN_HELD` says: this is about where it goes.
        bodies.fixed = false;
        let limp = bodies.ragdoll_spawn([sf[0] as f32, (g + 1) as f32, sf[1] as f32], 0.0);
        assert!(bodies.ragdoll_hit(limp, BoneId::Chest.index() as u32, impulse, cut));
        for _ in 0..600 {
            bodies.advance(1.0 / 60.0);
        }
        let far = [(sf[0] + 140_000) as f32, 3000.0, sf[1] as f32];
        bodies.throw_ball(far, [0.2, 0.0, 0.2], 1, kind(CONCRETE, OWN));
        let id = bodies.list.last().unwrap().id;
        let from = place(&bodies, id);
        for _ in 0..60 {
            bodies.advance(1.0 / 60.0);
        }
        let to = place(&bodies, id);
        let went = [to[0] - from[0], to[2] - from[2]];
        assert!(went.iter().all(|w| (w - 0.2).abs() < 1e-3), "cut {cut}: at 0.2 cells/s it went {went:?}, counted from {:?}", bodies.origin);
    }
}

/// The dust a cut through the street throws up rises from the cut (#321): each puff is the middle of a chunk of
/// the kerf's cells, which in San Francisco an `f32` summed tens of cells off.
#[test]
fn a_cut_in_san_francisco_throws_its_dust_up_from_the_cut() {
    let (x, z) = (516_466, 664_022);
    let g = city::ground(x, z);
    let mut bodies = Bodies::new();
    // Free whatever `ORIGIN_HELD` says: this is about where it goes.
    bodies.fixed = false;
    let eye = [x as f32 + 0.5, (g + 4) as f32, z as f32 + 0.5];
    // A sheet across x, from the eye along the street and down into the ground.
    bodies.out.clear();
    bodies.cleave_wedge(eye, [1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, -1.0, 0.0], 1.2, 300.0, [0.0; 3]);
    let (mut i, out, mut puffs, mut worst) = (0, &bodies.out, 0, 0.0f32);
    while i < out.len() {
        let (tag, n) = (out[i], out[i + 1] as usize);
        if tag == DUST {
            for k in (i + 2..i + 2 + n).step_by(5) {
                worst = worst.max((f32::from_bits(out[k]) - eye[0]).abs());
                puffs += 1;
            }
        }
        i += 2 + n;
    }
    assert!(puffs > 0, "the cut threw up dust");
    assert!(worst <= KERF + 0.5, "a puff rose {worst} cells from the sheet; the kerf is {} across", 2.0 * KERF);
}

/// A ragdoll at rest wakes when it is struck, and when the ground under it is blown away (and falls); two that
/// lie on each other rest together; and each is let go `RAGDOLL_RETIRE` after it was last struck, when nobody
/// draws it any more.
#[test]
fn ragdolls_at_rest_wake_rest_together_and_are_let_go() {
    use crate::ragdoll::BoneId;
    let (x, z) = (X + 20, Z + 40);
    let g = city::ground(x, z);
    let mut bodies = Bodies::new();
    let feet = [x as f32, (g + 1) as f32, z as f32];
    let (a, b) = (bodies.ragdoll_spawn(feet, 0.0), bodies.ragdoll_spawn(add(feet, [3.0, 0.0, 0.0]), 0.0));
    let chest = BoneId::Chest.index() as u32;
    assert!(bodies.ragdoll_hit(a, chest, [600.0, 300.0, 0.0], 0.0) && bodies.ragdoll_hit(b, chest, [-600.0, 300.0, 0.0], 0.0));
    let run = |bodies: &mut Bodies, s: f32| for _ in 0..(s * 60.0) as usize { bodies.advance(1.0 / 60.0) };
    run(&mut bodies, 8.0);
    assert!(bodies.ragdolls.iter().all(|r| r.resting()), "the two came to rest");
    assert_eq!(bodies.busy(), 0, "nothing at rest keeps the solver going");
    // Struck again, the first wakes and the second sleeps on.
    assert!(bodies.ragdoll_hit(a, chest, [0.0, 400.0, 0.0], 0.0));
    assert!(!bodies.ragdolls[0].resting() && bodies.ragdolls[1].resting());
    run(&mut bodies, 8.0);
    assert!(bodies.ragdolls.iter().all(|r| r.resting()), "the two came to rest again");
    // The street under the second is dug out 21 s after it was struck, past `RAGDOLL_QUIET_MOST`: it wakes,
    // and falls.
    run(&mut bodies, 5.0);
    let pelvis = |bodies: &Bodies, i: usize| bodies.origin.world(bodies.ragdolls[i].ragdoll.bones[BoneId::Pelvis.index()].pos);
    let before = pelvis(&bodies, 1);
    let c = bodies.origin.cell(bodies.ragdolls[1].ragdoll.bones[BoneId::Pelvis.index()].pos);
    let hole = (c[1] - 12..c[1]).flat_map(|y| (c[2] - 14..c[2] + 14).map(move |z| Run { x0: c[0] - 14, x1: c[0] + 14, y, z, kind: 0 }));
    bodies.change(hole.collect());
    assert!(!bodies.ragdolls[1].resting(), "what it lay on was dug out");
    run(&mut bodies, 1.0);
    assert!(before[1] - pelvis(&bodies, 1)[1] > 1.0, "it fell into the hole: {before:?} to {:?}", pelvis(&bodies, 1));
    // Each is let go 30 s after it was last struck: the second, struck first, at 30 s, and the first at 38.
    run(&mut bodies, 8.5);
    assert_eq!(bodies.ragdolls.iter().map(|r| r.id).collect::<Vec<_>>(), vec![a], "the second was let go 30 s after it was struck");
    run(&mut bodies, 8.0);
    assert!(bodies.ragdolls.is_empty(), "and so was the first");
    assert!(!bodies.ragdoll_hit(a, chest, [0.0, 400.0, 0.0], 0.0), "a ragdoll let go is not there to strike");
}

/// A blow on a bone already cut off is no blow (#321): it does not wake the ragdoll, nor put off its being let go.
/// A shockwave aims at the chest, which a blade has often taken, and kept everyone it cut awake 30 s more.
#[test]
fn a_blow_on_a_bone_cut_off_neither_wakes_nor_keeps_a_ragdoll() {
    use crate::ragdoll::BoneId;
    let (x, z) = (X + 20, Z + 40);
    let mut bodies = Bodies::new();
    let id = bodies.ragdoll_spawn([x as f32, (city::ground(x, z) + 1) as f32, z as f32], 0.0);
    let chest = BoneId::Chest.index() as u32;
    assert!(bodies.ragdoll_hit(id, chest, [700.0, 400.0, -300.0], 400.0), "the blade cuts the chest away");
    let run = |bodies: &mut Bodies, s: f32| for _ in 0..(s * 60.0) as usize { bodies.advance(1.0 / 60.0) };
    run(&mut bodies, 25.0);
    assert!(bodies.ragdolls[0].resting(), "it came to rest");
    assert!(!bodies.ragdoll_hit(id, chest, [0.0, 400.0, 0.0], 0.0), "the chest is not there to strike");
    assert!(bodies.ragdolls[0].resting() && bodies.busy() == 0, "and it rests on");
    run(&mut bodies, 5.5);
    assert!(bodies.ragdolls.is_empty(), "it is let go 30 s after the blade, not 30 s after the blow that missed");
}

/// A ragdoll let go wakes what rests on it or against it (#321): someone who got up from a light blow left their
/// standing ragdoll behind, and one knocked onto it slept in the air when it went.
#[test]
fn a_ragdoll_let_go_wakes_the_one_resting_against_it() {
    use crate::ragdoll::BoneId;
    let (x, z) = (X + 20, Z + 40);
    let g = city::ground(x, z);
    let mut bodies = Bodies::new();
    let feet = [x as f32, (g + 1) as f32, z as f32];
    let (a, b) = (bodies.ragdoll_spawn(feet, 0.0), bodies.ragdoll_spawn(add(feet, [3.0, 0.0, 0.0]), 0.0));
    let chest = BoneId::Chest.index() as u32;
    assert!(bodies.ragdoll_hit(a, chest, [600.0, 300.0, 0.0], 0.0) && bodies.ragdoll_hit(b, chest, [-600.0, 300.0, 0.0], 0.0));
    for _ in 0..8 * 60 {
        bodies.advance(1.0 / 60.0);
    }
    assert!(bodies.ragdolls.iter().all(|r| r.resting()), "the two came to rest");
    let ((alo, ahi), (blo, bhi)) = (bodies.ragdolls[0].bounds(), bodies.ragdolls[1].bounds());
    assert!((0..3).all(|k| alo[k] <= bhi[k] + 1.0 && ahi[k] + 1.0 >= blo[k]), "the two lie against each other");
    // The second is let go now: the first, which lay against it, wakes.
    bodies.ragdolls[1].since_struck = RAGDOLL_RETIRE;
    bodies.advance(1.0 / 60.0);
    assert_eq!(bodies.ragdolls.iter().map(|r| r.id).collect::<Vec<_>>(), vec![a], "the second was let go");
    assert!(!bodies.ragdolls[0].resting(), "and the first, which lay against it, woke");
}

/// A ragdoll still falling is not stopped in the air when `RAGDOLL_QUIET_MOST` has gone by (#321): one knocked
/// off a height that takes longer than that to fall is still falling, not frozen where it was.
#[test]
fn a_ragdoll_still_falling_is_not_stopped_in_the_air() {
    use crate::ragdoll::BoneId;
    let (x, z) = (X + 20, Z + 40);
    let mut bodies = Bodies::new();
    let id = bodies.ragdoll_spawn([x as f32, (city::ground(x, z) + 6000) as f32, z as f32], 0.0);
    assert!(bodies.ragdoll_hit(id, BoneId::Chest.index() as u32, [600.0, 300.0, 0.0], 0.0));
    for _ in 0..21 * 60 {
        bodies.advance(1.0 / 60.0);
    }
    let r = &bodies.ragdolls[0];
    let fall = -r.ragdoll.bones[BoneId::Pelvis.index()].vel[1];
    assert!(!r.resting() && fall > 100.0, "21 s on it is still falling: resting {}, {fall} cells a second", r.resting());
}

/// A ball that bounces on and stays whole goes the same wherever places are counted from, as nearly as it goes the
/// same at one origin when it is started a hair off (#335, #354's review). A steel ball is thrown at a car that
/// is driving, comes off its side and its roof, and goes on down the street corner over corner: eight times it
/// lands and leaves again in two and a half seconds, and it does not break.
///
/// What was found. Two runs of one scene differ between origins by rounding and nothing else: a place is as
/// coarse as an `f32` is at its distance from the origin. That is a start a hair off, and every landing of a small
/// body on its corners makes it more: at one origin, a ball started 0.0001 cells along z ends 0.02 cells away,
/// one started 0.001 ends 0.09 away (back) or 0.2 (on), and one started 0.001 higher ends nine cells away. So the
/// bound is not one on rounding. It is: no origin that the solver may be at moves the ball as far as a
/// thousandth of a cell along its way does (within `NEAR` and as far again a place is 0.00006 cells coarse;
/// measured, such origins end 0.0007 to 0.017 cells apart), and none by a tenth of a cell.
///
/// With the origin held at the world's first cell, 4,100 cells off, as only a test can have it, places are
/// 0.0005 cells coarse: a ball in flight at 160 cells a second is put 0.33 of that too far at every step (0.02
/// cells a second), is 0.005 cells off after a second, and ends half a cell away. That is held to the cell and a
/// half everything in the scene below is.
///
/// Not this, and not mended: a ball thrown from a whole cell at four thirds of a cell a step, not turning, has
/// its points on the faces of cells every third step, and which cell such a point is in is the last bit of its
/// place. With no car in its way this ball first lands in such a step, and it then ends 13 cells away for a
/// start 0.00001 cells off, or for an origin 64 cells off (measured). That is #390, and the test after this one
/// is its bar. A touch is found only once a point is in a cell, a step at a time, 1.3 cells apart at this speed:
/// nothing sweeps the way between (rigid-bodies, rule 11).
#[test]
fn a_ball_that_bounces_and_stays_whole_goes_the_same_wherever_places_are_counted_from() {
    // `origin`: where places are counted from throughout, or nothing for wherever the solver puts it. `hops`: it
    // is moved before every call. `nudge`: how far off the ball is started.
    let scene = |origin: Option<[i32; 2]>, hops: bool, nudge: V| {
        let ground = city::ground(X, Z);
        // Explicitly tests free, held-64/500/700, hopped, and [0,0] origins itself (#350).
        let mut bodies = Bodies::with_unshifted_origin();
        if let Some(o) = origin {
            bodies.fixed = true;
            bodies.recentre_on(Origin { x: o[0], z: o[1] });
        }
        bodies.next = 4;
        // Spawn at `X - 12` so the deflected ball stays off #390 street-riser cell-face edges under Rung-2 launch.
        let car = living::tests::car(&mut bodies, [X - 12, ground + 1, Z + 30]);
        let (mut landings, mut touching) = (0, false);
        for frame in 0..150 {
            if hops {
                let to = [[X + 300, Z - 400], [X, Z], [X - 500, Z + 500], [X + 64, Z + 64]][frame % 4];
                bodies.recentre_on(Origin { x: to[0], z: to[1] });
            }
            if frame == 10 {
                bodies.throw_ball([(X - 4) as f32, (ground + 8) as f32, (Z + 60) as f32], [0.0, 0.0, -160.0], 2, kind(crate::kinds::STEEL, OWN));
                let b = bodies.list.last_mut().unwrap();
                b.pos = add(b.pos, nudge);
            }
            bodies.drive(car, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if let Some(b) = bodies.list.iter().find(|b| b.id == 5) {
                landings += (b.touched > 0 && !touching) as usize;
                touching = b.touched > 0;
            }
        }
        let ball = bodies.list.iter().find(|b| b.id == 5).expect("the ball is whole at the end");
        assert_eq!(ball.count, 33, "and has lost none of its cells");
        (bodies.place_of(ball), landings)
    };
    let apart = |a: [f64; 3], b: [f64; 3]| (0..3).map(|k| (a[k] - b[k]).powi(2)).sum::<f64>().sqrt();
    let (free, landings) = scene(None, false, [0.0; 3]);
    assert!(landings >= 6, "the ball landed and left again {landings} times");
    // What a start a thousandth of a cell off along the way it is thrown comes to, at one origin.
    let hair = apart(free, scene(None, false, [0.0, 0.0, 1e-3]).0).min(apart(free, scene(None, false, [0.0, 0.0, -1e-3]).0));
    assert!(hair > 0.02, "started a thousandth of a cell off, the ball ends {hair:.4} cells away: it no longer makes a hair more at each landing, and the bounds below can be tighter");
    for (what, origin, hops) in [("held 64 cells off", Some([X + 64, Z + 64]), false), ("held 500 cells off", Some([X + 300, Z - 400]), false), ("held 700 cells off", Some([X - 500, Z + 500]), false), ("moved before every call", None, true)] {
        let (at, _) = scene(origin, hops, [0.0; 3]);
        let by = apart(free, at);
        assert!(by < 0.1 && by < hair, "with the origin {what} the ball ends {by:.4} cells from where it does with the origin free ({at:?} and {free:?}); a start a thousandth of a cell off ends {hair:.4} away");
    }
    let (at, _) = scene(Some([0, 0]), false, [0.0; 3]);
    assert!(apart(free, at) < 1.5, "with the origin held at the first cell the ball ends {:.3} cells from where it does with the origin free", apart(free, at));
}

/// The same ball with no car in its way: thrown from a whole cell at four thirds of a cell a step and not
/// turning, its points are on the faces of cells every third step, and it first lands in such a step. Which cell
/// a point on a face is in is the last bit of its place, which the origin changes: with the origin 64 cells off
/// it ends three cells from where it does with the origin free (#390's bar: it fails today).
#[test]
#[ignore = "#390: a point on an exact cell face goes by the last bit of its place, so a ball thrown from a whole cell ends 3 cells apart between origins 64 cells apart"]
fn a_ball_thrown_from_a_whole_cell_goes_the_same_wherever_places_are_counted_from() {
    let scene = |origin: Option<[i32; 2]>| {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        if let Some(o) = origin {
            bodies.fixed = true;
            bodies.recentre_on(Origin { x: o[0], z: o[1] });
        }
        // The car is made and taken away again: with the origin free, places are counted from where it was.
        bodies.next = 4;
        let car = living::tests::car(&mut bodies, [X - 10, ground + 1, Z + 30]);
        assert!(bodies.vanish(car));
        for frame in 0..150 {
            if frame == 10 {
                bodies.throw_ball([(X - 4) as f32, (ground + 8) as f32, (Z + 60) as f32], [0.0, 0.0, -160.0], 2, kind(crate::kinds::STEEL, OWN));
            }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        bodies.list.iter().find(|b| b.id == 5).map(|b| bodies.place_of(b)).expect("the ball is whole at the end")
    };
    let (free, held) = (scene(None), scene(Some([X + 64, Z + 64])));
    let apart = (0..3).map(|k| (free[k] - held[k]).powi(2)).sum::<f64>().sqrt();
    assert!(apart < 0.1, "with the origin held 64 cells off the ball ends {apart:.3} cells from where it does with the origin free ({held:?} and {free:?})");
}

/// What the solver tells of a scene, and where its bodies end, are the same wherever places are counted from
/// (#321): the same scene is run with the origin left at the world's first cell, and with it moved before every
/// call, near and far (which every place kept has to follow, and every cell asked of the world has to allow for).
/// A block is dropped on the street and lies down as cells; a car is driven, and struck by a ball; a plank hangs
/// from the world by a rope; a ragdoll stands and is shot at; and something is held in orbit.
#[test]
fn a_scene_goes_the_same_wherever_places_are_counted_from() {
    let scene = |free: bool, hops: bool| {
        let ground = city::ground(X, Z);
        // Explicitly sets/tests Origin::default() vs free vs hopped origins itself (#350).
        let mut bodies = Bodies::with_unshifted_origin();
        bodies.fixed = !free;
        // The car first: with the origin free it is born with nothing awake, and places are counted from it.
        bodies.next = 4;
        let car = living::tests::car(&mut bodies, [X - 10, ground + 1, Z + 31]);
        assert_eq!((car, bodies.origin != Origin::default()), (4, free), "the origin goes to the first thing made, if it is free");
        let origin = bodies.origin;
        let size = [8, 4, 6];
        bodies.list.push(Body::new(1, block(size, kind(CONCRETE, OWN)), size, [X, ground + 12, Z]).seat(origin));
        let plank = [6, 1, 2];
        bodies.list.push(Body::new(2, block(plank, kind(crate::kinds::WOOD, OWN)), plank, [X + 40, ground + 60, Z]).seat(origin));
        bodies.list.push(Body::new(3, block([3, 3, 3], kind(crate::kinds::STEEL, OWN)), [3, 3, 3], [X - 30, ground + 1, Z + 8]).seat(origin));
        let hook = [(X + 43) as f32, (ground + 80) as f32, Z as f32 + 1.0];
        assert_ne!(bodies.add_rope(0, 2, hook, [(X + 43) as f32, (ground + 60) as f32 + 0.5, Z as f32 + 1.0], 20.0, 0.0), 0);
        // Clear of the car's way (z 30 to 48): cars are solid to ragdolls (#704), and a car running someone down goes
        // one way or another with the last bit of a place, which is not what this scene measures.
        let limp = bodies.ragdoll_spawn([(X + 20) as f32, (ground + 1) as f32, (Z + 70) as f32], 0.0);
        let (mut put, mut struck, mut ball) = (Vec::new(), 0, [0.0f64; 3]);
        for frame in 0..150 {
            if hops {
                // Here, a few hundred metres off, and back by the first cell: every place kept has to follow.
                // (No further: counted from across the city a place is coarse, which is what the origin is for.)
                let to = [[X + 3000, Z - 2000], [X, Z], [0, 0], [X - 700, Z + 900]][frame % 4];
                bodies.recentre_on(Origin { x: to[0], z: to[1] });
            }
            match frame {
                5 => assert_eq!(bodies.capture_orbit([(X - 30) as f32, (ground + 2) as f32, (Z + 8) as f32], 6.0, 4), 1, "the steel is taken hold of"),
                10 => bodies.throw_ball([(X - 4) as f32, (ground + 8) as f32, (Z + 60) as f32], [0.0, 0.0, -160.0], 2, kind(BRICK, OWN)),
                20 => { bodies.ballistics_fire(crate::ballistics::Caliber::Rifle556, [(X + 20) as f32, (ground + 12) as f32, (Z + 90) as f32], [0.0, 0.0, -1.0]); }
                _ => {}
            }
            bodies.drive(car, 1.0, 0.0, 0.0, false, false);
            bodies.hang_tick(1.0 / 60.0);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if frame == 50 {
                ball = bodies.list.iter().find(|b| b.id == 5).map(|b| bodies.place_of(b)).expect("the ball is still about");
            }
            let (mut i, out) = (0, &bodies.out);
            while i < out.len() {
                let (tag, n) = (out[i], out[i + 1] as usize);
                if tag == EDIT {
                    put.extend(out[i + 8..i + 2 + n].iter().copied());
                }
                struck += (tag == STRUCK) as usize;
                i += 2 + n;
            }
        }
        let places: Vec<(u32, [f64; 3])> = bodies.list.iter().map(|b| (b.id, bodies.place_of(b))).collect();
        let pelvis = bodies.ragdolls.iter().find(|r| r.id == limp).map(|r| bodies.origin.world(r.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos)).unwrap();
        // What the last call told whoever draws is where things are in the world, as near as an `f32` of its cells is.
        let (mut i, out, mut told) = (0, &bodies.out, 0);
        while i < out.len() {
            let (tag, n) = (out[i], out[i + 1] as usize);
            let said = |k: usize| [0, 1, 2].map(|a| f32::from_bits(out[k + a]) as f64);
            if tag == MOVES {
                for k in (i + 2..i + 2 + n).step_by(8) {
                    let at = places.iter().find(|p| p.0 == out[k]).expect("a body told of is there").1;
                    assert!((0..3).all(|a| (said(k + 1)[a] - at[a]).abs() < 1e-3), "body {} is told at {:?} and is at {at:?}", out[k], said(k + 1));
                    told += 1;
                }
            } else if tag == POSE && out[i + 2] == limp {
                assert!((0..3).all(|a| (said(i + 3)[a] - pelvis[a]).abs() < 1e-3), "the ragdoll is told at {:?} and is at {pelvis:?}", said(i + 3));
                told += 1;
            }
            i += 2 + n;
        }
        assert_eq!(told, places.len() + 1, "every body and the ragdoll are told of");
        (put, struck, places, pelvis, hook, ground, ball)
    };
    // Held at the first cell; free, as the page and a world process run it; and moved about by hand.
    let (held, free, hopped) = (scene(false, false), scene(true, false), scene(false, true));
    for (a, b) in held.2.iter().zip(&free.2) {
        let apart = (0..3).map(|k| (a.1[k] - b.1[k]).powi(2)).sum::<f64>().sqrt();
        assert!(a.0 == b.0 && apart < 1.5, "body {} ends at {:?} with the origin held and body {} at {:?} with it free", a.0, a.1, b.0, b.1);
    }
    // The ball (5) bounces off the car (#335: a shot no longer lands dead) and breaks where it next comes down, on
    // a corner at six metres a second: a knock of 51 cells a second, where brick takes 48 (`FLAT` and `EDGE` do
    // not come into it, a corner's push is carried by one place). It is held to a tighter bound where it is in
    // the air between the two. A ball that stays whole and goes on bouncing is the test above.
    let apart = (0..3).map(|k| (held.6[k] - free.6[k]).powi(2)).sum::<f64>().sqrt();
    assert!(apart < 0.05, "after it struck the car the ball is at {:?} with the origin held and at {:?} with it free", held.6, free.6);
    assert!(!held.2.iter().any(|p| p.0 == 5) && !free.2.iter().any(|p| p.0 == 5), "and it has broken on the street by the end");
    assert_eq!(held.2.len(), free.2.len(), "the same bodies are left with the origin free");
    let apart = (0..3).map(|k| (held.3[k] - free.3[k]).powi(2)).sum::<f64>().sqrt();
    assert!(apart < 1.5 && free.1 > 0, "with the origin free the ragdoll's pelvis ends at {:?}, and held at {:?}; the car was struck {} times", free.3, held.3, free.1);
    // What is put into the world: the same cells, but for the few that a heap's last grains fall one way or the other.
    let cells = |put: &[u32]| put.as_chunks::<5>().0.iter().filter(|r| r[4] != 0).map(|r| (r[1] - r[0]) as i32).sum::<i32>();
    let low = |put: &[u32]| put.as_chunks::<5>().0.iter().filter(|r| r[4] != 0).map(|r| r[2] as i32).min();
    assert!(cells(&held.0) >= 8 * 4 * 6 / 2, "the block lay down as cells: {}", cells(&held.0));
    assert!((cells(&held.0) - cells(&hopped.0)).abs() <= cells(&held.0) / 10 && low(&held.0) == low(&hopped.0), "as many cells are put into the world, on the same ground: {} from {:?} and {} from {:?}", cells(&held.0), low(&held.0), cells(&hopped.0), low(&hopped.0));
    assert_eq!(low(&held.0), Some(held.5 + 1), "on the street");
    assert!(held.1 > 0 && hopped.1 > 0, "the ball struck the car: {} and {}", held.1, hopped.1);
    assert_eq!(held.2.iter().map(|p| p.0).collect::<Vec<_>>(), hopped.2.iter().map(|p| p.0).collect::<Vec<_>>(), "the same bodies are left");
    for (a, b) in held.2.iter().zip(&hopped.2) {
        let apart = (0..3).map(|k| (a.1[k] - b.1[k]).powi(2)).sum::<f64>().sqrt();
        assert!(apart < 1.5, "body {} ends at {:?} with the origin held and {:?} with it moved", a.0, a.1, b.1);
    }
    let apart = (0..3).map(|k| (held.3[k] - hopped.3[k]).powi(2)).sum::<f64>().sqrt();
    assert!(apart < 1.5, "the ragdoll's pelvis ends at {:?} and {:?}", held.3, hopped.3);
    // And each is where it should be in the world: the car went up the street, the plank still hangs from its hook.
    for run in [&held, &free, &hopped] {
        let car = run.2.iter().find(|p| p.0 == 4).expect("the car is whole").1;
        assert!(car[0] > (X - 10) as f64 + 40.0 && (car[2] - (Z + 30) as f64).abs() < 40.0, "the car drove along x: {car:?}");
        let plank = run.2.iter().find(|p| p.0 == 2).expect("the plank hangs").1;
        let from_hook = (0..3).map(|k| (plank[k] - run.4[k] as f64).powi(2)).sum::<f64>().sqrt();
        assert!(from_hook < 26.0 && plank[1] > run.5 as f64 + 30.0, "the plank hangs from its hook: {plank:?}, {from_hook} from it");
    }
}

/// Someone a car strikes is not left lying inside it (#704: a pedestrian lay across a wrecked racer's boot, half in
/// it). A ragdoll made where a car's boot is, as the page makes one at the feet of a person the car has just reached,
/// is put out of the hull and lies on the car or beside it, not in or under it.
#[test]
fn a_ragdoll_is_never_left_inside_a_car() {
    use crate::ragdoll::BoneId;
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let car = living::tests::car(&mut bodies, low);
    for _ in 0..60 { bodies.advance(1.0 / 60.0); }
    // The middle of the boot, inside its shell: local x 5 of 42 (the cabin is 10..30), y 3 of 10, z 9 of 18.
    let at = { let b = living::tests::the(&bodies, car); bodies.origin.told(add(b.pos, turn(b.rot, sub([5.0, 3.0, 9.0], b.com)))) };
    let id = bodies.ragdoll_spawn(at, 0.0);
    assert!(bodies.ragdoll_hit(id, BoneId::Chest.index() as u32, [0.0, -40.0, 30.0], 0.0));
    for _ in 0..4 * 60 { bodies.advance(1.0 / 60.0); }
    let b = living::tests::the(&bodies, car);
    let r = bodies.ragdolls.iter().find(|r| r.id == id).unwrap();
    assert_eq!(r.ragdoll.bones.iter().filter(|bone| b.holds_place(bone.pos)).count(), 0, "4 s on, no bone of the ragdoll is inside the car");
    let lying = r.ragdoll.bones[BoneId::Pelvis.index()].pos;
    assert!(lying[1] >= b.pos[1] - 6.0, "it lies on the street or the car, not under it: pelvis {lying:?}, car {:?}", b.pos);
}

/// One at rest on a car's roof wakes when what is under it changes, and is not held up where the car was (#704): the
/// car drives off, a race puts it back on the course (a place at rest, no speed to see), or it is taken away.
#[test]
fn a_ragdoll_on_a_car_that_goes_wakes() {
    use crate::ragdoll::BoneId;
    for how in ["drives off", "is put elsewhere", "is taken away"] {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let car = living::tests::car(&mut bodies, low);
        for _ in 0..60 { bodies.advance(1.0 / 60.0); }
        let at = { let b = living::tests::the(&bodies, car); bodies.origin.told(add(b.pos, turn(b.rot, sub([20.0, 10.5, 9.0], b.com)))) };
        let id = bodies.ragdoll_spawn(at, 0.0);
        assert!(bodies.ragdoll_hit(id, BoneId::Chest.index() as u32, [0.0, -3000.0, 0.0], 0.0));
        let pelvis = |bodies: &Bodies| bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll.bones[BoneId::Pelvis.index()].pos;
        let mut rested = false;
        for _ in 0..30 * 60 {
            bodies.advance(1.0 / 60.0);
            if bodies.ragdolls.iter().find(|r| r.id == id).unwrap().resting() { rested = true; break }
        }
        let middle = living::tests::the(&bodies, car).pos[1];
        assert!(rested && pelvis(&bodies)[1] > middle, "{how}: it came to rest on the car: rested {rested}, pelvis {:?}, car middle at {middle}", pelvis(&bodies));
        for _ in 0..10 { bodies.advance(1.0 / 60.0); }
        match how {
            "drives off" => { assert!(bodies.kick(car, [250.0, 0.0, 0.0])) }
            "is put elsewhere" => { let b = living::tests::the(&bodies, car); let (p, r) = (bodies.origin.told(add(b.pos, [300.0, 0.0, 0.0])), b.rot); assert!(bodies.place(car, p, r)) }
            _ => { let i = bodies.list.iter().position(|b| b.id == car).unwrap(); bodies.take_out(i, true); }
        }
        for _ in 0..2 * 60 { bodies.advance(1.0 / 60.0); }
        assert!(pelvis(&bodies)[1] < middle - 2.0, "{how}: the car went from under it and it fell: pelvis {:?}, car middle was at {middle}", pelvis(&bodies));
    }
}

/// What became of somebody a car ran down, read at the middle of their mass.
struct RunDown {
    /// The highest it got over the road under it, above what it stood at (cells).
    high: f32,
    /// The quickest it went (cells a second).
    fastest: f32,
    /// The furthest behind the car's nose three or more bones were in it, as a share of its length: driven through, they
    /// come out at its tail.
    deep: f32,
    /// The most the hips' upward speed grew in a thirtieth of a second once the blow was over (cells a second), and when.
    kicked: f32,
    when: f32,
}

/// How the middle of somebody's mass goes once a car has run them down, struck as the page strikes them (55 kg at the
/// car's speed, 6 m/s at most, a little up), with its driver's foot still down or nobody in it, on a road that climbs by
/// `grade`.
fn run_down(speed: f32, ahead: f32, aside: f32, driven: bool, grade: f32) -> RunDown {
    run_down_by("car", speed, ahead, aside, driven, grade, 0)
}

/// The same with one of the fleet's cars, between kerbs `kerb` cells high a little wider than it.
fn run_down_by(name: &str, speed: f32, ahead: f32, aside: f32, driven: bool, grade: f32, kerb: i32) -> RunDown {
    use crate::ragdoll::BoneId;
    let mut bodies = Bodies::new();
    let make = |bodies: &mut Bodies, low: [i32; 3]| if name == "car" { living::tests::car(bodies, low) } else { living::tests::fleet(bodies, name, low) };
    let car = if grade == 0.0 {
        let low = living::tests::level(&mut bodies);
        make(&mut bodies, low)
    } else {
        landings::hill(&mut bodies, -grade, 0);
        if kerb > 0 {
            let mut runs = Vec::new();
            for x in 1060..1900 {
                let top = landings::top_at(&mut bodies, x, 4500) + 1;
                for y in top..top + kerb {
                    for z in (4460..4486).chain(4513..4540) { runs.push(Run { x0: x, x1: x + 1, y, z, kind: kind(ASPHALT, OWN) }); }
                }
            }
            runs.sort_by_key(|r: &Run| (r.y, r.z, r.x0));
            bodies.ground.push(Edit::Runs(runs), false, None);
        }
        let top = landings::top_at(&mut bodies, 1110, 4500);
        let car = make(&mut bodies, [1090, top + 6, 4490]);
        bodies.list.iter_mut().find(|b| b.id == car).unwrap().rot = living::surface::about(2, grade.atan());
        car
    };
    for _ in 0..30 { bodies.advance(1.0 / 60.0); }
    let up = 1.0 / (1.0 + grade * grade).sqrt();
    bodies.kick(car, [speed * up, speed * up * grade, 0.0]);
    bodies.advance(1.0 / 60.0);
    let at = { let b = living::tests::the(&bodies, car); bodies.origin.told(add(b.pos, turn(b.rot, sub([ahead, 0.0, aside], b.com)))) };
    let feet = landings::top_at(&mut bodies, at[0].floor() as i32, at[2].floor() as i32) as f32 + 1.0;
    let id = bodies.ragdoll_spawn([at[0], feet, at[2]], std::f32::consts::PI * 0.5);
    let push = 55.0 * speed.min(60.0);
    assert!(bodies.ragdoll_hit(id, BoneId::Pelvis.index() as u32, [push, push * 0.15, 0.0], 0.0));
    let middle = |bodies: &mut Bodies| {
        let r = &bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll;
        let m: f32 = r.bones.iter().map(|b| b.mass).sum();
        let mean = |of: fn(&crate::ragdoll::BoneState) -> V| r.bones.iter().fold([0.0f32; 3], |s, b| add(s, scale(of(b), b.mass / m)));
        let (at, v) = (bodies.origin.told(mean(|b| b.pos)), mean(|b| b.vel));
        (at[1] - landings::top_at(bodies, at[0].floor() as i32, at[2].floor() as i32) as f32, v)
    };
    let (stood, _) = middle(&mut bodies);
    let mut was = [0.0f32; 2];
    let mut told = RunDown { high: 0.0, fastest: 0.0, deep: 0.0, kicked: 0.0, when: 0.0 };
    for frame in 0..4 * 60 {
        if driven { bodies.drive(car, 1.0, 0.0, 0.0, false, false); }
        bodies.advance(1.0 / 60.0);
        let (y, v) = middle(&mut bodies);
        assert!(bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll.is_finite(), "{name} at {speed} cells/s, {ahead}, {aside}: lost after {frame} frames");
        told.high = told.high.max(y - stood);
        told.fastest = told.fastest.max(dot(v, v).sqrt());
        let hips = bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll.bones[BoneId::Pelvis.index()].vel[1];
        // (From falling to lying still is no kick.)
        if frame >= 18 && hips - was[0].max(0.0) > told.kicked {
            (told.kicked, told.when) = (hips - was[0].max(0.0), frame as f32 / 60.0);
        }
        was = [was[1], hips];
        let b = living::tests::the(&bodies, car);
        let r = &bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll;
        let inside: Vec<_> = r.bones.iter().filter(|bone| b.holds_place(bone.pos)).collect();
        if inside.len() > 2 {
            let at = inside.iter().map(|bone| back(b.rot, sub(bone.pos, b.pos))[0] + b.com[0]).sum::<f32>() / inside.len() as f32;
            told.deep = told.deep.max(1.0 - at / b.size[0] as f32);
        }
    }
    told
}

/// Somebody run down at 50 km/h from 45 places by each car of the fleet, on the level and up hills, with its driver's
/// foot down and with nobody in it: how high they go, and how hard they are kicked up as they come out from under it.
/// What a change to the contacts does to all of them. `cargo test run_down_by_the_fleet -- --ignored --nocapture`.
#[test]
#[ignore]
fn run_down_by_the_fleet() {
    let told = |name: &str, grade: f32, driven: bool| {
        let mut all = Vec::new();
        for ahead in [44.0f32, 42.0, 40.0, 37.0, 34.0] {
            for aside in [3.0f32, 5.0, 6.0, 7.0, 9.0, 11.0, 12.0, 13.0, 15.0] {
                all.push((run_down_by(name, 50.0 / 0.36, ahead, aside, driven, grade, 0), format!("at {ahead}, {aside}")));
            }
        }
        let over = |of: fn(&RunDown) -> f32, most: f32| all.iter().filter(|(a, _)| of(a) > most).count();
        let mean = |of: fn(&RunDown) -> f32| all.iter().map(|(a, _)| of(a)).sum::<f32>() / all.len() as f32;
        let mut out = format!("{name}, grade {grade}{}: up {:.1} on average, over 13 in {}, over 25 in {}; kicked {:.0} on average, over 60 in {}, over 100 in {}; in it over 0.6 of its length behind its nose in {}\n",
            if driven { ", driven" } else { "" }, mean(|a| a.high), over(|a| a.high, 13.0), over(|a| a.high, 25.0), mean(|a| a.kicked), over(|a| a.kicked, 60.0), over(|a| a.kicked, 100.0), over(|a| a.deep, 0.6));
        for by in [|a: &RunDown| a.high, |a: &RunDown| a.kicked] {
            let (a, what) = all.iter().max_by(|a, b| by(&a.0).total_cmp(&by(&b.0))).unwrap();
            out += &format!("    up {:.1}, {:.0} cells/s at most, {:.2} deep, kicked {:.0} at {:.2} s: {what}\n", a.high, a.fastest, a.deep, a.kicked, a.when);
        }
        out
    };
    std::thread::scope(|on| {
        let told = &told;
        let runs: Vec<_> = ["car", "prius", "k3", "patrol"].into_iter().map(|name| on.spawn(move || {
            [0.0f32, 0.13, 0.2].into_iter().flat_map(|grade| [true, false].map(|driven| told(name, grade, driven))).collect::<String>()
        })).collect();
        for run in runs { print!("{}", run.join().unwrap()); }
    });
}

/// Somebody run down goes onto the bonnet or is thrown on ahead at about the car's speed, and not over the roofs
/// (#1405: at 50 km/h one went up 21.6 m at twice the car's speed, as being put out of the hull was taken for speed).
/// Their middle may go as high as it would lie on the car's roof and half a metre over that. Nor does it drive through
/// them: a limb caught under the bumper as it pushes them along is as much of them as stays in it.
#[test]
fn somebody_run_down_is_not_thrown_over_the_roofs() {
    let mut worst = (0.0f32, 0.0f32, 0.0f32);
    for driven in [false, true] {
        for kmh in [20.0f32, 35.0, 50.0, 80.0] {
            let speed = kmh / 0.36;
            // As the page finds them: touching the bumper, or up to a frame's travel inside it, in the middle or at a corner.
            for ahead in [44.0f32, 42.0, 40.0, 37.0, 34.0] {
                for aside in [9.0f32, 4.0, 15.0] {
                    let RunDown { high, fastest, deep, .. } = run_down(speed, ahead, aside, driven, 0.0);
                    let what = format!("{kmh} km/h at {ahead}, {aside}{}", if driven { ", driven" } else { "" });
                    assert!(high < 13.0, "{what}: their middle went up {high:.1} cells");
                    assert!(driven || fastest < speed * 1.3, "{what}: they left at {fastest:.0} cells/s, {:.2} of the car's", fastest / speed);
                    assert!(fastest > speed * 0.5, "{what}: they were struck, {fastest:.0} cells/s");
                    assert!(deep < 0.6, "{what}: driven through, {deep:.2} of the car's length behind its nose");
                    worst = (worst.0.max(high), worst.1.max(if driven { 0.0 } else { fastest / speed }), worst.2.max(deep));
                }
            }
        }
    }
    println!("run down at 20 to 80 km/h: up {:.1} cells at most, {:.2} of the car's speed, in it {:.2} of its length behind its nose at most", worst.0, worst.1, worst.2);
}

/// The same with the fleet's own cars, up a hill: their slanted glass throws somebody further up than the plain car's
/// does, and coming out from under one they are pressed into the road (#1405: one was kicked up at 164 cells/s there).
/// Off glass at 45 degrees a car at 50 km/h gives half its speed upwards, which is worth 25 cells: a few may tumble
/// higher, but being put out of the car or the road gives them no speed, and none goes up as high as a house of two floors.
///
/// They are struck at every cell across the front, and what a few may do is held to a share. No two falls are alike: of
/// 3,087 such strikes 265 went over 25 cells, and 266 after a change to how far the legs open, which took the count at the
/// 60 places struck here before from 9 to 12. A limb stays deep under the bumper in some 3 of 1,000.
#[test]
fn nobody_is_kicked_up_by_the_fleet_on_a_hill() {
    let speed = 50.0 / 0.36;
    let all: Vec<_> = std::thread::scope(|on| {
        let runs: Vec<_> = ["prius", "k3", "patrol"].into_iter().flat_map(|name| [44.0f32, 42.0, 40.0, 37.0, 34.0].map(|ahead| on.spawn(move || {
            (3..=15).map(|aside| (format!("{name} at {ahead}, {aside}"), run_down_by(name, speed, ahead, aside as f32, true, 0.2, 0))).collect::<Vec<_>>()
        }))).collect();
        runs.into_iter().flat_map(|run| run.join().unwrap()).collect()
    });
    let over = |of: fn(&RunDown) -> f32, most: f32| all.iter().filter(|(_, r)| of(r) > most).map(|(what, r)| format!("{what}: {:.2}", of(r))).collect::<Vec<_>>();
    let (high, deep) = (over(|r| r.high, 25.0), over(|r| r.deep, 0.6));
    let most = |of: fn(&RunDown) -> f32| all.iter().fold(0.0f32, |m, (_, r)| m.max(of(r)));
    println!("{} run down on a hill: {} over 25 cells up and {:.0} at most, kicked {:.0} cells/s at most, {} in it over 0.6 of its length behind its nose and {:.2} at most, the slowest at {:.0} cells/s", all.len(), high.len(), most(|r| r.high), most(|r| r.kicked), deep.len(), most(|r| r.deep), all.iter().fold(f32::MAX, |m, (_, r)| m.min(r.fastest)));
    for (what, r) in &all {
        assert!(r.kicked < 100.0, "{what}: kicked up at {:.0} cells/s after {:.2} s", r.kicked, r.when);
        assert!(r.high < 60.0, "{what}: their middle went up {:.1} cells", r.high);
        assert!(r.deep < 1.0, "{what}: driven through, {:.2} of the car's length behind its nose", r.deep);
        assert!(r.fastest > speed * 0.5, "{what}: they were struck, {:.0} cells/s", r.fastest);
    }
    assert!(high.len() * 6 <= all.len(), "{} of {} went over 25 cells up: {high:?}", high.len(), all.len());
    assert!(deep.len() * 50 <= all.len(), "{} of {} were deep in the car: {deep:?}", deep.len(), all.len());
}

/// Somebody between a car and a wall one cell thick is pinned there or goes up over the bonnet: the car neither puts
/// them out of itself through the wall nor presses them through it. A foot and a shin may be caught in so thin a wall
/// and come out behind it; the rest of them stays in front. (Their whole body went through before #1405.)
#[test]
fn nobody_is_pushed_through_a_thin_wall() {
    use crate::ragdoll::BoneId;
    for kmh in [12.0f32, 30.0] {
        for aside in [4.0f32, 9.0, 15.0] {
            let mut bodies = Bodies::new();
            let low = living::tests::level(&mut bodies);
            let car = living::tests::car(&mut bodies, low);
            for _ in 0..30 { bodies.advance(1.0 / 60.0); }
            let (nose, middle, half) = { let b = living::tests::the(&bodies, car); let at = bodies.origin.told(b.pos); (at[0] - b.com[0] + b.size[0] as f32, at[2] - b.com[2] + aside, b.size[2]) };
            // They stand 3 cells in front of it, with the wall 3 cells behind them.
            let wall = nose.floor() as i32 + 6;
            let (z0, z1) = (low[2] - 12, low[2] + half as i32 + 12);
            bodies.ground.push(Edit::Runs((2400..2440).flat_map(|y| (z0..z1).map(move |z| Run { x0: wall, x1: wall + 1, y, z, kind: kind(ASPHALT, OWN) })).collect()), false, None);
            let id = bodies.ragdoll_spawn([nose + 3.0, 2400.0, middle], std::f32::consts::PI * 0.5);
            assert!(bodies.ragdoll_hit(id, BoneId::Pelvis.index() as u32, [500.0, 60.0, 0.0], 0.0));
            bodies.kick(car, [kmh / 0.36, 0.0, 0.0]);
            for frame in 0..90 {
                bodies.drive(car, 1.0, 0.0, 0.0, false, false);
                bodies.advance(1.0 / 60.0);
                let stands = bodies.ground.solid(wall, 2410, middle.floor() as i32);
                let r = &bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll;
                assert!(r.is_finite());
                let beyond = r.bones.iter().map(|b| bodies.origin.told(b.pos)).filter(|at| at[0] > wall as f32 + 1.0 && at[1] < 2440.0).count();
                assert!(!stands || beyond <= 2, "{kmh} km/h at {aside}: {beyond} bones are beyond the wall after {frame} frames");
            }
        }
    }
}

/// A car's step may leave its nose in a wall, so that a cell is the car's and the wall's at once. The wall has it:
/// somebody the car holds there is not let out on the wall's far side, however fast the car goes that way.
#[test]
fn nobody_leaves_a_car_through_the_wall_its_nose_is_in() {
    for (deep, kmh) in [(1.5f32, 0.0f32), (1.5, 50.0), (2.5, 50.0)] {
        for aside in [6.0f32, 9.0, 12.0] {
            let mut bodies = Bodies::new();
            let low = living::tests::level(&mut bodies);
            let car = living::tests::car(&mut bodies, low);
            for _ in 0..30 { bodies.advance(1.0 / 60.0); }
            let (nose, middle, half) = { let b = living::tests::the(&bodies, car); let at = bodies.origin.told(b.pos); (at[0] - b.com[0] + b.size[0] as f32, at[2] - b.com[2] + aside, b.size[2]) };
            // The wall, a cell thick, is in the last cells of the car's nose.
            let wall = nose.floor() as i32 - 1;
            let (z0, z1) = (low[2] - 12, low[2] + half as i32 + 12);
            bodies.ground.push(Edit::Runs((2400..2440).flat_map(|y| (z0..z1).map(move |z| Run { x0: wall, x1: wall + 1, y, z, kind: kind(ASPHALT, OWN) })).collect()), false, None);
            let id = bodies.ragdoll_spawn([wall as f32 + 1.0 - deep, 2400.0, middle], std::f32::consts::PI * 0.5);
            assert!(bodies.ragdoll_hit(id, crate::ragdoll::BoneId::Pelvis.index() as u32, [1.0, 0.0, 0.0], 0.0));
            bodies.kick(car, [kmh / 0.36, 0.0, 0.0]);
            for frame in 0..30 {
                bodies.advance(1.0 / 60.0);
                let r = &bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll;
                assert!(r.is_finite());
                let beyond = r.bones.iter().map(|b| bodies.origin.told(b.pos)).filter(|at| at[0] > wall as f32 + 1.0 && at[1] < 2440.0).count();
                assert!(!bodies.ground.solid(wall, 2410, middle.floor() as i32) || beyond <= 2, "{deep} cells in at {kmh} km/h, {aside} aside: {beyond} bones are beyond the wall after {frame} frames");
            }
        }
    }
}

/// A car that runs someone down at speed throws them, and leaves none of them inside it and none flying off at a
/// speed no blow gave (#704): the person is made inside the hull of a car at 200 cells a second (72 km/h).
#[test]
fn a_car_at_speed_through_a_ragdoll_throws_it_sanely() {
    use crate::ragdoll::BoneId;
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let car = living::tests::car(&mut bodies, low);
    for _ in 0..30 { bodies.advance(1.0 / 60.0); }
    bodies.kick(car, [200.0, 0.0, 0.0]);
    bodies.advance(1.0 / 60.0);
    let at = { let b = living::tests::the(&bodies, car); bodies.origin.told(add(b.pos, turn(b.rot, sub([38.0, 1.0, 9.0], b.com)))) };
    let id = bodies.ragdoll_spawn(at, 0.0);
    assert!(bodies.ragdoll_hit(id, BoneId::Pelvis.index() as u32, [14000.0, 4000.0, 0.0], 0.0));
    let mut fastest = 0.0f32;
    for frame in 0..3 * 60 {
        bodies.advance(1.0 / 60.0);
        let r = bodies.ragdolls.iter().find(|r| r.id == id).unwrap();
        assert!(r.ragdoll.is_finite(), "frame {frame}: the ragdoll stays finite");
        for bone in &r.ragdoll.bones { fastest = fastest.max(dot(bone.vel, bone.vel).sqrt()) }
    }
    let b = living::tests::the(&bodies, car);
    let r = bodies.ragdolls.iter().find(|r| r.id == id).unwrap();
    assert_eq!(r.ragdoll.bones.iter().filter(|bone| b.holds_place(bone.pos)).count(), 0, "no bone is left inside the car");
    assert!(fastest < 900.0, "no bone is flung faster than 90 m/s by being put out of the hull: {fastest}");
}

/// Mid-speed (70 km/h, inside the former 63-108 km/h thick-wall blind spot) head-on impact into a thick concrete
/// wall must use swept speculative CCD so the nose never buries > 0.5 cells past the wall face on arrival, while
/// still pitching the nose cleanly into the front springs via `WALL_PUSHES_FRONT`.
#[test]
fn mid_speed_thick_wall_ccd_limits_penetration_and_pitches_nose() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
    assert!(bodies.keep(id, true));
    let nose_x = {
        let b = living::tests::the(&bodies, id);
        bodies.origin.told(b.pos)[0] - b.com[0] + b.size[0] as f32
    };
    let wall_x = nose_x.ceil() as i32 + 25;
    let runs: Vec<Run> = (2400..2450)
        .flat_map(|y| {
            (low[2] - 24..low[2] + 44)
                .map(move |z| Run { x0: wall_x, x1: wall_x + 16, y, z, kind: kind(CONCRETE, OWN) })
        })
        .collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    {
        // Offset sub-cell start by +0.6 cells so base discrete arrival buries > 1.0 cell into the wall.
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.pos[0] += 0.6;
        b.vel = [70.0 / 0.36, 0.0, 0.0];
        b.rouse();
    }
    let mut max_pen = 0.0f32;
    let mut max_pitch_down_deg = 0.0f32;
    let mut max_front_press = 0.0f32;
    let mut max_tipped = 0.0f32;
    let mut struck = false;
    for _ in 0..60 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        struck |= has_record(&bodies.out, STRUCK, id);
        let b = living::tests::the(&bodies, id);
        for &pt in &b.points {
            let w = bodies.origin.told(add(b.pos, turn(b.rot, pt)));
            max_pen = max_pen.max(w[0] - wall_x as f32);
        }
        let fwd = turn(b.rot, [1.0, 0.0, 0.0]);
        max_pitch_down_deg = max_pitch_down_deg.max((-fwd[1]).clamp(-1.0, 1.0).asin().to_degrees());
        max_tipped = max_tipped.max(living::tests::tipped(b));
        if let Some(live) = b.live.as_ref() {
            for f in live.feet.iter().filter(|f| f.steers) {
                max_front_press = max_front_press.max(f.pressed / f.reach.max(1e-3));
            }
        }
    }
    assert!(struck, "head-on thick-wall impact must emit STRUCK");
    assert!(max_pen <= 0.5, "swept thick-wall CCD must prevent discrete penetration pop (max_pen={max_pen:.2} cells)");
    assert!(max_pitch_down_deg >= 2.0, "frontal wall hit must visibly pitch nose into front springs (got {max_pitch_down_deg:.2} deg)");
    assert!(max_front_press > 0.55, "frontal wall hit must compress front springs past static sag 0.4 (got {max_front_press:.2})");
    assert!(max_tipped < 15.0, "frontal wall hit must not roll/flip the car (got {max_tipped:.1} deg)");
}

/// Square head-on wall hits at 70-180 km/h on raked-nose sports cars and pickups must keep nose-down pitch
/// bounded (no high-speed endo or swept-only arrival tip), and `struck_at` must never shift unraised touches
/// underground.
#[test]
fn high_speed_frontal_wall_pitch_is_bounded_and_struck_height_is_exact() {
    for car_name in ["raked", "pickup"] {
        for kmh in [70.0f32, 110.0, 140.0, 180.0] {
            let mut bodies = Bodies::new();
            let low = living::tests::level(&mut bodies);
            let (id, _, _) = pileup::page_car(&mut bodies, car_name, low);
            living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
            assert!(bodies.keep(id, true));
            let nose_x = {
                let b = living::tests::the(&bodies, id);
                bodies.origin.told(b.pos)[0] - b.com[0] + b.size[0] as f32
            };
            let wall_x = nose_x.ceil() as i32 + 28;
            let runs: Vec<Run> = (2400..2460)
                .flat_map(|y| {
                    (low[2] - 24..low[2] + 44)
                        .map(move |z| Run { x0: wall_x, x1: wall_x + 20, y, z, kind: kind(CONCRETE, OWN) })
                })
                .collect();
            bodies.ground.push(Edit::Runs(runs), false, None);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.vel = [kmh / 0.36, 0.0, 0.0];
                b.rouse();
            }
            let mut max_pitch_deg = 0.0f32;
            let mut min_struck_y = f32::MAX;
            for _ in 0..45 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                for s in super::contacts::records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id) {
                    min_struck_y = min_struck_y.min(f32::from_bits(s[3]));
                }
                let b = living::tests::the(&bodies, id);
                let fwd = turn(b.rot, [1.0, 0.0, 0.0]);
                max_pitch_deg = max_pitch_deg.max((-fwd[1]).clamp(-1.0, 1.0).asin().to_degrees());
            }
            assert!(
                max_pitch_deg < 10.0,
                "{car_name} at {kmh} km/h head-on pitched too far ({max_pitch_deg:.1} deg)"
            );
            assert!(
                min_struck_y >= 2399.0,
                "{car_name} at {kmh} km/h reported STRUCK underground (min_struck_y={min_struck_y:.2})"
            );
        }
    }
}

/// Broadside impacts into a flat concrete wall at 80-100 km/h across sub-cell start offsets must stay on
/// balanced discrete `meet_whole` (not nose-only thick-wall sweeps) and never roll the car over.
#[test]
fn broadside_wall_impacts_do_not_roll_over() {
    let s = std::f32::consts::FRAC_1_SQRT_2;
    let sideways_rot = [0.0, s, 0.0, s];
    for kmh in [80.0f32, 90.0, 100.0] {
        for frac in [0.0f32, 0.25, 0.5, 0.75] {
            let mut bodies = Bodies::new();
            let low = living::tests::level(&mut bodies);
            let (id, _, _) = pileup::page_car(&mut bodies, "raked", low);
            living::tests::run(&mut bodies, 0.4, id, [0.0; 3]);
            assert!(bodies.keep(id, true));
            let pos = living::tests::spot(&bodies, id);
            assert!(bodies.place(id, [pos[0] + frac, pos[1], pos[2]], sideways_rot));
            living::tests::run(&mut bodies, 0.2, id, [0.0; 3]);
            let flank_x = {
                let b = living::tests::the(&bodies, id);
                let at = bodies.origin.told(b.pos);
                let half_w = b.size[2] as f32 * 0.5;
                at[0] + half_w
            };
            let wall_x = flank_x.ceil() as i32 + 16;
            let runs: Vec<Run> = (2400..2460)
                .flat_map(|y| {
                    (low[2] - 40..low[2] + 60)
                        .map(move |z| Run { x0: wall_x, x1: wall_x + 20, y, z, kind: kind(CONCRETE, OWN) })
                })
                .collect();
            bodies.ground.push(Edit::Runs(runs), false, None);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.vel = [kmh / 0.36, 0.0, 0.0];
                b.rouse();
            }
            let mut max_tilt_deg = 0.0f32;
            for _ in 0..60 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                let b = living::tests::the(&bodies, id);
                let up = turn(b.rot, [0.0, 1.0, 0.0]);
                max_tilt_deg = max_tilt_deg.max(up[1].clamp(-1.0, 1.0).acos().to_degrees());
            }
            assert!(
                max_tilt_deg < 30.0,
                "broadside wall hit at {kmh} km/h (frac={frac}) must not roll raked car (max_tilt={max_tilt_deg:.1} deg)"
            );
        }
    }
}

/// Overturned cars sliding on their roof must keep full 0.24 friction at both low and high speeds (never
/// inheriting either the upright underbody taper or the wall-scrape taper), while an upright high-speed
/// parallel wall scrape tapers friction down cleanly.
#[test]
fn overturned_car_keeps_roof_friction_while_fast_wall_scrape_tapers() {
    // Part A: Upside-down car sliding on its roof at 60 km/h (< 700 cells) and 120 km/h (< 2550 cells)
    // keeps full 0.24 drag (high-speed wall-scrape leak pushes 120 km/h past 3300 cells).
    for (kmh, max_slide, secs) in [(60.0f32, 700.0f32, 12usize), (120.0, 2550.0, 18)] {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let pos = living::tests::spot(&bodies, id);
        assert!(bodies.place(id, [pos[0], low[1] as f32 + 5.5, pos[2]], [1.0, 0.0, 0.0, 0.0]));
        living::tests::run(&mut bodies, 0.4, id, [0.0; 3]);
        let start_x = living::tests::spot(&bodies, id)[0];
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.vel = [kmh / 0.36, 0.0, 0.0];
            b.rouse();
        }
        for _ in 0..60 * secs {
            bodies.advance(1.0 / 60.0);
        }
        let end_b = living::tests::the(&bodies, id);
        let slid = living::tests::spot(&bodies, id)[0] - start_x;
        assert!(
            end_b.vel[0].abs() < 2.0 && slid < max_slide,
            "overturned car at {kmh} km/h must keep full 0.24 roof friction (slid={slid:.1} cells, max={max_slide:.0}, vx={:.1})",
            end_b.vel[0]
        );
    }

    // Part B: Upright car scraping along a flat concrete wall at 115 km/h (319 cells/s) keeps more forward
    // momentum than flat 0.24 friction would allow (proves the quadratic speed taper is active).
    {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        living::tests::run(&mut bodies, 0.4, id, [0.0; 3]);
        assert!(bodies.keep(id, true));
        let z_wall = low[2] + 19;
        let wall: Vec<Run> = (2400..2436)
            .map(|y| Run { x0: low[0] - 20, x1: low[0] + 900, y, z: z_wall, kind: kind(CONCRETE, OWN) })
            .collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.vel = [310.0, 0.0, 80.0];
            b.rouse();
        }
        for _ in 0..18 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let vx = living::tests::the(&bodies, id).vel[0];
        // At 310 cells/s with 80 cells/s into the wall, flat 0.24 friction scrubs down to ~265.1 cells/s after
        // 0.3 s while the tapered kinetic scrape stays ~273.2 cells/s (a modest ~0.5-2 km/h gain after 1 s).
        assert!(vx > 270.0, "high-speed parallel wall scrape must glide with reduced kinetic friction (vx={vx:.2})");
    }
}

/// Drifting/spinning into trivial low-mass wooden debris must NEVER arm `impact_slip_loss` (contact-imparted
/// `delta_yaw` must be used rather than total pre-existing drift spin).
#[test]
fn drifting_into_light_debris_never_arms_impact_slip_loss() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
    assert!(bodies.keep(id, true));
    let (mid_x, flank_z) = {
        let b = living::tests::the(&bodies, id);
        let at = bodies.origin.told(b.pos);
        (at[0].round() as i32, (at[2] - b.com[2] + b.size[2] as f32).ceil() as i32)
    };
    let crate_id = bodies.spawn(block([2, 2, 2], kind(WOOD, OWN)), [2, 2, 2], [mid_x, low[1], flank_z + 3], false);
    assert!(crate_id > 0);
    {
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.vel = [0.0, 0.0, 120.0];
        b.spin = [0.0, 2.5, 0.0];
        b.rouse();
    }
    let mut peak_loss = 0.0f32;
    for _ in 0..30 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if let Some(veh) = living::tests::the(&bodies, id).live.as_ref().and_then(|l| l.vehicle()) {
            peak_loss = peak_loss.max(veh.impact_slip_loss);
        }
    }
    assert_eq!(peak_loss, 0.0, "drifting into trivial wooden crate must never arm impact_slip_loss (got {peak_loss:.3})");
}

/// `meet_body_speculative` must cap the vehicle OBB to `local_top_y` under the walker's predicted XZ footprint
/// so walkers dropping onto or hovering above a bonnet never collide with empty roof-height air.
#[test]
fn swept_walker_above_bonnet_is_not_hit_by_roof_air() {
    // Part A: Walker hovering above bonnet height at the bumper plane is not hit by a 90 km/h car.
    {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let car_id = living::tests::car(&mut bodies, low);
        living::tests::run(&mut bodies, 0.5, car_id, [0.0; 3]);
        let (nose_x, bonnet_top_y, car_z) = {
            let b = living::tests::the(&bodies, car_id);
            let at = bodies.origin.told(b.pos);
            // `living::tests::car` bonnet ends at local y=6 (roof at y=10).
            ((at[0] - b.com[0] + b.size[0] as f32).ceil() as i32, (at[1] - b.com[1] + 6.0).ceil() as i32, at[2].round() as i32)
        };
        let walker_id = living::tests::person(&mut bodies, [nose_x + 3, bonnet_top_y + 2, car_z - 1], 45.0);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == car_id).unwrap();
            b.vel = [90.0 / 0.36, 0.0, 0.0];
            b.rouse();
        }
        // Step 2 frames (0.033 s, ~8 cells travel — bumper passes beneath walker, windshield hasn't reached yet).
        let mut max_vx = 0.0f32;
        for _ in 0..2 {
            bodies.advance(1.0 / 60.0);
            if let Some(w) = bodies.list.iter().find(|b| b.id == walker_id) {
                max_vx = max_vx.max(w.vel[0].abs());
            }
        }
        assert!(
            max_vx < 5.0,
            "walker hovering above bonnet height must not be thrown by empty roof-height air at bumper plane (max_vx={max_vx:.1})"
        );
    }

    // Part B: Walker falling fast onto a parked car's bonnet falls through roof-height air down to the bonnet.
    {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let car_id = living::tests::car(&mut bodies, low);
        living::tests::run(&mut bodies, 0.5, car_id, [0.0; 3]);
        let (bonnet_x, roof_top_y, car_z) = {
            let b = living::tests::the(&bodies, car_id);
            let at = bodies.origin.told(b.pos);
            ((at[0] - b.com[0] + 36.0).round() as i32, (at[1] - b.com[1] + 10.0).ceil() as i32, at[2].round() as i32)
        };
        let walker_id = living::tests::person(&mut bodies, [bonnet_x, roof_top_y + 1, car_z - 1], 45.0);
        {
            let w = bodies.list.iter_mut().find(|b| b.id == walker_id).unwrap();
            w.vel = [0.0, -104.0, 0.0];
            w.rouse();
        }
        bodies.advance(1.0 / 60.0);
        let w = bodies.list.iter().find(|b| b.id == walker_id).unwrap();
        assert!(
            w.vel[1] < -20.0,
            "walker dropping onto bonnet must not stop dead at roof height (vy={:.1})",
            w.vel[1]
        );
    }
}

/// High-speed car (~140 km/h) approaching a thin felled post lying square across its path must strike it
/// on the very arrival substep via `hull::meet_post_speculative` in BOTH body-orderings (`veh_is_first = true`
/// and `false`), before discrete overlap, and emit balanced contacts across tied points without wild yaw.
#[test]
fn fast_car_swept_toi_hits_felled_post_in_both_orders() {
    for post_first in [false, true] {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        // Spawn a real felled 1x14x1 steel post (`live = None`, `persist_sleep = true` so `is_big` holds and
        // `post_first` flips `veh_is_first`), then lay it across the lane (rotated 90° around X so its shaft runs along Z).
        let spawn_post = |bodies: &mut Bodies| -> u32 {
            let post_low = [low[0] + 54, low[1] + 2, low[2] + 2];
            let id = bodies.next;
            bodies.next += 1;
            let mut body = Body::new(id, block([1, 14, 1], kind(crate::kinds::STEEL, OWN)), [1, 14, 1], post_low)
                .seat(bodies.origin);
            body.weigh_felled(post_low, 16.0, None);
            body.persist_sleep = true;
            bodies.list.push(body);
            bodies.broadphase_stale = true;
            id
        };
        let (car_id, post_id) = if post_first {
            let p_id = spawn_post(&mut bodies);
            let c_id = living::tests::car(&mut bodies, low);
            (c_id, p_id)
        } else {
            let c_id = living::tests::car(&mut bodies, low);
            let p_id = spawn_post(&mut bodies);
            (c_id, p_id)
        };
        living::tests::run(&mut bodies, 0.25, car_id, [0.0; 3]);
        // Quarter turn around X lays local +Y along world +Z, square across the bumper.
        let s = std::f32::consts::FRAC_1_SQRT_2;
        let flat_rot = [s, 0.0, 0.0, s];
        {
            let car = living::tests::the(&bodies, car_id);
            let at = bodies.origin.told(car.pos);
            let nose_x = at[0] - car.com[0] + car.size[0] as f32;
            // Place 2.0 cells ahead of the nose: zero discrete overlap now, but 140 km/h moves 3.24 cells in one 120 Hz step.
            assert!(bodies.set_pose(post_id, [nose_x + 2.0, at[1], at[2]], flat_rot, [0.0; 3], [0.0; 3]));
        }
        {
            let b = bodies.list.iter_mut().find(|b| b.id == car_id).unwrap();
            b.vel = [140.0 / 0.36, 0.0, 0.0];
            b.rouse();
        }
        // Single 120 Hz substep: discrete `meet_post` sees 0 overlap; only `meet_post_speculative` catches it.
        bodies.out.clear();
        bodies.advance(1.0 / 120.0);
        let p = bodies.list.iter().find(|b| b.id == post_id).unwrap();
        assert!(
            p.vel[0] > 40.0,
            "140 km/h car must strike felled post on the arrival substep via swept TOI (post_first={post_first}, post_vx={:.1})",
            p.vel[0]
        );
        assert!(
            p.spin[1].abs() < 2.0,
            "symmetric felled post across bumper must emit balanced contacts without arbitrary-tie yaw (post_first={post_first}, post_yaw={:.2})",
            p.spin[1]
        );
    }
}

/// Velocity-oriented flank probe strip must catch a thin 1-cell steel bollard during a sideways drift
/// (~54 km/h = 150 cells/s, below the former 200 cells/s front-only threshold) without tunneling through it.
#[test]
fn sideways_drift_probe_strip_catches_thin_bollard() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
    assert!(bodies.keep(id, true));
    let (mid_x, flank_z) = {
        let b = living::tests::the(&bodies, id);
        let at = bodies.origin.told(b.pos);
        (at[0].round() as i32, (at[2] - b.com[2] + b.size[2] as f32).ceil() as i32)
    };
    let post_z = flank_z + 10;
    // 1x1 cell thin steel bollard directly in the car's sideways drift path.
    let runs: Vec<Run> = (2400..2424)
        .map(|y| Run { x0: mid_x, x1: mid_x + 1, y, z: post_z, kind: kind(crate::kinds::STEEL, OWN) })
        .collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
    b.vel = [0.0, 0.0, 150.0];
    b.rouse();
    let mut struck = false;
    let mut max_flank_z = f32::MIN;
    for _ in 0..40 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        struck |= has_record(&bodies.out, STRUCK, id);
        let b = living::tests::the(&bodies, id);
        let z_hi = bodies.origin.told(b.pos)[2] - b.com[2] + b.size[2] as f32;
        max_flank_z = max_flank_z.max(z_hi);
    }
    assert!(struck, "sideways drift into thin bollard must emit STRUCK");
    assert!(
        max_flank_z < post_z as f32 + 4.0,
        "car drifting sideways must not tunnel clean past 1-cell bollard (max_flank_z={max_flank_z:.1} vs post_z={post_z})"
    );
}

/// High-speed car (~140 km/h, > 3 cells/step) approaching a thin living walker figure must emit swept TOI
/// contact via `hull::meet_body_speculative` and strike the walker instead of tunneling through in one 120 Hz step.
#[test]
fn fast_car_swept_toi_hits_walker_without_tunneling() {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let car_id = living::tests::car(&mut bodies, low);
    living::tests::run(&mut bodies, 0.5, car_id, [0.0; 3]);
    let (nose_x, car_z) = {
        let b = living::tests::the(&bodies, car_id);
        let at = bodies.origin.told(b.pos);
        ((at[0] - b.com[0] + b.size[0] as f32).ceil() as i32, at[2].round() as i32)
    };
    let walker_x = nose_x + 14;
    let walker_id = living::tests::person(&mut bodies, [walker_x, low[1] + 2, car_z - 1], 45.0);
    bodies.advance(1.0 / 60.0);
    bodies.list.iter_mut().find(|b| b.id == car_id).unwrap().vel = [140.0 / 0.36, 0.0, 0.0];
    let mut max_walker_vx = 0.0f32;
    for _ in 0..20 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if let Some(w) = bodies.list.iter().find(|b| b.id == walker_id) {
            max_walker_vx = max_walker_vx.max(w.vel[0]);
        }
    }
    assert!(
        max_walker_vx > 50.0,
        "140 km/h car must strike walker via swept TOI rather than tunneling past (max_walker_vx={max_walker_vx:.1})"
    );
}

/// Off-center car-to-car collision must arm `impact_slip_loss` so lateral tyre grip briefly yields and lets the
/// struck car spin out, whereas a light glancing wall scrape must keep `impact_slip_loss == 0.0` (never icy).
#[test]
fn impact_slip_loss_arms_on_off_center_car_hit_and_ignores_light_wall_graze() {
    // Part A: Light 10 deg wall graze at 60 km/h keeps impact_slip_loss strictly at 0.
    {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
        assert!(bodies.keep(id, true));
        let z_wall = low[2] + 22;
        let wall: Vec<Run> = (2400..2436)
            .map(|y| Run { x0: low[0] - 20, x1: low[0] + 400, y, z: z_wall, kind: kind(CONCRETE, OWN) })
            .collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        let spd = 60.0 / 0.36;
        let (s, c) = 10.0f32.to_radians().sin_cos();
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [spd * c, 0.0, spd * s];
        let mut peak_loss = 0.0f32;
        let mut struck = false;
        for _ in 0..45 {
            bodies.drive(id, 0.5, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            struck |= has_record(&bodies.out, STRUCK, id);
            if let Some(veh) = living::tests::the(&bodies, id).live.as_ref().and_then(|l| l.vehicle()) {
                peak_loss = peak_loss.max(veh.impact_slip_loss);
            }
        }
        assert!(struck, "light 10 deg graze must still contact the wall");
        assert_eq!(peak_loss, 0.0, "light wall graze must never arm impact_slip_loss (got {peak_loss:.3})");
    }

    // Part B: Off-center T-bone hit (1.4 m off center at 70 km/h) arms impact_slip_loss and decays back to 0.
    {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let (striker, la, _) = pileup::page_car(&mut bodies, "toro", low);
        let (target, _, wb) = pileup::page_car(&mut bodies, "parked", [low[0] + 200, low[1], low[2] + 60]);
        for _ in 0..60 { bodies.advance(1.0 / 60.0); }
        let (p, q) = (living::tests::spot(&bodies, striker), living::tests::spot(&bodies, target));
        let h = std::f32::consts::FRAC_1_SQRT_2;
        let lean = { let b = living::tests::the(&bodies, target); b.size[0] as f32 * 0.5 - b.com[0] };
        assert!(bodies.place(striker, p, [0.0, 0.0, 0.0, 1.0]));
        assert!(bodies.place(target, [p[0] + 25.0 + la + wb, q[1], p[2] + 14.0 + lean], [0.0, h, 0.0, h]));
        let b = bodies.list.iter_mut().find(|b| b.id == striker).unwrap();
        b.vel = [70.0 / 0.36, 0.0, 0.0];
        b.rouse();
        let mut peak_loss = 0.0f32;
        let mut peak_yaw = 0.0f32;
        for _ in 0..45 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = living::tests::the(&bodies, target);
            peak_yaw = peak_yaw.max(b.spin[1].abs());
            if let Some(veh) = b.live.as_ref().and_then(|l| l.vehicle()) {
                peak_loss = peak_loss.max(veh.impact_slip_loss);
            }
        }
        let final_loss = living::tests::the(&bodies, target)
            .live.as_ref().and_then(|l| l.vehicle()).map_or(0.0, |v| v.impact_slip_loss);
        assert!(peak_loss > 0.25, "off-center car hit must arm impact_slip_loss (got {peak_loss:.3})");
        assert!(peak_yaw > 0.5, "off-center car hit must induce meaningful yaw spin (got {peak_yaw:.2} rad/s)");
        assert!(final_loss < 0.05, "impact_slip_loss must decay cleanly after ~0.35 s (got {final_loss:.3})");
    }
}

/// Regression (#2855): a heavy intact slab resting motionless on an intact masonry deck (so its static
/// weight impulse `mg * h` exceeds `HARD` while `t.closing ~ 0`) must not chew through the deck every
/// `crush_gap` without an actual impact blow, while the same slab dropped with impact velocity still crushes.
#[test]
fn heavy_resting_slab_does_not_crush_intact_wall_without_impact_velocity() {
    let make_scene = |drop_height: i32| {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        // Intact 24x4x24 brick deck resting on the road so brick cells are intact built structure.
        let deck_y = low[1];
        let deck: Vec<Run> = (deck_y..deck_y + 4)
            .flat_map(|y| (low[2] - 4..low[2] + 28).map(move |z| Run { x0: low[0] - 4, x1: low[0] + 28, y, z, kind: kind(BRICK, OWN) }))
            .collect();
        bodies.ground.push(Edit::Runs(deck), false, None);
        // Heavy 20x12x20 steel slab (~4,800 cells, static `mg * h > 30,000 >> HARD`).
        let size = [20, 12, 20];
        let mut slab = Body::new(bodies.next, block(size, kind(crate::kinds::STEEL, OWN)), size, [low[0], deck_y + 4 + drop_height, low[2]]).seat(bodies.origin);
        bodies.next += 1;
        slab.persist_sleep = true;
        bodies.list.push(slab);
        bodies.broadphase_stale = true;
        bodies
    };

    // Part A: Resting gently at contact (`drop_height = 0`, `vel = 0`) -> zero crushes over 1 s.
    let mut resting = make_scene(0);
    for _ in 0..120 {
        resting.out.clear();
        resting.advance(STEP);
    }
    assert_eq!(resting.crushes, 0, "static resting weight alone must not crush intact masonry");

    // Part B: Dropped from 15 cells up (`v ~ 54 cells/s`, `t.closing < -15`) -> crushes on impact.
    let mut dropped = make_scene(15);
    for _ in 0..120 {
        dropped.out.clear();
        dropped.advance(STEP);
        if dropped.crushes > 0 {
            break;
        }
    }
    assert!(dropped.crushes > 0, "heavy slab falling onto brick deck must still crush on impact");
}
