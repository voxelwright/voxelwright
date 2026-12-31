use super::*;

/// An outgoing fragment may surround an empty shaft. Its bounding box alone
/// must not send a grain above the shaft onto an adjacent column.
#[test]
fn a_blast_keeps_empty_columns_in_a_chunk_open() {
    let mut b = Bodies::new();
    let y = city::ground(X, Z);
    let brick = kind(BRICK, OWN);
    let mut ring = vec![brick; 9];
    ring[4] = 0;
    let mut chunk = Body::new(1, ring, [3, 1, 3], [X - 1, y + 5, Z - 1]).seat(b.origin);
    chunk.lump = true;
    b.list.push(chunk);
    b.heap_around(&[([X, y + 6, Z], brick)], &[1]);
    assert!(crate::kinds::rubble(b.ground.kind(X, y + 1, Z)));
}

/// A cut post can stick up through a hole in a much lower flying slab.
/// Loose bricks must roll off the stump without crossing a solid rim.
#[test]
fn a_low_fragment_cannot_fence_in_the_top_of_a_cut_post() {
    use crate::kinds::rubble;
    let y = 513;
    let brick = kind(BRICK, OWN);
    for enclosed in [false, true] {
        let mut b = Bodies::new();
        let mut boxes = vec![
            BoxRun { x0: X - 8, x1: X + 9, y0: y - 1, y1: y, z0: Z - 8, z1: Z + 9, kind: brick },
            BoxRun { x0: X, x1: X + 1, y0: y, y1: y + 6, z0: Z, z1: Z + 1, kind: brick },
        ];
        if enclosed {
            for (x, z) in [(X - 2, Z), (X + 2, Z), (X, Z - 2), (X, Z + 2)] {
                boxes.push(BoxRun { x0: x, x1: x + 1, y0: y, y1: y + 8, z0: z, z1: z + 1, kind: brick });
            }
        }
        b.ground.push(Edit::Boxes(boxes), false, None);
        let mut ring = vec![brick; 9];
        ring[4] = 0;
        let mut chunk = Body::new(1, ring, [3, 1, 3], [X - 1, y + 2, Z - 1]).seat(b.origin);
        chunk.lump = true;
        b.list.push(chunk);
        b.heap_around(&[([X, y + 6, Z], brick)], &[1]);
        assert_eq!(rubble(b.ground.kind(X, y + 6, Z)), enclosed, "only the solid rim can block the roll");
        let floor = b.ground.region([X - 8, y, Z - 8], [17, 1, 17]);
        assert_eq!(floor.cells.iter().filter(|&&k| rubble(k)).count(), usize::from(!enclosed));
    }
}

/// A direct blast must account for each brick once, even at the phone debris cap (#2965).
#[test]
fn a_blast_cannot_heap_the_bricks_it_also_throws() {
    use crate::kinds::{ROCK, rubble};
    let y = 513;
    for (tier, overlap, depth, radius) in [
        (Tier::Desktop, false, 3, 12),
        (Tier::Desktop, true, 3, 12),
        (Tier::Phone, false, 3, 12),
        (Tier::Desktop, false, 6, 12),
        (Tier::Desktop, false, 12, 16),
        (Tier::Desktop, false, 24, 12),
        (Tier::Desktop, false, 24, 16),
    ] {
        let mut b = Bodies::new();
        b.tier = tier;
        b.ground.push(Edit::Boxes(vec![
            BoxRun { x0: X - 64, x1: X + 64, y0: y - 60, y1: y, z0: Z - 64, z1: Z + 64, kind: kind(ROCK, OWN) },
            BoxRun { x0: X - 32, x1: X + 32, y0: y, y1: y + 35, z0: Z - depth, z1: Z, kind: kind(BRICK, OWN) },
        ]), false, None);
        // A later solver edit in the blast box but outside the wall takes the overlap path.
        if overlap {
            b.ground.push(Edit::Runs(vec![Run { x0: X, x1: X + 1, y: y + 10, z: Z + 4, kind: 0 }]), true, None);
        }
        let at = [X, y + 10, Z - 1];
        b.blast(at, radius, overlap.then_some(0), false);
        let area = b.ground.region([X - 40, y, Z - 40], [80, 40, 80]);
        assert!(area.cells[80 * 80 * 35..].iter().all(|&k| !rubble(k)), "rubble crossed the lintel of a {depth}-cell wall");
        let standing = area.cells.iter().filter(|&&k| material(k) == BRICK && !rubble(k)).count();
        let heaped = area.cells.iter().filter(|&&k| material(k) == BRICK && rubble(k)).count();
        let thrown: usize = b.list.iter().filter(|body| body.lump)
            .map(|body| body.cells.iter().filter(|&&k| material(k) == BRICK).count()).sum();
        let dust: usize = streaming::collect_dust(&b.out).into_iter()
            .filter(|&(k, _)| material(k) == BRICK).map(|(_, count)| count as usize).sum();
        let removed = 64 * 35 * depth as usize - standing;
        assert!(thrown > heaped && heaped > 0, "more bricks should fly than land immediately");
        if depth == 3 {
            assert_eq!(dust > 0, tier == Tier::Phone, "only the phone runs out of room for chunks on this wall");
        }
        assert_eq!(thrown + heaped + dust, removed, "overlap={overlap}: {removed} bricks removed, {thrown} thrown, {heaped} heaped, {dust} dust");
        // Even with the right total, loose rubble can land inside an outgoing chunk
        // before its first step. Check occupied cells, including the chunk's interior.
        let mut buried = 0;
        for body in b.list.iter().filter(|body| body.lump) {
            let block = b.ground.region(body.born, body.size);
            buried += body.cells.iter().zip(&block.cells).filter(|(cell, ground)| **cell != 0 && rubble(**ground)).count();
        }
        assert_eq!(buried, 0, "fresh rubble inside thrown bricks before the first step, overlap={overlap}");
    }
}

#[test]
fn a_surface_blast_accounts_for_the_rubble_trapped_in_the_crater() {
    use crate::kinds::rubble;
    for r in [12, 16] {
        let mut b = Bodies::new();
        let y = 513;
        b.ground.push(Edit::Boxes(vec![
            BoxRun { x0: X - 48, x1: X + 48, y0: y - 48, y1: y, z0: Z - 48, z1: Z + 48, kind: kind(BRICK, OWN) },
        ]), false, None);
        b.blast([X, y - 1, Z - 1], r, None, false);
        let area = b.ground.region([X - 48, y - 48, Z - 48], [96, 60, 96]);
        let left = area.cells.iter().filter(|&&k| material(k) == BRICK).count();
        let piled = area.cells.iter().filter(|&&k| rubble(k)).count();
        let thrown: usize = b.list.iter().filter(|body| body.lump).map(|body| body.count).sum();
        let dust: usize = streaming::collect_dust(&b.out).into_iter().map(|(_, count)| count as usize).sum();
        assert_eq!(left + thrown + dust, 96 * 48 * 96, "lost material in a radius-{r} ground hit");
        assert!(piled > 0, "the crater should leave some rubble");
        for body in b.list.iter().filter(|body| body.lump) {
            let block = b.ground.region(body.born, body.size);
            assert!(body.cells.iter().zip(&block.cells).all(|(&cell, &ground)| cell == 0 || !rubble(ground)));
        }
    }
}

#[test]
fn what_goes_up_when_hit_sets_off_the_next() {
    // Three drums of the kind that goes up, put on the street by an edit, 2.5 m apart along a house front. A
    // charge catches the first and no other. Each goes off a moment after it is caught, and catches the next.
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
    use crate::kinds::{CHARGED, STEEL, colour, kind};
    let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
    let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150 - 30);
    let y = (0..3).map(|k| city::ground(x + 25 * k, z)).max().unwrap() + 6;
    let mut bodies = Bodies::new();
    let drums: Vec<[i32; 3]> = (0..3).map(|k| [x + 25 * k, y, z]).collect();
    for at in &drums {
        bodies.ground.push(Edit::Ball { centre: *at, radius: 4, kind: kind(STEEL, colour(0, 4)) | CHARGED }, false, None);
    }
    let left = |bodies: &mut Bodies, at: [i32; 3]| bodies.ground.region(at.map(|c| c - 4), [9; 3]).cells.iter().filter(|&&k| charged(k)).count();
    assert!(drums.iter().all(|at| left(&mut bodies, *at) > 200), "the drums are there");
    let wall = |bodies: &mut Bodies| bodies.ground.region([x - 20, y, z + 20], [110, 30, 30]).cells.iter().filter(|&&k| k != 0 && !crate::kinds::rubble(k)).count();
    let wall_before = wall(&mut bodies);
    // A charge of 12, 10 cells short of the first drum: the second is 35 off.
    let bursts = |bodies: &Bodies| { let (mut n, mut i) = (0, 0); while i < bodies.out.len() { n += (bodies.out[i] == BURST) as usize; i += 2 + bodies.out[i + 1] as usize } n };
    bodies.blast([x - 10, y, z], 12, None, false);
    assert_eq!(bursts(&bodies), 0, "nothing goes off in the same breath as the charge");
    assert_eq!([left(&mut bodies, drums[0]) > 0, left(&mut bodies, drums[1]) > 200, left(&mut bodies, drums[2]) > 200], [false, true, true], "the first drum is gone and the others stand");
    // When each went off, in sixtieths of a second.
    let mut went: Vec<i32> = Vec::new();
    for tick in 0..150 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        for _ in 0..bursts(&bodies) { went.push(tick) }
    }
    assert_eq!(went.len(), 3, "three drums went off, at {went:?}");
    assert!(went[0] >= 6 && went.windows(2).all(|w| w[1] - w[0] >= 6), "each a moment after the last: {went:?}");
    assert!(drums.iter().all(|at| left(&mut bodies, *at) == 0), "no drum is left");
    let wall_after = wall(&mut bodies);
    assert!(wall_after + 500 < wall_before, "the house front beside them is broken into: {wall_before} cells before, {wall_after} after");
    let mut t = 0.0;
    while bodies.busy() > 0 && t < 40.0 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
    assert_eq!(bodies.busy(), 0, "all is at rest");
}

/// Not a check: how long the solver's calls take when big charges go off along a row of houses. `cargo test --release big_charges -- --ignored --nocapture`
#[test]
#[ignore]
fn big_charges_timed() {
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
    use std::time::Instant;
    let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
    let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
    let mut bodies = Bodies::new();
    let mut t = 0.0f32;
    let mut worst = (0.0f32, 0usize, 0.0f32);
    for k in 0..5 {
        let at = [x - 150 + k * 76, city::ground(x, z) + 20, z + 20];
        let t0 = Instant::now();
        let made = bodies.blast(at, 40, None, false);
        eprintln!("{t:5.1} s: blast {k} made {made} bodies in {:.0} ms; {} moving", t0.elapsed().as_secs_f32() * 1000.0, bodies.list.len());
        for _ in 0..54 {
            bodies.out.clear();
            let (n, t0) = (bodies.list.len(), Instant::now());
            bodies.advance(1.0 / 60.0);
            let ms = t0.elapsed().as_secs_f32() * 1000.0;
            if ms > worst.0 { worst = (ms, n, t) }
            if ms > 30.0 { eprintln!("{t:5.1} s: a call took {ms:.0} ms with {n} bodies ({} cells), {} points tried, {} pair points, {} crushes, {} put down", bodies.list.iter().map(|b| b.count).sum::<usize>(), bodies.tried, bodies.paired, bodies.crushes, bodies.rested.len()) }
            t += 1.0 / 60.0;
        }
    }
    while !bodies.list.is_empty() && t < 40.0 {
        bodies.out.clear();
        let (n, t0) = (bodies.list.len(), Instant::now());
        bodies.advance(1.0 / 60.0);
        let ms = t0.elapsed().as_secs_f32() * 1000.0;
        if ms > worst.0 { worst = (ms, n, t) }
        if ms > 30.0 { eprintln!("{t:5.1} s: a call took {ms:.0} ms with {n} bodies, {} points tried, {} pair points, {} crushes", bodies.tried, bodies.paired, bodies.crushes) }
        t += 1.0 / 60.0;
    }
    eprintln!("all at rest at {t:.1} s; the longest call took {:.0} ms with {} bodies at {:.1} s; {} bodies in all", worst.0, worst.1, worst.2, bodies.rested.len());
}

