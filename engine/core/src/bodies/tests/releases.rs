//! A wide box decides what of it is loose in one call and lets it go in the next (#1924): what the world does in
//! between is how it stands when it comes down. And a falling wall's box waits in the support queue like a blast's.

use super::*;
use crate::kinds::{BRICK, OWN, kind};
use crate::scratch::BoxRun;
use std::collections::HashSet;

/// A brick slab on a pillar over the street, the pillar cut through: the slab and what is left of the pillar over
/// the cut hang on nothing. Returns the street's height.
fn hanging_slab(b: &mut Bodies) -> i32 {
    let gy = slab_on_a_pillar(b, X);
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 6, x1: X + 6, y0: gy + 10, y1: gy + 20, z0: Z - 6, z1: Z + 6, kind: 0 }]), false, None);
    gy
}

/// A brick slab 48 x 12 x 48 on a pillar over the street at `x`. Returns the street's height there.
fn slab_on_a_pillar(b: &mut Bodies, x: i32) -> i32 {
    let gy = city::ground(x, Z);
    let brick = kind(BRICK, OWN);
    b.ground.push(Edit::Boxes(vec![
        BoxRun { x0: x - 4, x1: x + 4, y0: gy + 1, y1: gy + 40, z0: Z - 4, z1: Z + 4, kind: brick },
        BoxRun { x0: x - 24, x1: x + 24, y0: gy + 40, y1: gy + 52, z0: Z - 24, z1: Z + 24, kind: brick },
    ]), false, None);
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
    if made == 0 && b.far.iter().any(|f| f.at_once) {
        // Something filled in next to it in between: it was asked again, and nothing left the world.
        assert!(loose.iter().all(|c| b.ground.solid(c[0], c[1], c[2])), "a box asked again lets nothing go");
        return 0;
    }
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
    // Someone digs a trench through the slab in between.
    let (lo, hi) = ([X - 24, gy + 40, Z - 2], [X + 24, gy + 52, Z + 2]);
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: lo[0], x1: hi[0], y0: lo[1], y1: hi[1], z0: lo[2], z1: hi[2], kind: 0 }]), false, None);
    let first = b.next;
    let_go_and_count(&mut b);
    for c in born_cells(&b, first) {
        assert!(!(0..3).all(|a| c[a] >= lo[a] && c[a] < hi[a]), "a body holds a cell that was dug out: {c:?}");
    }
    nothing_floats(&mut b, gy);
}

/// Works the wide boxes, without the solver, until none is left.
fn drain_far(b: &mut Bodies) {
    for _ in 0..800 {
        for f in &mut b.far { f.wait = 0.0; }
        b.far_slice(usize::MAX, true);
        if b.far.is_empty() { return; }
    }
    panic!("the wide boxes never finished");
}

#[test]
fn a_pillar_mended_between_deciding_and_letting_go_holds_the_slab_up() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    // The cut is filled back in before the box lets go: the slab stands again, and nothing may fall.
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 4, x1: X + 4, y0: gy + 10, y1: gy + 20, z0: Z - 4, z1: Z + 4, kind: kind(BRICK, OWN) }]), false, None);
    assert_eq!(b.far_slice(usize::MAX, true), 0);
    assert!(b.far.iter().all(|f| f.solved.is_none()) && !b.far.is_empty(), "a mended box is asked again");
    drain_far(&mut b);
    assert!(b.list.is_empty(), "a slab standing on a mended pillar must not come down ({} bodies)", b.list.len());
    assert!(b.ground.solid(X, gy + 45, Z));
}

#[test]
fn a_roof_laid_on_a_decided_slab_comes_down_with_it() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    // A roof is laid on the slab in between: it was never found loose, and must not be left hanging.
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 20, x1: X + 20, y0: gy + 52, y1: gy + 56, z0: Z - 20, z1: Z + 20, kind: kind(BRICK, OWN) }]), false, None);
    drain_far(&mut b);
    for y in gy + 20..gy + 56 {
        for z in Z - 24..Z + 24 {
            for x in X - 24..X + 24 {
                assert!(!b.ground.solid(x, y, z), "a cell floats over the cut at {:?}", [x, y, z]);
            }
        }
    }
}

