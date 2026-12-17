//! A wide box decides what of it is loose in one call and lets it go in the next (#1924): what the world does in
//! between is how it stands when it comes down. And a falling wall's box waits in the support queue like a blast's.

use super::*;
use crate::kinds::{BRICK, OWN, kind};
use crate::scratch::BoxRun;
use std::collections::HashSet;

/// A brick slab on a pillar over the street, the pillar cut through: the slab and what is left of the pillar over
/// the cut hang on nothing. Returns the street's height.
fn hanging_slab(b: &mut Bodies) -> i32 {
    let gy = city::ground(X, Z);
    let brick = kind(BRICK, OWN);
    b.ground.push(Edit::Boxes(vec![
        BoxRun { x0: X - 4, x1: X + 4, y0: gy + 1, y1: gy + 40, z0: Z - 4, z1: Z + 4, kind: brick },
        BoxRun { x0: X - 24, x1: X + 24, y0: gy + 40, y1: gy + 52, z0: Z - 24, z1: Z + 24, kind: brick },
    ]), false, None);
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 6, x1: X + 6, y0: gy + 10, y1: gy + 20, z0: Z - 6, z1: Z + 6, kind: 0 }]), false, None);
    gy
}

/// Asks about the wide box round the cut and works it until it has decided, without letting anything go: the call
/// that decides returns, and the next lets go.
fn decide(b: &mut Bodies, gy: i32) {
    b.ask_far([X, gy + 15, Z], 12);
    for f in &mut b.far { f.wait = 0.0; }
    for _ in 0..400 {
        assert_eq!(b.far_slice(usize::MAX, true), 0, "deciding lets nothing go");
        if b.far.iter().any(|f| f.solved.is_some()) { return; }
    }
    panic!("the wide box never decided: {} jobs, {:?}", b.far.len(), b.far.first().map(|f| (f.low, f.wait, f.found.is_some(), f.blocks.is_some(), f.next_sector)));
}

/// The cells of the world each body made since `first` holds, where it was born. Each is in one body only.
fn born_cells(b: &Bodies, first: u32) -> Vec<[i32; 3]> {
    let mut at = Vec::new();
    for body in b.list.iter().filter(|x| x.id >= first && x.live.is_none()) {
        let [sx, sy, sz] = body.size;
        for y in 0..sy {
            for z in 0..sz {
                for x in 0..sx {
                    if body.cells[x + sx * (z + sz * y)] != 0 {
                        at.push([body.born[0] + x as i32, body.born[1] + y as i32, body.born[2] + z as i32]);
                    }
                }
            }
        }
    }
    at
}

/// The cells the decided box said were loose that are still in the world now, those of pieces too small to be
/// bodies apart (they are laid as rubble).
fn still_loose(b: &mut Bodies) -> (HashSet<[i32; 3]>, HashSet<[i32; 3]>) {
    let solved = b.far.iter().find_map(|f| f.solved.as_ref()).unwrap();
    let runs: Vec<(Run, bool)> = solved.pieces.iter().flat_map(|p| p.runs.iter().map(move |r| (*r, p.cells < SMALL)))
        .chain(solved.dust.iter().map(|r| (*r, false)))
        .collect();
    let (mut loose, mut crumbs) = (HashSet::new(), HashSet::new());
    for (r, small) in runs {
        for x in r.x0..r.x1 {
            if b.ground.solid(x, r.y, r.z) {
                assert!(loose.insert([x, r.y, r.z]), "a cell was loose twice: {:?}", [x, r.y, r.z]);
                if small { crumbs.insert([x, r.y, r.z]); }
            }
        }
    }
    (loose, crumbs)
}

/// Lets the decided box go, and checks that every cell still loose left the world once: as a body, as dust or as
/// rubble, never two of them and never staying in the world as well.
fn let_go_and_count(b: &mut Bodies) -> usize {
    let (loose, crumbs) = still_loose(b);
    assert!(!loose.is_empty());
    let first = b.next;
    b.out.clear();
    let made = b.far_slice(usize::MAX, true);
    assert!(b.far.iter().all(|f| f.solved.is_none()), "the decided box must be let go on the next call");
    assert!(made > 0);
    let bodies = born_cells(b, first);
    let mut seen = HashSet::new();
    for c in &bodies {
        assert!(seen.insert(*c), "a cell is in two bodies: {c:?}");
        assert!(loose.contains(c), "a body holds a cell that was not loose when it was let go: {c:?}");
        assert!(!b.ground.solid(c[0], c[1], c[2]), "a cell is both a body's and the world's: {c:?}");
    }
    // What was decided dust is told in runs; nothing of the slab is small enough to be crumbs here.
    let solved_dust: usize = {
        let mut n = 0;
        let mut i = 0;
        while i < b.out.len() {
            if b.out[i] == DUST { n += b.out[i + 2 + 4] as usize; }
            i += 2 + b.out[i + 1] as usize;
        }
        n
    };
    for c in loose.iter().filter(|c| !crumbs.contains(*c)) {
        assert!(!b.ground.solid(c[0], c[1], c[2]), "a loose cell stayed in the world: {c:?}");
    }
    assert_eq!(bodies.len() + solved_dust, loose.len(), "cells were lost or made: {} in bodies, {solved_dust} as dust, {} loose", bodies.len(), loose.len());
    made
}