/// Not a check: where the stuff goes when the board's rubble and ruin rows are acted on the houses across from the
/// start (#160). `cargo test --release where_the_stuff_goes -- --ignored --nocapture`
#[test]
#[ignore]
fn where_the_stuff_goes() {
    use crate::kinds::*;
    let home = [700, city::ground(700, 4070), 4070];
    let (low, size) = ([380, home[1] - 60, 3820], [640usize, 300, 320]);
    let built = |k: Kind| !matches!(material(k), 0 | EARTH | ROCK | GRASS | SAND | ASPHALT);
    // The rows as rows.mjs had them on November 12 (ruin has since used six charges of 32): where the eye is, how
    // it is turned and tilted, the charges' turns and size.
    let rows: [(&str, [i32; 3], f32, f32, [f32; 5], i32); 2] = [
        ("rubble", [home[0], home[1] + 35, home[2] + 40], 9f32.to_radians(), 12.6f32.to_radians(), [-0.22, 0.0, 0.22, -0.11, 0.11], 16),
        ("ruin", [home[0] + 80, home[1] + 170, home[2] + 130], 0.0, -0.62, [-0.5, -0.25, 0.0, 0.25, 0.5], 40),
    ];
    for (name, eye, yaw, pitch, turns, radius) in rows {
        // With fire too when asked: SPARKS=1.
        for spark in if std::env::var("SPARKS").is_ok() { vec![false, true] } else { vec![false] } {
            let mut bodies = Bodies::new();
            let before = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
            let solid = |r: &Region, p: [f32; 3]| {
                let c = [p[0].floor() as i32 - low[0], p[1].floor() as i32 - low[1], p[2].floor() as i32 - low[2]];
                c.iter().zip(size).all(|(&v, n)| v >= 0 && (v as usize) < n) && r.cells[r.at(c[0] as usize, c[1] as usize, c[2] as usize)] != 0
            };
            let (mut emptied, mut middle, mut glass, mut born_small, mut born_big, mut biggest, mut t) = (0usize, 0usize, 0usize, 0usize, 0usize, 0usize, 0.0f32);
            for turn in turns {
                let (y, p) = (yaw + turn, pitch);
                let f = [y.sin() * p.cos(), p.sin(), -y.cos() * p.cos()];
                let now = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
                let mut d = 0.0f32;
                while d < 900.0 && !solid(&now, [eye[0] as f32 + f[0] * d, eye[1] as f32 + f[1] * d, eye[2] as f32 + f[2] * d]) { d += 0.5 }
                let reach = d + radius as f32 * 0.3;
                let at = [(eye[0] as f32 + f[0] * reach).round() as i32, (eye[1] as f32 + f[1] * reach).round() as i32, (eye[2] as f32 + f[2] * reach).round() as i32];
                bodies.ground.push(Edit::Ball { centre: at, radius, kind: 0 }, false, None);
                let left = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
                bodies.ground.undo();
                for i in 0..now.cells.len() {
                    if now.cells[i] != 0 && left.cells[i] == 0 {
                        emptied += 1;
                        let (x, yy, z) = ((i % size[0]) as i32 + low[0], (i / (size[0] * size[2])) as i32 + low[1], ((i / size[0]) % size[2]) as i32 + low[2]);
                        let dd = (x - at[0]).pow(2) + (yy - at[1]).pow(2) + (z - at[2]).pow(2);
                        if material(now.cells[i]) == GLASS { glass += 1 } else if (dd as f32) < (radius * radius) as f32 * 0.16 { middle += 1 }
                    }
                }
                let first = bodies.next;
                bodies.blast(at, radius, None, spark);
                for b in bodies.list.iter().filter(|b| b.id >= first) {
                    if b.count <= 100 { born_small += b.count } else { born_big += b.count }
                    biggest = biggest.max(b.count);
                }
                eprintln!("  {name} spark {spark}: charge at {at:?}, {d:.0} cells off; {} bodies now", bodies.list.len());
                for _ in 0..40 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
            }
            while (!bodies.list.is_empty() || !bodies.fire.alight.is_empty()) && t < 200.0 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
            let after = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
            let (s0, s1) = (before.cells.iter().filter(|&&k| built(k)).count(), after.cells.iter().filter(|&&k| built(k)).count());
            // What is where nothing was: by height over the ground there, and street side or house side of the fronts.
            let (mut gone, mut new, mut by_height, mut street, mut wood0, mut wood1) = (0usize, 0usize, [0usize; 4], 0usize, 0usize, 0usize);
            for i in 0..before.cells.len() {
                let (b, a) = (before.cells[i], after.cells[i]);
                if matches!(material(b), WOOD | ROOFING | LEAVES) { wood0 += 1 }
                if matches!(material(a), WOOD | ROOFING | LEAVES) { wood1 += 1 }
                if b != 0 && a == 0 { gone += 1 }
                if b == 0 && a != 0 {
                    new += 1;
                    let (x, y, z) = ((i % size[0]) as i32 + low[0], (i / (size[0] * size[2])) as i32 + low[1], ((i / size[0]) % size[2]) as i32 + low[2]);
                    let h = y - city::ground(x, z);
                    by_height[if h < 5 { 0 } else if h < 15 { 1 } else if h < 40 { 2 } else { 3 }] += 1;
                    if z >= 4000 { street += 1 }
                }
            }
            eprintln!("{name}, sparks {spark}: at rest after {t:.0} s. Built cells {s0} before, {s1} after ({} lost).", s0 as i64 - s1 as i64);
            eprintln!("  the charges emptied {emptied}: {middle} in their middles (dust), {glass} glass (dust); bodies born of {born_small} cells in lumps of 100 or fewer, {born_big} in bigger (the biggest {biggest})");
            eprintln!("  cells gone from where they were {gone}; cells now where nothing was {new}: {} under 0.5 m over the ground, {} to 1.5 m, {} to 4 m, {} higher; {street} of them on the street side of the fronts", by_height[0], by_height[1], by_height[2], by_height[3]);
            eprintln!("  what burns (wood, roofing, leaves): {wood0} before, {wood1} after\n");
        }
    }
}

/// Not a check: what holds up what still stands when the board's ruin row has been acted (#160): for every built
/// cell over the street's first metre, where the path that holds it reaches the ground (the box's floor or one
/// of its sides) and what the path cost. `cargo test --release what_holds_a_gutted_front -- --ignored --nocapture`
#[test]
#[ignore]
fn what_holds_a_gutted_front() {
    use crate::kinds::*;
    let home = [700, city::ground(700, 4070), 4070];
    let eye = [home[0] + 80, home[1] + 170, home[2] + 130];
    let mut bodies = Bodies::new();
    let (low, size) = ([380, home[1] - 60, 3820], [640usize, 300, 320]);
    let mut struck: Vec<[i32; 3]> = Vec::new();
    for turn in [-0.9f32, -0.7, -0.5, -0.3, -0.1, 0.1, 0.3, 0.5, 0.7, 0.9] {
        let (y, p) = (turn, -0.62f32);
        let f = [y.sin() * p.cos(), p.sin(), -y.cos() * p.cos()];
        let mut d = 0.0f32;
        while d < 900.0 && !bodies.ground.solid((eye[0] as f32 + f[0] * d).floor() as i32, (eye[1] as f32 + f[1] * d).floor() as i32, (eye[2] as f32 + f[2] * d).floor() as i32) { d += 0.5 }
        let reach = d + 32.0 * 0.3;
        let at = [(eye[0] as f32 + f[0] * reach).round() as i32, (eye[1] as f32 + f[1] * reach).round() as i32, (eye[2] as f32 + f[2] * reach).round() as i32];
        bodies.blast(at, 32, None, std::env::var("SPARKS").is_ok());
        struck.push(at);
        for _ in 0..42 { bodies.out.clear(); let (n, big, t0) = (bodies.list.len(), bodies.list.iter().map(|b| b.count).max().unwrap_or(0), std::time::Instant::now()); bodies.advance(1.0 / 60.0); let ms = t0.elapsed().as_secs_f32() * 1e3; if ms > 80.0 { eprintln!("    a call took {ms:.0} ms with {n} bodies (the biggest {big} cells), {} after; {} words told", bodies.list.len(), bodies.out.len()) } }
    }
    // GRID=1: charges set through the houses as well, at the feet of the walls that carry them, every 5 m.
    if std::env::var("GRID").is_ok() {
        for z in [3850, 3900, 3950] {
            for x in (600..=950).step_by(50) {
                let at = [x, city::ground(x, z) + 15, z];
                let n = bodies.blast(at, 32, None, std::env::var("SPARKS").is_ok());
                struck.push(at);
                eprintln!("  charge at {at:?} made {n} bodies; {} moving", bodies.list.len());
                for _ in 0..42 { bodies.out.clear(); let (n, big, t0) = (bodies.list.len(), bodies.list.iter().map(|b| b.count).max().unwrap_or(0), std::time::Instant::now()); bodies.advance(1.0 / 60.0); let ms = t0.elapsed().as_secs_f32() * 1e3; if ms > 80.0 { eprintln!("    a call took {ms:.0} ms with {n} bodies (the biggest {big} cells), {} after; {} words told", bodies.list.len(), bodies.out.len()) } }
            }
        }
    }
    let mut t = 0.0;
    while (!bodies.list.is_empty() || !bodies.far.is_empty()) && t < 120.0 { bodies.out.clear(); let (n, big, t0) = (bodies.list.len(), bodies.list.iter().map(|b| b.count).max().unwrap_or(0), std::time::Instant::now()); bodies.advance(1.0 / 60.0); let ms = t0.elapsed().as_secs_f32() * 1e3; if ms > 80.0 { eprintln!("    a call took {ms:.0} ms with {n} bodies (the biggest {big} cells), {} after; {} words told", bodies.list.len(), bodies.out.len()) } t += 1.0 / 60.0; if ((t * 60.0) as i32) % 120 == 0 { eprintln!("  {t:.0} s on: {} bodies moving of {} cells, {} born so far; lumps {}, broken {}, other under 160 cells {}, other bigger {}; points {}; oldest {:.0} s", bodies.list.len(), bodies.list.iter().map(|b| b.count).sum::<usize>(), bodies.next, bodies.list.iter().filter(|b| b.lump).count(), bodies.list.iter().filter(|b| !b.lump && b.broken > 0).count(), bodies.list.iter().filter(|b| !b.lump && b.broken == 0 && b.count < 160).count(), bodies.list.iter().filter(|b| !b.lump && b.broken == 0 && b.count >= 160).count(), bodies.list.iter().map(|b| b.points.len()).sum::<usize>(), bodies.list.iter().map(|b| b.age).fold(0.0, f32::max)) } }
    eprintln!("at rest {t:.0} s after the last charge; {} bodies in all, {} still moving, {} crushes", bodies.next, bodies.list.len(), bodies.crushes);
    SPENT.with(|s| { let s = s.borrow(); eprintln!("the steps spent: points against the world {:.1} s, bodies against bodies {:.1} s, the touches' pushes {:.1} s ({:.0} touches in all), easing and crushing {:.1} s, breaking {:.1} s, moving on and lying down {:.1} s", s[0], s[1], s[2], s[6], s[3], s[4], s[5]) });
    if std::env::var("FAST").is_ok() { return }
    let tell = |name: &str, r: &Region| {
        let (out, join, cost) = support::loose_how(r, None);
        let [nx, _, nz] = r.size;
        let layer = nx * nz;
        // Where each cell's path ends: 1 the floor, 2 to 5 the sides -x, +x, -z, +z; 0 not followed yet.
        let mut root = vec![0u8; r.cells.len()];
        let (mut by_root, mut by_cost, mut by_stuff, mut unheld) = ([0usize; 6], [0usize; 6], std::collections::BTreeMap::<(u8, u8), usize>::new(), 0usize);
        let mut path: Vec<usize> = Vec::new();
        for i in 0..r.cells.len() {
            let k = r.cells[i];
            if k == 0 || support::is_ground(k) { continue }
            let (x, y, z) = (i % nx, i / layer, i / nx % nz);
            if (r.low[1] + y as i32) < city::ground(r.low[0] + x as i32, r.low[2] + z as i32) + 10 { continue }
            if out[i] { unheld += 1; continue }
            path.clear();
            let mut j = i;
            while root[j] == 0 {
                path.push(j);
                let (jx, _jy, jz) = (j % nx, j / layer, j / nx % nz);
                match join[j] & 127 {
                    1 => { root[j] = if jx == 0 { 2 } else if jx == nx - 1 { 3 } else if jz == 0 { 4 } else if jz == nz - 1 { 5 } else { 1 }; }
                    2 => j -= layer,
                    3 => j -= 1,
                    4 => j += 1,
                    5 => j -= nx,
                    6 => j += nx,
                    7 => j += layer,
                    _ => { root[j] = 1 }
                }
            }
            let at = root[j];
            for &p in &path { root[p] = at }
            by_root[at as usize] += 1;
            let c = cost[i];
            let b = if c == 0 { 0 } else if c <= 10 { 1 } else if c <= 30 { 2 } else if c <= 50 { 3 } else if c <= 90 { 4 } else { 5 };
            by_cost[b] += 1;
            if c > 0 { *by_stuff.entry((material(k), b as u8)).or_insert(0) += 1 }
        }
        eprintln!("{name}: paths end at the floor {}, the sides -x {}, +x {}, -z {}, +z {}; not held {unheld}", by_root[1], by_root[2], by_root[3], by_root[4], by_root[5]);
        eprintln!("  by cost: resting all the way {}, 1 to 10 {}, to 30 {}, to 50 {}, to 90 {}, more {}", by_cost[0], by_cost[1], by_cost[2], by_cost[3], by_cost[4], by_cost[5]);
        eprintln!("  not resting, by (material, cost band): {by_stuff:?}");
        // The pieces the unheld cells make, and why each is or is not let go.
        let unreached = (0..r.cells.len()).filter(|&i| out[i] && cost[i] == 255).count();
        eprintln!("  of all unheld cells {} were never reached, {} were on a join that tore", unreached, out.iter().filter(|&&l| l).count() - unreached);
        let mut seen = vec![false; r.cells.len()];
        let mut pieces: Vec<(usize, [usize; 3], [usize; 3], usize)> = Vec::new();
        for start in 0..r.cells.len() {
            if !out[start] || seen[start] { continue }
            let (mut n, mut lo, mut hi, mut torn, mut stack) = (0usize, [usize::MAX; 3], [0usize; 3], 0usize, vec![start]);
            seen[start] = true;
            while let Some(i) = stack.pop() {
                n += 1;
                if cost[i] != 255 { torn += 1 }
                let c = [i % nx, i / layer, i / nx % nz];
                for a in 0..3 { lo[a] = lo[a].min(c[a]); hi[a] = hi[a].max(c[a]) }
                let mut go = |j: usize| if out[j] && !seen[j] { seen[j] = true; stack.push(j) };
                if c[0] > 0 { go(i - 1) }
                if c[0] + 1 < nx { go(i + 1) }
                if c[2] > 0 { go(i - nx) }
                if c[2] + 1 < nz { go(i + nx) }
                if c[1] > 0 { go(i - layer) }
                if c[1] + 1 < r.size[1] { go(i + layer) }
            }
            pieces.push((n, lo, hi, torn));
        }
        pieces.sort_unstable_by_key(|p| std::cmp::Reverse(p.0));
        for (n, lo, hi, torn) in pieces.iter().take(8) {
            let edge = lo[0] == 0 || lo[2] == 0 || hi[0] == nx - 1 || hi[2] == nz - 1 || hi[1] == r.size[1] - 1;
            eprintln!("    a piece of {n} cells ({torn} on torn joins) from {:?} to {:?} in the world{}", [0, 1, 2].map(|a| r.low[a] + lo[a] as i32), [0, 1, 2].map(|a| r.low[a] + hi[a] as i32), if edge { ": at the box's edge, left alone" } else { "" });
        }
        eprintln!("    {} pieces in all", pieces.len());
    };
    let untouched = Region::gather(low, size, &[], &mut bodies.ground.scratch);
    tell("the whole row before anything, in one box", &untouched);
    let t0 = std::time::Instant::now();
    let whole = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
    let t1 = std::time::Instant::now();
    support::loose(&whole);
    eprintln!("gathering the whole row ({} edits) took {:.0} ms, asking what is loose in it {:.0} ms", bodies.ground.edits.len(), (t1 - t0).as_secs_f32() * 1e3, t1.elapsed().as_secs_f32() * 1e3);
    tell("the whole row in one box", &whole);
    // Asked again where each charge went off, round after round, until nothing more comes loose.
    let census = |bodies: &mut Bodies| {
        let r = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
        let (mut high, mut street) = (0usize, 0usize);
        for i in 0..r.cells.len() {
            let k = r.cells[i];
            if k == 0 || support::is_ground(k) { continue }
            let (x, y, z) = (low[0] + (i % size[0]) as i32, low[1] + (i / (size[0] * size[2])) as i32, low[2] + (i / size[0] % size[2]) as i32);
            let h = y - city::ground(x, z);
            if z < 4000 && h >= 30 && x >= 560 && x < 980 { high += 1 }
            if z >= 4012 && h >= 2 { street += 1 }
        }
        (high, street)
    };
    eprintln!("built cells 3 m or more up behind the fronts, and cells over the street: {:?}", census(&mut bodies));
    if std::env::var("AGAIN").is_ok() {
        for round in 0..8 {
            let (mut made, t0) = (0, std::time::Instant::now());
            for at in &struck { made += bodies.release(*at, 0) }
            let ms = t0.elapsed().as_secs_f32() * 1e3;
            let cells: usize = bodies.list.iter().map(|b| b.count).sum();
            let biggest = bodies.list.iter().map(|b| (b.count, b.stuff)).max().unwrap_or((0, 0));
            let mut t = 0.0;
            while (!bodies.list.is_empty() || !bodies.far.is_empty()) && t < 120.0 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
            eprintln!("round {round}: asking again made {made} bodies of {cells} cells (the biggest {biggest:?}) in {ms:.0} ms, at rest in {t:.0} s; {:?}", census(&mut bodies));
            if made == 0 { break }
        }
    }
    for at in [struck[4], struck[5]] {
        let r = Region::gather([at[0] - 80, at[1] - 48, at[2] - 80], SETTLE, &bodies.ground.edits, &mut bodies.ground.scratch);
        let t0 = std::time::Instant::now();
        support::loose(&r);
        eprintln!("asking what is loose in the box round a charge took {:.0} ms", t0.elapsed().as_secs_f32() * 1e3);
        tell(&format!("the box round the charge at {at:?}"), &r);
    }
}

