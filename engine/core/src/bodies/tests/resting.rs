use super::*;

#[test]
fn a_person_walks_across_poured_masonry() {
    use living::tests::{level, person, spot};
    let mut bodies = Bodies::new();
    let [x, y, z] = level(&mut bodies);
    let size = [10, 10, 12];
    for dx in [25, 45, 65] {
        let lo = [x + dx, y, z - 5];
        let hi = std::array::from_fn(|i| lo[i] + size[i] as i32);
        let brick = Body::new(1, block(size, kind(BRICK, OWN)), size, lo).seat(bodies.origin);
        bodies.pour(&brick, lo, hi, None);
    }
    let id = person(&mut bodies, [x, y, z], 45.0);
    let start = spot(&bodies, id);
    // Walking at a third of full speed (15 cells/s), ten metres takes 400 frames.
    let mut high = 0.0f32;
    for _ in 0..400 {
        bodies.walk(id, 0.0, 1.0 / 3.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        high = high.max(spot(&bodies, id)[1] - start[1]);
    }
    let walked = spot(&bodies, id)[0] - start[0];
    eprintln!("walked {walked} of 100 cells across rubble, rose {high} cells");
    assert!(walked >= 80.0, "walked only {walked} of 100 cells across rubble");
    assert!(high > 3.0, "the walker must go up and over the heaps");
}

/// A sector all of one kind is still there to read when 4,096 others have been asked about since the last
/// clearing out: the clearing out dropped the very sector that was being read (#264).
#[test]
fn a_sector_asked_for_after_thousands_is_read() {
    let mut b = Bodies::new();
    for i in 0..4200 {
        assert_eq!(b.ground.kind(X + i * 64, 60_000, Z), 0);
    }
}

#[test]
fn a_dropped_block_lies_on_the_street_cell_for_cell() {
    // Over a level stretch of the street. At `X`, `Z` a riser one cell high crosses it cornerwise, and a block
    // that lands across a riser lies tilted as a real one would, seven to nine degrees: at the edge of what
    // `squared` takes for square, so which it was hung on how it bounced.
    let level = |x: i32, z: i32| (-3..11).all(|dx| (-3..9).all(|dz| city::ground(x + dx, z + dz) == city::ground(x, z)));
    let z = (Z..Z + 400).find(|&z| level(X, z)).expect("a level stretch of the street");
    let ground = city::ground(X, z);
    let mut bodies = Bodies::new();
    let size = [8, 4, 6];
    bodies.list.push(Body::new(1, block(size, kind(CONCRETE, OWN)), size, [X, ground + 40, z]).seat(bodies.origin));
    let put = run(&mut bodies, 6.0);
    assert!(bodies.list.is_empty(), "the block did not come to rest in six seconds");
    let cells: i32 = put.iter().map(|r| r.x1 - r.x0).sum();
    assert_eq!(cells, 8 * 4 * 6, "a block lying square is put down cell for cell");
    let low = put.iter().map(|r| r.y).min().unwrap();
    assert_eq!(low, ground + 1, "it lies on the street, not in it or over it (street at {ground}): {:?}", put.iter().map(|r| r.y).collect::<std::collections::BTreeSet<_>>());
    assert!(put.iter().all(|r| r.y < ground + 10), "it lies flat or on its side, not on end in the air");
}

/// Across the riser at `X`, `Z` (two cells of it, one cell high, under one corner of the block) a block lies
/// tilted eight to ten degrees whether it is let fall 30 cm or 4 m: propped on the riser, not thrown askew by its
/// bounce (from 4 m it lands at 87 cells a second and leaves at 10, a hop of half a cell). That is more than
/// `squared` takes for square, so it is put down as it lies, a heap: whole but for the few cells cut along the
/// world's, on the street, with nothing of it left over air.
#[test]
fn a_block_dropped_across_a_riser_is_put_down_as_it_lies_with_nothing_under_it_empty() {
    if probe_shifted("#350: from some origins (0, 150; -300, 150) the block from 4 m rests flat on the riser, a cell high: its touches on exact cell faces go by the last bit of a place (#390)") {
        return;
    }
    let ground = city::ground(X, Z);
    assert!((0..8).any(|dx| (0..6).any(|dz| city::ground(X + dx, Z + dz) == ground + 1)), "a riser crosses under the block");
    for drop in [3, 40] {
        let mut bodies = Bodies::new();
        let size = [8, 4, 6];
        bodies.list.push(Body::new(1, block(size, kind(CONCRETE, OWN)), size, [X, ground + drop, Z]).seat(bodies.origin));
        let mut broke = false;
        let mut put: Vec<Run> = Vec::new();
        for _ in 0..360 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            broke |= has_record(&bodies.out, BROKE, 1);
            let (mut i, out) = (0, &bodies.out);
            while i < out.len() {
                let (tag, n) = (out[i], out[i + 1] as usize);
                if tag == EDIT {
                    put.extend(out[i + 8..i + 2 + n].as_chunks::<5>().0.iter().filter(|r| r[4] != 0).map(|r| Run { x0: r[0] as i32, x1: r[1] as i32, y: r[2] as i32, z: r[3] as i32, kind: r[4] as Kind }));
                }
                i += 2 + n;
            }
        }
        assert!(bodies.list.is_empty() && !broke, "let fall {drop} cells: the block came to rest in six seconds ({} bodies are left), whole (broke: {broke})", bodies.list.len());
        let cells: i32 = put.iter().map(|r| r.x1 - r.x0).sum();
        assert!((cells - 8 * 4 * 6).abs() <= 8 * 4 * 6 / 10, "let fall {drop} cells: {cells} cells of its 192 are put down");
        let (low, high) = (put.iter().map(|r| r.y).min().unwrap(), put.iter().map(|r| r.y).max().unwrap());
        assert!(low == ground + 1 && high <= ground + 6, "let fall {drop} cells: it lies on the street (at {ground}), from {low} to {high}");
        for r in &put {
            for x in r.x0..r.x1 {
                assert!(bodies.ground.solid(x, r.y - 1, r.z), "let fall {drop} cells: the cell at {x}, {}, {} has nothing under it", r.y, r.z);
            }
        }
    }
}

/// A wall of brick six metres long that stops leaning a third of the way over lies as a heap: nothing under any
/// cell of it is empty, no side of it is steeper than one in one, and little of it is lost.
#[test]
fn masonry_that_stops_askew_lies_as_a_heap() {
    use std::time::Instant;
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let size = [60, 30, 6];
    let mut wall = Body::new(1, block(size, kind(BRICK, OWN)), size, [X - 30, ground + 1, Z]).seat(bodies.origin);
    // Turned about its length, and a little about the way up, with its lowest corner on the street.
    let (a, b) = (0.3f32, 0.1f32);
    wall.rot = [a.sin(), b.sin(), 0.0, a.cos() * b.cos()];
    let l = wall.rot.iter().map(|v| v * v).sum::<f32>().sqrt();
    wall.rot = wall.rot.map(|v| v / l);
    let low = (0..8).map(|d| add(wall.pos, turn(wall.rot, sub([if d & 1 == 0 { 0.0 } else { 60.0 }, if d & 2 == 0 { 0.0 } else { 30.0 }, if d & 4 == 0 { 0.0 } else { 6.0 }], wall.com)))[1]).fold(f32::MAX, f32::min);
    wall.pos[1] += (ground + 1) as f32 - low;
    // It has been looked at for what sits (`sitting`) already: this is what did.
    wall.broken = 1;
    let t0 = Instant::now();
    bodies.rest(wall);
    let ms = t0.elapsed().as_secs_f32() * 1000.0;
    let (mut top, mut cells): (Map<[i32; 2], i32>, i32) = (Map::default(), 0);
    let (mut i, out) = (0, bodies.out.clone());
    while i < out.len() {
        let (tag, n) = (out[i], out[i + 1] as usize);
        if tag == EDIT {
            for r in out[i + 8..i + 2 + n].as_chunks::<5>().0 {
                for x in r[0] as i32..r[1] as i32 {
                    let (y, z) = (r[2] as i32, r[3] as i32);
                    cells += 1;
                    let t = top.entry([x, z]).or_insert(i32::MIN);
                    *t = (*t).max(y);
                    assert!(bodies.ground.solid(x, y - 1, z), "a cell of the heap at {x}, {y}, {z} has nothing under it");
                }
            }
        }
        i += 2 + n;
    }
    let high = top.values().max().unwrap() - ground;
    eprintln!("{cells} cells of {} lie over {} columns, the highest {high} over the street, put down in {ms:.1} ms", 60 * 30 * 6, top.len());
    assert!(cells as f32 > 60.0 * 30.0 * 6.0 * 0.9 && (cells as f32) < 60.0 * 30.0 * 6.0 * 1.1, "{cells} cells of {} lie down", 60 * 30 * 6);
    assert!(high < 20, "a wall three metres high lying as rubble is a heap {high} cells high");
    let steep = top.iter().filter(|&(&[x, z], &y)| [[1, 0], [-1, 0], [0, 1], [0, -1]].iter().any(|d| y - top.get(&[x + d[0], z + d[1]]).copied().unwrap_or_else(|| city::ground(x + d[0], z + d[1])) > 1)).count();
    assert_eq!(steep, 0, "{steep} of {} columns stand more than one cell over the one beside them", top.len());
    // About 10 ms by itself. Beside the page checks, which share the machine, it has taken 50: the bound is for a
    // rule gone wrong (every cell asking the world hundreds of times), not for a busy machine.
    assert!(ms < 250.0, "putting it down took {ms:.1} ms");
}