/// Nothing over the cut stands in the world (it all came down), and the slab is gone from where it was.
fn nothing_floats(b: &mut Bodies, gy: i32) {
    for y in gy + 20..gy + 52 {
        for z in Z - 24..Z + 24 {
            for x in X - 24..X + 24 {
                assert!(!b.ground.solid(x, y, z), "a cell floats over the cut at {:?}", [x, y, z]);
            }
        }
    }
}

#[test]
fn a_decided_box_lets_go_what_it_found() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    // Nothing has left the world while it was deciding.
    assert!(b.ground.solid(X, gy + 45, Z) && b.list.is_empty());
    let_go_and_count(&mut b);
    nothing_floats(&mut b, gy);
}

#[test]
fn what_is_dug_out_between_deciding_and_letting_go_is_in_no_body() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    // Someone digs a trench through the slab, and fills part of the pillar's cut with another kind, in between.
    let (lo, hi) = ([X - 24, gy + 40, Z - 2], [X + 24, gy + 52, Z + 2]);
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: lo[0], x1: hi[0], y0: lo[1], y1: hi[1], z0: lo[2], z1: hi[2], kind: 0 }]), false, None);
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 2, x1: X + 2, y0: gy + 30, y1: gy + 32, z0: Z - 2, z1: Z + 2, kind: kind(crate::kinds::CONCRETE, OWN) }]), false, None);
    let first = b.next;
    let_go_and_count(&mut b);
    for c in born_cells(&b, first) {
        assert!(!(0..3).all(|a| c[a] >= lo[a] && c[a] < hi[a]), "a body holds a cell that was dug out: {c:?}");
    }
    // The refilled cells came down as what they are now.
    let concrete = b.list.iter().flat_map(|x| x.cells.iter()).filter(|&&k| material(k) == crate::kinds::CONCRETE).count();
    assert_eq!(concrete, 32, "cells changed in between must come down as their new kind");
    nothing_floats(&mut b, gy);
}

#[test]
fn a_second_blast_between_deciding_and_letting_go_takes_only_what_it_left() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    // A second rocket lands on the slab before it is let go: its crater and its own debris are not let go again.
    b.blast([X + 10, gy + 46, Z + 10], 4, None, false);
    let_go_and_count(&mut b);
    for _ in 0..600 {
        for f in &mut b.far { f.wait = 0.0; }
        b.out.clear();
        b.advance(1.0 / 60.0);
        if b.far.is_empty() && b.support_jobs.is_empty() { break; }
    }
    assert!(b.far.is_empty() && b.support_jobs.is_empty(), "the blast's own work must finish");
    nothing_floats(&mut b, gy);
}

#[test]
fn a_car_on_the_slab_comes_down_with_it_and_is_not_buried() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    let car = crate::bodies::living::tests::car(&mut b, [X - 21, gy + 52, Z - 9]);
    for _ in 0..60 { b.advance(1.0 / 60.0); }
    let at = |b: &Bodies| b.list.iter().find(|x| x.id == car).map(|x| x.pos[1]).unwrap();
    let parked = at(&b);
    decide(&mut b, gy);
    let_go_and_count(&mut b);
    for _ in 0..180 { b.advance(1.0 / 60.0); }
    let car_body = b.list.iter().find(|x| x.id == car).expect("the car must still be there");
    assert!(at(&b) < parked - 10.0, "the car must fall with the slab ({parked} -> {})", at(&b));
    // None of the car's cells is buried in the world's.
    let lo = b.origin.cell(car_body.pos);
    let buried = (-3..=3).flat_map(|dy| (-3..=3).map(move |dx| [lo[0] + dx, lo[1] + dy, lo[2]])).filter(|c| {
        let local = crate::bodies::carve::world_to_local(car_body, b.origin.middle(*c));
        let (x, y, z) = (local[0].floor() as i32, local[1].floor() as i32, local[2].floor() as i32);
        let [sx, sy, sz] = car_body.size.map(|s| s as i32);
        (0..sx).contains(&x) && (0..sy).contains(&y) && (0..sz).contains(&z)
            && car_body.cells[(x + sx * (z + sz * y)) as usize] != 0
            && b.ground.solid(c[0], c[1], c[2])
    }).count();
    assert_eq!(buried, 0, "the car must not be buried in what it fell on");
}