#[test]
fn ground_forgotten_and_grown_back_between_deciding_and_letting_go_is_asked_again() {
    for all in [false, true] {
        let mut b = Bodies::new();
        let gy = hanging_slab(&mut b);
        decide(&mut b, gy);
        if all { b.ground.forget_all(); } else { b.ground.forget_columns(X - 64, Z - 64, X + 64, Z + 64); }
        assert_eq!(b.far_slice(usize::MAX, true), 0, "ground that grew back is asked again, not let go as decided");
        drain_far(&mut b);
        let first_cells: usize = b.list.iter().map(|x| x.count).sum();
        assert!(first_cells == 0 || !b.ground.solid(X, gy + 45, Z), "the slab is either all there or all gone");
    }
}

#[test]
fn a_second_blast_between_deciding_and_letting_go_takes_only_what_it_left() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    // A second rocket lands on the slab before it is let go: its crater and its own debris are not let go again.
    b.blast([X + 10, gy + 46, Z + 10], 4, None, false);
    for _ in 0..800 {
        for f in &mut b.far { f.wait = 0.0; }
        if b.far.iter().any(|f| f.solved.is_some()) {
            let_go_and_count(&mut b);
        } else {
            b.out.clear();
            b.advance(1.0 / 60.0);
        }
        if b.far.is_empty() && b.support_jobs.is_empty() { break; }
    }
    assert!(b.far.is_empty() && b.support_jobs.is_empty(), "the boxes must finish");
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
            lets_go += (let_go_and_count(&mut b) > 0) as usize;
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
    for k in 0..3 {
        b.release_box_below([X + 400 * k, gy + 10, Z], 6, [48, 96, 48], 48, 4);
        assert_eq!(b.support_jobs.len(), k as usize + 1, "a falling wall's box must queue");
    }
    // With three ahead of it, it comes down at once: the rest of the queue is for blasts, and nothing is forced.
    b.release_box_below([X + 1200, gy + 10, Z], 6, [48, 96, 48], 48, 4);
    assert_eq!(b.support_jobs.len(), 3, "with three queued it must not queue");
    for k in 0..b.support_job_limit() - 3 {
        let x = X + 1600 + 400 * k as i32;
        b.release_box_below([x, city::ground(x, Z) + 14, Z], 16, SETTLE, 48, usize::MAX);
    }
    assert_eq!(b.support_jobs.len(), b.support_job_limit(), "the blasts must still find room");

    // A phone holds four: two falling walls' boxes, and two places stay for blasts.
    let mut p = Bodies::new();
    p.set_budget(Tier::Phone, 16, 48, 1200);
    for k in 0..3 {
        p.release_box_below([X + 400 * k, gy + 10, Z], 6, [48, 96, 48], 48, 4);
    }
    assert_eq!(p.support_jobs.len(), 2, "a phone queues two falling walls' boxes at most");
    for k in 0..2 {
        let x = X + 1600 + 400 * k;
        p.release_box_below([x, city::ground(x, Z) + 14, Z], 16, SETTLE, 48, usize::MAX);
    }
    assert_eq!(p.support_jobs.len(), 4, "both blasts must find room without forcing one through");
}