#[test]
fn what_a_blast_loosens_becomes_bodies_and_lies_down() {
    // The house front the support rule's own check breaks: a street's edge in a block of homes, blasted along its ground floor.
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
    let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
    let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
    let y = city::ground(x, z) + 14;
    let mut bodies = Bodies::new();
    for i in 0..5 {
        for j in 0..3 {
            bodies.ground.push(Edit::Ball { centre: [x - 40 + i * 20, y, z + j * 30], radius: 16, kind: 0 }, false, None);
        }
    }
    let at = [x, y, z];
    // What is built in a box well round the house, before anything moves and when all is still again.
    let (low, size) = ([x - 200, y - 80, z - 200], [400usize, 320, 400]);
    let built = |bodies: &mut Bodies| Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch).cells.iter().filter(|&&k| k != 0 && !crate::support::is_ground(k)).count();
    let before = built(&mut bodies);
    let made = bodies.release(at, 16);
    assert!(made > 0, "nothing came loose");
    let loose: usize = bodies.list.iter().map(|b| b.count).sum();
    run(&mut bodies, 40.0);
    assert!(bodies.list.is_empty(), "{} bodies never came to rest", bodies.list.len());
    // No cell is made by falling, and under a tenth are lost: what lands hard breaks, and the smallest bits of that are dust.
    let after = built(&mut bodies);
    assert!(after <= before && (before - after) * 10 < loose, "{before} cells were built before {loose} of them came loose, and {after} when they lay down")
}

#[test]
fn island_stack_of_three_persistent_bodies_sleeps_and_wakes_together() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let size = [10, 4, 10];
    for level in 0..3 {
        let mut b = Body::new(level + 1, block(size, kind(crate::kinds::WOOD, OWN)), size, [X, ground + 1 + level as i32 * 4, Z]).seat(bodies.origin);
        b.persist_sleep = true;
        bodies.list.push(b);
    }
    // Let the stack settle and fall asleep together as one island.
    let mut t = 0.0f32;
    while bodies.busy() > 0 && t < 8.0 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        t += 1.0 / 60.0;
    }
    assert_eq!(bodies.list.len(), 3, "persistent bodies must stay as oriented rigid bodies rather than converting to world cells");
    assert!(bodies.list.iter().all(|b| b.asleep), "all 3 stacked bodies must sleep together: {:?}", bodies.list.iter().map(|b| (b.id, b.asleep, b.vel, b.still, b.island_id)).collect::<Vec<_>>());
    let island_id = bodies.list[0].island_id;
    assert_ne!(island_id, 0, "sleeping stack must have a non-zero island id");
    assert!(bodies.list.iter().all(|b| b.island_id == island_id), "all 3 stacked bodies must share one island id: {:?}", bodies.list.iter().map(|b| b.island_id).collect::<Vec<_>>());
    assert_eq!(bodies.busy(), 0);

    // Verify 0 velocity/position updates while asleep, even when an unrelated awake body elsewhere forces `step()` to run.
    // Read in the world's cells, and the distant body seated by the origin the stack is counted from (#321).
    let saved_origin = bodies.origin;
    let saved: Vec<([f64; 3], Q)> = bodies.list.iter().map(|b| (bodies.place_of(b), b.rot)).collect();
    let mut distant = Body::new(99, block([6, 6, 6], kind(crate::kinds::WOOD, OWN)), [6, 6, 6], [X + 400, ground + 80, Z + 400]).seat(bodies.origin);
    distant.persist_sleep = true;
    bodies.list.push(distant);
    for _ in 0..30 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        for (k, &(pos, rot)) in saved.iter().enumerate() {
            assert!(bodies.list[k].asleep, "sleeping stack body {k} must stay asleep");
            assert_eq!(bodies.list[k].vel, [0.0; 3], "sleeping stack body {k} must have 0 velocity updates");
            assert_eq!(bodies.list[k].spin, [0.0; 3], "sleeping stack body {k} must have 0 spin updates");
            let now = bodies.place_of(&bodies.list[k]);
            if bodies.origin == saved_origin {
                assert_eq!(now, pos, "sleeping stack body {k} must not drift while asleep");
            } else {
                assert!((0..3).all(|a| (now[a] - pos[a]).abs() < 1e-4), "sleeping stack body {k} drifted across origin recentre: {now:?} vs {pos:?}");
            }
            assert_eq!(bodies.list[k].rot, rot, "sleeping stack body {k} must not rotate while asleep");
        }
    }
    bodies.list.pop();

    // Wake ONLY the bottom body via `wake_in_aabb` covering strictly the bottom half of body 0 (well below body 1 & 2).
    let bottom_aabb = bodies.list[0].aabb();
    let bottom_lo = bottom_aabb.min;
    let bottom_hi = [bottom_aabb.max[0], bottom_aabb.min[1] + 1.0, bottom_aabb.max[2]];
    assert!(!bodies.list[1].aabb().intersects(&Aabb::new(bottom_lo, bottom_hi)), "query box must not touch middle body");
    assert!(!bodies.list[2].aabb().intersects(&Aabb::new(bottom_lo, bottom_hi)), "query box must not touch top body");
    bodies.wake_in_aabb(bottom_lo, bottom_hi);
    assert!(bodies.list.iter().all(|b| !b.asleep), "waking the bottom body must wake all 3 bodies in its island immediately");

    // Let them sleep again, then verify direct wake (`list[0].asleep = false`) wakes all 3 in the exact same step.
    t = 0.0;
    while bodies.busy() > 0 && t < 8.0 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        t += 1.0 / 60.0;
    }
    assert!(bodies.list.iter().all(|b| b.asleep));
    bodies.list[0].asleep = false;
    let mut rest_budget = 4;
    bodies.step(STEP, &mut rest_budget);
    assert!(bodies.list.iter().all(|b| !b.asleep), "waking the bottom body must wake all 3 in the same step");
}

#[test]
fn hybrid_persist_policy_keeps_structural_bodies_and_pours_brittle_rubble() {
    let ground = city::ground(X, Z);
    // Unit policy checks on `qualifies_for_persist_sleep`.
    let wood_prop = Body::new(1, block([6, 6, 6], kind(crate::kinds::WOOD, OWN)), [6, 6, 6], [X, ground + 10, Z]); // 216 cells wood
    assert!(wood_prop.qualifies_for_persist_sleep());

    let small_brick = Body::new(2, block([6, 6, 6], kind(BRICK, OWN)), [6, 6, 6], [X, ground + 10, Z]); // 216 cells brittle < 250
    assert!(!small_brick.qualifies_for_persist_sleep());

    let big_brick = Body::new(3, block([8, 6, 6], kind(BRICK, OWN)), [8, 6, 6], [X, ground + 10, Z]); // 288 cells brittle >= 250
    assert!(big_brick.qualifies_for_persist_sleep());

    let mut lump = Body::new(4, block([8, 6, 6], kind(crate::kinds::WOOD, OWN)), [8, 6, 6], [X, ground + 10, Z]);
    lump.lump = true;
    assert!(!lump.qualifies_for_persist_sleep());

    let mut passing = Body::new(5, block([8, 6, 6], kind(crate::kinds::WOOD, OWN)), [8, 6, 6], [X, ground + 10, Z]);
    passing.passing = true;
    assert!(!passing.qualifies_for_persist_sleep());

    let tiny = Body::new(6, block([4, 4, 4], kind(crate::kinds::WOOD, OWN)), [4, 4, 4], [X, ground + 10, Z]); // 64 < SMALL
    assert!(!tiny.qualifies_for_persist_sleep());

    // End-to-end check: structural prop sleeps in place while small brittle masonry converts back to world cells.
    let mut bodies = Bodies::new();
    bodies.persist_debris = true;
    let mut prop = wood_prop;
    prop.persist_sleep = prop.qualifies_for_persist_sleep();
    let mut rubble_block = Body::new(7, block([6, 6, 6], kind(BRICK, OWN)), [6, 6, 6], [X + 30, ground + 10, Z]);
    rubble_block.persist_sleep = rubble_block.qualifies_for_persist_sleep();
    bodies.list.push(prop);
    bodies.list.push(rubble_block);

    let mut t = 0.0f32;
    while bodies.busy() > 0 && t < 8.0 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        t += 1.0 / 60.0;
    }
    assert_eq!(bodies.list.len(), 1, "brittle masonry < 250 cells must pour into world cells while structural prop persists");
    assert_eq!(bodies.list[0].id, 1);
    assert!(bodies.list[0].asleep);
}

#[test]
fn bodies_broadphase_query_and_raycast_find_expected_bodies() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    bodies.list.push(Body::new(1, block([8, 8, 8], kind(crate::kinds::WOOD, OWN)), [8, 8, 8], [X, ground + 10, Z]));
    bodies.list.push(Body::new(2, block([8, 8, 8], kind(crate::kinds::WOOD, OWN)), [8, 8, 8], [X + 40, ground + 10, Z]));
    bodies.list.push(Body::new(3, block([8, 8, 8], kind(crate::kinds::WOOD, OWN)), [8, 8, 8], [X + 20, ground + 50, Z]));
    bodies.rebuild_broadphase();

    let mut hits = Vec::new();
    bodies.broadphase_query_aabb(
        Aabb::new([X as f32 - 2.0, (ground + 8) as f32, Z as f32 - 2.0], [X as f32 + 12.0, (ground + 20) as f32, Z as f32 + 12.0]),
        &mut hits,
    );
    assert_eq!(hits, vec![0]);

    let origin = [X as f32 - 10.0, (ground + 14) as f32, (Z + 4) as f32];
    let inv_dir = [1.0, f32::INFINITY, f32::INFINITY];
    bodies.broadphase_raycast(origin, inv_dir, 100.0, &mut hits);
    assert_eq!(hits, vec![0, 1], "horizontal +X ray must hit bodies 0 and 1 and skip elevated body 2");
}

