//! A monument bigger than every box the support rule asks about, in a skin the solver does not know of (#3198).

use super::streaming::{BayClearGuard, make_test_bay_pack};
use super::*;
use crate::kinds::ROOFING;
use crate::landmark_shapes::{BAR, BOX, Frame, LandmarkShapes, QUARTERED, Shape, THIN};
use crate::landmarks::LandmarkPack;

const ID: u32 = 9100;
const CLAY: Kind = kind(ROOFING, OWN);

/// The ground, and the heart of it over that.
const FOOT: i32 = 29;
const MID: [i32; 3] = [338, 270, 334];
/// Each stroke: which way it goes, degrees up from the right, how long it is and half its width, metres.
const STROKES: [[f32; 3]; 12] = [
    [94.0, 18.8, 2.0],
    [63.0, 15.2, 1.75],
    [36.0, 18.6, 1.95],
    [9.0, 14.4, 1.8],
    [-19.0, 17.6, 1.85],
    [-47.0, 14.0, 1.8],
    [-73.0, 25.8, 2.0],
    [-107.0, 26.0, 2.05],
    [-134.0, 14.8, 1.75],
    [-163.0, 18.2, 1.9],
    [166.0, 14.6, 1.75],
    [129.0, 18.4, 1.95],
];

/// The monument as its landmark has it, its strokes drawn in quarter cells, a tenth of a radian off the grid.
fn world(tier: Tier) -> (BayClearGuard, Bodies) {
    let heart = (MID[1] - FOOT) as f32 * 0.1;
    stands(tier, 100_000, STROKES.iter().map(|&[turn, long, half]| {
        let (sin, cos) = turn.to_radians().sin_cos();
        Shape {
            kind: CLAY, form: BAR, frame: 0, flags: QUARTERED, cells: [1, 16], count: 1, every: 0.0,
            at: [0.0, heart, 0.0], p: [long * cos, long * sin, 0.0, 1.7, half, 0.0, 0.0, 0.0],
        }
    }).collect())
}

/// A landmark of these shapes on flat ground, turned this many millionths of a radian.
fn stands(tier: Tier, turned: i32, shapes: Vec<Shape>) -> (BayClearGuard, Bodies) {
    let guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, FOOT as i16, None);
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();
    crate::bay::landmarks(true);
    let made = LandmarkPack {
        id: ID, flags: 0, reach: [-30.0, -2.0, -30.0, 30.0, 52.0, 30.0], night: [0.0; 12], volumes: vec![], owns_grid: None, surface_grid: None,
        tread_grid: None, mask_grid: None, decks: vec![], shapes: LandmarkShapes::new(vec![], vec![Frame::FOOT], shapes), house: None,
    };
    assert_eq!(crate::landmarks::load(&made.encode_lnd1()), 1);
    assert_eq!(crate::bay::hero(ID, MID[0], MID[2], FOOT, turned), 1);
    let mut b = Bodies::new();
    b.set_budget(tier, 64, 128, 12_000);
    (guard, b)
}