#[test]
fn the_same_blasts_come_down_the_same_twice() {
    let run = || {
        let mut b = Bodies::new();
        let gy = hanging_slab(&mut b);
        b.ask_far([X, gy + 15, Z], 12);
        b.crush([X + 20, gy + 46, Z], 120_000.0, true);
        let mut words: Vec<u32> = Vec::new();
        let mut far_went = false;
        for _ in 0..240 {
            for f in &mut b.far { f.wait = f.wait.min(0.1); }
            b.out.clear();
            b.advance(1.0 / 60.0);
            far_went |= b.far.is_empty();
            words.extend(b.list.iter().flat_map(|x| [x.id, x.pos[0].to_bits(), x.pos[1].to_bits(), x.pos[2].to_bits()]));
        }
        assert!(far_went && b.list.len() > 1, "the slab must come down as bodies ({} bodies)", b.list.len());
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

/// What a wide box is doing, to tell whether a call moved it on.
fn far_state(b: &Bodies) -> Option<(usize, usize, bool)> {
    b.far.first().map(|f| (f.next_sector, f.found.as_ref().map_or(0, |fd| fd.next), f.solved.is_some()))
}

#[test]
fn through_the_solver_a_box_is_decided_in_one_call_and_let_go_in_the_next() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    b.ask_far([X, gy + 15, Z], 12);
    let mut calls = 0;
    while !b.far.iter().any(|f| f.solved.is_some()) {
        for f in &mut b.far { f.wait = 0.0; }
        b.advance(1.0 / 60.0);
        calls += 1;
        assert!(calls < 200, "the box must be decided");
        assert!(b.ground.solid(X, gy + 45, Z), "nothing leaves the world before the box lets go");
    }
    let (lo, hi) = ([X - 24, gy + 40, Z - 2], [X + 24, gy + 52, Z + 2]);
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: lo[0], x1: hi[0], y0: lo[1], y1: hi[1], z0: lo[2], z1: hi[2], kind: 0 }]), false, None);
    let first = b.next;
    b.advance(1.0 / 60.0);
    assert!(b.far.iter().all(|f| f.solved.is_none()), "the call after it was decided lets it go");
    let born = born_cells(&b, first);
    assert!(born.len() > 20_000, "the slab came down as bodies ({} cells)", born.len());
    for c in born {
        assert!(!(0..3).all(|a| c[a] >= lo[a] && c[a] < hi[a]), "a body holds a cell that was dug out: {c:?}");
    }
}

#[test]
fn a_new_charge_into_a_decided_box_starts_it_over() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    decide(&mut b, gy);
    b.ask_far([X, gy + 15, Z], 12);
    assert_eq!(b.far.len(), 1);
    assert!(b.far[0].solved.is_none(), "a new charge into the same box asks it again");
    for _ in 0..400 {
        for f in &mut b.far { f.wait = 0.0; }
        b.far_slice(usize::MAX, true);
        if b.far.is_empty() { break; }
    }
    assert!(b.far.is_empty());
    nothing_floats(&mut b, gy);
}

#[test]
fn support_jobs_wait_at_most_two_calls_for_wide_boxes() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    // Wide boxes coming due one after another, and once the first is at work, a big blast's box away from the slab
    // round a block of brick that takes many slices to solve.
    for x in [X, X + 400, X + 1200] { b.ask_far([x, gy + 15, Z], 12); }
    while !b.far.iter().any(|f| f.found.is_some()) {
        for f in &mut b.far { f.wait = 0.0; }
        b.advance(1.0 / 60.0);
    }
    let at = [X + 800, city::ground(X + 800, Z) + 14, Z];
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: at[0] - 40, x1: at[0] + 40, y0: at[1] - 13, y1: at[1] + 100, z0: Z - 40, z1: Z + 40, kind: kind(BRICK, OWN) }]), false, None);
    b.release_box_below(at, 16, SETTLE, 48, usize::MAX);
    assert_eq!(b.support_jobs.len(), 1);
    let (mut idle, mut worst, mut far_calls) = (0, 0, 0);
    for _ in 0..600 {
        if b.support_jobs.is_empty() { break; }
        for f in &mut b.far { f.wait = 0.0; }
        let before = SF_PROF.with(|p| { let p = p.borrow(); p.gather_slices + p.solve_slices });
        let far = b.far.iter().any(|f| f.solved.is_some() || f.found.is_some());
        b.advance(1.0 / 60.0);
        let after = SF_PROF.with(|p| { let p = p.borrow(); p.gather_slices + p.solve_slices });
        far_calls += far as usize;
        idle = if after > before { 0 } else { idle + 1 };
        worst = worst.max(idle);
    }
    assert!(b.support_jobs.is_empty(), "the support job must finish");
    assert!(far_calls > 0, "the wide boxes must have been at work meanwhile");
    assert!(worst <= 2, "a support job waited {worst} calls in a row");
}