#[test]
fn systemic_hinge_anchor_destruction_drops_door() {
    let ground = city::ground(X, Z);
    let y0 = ground + 90;
    let mut bodies = Bodies::new();

    // Build a solid concrete doorframe post high above the street so the door hangs over open air.
    let post: Vec<Run> = (y0..y0 + 16)
        .map(|y| Run { x0: X, x1: X + 1, y, z: Z, kind: kind(CONCRETE, OWN) })
        .collect();
    bodies.ground.push(Edit::Runs(post), false, None);
    assert!(bodies.ground.solid(X, y0 + 8, Z), "anchor voxel must start solid");

    // Spawn a wooden door panel beside the post with open air underneath it.
    let door_size = [8, 12, 2];
    let door = Body::new(1, block(door_size, kind(WOOD, OWN)), door_size, [X + 2, y0 + 2, Z]).seat(bodies.origin);
    let initial_y = door.pos[1];
    bodies.list.push(door);
    bodies.next = 2;

    // Hinge the door to the world doorframe voxel `(X, y0 + 8, Z)`.
    let pivot = [(X + 2) as f32, (y0 + 8) as f32, Z as f32 + 1.0];
    let jid = bodies.add_hinge(0, 1, pivot, [0.0, 1.0, 0.0], [X, y0 + 8, Z]);
    assert_ne!(jid, 0, "hinge creation must return a non-zero joint id");
    assert_eq!(bodies.joints.active_count(), 1);

    // Hold for 0.6 s: the hinge supports the door against gravity and prevents solidification.
    for _ in 0..36 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert_eq!(bodies.joints.active_count(), 1, "hinge must stay intact while its world voxel stands");
    assert_eq!(bodies.list.len(), 1, "hinged door must remain a dynamic body");
    let y_held = bodies.list[0].pos[1];
    assert!(
        (y_held - initial_y).abs() < 1.5,
        "hinged door must stay suspended near initial_y={initial_y:.2} (got {y_held:.2})"
    );

    // Destroy the world voxel anchoring the hinge via `blast`: the joint must snap automatically.
    bodies.blast([X, y0 + 8, Z], 4, None, false);
    assert!(!bodies.ground.solid(X, y0 + 8, Z), "blast must clear the hinge anchor voxel");
    assert_eq!(bodies.joints.active_count(), 0, "destroying the anchor voxel must snap the hinge automatically");

    // Step another 0.5 s: the unhinged door falls freely under gravity.
    for _ in 0..30 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let door_after = bodies.list.iter().find(|b| b.id == 1).expect("door should still be falling in air");
    assert!(
        door_after.pos[1] < initial_y - 6.0 && door_after.vel[1] < -20.0,
        "unhinged door must fall under gravity (initial_y={initial_y:.2}, pos_y={:.2}, vel_y={:.2})",
        door_after.pos[1],
        door_after.vel[1]
    );
}

#[test]
fn systemic_burning_wood_floats_and_extinguishes_in_water() {
    let ground = city::ground(X, Z);
    let sea_y = (ground + 70) as f32;
    let mut bodies = Bodies::new();
    bodies.set_env(Some(sea_y), 0.0);

    // Drop a burning wooden crate from above the sea plane so it plunges underwater,
    // quenches with steam puffs, and floats near its hydrostatic equilibrium waterline.
    let wood = kind(WOOD, OWN);
    let size = [6, 4, 6];
    let mut crate_body = Body::new(1, block(size, wood), size, [X, sea_y as i32 + 10, Z]);
    crate_body.persist_sleep = true;
    bodies.list.push(crate_body);
    bodies.next = 2;

    // Ignite bottom and middle cells of the wooden crate.
    assert!(bodies.fire.ignite_body(1, [2, 0, 2], wood));
    assert!(bodies.fire.ignite_body(1, [3, 1, 3], wood));
    assert!(bodies.fire.ignite_body(1, [2, 2, 2], wood));
    assert!(bodies.fire.dynamic_cell_count() >= 3);

    let steam_kind = kind(WATER, crate::kinds::WHITE) as u32;
    let mut saw_steam = false;
    let mut min_y = f32::MAX;
    for _ in 0..240 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if let Some(b) = bodies.list.iter().find(|b| b.id == 1) {
            min_y = min_y.min(b.pos[1]);
        }
        let mut i = 0;
        while i < bodies.out.len() {
            let tag = bodies.out[i];
            let len = bodies.out[i + 1] as usize;
            if tag == DUST && len >= 5 && bodies.out[i + 5] == steam_kind {
                saw_steam = true;
            }
            i += 2 + len;
        }
    }

    let b = bodies.list.iter().find(|b| b.id == 1).expect("wooden body must remain afloat");
    assert!(saw_steam, "water quenching dynamic fire must emit steam DUST puffs");
    assert_eq!(
        bodies.fire.dynamic_cell_count(),
        0,
        "plunging burning wood into water must extinguish its flames"
    );
    // Equilibrium COM of a 4-cell wood block (rho=0.6 vs 1.025) sits ~0.34 cells below sea_y.
    assert!(
        b.pos[1] > sea_y - 3.0 && b.pos[1] < sea_y + 3.0,
        "wooden crate must float near sea_y={sea_y:.1} (got pos_y={:.2}, min_y={min_y:.2}, ground={ground})",
        b.pos[1]
    );
}