/// What hangs in the air of all that is drawn: the cells the solver has that no way through others leads down to the ground,
/// and those it has as air with none of its own beside them.
fn hanging(b: &mut Bodies) -> [Vec<[i32; 3]>; 2] {
    const LOW: [i32; 3] = [64, 0, 256];
    const SIZE: [usize; 3] = [512, 512, 192];
    let mut s = Scratch::new();
    s.finer = true;
    // 1: drawn only. 2: the solver's. 3: and stands.
    let mut cells = vec![0u8; SIZE.iter().product()];
    let at = |[x, y, z]: [usize; 3]| x + SIZE[0] * (z + SIZE[2] * y);
    for (sx, sy, sz) in (0..8).flat_map(|x| (0..8).flat_map(move |y| (0..3).map(move |z| (x, y, z)))) {
        crate::fill(&mut s, sx + LOW[0] / 64, sy, sz + LOW[2] / 64, 0, &b.ground.edits);
        for (i, _) in s.cells.iter().enumerate().filter(|(_, k)| **k != 0) {
            let c = [sx as usize * 64 + i % 64, sy as usize * 64 + i / 4096, sz as usize * 64 + i / 64 % 64];
            let [x, y, z]: [i32; 3] = std::array::from_fn(|a| LOW[a] + c[a] as i32);
            cells[at(c)] = 1 + u8::from(b.ground.kind_no_alloc(x, y, z) != 0);
        }
    }
    let round = |i: usize, far: i32| {
        let c = [i % SIZE[0], i / (SIZE[0] * SIZE[2]), i / SIZE[0] % SIZE[2]];
        (0..27).filter_map(move |n| {
            let by = [n % 3 - 1, n / 3 % 3 - 1, n / 9 - 1];
            let next: [usize; 3] = std::array::from_fn(|a| (c[a] as i32 + by[a]) as usize);
            (by.iter().map(|v: &i32| v.abs()).sum::<i32>() <= far && (0..3).all(|a| next[a] < SIZE[a])).then(|| at(next))
        })
    };
    let mut way: Vec<usize> = (0..SIZE[0] * SIZE[2]).filter(|&i| cells[i] == 2).collect();
    for &i in &way { cells[i] = 3; }
    while let Some(i) = way.pop() {
        for j in round(i, 3) {
            if cells[j] == 2 {
                cells[j] = 3;
                way.push(j);
            }
        }
    }
    [2, 1].map(|what| (0..cells.len()).filter(|&i| cells[i] == what && (what == 2 || round(i, 3).all(|j| cells[j] < 2)))
        .map(|i| [LOW[0] + (i % SIZE[0]) as i32, (i / (SIZE[0] * SIZE[2])) as i32, LOW[2] + (i / SIZE[0] % SIZE[2]) as i32]).collect())
}

/// Strikes each place half a second after the last, then goes on as the page does: as long as the solver says it is busy, and
/// not a step more.
fn strike(b: &mut Bodies, hits: &[[i32; 3]]) {
    let step = |b: &mut Bodies| {
        let busy = b.busy() > 0;
        if busy {
            b.out.clear();
            b.advance(1.0 / 60.0);
        }
        busy
    };
    for &[x, y, z] in hits {
        b.blast([MID[0] + x, y, MID[2] + z], 12, None, false);
        for _ in 0..30 { step(b); }
    }
    if !(0..60 * 90).any(|_| !step(b)) {
        panic!("{} bodies, {} boxes and {} followed after a minute and a half", b.list.len(), b.far.len(), b.followed.len());
    }
    assert!(!b.display_support_pending(), "it stopped with something still to ask about");
}

/// Its legs shot through, it came down in the middle and left its skin and the tips of its strokes in the air: the skin is
/// air to the solver, which never took it away, and the tips were held by the sides of the box they were asked about in.
fn falls(tier: Tier) {
    let (_bay, mut b) = world(tier);
    strike(&mut b, &[[-64, 66, -21], [-64, 66, -6], [-64, 66, 9], [60, 66, -9], [60, 66, 6], [60, 66, 21]]);
    let [cells, skin] = hanging(&mut b);
    // Of two million cells. (What came to rest on a part of it that fell on later is asked about too: `laid`.)
    assert!(cells.is_empty() && skin.is_empty(), "{} cells and {} of skin hang, the highest {:?} {:?}", cells.len(), skin.len(), cells.last(), skin.last());
    for (x, y) in [(0, 0), (-125, 15), (100, 0), (150, -50), (-100, 110), (95, 70), (-8, 160)] {
        assert_eq!(b.ground.kind_no_alloc(MID[0] + x, MID[1] + y, MID[2] + x / 10), 0, "a stroke still stands at {x}, {y} from its heart");
    }
}

#[test]
fn nothing_of_a_monument_wider_than_the_support_box_hangs_once_its_legs_are_gone() {
    falls(Tier::Desktop);
}

/// A phone takes a wide box away in slabs of a few metres. It began each again at the lowest loose block, which was what had
/// come to rest there since, and never got to the crown.
#[test]
fn nor_does_it_on_a_phone() {
    falls(Tier::Phone);
}