#[test]
fn a_wide_box_waits_at_most_two_calls_for_heavy_releases() {
    let mut b = Bodies::new();
    // Slabs on pillars, each blasted out from under it: each blast's support job lets a slab go, 27,648 cells.
    let xs: Vec<i32> = (0..5).map(|k| X + 160 * k).collect();
    let mut gy = 0;
    for &x in &xs { gy = slab_on_a_pillar(&mut b, x); }
    let hanging = hanging_slab(&mut b);
    b.ask_far([X, hanging + 15, Z], 12);
    for &x in &xs[1..] { b.blast([x, gy + 15, Z], 6, None, false); }
    let (mut stuck, mut worst, mut heavy) = (0, 0, 0);
    let mut was = far_state(&b);
    for _ in 0..600 {
        if b.far.is_empty() { break; }
        for f in &mut b.far { f.wait = 0.0; }
        let cells: usize = b.list.iter().map(|x| x.count).sum();
        b.advance(1.0 / 60.0);
        heavy += (b.list.iter().map(|x| x.count).sum::<usize>() >= cells + 8_000) as usize;
        let now = far_state(&b);
        stuck = if now == was && !b.far.is_empty() { stuck + 1 } else { 0 };
        worst = worst.max(stuck);
        was = now;
    }
    assert!(b.far.is_empty(), "the wide box must finish");
    assert!(heavy > 0, "some support job must have let a slab go");
    assert!(worst <= 2, "a wide box waited {worst} calls in a row");
}

#[test]
fn a_falling_walls_queued_box_is_answered_within_half_a_second() {
    let mut b = Bodies::new();
    // Two blasts' boxes ahead of it, as many as it queues behind.
    for k in 1..=2 {
        let x = X + 400 * k;
        b.release_box_below([x, city::ground(x, Z) + 14, Z], 16, SETTLE, 48, usize::MAX);
    }
    let gy = slab_on_a_pillar(&mut b, X);
    b.release_box_below([X, gy + 44, Z], 6, [48, 96, 48], 48, 4);
    assert_eq!(b.support_jobs.len(), 3, "the falling wall's box must queue behind the blasts'");
    let low = b.support_jobs[2].low();
    let mut calls = 0;
    while b.support_jobs.iter().any(|j| j.low() == low) {
        b.advance(1.0 / 60.0);
        calls += 1;
        assert!(calls <= 30, "a falling wall's box must be answered within 30 calls (half a second)");
    }
    eprintln!("falling wall's box answered after {calls} calls");
}

#[test]
fn heavy_releases_hold_a_wide_box_back_two_calls_at_most() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    assert!(!b.far_held(), "nothing waiting, nothing held");
    b.ask_far([X, gy + 15, Z], 12);
    b.far[0].wait = 0.0;
    // However many support jobs let a building go, call after call, the third call works the wide box.
    assert!(b.far_held() && b.far_held() && !b.far_held());
    b.far_slice(1, true);
    assert!(b.far_held(), "working it starts the count again");
}

#[test]
fn a_wave_into_a_box_that_has_found_what_stands_starts_it_over() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    b.ask_far([X, gy + 15, Z], 12);
    b.far[0].wait = 0.0;
    while b.far[0].found.is_none() { b.far_slice(1, false); }
    let low = b.far[0].low;
    b.schedule_far(low, [X, gy + 60, Z], 32, false, true);
    assert!(b.far[0].found.is_none() && b.far[0].solved.is_none(), "what it found is from before the wave");
    drain_far(&mut b);
    nothing_floats(&mut b, gy);
}

#[test]
fn support_jobs_wait_at_most_two_calls_behind_ready_boxes_at_30_hz() {
    // Empty wide boxes all ready at once gather in a single slice: the call that lets one go must not gather the
    // next, or each box keeps the support jobs waiting a call longer.
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    for k in 0..4 {
        // A slab with nothing under it, alone in its sector, high in an empty box.
        let (sx, sy, sz) = ((X + 1600 * k).div_euclid(64) * 64, (gy + 600).div_euclid(64) * 64, Z.div_euclid(64) * 64);
        b.ground.push(Edit::Boxes(vec![BoxRun { x0: sx + 8, x1: sx + 40, y0: sy + 8, y1: sy + 16, z0: sz + 8, z1: sz + 40, kind: kind(BRICK, OWN) }]), false, None);
        b.ask_far([sx + 24, sy + 8, sz + 24], 12);
    }
    let at = [X + 800, city::ground(X + 800, Z) + 14, Z];
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: at[0] - 40, x1: at[0] + 40, y0: at[1] - 13, y1: at[1] + 100, z0: Z - 40, z1: Z + 40, kind: kind(BRICK, OWN) }]), false, None);
    b.release_box_below(at, 16, SETTLE, 48, usize::MAX);
    let (mut idle, mut worst) = (0, 0);
    for _ in 0..600 {
        if b.support_jobs.is_empty() { break; }
        for f in &mut b.far { f.wait = 0.0; }
        let before = SF_PROF.with(|p| { let p = p.borrow(); p.gather_slices + p.solve_slices });
        b.advance(1.0 / 30.0);
        let after = SF_PROF.with(|p| { let p = p.borrow(); p.gather_slices + p.solve_slices });
        idle = if after > before { 0 } else { idle + 1 };
        worst = worst.max(idle);
    }
    assert!(b.support_jobs.is_empty(), "the support job must finish");
    assert!(worst <= 2, "a support job waited {worst} calls in a row");
}