/// A heap is loose: a stub of wall that touches its side, with nothing under it, is not held up by it.
#[test]
fn a_heap_holds_up_nothing_beside_it() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    // A heap: a block of brick eight cells each way, poured where it stands.
    let loose: Vec<([i32; 3], Kind)> = (1..=8).flat_map(|y| (0..8).flat_map(move |z| (0..8).map(move |x| ([X + x, ground + y, Z + z], kind(BRICK, OWN))))).collect();
    bodies.heap(&loose);
    bodies.out.clear();
    // Find the edge of the heap, then cut away the tread under the four-cell stub.
    // Fresh rubble now slopes one cell at a time, so the first brick would otherwise rest on it.
    let (x, y) = (2..12).rev().flat_map(|y| (0..40).rev().map(move |x| (x, y))).find(|&(x, y)| {
        rubble(bodies.ground.kind(X + x - 1, ground + y, Z + 4))
    }).expect("the heap has a step on its side");
    bodies.change(vec![
        Run { x0: X + x, x1: X + x + 4, y: ground + y - 1, z: Z + 4, kind: 0 },
        Run { x0: X + x, x1: X + x + 4, y: ground + y, z: Z + 4, kind: kind(BRICK, OWN) },
    ]);
    let made = bodies.release([X + x + 2, ground + y, Z + 4], 4);
    let left = (0..4).filter(|&k| bodies.ground.solid(X + x + k, ground + y, Z + 4)).count();
    eprintln!("a stub at {x}, {y} over the street: release made {made} bodies and left {left} of its four cells in the air");
    assert_eq!(left, 0, "{left} cells of a stub beside a heap, with nothing under them, stay in the air");
}

#[test]
fn a_leaning_tower_goes_over() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let size = [6, 60, 6];
    let mut tower = Body::new(1, block(size, kind(BRICK, OWN)), size, [X, ground, Z]);
    // Leant a quarter of the way over about z, standing on its edge.
    let lean = 0.35f32;
    tower.rot = [0.0, 0.0, -(lean / 2.0).sin(), (lean / 2.0).cos()];
    tower.pos = add([X as f32 + 3.0, ground as f32 + 0.5, Z as f32 + 3.0], turn(tower.rot, [0.0, 30.0, 0.0]));
    bodies.list.push(tower);
    let put = run(&mut bodies, 12.0);
    assert!(bodies.list.is_empty(), "the tower did not come to rest in twelve seconds");
    let top = put.iter().map(|r| r.y).max().unwrap();
    assert!(top < ground + 14, "the tower lies down (its top is {} cells over the street)", top - ground);
    let cells: i32 = put.iter().map(|r| r.x1 - r.x0).sum();
    assert!((cells - 6 * 60 * 6).abs() < 6 * 60 * 6 / 10, "it is about as many cells lying as standing ({cells} of 2160)");
}

#[test]
fn one_block_comes_to_rest_on_another() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let size = [10, 4, 10];
    bodies.list.push(Body::new(1, block(size, kind(CONCRETE, OWN)), size, [X, ground + 2, Z]).seat(bodies.origin));
    bodies.list.push(Body::new(2, block(size, kind(BRICK, OWN)), size, [X + 2, ground + 30, Z + 1]).seat(bodies.origin));
    let put = run(&mut bodies, 8.0);
    assert!(bodies.list.is_empty(), "the blocks did not come to rest in eight seconds: {:?}", bodies.list.iter().map(|b| (b.id, b.pos, b.vel, b.spin, b.rot, b.apart, b.still)).collect::<Vec<_>>());
    let cells: i32 = put.iter().map(|r| r.x1 - r.x0).sum();
    // The second, landing from three metres, chips the first: lumps of it are thrown and lie about.
    let lying: i32 = put.iter().map(|r| if r.kind == 0 { -(r.x1 - r.x0) } else { r.x1 - r.x0 }).sum();
    assert!((lying - 800).abs() <= 40, "about as many cells lie as fell ({lying} of 800; {cells} rows' worth told)");
    // The street climbs a tread under the first, so heights are told from where it lies.
    let (low, top) = (put.iter().map(|r| r.y).min().unwrap(), put.iter().filter(|r| r.kind != 0).map(|r| r.y).max().unwrap());
    assert!(low <= ground + 2, "the first lies on the street");
    assert!(top >= low + 5 && top <= low + 9, "the second lies on the first (its top is {} cells over the first's foot)", top - low);
}

#[test]
fn what_a_blast_empties_comes_out_as_lumps_that_lie_down_soon() {
    // A charge in a house front: the wall it empties is thrown out in lumps, and most of them lie still within three seconds.
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
    let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
    let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
    let at = [x, city::ground(x, z) + 40, z + 30];
    let mut bodies = Bodies::new();
    let made = bodies.blast(at, 16, None, false);
    assert!(made > 20, "a charge in a wall threw out {made} lumps");
    let loose: usize = bodies.list.iter().map(|b| b.count).sum();
    let put = run(&mut bodies, 12.0);
    assert!(bodies.list.is_empty(), "{} bodies never came to rest", bodies.list.len());
    let down: i32 = put.iter().filter(|r| r.kind != 0).map(|r| r.x1 - r.x0).sum();
    assert!(down as f32 > loose as f32 * 0.75, "{loose} cells were thrown out and {down} lie down");
    let mut ages = bodies.rested.clone();
    ages.sort_unstable();
    let (half, most, last) = (ages[ages.len() / 2], ages[ages.len() * 9 / 10], ages[ages.len() - 1]);
    eprintln!("{} bodies of {loose} cells: half at rest by {:.1} s, nine in ten by {:.1} s, the last at {:.1} s; {down} cells lie down", ages.len(), half as f32 / 10.0, most as f32 / 10.0, last as f32 / 10.0);
    assert!(most <= 40, "nine lumps in ten lie still within four seconds (it took {:.1} s)", most as f32 / 10.0);
}