/// One rocket at the end of an arm takes that end. The rest hangs together with the earth and stands, in its skin, though its
/// arms reach out further than their stuff spans.
#[test]
fn a_monument_that_lost_the_end_of_an_arm_stands() {
    let (_bay, mut b) = world(Tier::Desktop);
    assert_eq!(hanging(&mut b).map(|c| c.len()), [0, 0], "it stands on its feet, and its skin on it");
    let skin = |b: &mut Bodies| {
        let mut s = Scratch::new();
        s.finer = true;
        crate::fill(&mut s, 5, 6, 5, 0, &b.ground.edits);
        s.cells.iter().filter(|k| *k & crate::kinds::FINE != 0).count()
    };
    let was = skin(&mut b);
    strike(&mut b, &[[150, 219, 16]]);
    let now = skin(&mut b);
    assert!(was > 1000 && now * 10 > was * 9, "of {was} quarter cells round its top {now} are left");
    assert_eq!(hanging(&mut b)[1].len(), 0, "skin hangs where the arm was");
    for (x, y) in [(0, 0), (-125, 15), (-100, 110), (-8, 160), (-50, -160), (50, -160)] {
        assert_ne!(b.ground.kind_no_alloc(MID[0] + x, MID[1] + y, MID[2] + x / 10), 0, "nothing at {x}, {y} from its heart");
    }
}

/// A phone has two wide boxes. One that had taken the foot of something loose and was on its way up it was pushed out by the
/// next, and what was left of it stayed in the air.
#[test]
fn what_is_left_for_a_box_that_had_to_make_room_is_asked_about_later() {
    let mut b = Bodies::new();
    b.set_budget(Tier::Phone, 64, 128, 12_000);
    let at = [32, 300, 32];
    let low = Bodies::far_low(at);
    b.schedule_far_from(low, at, 32, false, true, 300);
    for x in [1000, 2000] {
        b.schedule_far(Bodies::far_low([x, 300, 32]), [x, 300, 32], 12, false, false);
    }
    assert!(b.far.len() == 2 && b.far.iter().all(|f| f.low != low), "it made room");
    b.trace_hold_slice(1);
    assert!(b.far.len() == 2 && b.far.iter().all(|f| f.low != low), "it pushes none out itself");
    b.far.clear();
    assert!(b.display_support_pending());
    assert!(b.busy() > 0, "the page goes on stepping for it");
    b.trace_hold_slice(1);
    assert!(b.far.iter().any(|f| f.low == low && f.from_y == 300), "asked from where it was");
    assert!(b.followed.is_empty());
}

/// What `adrift` found to end in the air is asked about from its bottom up. Pushed out by another blast it was forgotten: only
/// a box begun over a slab was not.
#[test]
fn a_box_for_what_was_found_adrift_comes_back_too() {
    let mut b = Bodies::new();
    b.set_budget(Tier::Phone, 64, 128, 12_000);
    let at = [32, 300, 32];
    let low = Bodies::far_low(at);
    b.ask_later(at, i32::MIN);
    b.ask_later([at[0] + 1, at[1], at[2]], 400);
    assert_eq!(b.followed.len(), 1, "a box is asked about once");
    for round in 0..3 {
        b.trace_hold_slice(1);
        assert!(b.followed.is_empty() && b.far.iter().any(|f| f.low == low && f.from_y == low[1]), "asked about from its bottom, round {round}");
        for x in [1000, 2000] {
            b.schedule_far(Bodies::far_low([x, 300, 32]), [x, 300, 32], 12, false, false);
        }
        assert!(b.far.iter().all(|f| f.low != low) && b.busy() > b.far.len(), "pushed out, and not forgotten");
        b.far.clear();
    }
}

/// A phone holds the blocks of a support job, of a wide box, or of a piece that is followed: not two of them at once.
#[test]
fn a_phone_follows_nothing_while_a_wide_box_holds_its_blocks() {
    for (tier, follows) in [(Tier::Phone, false), (Tier::Desktop, true)] {
        let mut b = Bodies::new();
        b.set_budget(tier, 64, 128, 12_000);
        b.schedule_far(Bodies::far_low([1000, 300, 32]), [1000, 300, 32], 12, false, false);
        b.far[0].blocks = Some(support::Blocks { region: Region::new([0; 3], [1; 3]), count: vec![0], by: support::BLOCK });
        b.trace_hold([32, 2000, 32]);
        b.trace_hold_slice(2);
        assert_eq!(b.followed.is_empty(), follows, "{tier:?}");
        b.far[0].blocks = None;
        b.trace_hold_slice(2);
        assert!(b.followed.is_empty(), "nothing is there, and it is done: {tier:?}");
    }
}