#[test]
fn systemic_bullet_penetrates_wood_and_hits_ragdoll() {
    use crate::ragdoll::{BoneId, POSE_WIRE_BYTES, RagdollMode, unpack_pose};

    let ground = city::ground(X, Z);
    let base_y = ground + 90;
    let mut bodies = Bodies::new();

    // Build a concrete floor platform and a 1-cell wooden wall panel in front of the ragdoll.
    let mut runs: Vec<Run> = Vec::new();
    for z in Z - 12..=Z + 12 {
        runs.push(Run { x0: X - 10, x1: X + 40, y: base_y - 1, z, kind: kind(CONCRETE, OWN) });
    }
    for y in base_y..base_y + 22 {
        for z in Z - 6..=Z + 6 {
            runs.push(Run { x0: X + 10, x1: X + 11, y, z, kind: kind(WOOD, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);

    // Spawn a standing active ragdoll behind the wood wall.
    let rid = bodies.ragdoll_spawn([(X + 22) as f32, base_y as f32, Z as f32], 0.0);
    assert_eq!(bodies.ragdolls.len(), 1);
    assert_eq!(bodies.ragdolls[0].ragdoll.mode, RagdollMode::Locomotion);

    let chest = bodies.origin.told(bodies.ragdolls[0].ragdoll.bones[BoneId::Chest.index()].pos);
    let panel_cell = [X + 10, chest[1].floor() as i32, chest[2].floor() as i32];
    assert!(bodies.ground.solid(panel_cell[0], panel_cell[1], panel_cell[2]), "wood panel must stand before shot");

    // Fire a 5.56mm rifle bullet straight through the wood panel into the ragdoll's chest.
    let pid = bodies.ballistics_fire(
        crate::ballistics::Caliber::Rifle556,
        [(X + 2) as f32, chest[1], chest[2]],
        [1.0, 0.0, 0.0],
    );
    assert_ne!(pid, 0);

    bodies.out.clear();
    bodies.advance(1.0 / 60.0);

    // 1. Wood panel was penetrated and chipped out.
    assert!(
        !bodies.ground.solid(panel_cell[0], panel_cell[1], panel_cell[2]),
        "rifle bullet must punch through and chip wood panel cell {panel_cell:?}"
    );
    // 2. Ragdoll behind panel took the chest impact and entered HitReaction.
    assert_eq!(
        bodies.ragdolls[0].ragdoll.mode,
        RagdollMode::HitReaction,
        "penetrating rifle bullet must trigger ragdoll HitReaction"
    );
    assert!(
        bodies.ragdolls[0].ragdoll.bones[BoneId::Chest.index()].vel[0] > 0.1,
        "chest bone must gain forward +X velocity from bullet momentum transfer"
    );

    // 3. `POSE` (tag 14) record emitted with 1 + 17 = 18 payload words unpacking cleanly to 67 bytes.
    let mut unpacked_pose = None;
    let mut i = 0;
    while i < bodies.out.len() {
        let tag = bodies.out[i];
        let len = bodies.out[i + 1] as usize;
        if tag == POSE {
            assert_eq!(len, 18, "POSE record payload must be ragdoll_id + 17 packed u32 words");
            assert_eq!(bodies.out[i + 2], rid);
            let mut padded = [0u8; 68];
            for k in 0..17 {
                padded[k * 4..k * 4 + 4].copy_from_slice(&bodies.out[i + 3 + k].to_le_bytes());
            }
            let raw: [u8; POSE_WIRE_BYTES] = padded[..POSE_WIRE_BYTES].try_into().unwrap();
            unpacked_pose = Some(unpack_pose(&raw));
        }
        i += 2 + len;
    }
    let pose = unpacked_pose.expect("Bodies::advance must emit a POSE (tag 14) wire record");
    assert_eq!(pose.mode, RagdollMode::HitReaction);
    assert!(pose.pelvis_pos.iter().all(|v| v.is_finite()));
}

#[test]
fn systemic_mirror_laser_ignites_wood_around_corner() {
    let ground = city::ground(X, Z);
    let y0 = ground + 95;
    let mut bodies = Bodies::new();

    // Build:
    // - A concrete baffle wall between `(X, y0, Z)` and `(X + 40, y0, Z)` blocking direct sight.
    // - A `POLISHED | STEEL` mirror wall at `z = Z + 20` (facing `-Z`).
    // - A flammable `WOOD` wall around the corner at `x = X + 40`.
    let mut runs: Vec<Run> = Vec::new();
    for y in y0 - 2..=y0 + 2 {
        for z in Z - 5..=Z + 5 {
            runs.push(Run { x0: X + 20, x1: X + 21, y, z, kind: kind(CONCRETE, OWN) });
            runs.push(Run { x0: X + 40, x1: X + 41, y, z, kind: kind(WOOD, OWN) });
        }
        runs.push(Run {
            x0: X + 14,
            x1: X + 28,
            y,
            z: Z + 20,
            kind: kind(crate::kinds::STEEL, OWN) | crate::kinds::POLISHED,
        });
    }
    bodies.ground.push(Edit::Runs(runs), false, None);

    // Fire a 45-degree laser toward `(1, 0, 1)`: bounces off the polished mirror at `z = Z + 20`
    // into `(1, 0, -1)` around the concrete corner and strikes the wood wall at `x = X + 40`.
    let origin = [X as f32 + 0.5, y0 as f32 + 0.5, Z as f32 + 0.5];
    let segs = bodies.beams_fire(origin, [1.0, 0.0, 1.0], 200.0, 0.1);
    assert!(segs >= 2, "laser must bounce off the POLISHED mirror (segments={segs})");
    assert!(
        bodies
            .last_beam
            .events
            .iter()
            .any(|e| matches!(e, crate::beams::BeamEvent::MirrorBounce { .. })),
        "expected a MirrorBounce event off POLISHED steel"
    );
    assert!(
        bodies
            .last_beam
            .events
            .iter()
            .any(|e| matches!(e, crate::beams::BeamEvent::IgniteVoxel { cell } if cell[0] == X + 40)),
        "expected reflected beam to ignite the wood wall at x={} (events={:?})",
        X + 40,
        bodies.last_beam.events
    );
    assert!(
        !bodies.fire.alight.is_empty(),
        "ignited wood voxel around the corner must be live in `Bodies.fire.alight`"
    );
    assert!(
        bodies.fire.alight.keys().any(|c| c[0] == X + 40),
        "alight cell must lie on the around-the-corner wood wall"
    );

    // Advance simulation: fire emits `FIRE` record and thermal map cools smoothly.
    bodies.out.clear();
    bodies.advance(0.1);
    let mut saw_fire = false;
    let mut i = 0;
    while i < bodies.out.len() {
        if bodies.out[i] == FIRE {
            saw_fire = true;
        }
        i += 2 + bodies.out[i + 1] as usize;
    }
    assert!(saw_fire, "burning wood wall ignited by reflected laser must emit FIRE output");
}

/// A desktop's support region is made as its budget is set, a `SETTLE` box, and a job's bigger one, a merged box,
/// is kept once made (#1924): no later job makes it again or cuts it down, so none grows the core's memory for it.
/// The buffers its solve works in are kept the same way.
#[test]
fn a_desktop_keeps_its_support_region_through_merged_jobs() {
    let mut b = Bodies::new();
    b.set_budget(Tier::Desktop, 64, 0, 0);
    crate::support::keep_settle_region(true);
    let s = crate::SETTLE;
    assert!(crate::support::pooled_region().0 >= s[0] * s[1] * s[2]);
    let m = crate::SETTLE_MERGED;
    let run = |b: &mut Bodies| {
        b.enqueue_support_job([X - m[0] as i32 / 2, city::ground(X, Z) - 48, Z - m[2] as i32 / 2], m, None);
        let mut calls = 0;
        while !b.support_jobs.is_empty() && calls < 3_000 {
            b.advance(1.0 / 60.0);
            calls += 1;
        }
        assert!(b.support_jobs.is_empty(), "the job did not finish in {calls} calls");
        (crate::support::pooled_region(), crate::support::pooled_solver())
    };
    let (region, solver) = run(&mut b);
    assert!(region.0 >= m[0] * m[1] * m[2], "{region:?}");
    // A job solves only the layers that hold something, so a merged one's buffers need not be a whole merged box.
    let words = s[0].div_ceil(64) * s[1] * s[2];
    assert!(solver[..5].iter().all(|b| b.0 >= words) && solver[5..].iter().all(|b| b.0 >= s[0] * s[1] * s[2]), "{solver:?}");
    let again = run(&mut b);
    assert_eq!(again.0, region, "the region was made again");
    assert_eq!(again.1, solver, "the solver's buffers were made again");
}

#[test]
fn systemic_timesliced_support_job_no_stall() {
    let ground = city::ground(X, Z);
    let y0 = ground + 80;
    let mut bodies = Bodies::new();

    // Place an unsupported 10x6x10 (600 cells >= SMALL) floating brick slab well inside a 160x128x160 box.
    let mut runs: Vec<Run> = Vec::new();
    for y in y0..y0 + 6 {
        for z in Z - 5..Z + 5 {
            runs.push(Run { x0: X - 5, x1: X + 5, y, z, kind: kind(BRICK, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);
    assert!(bodies.ground.solid(X, y0 + 2, Z));

    // Enqueue a time-sliced SupportJob onto Bodies.
    bodies.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], None);
    assert_eq!(bodies.support_jobs.len(), 1);

    let mut slices = 0usize;
    let mut prev_progress = 0.0f32;
    let mut max_slice_ms = 0.0f64;
    while !bodies.support_jobs.is_empty() && slices < 500 {
        let p = bodies.support_jobs[0].progress();
        assert!(p >= prev_progress - 1e-6, "SupportJob progress must be monotonic ({p} < {prev_progress})");
        prev_progress = p;
        bodies.out.clear();
        let t0 = std::time::Instant::now();
        bodies.advance(1.0 / 60.0);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        max_slice_ms = max_slice_ms.max(ms);
        slices += 1;
    }
    eprintln!(
        "systemic SupportJob(160x128x160, budget=50_000): {slices} slices, max_slice={max_slice_ms:.2} ms, spawned_bodies={}",
        bodies.list.len()
    );
    assert!(bodies.support_jobs.is_empty(), "SupportJob must finish within 500 slices");
    assert!(slices > 1, "160x128x160 SupportJob must advance incrementally across multiple frames (slices={slices})");
    assert!(
        !bodies.ground.solid(X, y0 + 2, Z),
        "finished SupportJob must remove unsupported slab cells from Ground"
    );
    assert!(
        !bodies.list.is_empty() && bodies.list.iter().map(|b| b.count).sum::<usize>() == 600,
        "finished SupportJob must spawn the 600-cell unsupported slab as a dynamic body via `take()`"
    );
    #[cfg(not(debug_assertions))]
    assert!(
        max_slice_ms < 25.0,
        "time-sliced SupportJob per-frame step must stay bounded (got max={max_slice_ms:.2} ms)"
    );
}

#[test]
fn bullet_carves_glass_window_on_steel_frame_without_damaging_steel() {
    let mut bodies = Bodies::new();
    let ground = city::ground(X, Z);
    let base_y = ground + 20;

    // Build a dynamic body resembling a vehicle side/cabin: 12x8x6 steel frame with a 6x4 glass
    // window on the -Z face and a lamp cell on the lower-left steel corner.
    let size = [12, 8, 6];
    let mut cells = vec![0 as Kind; size[0] * size[1] * size[2]];
    let at_idx = |x: usize, y: usize, z: usize| x + size[0] * (z + size[2] * y);
    for y in 0..size[1] {
        for z in 0..size[2] {
            for x in 0..size[0] {
                let border = x == 0 || x == size[0] - 1 || y == 0 || y == size[1] - 1 || z == 0 || z == size[2] - 1;
                if !border {
                    continue;
                }
                let is_window = z == 0 && (3..9).contains(&x) && (3..7).contains(&y);
                let is_lamp = z == 0 && x == 1 && y == 1;
                cells[at_idx(x, y, z)] = if is_window {
                    kind(GLASS, OWN)
                } else if is_lamp {
                    kind(crate::kinds::LAMP, OWN)
                } else {
                    kind(crate::kinds::STEEL, OWN)
                };
            }
        }
    }
    let born = [X + 10, base_y, Z + 10];
    let mut body = Body::new(1, cells, size, born);
    body.pos = bodies.origin.heard([born[0] as f32 + body.com[0], born[1] as f32 + body.com[1], born[2] as f32 + body.com[2]]);
    bodies.next = 2;
    let count_mat = |b: &Body, mat: u8| b.cells.iter().filter(|&&k| k != 0 && material(k) == mat).count();
    let glass_before = count_mat(&body, GLASS);
    let steel_before = count_mat(&body, crate::kinds::STEEL);
    let lamp_before = count_mat(&body, crate::kinds::LAMP);
    assert_eq!(glass_before, 24);
    assert_eq!(lamp_before, 1);
    bodies.list.push(body);

    // 1. Shoot a 5.56 rifle bullet straight into the center of the GLASS window.
    bodies.ballistics_fire(
        crate::ballistics::Caliber::Rifle556,
        [(born[0] + 6) as f32 + 0.5, (born[1] + 5) as f32 + 0.5, (born[2] - 12) as f32],
        [0.0, 0.0, 1.0],
    );
    bodies.out.clear();
    bodies.advance(1.0 / 60.0);

    let b = bodies.list.iter().find(|b| b.id == 1).expect("steel frame body must survive window shatter");
    let glass_after = count_mat(b, GLASS);
    let steel_after = count_mat(b, crate::kinds::STEEL);
    assert!(
        glass_after < glass_before.saturating_sub(4),
        "rifle shot must shatter multiple GLASS cells out of the window (before={glass_before}, after={glass_after})"
    );
    assert_eq!(
        steel_after, steel_before,
        "shattering the glass window must not carve adjacent STEEL frame cells"
    );

    let mut saw_glass_dust = false;
    let mut i = 0;
    while i < bodies.out.len() {
        let tag = bodies.out[i];
        let len = bodies.out[i + 1] as usize;
        if tag == DUST && len >= 5 && (bodies.out[i + 5] & 15) == GLASS as u32 && bodies.out[i + 6] >= 1 {
            saw_glass_dust = true;
        }
        i += 2 + len;
    }
    assert!(saw_glass_dust, "shattering dynamic-body glass must emit MAT_GLASS DUST record");

    // 2. Shoot the STEEL corner directly: steel stays intact and emits STEEL DUST for sparks.
    let b_pos = bodies.origin.told(bodies.list.iter().find(|b| b.id == 1).unwrap().pos);
    let b_com = bodies.list.iter().find(|b| b.id == 1).unwrap().com;
    let b_rot = bodies.list.iter().find(|b| b.id == 1).unwrap().rot;
    let steel_world = add(b_pos, turn(b_rot, sub([0.5, 0.5, 0.5], b_com)));
    bodies.ballistics_fire(
        crate::ballistics::Caliber::Rifle556,
        [steel_world[0], steel_world[1], steel_world[2] - 12.0],
        [0.0, 0.0, 1.0],
    );
    bodies.out.clear();
    bodies.advance(1.0 / 60.0);
    let b2 = bodies.list.iter().find(|b| b.id == 1).unwrap();
    assert_eq!(count_mat(b2, crate::kinds::STEEL), steel_before, "rifle round must not carve STEEL frame");
    let mut saw_steel_dust = false;
    let mut j = 0;
    while j < bodies.out.len() {
        let tag = bodies.out[j];
        let len = bodies.out[j + 1] as usize;
        if tag == DUST && len >= 5 && (bodies.out[j + 5] & 15) == crate::kinds::STEEL as u32 && bodies.out[j + 6] >= 2 {
            saw_steel_dust = true;
        }
        j += 2 + len;
    }
    assert!(saw_steel_dust, "hitting STEEL on a dynamic body must emit STEEL DUST for sparks");

    // 3. Shoot the LAMP cell: lamp shatters out cleanly.
    let b_pos = bodies.origin.told(b2.pos);
    let lamp_world = add(b_pos, turn(b2.rot, sub([1.5, 1.5, 0.5], b2.com)));
    bodies.ballistics_fire(
        crate::ballistics::Caliber::Rifle556,
        [lamp_world[0], lamp_world[1], lamp_world[2] - 12.0],
        [0.0, 0.0, 1.0],
    );
    bodies.out.clear();
    bodies.advance(1.0 / 60.0);
    let b3 = bodies.list.iter().find(|b| b.id == 1).unwrap();
    assert_eq!(count_mat(b3, crate::kinds::LAMP), 0, "rifle shot must shatter LAMP cell on dynamic body");
}

#[test]
fn bullet_carves_wood_and_plaster_and_kicks_light_prop_within_stability_cap() {
    let mut bodies = Bodies::new();
    let ground = city::ground(X, Z);
    let base_y = ground + 25;

    // 4x4x4 solid WOOD crate (64 cells * 0.6 kg = 38.4 kg).
    let size = [4, 4, 4];
    let cells = vec![kind(WOOD, OWN); 64];
    let born = [X + 20, base_y, Z + 20];
    let mut crate_body = Body::new(1, cells, size, born);
    crate_body.pos = bodies.origin.heard([born[0] as f32 + crate_body.com[0], born[1] as f32 + crate_body.com[1], born[2] as f32 + crate_body.com[2]]);
    bodies.list.push(crate_body);

    // 6x6x1 PLASTER panel beside it.
    let p_size = [6, 6, 1];
    let p_cells = vec![kind(crate::kinds::PLASTER, OWN); 36];
    let p_born = [X + 40, base_y, Z + 20];
    let mut plaster_body = Body::new(2, p_cells, p_size, p_born);
    plaster_body.pos = bodies.origin.heard([p_born[0] as f32 + plaster_body.com[0], p_born[1] as f32 + plaster_body.com[1], p_born[2] as f32 + plaster_body.com[2]]);
    bodies.list.push(plaster_body);
    bodies.next = 3;

    // Shoot the wooden crate slightly off-center with 5.56 rifle.
    bodies.ballistics_fire(
        crate::ballistics::Caliber::Rifle556,
        [(born[0] + 3) as f32 + 0.5, (born[1] + 2) as f32 + 0.5, (born[2] - 10) as f32],
        [0.0, 0.0, 1.0],
    );
    // Shoot the plaster panel center with 5.56 rifle.
    bodies.ballistics_fire(
        crate::ballistics::Caliber::Rifle556,
        [(p_born[0] + 3) as f32 + 0.5, (p_born[1] + 3) as f32 + 0.5, (p_born[2] - 10) as f32],
        [0.0, 0.0, 1.0],
    );
    bodies.out.clear();
    bodies.advance(1.0 / 60.0);

    let wood = bodies.list.iter().find(|b| b.id == 1).expect("wooden crate survives single bullet");
    assert!(wood.count < 64, "rifle bullet must chip WOOD cells out of dynamic crate (left={})", wood.count);
    let speed_z = wood.vel[2];
    let speed = dot(wood.vel, wood.vel).sqrt();
    let spin = dot(wood.spin, wood.spin).sqrt();
    assert!(
        speed_z > 3.0 && speed <= 90.0 && speed.is_finite(),
        "light wooden crate must receive crisp bounded forward kick (vel={:?}, speed={speed:.2})",
        wood.vel
    );
    assert!(
        spin > 0.25 && spin <= 15.0 && spin.is_finite(),
        "off-center hit on wooden crate must impart bounded tumble spin (spin={:?}, mag={spin:.2})",
        wood.spin
    );

    let plaster = bodies.list.iter().find(|b| b.id == 2).expect("plaster panel survives single bullet");
    assert!(plaster.count < 36, "rifle bullet must chip PLASTER cells out of dynamic panel (left={})", plaster.count);
}

#[test]
fn shrapnel_shatters_dynamic_body_glass() {
    let mut bodies = Bodies::new();
    let ground = city::ground(X, Z);
    let base_y = ground + 30;

    // 10x10x1 GLASS pane hovering 10 cells away from a shockwave blast with 48 shrapnel rays.
    let size = [10, 10, 1];
    let cells = vec![kind(GLASS, OWN); 100];
    let born = [X + 15, base_y, Z + 15];
    let mut pane = Body::new(1, cells, size, born);
    pane.pos = bodies.origin.heard([born[0] as f32 + pane.com[0], born[1] as f32 + pane.com[1], born[2] as f32 + pane.com[2]]);
    bodies.list.push(pane);
    bodies.next = 2;

    bodies.shockwave_blast(
        [(born[0] + 5) as f32, (born[1] + 5) as f32, (born[2] - 8) as f32],
        12.0,
        200.0,
        48,
    );
    let mut saw_glass_dust = false;
    for _ in 0..8 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let mut i = 0;
        while i < bodies.out.len() {
            let tag = bodies.out[i];
            let len = bodies.out[i + 1] as usize;
            if tag == DUST && len >= 5 && (bodies.out[i + 5] & 15) == GLASS as u32 {
                saw_glass_dust = true;
            }
            i += 2 + len;
        }
    }
    let remaining_glass: usize = bodies
        .list
        .iter()
        .map(|b| b.cells.iter().filter(|&&k| k != 0 && material(k) == GLASS).count())
        .sum();
    assert!(
        remaining_glass < 100,
        "blast shrapnel must shatter GLASS cells on nearby dynamic pane (remaining={remaining_glass})"
    );
    assert!(saw_glass_dust, "shrapnel shattering dynamic-body glass must emit MAT_GLASS DUST");
}

#[test]
fn an_overlapping_chip_counts_glass_across_a_cold_sector_boundary() {
    let x = (X.div_euclid(SIDE as i32) + 1) * SIDE as i32;
    let y = city::ground(x, Z) + 100;
    let mut b = Bodies::new();
    b.ground.push(Edit::Runs(vec![Run { x0: x, x1: x + 1, y, z: Z, kind: kind(GLASS, OWN) }]), false, None);
    // A later solver edit inside the hit box puts the chip on the overlap path.
    b.ground.push(Edit::Runs(vec![Run { x0: x - 2, x1: x - 1, y, z: Z, kind: 0 }]), true, None);
    let mut removed = Vec::new();
    b.ground.blast_stream_overlap([x - 2, y, Z], 1, Some(0), None, |_| {}, |at, k, _| removed.push((at, material(k))));
    assert_eq!(removed, vec![([x, y, Z], GLASS)]);
}

#[test]
fn a_glass_chip_only_releases_local_debris() {
    // A loose glass fragment just above the hit, plus an unrelated overhang
    // above the storey. A structural cut must still check both (#1443).
    let y = city::ground(X, Z) + 100;
    let at = [X, y, Z];
    let near = [X, y + 6, Z];
    let high = [X, y + 32, Z];
    for (mat, radius, shop, remote_falls) in [
        (GLASS, 1, true, false), (WOOD, 1, true, false), (BRICK, 1, true, true),
        (GLASS, 2, true, true), (GLASS, 1, false, true), (WOOD, 1, false, true),
    ] {
        let mut b = Bodies::new();
        let source = Edit::Runs(vec![
            Run { x0: X, x1: X + 1, y, z: Z, kind: kind(mat, OWN) },
            Run { x0: X, x1: X + 1, y: y + 1, z: Z, kind: kind(GLASS, OWN) },
        ]);
        if shop { b.ground.push_walk_in(source, None); } else { b.ground.push(source, false, None); }
        for (centre, mat) in [(near, GLASS), (high, WOOD)] {
            b.ground.push(Edit::Ball { centre, radius: 1, kind: kind(mat, OWN) }, false, None);
        }
        let cell = |b: &mut Bodies, p| b.ground.region(p, [1; 3]).cells[0];
        assert_eq!(cell(&mut b, high), kind(WOOD, OWN));
        b.blast(at, radius, None, false);
        for _ in 0..90 {
            b.out.clear();
            b.advance(1.0 / 60.0);
        }
        assert_eq!(cell(&mut b, at), 0);
        assert_eq!(cell(&mut b, near), 0);
        assert_eq!(cell(&mut b, high) == 0, remote_falls, "material {mat}, radius {radius}, shop {shop}");
    }
}

#[test]
fn only_the_original_display_cells_survive_retiring_a_mixed_release() {
    let mut b = Bodies::new();
    let y = city::ground(X, Z) + 100;
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let row = |x0, x1| Run { x0: X + x0, x1: X + x1, y, z: Z, kind: stock };
    b.ground.push_walk_in(Edit::Runs(vec![row(0, 4)]), None);
    // The same polish outside the shell and an ordinary edit inside it
    // look identical to the eye. Only the two untouched spans are stock.
    b.ground.push(Edit::Runs(vec![row(1, 2), row(4, 5)]), false, None);
    b.take(Vec::new(), vec![row(0, 5)], None, 0);
    let edits = &b.ground.edits;
    assert_eq!(edits.len(), 4, "separate solver serials for stock and ordinary debris");
    assert_eq!((b.ground.edit_serial(2), b.ground.edit_serial(3)), (1, 2));
    assert!(b.ground.edit_is_transient(2));
    assert!(!b.ground.edit_is_transient(3));
    let Edit::Runs(runs) = &edits[2] else { panic!("expected transient rows") };
    assert_eq!(runs.iter().map(|r| (r.x0-X, r.x1-X)).collect::<Vec<_>>(), [(1, 2), (4, 5)]);
    let Edit::Boxes(cuts) = &edits[3] else { panic!("expected permanent cuts") };
    assert_eq!(cuts.iter().map(|c| (c.x0-X, c.x1-X)).collect::<Vec<_>>(), [(0, 1), (2, 4)]);
    b.ground.clear_edit(2);
    assert_eq!(b.ground.region([X, y, Z], [5, 1, 1]).cells, [0, stock, 0, 0, stock]);
}

fn display_cut_count(b: &Bodies) -> usize {
    let (mut n, mut i) = (0, 0);
    while i < b.out.len() {
        n += usize::from(b.out[i] == DISPLAY_CUT);
        i += 2 + b.out[i + 1] as usize;
    }
    n
}

#[test]
fn recovering_a_chip_takes_only_remaining_display_glass_once() {
    let mut b = Bodies::new();
    let y = city::ground(X, Z) + 100;
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let row = |x, y| Run { x0: x, x1: x + 1, y, z: Z, kind: stock };
    b.ground.push_walk_in(Edit::Runs((y..y + 5).map(|h| row(X, h)).collect()), None);
    let at = [X, y, Z];
    // A player's own glass edit is loose too. It must survive recovery.
    b.ground.push(Edit::Runs(vec![row(X + 4, y + 3)]), false, None);
    let glass = |b: &mut Bodies, x| b.ground.region([x, y + 3, Z], [1; 3]).cells[0];
    assert_eq!(glass(&mut b, X), stock);
    b.replay_display_blast(at, 1);
    drain_display(&mut b);
    assert_eq!(glass(&mut b, X), 0);
    assert_eq!(glass(&mut b, X + 4), stock);
    assert_eq!(b.ground.edits.len(), 4);
    assert!(!b.ground.edit_is_transient(3));
    assert!(b.list.is_empty());
    assert_eq!(display_cut_count(&b), 1);
    b.out.clear();
    b.replay_display_blast(at, 1);
    drain_display(&mut b);
    assert_eq!(display_cut_count(&b), 0);
    assert_eq!(b.ground.edits.len(), 5, "a second crater adds no second cut");
}

#[test]
fn trim_follows_the_ragged_edge_of_a_blast_in_wood() {
    let at = [713, 800, 4060];
    let wood = kind(WOOD, OWN);
    for radius in [1, 2, 12] {
        let mut b = Bodies::new();
        b.ground.push(Edit::Ball { centre: at, radius, kind: 0 }, false, None);
        for dy in -18..=18 {
            for dx in -18..=18 {
                let p = [at[0] + dx, at[1] + dy, at[2]];
                let hit = |q: [i32; 3]| crate::scratch::blown(q.map(i64::from), wood, at.map(i64::from), radius.into(), crate::scratch::lumps(&at));
                assert_eq!(b.ground.trim_edited(p, p), hit(p), "cell {p:?} radius {radius}");
                let end = [p[0] + 3, p[1], p[2]];
                let any = (p[0]..=end[0]).any(|x| hit([x, p[1], p[2]]));
                assert_eq!(b.ground.trim_edited(p, end), any, "strip {p:?} radius {radius}");
            }
        }
    }
}

#[test]
fn a_live_display_check_rechecks_a_pillar_installed_after_gathering() {
    let at = [700, 800, 4060];
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    for (repair, force) in [(false, false), (true, false), (true, true)] {
        let mut b = Bodies::new();
        b.tier = Tier::Phone;
        b.ground.push_walk_in(Edit::Boxes(vec![BoxRun {
            x0: 700, x1: 701, y0: 803, y1: 805, z0: 4060, z1: 4061, kind: stock,
        }]), None);
        b.release_box(at, 2, [64, 96, 64], 5);
        let (ready, _, _) = Bodies::gather_support_job_slice(
            &mut b.support_jobs[0], &mut b.ground, usize::MAX, usize::MAX, false, true,
        );
        assert!(ready);
        if repair {
            b.ground.push(Edit::Boxes(vec![BoxRun {
                x0: 700, x1: 701, y0: 740, y1: 803, z0: 4060, z1: 4061, kind: kind(BRICK, OWN),
            }]), false, None);
        }
        if force { b.finish_front_support_job(); }
        drain_display(&mut b);
        assert_eq!(b.ground.region([700, 803, 4060], [1; 3]).cells[0], if repair { stock } else { 0 });
    }
}

#[test]
fn a_replayed_chip_waits_for_a_prop_and_never_releases_ordinary_wood() {
    let at = [700, 800, 4060];
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let wood = kind(WOOD, OWN);
    for (repair, gathered, force) in [(true, false, false), (false, true, false), (true, true, false), (true, true, true)] {
        let mut b = Bodies::new();
        b.tier = Tier::Phone;
        b.ground.push_walk_in(Edit::Boxes(vec![
            BoxRun { x0: 700, x1: 701, y0: 800, y1: 805, z0: 4060, z1: 4061, kind: stock },
            BoxRun { x0: 704, x1: 705, y0: 803, y1: 805, z0: 4060, z1: 4061, kind: wood },
        ]), None);
        b.replay_display_blast(at, 1);
        assert_eq!(b.display_status(), 1);
        assert!(b.busy() > 0);
        if gathered {
            // A cold slice can return after the last sector but before the solve.
            b.resume_display_locals();
            let (ready, _, _) = Bodies::gather_support_job_slice(
                &mut b.support_jobs[0], &mut b.ground, usize::MAX, usize::MAX, false, true,
            );
            assert!(ready);
        }
        if repair {
            b.ground.push(Edit::Boxes(vec![BoxRun {
                x0: 700, x1: 701, y0: 740, y1: 803, z0: 4060, z1: 4061, kind: kind(BRICK, OWN),
            }]), false, None);
        }
        if force { b.finish_front_support_job(); }
        drain_display(&mut b);
        assert_eq!(b.ground.region([700, 803, 4060], [1; 3]).cells[0], if repair { stock } else { 0 });
        assert_eq!(b.ground.region([704, 803, 4060], [1; 3]).cells[0], wood);
        assert!(b.list.is_empty());
        assert_eq!(b.display_status(), 0);
    }
}

#[test]
fn a_phone_rehire_bounds_local_work_without_deciding_before_replay_finishes() {
    let mut b = Bodies::new();
    b.tier = Tier::Phone;
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    for i in 0..=DISPLAY_HIT_LIMIT {
        let x = 700 + 32 * i as i32;
        b.ground.push_walk_in(Edit::Boxes(vec![BoxRun {
            x0: x, x1: x + 1, y0: 800, y1: 805, z0: 4060, z1: 4061, kind: stock,
        }]), None);
        b.replay_display_blast([x, 800, 4060], 1);
    }
    assert_eq!(display_cut_count(&b), 0);
    assert_eq!(b.display_locals.len(), DISPLAY_HIT_LIMIT);
    assert_eq!(b.display_status(), 2);
    assert_eq!(b.display_status(), 1);
    for _ in 0..240 {
        b.advance(1.0 / 60.0);
        assert!(b.support_jobs.len() <= 4);
        if !b.display_support_pending() { break; }
        assert!(b.busy() > 0);
    }
    assert_eq!(b.display_status(), 0);
    assert_eq!(display_cut_count(&b), DISPLAY_HIT_LIMIT);
    assert!(b.list.is_empty());
}

#[test]
fn a_replacement_cap_wins_even_before_the_page_hears_the_display_cut() {
    let y = city::ground(X, Z) + 100;
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let row = |y, kind| Run { x0: X, x1: X + 1, y, z: Z, kind };
    for heard_reply in [false, true] {
        for fitted in [false, true] {
            let mut b = Bodies::new();
            b.ground.push_walk_in(Edit::Runs((y..y + 5).map(|h| row(h, stock)).collect()), None);
            b.blast([X, y, Z], 1, None, false);
            assert_eq!(b.ground.own(), 1);
            let cap = Edit::Runs(vec![row(y + 4, kind(WOOD, OWN))]);
            let after = Some(usize::from(heard_reply));
            if fitted { b.ground.push_walk_in(cap, after); } else { b.ground.push(cap, false, after); }
            let cells = b.ground.region([X, y + 3, Z], [1, 2, 1]).cells;
            assert_eq!(&cells[..2], &[0, kind(WOOD, OWN)], "heard {heard_reply}, fitted {fitted}");
        }
    }
}

#[test]
fn a_wider_blast_recovers_display_glass_beyond_the_chip_box() {
    let y = city::ground(X, Z) + 100;
    let at = [X, y, Z];
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let beyond = [X + 18, y, Z];
    let shell = || Edit::Runs(vec![Run { x0: X, x1: X + 19, y, z: Z, kind: stock }]);
    for tier in [Tier::Desktop, Tier::Phone] {
        let mut live = Bodies::new();
        live.tier = tier;
        live.ground.push_walk_in(shell(), None);
        live.blast(at, 2, None, false);
        for _ in 0..90 { live.advance(1.0 / 60.0); }
        assert_eq!(live.ground.region(beyond, [1; 3]).cells[0], 0);
        let mut recovered = Bodies::new();
        recovered.tier = tier;
        recovered.ground.push_walk_in(shell(), None);
        assert_eq!(recovered.ground.region(beyond, [1; 3]).cells[0], stock);
        recovered.replay_display_blast(at, 2);
        drain_display(&mut recovered);
        assert_eq!(recovered.ground.region(beyond, [1; 3]).cells[0], 0);
        assert!(recovered.list.is_empty());
        assert_eq!(display_cut_count(&recovered), 1);
    }
}

#[test]
fn an_unheard_mixed_release_only_yields_the_repaired_display_cells() {
    let y = city::ground(X, Z) + 100;
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let wood = kind(WOOD, OWN);
    let row = |x0, x1, kind| Run { x0: X + x0, x1: X + x1, y, z: Z, kind };
    for fitted in [false, true] {
        let mut b = Bodies::new();
        b.ground.push_walk_in(Edit::Runs(vec![row(0, 1, wood), row(1, 4, stock)]), None);
        b.take(Vec::new(), vec![row(0, 1, wood), row(1, 4, stock)], None, 0);
        assert_eq!(b.ground.own(), 2);
        assert_eq!(b.ground.region([X, y, Z], [4, 1, 1]).cells, [0; 4]);
        // One repair touches the ordinary removal and the middle of the display cut.
        let repair = Edit::Runs(vec![row(0, 1, wood), row(2, 3, wood)]);
        if fitted { b.ground.push_walk_in(repair, Some(0)); } else { b.ground.push(repair, false, Some(0)); }
        assert_eq!(b.ground.region([X, y, Z], [4, 1, 1]).cells, [0, 0, wood, 0]);
        assert_eq!(b.ground.own(), 2, "clipping must not invent solver serials");
        assert_eq!(b.ground.walk_in_kind([X + 2, y, Z]), fitted.then_some(wood));
    }
}

#[test]
fn a_replayed_radius_one_hit_uses_the_same_material_test_as_the_live_hit() {
    let y = city::ground(X, Z) + 100;
    let at = [X, y, Z];
    let beyond = [X + 18, y, Z];
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let row = |x, kind| Run { x0: x, x1: x + 1, y, z: Z, kind };
    // An adjacent brick survives a chip. Only the materials actually removed count.
    for (impact, neighbour, fitted, stays) in [
        (BRICK, GLASS, true, false), (GLASS, BRICK, true, true),
        (GLASS, WOOD, true, true), (GLASS, WOOD, false, false),
    ] {
        let mut live = Bodies::new();
        let mut replay = Bodies::new();
        for b in [&mut live, &mut replay] {
            let hit = Edit::Runs(vec![row(X, kind(impact, OWN)), row(X + 1, kind(neighbour, OWN))]);
            if fitted { b.ground.push_walk_in(hit, None); } else { b.ground.push(hit, false, None); }
            b.ground.push_walk_in(Edit::Runs(vec![row(X + 18, stock)]), None);
        }
        live.blast(at, 1, None, false);
        for _ in 0..90 { live.advance(1.0 / 60.0); }
        replay.replay_display_blast(at, 1);
        drain_display(&mut replay);
        let expected = live.ground.region(beyond, [1; 3]).cells[0];
        assert_eq!(expected == stock, stays, "impact {impact} neighbour {neighbour}");
        assert_eq!(replay.ground.region(beyond, [1; 3]).cells[0], expected, "impact {impact} neighbour {neighbour}");
    }
}

#[test]
fn wide_replay_recovers_distant_stock_without_throwing_the_shelf_again() {
    let at = [160, 800, 160];
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let wood = kind(WOOD, OWN);
    for tier in [Tier::Phone, Tier::Desktop] {
        // A floating shelf reaches through the narrow scan's side wall.
        // Only the delayed wide scan can see that neither end is held.
        let mut b = Bodies::new();
        b.tier = tier;
        b.ground.push_walk_in(Edit::Boxes(vec![
            BoxRun { x0: 180, x1: 256, y0: 800, y1: 808, z0: 160, z1: 168, kind: wood },
            BoxRun { x0: 244, x1: 248, y0: 804, y1: 808, z0: 160, z1: 164, kind: stock },
        ]), None);
        b.replay_display_blast(at, 12);
        // A still-undecided wide scan must see repairs in the rest of
        // the replay before it may release the glass.
        assert!(b.display_support_pending());
        assert_eq!(b.ground.region([244, 805, 161], [1; 3]).cells[0], stock);
        drain_display(&mut b);
        assert_eq!(b.ground.region([244, 805, 161], [1; 3]).cells[0], 0);
        assert_eq!(b.ground.region([244, 802, 161], [1; 3]).cells[0], wood);
        assert!(b.list.is_empty());
        assert_eq!(display_cut_count(&b), 1);
    }
}

#[test]
fn a_phone_burst_finishes_every_wide_display_check_before_acknowledging() {
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let wood = kind(WOOD, OWN);
    for replay in [true, false] {
        let mut b = Bodies::new();
        b.tier = Tier::Phone;
        let shops = [160, 608, 1056];
        for x in shops {
            b.ground.push_walk_in(Edit::Boxes(vec![
                BoxRun { x0: x + 20, x1: x + 96, y0: 800, y1: 808, z0: 160, z1: 168, kind: wood },
                BoxRun { x0: x + 84, x1: x + 88, y0: 804, y1: 808, z0: 160, z1: 164, kind: stock },
            ]), None);
            let at = [x, 800, 160];
            if replay { b.replay_display_blast(at, 12); } else { b.blast(at, 12, None, false); }
            assert!(b.far.len() <= 2);
        }
        // Even if the recent impacts roll over, each waiting shelf still
        // needs the original point that made its loose blocks eligible.
        if !replay {
            for _ in 0..48 { b.ask_far([1600, 800, 160], 12); }
        }
        for _ in 0..480 {
            assert!(b.far.len() <= 2);
            if !b.display_support_pending() { break; }
            b.advance(1.0 / 60.0);
        }
        assert!(!b.display_support_pending(), "display checks did not drain");
        for x in shops {
            assert_eq!(b.ground.region([x + 84, 805, 161], [1; 3]).cells[0], 0, "missed shop {x}, replay {replay}");
            if replay { assert_eq!(b.ground.region([x + 84, 802, 161], [1; 3]).cells[0], wood); }
        }
    }
}

#[test]
fn a_shot_through_an_old_hole_brings_nothing_down() {
    // A brick ledge that the support rule would let go, were it asked: what a house over a hollow shop is like (#2504).
    let ledge = kind(crate::kinds::BRICK, OWN);
    for (block, falls) in [(false, false), (true, true)] {
        let mut b = Bodies::new();
        let at = [160, 800, 160];
        b.ground.push(Edit::Boxes(vec![BoxRun { x0: 170, x1: 186, y0: 830, y1: 834, z0: 156, z1: 164, kind: ledge }]), false, None);
        if block { b.ground.push(Edit::Boxes(vec![BoxRun { x0: 158, x1: 163, y0: 798, y1: 803, z0: 158, z1: 163, kind: ledge }]), false, None); }
        b.blast(at, 1, None, false);
        for _ in 0..120 { b.advance(1.0 / 60.0); }
        assert_eq!(b.ground.region([176, 831, 160], [1; 3]).cells[0] == 0, falls, "hit on brick: {block}");
    }
}

/// A brick house 40 cells wide and deep and 90 high on the ground, and a shop's room that takes all of its ground floor
/// but a post at one corner: more than the rule for what stands lets hang (#2504).
fn house_over_a_shop(tier: Tier, shop: bool) -> (Bodies, i32) {
    let mut b = Bodies::new();
    b.tier = tier;
    let y = city::ground(X + 20, Z + 20);
    let brick = kind(BRICK, OWN);
    let whole = BoxRun { x0: X, x1: X + 40, y0: y - 6, y1: y + 90, z0: Z, z1: Z + 40, kind: brick };
    b.ground.push(Edit::Boxes(vec![whole]), false, None);
    if shop {
        let wood = kind(WOOD, OWN);
        b.ground.push_walk_in(Edit::Boxes(vec![
            BoxRun { x0: X, x1: X + 37, y0: y, y1: y + 30, z0: Z, z1: Z + 40, kind: 0 },
            // A shelf that stands on its own foot.
            BoxRun { x0: X + 10, x1: X + 11, y0: y, y1: y + 9, z0: Z + 20, z1: Z + 21, kind: wood },
            BoxRun { x0: X + 6, x1: X + 16, y0: y + 9, y1: y + 10, z0: Z + 20, z1: Z + 21, kind: wood },
        ]), None);
    }
    (b, y)
}

fn bricks_above(b: &mut Bodies, y: i32) -> usize {
    b.ground.region([X, y + 30, Z], [40, 60, 40]).cells.iter().filter(|&&k| k != 0).count()
}

fn pass(b: &mut Bodies, seconds: i32) {
    for _ in 0..seconds * 60 {
        b.out.clear();
        b.advance(1.0 / 60.0);
    }
}

#[test]
fn a_house_over_a_shop_stands_and_falls_as_one_without() {
    for tier in [Tier::Desktop, Tier::Phone] {
        let mut lost = Vec::new();
        for shop in [false, true] {
            let (mut b, y) = house_over_a_shop(tier, shop);
            let before = bricks_above(&mut b, y);
            b.blast([X, y + 60, Z + 20], 1, None, false);
            pass(&mut b, 8);
            lost.push(before - bricks_above(&mut b, y));
            assert!(b.support_jobs.is_empty(), "{tier:?}: the house is asked about without end");
        }
        assert_eq!(lost[0], lost[1], "{tier:?}: a chip from the upstairs wall, without and with a shop below");
        assert!(lost[0] < 30, "{tier:?}: a chip took {} cells", lost[0]);
    }
}

#[test]
fn a_house_over_a_shop_comes_down_when_its_foot_is_cut_away() {
    for shop in [false, true] {
        let (mut b, y) = house_over_a_shop(Tier::Desktop, shop);
        let before = bricks_above(&mut b, y);
        b.ground.push(Edit::Boxes(vec![BoxRun { x0: X, x1: X + 40, y0: y - 6, y1: y + 28, z0: Z, z1: Z + 40, kind: 0 }]), false, None);
        // In the middle: a house that runs out of the box asked about is held by its side.
        b.blast([X + 20, y + 32, Z + 20], 3, None, false);
        // Measure release before the falling storeys land. After eight
        // seconds the pile can fill part of the original upper floors.
        pass(&mut b, 1);
        let left = bricks_above(&mut b, y);
        assert!(left * 4 < before, "shop {shop}: {left} of {before} cells still attached");

        // After landing, check the cut itself. No occupied column above
        // the cut should still have the entire gap open underneath it.
        pass(&mut b, 7);
        let block = b.ground.region([X, y - 6, Z], [40, 96, 40]);
        let (cut, above) = block.cells.split_at(34 * 40 * 40);
        for i in 0..40 * 40 {
            let empty = |cells: &[Kind]| cells[i..].iter().step_by(40 * 40).all(|&k| k == 0);
            assert!(!empty(cut) || empty(above), "shop {shop}: column {i} hangs over the cut");
        }
    }
}

#[test]
fn a_shelf_in_a_shop_falls_though_the_house_over_it_stands() {
    let (mut b, y) = house_over_a_shop(Tier::Desktop, true);
    let before = bricks_above(&mut b, y);
    let shelf = [X + 7, y + 9, Z + 20];
    assert!(b.ground.solid(shelf[0], shelf[1], shelf[2]));
    // A hit too wide to be a chip, on its foot.
    b.blast([X + 10, y + 3, Z + 20], 3, None, false);
    pass(&mut b, 8);
    assert!(!b.ground.solid(shelf[0], shelf[1], shelf[2]), "the shelf hangs over nothing");
    assert_eq!(bricks_above(&mut b, y), before);
}

#[test]
fn a_splinter_in_an_old_hole_is_still_the_shops() {
    let (mut b, y) = house_over_a_shop(Tier::Desktop, true);
    let at = [X + 10, y + 5, Z + 20];
    assert!(b.ground.walk_in_fitting(at));
    b.ground.push(Edit::Ball { centre: at, radius: 1, kind: 0 }, false, None);
    let splinter = |kind| Edit::Boxes(vec![BoxRun { x0: at[0], x1: at[0] + 1, y0: at[1], y1: at[1] + 1, z0: at[2], z1: at[2] + 1, kind }]);
    b.ground.push(splinter(kind(WOOD, OWN) | crate::kinds::RUBBLE), true, None);
    assert!(b.ground.walk_in_fitting(at), "a splinter lying in it");
    b.ground.push(splinter(kind(WOOD, OWN)), false, None);
    assert!(!b.ground.walk_in_fitting(at), "what a player built there");
}

#[test]
fn an_unstocked_room_does_not_extend_the_phone_queue() {
    let mut b = Bodies::new();
    b.tier = Tier::Phone;
    for x in [160, 608, 1056] {
        b.ground.push_walk_in(Edit::Runs(vec![Run { x0: x, x1: x + 1, y: 800, z: 160, kind: kind(GLASS, 109) }]), None);
        b.ask_far([x, 800, 160], 12);
    }
    assert_eq!(b.far.len(), 2);
    assert_eq!(b.display_impact_count(), 0);
}

#[test]
fn a_cleave_box_keeps_loose_stock_with_its_transient_kerf() {
    let mut b = Bodies::new();
    let at = [160, 800, 160];
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    b.ground.push_walk_in(Edit::Runs(vec![Run { x0: 160, x1: 161, y: 800, z: 160, kind: stock }]), None);
    b.cleave_box([152, 792, 152], [16; 3], 0.0);
    assert_eq!(b.ground.region(at, [1; 3]).cells[0], 0);
    assert!(b.ground.edit_is_transient(1), "Cleave has no crater to replay after a worker loss");
    b.ground.clear_edit(1);
    assert_eq!(b.ground.region(at, [1; 3]).cells[0], stock);
}

fn resume_displaced_display(shelf: BoxRun) -> Bodies {
    let mut b = Bodies::new();
    b.tier = Tier::Phone;
    let y1 = shelf.y1;
    b.ground.push_walk_in(Edit::Boxes(vec![
        shelf,
        BoxRun { x0: 244, x1: 248, y0: y1 - 4, y1, z0: 160, z1: 164, kind: kind(GLASS, 109) | crate::kinds::POLISHED },
    ]), None);
    // C displaces B, then A finishes and lets B resume.
    for x in [160, 608, 1056] { b.ask_far([x, 800, 160], 12); }
    b.far[0].wait = 0.0;
    b.far(usize::MAX);
    assert!(b.far.iter().any(|job| job.display_only));
    b
}

fn drain_display(b: &mut Bodies) {
    for _ in 0..180 {
        if !b.display_locals.is_empty() || !b.support_jobs.is_empty() {
            b.advance(1.0 / 60.0);
            continue;
        }
        for job in &mut b.far { job.wait = 0.0; }
        b.far(usize::MAX);
        if !b.display_support_pending() { return; }
    }
    panic!("display work did not finish");
}

fn shared_display_box(wave: bool) {
    let wood = kind(WOOD, OWN);
    let mut b = resume_displaced_display(BoxRun { x0: 180, x1: 256, y0: 800, y1: 808, z0: 160, z1: 168, kind: wood });
    // Only the new hit reaches this separate piece. Both centres snap
    // to the same wide box, but the old hit may only remove glass.
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: 96, x1: 116, y0: 800, y1: 808, z0: 120, z1: 132, kind: wood }]), false, None);
    let at = [128, 800, 128];
    if wave { b.schedule_far([0, 704, 0], at, 32, false, true); }
    else { b.ask_far(at, 12); }
    drain_display(&mut b);
    assert_eq!(b.ground.region([108, 801, 124], [1; 3]).cells[0], 0, "ordinary collapse lost");
    assert_eq!(b.ground.region([244, 805, 161], [1; 3]).cells[0], 0, "loose display retained");
    assert_eq!(b.ground.region([244, 801, 161], [1; 3]).cells[0], wood, "displaced check made rubble");
}

#[test]
fn display_recovery_keeps_an_ordinary_wave_in_the_same_box() { shared_display_box(true); }

#[test]
fn display_recovery_cannot_turn_into_rubble_on_a_later_hit() { shared_display_box(false); }

#[test]
fn an_already_waiting_neighbour_keeps_the_displaced_impact() {
    neighbour_scan(false);
    neighbour_scan(true);
}

fn neighbour_scan(restart: bool) {
    let mut b = Bodies::new();
    b.tier = Tier::Phone;
    b.ground.push_walk_in(Edit::Boxes(vec![
        BoxRun { x0: 164, x1: 176, y0: 800, y1: 808, z0: 156, z1: 164, kind: kind(WOOD, OWN) },
        BoxRun { x0: 164, x1: 168, y0: 808, y1: 812, z0: 156, z1: 160, kind: kind(GLASS, 109) | crate::kinds::POLISHED },
    ]), None);
    // The middle job sees the wood but only the first impact reaches it.
    for x in [191, 220, 1056] { b.ask_far([x, 800, 160], 12); }
    assert_eq!(b.far[0].low, [64, 704, 0]);
    if restart { b.ask_far([220, 800, 160], 12); }
    drain_display(&mut b);
    assert_eq!(b.ground.region([170, 801, 161], [1; 3]).cells[0], 0, "neighbour lost its impact");
    assert!(!b.list.is_empty());
}

#[test]
fn display_recovery_rechecks_support_below_the_current_slab() {
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    let mut b = resume_displaced_display(BoxRun { x0: 24, x1: 296, y0: 800, y1: 816, z0: 24, z1: 296, kind: kind(WOOD, OWN) });
    b.far(usize::MAX);
    let next = b.far.iter().find_map(|f| f.found.as_ref()).unwrap().part.low[1];
    assert!((804..=812).contains(&next));
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: 240, x1: 252, y0: 704, y1: 800, z0: 156, z1: 168, kind: kind(ROCK, OWN) }]), false, None);
    drain_display(&mut b);
    assert_eq!(b.ground.region([244, 813, 161], [1; 3]).cells[0], stock, "new support was ignored");
    assert!(b.list.is_empty());
}

