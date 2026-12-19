use super::*;

/// A concrete pillar 10 by 60 by 10 cells stood on the street at (X, Z), as cells of the world.
fn pillar(bodies: &mut Bodies) -> i32 {
    let ground = city::ground(X, Z);
    let mut runs = Vec::new();
    for y in ground + 1..ground + 61 {
        for z in Z..Z + 10 {
            runs.push(Run { x0: X, x1: X + 10, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.change(runs);
    ground
}

#[test]
fn the_cleave_cuts_a_pillar_and_lifts_holds_and_lets_go_of_its_top() {
    let mut bodies = Bodies::new();
    let ground = pillar(&mut bodies);
    assert_eq!(bodies.release([X + 5, ground + 30, Z + 5], 0), 0, "the pillar stands by itself");
    // A sheet tipped a little about x, through the pillar 30 cells up, swept across it from 40 cells off.
    let cut_y = (ground + 30) as f32;
    let n = unit([0.0, 1.0, 0.2]);
    let along = [1.0, 0.0, 0.0];
    let across = cross(n, along);
    let (c, s) = (0.3f32.cos(), 0.3f32.sin());
    let e1 = sub(scale(along, c), scale(across, s));
    let e2 = add(scale(along, s), scale(across, c));
    let eye = [(X - 40) as f32, cut_y, (Z + 5) as f32];
    bodies.out.clear();
    let hung = bodies.cleave_wedge(eye, n, e1, e2, 0.6, 50.0, [1.0, 0.0, 0.0]);
    assert!(hung >= 1, "the pillar's top is lifted off the cut");
    let out = bodies.out.clone();
    let (mut tags, mut i) = (Vec::new(), 0);
    while i < out.len() {
        tags.push(out[i]);
        i += 2 + out[i + 1] as usize;
    }
    assert!(tags.contains(&EDIT) && tags.contains(&DUST) && tags.contains(&BORN), "the cut is told as an edit, dust and a body born: {tags:?}");
    let top_cells = bodies.list.iter().find(|b| b.id == bodies.hangs[0].0).unwrap().count;
    assert!(top_cells > 2000, "the whole top comes away as one ({top_cells} cells)");
    // The kerf: the pillar's middle at the sheet is empty, a few cells off it is not.
    let mid = [X + 5, Z + 5];
    let on_sheet = |x: i32, z: i32| (cut_y - (dot(n, [x as f32 + 0.5 - eye[0], 0.0, z as f32 + 0.5 - eye[2]]) / n[1]) - 0.5).round() as i32;
    let y = on_sheet(mid[0], mid[1]);
    assert!(!bodies.ground.solid(mid[0], y, mid[1]), "the kerf is cut");
    assert!(bodies.ground.solid(mid[0], y - 4, mid[1]), "below the kerf the pillar stands");
    // The top hangs, out of the solver: lifted over 0.2 s of real time, held till 1.2 s, then let go.
    let id = bodies.hangs[0].0;
    let start = bodies.hang_of(id).unwrap().start_pos;
    let lift = bodies.hang_of(id).unwrap().lift_vec;
    assert!(bodies.list.iter().find(|b| b.id == id).unwrap().born[1] > ground + 25, "what hangs is the top");
    let pos = |b: &Bodies| b.list.iter().find(|b| b.id == id).unwrap().pos;
    for _ in 0..10 {
        bodies.advance(1.0 / 60.0);
    }
    assert_eq!(pos(&bodies), start, "nothing pulls on what hangs");
    assert_eq!(bodies.hang_tick(0.1), 1);
    let up = dot(sub(pos(&bodies), start), unit(lift)) / dot(lift, lift).sqrt();
    assert!((up - 0.875).abs() < 1e-3, "eased out: half the time, seven eighths of the way ({up})");
    bodies.hang_tick(0.1);
    let top = add(start, lift);
    assert!(dot(sub(pos(&bodies), top), sub(pos(&bodies), top)) < 1e-6, "all the way up at 0.2 s");
    for _ in 0..30 {
        bodies.advance(1.0 / 60.0);
    }
    assert!(dot(sub(pos(&bodies), top), sub(pos(&bodies), top)) < 1e-6, "held where it was lifted");
    assert_eq!(bodies.hang_tick(0.5), 1, "still held at 0.7 s");
    assert_eq!(bodies.hang_tick(0.6), 0, "let go at 1.2 s");
    let b = bodies.list.iter().find(|b| b.id == id).unwrap();
    assert!(b.vel[0] > 3.0 && b.vel[1] > 3.0 && !b.asleep, "let go sliding along and up off the cut: {:?}", b.vel);
    assert!(dot(b.spin, b.spin) > 0.01, "and tipping");
    bodies.advance(1.0 / 60.0);
    assert!(pos(&bodies) != top, "once let go it moves");
}

#[test]
fn a_long_sloping_cleave_lifts_the_top_off_the_yard_chimney() {
    use crate::city::{BLOCK_X, BLOCK_Z, YARD, YARD_CHIMNEY};
    let (x, z) = (YARD.0 * BLOCK_X + YARD_CHIMNEY.0, YARD.1 * BLOCK_Z + YARD_CHIMNEY.1);
    let g = city::ground(x, z);
    let mut bodies = Bodies::new();
    // A pillar 25 m to one side, so the cut is wider than one box: each tile of it must get its own.
    let (px, pz) = (x, z - 250);
    let gp = city::ground(px, pz);
    assert!(gp < g + 50);
    let mut runs = Vec::new();
    for y in gp + 1..g + 150 {
        for dz in 0..10 {
            runs.push(Run { x0: px, x1: px + 10, y, z: pz + dz, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.change(runs);
    // From 30 m off, a sheet sloping down away from the eye that crosses the chimney 60 cells up, reaching 45 m,
    // swept from past the pillar to past the chimney.
    let eye = [(x - 300) as f32, (g + 90) as f32, z as f32];
    let along = unit([300.0, -30.0, 0.0]);
    let n = unit(cross([0.0, 0.0, 1.0], along));
    let across = cross(n, along);
    // `across` is the sheet's own +z or -z: start the fan on the pillar's side of it.
    let toward_pillar = if across[2] < 0.0 { across } else { scale(across, -1.0) };
    let (c, s) = (0.85f32.cos(), 0.85f32.sin());
    let e1 = add(scale(along, c), scale(toward_pillar, s));
    let e2 = cross(n, e1);
    let e2 = if dot(e2, along) > 0.0 { e2 } else { scale(e2, -1.0) };
    let hung = bodies.cleave_wedge(eye, n, e1, e2, 1.0, 450.0, [0.0; 3]);
    let biggest = |cx: i32, cz: i32| bodies.list.iter().filter(|b| bodies.hang_of(b.id).is_some() && { let p = bodies.place_of(b); (p[0] - cx as f64).abs() < 20.0 && (p[2] - cz as f64).abs() < 20.0 }).map(|b| b.count).max();
    let chimney = biggest(x, z);
    assert!(chimney.is_some_and(|n| n > 2000), "the chimney's top hangs ({hung} hung, biggest over it {chimney:?})");
    // The pillar (it may come away joined to what stands beside it): gone from the world above the cut, standing below.
    let column: Vec<bool> = (g + 70..g + 140).map(|y| bodies.ground.solid(px + 5, y, pz + 5)).collect();
    assert!(column.iter().all(|s| !s), "the pillar's top came away");
    assert!(bodies.ground.solid(px + 5, g + 45, pz + 5), "below the cut the pillar stands");
}

#[test]
fn the_cleave_slices_a_moving_body_and_lifts_its_upper_half() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let size = [8, 12, 8];
    bodies.list.push(Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 300, Z]).seat(bodies.origin));
    bodies.next = 2;
    let eye = [(X - 30) as f32, (ground + 306) as f32, (Z + 4) as f32];
    let (c, s) = (0.2f32.cos(), 0.2f32.sin());
    bodies.out.clear();
    let hung = bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [c, 0.0, s], [s, 0.0, -c], 0.4, 60.0, [0.0; 3]);
    assert_eq!(bodies.list.len(), 2, "the block is cut in two");
    // Both halves are born, the cut one under its own id; neither broke (#332).
    assert!(!bodies.out.contains(&BROKE));
    assert!(bodies.list.iter().all(|b| has_record(&bodies.out, BORN, b.id)));
    assert_eq!(hung, 1, "its upper half is lifted");
    let up = bodies.list.iter().find(|b| bodies.hang_of(b.id).is_some()).unwrap();
    let down = bodies.list.iter().find(|b| bodies.hang_of(b.id).is_none()).unwrap();
    assert!(up.pos[1] > eye[1] && down.pos[1] < eye[1]);
}

#[test]
fn capture_holds_the_nearest_and_lets_them_go_a_few_at_a_time() {
    let ground = city::ground(X, Z);
    let y = ground + 200;
    let mut bodies = Bodies::new();
    let mut id = 1;
    for i in 0..14 {
        for k in 0..12 {
            bodies.list.push(Body::new(id, block([2, 2, 2], kind(WOOD, OWN)), [2, 2, 2], [X + i * 6, y, Z + k * 6]).seat(bodies.origin));
            id += 1;
        }
    }
    let center = [X as f32 + 40.0, y as f32, Z as f32 + 33.0];
    assert_eq!(bodies.capture_orbit(center, 10.0, 3), 3, "no more than asked");
    let taken: Vec<u32> = bodies.orbits.iter().map(|o| o.0).collect();
    let nearest = |b: &Body| {
        let d = sub(bodies.origin.told(b.pos), center);
        dot(d, d)
    };
    let worst_taken = taken.iter().map(|t| nearest(bodies.list.iter().find(|b| b.id == *t).unwrap())).fold(0.0, f32::max);
    let closer_left = bodies.list.iter().filter(|b| !taken.contains(&b.id)).any(|b| nearest(b) < worst_taken - 1e-3);
    assert!(!closer_left, "the nearest are taken first");
    let y_before: Vec<f32> = taken.iter().map(|t| bodies.list.iter().find(|b| b.id == *t).unwrap().pos[1]).collect();
    for _ in 0..6 {
        bodies.advance(1.0 / 60.0);
    }
    let y_after: Vec<f32> = taken.iter().map(|t| bodies.list.iter().find(|b| b.id == *t).unwrap().pos[1]).collect();
    assert_eq!(y_before, y_after, "what is held does not fall");
    // All of them, then flung: OUT go each call, the outermost first.
    let all = bodies.capture_orbit(center, 1000.0, 10_000);
    assert_eq!(all + 3, 168, "everything in reach is taken");
    assert_eq!(bodies.captured(), 168);
    bodies.hang_tick(0.2);
    assert_eq!(bodies.capture_fling([0.0, 0.0, 0.0], 50.0), 168);
    let first_out = bodies.outgoing.last().unwrap().3;
    assert!(bodies.outgoing.iter().all(|o| o.3 <= first_out), "the outermost goes first");
    bodies.advance(1.0 / 60.0);
    assert_eq!(bodies.captured(), 168 - OUT, "no more than OUT let go in one call");
    bodies.advance(1.0 / 60.0);
    assert_eq!(bodies.captured(), 0);
    let moving = bodies.list.iter().filter(|b| b.vel[0].abs() + b.vel[2].abs() > 20.0).count();
    assert!(moving >= 160, "what was flung goes ({moving} of 168 moving)");
}

#[test]
fn set_pose_puts_a_body_back_awake_and_lets_go_of_a_hold() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    bodies.list.push(Body::new(1, block([4, 4, 4], kind(WOOD, OWN)), [4, 4, 4], [X, ground + 100, Z]).seat(bodies.origin));
    bodies.list[0].asleep = true;
    let world_pos = bodies.origin.told(bodies.list[0].pos);
    assert_eq!(bodies.capture_orbit(world_pos, 20.0, 1), 1);
    let to = [X as f32, (ground + 120) as f32, Z as f32];
    let l = (0.7f32 * 0.7 + 1.7 * 1.7).sqrt();
    let q = [0.0, 0.7 / l, 0.0, 1.7 / l];
    assert!(bodies.set_pose(1, to, [0.0, 0.7, 0.0, 1.7], [1.0, 2.0, 3.0], [0.0, 0.5, 0.0]));
    let b = &bodies.list[0];
    assert_eq!((bodies.origin.told(b.pos), b.vel, b.spin, b.asleep), (to, [1.0, 2.0, 3.0], [0.0, 0.5, 0.0], false));
    assert!(b.rot.iter().zip(q).all(|(a, b)| (a - b).abs() < 1e-5), "its turn is put, made whole: {:?}", b.rot);
    assert_eq!(bodies.captured(), 0, "a body put from outside is let go");
    assert!(!bodies.set_pose(99, to, q, [0.0; 3], [0.0; 3]));
    assert!(!bodies.set_pose(1, to, q, [f32::INFINITY, 0.0, 0.0], [0.0; 3]), "no speed for a body");
    assert!(!bodies.set_pose(1, to, q, [0.0; 3], [0.0, f32::NAN, 0.0]));
}

#[test]
fn a_plastic_weld_bends_in_the_live_solver() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let size = [20, 4, 4];
    bodies.list.push(Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 100, Z]));
    let root = [X as f32, (ground + 102) as f32, Z as f32 + 2.0];
    let local = back(bodies.list[0].rot, sub(root, bodies.list[0].pos));
    let id = bodies.add_fixed(0, 1, root, local, 0.0, 0.0, 5_000.0, 0.15);
    assert!(id > 0 && bodies.joint_bend(id) == 0.0);
    let mut broke = false;
    for _ in 0..240 {
        bodies.advance(1.0 / 60.0);
        if bodies.joint_bend(id) < 0.0 {
            broke = true;
            break;
        }
    }
    assert!(broke, "an overloaded plastic weld bends to its limit and breaks in Bodies::advance");
}

