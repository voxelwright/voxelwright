//! Who walks or runs pushes light loose pieces aside (#3175), and nothing else is met otherwise than without that.
use super::super::contacts::ROAD;
use super::super::living::tests::{car, level, person, spot, the};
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

/// At 5 m/s it strikes the body, and goes on doing so once the blow has slowed it. At 3 m/s it is pushed aside.
#[test]
fn a_piece_that_comes_fast_strikes_as_ever() {
    let thrown = |speed: f32| both(|b| {
        let id = sprinter(b);
        piece(b, id, 14, 8, [3, 3, 3], 25, [-speed, 0.0, 0.0]);
        let (told, least) = walk(b, id, 20, 1.0);
        assert!(least < 66.0, "nothing met it: {least}");
        told
    });
    let [without, with] = thrown(50.0);
    assert!(without == with, "a piece at 5 m/s is met otherwise than without the rule");
    let [without, with] = thrown(30.0);
    assert!(without != with, "a piece at 3 m/s is not pushed aside");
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
