//! Who walks or runs pushes light loose pieces aside (#3175), and nothing else is met otherwise than without that.
use super::super::contacts::ROAD;
use super::super::living::tests::{car, level, person, records, spot, the, PERSON};
use super::super::solver_step::aside::OFF;
use super::*;
use crate::kinds::{GLASS, STEEL, WOOD};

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

/// A wall `thick` cells thick with its face at `x`, across the whole way.
fn wall(b: &mut Bodies, x: i32, thick: i32, of: u8) {
    let rows = (ROAD..ROAD + 30).flat_map(|y| (WAY - 20..WAY + 20).map(move |z| Run { x0: x, x1: x + thick, y, z, kind: kind(of, OWN) }));
    b.ground.push(Edit::Runs(rows.collect()), false, None);
}

/// The paces (shares of a sprint), and how far ahead of them a thing is set down.
const PACES: [(f32, i32); 3] = [(0.2, 5), (0.53, 7), (1.0, 9)];

/// A walk, a jog and a sprint onto a plank of 15 kg on end, with a wall behind it that would stop who goes as well, and
/// then a stop: how deep the plank was in them (cells), and how fast it moved after the stop (cells/s), by its place and not
/// by its speed, which says nothing of a piece that is pushed out. `off`: how far from the middle of their way it stands.
fn pressed(go: f32, ahead: i32, off: f32, frames: usize) -> [f32; 2] {
    let mut b = Bodies::new();
    level(&mut b);
    let id = person(&mut b, [760, ROAD + 4, WAY - 1], 70.0);
    walk(&mut b, id, 30, 0.0);
    walk(&mut b, id, 60, go);
    let x = spot(&b, id)[0] as i32 + ahead + 2;
    wall(&mut b, x, 3, STEEL);
    let plank = piece(&mut b, id, ahead, 0, [2, 7, 2], 25, [0.0; 3]);
    b.list.iter_mut().find(|p| p.id == plank).unwrap().pos[2] += off;
    let (mut deepest, mut fastest) = (0.0f32, 0.0f32);
    for _ in 0..frames {
        walk(&mut b, id, 1, go);
        deepest = deepest.max(deep(&b, id, plank));
    }
    for _ in 0..60 {
        let Some(from) = b.list.iter().find(|p| p.id == plank).map(|p| p.pos) else { break };
        walk(&mut b, id, 1, 0.0);
        let Some(to) = b.list.iter().find(|p| p.id == plank).map(|p| p.pos) else { break };
        let moved = sub(to, from);
        fastest = fastest.max(dot(moved, moved).sqrt() / DT);
    }
    [deepest, fastest]
}

/// An accepted tradeoff (#3175), and not how it ought to be: a light piece that is pressed to a wall has nowhere to go, and
/// sinks into who presses it until the wall itself stops them, two cells for a plank two cells thick. When they stop, it is
/// pushed out of them, and moves at up to 49 cells/s for a step or two (15 without the rule). A rule that met such a piece
/// as ever kept it out, and also brought runners to a stop in the loose wood of a broken window, 1 m/s and less for a second
/// and more, which was the worse of the two. This holds the depth and the speed where they were accepted, so that neither
/// gets worse unnoticed.
#[test]
fn a_plank_pressed_to_a_wall_sinks_into_the_walker_no_deeper_than_accepted() {
    let (mut deepest, mut fastest) = ([0.0f32; 3], [0.0f32; 3]);
    for (i, (go, ahead)) in PACES.into_iter().enumerate() {
        for off in [-1.5, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5] {
            for frames in [12, 16, 24, 40] {
                let [deep, fast] = pressed(go, ahead, off, frames);
                (deepest[i], fastest[i]) = (deepest[i].max(deep), fastest[i].max(fast));
            }
        }
    }
    assert!(deepest.iter().all(|d| *d <= 2.05), "the plank was {deepest:?} cells deep, at a walk, a jog and a sprint");
    assert!(fastest.iter().all(|v| *v <= 50.0), "after the stop the plank went {fastest:?} cells/s, at a walk, a jog and a sprint");
}