#[test]
fn world_memory_budget_and_inplace_ball_push_parity() {
    let mut g_warm = Ground::new();
    let mut g_cold = Ground::new();
    g_warm.set_keep_limit(8);
    assert_eq!(g_warm.keep_limit(), 8);

    let gy = city::ground(X, Z);
    // Touch 16 distinct non-uniform surface sectors so `g_warm` exercises LRU eviction.
    for dx in 0..4 {
        for dz in 0..4 {
            let _ = g_warm.kind(X + dx * 64, gy, Z + dz * 64);
        }
    }
    assert!(
        g_warm.kept_cells_count() <= 8,
        "set_keep_limit(8) must cap Kept::Cells to <= 8 (got {})",
        g_warm.kept_cells_count()
    );

    // Warm the target sector in `g_warm`, then push a blast and a solid ball onto both `g_warm` and `g_cold`.
    let _ = g_warm.kind(X, gy, Z);
    let edits = [
        Edit::Ball { centre: [X, gy, Z], radius: 12, kind: 0 },
        Edit::Ball { centre: [X + 8, gy + 4, Z + 6], radius: 6, kind: kind(BRICK, OWN) },
        Edit::Ball { centre: [X + 5, gy + 2, Z + 3], radius: 9, kind: 0 },
    ];
    for e in edits {
        g_warm.push(e.clone(), false, None);
        g_cold.push(e, false, None);
    }

    // Every cell around the blast must match identically between in-place `Kept` update and cold rebuild.
    let r_warm = g_warm.region([X - 40, gy - 24, Z - 40], [80, 48, 80]);
    let r_cold = g_cold.region([X - 40, gy - 24, Z - 40], [80, 48, 80]);
    assert_eq!(r_warm.cells, r_cold.cells, "in-place Edit::Ball push must match cold sector rebuild cell-for-cell");
}