#[test]
fn display_recovery_advances_through_retained_wood_on_a_phone() {
    let wood = kind(WOOD, OWN);
    let mut b = resume_displaced_display(BoxRun { x0: 24, x1: 296, y0: 800, y1: 816, z0: 24, z1: 296, kind: wood });
    b.far(usize::MAX);
    let next = b.far.iter().find_map(|f| f.found.as_ref()).unwrap().part.low[1];
    // A second eviction gives the buffer back but keeps the exact height.
    b.ask_far([1504, 800, 160], 12);
    assert_eq!(b.display_passes[0].from_y, next);
    drain_display(&mut b);
    assert_eq!(b.ground.region([244, 813, 161], [1; 3]).cells[0], 0);
    assert_eq!(b.ground.region([244, 801, 161], [1; 3]).cells[0], wood);
    assert_eq!(b.ground.own(), 1);
    assert!(b.list.is_empty());
}

#[test]
fn display_recovery_bounds_both_distinct_boxes_and_coalesced_impacts() {
    for step in [1, 448] {
        let mut b = Bodies::new();
        b.tier = Tier::Phone;
        for i in 0..64 {
            let x = 160 + step * i;
            let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
            b.ground.push_walk_in(Edit::Runs(vec![Run { x0: x, x1: x + 1, y: 800, z: 160, kind: stock }]), None);
            b.ask_far([x, 800, 160], 12);
        }
        let count = b.display_impact_count();
        assert_eq!(count, DISPLAY_HIT_LIMIT, "retained {count} impacts");
        assert_eq!(b.display_status(), 2, "the burst is incomplete");
        assert_eq!(b.display_status(), 1, "report overflow once, keep processing");
        assert!(b.far.len() <= 2);
    }
}

