//! Who walks or runs pushes light loose pieces aside (#3175), and nothing else is met otherwise than without that.
use super::super::contacts::ROAD;
use super::super::living::tests::{car, level, person, records, spot, the};
use super::super::solver_step::aside::OFF;
use super::*;
use crate::kinds::{STEEL, WOOD};

/// Who runs along +x, and the middle of their way.
const WAY: i32 = 4056;
const DT: f32 = 1.0 / 60.0;

/// What `play` was told, word for word, without the rule and with it.
fn both(play: impl Fn(&mut Bodies) -> Vec<u32>) -> [Vec<u32>; 2] {
    [true, false].map(|off| {
        OFF.set(off);
        let mut b = Bodies::new();
        level(&mut b);
        let told = play(&mut b);
        OFF.set(false);
        told
    })
}

/// `n` frames, `id` told to go at a share of its sprint. Returns the words told and the least it went along +x (cells/s).
fn walk(b: &mut Bodies, id: u32, n: usize, go: f32) -> (Vec<u32>, f32) {
    let (mut told, mut least) = (Vec::new(), f32::MAX);
    for _ in 0..n {
        b.walk(id, 0.0, go, 0.0, 0.0, false);
        b.out.clear();
        b.advance(DT);
        told.extend_from_slice(&b.out);
        told.extend(the(b, id).vel.iter().chain(&spot(b, id)).map(|v| v.to_bits()));
        least = least.min(the(b, id).vel[0]);
    }
    (told, least)
}

fn sprinter(b: &mut Bodies) -> u32 {
    let id = person(b, [760, ROAD + 4, WAY - 1], 70.0);
    walk(b, id, 30, 0.0);
    walk(b, id, 60, 1.0);
    id
}

/// A loose piece of `cells` cells of wood, `ahead` cells before a body, `over` cells over the road, in the middle of its way.
fn piece(b: &mut Bodies, id: u32, ahead: i32, over: i32, size: [usize; 3], cells: usize, vel: V) -> u32 {
    let low = [spot(b, id)[0] as i32 + ahead, ROAD + over, WAY - size[2] as i32 / 2];
    let mut grid = vec![kind(WOOD, OWN); size[0] * size[1] * size[2]];
    grid[cells..].fill(0);
    let mut piece = Body::new(b.next, grid, size, low).seat(b.origin);
    (piece.lump, piece.vel) = (true, vel);
    b.next += 1;
    b.list.push(piece);
    b.next - 1
}

/// Two posts of steel with room for a body between them, their faces at `x`.
fn gate(b: &mut Bodies, x: i32) {
    let posts = (ROAD..ROAD + 24).flat_map(|y| (WAY - 8..WAY + 9).filter(|z| (z - WAY).abs() > 2).map(move |z| Run { x0: x, x1: x + 2, y, z, kind: kind(STEEL, OWN) }));
    b.ground.push(Edit::Runs(posts.collect()), false, None);
}

/// A beam of 15 kg that leans on both posts stopped a sprint as the posts would. What it weighs is paid once: 15 of 116 kg.
/// One of 21 kg is no light piece. (It breaks under a harder blow, and then its light pieces are.)
#[test]
fn a_light_piece_wedged_before_a_runner_no_longer_stops_a_sprint() {
    let run = |off: bool, cells: usize| {
        OFF.set(off);
        let mut b = Bodies::new();
        level(&mut b);
        let id = sprinter(&mut b);
        let x = spot(&b, id)[0] as i32 + 11;
        gate(&mut b, x);
        let beam = piece(&mut b, id, 9, 5, [2, 2, cells.div_ceil(4)], cells, [0.0; 3]);
        let weighs = 1.0 / the(&b, beam).inv_mass;
        let from = spot(&b, id)[0];
        let (told, least) = walk(&mut b, id, 16, 1.0);
        OFF.set(false);
        assert!(b.list.iter().any(|p| p.id == beam), "the beam of {weighs} kg broke, rule off: {off}");
        (told, weighs, least, spot(&b, id)[0] - from)
    };
    let (_, weighs, least, went) = run(true, 25);
    assert!((weighs - 15.0).abs() < 0.01 && least < 5.0 && went < 12.0, "without the rule {weighs} kg stops it: {least} cells/s, {went} cells on");
    let (_, _, least, went) = run(false, 25);
    assert!(least > 50.0 && went > 16.0, "the beam still slows a sprint to {least} cells/s, {went} cells on");
    let (without, weighs, least, went) = run(true, 35);
    assert!((weighs - 21.0).abs() < 0.01 && least < 5.0 && went < 12.0, "{weighs} kg, {least} cells/s, {went} cells on");
    assert!(without == run(false, 35).0, "a piece of 21 kg is met otherwise than without the rule");
}