/// How many cells of the world are there in the box from `lo` to `hi` (high corner not in it).
fn cells_in(bodies: &mut Bodies, lo: [i32; 3], hi: [i32; 3]) -> usize {
    let mut n = 0;
    for y in lo[1]..hi[1] {
        for z in lo[2]..hi[2] {
            for x in lo[0]..hi[0] {
                n += bodies.ground.solid(x, y, z) as usize;
            }
        }
    }
    n
}

/// Ticks a world after a cut as the page does (the solver by the world's clock, what hangs by the wall's) until
/// nothing the cut started is still waiting (and, unless `work_only`, nothing it lifted still hangs), at most
/// `most` frames. Returns the frames it took, the ids of everything that hung at some time with its cells and
/// where it was born, and whether a skyscraper's coarse collapse (`TallFar`) ever ran.
fn tick_out_a_cut(bodies: &mut Bodies, most: usize, work_only: bool) -> (usize, Vec<(u32, usize, [i32; 3], Option<usize>)>, bool) {
    let mut hung: Vec<(u32, usize, [i32; 3], Option<usize>)> = Vec::new();
    let mut tall = !bodies.tall_far.is_empty();
    // Each that hangs, and the frame it was let go in.
    let seen = |b: &Bodies, hung: &mut Vec<(u32, usize, [i32; 3], Option<usize>)>, frame: usize| {
        for (id, _) in &b.hangs {
            if !hung.iter().any(|h| h.0 == *id) {
                let body = b.list.iter().find(|x| x.id == *id).unwrap();
                hung.push((*id, body.count, body.born, None));
            }
        }
        for h in hung.iter_mut() {
            if h.3.is_none() && !b.hangs.iter().any(|k| k.0 == h.0) {
                h.3 = Some(frame);
            }
        }
    };
    seen(bodies, &mut hung, 0);
    let (mut frames, mut worst, mut words) = (0, 0f32, 0usize);
    while frames < most {
        bodies.out.clear();
        let t = std::time::Instant::now();
        bodies.advance(1.0 / 60.0);
        bodies.hang_tick(1.0 / 60.0);
        let ms = t.elapsed().as_secs_f32() * 1e3;
        if ms > 100.0 && std::env::var("TIMES").is_ok() { eprintln!("    frame {frames}: {ms:.0} ms, {} bodies, {} hangs, {} lifting, {} tall", bodies.list.len(), bodies.hangs.len(), bodies.lifting.len(), bodies.tall_far.len()); }
        (worst, words) = (worst.max(ms), words.max(bodies.out.len()));
        frames += 1;
        tall |= !bodies.tall_far.is_empty();
        seen(bodies, &mut hung, frames);
        let worked = bodies.far.is_empty() && bodies.tall_far.is_empty() && bodies.cleave_waiting() == 0;
        if worked && (work_only || frames >= 90 && bodies.hangs.is_empty()) {
            break;
        }
    }
    if std::env::var("TIMES").is_ok() {
        eprintln!("    after the cut: {frames} frames, the worst {worst:.1} ms, at most {words} words in one");
    }
    (frames, hung, tall)
}