#[test]
fn a_water_tower_with_two_legs_cut_goes_over() {
    use crate::city::{BLOCK_X, BLOCK_Z, YARD, YARD_TOWER};
    let (x, z) = (YARD.0 * BLOCK_X + YARD_TOWER.0, YARD.1 * BLOCK_Z + YARD_TOWER.1);
    let g = city::ground(x, z);
    let mut bodies = Bodies::new();
    // Untouched, nothing comes loose.
    let made = bodies.release([x, g + 10, z], 0);
    assert_eq!(made, 0, "the tower stands by itself: {:?}", bodies.list.iter().map(|b| (b.count, b.size, [b.born[0] - x, b.born[1] - g, b.born[2] - z], b.stuff)).collect::<Vec<_>>());
    // The two legs on its low-x side are cut through near the ground.
    for dz in [-19, 19] {
        // Steel gives a quarter as far as the blast is wide: this cuts a leg two cells thick.
        bodies.blast([x - 19, g + 12, z + dz], 14, None, false);
    }
    for _ in 0..24 {
        if bodies.support_jobs.is_empty() { break; }
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert!(bodies.support_jobs.is_empty(), "water tower release jobs must finish within 0.4 s");
    let big = bodies.list.iter().map(|b| b.count).max().unwrap_or(0);
    assert!(big > 8000, "the tank, its platform and what is left of the legs came loose as one body ({big} cells)");
    let put = run(&mut bodies, 25.0);
    assert!(bodies.list.is_empty(), "{} bodies never came to rest", bodies.list.len());
    let top = put.iter().filter(|r| r.kind != 0).map(|r| r.y).max().unwrap();
    assert!(top < g + 100, "the tank is down (the highest cell put back is {} over the ground; it stood 170)", top - g);
}

#[test]
fn a_chimney_with_its_foot_blown_out_on_one_side_goes_over() {
    use crate::city::{BLOCK_X, BLOCK_Z, YARD, YARD_CHIMNEY};
    let (x, z) = (YARD.0 * BLOCK_X + YARD_CHIMNEY.0, YARD.1 * BLOCK_Z + YARD_CHIMNEY.1);
    let g = city::ground(x, z);
    let mut bodies = Bodies::new();
    bodies.blast([x + 6, g + 10, z], 18, None, false);
    for _ in 0..12 {
        if bodies.support_jobs.is_empty() { break; }
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert!(bodies.support_jobs.is_empty(), "chimney release job must finish within 0.2 s");
    let big = bodies.list.iter().map(|b| b.count).max().unwrap_or(0);
    assert!(big > 5000, "the chimney came loose as one body ({big} cells)");
    let put = run(&mut bodies, 25.0);
    assert!(bodies.list.is_empty(), "{} bodies never came to rest", bodies.list.len());
    // Where it stood nothing is put back high up (a lump thrown by the blast may land on a roof down the street).
    let top = put.iter().filter(|r| r.kind != 0 && (r.x0 - x).abs() < 12 && (r.z - z).abs() < 12).map(|r| r.y).max().unwrap_or(g);
    assert!(top < g + 60, "the chimney lies down (the highest cell put back where it stood is {} over the ground; it stood 178)", top - g);
    let far = put.iter().filter(|r| r.kind != 0).map(|r| ((r.x0 - x).abs()).max((r.z - z).abs())).max().unwrap();
    assert!(far > 60, "it lies along the ground: cells are put back {far} cells from where it stood");
}

#[test]
fn what_the_solver_keeps_is_the_world() {
    // Charges with fire along a row of houses, and what they bring down left to fall for a while: then every
    // sector the solver keeps (as cells, as bits, in blocks) must be what the rules and all the edits make.
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
    let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
    let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
    let mut bodies = Bodies::new();
    for k in 0..3 {
        bodies.blast([x - 60 + k * 60, city::ground(x, z) + 15, z + 10 + k * 25], 32, None, true);
        for _ in 0..90 { bodies.out.clear(); bodies.advance(1.0 / 60.0) }
    }
    for _ in 0..240 { bodies.out.clear(); bodies.advance(1.0 / 60.0) }
    let ground = &mut bodies.ground;
    let mut fresh = Scratch::new();
    let (mut cells, mut bits) = (0, 0);
    let keys: Vec<[i32; 3]> = ground.kept.keys().copied().collect();
    assert!(keys.len() > 40, "{} sectors are kept", keys.len());
    for key in keys {
        crate::fill(&mut fresh, key[0], key[1], key[2], 0, &ground.edits);
        match &ground.kept[&key].0 {
            Kept::Same(kind) => assert!(fresh.cells.iter().all(|k| k == kind), "the sector {key:?} is kept as all {kind} and is not"),
            Kept::Cells(kept) => {
                let wrong = (0..CELLS).filter(|&i| kept[i] != fresh.cells[i]).count();
                assert_eq!(wrong, 0, "{wrong} cells of the sector {key:?} are not kept as they are");
                cells += 1;
            }
        }
        if let Some(Sector::Bits(solid, fuel, coarse)) = ground.sectors.get(&key).map(|&slot| &ground.slots[slot as usize]) {
            let mut count = [0u8; BLOCKS];
            for (i, &k) in fresh.cells.iter().enumerate() {
                assert_eq!(solid[i >> 6] >> (i & 63) & 1 != 0, k != 0, "the sector {key:?}: a cell's solid bit");
                assert_eq!(fuel[i >> 6] >> (i & 63) & 1 != 0, k != 0 && burns(material(k)).0 != 0, "the sector {key:?}: a cell's fuel bit");
                let built = k != 0 && !support::is_ground(k);
                assert_eq!(coarse.built[i >> 6] >> (i & 63) & 1 != 0, built, "the sector {key:?}: a cell's built bit");
                count[Coarse::block(i)] += built as u8;
            }
            assert!(count == coarse.count, "the sector {key:?}: its blocks' counts");
            bits += 1;
        }
    }
    assert!(cells > 10 && bits > 10, "{cells} sectors kept as cells and {bits} as bits were looked at");
}

/// A house in a row, 7.6 m wide and about 19 m deep: charges at the feet of both its side walls, from the front
/// back. The box round each charge is 16 m across and takes its own sides for ground, so by that alone the
/// storeys above stand on the neighbours; asked again in a wide box they come down.
///
/// The scene is chaotic: from one origin, a `dt` a ten-millionth of a second off moves how much stands as much as
/// another origin does, so one run cannot tell a step that depends on the origin from chaos
/// (`a_shoved_slab_between_walls_goes_the_same_from_every_origin` does that). Each of two houses is run from
/// twelve origins, at 1/60 s and a hair under, and judged on what holds across them all: the house two doors off
/// stands every time, less than half of the charged one stands in any run, and more than 40% of each house
/// beside it. On average under 15% of the masonry house stands, and under 30% of the wood one.
///
/// What was left up was never wedged (#420). A house comes loose in a few pieces of 10,000 to 78,000 cells, and
/// `rest` put each back whole where it stopped, upright or leaning, with nothing under most of it: it asked
/// `sitting` only of a piece whose commonest stuff is masonry, and then (`1025f6f6`) of one half or more masonry.
/// The first house is about three fifths masonry with wood its commonest stuff; the second (block -7, -12, lot
/// 6) is two thirds wood, and its pieces are 14% to 48% masonry. Standing, on average and at most over these 24
/// runs, rubble not counted:
///
/// | | the masonry house | the wood house |
/// |---|---|---|
/// | asked of masonry by `stuff` (main, `4d09b30e`, rubble counted) | 25.2%, 51% | |
/// | asked of half or more masonry (`1025f6f6`) | 9.0%, 16% | 47.4%, 62% |
/// | asked of every big piece | 8.9%, 14% | 19.9%, 39% |
///
/// The wood house stands more because wood is stiff: a piece of it whose middle is over what holds it is put
/// back whole (`sitting`). The charges are on the walls a house shares with the ones either side, and a storey
/// whose wall on that side is gone has lost what held it: those stand 54% (52.5% at least) and 52.6% (48.7%)
/// beside the masonry house, and 63% (58.1%) and 55% (50.3%) beside the wood one, over 48 runs each.
#[test]
fn a_masonry_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands() {
    a_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands(0);
}

#[test]
fn a_wood_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands() {
    a_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands(1);
}

fn a_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands(which: usize) {
    // It runs from twelve origins of its own, (37, -23) among them, whatever PROBE_SHIFT says (`with_origin_shift`).
    if probe_shifted("the house runs from its own twelve origins") {
        return;
    }
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
    let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
    // The houses, by block and lot: one about three fifths masonry, and one two thirds wood.
    // (and what each may leave standing on average)
    let houses = [("the masonry house", [bx, bz, 4], 0.15), ("the wood house", [-7, -12, 6], 0.3)];
    // How much of what was built 3.5 m or more over the street still stands, rubble not counted: in the charged
    // lot, two lots along, and the lots either side.
    const LOTS: [i32; 4] = [0, 2, -1, 1];
    let run = |[bx, bz, lot]: [i32; 3], (dx, dz): (i32, i32), dt: f32| -> [f64; 4] {
        let (x, z) = (bx * BLOCK_X + 140 + 76 * lot + 38, bz * BLOCK_Z + 150);
        let ground = city::ground(x, z);
        let mut bodies = Bodies::with_origin_shift(dx, dz);
        let up = |bodies: &mut Bodies, lot: i32| {
            let r = bodies.ground.region([x - 38 + lot * 76, ground + 35, z - 10], [76, 140, 220]);
            r.cells.iter().filter(|&&k| k != 0 && !support::is_ground(k) && !rubble(k)).count()
        };
        let before = LOTS.map(|lot| up(&mut bodies, lot));
        for dz in [20, 70, 120, 170] {
            for dx in [-38, 38] {
                bodies.blast([x + dx, ground + 15, z + dz], 32, None, false);
                for _ in 0..30 { bodies.out.clear(); bodies.advance(dt) }
            }
        }
        let mut t = 0.0;
        while bodies.busy() > 0 && t < 60.0 { bodies.out.clear(); bodies.advance(dt); t += dt }
        assert_eq!(bodies.busy(), 0, "from origin ({dx}, {dz}) at {dt} s a call, bodies still move after a minute");
        let after = LOTS.map(|lot| up(&mut bodies, lot));
        [0, 1, 2, 3].map(|i| after[i] as f64 / before[i].max(1) as f64)
    };
    const ORIGINS: [(i32, i32); 12] = [(0, 0), (37, -23), (-300, 150), (11, 57), (150, -7), (-64, 90), (-5, -200), (233, 41), (-411, -97), (380, 260), (-150, 333), (90, -350)];
    let cases: Vec<((i32, i32), f32)> = ORIGINS.iter().flat_map(|&o| [(o, 1.0 / 60.0), (o, 1.0 / 60.0 - 1e-7)]).collect();
    {
        let (name, house, most) = houses[which];
        // Each run holds about 130 MB, so eight at a time.
        let mut shares: Vec<[f64; 4]> = Vec::new();
        for chunk in cases.chunks(8) {
            let got: Vec<[f64; 4]> = std::thread::scope(|s| {
                let handles: Vec<_> = chunk.iter().map(|&(o, dt)| s.spawn(move || run(house, o, dt))).collect();
                handles.into_iter().map(|h| h.join().unwrap()).collect()
            });
            shares.extend(got);
        }
        let mean = shares.iter().map(|s| s[0]).sum::<f64>() / shares.len() as f64;
        let line = shares.iter().zip(&cases).map(|(s, (o, dt))| format!("{o:?}@{dt}: {:.0}%", 100.0 * s[0])).collect::<Vec<_>>().join(", ");
        eprintln!("{name} standing, of {} runs: mean {:.1}%; {line}", shares.len(), 100.0 * mean);
        for i in [1, 2, 3] {
            let of: Vec<f64> = shares.iter().map(|s| s[i]).collect();
            eprintln!("the house {} {name} standing: mean {:.1}%, least {:.1}%, most {:.1}%", ["", "two doors after", "before", "after"][i], 100.0 * of.iter().sum::<f64>() / of.len() as f64, 100.0 * of.iter().cloned().fold(1.0, f64::min), 100.0 * of.iter().cloned().fold(0.0, f64::max));
        }
        for (s, (o, dt)) in shares.iter().zip(&cases) {
            // The house two doors off: its front and back walls are held by the neighbours' walls, within three
            // metres either side.
            assert!(s[1] > 0.97, "from origin {o:?} at {dt} s a call, {:.1}% of the house two doors off {name} still stands", 100.0 * s[1]);
            assert!(s[0] < 0.5, "from origin {o:?} at {dt} s a call, {:.1}% of {name} still stands: {line}", 100.0 * s[0]);
            // The houses either side: the charges are on the walls they share, so each loses what stood on its one.
            assert!(s[2] > 0.4 && s[3] > 0.4, "from origin {o:?} at {dt} s a call, {:.1}% and {:.1}% of the houses either side of {name} still stand", 100.0 * s[2], 100.0 * s[3]);
        }
        assert!(mean < most, "on average {:.1}% of {name} still stands: {line}", 100.0 * mean);
    }
}

/// A body of 1000 cells (`BREAKS` is 600), or of 4000, stopped in the air with nothing under it, its stuffs mixed
/// through it by their shares out of 50, and put through `rest`: what it is made of, how many bodies there are
/// after, how many cells were put back where it stopped, and the bodies.
fn rests_in_the_air(mix: &[(u8, usize)], max_bodies: usize, size: [usize; 3]) -> (u8, usize, usize, Bodies) {
    let (ground, n) = (city::ground(X, Z), size[0] * size[1] * size[2]);
    let mut bodies = Bodies::new();
    bodies.max_bodies = max_bodies;
    let cells: Vec<Kind> = (0..n).map(|i| {
        let at = i * 7919 % n % 50;
        let mut upto = 0;
        kind(mix.iter().find(|&&(_, share)| { upto += share; at < upto }).unwrap().0, OWN)
    }).collect();
    let body = Body::new(1, cells, size, [X, ground + 60, Z]).seat(bodies.origin);
    let stuff = body.stuff;
    bodies.next = 2;
    bodies.rest(body);
    let put = bodies.ground.region([X - 20, ground + 50, Z - 20], [60, 30, 50]).cells.iter().filter(|&&k| k != 0).count();
    (stuff, bodies.list.len(), put, bodies)
}

/// Every big body that has stopped is asked what holds it up, whatever it is made of (#420): a piece of a house
/// that is two thirds masonry, one that is half wood, and one all of wood, each stopped with nothing under it.
/// None is put back in the air. Main put the first back whole, and `1025f6f6` the last. The wood comes down and
/// lies on the street.
#[test]
fn a_big_piece_stopped_with_nothing_under_it_comes_down_whatever_it_is_made_of() {
    for mix in [&[(WOOD, 17), (BRICK, 15), (ROOFING, 10), (PLASTER, 8)][..], &[(WOOD, 26), (BRICK, 12), (PLASTER, 12)], &[(WOOD, 50)]] {
        let (_, loose, put, mut bodies) = rests_in_the_air(mix, 320, [20, 5, 10]);
        assert!(loose > 0 && put == 0, "a piece that is {mix:?} out of 50, stopped in the air: {loose} bodies fall again and {put} of its 1000 cells were put back there");
        let ground = city::ground(X, Z);
        let mut t = 0.0;
        while bodies.busy() > 0 && t < 20.0 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
        assert_eq!(bodies.busy(), 0, "it has come to rest");
        let high = bodies.ground.region([X - 20, ground + 30, Z - 20], [60, 50, 50]).cells.iter().filter(|&&k| k != 0).count();
        let low = bodies.ground.region([X - 60, ground - 10, Z - 60], [140, 40, 130]).cells.iter().filter(|&&k| k != 0 && !support::is_ground(k)).count();
        assert!(high == 0 && low > 800, "{mix:?}: {high} cells are left in the air and {low} of the 1000 lie on the street");
    }
}

/// The other side of that: wood is stiff, and a beam of it (720 cells) lying across two posts is put down whole,
/// its middle over what holds it. With one post under one end it is not: it stopped there by leaning or by
/// being wedged, and comes down.
#[test]
fn a_wood_beam_across_two_posts_stays_and_one_held_at_an_end_does_not() {
    let ground = city::ground(X, Z);
    let lies = |posts: &[i32]| -> (usize, usize) {
        let mut bodies = Bodies::new();
        let rows: Vec<Run> = posts.iter().flat_map(|&x| (ground + 40..ground + 50).flat_map(move |y| (Z..Z + 3).map(move |z| Run { x0: x, x1: x + 4, y, z, kind: kind(CONCRETE, OWN) }))).collect();
        bodies.ground.push(Edit::Runs(rows), false, None);
        let size = [80, 3, 3];
        let beam = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 50, Z]).seat(bodies.origin);
        bodies.next = 2;
        bodies.rest(beam);
        let put = bodies.ground.region([X, ground + 50, Z], size).cells.iter().filter(|&&k| k != 0).count();
        (put, bodies.list.len())
    };
    assert_eq!(lies(&[X, X + 76]), (720, 0), "across two posts the beam is put down whole");
    assert_eq!(lies(&[X + 30, X + 46]), (720, 0), "and across two posts that are in from its ends");
    let (put, loose) = lies(&[X]);
    assert!(put < 360 && loose > 0, "on one post under one end, {put} of its 720 cells were put down and {loose} bodies come down");
}