/// What a sprinter is told of a 15 kg piece that comes at it, `off` cells from the middle of its way: each report whole.
fn thrown(speed: f32, off: f32) -> [Vec<Vec<u32>>; 2] {
    [true, false].map(|rule_off| {
        OFF.set(rule_off);
        let mut b = Bodies::new();
        level(&mut b);
        let id = sprinter(&mut b);
        let it = piece(&mut b, id, 14, 8, [3, 3, 3], 25, [-speed, 6.0, 0.0]);
        b.list.iter_mut().find(|p| p.id == it).unwrap().pos[2] += off;
        let mut hits = Vec::new();
        for _ in 0..20 {
            walk(&mut b, id, 1, 1.0);
            hits.extend(records(&b.out, STRUCK).into_iter().filter(|s| [s[0], s[1]] == [id, it] || [s[0], s[1]] == [it, id]));
        }
        OFF.set(false);
        hits
    })
}

/// A piece that flies at a sprinter strikes as ever, and with a corner too, two cells off the middle of their way: by how
/// fast it flies, and not by the part of that which goes along the middle of its touches. At 3 m/s it is pushed aside.
#[test]
fn a_piece_that_flies_at_a_runner_is_told_as_ever() {
    for speed in [42.0, 50.0, 80.0, 120.0] {
        for off in [0.0, 2.0] {
            let [without, with] = thrown(speed, off);
            assert!(!without.is_empty(), "nothing met it at {speed} cells/s, {off} cells off");
            assert!(without.first() == with.first(), "at {speed} cells/s, {off} cells off, the blow is told otherwise than without the rule: {} and {} reports", without.len(), with.len());
        }
    }
    let [without, with] = thrown(30.0, 0.0);
    let hardest = |hits: &[Vec<u32>]| hits.iter().map(|s| f32::from_bits(s[5])).fold(0.0, f32::max);
    assert!(hardest(&without) > 90.0 && hardest(&with) < 50.0, "a piece at 3 m/s is not pushed aside: {} and {} cells/s", hardest(&without), hardest(&with));
}

/// How deep a piece is in a body's box (cells), by the shortest way out.
fn deep(b: &Bodies, id: u32, piece: u32) -> f32 {
    let (body, Some(piece)) = (the(b, id), b.list.iter().find(|p| p.id == piece)) else { return 0.0 };
    let back = [-body.rot[0], -body.rot[1], -body.rot[2], body.rot[3]];
    let [x, y, z] = piece.size;
    (0..x * y * z).map(|i| {
        let cell = [i % x, i / x % y, i / x / y].map(|c| c as f32 + 0.5);
        let at = add(piece.pos, turn(piece.rot, sub(cell, piece.com)));
        let at = add(turn(back, sub(at, body.pos)), body.com);
        (0..3).map(|k| at[k].min(body.size[k] as f32 - at[k]) + 0.5).fold(f32::MAX, f32::min)
    }).fold(0.0, f32::max)
}

/// A walk, a jog and a sprint onto a plank of 15 kg on end, with a wall behind it that would stop who goes as well, and
/// then a stop: how deep the plank was in them (cells), and how fast it went after the stop (cells/s). `off`: how far from
/// the middle of their way it stands.
fn pressed(go: f32, ahead: i32, off: f32) -> [[f32; 2]; 2] {
    [true, false].map(|rule_off| {
        OFF.set(rule_off);
        let mut b = Bodies::new();
        level(&mut b);
        let id = person(&mut b, [760, ROAD + 4, WAY - 1], 70.0);
        walk(&mut b, id, 30, 0.0);
        walk(&mut b, id, 60, go);
        let x = spot(&b, id)[0] as i32 + ahead + 2;
        let wall = (ROAD..ROAD + 30).flat_map(|y| (WAY - 20..WAY + 20).map(move |z| Run { x0: x, x1: x + 3, y, z, kind: kind(STEEL, OWN) }));
        b.ground.push(Edit::Runs(wall.collect()), false, None);
        let plank = piece(&mut b, id, ahead, 0, [2, 7, 2], 25, [0.0; 3]);
        b.list.iter_mut().find(|p| p.id == plank).unwrap().pos[2] += off;
        let (mut deepest, mut fastest) = (0.0f32, 0.0f32);
        for _ in 0..16 {
            walk(&mut b, id, 1, go);
            deepest = deepest.max(deep(&b, id, plank));
        }
        for _ in 0..60 {
            walk(&mut b, id, 1, 0.0);
            let Some(plank) = b.list.iter().find(|p| p.id == plank) else { break };
            fastest = fastest.max(dot(plank.vel, plank.vel).sqrt());
        }
        OFF.set(false);
        [deepest, fastest]
    })
}
/// The paces, how far ahead the plank stands at each, and how far from the middle.
fn presses() -> impl Iterator<Item = (f32, i32, f32)> {
    [(0.2, 5), (0.53, 7), (1.0, 9)].into_iter().flat_map(|(go, ahead)| [-1.0, -0.5, 0.0, 0.5, 1.0, 1.5].map(|off| (go, ahead, off)))
}