/// What is followed over some calls is told what the world changed since it was begun, and only that: with the log cut short
/// under it each was followed three times over.
#[test]
fn the_log_of_changes_goes_back_to_where_a_piece_was_begun() {
    let mut b = Bodies::new();
    let far_off = |b: &mut Bodies, x: i32| b.change(vec![Run { x0: x, x1: x + 1, y: 2000, z: 9000, kind: CLAY }]);
    // A beam in the air through three sectors.
    b.change(vec![Run { x0: 0, x1: 190, y: 2000, z: 32, kind: CLAY }]);
    b.trace_hold([2, 2000, 32]);
    far_off(&mut b, 9000);
    b.prune_ground_mutations();
    assert!(b.ground.recent_mutations.is_empty(), "one that waits has read nothing");
    assert!(b.trace_hold_slice(1) && b.followed.len() == 1, "begun");
    let begun = b.ground.edit_gen;
    far_off(&mut b, 9100);
    b.prune_ground_mutations();
    assert!(b.ground.dropped_mutation_gen <= begun && b.ground.recent_mutations.len() == 1, "kept for it");
}

/// The cells drawn in a box of 64 that starts at whole sectors.
fn drawn(b: &Bodies, sector: [i32; 3]) -> Vec<[i32; 3]> {
    let mut s = Scratch::new();
    s.finer = true;
    crate::fill(&mut s, sector[0], sector[1], sector[2], 0, &b.ground.edits);
    (0..s.cells.len()).filter(|&i| s.cells[i] != 0)
        .map(|i| [sector[0] * 64 + (i % 64) as i32, sector[1] * 64 + (i / 4096) as i32, sector[2] * 64 + (i / 64 % 64) as i32]).collect()
}

/// A blast clears the skin of what it broke and no more. It took the skin of that air too, and whatever thin thing was drawn
/// two cells off went with it.
#[test]
fn a_blast_clears_one_cell_of_skin_and_leaves_a_thin_thing_two_cells_off() {
    use std::collections::BTreeSet;
    const R: i32 = 12;
    // The last cell of the block toward +x.
    const FACE: i32 = MID[0] + 19;
    const Y: i32 = 100;
    let high = (Y - FOOT) as f32 * 0.1;
    let shape = |flags: u16, at: [f32; 3], p: [f32; 8]| Shape { kind: CLAY, form: BOX, frame: 0, flags, cells: [1, 16], count: 1, every: 0.0, at, p };
    let world = || {
        let mut shapes = vec![
            shape(QUARTERED, [0.0; 3], [2.0, 2.0, 2.0, 2.0, 20.0, 0.0, 0.0, 0.0]),
            // A hanger two cells from the face. It has the cells it is in.
            shape(THIN | QUARTERED, [2.15, 0.0, -0.75], [0.04, 0.04, 0.04, 0.04, 20.0, 0.0, 0.0, 0.0]),
        ];
        // Spikes whose tips stand where four cells meet, one and two cells from the face: too thin for the middle of any.
        shapes.extend([-0.2, 0.1, 0.4, 0.7].map(|z| shape(THIN | QUARTERED, [2.1, 0.0, z], [0.15, 0.15, 0.0, 0.0, high + 0.7, 0.0, 0.0, 0.0])));
        stands(Tier::Desktop, 0, shapes)
    };
    let sector = [FACE, Y, MID[2]].map(|v| v.div_euclid(64));
    let near = |a: &[i32; 3], b: &[i32; 3]| (0..3).all(|i| (a[i] - b[i]).abs() <= 1);
    let (mut cleared, mut spared) = (0, 0);
    for deep in [R - 3, R - 2, R - 1] {
        let at = [FACE - deep, Y, MID[2]];
        // What its own ball takes of what is drawn is no business of the skin.
        let ball: BTreeSet<_> = {
            let (_bay, mut b) = world();
            b.ground.push(Edit::Ball { centre: at, radius: R, kind: 0 }, true, None);
            drawn(&b, sector).into_iter().collect()
        };
        let (_bay, mut b) = world();
        let was = drawn(&b, sector);
        let solid = |b: &mut Bodies| was.iter().copied().filter(|c| b.ground.kind_no_alloc(c[0], c[1], c[2]) != 0).collect::<BTreeSet<_>>();
        let stood = solid(&mut b);
        assert!(stood.contains(&[FACE, Y, MID[2]]) && !stood.contains(&[FACE + 1, Y, MID[2]]), "the face is where it is taken to be");
        b.blast(at, R, None, false);
        let left = solid(&mut b);
        let now: BTreeSet<_> = drawn(&b, sector).into_iter().collect();
        let broke: Vec<[i32; 3]> = stood.difference(&left).copied().collect();
        for c in ball.iter().filter(|c| !stood.contains(*c)) {
            let beside = broke.iter().any(|g| near(g, c));
            if !now.contains(c) {
                assert!(beside, "{c:?} went, which was beside nothing that broke");
                cleared += 1;
            } else if c[0] == FACE + 2 && !beside && !left.iter().any(|l| near(l, c))
                // (Beside air that is beside what broke and nothing else: the skin of the skin.)
                && (-1..2).flat_map(|y| (-1..2).map(move |z| [c[0] - 1, c[1] + y, c[2] + z]))
                    .any(|s| !stood.contains(&s) && broke.iter().any(|g| near(g, &s)) && !left.iter().any(|l| near(l, &s)))
            {
                spared += 1;
            }
        }
        for y in Y - 6..Y + 6 {
            let rope = [FACE + 2, y, MID[2] - 8];
            assert!(left.contains(&rope) && now.contains(&rope), "the hanger has {rope:?}");
        }
    }
    assert!(cleared > 0 && spared > 2, "{cleared} cells of skin went, and {spared} of the spikes two cells off were there to be left");
}