#[test]
fn tower_slab_is_transient_even_if_it_crosses_a_stocked_room() {
    let mut b = Bodies::new();
    let at = [160, 800, 160];
    let stock = kind(GLASS, 109) | crate::kinds::POLISHED;
    b.ground.push_walk_in(Edit::Runs(vec![Run { x0: 160, x1: 161, y: 800, z: 160, kind: stock }]), None);
    b.tall_far.push(TallFar { low: [0, 704, 0], wait: 0.25, blocks: None, next_col: 0, next_sy: 0,
        recheck: false, recheck_low: None, cascade: false, cleave: None });
    assert!(!b.display_support_pending());
    // TallFar clears whole boxes and has no per-cell material provenance.
    b.change_boxes(vec![BoxRun { x0: 160, x1: 168, y0: 800, y1: 808, z0: 160, z1: 168, kind: 0 }]);
    assert_eq!(b.ground.region(at, [1; 3]).cells[0], 0);
    assert!(b.ground.edit_is_transient(1));
    b.ground.clear_edit(1);
    assert_eq!(b.ground.region(at, [1; 3]).cells[0], stock);
}

fn body_has_support_under(bodies: &mut Bodies, idx: usize) -> bool {
    let origin = bodies.origin;
    let b = &bodies.list[idx];
    let r = b.aabb();
    // Check world cells beneath any collision point of the body.
    for &p_local in &b.points {
        let p = add(b.pos, turn(b.rot, p_local));
        for dy in [0.75f32, 1.25] {
            let c = origin.cell([p[0], p[1] - dy, p[2]]);
            if bodies.ground.stops(c[0], c[1], c[2]) {
                return true;
            }
        }
    }
    // Check any other body beneath or propping this body.
    let below = Aabb::new(
        [r.min[0] - 0.75, r.min[1] - 1.25, r.min[2] - 0.75],
        [r.max[0] + 0.75, r.max[1] + 0.25, r.max[2] + 0.75],
    );
    let my_id = bodies.list[idx].id;
    let my_pos_y = bodies.list[idx].pos[1];
    bodies.list.iter().any(|other| {
        other.id != my_id
            && below.intersects(&other.aabb())
            && other.aabb().min[1] < my_pos_y + 0.5
    })
}