/// It has nowhere to go, so it is no deeper in them than without the rule.
#[test]
fn a_plank_pressed_to_a_wall_stays_out_of_the_body() {
    for (go, ahead, off) in presses() {
        let [[without, _], [with, _]] = pressed(go, ahead, off);
        assert!(with <= without + 0.05, "at {go} of a sprint, {off} cells off, the plank is {with} cells deep, without the rule {without}");
    }
}

/// And it does not fly out of them when they stop.
#[test]
fn a_plank_pressed_to_a_wall_stays_put_when_the_walker_stops() {
    for (go, ahead, off) in presses() {
        let [[_, without], [_, with]] = pressed(go, ahead, off);
        assert!(with <= without + 0.5, "after a stop from {go} of a sprint, {off} cells off, the plank leaves at {with} cells/s, without the rule at {without}");
    }
}

#[test]
fn one_who_stands_is_met_as_ever() {
    let [without, with] = both(|b| {
        let id = person(b, [760, ROAD + 4, WAY - 1], 70.0);
        walk(b, id, 30, 0.0);
        let mut told = Vec::new();
        for speed in [0.0, 30.0, 50.0, 120.0] {
            piece(b, id, 5, 8, [3, 3, 3], 25, [-speed, 0.0, 0.0]);
            told.extend(walk(b, id, 40, 0.0).0);
        }
        told
    });
    assert!(without == with, "one who stands is met otherwise than without the rule");
}

/// The ground, a kerb, stairs, a car pushed and a car that strikes: no loose piece, and not a bit of it differs.
#[test]
fn where_nothing_loose_lies_nothing_changes() {
    let steps = |rise: i32, deep: i32, n: i32| move |b: &mut Bodies| {
        let runs = (0..n).flat_map(|i| (4030..4080).flat_map(move |z| (0..(i + 1) * rise).map(move |y| Run { x0: 800 + i * deep, x1: 800 + n * deep + 60, y: ROAD + y, z, kind: kind(BRICK, OWN) })));
        b.ground.push(Edit::Runs(runs.collect()), false, None);
        let id = person(b, [760, ROAD + 4, WAY - 1], 70.0);
        let mut told = walk(b, id, 30, 0.0).0;
        for go in [0.2, 0.53, 1.0] { told.extend(walk(b, id, 60, go).0); }
        assert!(spot(b, id)[0] > 830.0, "it got nowhere: {:?}", spot(b, id));
        told
    };
    let pushed = |b: &mut Bodies| {
        let id = person(b, [760, ROAD + 4, WAY - 1], 70.0);
        car(b, [790, ROAD + 3, WAY - 9]);
        let mut told = walk(b, id, 60, 0.0).0;
        told.extend(walk(b, id, 90, 1.0).0);
        told
    };
    let struck = |go: f32| move |b: &mut Bodies| {
        let id = person(b, [900, ROAD + 4, WAY - 1], 70.0);
        let car = car(b, [760, ROAD + 3, WAY - 9]);
        let mut told = Vec::new();
        let mut fastest = 0.0f32;
        for _ in 0..240 {
            b.drive(car, 1.0, 0.0, 0.0, false, false);
            told.extend(walk(b, id, 1, go).0);
            fastest = fastest.max(the(b, id).vel[0]);
        }
        assert!(fastest > 75.0 * go + 15.0, "the car never struck it: {fastest}");
        told
    };
    let same = |what: &str, [without, with]: [Vec<u32>; 2]| assert!(!without.is_empty() && without == with, "{what}: the answers differ");
    same("flat ground", both(steps(1, 1, 0)));
    same("a kerb", both(steps(2, 60, 1)));
    same("stairs", both(steps(2, 4, 12)));
    same("a car pushed", both(pushed));
    same("struck by a car, standing", both(struck(0.0)));
    same("struck by a car, walking", both(struck(0.2)));
}
