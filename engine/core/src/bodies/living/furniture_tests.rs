//! Someone who runs with the strength of a given mass breaks the furniture they run into whole, and it is gone from the
//! picture with it (#2969). A café table's top is 5 cm of wood at the height where a 10 cm cell ends: it stood in no
//! cell, so a runner broke a seat under it and the table went on being drawn, whole.
use super::super::*;
use super::road_tests::{Street, street};
use super::tests::{person, run, spot, the};
use crate::houses::{Site, build::furnished_room};
use crate::scratch::Scratch;

const STEP: f32 = 1.0 / 120.0;
const FOOT: i32 = 21;
const SPRINT: f32 = 70.0;
const STRONG: f32 = 3000.0;
/// Where the room's corner is, and the line of the run through it (quarter cells back from its front).
const CORNER: [i32; 2] = [700, 700];
const LINE: f32 = 160.0;

/// What stands in the room: its name, its middle (quarter cells) and its turn.
type Things<'a> = &'a [(&'a str, [f32; 3], u8)];

struct Room {
    _street: Street,
    bodies: Bodies,
    id: u32,
    turn: f32,
    /// The least speed along the run, and the kinds of the pieces that flew.
    slowest: f32,
    flew: Vec<Kind>,
}

/// The cells each of the room's pieces of furniture is drawn in, in the order they were told.
fn pieces(things: Things, turn: f32) -> Vec<Vec<[i32; 3]>> {
    let (s, c) = turn.sin_cos();
    things.iter().map(|&(_, [a, y, o], _)| {
        let (x, z) = (CORNER[0] as f32 + (a * c - o * s) / 4.0, CORNER[1] as f32 + (a * s + o * c) / 4.0);
        let mut found = Vec::new();
        let up = FOOT + (y / 4.0) as i32;
        for (dx, dz) in (-3..=3).flat_map(|dx| (-3..=3).map(move |dz| (dx, dz))) {
            crate::bay::pieces_in(x as i32 + dx, z as i32 + dz, [up - 12, up + 12], &mut found);
        }
        assert!(found.len() <= 1, "one thing at each place: {found:?}");
        found.first().map_or_else(Vec::new, |&p| crate::bay::piece_cells(p).into_iter().map(|c| c.0).collect())
    }).collect()
}

/// How many of these cells anything is drawn in, as the page makes its sectors out of the world and the edits.
fn drawn(edits: &[Edit], cells: &[[i32; 3]]) -> usize {
    let side = crate::tree::SIDE as i32;
    let mut sectors: Vec<[i32; 3]> = cells.iter().map(|c| c.map(|v| v.div_euclid(side))).collect();
    sectors.sort_unstable();
    sectors.dedup();
    let mut s = Scratch::new();
    s.finer = true;
    sectors.into_iter().map(|at| {
        crate::sector(&mut s, at[0], at[1], at[2], 0, edits, &mut Vec::new());
        cells.iter().filter(|c| c.map(|v| v.div_euclid(side)) == at).filter(|c| {
            let [x, y, z] = c.map(|v| v.rem_euclid(side) as usize);
            s.cells[crate::tree::at(x, y, z)] != 0
        }).count()
    }).sum()
}

fn stand(bodies: &mut Bodies, cells: &[[i32; 3]]) -> usize {
    cells.iter().filter(|c| bodies.ground.solid(c[0], c[1], c[2])).count()
}

/// Someone at a sprint along `LINE` from `a` 24 on, in a room turned by so much.
fn ready(things: Things, turn: f32, mass: f32) -> Room {
    ready_on(|| street(0, &[]), things, turn, mass)
}

/// The same, on other ground than a street of nothing else.
fn ready_on(lay: impl FnOnce() -> Street, things: Things, turn: f32, mass: f32) -> Room {
    // (The room before it stood under the same number, and `clear` leaves it where it was.)
    crate::bay::reset();
    let street = lay();
    crate::bay::landmarks(true);
    let site = Site::level(CORNER.map(|v| v * 10), (turn * 1e6) as i32, FOOT);
    let uses = [crate::houses::ShopUse::Salon; 3];
    for (id, [x, z], foot, turn) in crate::landmarks::raise_with_fitted(std::slice::from_ref(&site), Some((0, uses, furnished_room(things)))) {
        assert_eq!(crate::bay::hero(id, x, z, foot, turn), 1);
    }
    let (s, c) = turn.sin_cos();
    let mut bodies = Bodies::new();
    let from = [CORNER[0] as f32 + (24.0 * c - LINE * s) / 4.0, CORNER[1] as f32 + (24.0 * s + LINE * c) / 4.0];
    let id = person(&mut bodies, [from[0] as i32 - 1, FOOT + 1, from[1] as i32 - 1], SPRINT);
    assert!(mass == 0.0 || bodies.smash(id, mass));
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let body = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
    body.rouse();
    body.vel = [turn.cos() * SPRINT, 0.0, turn.sin() * SPRINT];
    Room { _street: street, bodies, id, turn, slowest: f32::MAX, flew: Vec::new() }
}

/// The same, and told to go on for so many steps.
fn sprint(things: Things, turn: f32, mass: f32, steps: usize) -> Room {
    let mut room = ready(things, turn, mass);
    room.go(steps);
    room
}

impl Room {
    fn go(&mut self, steps: usize) {
        let (s, c) = self.turn.sin_cos();
        for _ in 0..steps {
            self.bodies.walk(self.id, self.turn, 1.0, 0.0, 0.0, false);
            self.bodies.out.clear();
            let next = self.bodies.next;
            self.bodies.advance(STEP);
            let vel = the(&self.bodies, self.id).vel;
            self.slowest = self.slowest.min(vel[0] * c + vel[2] * s);
            for b in self.bodies.list.iter().filter(|b| b.id >= next) {
                self.flew.extend(b.cells.iter().copied().filter(|&k| k != 0));
            }
        }
    }
    /// How far along the line they are (quarter cells from the room's front).
    fn along(&self) -> f32 {
        let (at, (s, c)) = (spot(&self.bodies, self.id), self.turn.sin_cos());
        ((at[0] - CORNER[0] as f32) * c + (at[2] - CORNER[1] as f32) * s) * 4.0
    }
    /// Of each thing: how many cells it is drawn in, and how many of those still stand and are still drawn.
    fn left(&mut self, things: Things) -> Vec<[usize; 3]> {
        let edits: Vec<Edit> = self.bodies.ground.edits.to_vec();
        pieces(things, self.turn).iter().map(|cells| [cells.len(), stand(&mut self.bodies, cells), drawn(&edits, cells)]).collect()
    }
}

const TURNS: [f32; 2] = [0.0, 0.31];

#[test]
fn a_table_in_the_way_goes_whole_and_the_one_behind_it_stays() {
    for turn in TURNS {
        let things: Things = &[("cafe table", [160.0, 0.0, LINE], 2), ("cafe table", [160.0, 0.0, LINE + 80.0], 2), ("cafe table", [420.0, 0.0, LINE], 2)];
        let mut room = sprint(things, turn, STRONG, 80);
        let left = room.left(things);
        eprintln!("turned {turn}: {left:?}, slowest {:.1}, at {:.0}", room.slowest, room.along());
        assert!(left[0][0] > 80, "a top, two seats and their legs: {left:?}");
        assert_eq!(left[0][1..], [0, 0], "turned {turn}: nothing of it stands or is drawn");
        for other in &left[1..] {
            assert_eq!(other[2], other[0], "turned {turn}: those beside it and behind it are drawn whole");
        }
        assert!(room.along() > 190.0 && (SPRINT * 0.8..SPRINT - 0.2).contains(&room.slowest), "it slows them a little: {}", room.slowest);
        let wood = room.flew.iter().filter(|&&k| material(k) == WOOD).count();
        assert!(wood > 0 && wood * 2 > room.flew.len(), "what flies is of the wood it is drawn in: {wood} of {}", room.flew.len());
    }
}

/// The top of a table reaches further than anything of it that stands.
#[test]
fn a_table_clipped_at_its_edge_goes_whole() {
    for turn in TURNS {
        for aside in [-15.0, 15.0] {
            let things: Things = &[("cafe table", [160.0, 0.0, LINE + aside], 0)];
            let mut room = sprint(things, turn, STRONG, 60);
            let left = room.left(things);
            assert_eq!(left[0][1..], [0, 0], "turned {turn}, {aside} aside: {left:?}");
        }
        let things: Things = &[("cafe table", [160.0, 0.0, LINE + 40.0], 0)];
        let mut room = sprint(things, turn, STRONG, 60);
        let left = room.left(things);
        assert_eq!((left[0][2], room.bodies.ground.edits.len()), (left[0][0], 0), "turned {turn}: passed by, it is left alone");
    }
}

#[test]
fn a_chair_goes_and_a_lamp_over_their_head_stays() {
    for turn in TURNS {
        let things: Things = &[("chair", [160.0, 0.0, LINE], 2), ("lamp", [160.0, 112.0, LINE], 0), ("lamp", [240.0, 112.0, LINE], 0)];
        let mut room = sprint(things, turn, STRONG, 60);
        let left = room.left(things);
        eprintln!("turned {turn}: {left:?}, slowest {:.1}", room.slowest);
        assert_eq!(left[0][1..], [0, 0], "turned {turn}");
        assert!(left[1][0] > 4 && left[1][2] == left[1][0] && left[2][2] == left[2][0], "turned {turn}: both lamps hang as they did: {left:?}");
        assert!(room.slowest > SPRINT * 0.85, "a chair is light: {}", room.slowest);
    }
}

#[test]
fn a_counter_goes_whole_and_costs_more_than_a_table() {
    for turn in TURNS {
        let of = |name| {
            let things: Things = &[(name, [160.0, 0.0, LINE], 2)];
            let mut room = sprint(things, turn, STRONG, 90);
            let left = room.left(things);
            eprintln!("{name} turned {turn}: {left:?}, slowest {:.1}, at {:.0}", room.slowest, room.along());
            assert_eq!(left[0][1..], [0, 0], "{name}, turned {turn}");
            assert!(room.along() > 200.0, "{name}: they go on");
            room.slowest
        };
        let (table, counter) = (of("cafe table"), of("counter"));
        assert!(counter < table - 2.0 && counter > 30.0, "{table} past a table, {counter} past a counter");
    }
}

/// Laying out a long counter took over 4 ms in Wasm, in every step that somebody was in the middle of where it had been.
#[test]
fn a_piece_is_laid_out_when_it_breaks_and_not_in_every_step_they_are_in_it() {
    for name in ["cafe table", "counter"] {
        let things: Things = &[(name, [160.0, 0.0, LINE], 2)];
        let laid = || crate::bodies::breach::LAID_OUT.with(|n| n.get());
        let before = laid();
        let mut room = sprint(things, 0.0, STRONG, 90);
        assert_eq!(room.left(things)[0][1..], [0, 0], "{name} goes whole");
        // (Once more if the step that broke it met a part of it that they were not yet in.)
        assert!((1..=2).contains(&(laid() - before)), "{name}: laid out {} times", laid() - before);
    }
}

#[test]
fn a_wall_behind_a_table_opens_as_wide_as_the_body_and_no_wider() {
    let walls = |bodies: &mut Bodies| -> usize {
        (0..30).flat_map(|y| (660..800).map(move |z| (y, z))).filter(|&(y, z)| (746..752).any(|x| bodies.ground.solid(x, FOOT + y, z))).count()
    };
    let lost = |things: Things| {
        let mut room = sprint(things, 0.0, STRONG, 100);
        let whole = walls(&mut Bodies::new());
        assert!(room.along() > 220.0, "through both: {}", room.along());
        let left = room.left(&things[1..]);
        assert!(left.iter().all(|l| l[1..] == [0, 0]), "{left:?}");
        whole - walls(&mut room.bodies)
    };
    let alone = lost(&[("wall", [196.0, 0.0, LINE], 0)]);
    let with = lost(&[("wall", [196.0, 0.0, LINE], 0), ("cafe table", [176.0, 0.0, LINE], 2)]);
    eprintln!("the wall loses {alone} cells alone and {with} behind a table");
    assert!(alone > 60 && with <= alone + alone / 5, "{alone} alone, {with} behind a table");
}

#[test]
fn a_plant_goes_with_its_leaves() {
    for turn in TURNS {
        let things: Things = &[("plant", [160.0, 0.0, LINE], 0)];
        let mut room = sprint(things, turn, STRONG, 60);
        let left = room.left(things);
        assert!(left[0][0] > 50 && left[0][1..] == [0, 0], "turned {turn}: {left:?}");
        let cells = pieces(things, turn).concat();
        assert_eq!(cells.iter().filter(|c| room.bodies.ground.kind(c[0], c[1], c[2]) != 0).count(), 0, "turned {turn}: no leaf is left in the air");
    }
}

#[test]
fn a_table_goes_and_what_holds_behind_it_stops_them() {
    let things: Things = &[("cafe table", [160.0, 0.0, LINE], 2), ("safe", [196.0, 0.0, LINE], 0)];
    let mut room = sprint(things, 0.0, STRONG, 90);
    let left = room.left(&things[..1]);
    assert_eq!(left[0][1..], [0, 0], "{left:?}");
    assert!((150.0..180.0).contains(&room.along()), "at the block: {}", room.along());
    let safe: usize = (745..753).map(|x| (21..36).filter(|&y| room.bodies.ground.solid(x, y, 740)).count()).sum();
    assert_eq!(safe, 8 * 15, "the block is whole");
}

#[test]
fn what_is_no_furniture_still_stops_them_and_who_has_no_strength_breaks_none() {
    let safe: Things = &[("safe", [160.0, 0.0, LINE], 0)];
    let room = sprint(safe, 0.0, STRONG, 60);
    assert!(room.along() < 150.0 && room.bodies.ground.edits.is_empty(), "a block of steel: {}", room.along());
    let things: Things = &[("cafe table", [160.0, 0.0, LINE], 2)];
    let mut room = sprint(things, 0.0, 0.0, 60);
    let left = room.left(things);
    assert_eq!((left[0][2], room.bodies.ground.edits.len()), (left[0][0], 0));
}

/// The same shapes put down as cells, in no house: nothing says that they are furniture, so they go by the rule for walls
/// (`thin`), which is how many cells stand one behind the other. A flat top, a seat and a counter are too deep for it.
#[test]
fn cells_in_the_shape_of_furniture_stand_by_the_rule_for_walls() {
    use crate::kinds::{OWN, PLASTER};
    type Blocks<'a> = &'a [(u8, [i32; 3], [i32; 3])];
    let (x, z) = (CORNER[0] + 40, CORNER[1] + LINE as i32 / 4);
    let shapes: [(&str, Blocks); 3] = [
        ("a flat top one cell thick", &[(PLASTER, [0, 4, -5], [8, 5, 5]), (WOOD, [3, 0, -1], [5, 4, 1])]),
        ("a wooden chair", &[(WOOD, [0, 4, -2], [5, 5, 3]), (WOOD, [4, 5, -2], [5, 10, 3]), (WOOD, [0, 0, -2], [1, 4, -1]), (WOOD, [0, 0, 2], [1, 4, 3]), (WOOD, [4, 0, -2], [5, 4, -1]), (WOOD, [4, 0, 2], [5, 4, 3])]),
        ("a counter 10 high", &[(WOOD, [0, 0, -7], [6, 10, 7])]),
    ];
    for (what, blocks) in shapes {
        let mut runs: Vec<Run> = blocks.iter().flat_map(|&(stuff, lo, hi)| (lo[1]..hi[1]).flat_map(move |y| (lo[2]..hi[2]).map(move |dz| Run { x0: x + lo[0], x1: x + hi[0], y: FOOT + y, z: z + dz, kind: crate::kinds::kind(stuff, OWN) }))).collect();
        runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        let mut room = ready(&[], 0.0, STRONG);
        room.bodies.ground.push(Edit::Runs(runs), false, None);
        room.go(120);
        assert_eq!(room.bodies.ground.edits.len(), 1, "{what}: nothing of it is broken");
        assert!(room.along() < 170.0 && room.slowest < 5.0, "{what}: it stops them, at {} and {}", room.along(), room.slowest);
    }
}

/// A wall that tears open round them keeps what stands against it beside the opening, and stays up behind that.
#[test]
fn a_tear_leaves_the_furniture_along_the_wall() {
    for (aside, at) in [(-30.0, 190.0), (-30.0, 192.0), (30.0, 190.0), (30.0, 192.0)] {
        let things: Things = &[("wall", [196.0, 0.0, LINE], 0), ("chair", [at, 0.0, LINE + aside], 2)];
        let went = |tears: bool| {
            let mut room = ready(things, 0.0, STRONG);
            let chair = pieces(things, 0.0).swap_remove(1);
            let behind: Vec<[i32; 3]> = chair.iter().map(|c| [c[0] + 1, c[1], c[2]]).filter(|c| !chair.contains(c) && room.bodies.ground.solid(c[0], c[1], c[2])).collect();
            let wall: Vec<[i32; 3]> = (0..30).flat_map(|y| (700..780).flat_map(move |z| (746..752).map(move |x| [x, FOOT + y, z]))).filter(|c| room.bodies.ground.solid(c[0], c[1], c[2])).collect();
            assert!(room.bodies.rupture(room.id, tears));
            room.go(100);
            assert!(room.along() > 220.0, "through the wall: {}", room.along());
            let left = room.left(things)[1];
            (left, behind.len(), stand(&mut room.bodies, &behind), wall.len() - stand(&mut room.bodies, &wall))
        };
        let (plain, torn) = (went(false), went(true));
        eprintln!("{at} {aside}: {plain:?}, torn {torn:?}");
        assert!(torn.3 > plain.3 + 60, "{aside}: the wall is torn: {plain:?} {torn:?}");
        assert!(torn.0 == plain.0 && torn.0[2] > 20, "{aside}: the chair is as it was: {plain:?} {torn:?}");
        assert!(torn.1 > 3 && torn.1 == torn.2, "{aside}: and the wall behind it stands: {torn:?}");
    }
}

/// The wall next door, in one line with theirs and touching it, is another building's and stands.
#[test]
fn a_tear_ends_where_the_building_does() {
    // (Theirs ends a little beside them.)
    let things: Things = &[("wall", [196.0, 0.0, LINE - 136.0], 0)];
    let mut room = ready(things, 0.0, STRONG);
    let end = (700..800).rev().find(|&z| room.bodies.ground.solid(748, FOOT + 10, z)).expect("a wall") + 1;
    let of = |bodies: &mut Bodies, z: std::ops::Range<i32>| (FOOT..FOOT + 30).flat_map(|y| z.clone().flat_map(move |z| (745..753).map(move |x| [x, y, z]))).filter(|c| bodies.ground.solid(c[0], c[1], c[2])).collect::<Vec<_>>();
    let theirs = of(&mut room.bodies, end - 30..end);
    assert!(crate::bay::house_at([748, FOOT + 10, end - 1]).is_some() && crate::bay::house_at([748, FOOT + 10, end]).is_none());
    let next: Vec<Run> = (FOOT..FOOT + 30).flat_map(|y| (end..end + 30).map(move |z| Run { x0: 748, x1: 750, y, z, kind: crate::kinds::kind(crate::kinds::PLASTER, crate::kinds::OWN) })).collect();
    room.bodies.ground.push(Edit::Runs(next), false, None);
    room.bodies.ground.worlds_own = room.bodies.ground.edits.len();
    let door = of(&mut room.bodies, end..end + 30);
    assert!(room.bodies.rupture(room.id, true));
    room.go(100);
    let lost = theirs.len() - stand(&mut room.bodies, &theirs);
    eprintln!("theirs ends at {end}, {lost} cells of it gone");
    assert!(room.along() > 220.0 && lost > 200, "{} {lost}", room.along());
    // (The opening itself is as wide as it always was.)
    let aside: Vec<[i32; 3]> = door.into_iter().filter(|c| c[2] > 744).collect();
    assert_eq!(stand(&mut room.bodies, &aside), aside.len(), "the next building's");
}

/// A whole building's wall outside every lot, which touches the wall of a building of the map. That one's lot reaches out over the
/// opening, and its wall stands all the same.
#[test]
fn a_tear_outside_every_lot_ends_at_the_next_one() {
    use sim_scenarios::{SyntheticBaySpec, SyntheticBuilding, build_bay1_bytes, load_bay_bytes};
    let plaster = crate::kinds::kind(crate::kinds::PLASTER, crate::kinds::OWN);
    // (Theirs ends a little beside them, at the lot's side.)
    let (things, end): (Things, i32) = (&[("wall", [196.0, 0.0, LINE - 136.0], 0)], 746);
    let lay = || {
        let mut spec = SyntheticBaySpec::fine_128m(20);
        let verts = vec![[600, end, 3], [1000, end, 3], [1000, end + 200, 3], [600, end + 200, 3 | 4]];
        spec.buildings.push(SyntheticBuilding { verts, roof: 140, wall: plaster, trim: plaster, style: 30 | (30 << 8) | 1 << 16 | 7 << 24, base: 20 });
        load_bay_bytes(&build_bay1_bytes(&spec)).unwrap();
        Street
    };
    let mut room = ready_on(lay, things, 0.0, STRONG);
    let fill = |x: std::ops::Range<i32>, y: std::ops::Range<i32>, kind: Kind| Edit::Runs(y.flat_map(|y| (end..end + 40).map(move |z| (y, z))).map(|(y, z)| Run { x0: x.start, x1: x.end, y, z, kind }).collect());
    for edit in [fill(690..810, FOOT..FOOT + 60, 0), fill(690..810, FOOT - 4..FOOT, plaster), fill(748..750, FOOT..FOOT + 30, plaster)] {
        room.bodies.ground.push(edit, false, None);
    }
    room.bodies.ground.worlds_own = room.bodies.ground.edits.len();
    assert!(breakup::building_of(748, end - 1).is_none() && breakup::building_of(748, end).is_some() && breakup::building_out_to(748, end - 1) == breakup::building_of(748, end));
    assert!(crate::bay::house_at([748, FOOT + 10, end - 1]).is_some() && crate::bay::house_at([748, FOOT + 10, end]).is_none());
    let of = |bodies: &mut Bodies, z: std::ops::Range<i32>| (FOOT..FOOT + 30).flat_map(|y| z.clone().flat_map(move |z| (748..750).map(move |x| [x, y, z]))).filter(|c| bodies.ground.solid(c[0], c[1], c[2])).collect::<Vec<_>>();
    let (theirs, next) = (of(&mut room.bodies, end - 30..end), of(&mut room.bodies, end..end + 40));
    assert!(room.bodies.rupture(room.id, true));
    room.go(100);
    let (lost, other) = (theirs.len() - stand(&mut room.bodies, &theirs), next.len() - stand(&mut room.bodies, &next));
    eprintln!("{lost} cells of theirs gone, {other} of the {} next door", next.len());
    assert!(room.along() > 220.0 && lost > 200 && next.len() == 2400 && other == 0, "{} {lost} {other}", room.along());
}

/// A house's wall that stands on a foot of something else: each cell is asked whose it is, not each column by its lowest.
#[test]
fn a_wall_on_another_foot_tears_over_it() {
    let went = |foot: bool| {
        let things: Things = &[("wall", [196.0, if foot { 20.0 } else { 0.0 }, LINE], 0)];
        let mut room = ready(things, 0.0, STRONG);
        if foot {
            let runs: Vec<Run> = (FOOT..FOOT + 5).flat_map(|y| (700..780).map(move |z| Run { x0: 748, x1: 750, y, z, kind: crate::kinds::kind(crate::kinds::PLASTER, crate::kinds::OWN) })).collect();
            room.bodies.ground.push(Edit::Runs(runs), false, None);
            room.bodies.ground.worlds_own = room.bodies.ground.edits.len();
            assert!(crate::bay::house_at([748, FOOT + 2, 740]).is_none() && crate::bay::house_at([748, FOOT + 8, 740]).is_some());
        }
        let wall: Vec<[i32; 3]> = (0..30).flat_map(|y| (700..780).flat_map(move |z| (748..750).map(move |x| [x, FOOT + y, z]))).filter(|c| room.bodies.ground.solid(c[0], c[1], c[2])).collect();
        assert!(room.bodies.rupture(room.id, true));
        room.go(100);
        assert!(room.along() > 220.0, "{}", room.along());
        wall.into_iter().filter(|c| !room.bodies.ground.solid(c[0], c[1], c[2])).collect::<Vec<_>>()
    };
    let (whole, two) = (went(false), went(true));
    eprintln!("{} cells gone of one wall, {} of one on a foot", whole.len(), two.len());
    assert!(whole.len() > 400 && whole == two);
}

/// Cells that somebody put there, of one kind, in the world's own.
fn build(room: &mut Room, x: i32, high: i32, z: std::ops::Range<i32>, stuff: Kind) -> Vec<[i32; 3]> {
    let runs: Vec<Run> = (FOOT..FOOT + high).flat_map(|y| z.clone().map(move |z| Run { x0: x, x1: x + 1, y, z, kind: stuff })).collect();
    let cells = runs.iter().map(|r| [r.x0, r.y, r.z]).collect();
    room.bodies.ground.push(Edit::Runs(runs), false, None);
    cells
}

const OWN_STEEL: Kind = crate::kinds::kind(crate::kinds::STEEL, crate::kinds::OWN);
const TABLE: Things = &[("cafe table", [160.0, 0.0, LINE], 2)];

/// A table goes with its own cells. A sheet or a post of steel that a player put through its foot lost seven: they were
/// taken for the foot, which is of steel as well (the second review).
#[test]
fn what_somebody_built_into_a_table_stays() {
    for (high, z) in [(30, 737..743), (7, 739..740), (12, 739..740), (30, 739..740)] {
        for x in 734..746 {
            let mut room = ready(TABLE, 0.0, STRONG);
            let built = build(&mut room, x, high, z.clone(), OWN_STEEL);
            room.go(110);
            assert_eq!(stand(&mut room.bodies, &built), built.len(), "{high} high at x {x}");
        }
    }
    // Of the very kind that the table has there: nothing tells it from a repair, and so it stays too.
    let mut room = ready(TABLE, 0.0, STRONG);
    let foot: Vec<[i32; 3]> = pieces(TABLE, 0.0).concat().into_iter().filter(|c| material(room.bodies.ground.kind(c[0], c[1], c[2])) == crate::kinds::STEEL).collect();
    let mut runs: Vec<Run> = foot.iter().map(|&[x, y, z]| Run { x0: x, x1: x + 1, y, z, kind: room.bodies.ground.kind(x, y, z) }).collect();
    runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
    room.bodies.ground.push(Edit::Runs(runs), false, None);
    room.go(110);
    assert!(foot.len() > 5 && stand(&mut room.bodies, &foot) == foot.len(), "{} of {}", stand(&mut room.bodies, &foot), foot.len());
}

/// A page that comes to ten frames a second sees only every twelfth step, and a short hop lay between two of them or over both.
#[test]
fn time_without_footing_is_the_same_however_it_is_asked_for() {
    let hop = |call: usize, after: usize| {
        let mut room = ready(TABLE, 0.0, STRONG);
        let (mut each, mut last, mut most) = (Vec::new(), 0, 0);
        for i in 0..(120 / call) {
            room.bodies.walk(room.id, 0.0, 1.0, 0.0, 0.0, false);
            if i * call == after {
                room.bodies.list.iter_mut().find(|b| b.id == room.id).unwrap().pos[1] += 5.0;
            }
            room.bodies.out.clear();
            room.bodies.advance(call as f32 * STEP);
            last = room.bodies.footless(room.id);
            most = most.max(last);
            each.push(last);
        }
        (most, last, each)
    };
    let (most, last, each) = hop(1, 12);
    assert!(most > 6 && last == 0, "{each:?}");
    for call in [2, 4, 12] {
        let (slow, last, each) = hop(call, 12);
        assert!(slow.abs_diff(most) <= 1 && last == 0, "{most} at 120 Hz, {each:?} in calls of {call} steps");
    }
    // Nobody is counted who was never given any strength.
    let room = ready(TABLE, 0.0, 0.0);
    assert_eq!(room.bodies.footless(room.id), 0);
}

/// They broke a table a cell behind a sheet of steel that stopped them, and had spent the charge on it.
#[test]
fn nothing_is_broken_behind_what_holds() {
    let near = { let _room = ready(TABLE, 0.0, STRONG); pieces(TABLE, 0.0).concat().iter().map(|c| c[0]).min().unwrap() };
    for x in near - 5..=near {
        let mut room = ready(TABLE, 0.0, STRONG);
        let whole = room.left(TABLE)[0][1];
        let built = build(&mut room, x, 30, 730..750, OWN_STEEL);
        let on = built.iter().filter(|c| pieces(TABLE, 0.0).concat().contains(c)).count();
        room.go(90);
        assert_eq!(room.bodies.smashed(room.id), 0, "the sheet is at {x}, the table from {near}");
        assert!(room.left(TABLE)[0][1] >= whole && stand(&mut room.bodies, &built) == built.len(), "{on} cells in one");
    }
}

/// A quarter-cell run with nothing in it (it ends where it begins) marked the cell it lay in as built.
#[test]
fn an_empty_run_of_an_edit_has_changed_no_cell() {
    let mut room = ready(TABLE, 0.0, STRONG);
    let (lo, hi) = ([730, FOOT + 1, 738], [738, FOOT + 3, 742]);
    assert_eq!(room.bodies.ground.changed_by(lo, hi), None);
    for x1 in [2930, 2929] {
        let run = Run { x0: 2930, x1, y: (FOOT + 2) << 2, z: 740 << 2, kind: OWN_STEEL };
        room.bodies.ground.push(Edit::Fine(vec![run], 2), true, None);
        assert_eq!(room.bodies.ground.changed_by(lo, hi), None, "quarter cells 2930 to {x1}");
    }
    let run = Run { x0: 2930, x1: 2931, y: (FOOT + 2) << 2, z: 740 << 2, kind: OWN_STEEL };
    room.bodies.ground.push(Edit::Fine(vec![run], 2), true, None);
    assert_eq!(room.bodies.ground.changed_by(lo, hi).map(|who| who.iter().filter(|&&by| by != 0).count()), Some(1), "one that is not empty has");
}

/// What comes back while they are still in it is broken again, whether the edit is taken out or the world mends it.
#[test]
fn a_counter_mended_round_a_runner_breaks_again() {
    let things: Things = &[("counter", [160.0, 0.0, LINE], 2)];
    for how in ["taken out", "given back", "the solver's"] {
        let mut room = ready(things, 0.0, STRONG);
        let whole = room.left(things)[0][1];
        while room.bodies.smashed(room.id) == 0 && room.along() < 200.0 {
            room.go(1);
        }
        assert_eq!(room.left(things)[0][1], 0, "{how}");
        if how == "taken out" {
            for i in 0..room.bodies.ground.edits.len() {
                room.bodies.ground.clear_edit(i);
            }
        } else {
            let mut rows = Vec::new();
            room.bodies.ground.mend_rows([704, 0, 704], [768, 64, 768], &mut rows);
            let back = Edit::Runs(rows.chunks(5).map(|r| Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: r[4] as Kind }).collect());
            if how == "given back" { room.bodies.ground.push_given_back(back, None) } else { room.bodies.ground.push(back, true, None) }
        }
        assert_eq!(room.left(things)[0][1], whole, "{how}: it stands again");
        room.go(60);
        assert_eq!((room.left(things)[0][1], room.bodies.smashed(room.id)), (0, 2), "{how}: it goes a second time");
        assert!(room.along() > 200.0, "{how}: and they go on, at {}", room.along());
    }
}

/// Steel and concrete that are built in stand, with a wall behind them or none: lift doors lost 120 cells of 231 and a
/// kitchen 166 of 584 where nothing backed them.
#[test]
fn steel_that_is_built_in_stands() {
    for name in ["lift", "lobby", "kitchen"] {
        for turned in [1, 2, 3] {
            let mut room = ready(&[(name, [160.0, 0.0, LINE], turned)], 0.0, STRONG);
            let mut hard = Vec::new();
            for y in FOOT..FOOT + 26 {
                for (x, z) in (725..756).flat_map(|x| (722..758).map(move |z| (x, z))) {
                    if room.bodies.ground.solid(x, y, z) && [crate::kinds::STEEL, crate::kinds::CONCRETE].contains(&material(room.bodies.ground.kind(x, y, z))) {
                        hard.push([x, y, z]);
                    }
                }
            }
            room.go(90);
            assert!(hard.len() > 40 && stand(&mut room.bodies, &hard) == hard.len(), "{name} turned {turned}: {} of {}", stand(&mut room.bodies, &hard), hard.len());
        }
    }
}