#[test]
fn a_pillar_mended_while_the_box_gathers_holds_the_slab_up() {
    // Which blocks stand is asked when the box is first gathered; the pillar is mended while its cells still come in.
    for roof_first in [false, true] {
        let mut b = Bodies::new();
        let gy = hanging_slab(&mut b);
        if roof_first {
            // A roof laid after deciding asks the box again first.
            decide(&mut b, gy);
            b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 20, x1: X + 20, y0: gy + 52, y1: gy + 56, z0: Z - 20, z1: Z + 20, kind: kind(BRICK, OWN) }]), false, None);
            assert_eq!(b.far_slice(usize::MAX, true), 0);
        } else {
            b.ask_far([X, gy + 15, Z], 12);
        }
        b.far[0].wait = 0.0;
        while b.far[0].found.is_none() { b.far_slice(1, false); }
        b.ground.push(Edit::Boxes(vec![BoxRun { x0: X - 4, x1: X + 4, y0: gy + 10, y1: gy + 20, z0: Z - 4, z1: Z + 4, kind: kind(BRICK, OWN) }]), false, None);
        drain_far(&mut b);
        assert!(b.list.is_empty(), "a slab on a mended pillar must stand (roof first: {roof_first}, {} bodies)", b.list.len());
    }
}

#[test]
fn the_same_wave_into_a_box_that_has_found_what_stands_starts_it_over() {
    let mut b = Bodies::new();
    let gy = hanging_slab(&mut b);
    b.ask_far([X, gy + 15, Z], 12);
    b.far[0].wait = 0.0;
    while b.far[0].found.is_none() { b.far_slice(1, false); }
    // The same impact, already the box's (as in a stocked display area), comes again with a wave.
    let impact = ([X, gy + 60, Z], 32);
    b.far[0].impacts.push(impact);
    let low = b.far[0].low;
    b.schedule_far(low, impact.0, impact.1, false, true);
    assert!(b.far[0].found.is_none(), "what it found is from before the wave, whatever its impact");
}

#[test]
fn support_jobs_wait_at_most_two_calls_behind_boxes_coming_due_by_turns() {
    // Boxes whose waits run out one after another, each with something loose, at 30 Hz.
    let mut b = Bodies::new();
    let gy = city::ground(X, Z);
    for k in 0..6 {
        let (sx, sy, sz) = ((X + 1600 * k).div_euclid(64) * 64, (gy + 600).div_euclid(64) * 64, Z.div_euclid(64) * 64);
        b.ground.push(Edit::Boxes(vec![BoxRun { x0: sx + 8, x1: sx + 40, y0: sy + 8, y1: sy + 16, z0: sz + 8, z1: sz + 40, kind: kind(BRICK, OWN) }]), false, None);
        b.ask_far([sx + 24, sy + 8, sz + 24], 12);
        b.far.last_mut().unwrap().wait = 0.03 * (5 - k) as f32;
    }
    let at = [X + 800, gy + 14, Z];
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: at[0] - 40, x1: at[0] + 40, y0: at[1] - 13, y1: at[1] + 100, z0: Z - 40, z1: Z + 40, kind: kind(BRICK, OWN) }]), false, None);
    b.release_box_below(at, 16, SETTLE, 48, usize::MAX);
    let (mut idle, mut worst) = (0, 0);
    for _ in 0..600 {
        if b.support_jobs.is_empty() { break; }
        let before = SF_PROF.with(|p| { let p = p.borrow(); p.gather_slices + p.solve_slices });
        b.advance(1.0 / 30.0);
        let after = SF_PROF.with(|p| { let p = p.borrow(); p.gather_slices + p.solve_slices });
        idle = if after > before { 0 } else { idle + 1 };
        worst = worst.max(idle);
    }
    assert!(b.support_jobs.is_empty(), "the support job must finish");
    assert!(worst <= 2, "a support job waited {worst} calls in a row");
}