#[test]
fn six_blasts_on_four_storey_block_leave_no_hanging_debris() {
    let g = city::ground(X, Z);
    let mut bodies = Bodies::new();
    // 4-storey hollow masonry block (floors every 35 cells = 3.5 m, 140 cells = 14 m tall).
    let low = [X - 40, g + 1, Z - 40];
    let size = [80, 140, 80];
    cleave_building(&mut bodies, low, size);

    // Six blasts within 10 s of sim time across the walls and base of the 4-storey block.
    let blasts: [[i32; 3]; 6] = [
        [X - 38, g + 18, Z - 20],
        [X - 10, g + 18, Z - 38],
        [X + 20, g + 22, Z - 38],
        [X + 38, g + 50, Z - 10],
        [X - 30, g + 12, Z - 30],
        [X + 10, g + 14, Z + 38],
    ];

    let dt = 1.0 / 60.0;
    let mut hung_secs: Map<u32, f32> = Map::default();
    let mut worst_hung: (f32, u32, [f64; 3], V) = (0.0, 0, [0.0; 3], [0.0; 3]);
    let mut peak_bodies = 0usize;

    let mut step_and_check = |bodies: &mut Bodies, steps: usize| {
        for tick in 0..steps {
            bodies.out.clear();
            bodies.advance(dt);
            peak_bodies = peak_bodies.max(bodies.list.len());
            if tick % 6 == 0 {
                let unsup = bodies.asleep_unsupported();
                assert_eq!(
                    unsup, 0,
                    "unsupported sleeper during barrage (at={:?})",
                    bodies.unsupported_at
                );
            }
            // Track awake non-living bodies with |vel| < 0.5 cells/s and nothing under them.
            let live_ids: Vec<u32> = bodies.list.iter().map(|b| b.id).collect();
            hung_secs.retain(|id, _| live_ids.contains(id));
            for i in 0..bodies.list.len() {
                let (id, awake_debris, speed_sq, vel, pos) = {
                    let b = &bodies.list[i];
                    (b.id, !b.asleep && b.live.is_none(), dot(b.vel, b.vel), b.vel, bodies.place_of(b))
                };
                if awake_debris && speed_sq < 0.25 && !body_has_support_under(bodies, i) {
                    let entry = hung_secs.entry(id).or_insert(0.0);
                    *entry += dt;
                    if *entry > worst_hung.0 {
                        worst_hung = (*entry, id, pos, vel);
                    }
                } else {
                    hung_secs.remove(&id);
                }
            }
        }
    };

    // Drop six blasts 1.5 s apart (total 9.0 s < 10 s of sim time).
    for &at in &blasts {
        bodies.blast(at, 16, None, true);
        step_and_check(&mut bodies, 90);
    }
    // Step 10 s more with advance(1/60).
    step_and_check(&mut bodies, 600);

    assert!(peak_bodies >= 40, "barrage should spawn >= 40 live bodies (peak={peak_bodies})");
    assert_eq!(
        bodies.asleep_unsupported(),
        0,
        "no sleeper may remain unsupported (at={:?})",
        bodies.unsupported_at
    );
    assert!(
        worst_hung.0 <= 2.0,
        "awake non-living body {} hung with |vel|<0.5 and nothing under it for {:.2} s (pos={:?}, vel={:?})",
        worst_hung.1,
        worst_hung.0,
        worst_hung.2,
        worst_hung.3,
    );
    assert_eq!(bodies.dropped_seconds, 0.0, "uncapped 60 Hz advance drops zero time");
}

#[test]
fn capped_advance_records_dropped_seconds() {
    let g = city::ground(X, Z);
    let mut bodies = Bodies::new();

    // 1. Uncapped step and invalid/zero inputs drop 0 s.
    bodies.advance(1.0 / 60.0);
    assert_eq!(bodies.last_dropped_dt, 0.0);
    assert_eq!(bodies.dropped_seconds, 0.0);
    bodies.advance(0.0);
    bodies.advance(-0.2);
    bodies.advance(f32::NAN);
    assert_eq!(bodies.last_dropped_dt, 0.0);
    assert_eq!(bodies.dropped_seconds, 0.0);

    // 2. Stall past the 0.1 s world_dt cap drops `dt - 0.1` seconds.
    bodies.advance(0.25);
    assert!((bodies.last_dt - 0.1).abs() < 1e-6, "world_dt capped at 0.1 s");
    assert!((bodies.last_dropped_dt - 0.15).abs() < 1e-6, "dropped 0.15 s, got {}", bodies.last_dropped_dt);
    assert!((bodies.dropped_seconds - 0.15).abs() < 1e-6);

    // 3. Past MANY (48) awake bodies, world_dt caps at STEP * STEPS = 0.025 s and records the dropped remainder.
    let size = [4, 4, 4];
    for i in 0..=MANY {
        let bx = X + (i as i32 % 10) * 12;
        let bz = Z + (i as i32 / 10) * 12;
        let b = Body::new(i as u32 + 1, block(size, kind(WOOD, OWN)), size, [bx, g + 80, bz]).seat(bodies.origin);
        bodies.list.push(b);
    }
    bodies.next = MANY as u32 + 2;
    bodies.advance(0.08);
    let expected_world = STEP * STEPS;
    let expected_drop = 0.08 - expected_world;
    assert!((bodies.last_dt - expected_world).abs() < 1e-6, "busy world_dt capped at {expected_world}, got {}", bodies.last_dt);
    assert!((bodies.last_dropped_dt - expected_drop).abs() < 1e-6, "dropped {expected_drop}, got {}", bodies.last_dropped_dt);
    assert!(
        (bodies.dropped_seconds - (0.15 + f64::from(expected_drop))).abs() < 1e-5,
        "cumulative dropped_seconds must sum both caps, got {}",
        bodies.dropped_seconds
    );
}