/// Who goes at a wall for two seconds, with a piece of so many cells in between or none: how far they got (cells before its
/// face), the hardest blow they were told of against it, all they were told, and how many cells the wall lost.
fn at_a_wall(off: bool, (go, ahead): (f32, i32), (thick, of): (i32, u8), cells: usize, aside: f32) -> (f32, f32, Vec<u32>, usize) {
    OFF.set(off);
    let mut b = Bodies::new();
    level(&mut b);
    let id = person(&mut b, [760, ROAD + 4, WAY - 1], 70.0);
    walk(&mut b, id, 30, 0.0);
    walk(&mut b, id, 60, go);
    let x = spot(&b, id)[0] as i32 + ahead + 2;
    wall(&mut b, x, thick, of);
    if cells > 0 {
        let it = piece(&mut b, id, ahead, 0, [2, 9, 2], cells, [0.0; 3]);
        b.list.iter_mut().find(|p| p.id == it).unwrap().pos[2] += aside;
    }
    let (mut told, mut far, mut hardest) = (Vec::new(), f32::MIN, 0.0f32);
    for _ in 0..120 {
        told.extend(walk(&mut b, id, 1, go).0);
        far = far.max(spot(&b, id)[0]);
        hardest = records(&b.out, STRUCK).iter().filter(|s| [s[0], s[1]] == [id, 0]).map(|s| f32::from_bits(s[5])).fold(hardest, f32::max);
    }
    OFF.set(false);
    let stands = (ROAD..ROAD + 30).flat_map(|y| (WAY - 20..WAY + 20).flat_map(move |z| (x..x + thick).map(move |x| (x, y, z))));
    let lost = stands.filter(|&(x, y, z)| !b.ground.solid(x, y, z)).count();
    (x as f32 - far, hardest, told, lost)
}

/// A wall, a thin one and a closed window stop who goes at them as they do with nothing in between, whatever light piece
/// there is: they get no farther (2.5 cm for a moment, and never as near as a sprint at the bare wall brings them), the blow
/// against the wall is told and is no weaker, and the wall stands as it stood. A piece of 21 kg in between is met bit for bit
/// as without the rule.
#[test]
fn nobody_gets_through_a_wall_with_a_light_piece_in_between() {
    for pace in PACES {
        for of in [(3, STEEL), (1, BRICK), (1, GLASS)] {
            let (alone, blow, _, lost) = at_a_wall(false, pace, of, 0, 0.0);
            for cells in [18, 25] {
                for aside in [-1.5, 0.0, 1.0] {
                    let (far, struck, _, gone) = at_a_wall(false, pace, of, cells, aside);
                    assert!(far >= (alone - 0.25).max(1.5) && gone <= lost, "{pace:?}, wall {of:?}, {cells} cells {aside} off: {far} cells before the wall, alone {alone}; it lost {gone} cells, alone {lost}");
                    assert!(blow > 10.0 && struck >= blow * 0.9, "{pace:?}, wall {of:?}, {cells} cells {aside} off: the blow is told at {struck} cells/s, alone at {blow}");
                }
            }
            assert!(at_a_wall(true, pace, of, 35, 0.0).2 == at_a_wall(false, pace, of, 35, 0.0).2, "{pace:?}, wall {of:?}: a piece of 21 kg is met otherwise than without the rule");
        }
    }
}

/// A car, a ghost that is moved by who it stands for and a loose piece push a light piece as they do without the rule.
#[test]
fn only_who_walks_pushes_pieces_aside() {
    let pushed = |b: &mut Bodies, id: u32, by: &str, mut step: Box<dyn FnMut(&mut Bodies, usize)>| {
        let it = piece(b, id, if by == "car" { 26 } else { 12 }, 0, [3, 3, 3], 25, [0.0; 3]);
        let (from, mut told) = (spot(b, it), Vec::new());
        for i in 0..60 {
            step(b, i);
            b.out.clear();
            b.advance(DT);
            told.extend_from_slice(&b.out);
            told.extend(b.list.iter().flat_map(|p| p.pos.iter().chain(&p.vel).map(|v| v.to_bits()).collect::<Vec<_>>()));
        }
        assert!(b.list.iter().all(|p| p.id != it) || spot(b, it)[0] > from[0] + 2.0, "the {by} never met the piece");
        told
    };
    let same = |what: &str, [without, with]: [Vec<u32>; 2]| assert!(without == with, "{what}: the answers differ");
    same("a car", both(|b| {
        let id = car(b, [760, ROAD + 3, WAY - 9]);
        pushed(b, id, "car", Box::new(move |b, _| { b.drive(id, 1.0, 0.0, 0.0, false, false); }))
    }));
    same("a ghost", both(|b| {
        let id = b.ghost(PERSON, [760, ROAD, WAY - 2]);
        let from = spot(b, id);
        pushed(b, id, "ghost", Box::new(move |b, i| { b.place(id, add(from, [i as f32 * 0.5, 0.0, 0.0]), [0.0, 0.0, 0.0, 1.0]); }))
    }));
    same("a loose piece", both(|b| {
        let id = person(b, [760, ROAD + 4, WAY - 1], 70.0);
        let flung = piece(b, id, 20, 0, [4, 4, 4], 64, [90.0, 0.0, 0.0]);
        pushed(b, flung, "loose piece", Box::new(|_, _| ()))
    }));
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