#[test]
fn falling_walls_boxes_that_overlap_force_through_no_more_than_one_of_them() {
    // Overlapping boxes must keep their order, so they queue even past the rule; a blast then finds the queue full.
    // What is forced through is a falling wall's box, as small as one that came down at once on arriving.
    let mut p = Bodies::new();
    p.set_budget(Tier::Phone, 16, 48, 1200);
    let gy = city::ground(X, Z);
    for k in 0..3 { p.release_box_below([X + 32 * k, gy + 10, Z], 6, [48, 96, 48], 48, 4); }
    let queued = p.support_jobs.len();
    let fronts: Vec<usize> = p.support_jobs.iter().map(|j| j.size().iter().product()).collect();
    for k in 0..2 {
        let x = X + 1600 + 400 * k;
        p.release_box_below([x, city::ground(x, Z) + 14, Z], 16, SETTLE, 48, usize::MAX);
    }
    let forced = queued + 2 - p.support_jobs.len();
    assert!(forced <= 1, "{forced} jobs forced through");
    if forced == 1 { assert!(fronts[0] <= CRUSH_CELLS, "what was forced through is a falling wall's box"); }
}

#[test]
fn desktop_bay_idle_crush_settles_without_reopening_support_queue() {
    use super::streaming::{BayClearGuard, make_test_bay_pack};
    let _bay = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, 20, Some(([120, 120, 260, 260], 180)));
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();
    assert!(crate::bay::on());

    let mut desktop = Bodies::new();
    desktop.set_budget(Tier::Desktop, 64, 320, 2_000);
    let gy = city::ground(180, 180);
    // Idle Desktop Bay queue: a stray falling-wall `[48,96,48]` crush runs synchronously without reopening support_jobs.
    desktop.release_box_below([180, gy + 20, 180], 6, [48, 96, 48], 48, 4);
    assert!(desktop.support_jobs.is_empty(), "idle Desktop Bay crush must not reopen support_jobs");

    // Grazing loose LEAVES with no WOOD trunk nearby on idle Desktop Bay must not queue a 1 M-cell release_tree or Far job.
    let leaf_y = gy + 20;
    desktop.ground.push(
        Edit::Boxes(vec![BoxRun { x0: 175, x1: 186, y0: leaf_y, y1: leaf_y + 12, z0: 175, z1: 186, kind: kind(LEAVES, OWN) }]),
        false,
        None,
    );
    desktop.crush([180, leaf_y + 2, 180], 120_000.0, true);
    assert!(desktop.support_jobs.is_empty(), "grazing loose LEAVES on idle Desktop Bay must not reopen support_jobs");
    assert!(desktop.far.is_empty(), "grazing loose LEAVES with no trunk must not schedule a Far job");

    // Busy Desktop Bay queue: while a blast is queued, `[48,96,48]` still queues normally.
    desktop.release_box_below([180, gy + 20, 180], 16, SETTLE, 48, usize::MAX);
    assert_eq!(desktop.support_jobs.len(), 1);
    desktop.release_box_below([500, gy + 20, 180], 6, [48, 96, 48], 48, 4);
    assert_eq!(desktop.support_jobs.len(), 2, "busy Desktop Bay queue must still defer crush behind blasts");

    // Phone Bay keeps queueing `[48,96,48]` even when idle.
    let mut phone = Bodies::new();
    phone.set_budget(Tier::Phone, 16, 48, 1200);
    phone.release_box_below([180, gy + 20, 180], 6, [48, 96, 48], 48, 4);
    assert_eq!(phone.support_jobs.len(), 1, "Phone Bay must keep queueing [48,96,48] crush jobs");
}