/// The rockets that brought it down set it alight, and it burnt for minutes: its last cells went with no one asking what they
/// had held, and a leg of eight metres was left in the air. Every place struck, as it was played.
#[test]
fn nothing_hangs_where_a_monument_blown_to_bits_burns_on() {
    const HITS: [[i32; 3]; 39] = [
        [77, 72, 0], [-51, 68, -17], [-46, 67, 13], [-79, 66, 21], [-88, 68, -5], [-87, 70, -18], [-67, 68, -17], [-53, 62, -9],
        [-69, 65, -9], [-42, 61, 21], [48, 67, -17], [62, 59, -17], [57, 58, -17], [74, 61, -16], [77, 61, -13], [71, 54, -8],
        [79, 65, 12], [82, 65, 1], [-67, 74, 21], [-68, 65, 18], [-69, 66, 20], [-66, 65, 18], [-62, 63, 9], [-62, 63, 8],
        [-75, 64, 8], [-89, 69, 6], [-86, 67, 0], [-59, 62, -40], [-15, 68, -10], [32, 72, 25], [69, 69, 21], [69, 69, 21],
        [69, 65, 6], [63, 66, 14], [57, 67, 21], [56, 67, 21], [54, 67, 22], [52, 66, 23], [52, 66, 23],
    ];
    let (_bay, mut b) = world(Tier::Desktop);
    let step = |b: &mut Bodies| {
        b.out.clear();
        b.advance(1.0 / 60.0);
    };
    for [x, y, z] in HITS {
        b.blast([MID[0] + x, y, MID[2] + z], 12, None, true);
        for _ in 0..24 { step(&mut b); }
    }
    for _ in 0..60 * 15 { step(&mut b); }
    assert!(b.fire.burning() > 1000, "it burns on");
    for _ in 0..60 * 60 {
        // (Put out, or the last of it would burn for minutes more. What burns as it falls lights it again.)
        b.fire.alight.clear();
        if b.busy() == 0 { break; }
        step(&mut b);
    }
    assert_eq!(b.busy(), 0, "it came to rest: {} bodies, {} boxes, {} alight, more to follow: {}", b.list.len(), b.far.len(), b.fire.burning(), b.fire.undercut.waiting());
    let [cells, skin] = hanging(&mut b);
    assert!(cells.is_empty() && skin.is_empty(), "{} cells and {} of skin hang once it is out: {:?}", cells.len(), skin.len(), cells.first());
}
