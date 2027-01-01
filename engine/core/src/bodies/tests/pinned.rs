//! A light board between a runner and a wall (#3175). A board that is in somebody is not at rest: made cells of the world
//! there, it lifts them or holds them fast.
use super::super::contacts::ROAD;
use super::super::living::tests::{level, person, spot, the};
use super::*;
use crate::kinds::{STEEL, WOOD};

/// Across the middle of the level, off every seam of the ground.
const WAY: i32 = 4056;
const DT: f32 = 1.0 / 60.0;

/// What a board did to who ran at it (cells).
#[derive(Debug)]
struct Pinned {
    /// How deep it was in them when it was made cells of the world, if it was.
    set: Option<f32>,
    /// How far they rose in the second after that.
    up: f32,
    /// How far its middle went past the wall's face.
    past: f32,
}

/// How deep a piece is in a body's box (cells), by the shortest way out.
fn deep(body: &Body, piece: &Body) -> f32 {
    let back = [-body.rot[0], -body.rot[1], -body.rot[2], body.rot[3]];
    let [x, y, z] = piece.size;
    (0..x * y * z).filter(|i| piece.cells[*i] != 0).map(|i| {
        let cell = [i % x, i / x / z, i / x % z].map(|c| c as f32 + 0.5);
        let at = add(piece.pos, turn(piece.rot, sub(cell, piece.com)));
        let at = add(turn(back, sub(at, body.pos)), body.com);
        (0..3).map(|k| at[k].min(body.size[k] as f32 - at[k]) + 0.5).fold(f32::MAX, f32::min)
    }).fold(0.0, f32::max)
}

/// Somebody runs at a stall of steel three cells deep. When they are `near` cells from its back wall, a board of 18 kg comes
/// loose a cell before the wall and a cell over the ground, `off` cells from the middle of their way: two cells thick, a foot
/// of one by three and over it a plate of three by four.
fn pinned(go: f32, near: f32, off: f32) -> Pinned {
    let mut b = Bodies::new();
    level(&mut b);
    let id = person(&mut b, [760, ROAD + 4, WAY - 1], 70.0);
    let walk = |b: &mut Bodies, go: f32| {
        b.walk(id, 0.0, go, 0.0, 0.0, false);
        b.out.clear();
        b.advance(DT);
    };
    (0..30).for_each(|_| walk(&mut b, 0.0));
    let face = spot(&b, id)[0] as i32 + 40;
    let steel = kind(STEEL, OWN);
    let back = (ROAD..ROAD + 30).flat_map(|y| (WAY - 20..WAY + 20).map(move |z| Run { x0: face, x1: face + 3, y, z, kind: steel }));
    let sides = (ROAD..ROAD + 20).flat_map(|y| [WAY - 5, WAY - 4, WAY + 3, WAY + 4].map(|z| Run { x0: face - 4, x1: face, y, z, kind: steel }));
    b.ground.push(Edit::Runs(back.collect()), false, None);
    b.ground.push(Edit::Runs(sides.collect()), false, None);
    let wall = face as f32;
    for _ in 0..600 {
        if wall - spot(&b, id)[0] < near {
            break;
        }
        walk(&mut b, go);
    }
    assert!(wall - spot(&b, id)[0] < near, "they got to the stall");
    let board = (0..2 * 3 * 7).map(|i| if i / 6 >= 3 || i / 2 % 3 == 1 { kind(WOOD, OWN) } else { 0 }).collect();
    let mut piece = Body::new(b.next, board, [2, 7, 3], [face - 3, ROAD + 1, WAY - 2]).seat(b.origin);
    (piece.lump, piece.pos[2]) = (true, piece.pos[2] + off);
    let board = piece.id;
    b.next += 1;
    b.list.push(piece);
    let (mut did, mut depth) = (Pinned { set: None, up: 0.0, past: f32::MIN }, 0.0);
    for _ in 0..180 {
        let was = spot(&b, id)[1];
        walk(&mut b, go);
        if let Some(piece) = b.list.iter().find(|p| p.id == board) {
            depth = deep(the(&b, id), piece);
            did.past = did.past.max(f32::from_bits(b.origin.words(piece.pos)[0]) - wall);
            continue;
        }
        did.set = Some(depth);
        for _ in 0..60 {
            did.up = did.up.max(spot(&b, id)[1] - was);
            walk(&mut b, go);
        }
        break;
    }
    did
}

/// A hundred runs at the board, at a jog and a sprint: it is never made cells of the world a cell deep in the runner, they
/// are not lifted by it, and it does not go into the wall.
#[test]
fn a_board_pinned_between_a_runner_and_a_wall_is_not_set_down_in_them() {
    let mut plays = Vec::new();
    for near in [7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 13.0, 14.0, 16.0, 18.0] {
        for off in [-1.0, -0.5, 0.0, 0.5, 1.0] {
            plays.extend([1.0, 0.53].map(|go| pinned(go, near, off)));
        }
    }
    let count = |is: &dyn Fn(&Pinned) -> bool| plays.iter().filter(|p| is(p)).count();
    let (inside, lifted, through) = (count(&|p| p.set.is_some_and(|d| d >= 1.0)), count(&|p| p.up >= 1.5), count(&|p| p.past > 0.0));
    assert_eq!((inside, lifted, through), (0, 0, 0), "of {} plays: the board was made cells a cell or more deep in the runner, lifted them a cell and a half, went into the wall", plays.len());
}