/// With the list of bodies full, what does not sit was dust and its cells were gone: 45,000 of one house's. It
/// is rubble now, laid over the next calls, and every cell is somewhere.
#[test]
fn with_the_list_full_what_does_not_sit_is_laid_as_rubble_and_no_cell_is_lost() {
    for (mix, full) in [(&[(BRICK, 30), (PLASTER, 20)][..], 0), (&[(BRICK, 30), (PLASTER, 20)], 2), (&[(WOOD, 50)], 0)] {
        let (_, loose, put, mut bodies) = rests_in_the_air(mix, full, [20, 10, 20]);
        assert!(loose <= full && put == 0, "{mix:?} with room for {full} bodies: {loose} bodies, {put} cells put back in the air");
        let waiting = bodies.spilt.len();
        let in_bodies: usize = bodies.list.iter().map(|b| b.count).sum();
        assert_eq!(waiting + in_bodies, 4000, "{mix:?}: {waiting} cells wait to be laid and {in_bodies} are bodies");
        assert!(waiting > 1000 && bodies.busy() == loose + 1, "{waiting} cells wait, counted as 1 active spill queue ({loose} awake + 1), got {}", bodies.busy());
        // Laid, not all in one call.
        let ground = city::ground(X, Z);
        bodies.list.clear();
        assert_eq!(bodies.busy(), 1, "pending spill queue alone counts as 1");
        bodies.advance(1.0 / 60.0);
        assert_eq!(bodies.spilt.len(), waiting.saturating_sub(HEAPS), "{HEAPS} are laid in a 60 Hz slice and no more");
        let mut t = 0.0;
        while !bodies.spilt.is_empty() && t < 5.0 { bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
        assert_eq!(bodies.busy(), 0, "busy() clears once spilt drains");
        let laid = bodies.ground.region([X - 40, ground - 10, Z - 40], [100, 90, 100]).cells.iter().filter(|&&k| rubble(k)).count();
        assert_eq!(laid, waiting, "{mix:?}: of {waiting} cells that waited, {laid} lie as rubble");
    }
}

/// #420 r2 flag 1: queued `spilt` rubble must still drain and clear `busy()` when `advance(dt)` is called at
/// sub-60 Hz `dt` (16 ms server loop, 120 Hz) with no awake bodies left.
#[test]
fn spilt_rubble_drains_and_clears_busy_at_sub_60hz_dt() {
    for dt in [0.016f32, 1.0 / 120.0] {
        let (_, loose, _, mut bodies) = rests_in_the_air(&[(BRICK, 50)], 0, [20, 10, 20]);
        assert_eq!(loose, 0);
        assert_eq!(bodies.spilt.len(), 4000);
        assert!(bodies.busy() > 0, "pending spilt rubble keeps busy() non-zero");
        let mut t = 0.0f32;
        while bodies.busy() > 0 && t < 5.0 {
            bodies.out.clear();
            bodies.advance(dt);
            t += dt;
        }
        assert!(bodies.spilt.is_empty(), "dt={dt}: {} spilt cells wedged after {t:.2}s", bodies.spilt.len());
        assert_eq!(bodies.busy(), 0, "dt={dt}: busy() did not clear after spilt drained");
    }
}

/// #420 r2 flag 2: `busy()` counts pending `spilt` rubble as 1 active queue job, not raw cell count, so a large
/// spill under phone budget (`max_bodies = 48`) never blows the `BUDGET.bodies = 64` gate or pegs audio rumble.
#[test]
fn busy_stays_bounded_under_phone_cap_during_large_spill() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Phone, 64, 48, 200);
    // Fill the phone body cap (48 bodies) so the big brick slab spills straight to `spilt`.
    for i in 0..48u32 {
        let mut b = Body::new(i + 1, block([2, 2, 2], kind(BRICK, OWN)), [2, 2, 2], [X + 100 + (i as i32) * 4, ground + 1, Z]).seat(bodies.origin);
        b.asleep = true;
        bodies.list.push(b);
    }
    let size = [40, 20, 20];
    let body = Body::new(49, block(size, kind(BRICK, OWN)), size, [X, ground + 60, Z]).seat(bodies.origin);
    bodies.next = 50;
    bodies.rest(body);
    assert!(bodies.spilt.len() > 10_000, "expected large spill, got {}", bodies.spilt.len());
    let peak_busy = bodies.busy();
    assert!(peak_busy > 0 && peak_busy <= 49, "phone busy() blew cap: {peak_busy} (spilt={})", bodies.spilt.len());
    bodies.list.clear();
    assert_eq!(bodies.busy(), 1, "spilt queue alone counts as 1 active job");
    let mut t = 0.0f32;
    while bodies.busy() > 0 && t < 10.0 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        t += 1.0 / 60.0;
    }
    assert!(bodies.spilt.is_empty() && bodies.busy() == 0);
}