#[test]
fn a_tower_in_waves_leaves_nothing_hanging() {
    // Taller than a wide box: it comes down a box at a time, each wave decided in one call and let go in the next.
    let mut b = Bodies::new();
    let gy = city::ground(X, Z);
    let brick = kind(BRICK, OWN);
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 12, x1: X + 12, y0: gy + 1, y1: gy + 420, z0: Z - 12, z1: Z + 12, kind: brick }]), false, None);
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 14, x1: X + 14, y0: gy + 10, y1: gy + 20, z0: Z - 14, z1: Z + 14, kind: 0 }]), false, None);
    b.ask_far([X, gy + 15, Z], 12);
    let mut lets_go = 0;
    for _ in 0..2_000 {
        for f in &mut b.far { f.wait = 0.0; }
        if b.far.iter().any(|f| f.solved.is_some()) {
            let_go_and_count(&mut b);
            lets_go += 1;
        } else {
            b.far_slice(usize::MAX, true);
        }
        if b.far.is_empty() { break; }
    }
    assert!(b.far.is_empty(), "the waves must end");
    assert!(lets_go >= 2, "a tower taller than a box comes down in more than one wave (got {lets_go})");
    for y in gy + 20..gy + 420 {
        for z in Z - 12..Z + 12 {
            for x in X - 12..X + 12 {
                assert!(!b.ground.solid(x, y, z), "a cell of the tower hangs at {:?}", [x, y, z]);
            }
        }
    }
}

#[test]
fn a_decided_box_does_not_wait_for_the_phones_support_jobs() {
    // On a phone a wide box waits while a big support job holds its region: one decided holds no region, and goes.
    let mut b = Bodies::new();
    b.set_budget(Tier::Phone, 16, 48, 1200);
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    let at = [X + 400, city::ground(X + 400, Z) + 8, Z];
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: at[0] - 6, x1: at[0] + 6, y0: at[1] - 7, y1: at[1] + 30, z0: Z - 6, z1: Z + 6, kind: kind(BRICK, OWN) }]), false, None);
    b.blast(at, 5, None, false);
    assert!(b.far_waits_for_support(), "a blast's box must be big enough to hold the phone's wide boxes");
    assert!(b.far_is_gathered());
    let_go_and_count(&mut b);
}

#[test]
fn a_falling_walls_box_queues_and_leaves_room_for_blasts() {
    let mut b = Bodies::new();
    let gy = city::ground(X, Z);
    // A 48 x 96 x 48 box (`crush` of a heavy fragmenting fall) queues while the queue is near empty.
    b.release_box_below([X, gy + 10, Z], 6, [48, 96, 48], 48, 4);
    assert_eq!(b.support_jobs.len(), 1, "a falling wall's box must queue");
    b.release_box_below([X + 400, gy + 10, Z], 6, [48, 96, 48], 48, 4);
    assert_eq!(b.support_jobs.len(), 2);
    // With two ahead of it, it comes down at once: the rest of the queue is for blasts, and nothing is forced.
    b.release_box_below([X + 800, gy + 10, Z], 6, [48, 96, 48], 48, 4);
    assert_eq!(b.support_jobs.len(), 2, "with two queued it must not queue");
    for k in 0..b.support_job_limit() - 2 {
        let x = X + 1200 + 400 * k as i32;
        b.release_box_below([x, city::ground(x, Z) + 14, Z], 16, SETTLE, 48, usize::MAX);
    }
    assert_eq!(b.support_jobs.len(), b.support_job_limit(), "the blasts must still find room");
}

#[test]
fn the_same_blasts_come_down_the_same_twice() {
    let run = || {
        let mut b = Bodies::new();
        let gy = hanging_slab(&mut b);
        b.ask_far([X, gy + 15, Z], 12);
        b.crush([X + 20, gy + 46, Z], 120_000.0, true);
        let mut words: Vec<u32> = Vec::new();
        for _ in 0..240 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            words.extend(b.list.iter().flat_map(|x| [x.id, x.pos[0].to_bits(), x.pos[1].to_bits(), x.pos[2].to_bits()]));
        }
        words
    };
    assert_eq!(run(), run(), "the same world and blasts must make the same bodies in the same places");
}

#[test]
fn a_wave_into_a_decided_box_starts_it_over() {
    // A wave from the box below, into the same box, after it decided: what the wave loosened is not in what it
    // decided, so it is asked again rather than the wave being folded into a box about to let go without it.
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    let low = b.far[0].low;
    b.schedule_far(low, [X, gy + 60, Z], 32, false, true);
    assert_eq!(b.far.len(), 1);
    assert!(b.far[0].solved.is_none() && b.far[0].found.is_none(), "a wave into a decided box must start it over");
    for _ in 0..400 {
        for f in &mut b.far { f.wait = 0.0; }
        b.far_slice(usize::MAX, true);
        if b.far.is_empty() { break; }
    }
    assert!(b.far.is_empty());
    nothing_floats(&mut b, gy);
}