/// Issue #254: a Cleave through a six-storey building wider and taller than one `SETTLE` box, and through the
/// street tree beside it whose crown leans on its face, left the whole top of both standing in the air.
#[test]
fn cleave_tall_wide_building_and_tree_detach_with_hang() {
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
    let g = city::ground(X, Z);
    let (low, size) = ([X, g + 1, Z], [220, 260, 220]);
    let natural_above = cells_in(&mut bodies, [X, g + 70, Z], [X + 220, g + 261, Z + 220]);
    cleave_building(&mut bodies, low, size);
    // The tree: a trunk 30 cells off the +x face, its crown from the face out, 12 m across.
    let (tx, tz) = (X + 250, Z + 110);
    let mut rows: Vec<Run> = Vec::new();
    for y in g + 1..g + 120 {
        for z in tz - 2..tz + 2 {
            rows.push(Run { x0: tx - 2, x1: tx + 2, y, z, kind: kind(WOOD, OWN) });
        }
    }
    for y in g + 100..g + 170 {
        for z in tz - 60..tz + 60 {
            rows.push(Run { x0: X + 220, x1: tx + 60, y, z, kind: kind(LEAVES, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(rows), false, None);
    let tree_box = ([X + 220, g + 70, tz - 60], [tx + 60, g + 170, tz + 60]);
    let natural_tree = 0;
    let before = cells_in(&mut bodies, [X, g + 70, Z], [X + 220, g + 261, Z + 220]);
    assert!(before > 600_000, "the building stands ({before} cells over the cut)");

    // A level cut 6.7 m up, swept from 10 m off the building's +x face across the tree before it and all of the
    // building behind. (From its -x face the tree stands hidden behind the building: a stroke there is not drawn
    // across it, and leaves it whole.)
    let cut_y = (g + 67) as f32;
    let eye = [(X + 320) as f32, cut_y, (Z + 110) as f32];
    let (e1, e2, theta) = stroke([0.0, 1.0, 0.0], [-1.0, 0.0, 0.0], 0.9);
    bodies.out.clear();
    let t0 = std::time::Instant::now();
    let hung_now = bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], e1, e2, theta, 450.0, [0.0; 3]);
    let cut_ms = t0.elapsed().as_secs_f32() * 1e3;
    let fine_boxes = bodies.cleave_fine_boxes;
    // The cut says at once how much it freed, though most comes loose on later calls: the page's hit is that hard.
    assert!(bodies.cleft_cells > 500_000, "the cut freed the building and its tree: {} cells by its blocks", bodies.cleft_cells);
    // CLEAVE_FRAMES=1: what each call after the cut costs, instead of what the cut leaves (the frames run on).
    if std::env::var("CLEAVE_FRAMES").is_ok() {
        let (mut worst, mut words, mut worst_words, mut sum) = (0f32, 0usize, 0usize, 0f32);
        for f in 0..120 {
            bodies.out.clear();
            let t = std::time::Instant::now();
            bodies.advance(1.0 / 60.0);
            bodies.hang_tick(1.0 / 60.0);
            let ms = t.elapsed().as_secs_f32() * 1e3;
            sum += ms;
            if ms > worst { worst = ms; eprintln!("    frame {f}: {ms:.1} ms, {} words, {} bodies, waiting {}", bodies.out.len(), bodies.list.len(), bodies.cleave_waiting()); }
            words += bodies.out.len();
            worst_words = worst_words.max(bodies.out.len());
        }
        eprintln!("    120 frames after the cut: {sum:.0} ms in all, worst {worst:.1} ms; {words} words told, at most {worst_words} in one");
    }
    // What the cut left over it is counted once its work is done, while what it lifted is still held off the cut
    // (nothing has come down yet to lie on the stump).
    let (frames, mut hung, _) = tick_out_a_cut(&mut bodies, 900, true);
    let building_left = cells_in(&mut bodies, [X, g + 70, Z], [X + 220, g + 261, Z + 220]);
    let tree_left = cells_in(&mut bodies, tree_box.0, tree_box.1);
    let stump = cells_in(&mut bodies, [X, g + 60, Z], [X + 220, g + 64, Z + 220]);
    let held_then = bodies.hangs.len();
    let (_, later, _) = tick_out_a_cut(&mut bodies, 900, false);
    for h in &mut hung {
        if let Some(l) = later.iter().find(|l| l.0 == h.0) {
            h.3 = l.3.map(|f| f + frames);
        }
    }
    let new: Vec<_> = later.into_iter().filter(|h| !hung.iter().any(|k| k.0 == h.0)).map(|h| (h.0, h.1, h.2, h.3.map(|f| f + frames))).collect();
    hung.extend(new);
    let hung_cells: usize = hung.iter().filter(|h| h.2[1] >= g + 60).map(|h| h.1).sum();
    if std::env::var("TIMES").is_ok() {
        for y in (g + 70..g + 261).step_by(4) {
            let n = cells_in(&mut bodies, [X, y, Z], [X + 220, y + 4, Z + 220]);
            if n > 0 { eprintln!("  left y {}..{}: {n}", y - g, y - g + 4); }
        }
    }
    let let_go: Vec<usize> = hung.iter().filter(|h| h.1 >= 2000).filter_map(|h| h.3).collect();
    let spread = let_go.iter().max().copied().unwrap_or(0) - let_go.iter().min().copied().unwrap_or(0);
    eprintln!(
        "#254 building: cut in {cut_ms:.0} ms ({fine_boxes} fine boxes), {hung_now} hung at once, {} hung in all ({hung_cells} cells), \
         {frames} frames to free it all ({held_then} still held then, let go within {spread} frames); over the cut {before} -> {building_left} cells (natural {natural_above}), tree {tree_left}, stump {stump}",
        hung.len()
    );
    // (a) Nothing of the building stands over its cut, (b) nor of the tree.
    assert!(building_left <= natural_above, "{building_left} cells of the building still stand in the air over the cut");
    assert_eq!(tree_left, natural_tree, "{tree_left} cells of the tree still stand in the air over the cut");
    // Below the kerf the building stands as it was.
    assert!(stump >= 4 * (4 * 220 - 4) * 2, "the stump under the kerf is not eaten ({stump})");
    // (c) The top went as Small Magic's does: lifted off the cut, held, then let go.
    assert!(hung_cells * 2 >= before, "the top of the building was lifted and held ({hung_cells} of {before} cells)");
    assert!(hung.iter().any(|h| h.2[0] >= X + 220 && h.2[1] >= g + 60), "the tree's top was lifted and held with it");
    assert!(bodies.hangs.is_empty(), "everything held was let go");
    // And all at once: what the cut lifted late is not let go after what it lifted first.
    assert!(spread <= 1, "the big parts were let go over {spread} frames");
    // (d) On a phone's budget the cut asks only a few fine boxes at once.
    assert!(fine_boxes <= 2, "{fine_boxes} fine boxes asked in the cut's own call on a phone");
}

/// A stroke drawn from `eye` across `half` radians either side of `mid` (along the sheet with normal `n`): the
/// cut's `e1`, `e2` and `theta`.
fn stroke(n: V, mid: V, half: f32) -> (V, V, f32) {
    let n = unit(n);
    let m = unit(sub(mid, scale(n, dot(mid, n))));
    let a = unit(cross(n, m));
    let (c, s) = (half.cos(), half.sin());
    (sub(scale(m, c), scale(a, s)), add(scale(m, s), scale(a, c)), 2.0 * half)
}

/// How many cells of the world in the box from `lo` to `hi` lie over the sheet through `eye` facing `n` by more
/// than `by` cells (`by` negative: under it by more than `-by`). With `standing`, rubble that came down on it is
/// not counted.
fn cells_over_of(bodies: &mut Bodies, lo: [i32; 3], hi: [i32; 3], eye: V, n: V, by: f32, standing: bool) -> usize {
    let n = unit(n);
    let mut count = 0;
    // (a sector at a time: a box wider than the sectors kept would make each again for every row)
    for sy in lo[1] >> 6..=(hi[1] - 1) >> 6 {
        for sz in lo[2] >> 6..=(hi[2] - 1) >> 6 {
            for sx in lo[0] >> 6..=(hi[0] - 1) >> 6 {
                for y in lo[1].max(sy << 6)..hi[1].min((sy + 1) << 6) {
                    for z in lo[2].max(sz << 6)..hi[2].min((sz + 1) << 6) {
                        for x in lo[0].max(sx << 6)..hi[0].min((sx + 1) << 6) {
                            let s = dot(n, sub([x as f32 + 0.5, y as f32 + 0.5, z as f32 + 0.5], eye));
                            if (if by >= 0.0 { s > by } else { s < by }) && bodies.ground.solid(x, y, z) && (!standing || !rubble(bodies.ground.kind(x, y, z))) {
                                count += 1;
                            }
                        }
                    }
                }
            }
        }
    }
    count
}

fn cells_over(bodies: &mut Bodies, lo: [i32; 3], hi: [i32; 3], eye: V, n: V, by: f32) -> usize {
    cells_over_of(bodies, lo, hi, eye, n, by, false)
}

/// The Cleave goes all the way through what it was drawn across, in the sheet it was drawn in, however far off
/// and however deep (#226): a building 30 m deep whose far face is 70 m off (past the page's old 45 m reach) is
/// cut through whole by a level stroke and by a sloped one, everything over the sheet goes and nothing under it
/// does; and the building beside it, which only the stroke's end touched, is left whole.
#[test]
fn cleave_cuts_through_what_it_was_drawn_across() {
    for (tier, slope) in [(Tier::Tablet, 0.0f32), (Tier::Desktop, 0.0), (Tier::Tablet, 0.1), (Tier::Desktop, 0.1)] {
        let mut bodies = Bodies::new();
        bodies.set_budget(tier, 36, 240, 12_000);
        let g = city::ground(X, Z);
        // A: 30 m deep (along x), 22 m wide, 20 m tall. B: beside it across a 4 m gap.
        let (a_lo, a_hi) = ([X, g + 1, Z], [X + 300, g + 201, Z + 220]);
        let (b_lo, b_hi) = ([X, g + 1, Z + 260], [X + 300, g + 201, Z + 480]);
        let eye = [(X - 400) as f32, (g + 100) as f32 + slope * 400.0 - 30.0 * slope, (Z + 110) as f32];
        let n = [slope, 1.0, 0.0];
        let mut empty = Bodies::new();
        let natural = [cells_over(&mut empty, a_lo, a_hi, eye, n, 2.0), cells_over(&mut empty, a_lo, a_hi, eye, n, -2.0), cells_in(&mut empty, b_lo, b_hi)];
        cleave_building(&mut bodies, a_lo, [300, 200, 220]);
        cleave_building(&mut bodies, b_lo, [300, 200, 220]);
        let (over, under, b_all) = (cells_over(&mut bodies, a_lo, a_hi, eye, n, 2.0), cells_over(&mut bodies, a_lo, a_hi, eye, n, -2.0), cells_in(&mut bodies, b_lo, b_hi));
        assert!(over > natural[0] + 100_000 && b_all > natural[2] + 100_000, "A and B stand ({over}, {b_all})");
        // From 0.35 rad on A's -z side to 0.30 on its +z side: past A's near corners (0.27), just into B (from 0.27).
        let (e1, e2, theta) = stroke(n, [1.0, 0.0, 0.0], 0.325);
        let turn = -0.025f32;
        let (e1, e2) = (add(scale(e1, turn.cos()), scale(e2, turn.sin())), add(scale(e2, turn.cos()), scale(e1, -turn.sin())));
        bodies.out.clear();
        let t0 = std::time::Instant::now();
        bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
        let cut_ms = t0.elapsed().as_secs_f32() * 1e3;
        let (frames, _, tall) = tick_out_a_cut(&mut bodies, 900, true);
        let (over_after, under_after, b_after) = (cells_over(&mut bodies, a_lo, a_hi, eye, n, 2.0), cells_over(&mut bodies, a_lo, a_hi, eye, n, -2.0), cells_in(&mut bodies, b_lo, b_hi));
        eprintln!("{tier:?} slope {slope}: cut in {cut_ms:.0} ms, {frames} frames (tall {tall}); A over {over} -> {over_after} (natural {}), under {under} -> {under_after}; B {b_all} -> {b_after}", natural[0]);
        assert!(over_after <= natural[0], "{} cells of A still stand over the sheet", over_after - natural[0]);
        // (what fell from over it may lie on it: none of it went)
        assert!(under_after >= under && under_after - under < under / 200, "A under the sheet is as it was: {under} -> {under_after}");
        assert_eq!(b_after, b_all, "B, which the stroke's end only touched, is whole");
    }
}

/// A building filled to its walls, as the Bay's are, 50 m across and 12 m tall: sectors inside it are solid through,
/// and were taken for earth, so a cut through it freed nothing. On a desktop's budget all of it over the sheet is
/// lifted off. On a phone's its top (13 million cells) is past `LIFT_BLOCKS` and comes down as a skyscraper does
/// (`TallFar`), whose coarse rule leaves about a tenth of it standing in scattered pieces: still to do.
#[test]
fn cleave_cuts_through_a_filled_building_on_a_desktop() {
    cleave_cuts_through_a_filled_building(Tier::Desktop);
}

#[test]
fn cleave_cuts_through_a_filled_building_on_a_tablet() {
    cleave_cuts_through_a_filled_building(Tier::Tablet);
}

fn cleave_cuts_through_a_filled_building(tier: Tier) {
    {
        let mut bodies = Bodies::new();
        bodies.set_budget(tier, 36, 240, 12_000);
        let g = city::ground(X, Z);
        let w = 500;
        let (lo, hi) = ([X, g + 1, Z], [X + w, g + 121, Z + w]);
        let mut rows = Vec::new();
        for y in lo[1]..hi[1] {
            for z in Z..Z + w {
                rows.push(Run { x0: X, x1: X + w, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(rows), false, None);
        let eye = [(X - 300) as f32, (g + 67) as f32, (Z + w / 2) as f32];
        let n = [0.0, 1.0, 0.0];
        let natural = cells_over(&mut Bodies::new(), lo, hi, eye, n, 2.0);
        let (over, under) = (cells_over(&mut bodies, lo, hi, eye, n, 2.0), cells_over(&mut bodies, lo, hi, eye, n, -2.0));
        let (e1, e2, theta) = stroke(n, [1.0, 0.0, 0.0], 0.5);
        let t0 = std::time::Instant::now();
        bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
        let ms = t0.elapsed().as_secs_f32() * 1e3;
        let (frames, _, _) = tick_out_a_cut(&mut bodies, 900, true);
        let (left, under_after) = (cells_over_of(&mut bodies, lo, hi, eye, n, 2.0, true), cells_over(&mut bodies, lo, hi, eye, n, -2.0));
        eprintln!("{tier:?} filled 50 m building: cut in {ms:.0} ms, {frames} frames; over the sheet {left} left (natural {natural}), under {under} -> {under_after}");
        let most = if tier == Tier::Desktop { natural } else { natural + (over - natural) / 10 };
        assert!(left <= most, "{} cells of the filled building's {over} still stand over the sheet", left - natural);
        assert!(under_after.abs_diff(under) < under / 200, "under the sheet it stands as it was: {under} -> {under_after}");
    }
}

/// Two buildings wall to wall (as the Bay's are, told apart by `building_of`), a stroke drawn across the first at
/// 35 degrees to its face: it is cut through and its top goes, though it leans on the next, which stands whole.
/// (The first's cells in the blocks across their wall, 4 cells deep at most, are taken for the next's and stay
/// with it, as its wall.)
#[test]
fn cleave_parts_a_building_from_the_one_it_shares_a_wall_with() {
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
    let g = city::ground(X, Z);
    let (a_lo, a_hi) = ([X, g + 1, Z], [X + 220, g + 201, Z + 220]);
    let (b_lo, b_hi) = ([X, g + 1, Z + 220], [X + 220, g + 201, Z + 440]);
    // (A short of the blocks that straddle its wall with B)
    let a_hi = [a_hi[0], a_hi[1], (a_hi[2] + 3) / 4 * 4 - 4];
    TEST_BUILDINGS.with_borrow_mut(|b| *b = vec![([X, Z, X + 220, Z + 220], 1), ([X, Z + 220, X + 220, Z + 440], 2)]);
    // From in front of A's -x face, off to B's side: looking at A 35 degrees off square, B's face beside it.
    let (a35, dist) = (35f32.to_radians(), 380.0);
    let mid = [X as f32 + 110.0, (g + 67) as f32, Z as f32 + 110.0];
    let eye = [mid[0] - dist * a35.cos(), mid[1], mid[2] + dist * a35.sin()];
    let n = [0.0, 1.0, 0.0];
    let natural = [cells_over(&mut Bodies::new(), a_lo, a_hi, eye, n, 2.0), cells_in(&mut Bodies::new(), b_lo, b_hi)];
    cleave_building(&mut bodies, a_lo, [220, 200, 220]);
    cleave_building(&mut bodies, b_lo, [220, 200, 220]);
    let (over, under, b_all) = (cells_over(&mut bodies, a_lo, a_hi, eye, n, 2.0), cells_over(&mut bodies, a_lo, a_hi, eye, n, -2.0), cells_in(&mut bodies, b_lo, b_hi));
    // A's face spans 0.53 rad as the eye sees it, from 1.02 to 0.49 right of B's side: the stroke 0.56 round the
    // way to A's middle, its end 0.16 onto B's face.
    let (e1, e2, theta) = stroke(n, sub(mid, eye), 0.28);
    bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
    tick_out_a_cut(&mut bodies, 900, true);
    let (over_after, under_after, b_after) = (cells_over(&mut bodies, a_lo, a_hi, eye, n, 2.0), cells_over(&mut bodies, a_lo, a_hi, eye, n, -2.0), cells_in(&mut bodies, b_lo, b_hi));
    TEST_BUILDINGS.with_borrow_mut(|b| b.clear());
    eprintln!("wall to wall: A over {over} -> {over_after} (natural {}), under {under} -> {under_after}; B {b_all} -> {b_after} (natural {})", natural[0], natural[1]);
    assert!(over_after <= natural[0], "{} cells of A still stand over the sheet", over_after - natural[0]);
    assert!(under_after.abs_diff(under) < under / 200, "A under the sheet is as it was: {under} -> {under_after}");
    assert!(b_all - b_after < 50, "B, its neighbour, is whole: {b_all} -> {b_after}");
}

/// What the stroke's middle met that is too big for one cut (`CLEAVE_SLICE`) is not cut at all: a slice cut part
/// of the way frees nothing and leaves a scar.
#[test]
fn cleave_leaves_whole_what_is_too_big_to_cut() {
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
    let g = city::ground(X, Z);
    let w = 640;
    let (lo, hi) = ([X, g + 60, Z], [X + w, g + 74, Z + w]);
    let mut rows = Vec::new();
    for y in lo[1]..hi[1] {
        for z in Z..Z + w {
            rows.push(Run { x0: X, x1: X + w, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(rows), false, None);
    let before = cells_in(&mut bodies, lo, hi);
    let eye = [(X - 200) as f32, (g + 67) as f32, (Z + w / 2) as f32];
    let n = [0.0, 1.0, 0.0];
    let (e1, e2, theta) = stroke(n, [1.0, 0.0, 0.0], 0.4);
    bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
    let after = cells_in(&mut bodies, lo, hi);
    eprintln!("too big: {before} -> {after}, {} too big", bodies.cleave_too_big);
    assert_eq!(bodies.cleave_too_big, 1, "the slab was met and found too big");
    assert_eq!(after, before, "and not cut at all");
}

/// A stroke that crosses only the middle of a wide building's face still cuts all of it, out past its ends; and
/// one from 70 m off still reaches it.
#[test]
fn cleave_short_far_stroke_cuts_the_whole_building() {
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
    let g = city::ground(X, Z);
    let (lo, hi) = ([X, g + 1, Z], [X + 200, g + 161, Z + 400]);
    let eye = [(X - 700) as f32, (g + 67) as f32, (Z + 200) as f32];
    let n = [0.0, 1.0, 0.0];
    let natural = cells_over(&mut Bodies::new(), lo, hi, eye, n, 2.0);
    cleave_building(&mut bodies, lo, [200, 160, 400]);
    let over = cells_over(&mut bodies, lo, hi, eye, n, 2.0);
    // The face spans 0.55 rad as the eye sees it; the stroke 0.1 of its middle.
    let (e1, e2, theta) = stroke(n, [1.0, 0.0, 0.0], 0.05);
    bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
    tick_out_a_cut(&mut bodies, 900, true);
    let left = cells_over(&mut bodies, lo, hi, eye, n, 2.0);
    eprintln!("short far stroke: over {over} -> {left} (natural {natural})");
    assert!(left <= natural, "{} cells still stand over the sheet", left - natural);
}

/// Issue #254: a tower taller than a `TallFar` box over its cut comes down in the skyscraper's progressive
/// collapse, and nothing of it is left in the air.
#[test]
fn cleave_skyscraper_cascades_smoothly() {
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
    let g = city::ground(X, Z);
    // 48 m across: wider than a flood that stops at `LIFT_TALL` reaches from where it starts.
    let w = 480;
    let (low, size) = ([X, g + 1, Z], [w, 470, w]);
    let natural_above = cells_in(&mut Bodies::new(), [X, g + 66, Z], [X + w, g + 471, Z + w]);
    cleave_building(&mut bodies, low, size);
    let before = cells_in(&mut bodies, [X, g + 66, Z], [X + w, g + 471, Z + w]);
    let cut_y = (g + 60) as f32;
    // From inside it, all the way round: from outside its far side would be past the cut's reach.
    let eye = [(X + w / 2) as f32, cut_y, (Z + w / 2) as f32];
    bodies.out.clear();
    let t0 = std::time::Instant::now();
    bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0], std::f32::consts::TAU, 450.0, [0.0; 3]);
    let cut_ms = t0.elapsed().as_secs_f32() * 1e3;
    let (frames, _, tall) = tick_out_a_cut(&mut bodies, 12000, true);
    let left = cells_in(&mut bodies, [X, g + 66, Z], [X + w, g + 471, Z + w]);
    let stump = cells_in(&mut bodies, [X, g + 50, Z], [X + w, g + 56, Z + w]);
    eprintln!("#254 tower (ground {g}): cut in {cut_ms:.0} ms, {frames} frames, coarse collapse ran: {tall}; over the cut {before} -> {left} (natural {natural_above}), stump {stump}");
    assert!(tall, "the tower over the cut is the skyscraper collapse's to bring down");
    assert!(left <= natural_above, "{left} cells of the tower still stand in the air over the cut");
    assert!(stump >= 6 * (4 * w as usize - 4) * 2, "the stump under the kerf is not eaten ({stump})");
}

/// B2 (#255): placed and cut edits must survive a full sector rebuild even past 600 edits at phone keep limits.
#[test]
fn phone_edits_survive_sector_rebuild_past_600() {
    use crate::kinds::{OWN, STEEL, kind};
    for keeps in [8usize, 16] {
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, keeps, 48, 1_200);
        let (x, z) = (700, 4070);
        let y = crate::city::ground(x, z).max(crate::city::SEA) + 20;
        // Placed steel slab (Runs solid) and a cut hole inside an adjacent slab (Runs kind 0).
        bodies.ground.push(Edit::Runs(vec![Run { x0: x, x1: x + 6, y, z, kind: kind(STEEL, OWN) }]), true, None);
        bodies.ground.push(Edit::Runs(vec![Run { x0: x + 2, x1: x + 4, y, z, kind: 0 }]), true, None);
        assert!(bodies.ground.solid(x + 1, y, z), "placed slab present before rebuild");
        assert!(!bodies.ground.solid(x + 2, y, z), "cut hole open before rebuild");
        // 650 distant edits (well past old 400/600 pruning threshold).
        for i in 0..650 {
            bodies.ground.push(Edit::Runs(vec![Run { x0: 5000 + i, x1: 5001 + i, y, z: 9000, kind: kind(STEEL, OWN) }]), true, None);
        }
        bodies.ground.forget_all();
        assert!(bodies.ground.solid(x + 1, y, z), "keep={keeps}: placed slab disappeared after sector rebuild");
        assert!(!bodies.ground.solid(x + 2, y, z), "keep={keeps}: cut hole refilled after sector rebuild");
    }
}

/// S1 (#255): `retire_oldest_debris` on phone tier must skip bodies held in orbit/cleave hang or attached to active joints.
#[test]
fn retire_oldest_debris_skips_held_and_jointed() {
    use crate::kinds::{BRICK, OWN, kind};
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Phone, 16, 4, 1_200);
    let g = crate::city::ground(700, 4070).max(crate::city::SEA);
    let mk = |id: u32, x: i32| Body::new(id, vec![kind(BRICK, OWN); 8], [2, 2, 2], [x, g + 20, 4070]).seat(bodies.origin);
    let b1 = mk(1, 700);
    let b2 = mk(2, 710);
    let b3 = mk(3, 720);
    let b4 = mk(4, 730);
    let b1_world = bodies.origin.told(b1.pos);
    let b2_local = b2.pos;
    let b3_world = bodies.origin.told(b3.pos);
    bodies.list.extend([b1, b2, b3, b4]);
    bodies.next = 5;
    // b1 is held in orbit, b2 is held in a cleave hang, b3 is hinged to the world, b4 is plain loose debris.
    assert_eq!(bodies.capture_orbit(b1_world, 4.0, 1), 1, "body 1 captured in orbit");
    bodies.hangs.push((2, CleaveHang::new(b2_local, [0.0, 2.0, 0.0], [0.0; 3], [0.0; 3])));
    let jid = bodies.add_hinge(3, 0, b3_world, [0.0, 1.0, 0.0], [720, g + 19, 4070]);
    assert!(jid > 0, "hinge joint attached to body 3");

    assert!(bodies.retire_oldest_debris(), "should retire the plain loose body (id=4)");
    let ids: Vec<u32> = bodies.list.iter().map(|b| b.id).collect();
    assert_eq!(ids, vec![1, 2, 3], "orbit, cleave-hang, and jointed bodies must survive retirement");
    assert!(!bodies.retire_oldest_debris(), "must refuse to retire when all remaining bodies are held or jointed");
    assert_eq!(bodies.list.len(), 3);
}

/// S3 & N2 (#255): explicit tier and caps passed via `set_budget` are honored regardless of `keep_limit`.
#[test]
fn explicit_tier_and_budget_caps_ignore_keep_limit() {
    let mut tablet = Bodies::new();
    // Tablet main core uses keep_limit=24; previously `<= 24` misclassified it as Phone.
    tablet.set_budget(Tier::Tablet, 24, 240, 12_000);
    assert_eq!(tablet.tier, Tier::Tablet);
    assert_eq!(tablet.ground.keep_limit(), 24);
    assert_eq!(tablet.body_limit(), 240);
    assert_eq!(tablet.fire_cap(), 12_000);

    let mut custom = Bodies::new();
    custom.set_budget(Tier::Phone, 16, 37, 777);
    assert_eq!(custom.tier, Tier::Phone);
    assert_eq!(custom.body_limit(), 37);
    assert_eq!(custom.fire_cap(), 777);
}

/// B1 (#255): a 5x4x5 (100-sector) `WIDE` far-collapse box must complete `ready` and `blocks`
/// without livelocking or panicking under phone `Sector::Bits` caps (`keeps=16` -> 64, `keeps=8` -> 32),
/// then return to steady-state memory after `blocks()`, while also never evicting sectors touching live bodies.
#[test]
fn far_ready_and_blocks_under_phone_sector_caps() {
    use crate::kinds::{BRICK, OWN, kind};
    use crate::scratch::Run;

    fn lattice(g: &mut Ground, low: [i32; 3], n: usize) {
        let s = SIDE as i32;
        let mut runs = Vec::new();
        for sy in 0..(WIDE[1] / SIDE) as i32 {
            for sz in 0..(WIDE[2] / SIDE) as i32 {
                for sx in 0..(WIDE[0] / SIDE) as i32 {
                    if runs.len() < n {
                        runs.push(Run {
                            x0: low[0] + sx * s + 10,
                            x1: low[0] + sx * s + 20,
                            y: low[1] + sy * s + 10,
                            z: low[2] + sz * s + 10,
                            kind: kind(BRICK, OWN),
                        });
                    }
                }
            }
        }
        g.push(Edit::Runs(runs), false, None);
    }

    let low = [640, 6400, 4032];
    for (keeps, n) in [
        (16, 64),
        (16, 65),
        (16, 66),
        (16, 67),
        (16, 100),
        (8, 33),
        (8, 34),
        (8, 40),
        (8, 100),
        (24, 100),
    ] {
        let mut b = Bodies::new();
        b.set_budget(if keeps <= 16 { Tier::Phone } else { Tier::Desktop }, keeps, 0, 0);
        lattice(&mut b.ground, low, n);
        let mut completed_in = None;
        for call in 1..=200 {
            let (_, all) = b.ground.ready(low, WIDE, 2);
            if all {
                completed_in = Some(call);
                break;
            }
        }
        assert!(
            completed_in.is_some(),
            "keeps={keeps} n={n}: ready() livelocked (never completed within 200 calls)"
        );
        let blocks = b.ground.blocks(low, WIDE);
        let built_blocks = blocks.count.iter().filter(|&&c| c > 0).count();
        assert!(
            built_blocks >= n,
            "keeps={keeps} n={n}: expected at least {n} built blocks across WIDE box, got {built_blocks}"
        );
        let (_, bits_after, _, _) = b.ground.mem_stats();
        assert!(
            bits_after <= b.ground.sector_bits_limit(),
            "keeps={keeps} n={n}: steady-state Sector::Bits ({bits_after}) should return to <= cap ({}) after blocks()",
            b.ground.sector_bits_limit()
        );
    }

    // Guard test: calling `blocks()` when a sector is missing (without `ready()`) must never panic.
    let mut unready = Bodies::new();
    unready.set_budget(Tier::Phone, 8, 0, 0);
    lattice(&mut unready.ground, low, 40);
    let blocks = unready.ground.blocks(low, WIDE);
    assert!(blocks.count.iter().filter(|&&c| c > 0).count() >= 40);

    // Live-body sector pinning test: a `Sector::Bits` under/touching a live body outside the `WIDE` box must
    // never be evicted while a 100-sector `WIDE` box is readied and consumed under phone caps (`keeps=8`).
    let mut live = Bodies::new();
    live.set_budget(Tier::Phone, 8, 0, 0);
    let body_pos = [low[0] - 512, low[1] + 20, low[2] - 512];
    let body_sector = [
        body_pos[0].div_euclid(SIDE as i32),
        body_pos[1].div_euclid(SIDE as i32),
        body_pos[2].div_euclid(SIDE as i32),
    ];
    // Make `body_sector` a `Sector::Bits` and place a live body touching it.
    live.ground.push(
        Edit::Runs(vec![Run {
            x0: body_pos[0],
            x1: body_pos[0] + 10,
            y: body_pos[1] - 4,
            z: body_pos[2],
            kind: kind(BRICK, OWN),
        }]),
        false,
        None,
    );
    let body = Body::new(1, vec![kind(BRICK, OWN); 8], [2, 2, 2], body_pos).seat(live.origin);
    live.list.push(body);
    live.ground.pin_body_sectors(&live.list, live.origin);
    assert!(live.ground.solid(body_pos[0], body_pos[1] - 4, body_pos[2]));
    assert!(live.ground.sectors.contains_key(&body_sector));

    // Now build a 100-sector `WIDE` box (far over the 32-sector cap) and consume it with `blocks()`.
    lattice(&mut live.ground, low, 100);
    let mut done = false;
    for _ in 0..200 {
        let (_, all) = live.ground.ready(low, WIDE, 2);
        assert!(
            live.ground.sectors.contains_key(&body_sector),
            "sector touching live body was evicted during ready()"
        );
        if all {
            done = true;
            break;
        }
    }
    assert!(done, "ready() with pinned live body must complete within 200 calls");
    let _ = live.ground.blocks(low, WIDE);
    assert!(
        live.ground.sectors.contains_key(&body_sector),
        "sector touching live body was evicted during blocks() cleanup"
    );
}

#[test]
fn sample_solid_box_parity_and_zero_kept_allocations() {
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Phone, 8, 48, 1_200);
    // Apply a blast cut and a solid placement across sector boundaries, including negative coords.
    let g = crate::city::ground(700, 4070).max(crate::city::SEA);
    bodies.ground.push(
        Edit::Ball { centre: [700, g + 8, 4070], radius: 24, kind: 0 },
        false,
        None,
    );
    bodies.ground.push(
        Edit::Ball { centre: [-20, 12, -20], radius: 14, kind: crate::kinds::kind(crate::kinds::BRICK, crate::kinds::OWN) },
        false,
        None,
    );

    let mut out = Vec::new();
    for (ox, oy, oz, step, nx, ny, nz) in [
        (636, g - 28, 4006, 8, 16, 12, 16),
        (-60, -20, -60, 8, 14, 10, 14),
    ] {
        bodies.ground.sample_solid_box(ox, oy, oz, step, nx, ny, nz, &mut out);
        assert_eq!(out.len(), nx * ny * nz);
        assert_eq!(bodies.ground.kept_cells_count(), 0, "sample_solid_box must not allocate 512 KB Ground::kept sectors");
        let plane = nx * nz;
        for iy in 0..ny {
            let wy = oy + (iy as i32) * step;
            for iz in 0..nz {
                let wz = oz + (iz as i32) * step;
                for ix in 0..nx {
                    let wx = ox + (ix as i32) * step;
                    let got = out[iy * plane + iz * nx + ix] != 0;
                    let want = bodies.ground.solid(wx, wy, wz);
                    assert_eq!(got, want, "mismatch at ({wx},{wy},{wz})");
                }
            }
        }
    }
}