/// #420 r2 flag 3: an 80x3x10 wood ramp resting across 2 m and 3 m posts (~7.5 deg, within `squared`'s 8.11 deg
/// angle threshold) must not snap flat into the taller post and shatter on `rest()`.
#[test]
fn a_wood_ramp_across_uneven_posts_stays_whole_on_rest() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let mut posts: Vec<Run> = Vec::new();
    for y in ground + 1..ground + 21 {
        for z in Z..Z + 10 {
            posts.push(Run { x0: X, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    for y in ground + 1..ground + 31 {
        for z in Z..Z + 10 {
            posts.push(Run { x0: X + 76, x1: X + 80, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(posts), false, None);
    let size = [80, 3, 10];
    let mut ramp = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 21, Z]).seat(bodies.origin);
    let angle = (10.0f32).atan2(76.0);
    let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
    assert!(squared(rot).1, "7.5 deg ramp must fall inside squared()'s angle threshold");
    ramp.rot = rot;
    let corner = bodies.origin.corner([X, ground + 21, Z]);
    ramp.pos = add(corner, turn(rot, ramp.com));
    bodies.next = 2;
    bodies.rest(ramp);
    assert!(bodies.list.is_empty() && bodies.spilt.is_empty(), "7.5 deg wood ramp shattered into {} bodies and {} spilt cells", bodies.list.len(), bodies.spilt.len());
    let laid = bodies.ground.region([X - 2, ground + 20, Z - 1], [86, 18, 12]).cells.iter().filter(|&&k| material(k) == WOOD).count();
    assert!(laid > 2000, "expected wood ramp laid whole (~2400 cells), got {laid}");
}

/// #420 r2 flag 4: a stiff wood plank leaning at 45 deg against a wall, or spanning a post and a resting loose
/// crate in `self.list`, must stay whole instead of being Voronoi-chunked.
#[test]
fn leaning_wood_plank_and_plank_spanning_loose_crate_stay_whole() {
    let ground = city::ground(X, Z);
    // 4a: 50x3x10 wood plank leaning at 45 deg with foot on the street and top against a concrete wall.
    {
        let mut bodies = Bodies::new();
        let mut wall: Vec<Run> = Vec::new();
        for y in ground + 1..ground + 60 {
            for z in Z - 2..Z + 12 {
                wall.push(Run { x0: X + 40, x1: X + 44, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        // Level floor under the plank's foot so street slope does not interfere.
        for z in Z - 2..Z + 12 {
            wall.push(Run { x0: X - 10, x1: X + 44, y: ground, z, kind: kind(CONCRETE, OWN) });
        }
        bodies.ground.push(Edit::Runs(wall), false, None);
        let size = [50, 3, 10];
        let mut plank = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 1, Z]).seat(bodies.origin);
        let angle = std::f32::consts::FRAC_PI_4;
        let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
        plank.rot = rot;
        let foot_x = (X + 40) as f32 - (size[0] as f32) * angle.cos();
        let corner = [foot_x - bodies.origin.x as f32, (ground + 1) as f32, (Z - bodies.origin.z) as f32];
        plank.pos = add(corner, turn(rot, plank.com));
        bodies.next = 2;
        bodies.rest(plank);
        assert!(bodies.list.is_empty() && bodies.spilt.is_empty(), "45 deg leaning plank shattered into {} bodies and {} spilt cells", bodies.list.len(), bodies.spilt.len());
        let laid = bodies.ground.region([X - 10, ground + 1, Z - 1], [55, 50, 12]).cells.iter().filter(|&&k| material(k) == WOOD).count();
        assert!(laid > 1200, "expected leaning plank laid whole (~1500 cells), got {laid}");
    }
    // 4b: 80x3x6 wood plank spanning a concrete post and a resting loose crate still in `self.list`.
    {
        let mut bodies = Bodies::new();
        let mut post: Vec<Run> = Vec::new();
        for y in ground + 1..ground + 11 {
            for z in Z..Z + 6 {
                post.push(Run { x0: X, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(post), false, None);
        let crate_size = [8, 10, 8];
        let crate_body = Body::new(1, block(crate_size, kind(WOOD, OWN)), crate_size, [X + 72, ground + 1, Z]).seat(bodies.origin);
        bodies.list.push(crate_body);
        let plank_size = [80, 3, 6];
        let plank = Body::new(2, block(plank_size, kind(WOOD, OWN)), plank_size, [X, ground + 11, Z]).seat(bodies.origin);
        bodies.next = 3;
        bodies.rest(plank);
        assert_eq!(bodies.list.len(), 1, "plank spanning post + loose crate shattered into {} extra bodies", bodies.list.len().saturating_sub(1));
        assert!(bodies.spilt.is_empty());
        let laid = bodies.ground.region([X, ground + 11, Z], plank_size).cells.iter().filter(|&&k| material(k) == WOOD).count();
        assert_eq!(laid, 1440, "expected all 1440 cells of plank laid whole, got {laid}");
    }
}

/// #420 r2 flag 5a: 2,520 brick cells spilled 1.5 m above a parked car must deflect clear of the car's AABB
/// rather than pouring through and encasing the car.
#[test]
fn spilt_rubble_above_parked_car_does_not_encase_car_aabb() {
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    // Flat concrete apron so the parked car sits level with room around it for deflected rubble.
    let apron: Vec<Run> = (Z - 40..Z + 80).map(|z| Run { x0: X - 40, x1: X + 90, y: ground + 20, z, kind: kind(CONCRETE, OWN) }).collect();
    bodies.ground.push(Edit::Runs(apron), false, None);
    let car_id = living::tests::car(&mut bodies, [X, ground + 21, Z]);
    for _ in 0..180 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let car_aabb = bodies.list.iter().find(|b| b.id == car_id).unwrap().aabb();
    let b_lo = bodies.origin.out(car_aabb.min.map(|v| v.floor() as i32));
    let b_hi = bodies.origin.out(car_aabb.max.map(|v| v.ceil() as i32));
    let cx = (b_lo[0] + b_hi[0]) / 2;
    let cz = (b_lo[2] + b_hi[2]) / 2;
    // 30 * 6 * 14 = 2,520 brick cells spilled 1.5 m (15 cells) above the car roof.
    for dy in 0..6 {
        for dz in -7..7 {
            for dx in -15..15 {
                bodies.spilt.push(([cx + dx, b_hi[1] + 15 + dy, cz + dz], kind(BRICK, OWN)));
            }
        }
    }
    assert_eq!(bodies.spilt.len(), 2520);
    let mut t = 0.0f32;
    while !bodies.spilt.is_empty() && t < 5.0 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        t += 1.0 / 60.0;
    }
    assert!(bodies.spilt.is_empty(), "spilt rubble drained");
    let sz = [(b_hi[0] - b_lo[0]) as usize, (b_hi[1] - b_lo[1]) as usize, (b_hi[2] - b_lo[2]) as usize];
    let overlap = bodies.ground.region(b_lo, sz).cells.iter().filter(|&&k| rubble(k)).count();
    assert_eq!(overlap, 0, "spilt rubble placed {overlap} solid cells inside parked car AABB {b_lo:?}..{b_hi:?}");
    let laid = bodies.ground.region([b_lo[0] - 40, ground + 20, b_lo[2] - 40], [sz[0] + 80, 60, sz[2] + 80]).cells.iter().filter(|&&k| rubble(k)).count();
    assert!(laid > 2000, "expected spilt rubble deflected beside the car (>2000 cells), got {laid}");
}

/// #420 r2 flag 5b: queued `spilt` cells covered by a new concrete build taller than 12 cells must not silently
/// drop 100% — they emerge above (up to `CLIMB`) or around the build (outward search).
#[test]
fn spilt_rubble_under_tall_concrete_build_is_not_all_dropped() {
    let ground = city::ground(X, Z);
    for build_h in [25i32, 90] {
        let mut bodies = Bodies::new();
        for y in ground + 1..ground + 11 {
            for z in Z..Z + 10 {
                for x in X..X + 10 {
                    bodies.spilt.push(([x, y, z], kind(BRICK, OWN)));
                }
            }
        }
        let mut build: Vec<Run> = Vec::new();
        for y in ground + 1..ground + 1 + build_h {
            for z in Z..Z + 10 {
                build.push(Run { x0: X, x1: X + 10, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(build), false, None);
        let mut t = 0.0f32;
        while !bodies.spilt.is_empty() && t < 5.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        assert!(bodies.spilt.is_empty());
        let laid = bodies.ground.region([X - 40, ground, Z - 40], [90, (build_h + 40) as usize, 90]).cells.iter().filter(|&&k| rubble(k)).count();
        assert_eq!(laid, 1000, "build_h={build_h}: expected all 1000 spilt cells laid around/over build, got {laid}");
    }
}

/// #420 r2 flag 6: one 30 Hz `advance()` call must not pile multiple expensive big `sitting()` rests together.
#[test]
fn single_30hz_advance_caps_big_sitting_rests_to_one() {
    let ground = city::ground(X, Z);
    let floor_y = ground + 20;
    let mut bodies = Bodies::new();
    let mut floor: Vec<Run> = Vec::new();
    for z in Z - 5..Z + 25 {
        floor.push(Run { x0: X - 5, x1: X + 90, y: floor_y, z, kind: kind(CONCRETE, OWN) });
    }
    bodies.ground.push(Edit::Runs(floor), false, None);
    let size = [20, 4, 20];
    for i in 0..3u32 {
        let mut b = Body::new(i + 1, block(size, kind(WOOD, OWN)), size, [X + (i as i32) * 25, floor_y + 1, Z]).seat(bodies.origin);
        b.still = STILL_FOR + 1.0;
        bodies.list.push(b);
    }
    bodies.next = 4;
    // Let the three slabs settle onto the flat concrete floor first so all three have ground contact.
    for _ in 0..8 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert_eq!(bodies.list.len(), 3, "slabs should still be in list before STILL_FOR");
    for b in &mut bodies.list {
        b.still = STILL_FOR + 1.0;
    }
    bodies.advance(1.0 / 30.0);
    assert_eq!(bodies.list.len(), 2, "one 30 Hz advance must run at most 1 big sitting() rest, left {} of 3", bodies.list.len());
    bodies.advance(1.0 / 30.0);
    assert_eq!(bodies.list.len(), 1);
    bodies.advance(1.0 / 30.0);
    assert_eq!(bodies.list.len(), 0);
}

/// #420 r3 fix 1: a rubble cell deflected off a parked vehicle AABB on the final slide (`slide == SLIDES`) must
/// still drop to solid ground (or be dropped cleanly) and never commit floating rubble in empty air (both grid and
/// map paths).
#[test]
fn spilt_rubble_deflection_on_final_slide_never_commits_floating_cells() {
    let ground = city::ground(X, Z);
    let floor_y = ground + 20;
    for force_map in [false, true] {
        let mut bodies = Bodies::new();
        let mut build: Vec<Run> = Vec::new();
        // Wide concrete apron under the channel and parked car so deflected cells have solid ground to land on.
        for z in Z - 30..Z + 30 {
            build.push(Run { x0: X - 10, x1: X + 80, y: floor_y, z, kind: kind(CONCRETE, OWN) });
        }
        // Back wall at X - 1 and side walls at Z - 1 / Z + 1 along the 24-step descending chute (X..X+24) so
        // rubble slides strictly +X for all 24 slides before landing on the parked car at X + 24.
        for y in floor_y + 1..floor_y + 80 {
            build.push(Run { x0: X - 1, x1: X, y, z: Z, kind: kind(CONCRETE, OWN) });
            build.push(Run { x0: X - 1, x1: X + SLIDES as i32, y, z: Z - 1, kind: kind(CONCRETE, OWN) });
            build.push(Run { x0: X - 1, x1: X + SLIDES as i32, y, z: Z + 1, kind: kind(CONCRETE, OWN) });
        }
        // 24 descending steps (2 cells drop per step so every step satisfies the 2-cell slide clearance).
        for step in 0..SLIDES as i32 {
            let top_y = floor_y + 60 - 2 * step;
            for y in floor_y + 1..=top_y {
                build.push(Run { x0: X + step, x1: X + step + 1, y, z: Z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(build), false, None);
        // Parked vehicle directly at the exit of the 24-step channel (`X + SLIDES`), sitting on `floor_y + 1`.
        let car_id = living::tests::car(&mut bodies, [X + SLIDES as i32, floor_y + 1, Z - 6]);
        for _ in 0..180 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let car_aabb = bodies.list.iter().find(|b| b.id == car_id).unwrap().aabb();
        let b_lo = bodies.origin.out(car_aabb.min.map(|v| v.floor() as i32));
        let b_hi = bodies.origin.out(car_aabb.max.map(|v| v.ceil() as i32));
        // Verify the channel exit sits over the car's horizontal footprint and above its roof.
        let exit_x = X + SLIDES as i32;
        assert!(
            exit_x >= b_lo[0] && exit_x < b_hi[0] && Z >= b_lo[2] && Z < b_hi[2],
            "force_map={force_map}: channel exit ({exit_x}, {Z}) missed car AABB {b_lo:?}..{b_hi:?}"
        );
        assert!(floor_y + 60 - 2 * (SLIDES as i32 - 1) > b_hi[1], "channel exit must clear car roof");
        for dy in 0..8 {
            bodies.spilt.push(([X, floor_y + 61 + dy, Z], kind(BRICK, OWN)));
        }
        if force_map {
            // One distant cell forces `gw * gd > 262_144` so `heap()` takes the HashMap fallback path.
            bodies.spilt.push(([X + 600, ground + 40, Z + 600], kind(BRICK, OWN)));
        }
        bodies.lay_spilt(HEAPS);
        assert!(bodies.spilt.is_empty());
        let mut laid = 0usize;
        let mut floating = 0usize;
        let mut in_car = 0usize;
        for y in floor_y + 1..floor_y + 75 {
            for z in Z - 30..Z + 30 {
                for x in X - 10..X + 80 {
                    if rubble(bodies.ground.kind(x, y, z)) {
                        laid += 1;
                        if !bodies.ground.solid(x, y - 1, z) {
                            floating += 1;
                        }
                        if x >= b_lo[0] && x < b_hi[0] && y >= b_lo[1] && y < b_hi[1] && z >= b_lo[2] && z < b_hi[2] {
                            in_car += 1;
                        }
                    }
                }
            }
        }
        assert!(laid > 0, "force_map={force_map}: expected deflected rubble laid beside car");
        assert_eq!(in_car, 0, "force_map={force_map}: {in_car} rubble cells committed inside car AABB");
        assert_eq!(floating, 0, "force_map={force_map}: {floating} floating rubble cells committed after final-slide deflection");
    }
}

/// #420 r3 fix 2: a 40x3x20 nearly-flat wood roof (1.0 deg tilt) resting on a 4-cell left stub wall and grazing
/// a vertical wall at `X + 40` must NOT bake whole across 3.6 m of empty air.
#[test]
fn nearly_flat_cantilevered_wood_roof_grazing_wall_does_not_stay_whole() {
    let ground = city::ground(X, Z);
    let floor_y = ground + 10;
    let mut bodies = Bodies::new();
    let mut build: Vec<Run> = Vec::new();
    for z in Z - 4..Z + 24 {
        build.push(Run { x0: X - 4, x1: X + 48, y: floor_y, z, kind: kind(CONCRETE, OWN) });
    }
    // 4-cell left stub wall supporting only the left edge of the 40-cell roof.
    for y in floor_y + 1..floor_y + 21 {
        for z in Z..Z + 20 {
            build.push(Run { x0: X, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    // Vertical wall at X + 40 that the roof's right tip grazes horizontally.
    for y in floor_y + 1..floor_y + 40 {
        for z in Z..Z + 20 {
            build.push(Run { x0: X + 40, x1: X + 44, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(build), false, None);
    let size = [40, 3, 20];
    let mut roof = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, floor_y + 21, Z]).seat(bodies.origin);
    let angle = 1.0_f32.to_radians();
    let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
    assert!(squared(rot).1, "1.0 deg roof must be inside squared()'s threshold");
    roof.rot = rot;
    let corner = bodies.origin.corner([X, floor_y + 21, Z]);
    roof.pos = add(corner, turn(rot, roof.com));
    bodies.next = 2;
    bodies.rest(roof);
    assert!(
        !bodies.list.is_empty(),
        "1.0 deg cantilevered roof grazing a vertical wall at X+40 must chunk/fall rather than baking whole"
    );
    let unsupported = bodies
        .ground
        .region([X + 16, floor_y + 20, Z], [24, 6, 20])
        .cells
        .iter()
        .filter(|&&k| material(k) == WOOD)
        .count();
    assert_eq!(unsupported, 0, "baked {unsupported} cantilevered wood roof cells over 2.4+ m of empty air");
}

/// #420 r3 fix 3: a 50x3x10 wood plank leaning at 45 deg on a floor with a 1-cell kerb behind its foot and a wall
/// at its top stays whole, while a tilted slab pinched between two tall opposing walls at upper height still chunks.
#[test]
fn leaning_wood_plank_with_foot_kerb_stays_whole() {
    let ground = city::ground(X, Z);
    // 3a: 45 deg leaning plank with a 1-cell kerb directly behind its foot (`x = min_foot_x - 1, y = ground + 1`).
    {
        let mut bodies = Bodies::new();
        let mut build: Vec<Run> = Vec::new();
        for y in ground + 1..ground + 60 {
            for z in Z - 2..Z + 12 {
                build.push(Run { x0: X + 40, x1: X + 44, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        for z in Z - 2..Z + 12 {
            build.push(Run { x0: X - 10, x1: X + 44, y: ground, z, kind: kind(CONCRETE, OWN) });
        }
        let size = [50, 3, 10];
        let mut plank = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 1, Z]).seat(bodies.origin);
        let angle = std::f32::consts::FRAC_PI_4;
        let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
        plank.rot = rot;
        let foot_x = (X + 40) as f32 - (size[0] as f32) * angle.cos();
        let corner = [foot_x - bodies.origin.x as f32, (ground + 1) as f32, (Z - bodies.origin.z) as f32];
        plank.pos = add(corner, turn(rot, plank.com));
        // Find the plank's exact leftmost cell on the foot layer (`y = ground + 1`) and put a 1-cell kerb behind it.
        let (lo, hi) = body_cell_bounds(bodies.origin, &plank, plank.pos, plank.rot);
        let min_foot_x = (lo[0]..hi[0])
            .find(|&x| (lo[2]..hi[2]).any(|z| plank.solid(plank.cell_at(bodies.origin.middle([x, ground + 1, z])).0)))
            .expect("plank must have solid foot cells at y = ground + 1");
        for z in Z - 2..Z + 12 {
            build.push(Run { x0: min_foot_x - 1, x1: min_foot_x, y: ground + 1, z, kind: kind(CONCRETE, OWN) });
        }
        bodies.ground.push(Edit::Runs(build), false, None);
        bodies.next = 2;
        bodies.rest(plank);
        assert!(
            bodies.list.is_empty() && bodies.spilt.is_empty(),
            "45 deg leaning plank with 1-cell foot kerb shattered into {} bodies and {} spilt cells",
            bodies.list.len(),
            bodies.spilt.len()
        );
        let laid = bodies.ground.region([X - 10, ground + 1, Z - 1], [55, 50, 12]).cells.iter().filter(|&&k| material(k) == WOOD).count();
        assert!(laid > 1200, "expected leaning plank with foot kerb laid whole (~1500 cells), got {laid}");
    }
    // 3b: a tilted slab truly pinched between two tall opposing walls above the foot zone still chunks.
    {
        let mut bodies = Bodies::new();
        let mut build: Vec<Run> = Vec::new();
        for z in Z - 2..Z + 12 {
            build.push(Run { x0: X - 12, x1: X + 52, y: ground, z, kind: kind(CONCRETE, OWN) });
        }
        // A 40x10x10 slab tilted +20 deg rests its bottom-left corner on the floor (`y = ground + 1`), while its
        // global leftmost solid cell (top-left corner, ~y + 10) and rightmost solid cell (bottom-right corner,
        // ~y + 14) both sit well above the foot zone and wedge against tall opposing vertical walls.
        let size = [40, 10, 10];
        let mut slab = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 1, Z]).seat(bodies.origin);
        let angle = 20.0_f32.to_radians();
        let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
        slab.rot = rot;
        let corner = bodies.origin.corner([X, ground + 1, Z]);
        slab.pos = add(corner, turn(rot, slab.com));
        let (lo, hi) = body_cell_bounds(bodies.origin, &slab, slab.pos, slab.rot);
        let mut actual_min_x = i32::MAX;
        let mut actual_max_x = i32::MIN;
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    if slab.solid(slab.cell_at(bodies.origin.middle([x, y, z])).0) {
                        actual_min_x = actual_min_x.min(x);
                        actual_max_x = actual_max_x.max(x);
                    }
                }
            }
        }
        for y in ground + 1..hi[1] + 5 {
            for z in Z - 2..Z + 12 {
                build.push(Run { x0: actual_min_x - 4, x1: actual_min_x, y, z, kind: kind(CONCRETE, OWN) });
                build.push(Run { x0: actual_max_x + 1, x1: actual_max_x + 5, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(build), false, None);
        bodies.next = 2;
        bodies.rest(slab);
        assert!(!bodies.list.is_empty(), "slab pinched between tall opposing walls above the foot zone must chunk");
    }
}

/// #420 r3 fix 4: an 80x3x6 wood plank spanning a 1.5 m concrete post and an askew 20 deg 6x15x6 brick pillar
/// must NOT treat the pouring brick pillar as permanent support and bake floating wood over empty air.
#[test]
fn plank_spanning_post_and_askew_pouring_brick_pillar_does_not_bake_floating() {
    let ground = city::ground(X, Z);
    let floor_y = ground + 10;
    let mut bodies = Bodies::new();
    let mut build: Vec<Run> = Vec::new();
    for z in Z - 20..Z + 26 {
        build.push(Run { x0: X - 20, x1: X + 110, y: floor_y, z, kind: kind(CONCRETE, OWN) });
    }
    // 1.5 m (15 cells) concrete post on the left end (`floor_y + 1 .. floor_y + 16`).
    for y in floor_y + 1..floor_y + 16 {
        for z in Z..Z + 6 {
            build.push(Run { x0: X, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(build), false, None);
    // Askew 20 deg 6x15x6 brick pillar (`pours(BRICK) == true`, `!squared`) grounded on `floor_y` under the right
    // end of the plank.
    let pillar_size = [6, 15, 6];
    let mut pillar = Body::new(1, block(pillar_size, kind(BRICK, OWN)), pillar_size, [X + 74, floor_y + 1, Z]).seat(bodies.origin);
    let angle = 20.0_f32.to_radians();
    let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
    assert!(!squared(rot).1, "20 deg brick pillar must be askew so it pours on rest()");
    pillar.rot = rot;
    // Seat the rotated pillar so its lowest corner sits directly on `floor_y + 1`.
    let (p_lo, _) = body_cell_bounds(bodies.origin, &pillar, pillar.pos, pillar.rot);
    pillar.pos[1] += (floor_y + 1 - p_lo[1]) as f32;
    let (p_lo, p_hi) = body_cell_bounds(bodies.origin, &pillar, pillar.pos, pillar.rot);
    assert_eq!(p_lo[1], floor_y + 1, "pillar must rest on floor_y");
    // Verify the askew brick pillar touches directly beneath the plank at `y = floor_y + 15`.
    let touches_plank_bottom = (p_lo[2]..p_hi[2])
        .any(|z| (X + 60..X + 80).any(|x| pillar.solid(pillar.cell_at(bodies.origin.middle([x, floor_y + 15, z])).0)));
    assert!(touches_plank_bottom, "test setup: askew brick pillar must reach under the plank at y={}", floor_y + 15);
    bodies.list.push(pillar);
    // 80x3x6 wood plank resting across the 1.5 m post and the askew 20 deg brick pillar.
    let plank_size = [80, 3, 6];
    let plank = Body::new(2, block(plank_size, kind(WOOD, OWN)), plank_size, [X, floor_y + 16, Z]).seat(bodies.origin);
    bodies.next = 3;
    bodies.rest(plank);
    // The plank must NOT bake whole over the pouring pillar: unsupported span must chunk into falling bodies.
    assert!(
        bodies.list.len() > 1,
        "plank spanning post + askew pouring brick pillar baked permanently whole instead of chunking"
    );
    // Now rest the askew brick pillar so it pours to flat rubble, and settle all falling wood chunks.
    let pillar_body = bodies.list.remove(0);
    bodies.rest(pillar_body);
    let mut t = 0.0f32;
    while bodies.busy() > 0 && t < 10.0 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        t += 1.0 / 60.0;
    }
    assert_eq!(bodies.busy(), 0, "chunks and poured rubble must finish settling");
    // Zero floating wood cells left at plank height above the poured pillar.
    let floating_wood = bodies
        .ground
        .region([X + 20, floor_y + 15, Z - 2], [64, 6, 10])
        .cells
        .iter()
        .filter(|&&k| material(k) == WOOD)
        .count();
    assert_eq!(floating_wood, 0, "left {floating_wood} floating wood cells over the poured brick pillar");
}

/// #420 r3 fix 5: 4,096 brick cells buried inside a 100x100x100 concrete block must run `lay_spilt(HEAPS * 2)`
/// in under 5 ms native (was 40-48 ms before climb striding, buried-column memoization, and escape probe caps).
#[test]
fn buried_spilt_rubble_inside_massive_concrete_block_stays_under_5ms() {
    let ground = city::ground(X, Z);
    let base_y = ground + 1;
    for (label, shape) in [("16x16x16", [16i32, 16, 16]), ("64x1x64", [64i32, 1, 64])] {
        let mut bodies = Bodies::new();
        let mut block_runs: Vec<Run> = Vec::new();
        for y in base_y..base_y + 100 {
            for z in Z..Z + 100 {
                block_runs.push(Run { x0: X, x1: X + 100, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(block_runs), false, None);
        // Warm overlapping sectors so the timer measures `lay_spilt`, not first-touch city sector generation.
        for sy in (base_y - 64..=base_y + 164).step_by(64) {
            for sz in (Z - 64..=Z + 164).step_by(64) {
                for sx in (X - 64..=X + 164).step_by(64) {
                    let _ = bodies.ground.solid(sx, sy, sz);
                }
            }
        }
        let ox = X + (100 - shape[0]) / 2;
        let oy = base_y + 10;
        let oz = Z + (100 - shape[2]) / 2;
        for dy in 0..shape[1] {
            for dz in 0..shape[2] {
                for dx in 0..shape[0] {
                    bodies.spilt.push(([ox + dx, oy + dy, oz + dz], kind(BRICK, OWN)));
                }
            }
        }
        assert_eq!(bodies.spilt.len(), HEAPS * 2);
        let t0 = std::time::Instant::now();
        bodies.lay_spilt(HEAPS * 2);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        eprintln!("buried 4096-cell lay_spilt ({label}): {ms:.2} ms");
        assert!(bodies.spilt.is_empty());
        // Unoptimized debug CI runs ~10-20x slower than release (0.6-1.6 ms release vs ~400+ ms unbudgeted debug).
        let budget_ms = if cfg!(debug_assertions) { 100.0 } else { 5.0 };
        assert!(
            ms < budget_ms,
            "buried 4096-cell lay_spilt ({label}) took {ms:.2} ms (budget < {budget_ms:.0} ms)"
        );
    }
}

/// #350's bar: newly released bodies adjacent to standing walls on both faces must not flip `floor(pos + r)` into
/// either wall across shifted origins, and equidistant corner tie-breaks in `way_back` must not flip normals under
/// a 1-ULP origin shift. It fails on main and on #355, which took out the corner inset and the tie guard that
/// made it pass; it is ignored until #350's contact unit lands them again.
#[test]
#[ignore = "#350: needs the corner inset in Body::new and the way_back tie guard, which moved out of #355 to #350's unit"]
fn fresh_body_contacts_and_way_back_are_origin_invariant() {
    let ground = city::ground(X, Z);
    let base_y = ground + 20;
    let run_step0 = |ox: i32, oz: i32| {
        let mut bodies = Bodies::with_unshifted_origin();
        bodies.fixed = true;
        bodies.recentre_on(Origin { x: X + ox, z: Z + oz });
        // Standing walls flush against BOTH `z = Z - 1` and `z = Z + 10` around `[X..X+10, base_y..base_y+12, Z..Z+10]`.
        let mut walls: Vec<Run> = Vec::new();
        for z_wall in [Z - 1, Z + 10] {
            for y in base_y - 4..base_y + 16 {
                walls.push(Run { x0: X - 2, x1: X + 12, y, z: z_wall, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(walls), false, None);
        // Non-symmetric L-shaped body so `b.com` is non-integer (triggering exact-integer `born + com - com` ULP flips
        // if corners are not inset into their solid octant).
        let size = [10, 12, 10];
        let mut cells = vec![0 as Kind; size[0] * size[1] * size[2]];
        for y in 0..size[1] {
            for z in 0..size[2] {
                for x in 0..size[0] {
                    if x < 7 || z < 6 {
                        cells[x + size[0] * (z + size[2] * y)] = kind(BRICK, OWN);
                    }
                }
            }
        }
        let body = Body::new(1, cells, size, [X, base_y, Z]).seat(bodies.origin);
        bodies.list.push(body);
        let mut rb = 16usize;
        bodies.step(STEP, &mut rb);
        (bodies.touches.len(), bodies.place_of(&bodies.list[0]), bodies.list[0].vel)
    };
    let (t0, p0, v0) = run_step0(0, 0);
    assert_eq!(t0, 0, "freshly cut body adjacent to standing walls must not snag them on step 0");
    for (ox, oz) in [(36, -23), (37, -23), (37, 23), (-300, 150), (300, -150)] {
        let (t, p, v) = run_step0(ox, oz);
        assert_eq!(t, 0, "shift ({ox},{oz}) snagged adjacent standing wall with {t} step-0 touches");
        let dp = (0..3).map(|a| (p[a] - p0[a]).abs()).fold(0.0f64, f64::max);
        let dv = (0..3).map(|a| (v[a] - v0[a]).abs()).fold(0.0f32, f32::max);
        assert!(dp < 1e-3 && dv < 1e-3, "shift ({ox},{oz}) diverged on step 0: dp={dp} dv={dv}");
    }

    // Direct `way_back` equidistant tie-break check: a point at `(x + 0.7, y + 0.7, z + 0.5)` with both +Y and +X
    // open is equidistant (0.3 cells) from both faces, so +Y must win consistently even when `x` is shifted by
    // 300 cells (`300.7f32 - 300.0 = 0.7000122`, which makes `first_x = 0.2999878 < 0.3` without the 1e-4 tie guard).
    let (n0, _) = way_back([0.7, 0.7, 0.5], [0, 0, 0], [0.0; 3], |c| c == [0, 0, 0]).unwrap();
    assert_eq!(n0, [0.0, 1.0, 0.0], "unshifted equidistant corner should prefer +Y");
    for shift_x in [37i32, -37, 300, -300, 1024] {
        let p = [shift_x as f32 + 0.7, 0.7, 0.5];
        let cell = [shift_x, 0, 0];
        let (n, _) = way_back(p, cell, [0.0; 3], |c| c == cell).unwrap();
        assert_eq!(n, n0, "way_back flipped normal at shift_x={shift_x}: got {n:?}, expected {n0:?}");
    }
}

/// #350: a whole run must not depend on where places are counted from. A wood slab cut free flush between two
/// walls, a floor and a storey, shoved up as the charges throw the house test's storeys (11.6 cells a second),
/// comes to rest as the same cells from origins up to 13,600 cells off, as far as the house's first bodies are born
/// from the origin. It is small and goes the same way each time, so unlike the house a difference is a step that
/// depends on the origin rather than chaos. It passes with and without #350's corner inset and `way_back` tie
/// guard (the snag they prevent is at rest here); `fresh_body_contacts_and_way_back_are_origin_invariant` is the
/// check that needs them.
#[test]
fn a_shoved_slab_between_walls_goes_the_same_from_every_origin() {
    let ground = city::ground(X, Z);
    let base_y = ground + 30;
    // What a run leaves: the cells of the world round the walls, and where each body still about is.
    let run = |dx: i32, dz: i32| {
        let mut bodies = Bodies::with_origin_shift(dx, dz);
        let mut walls: Vec<Run> = Vec::new();
        for z_wall in [Z - 1, Z + 10] {
            for y in base_y - 6..base_y + 18 {
                walls.push(Run { x0: X - 2, x1: X + 12, y, z: z_wall, kind: kind(CONCRETE, OWN) });
            }
        }
        // A floor a little under it, and the storey over it, flush on its top.
        for z in Z - 1..Z + 11 {
            walls.push(Run { x0: X - 2, x1: X + 12, y: base_y - 3, z, kind: kind(CONCRETE, OWN) });
            walls.push(Run { x0: X - 2, x1: X + 12, y: base_y + 12, z, kind: kind(CONCRETE, OWN) });
        }
        bodies.ground.push(Edit::Runs(walls), false, None);
        // A wood L, so its middle is not on a whole cell, and it lands whole.
        let size = [10, 12, 10];
        let cells: Vec<Kind> = (0..1200).map(|i| { let (x, z) = (i % 10, (i / 10) % 10); if x < 7 || z < 6 { kind(WOOD, OWN) } else { 0 } }).collect();
        bodies.aim([X, base_y, Z]);
        let mut slab = Body::new(1, cells, size, [X, base_y, Z]).seat(bodies.origin);
        slab.vel = [0.0, 11.6, 0.0];
        bodies.list.push(slab);
        bodies.next = 2;
        let mut t = 0.0;
        while !bodies.list.is_empty() && t < 4.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        let mut left: Vec<(usize, [f64; 3])> = bodies.list.iter().map(|b| (b.count, bodies.place_of(b))).collect();
        left.sort_by(|a, b| a.partial_cmp(b).unwrap());
        (bodies.ground.region([X - 12, ground - 4, Z - 12], [36, 64, 36]).cells, left)
    };
    let (cells, left) = run(0, 0);
    let wood = cells.iter().filter(|&&k| k != 0 && material(k) == WOOD).count();
    assert!(wood > 1000, "the slab came to rest as {wood} cells of its 1,056");
    assert!(left.is_empty(), "something is still about after four seconds");
    for (dx, dz) in [(36, -23), (37, -23), (37, 23), (-300, 150), (300, -150), (-500, 480), (511, -511), (4000, -4000), (-13600, -9400)] {
        let (c, l) = run(dx, dz);
        assert!(c == cells, "from an origin ({dx}, {dz}) cells off, the slab came to rest as other cells");
        assert_eq!(l.len(), left.len(), "from an origin ({dx}, {dz}) cells off, other bodies are still about");
        for (a, b) in l.iter().zip(&left) {
            let off = (0..3).map(|k| (a.1[k] - b.1[k]).abs()).fold(0.0, f64::max);
            assert!(a.0 == b.0 && off < 1e-3, "from an origin ({dx}, {dz}) cells off, a body of {} cells is {off} cells from where it is otherwise", a.0);
        }
    }
}
