//! A monument bigger than every box the support rule asks about, in a skin the solver does not know of (#3198).

use super::streaming::{BayClearGuard, make_test_bay_pack};
use super::*;
use crate::kinds::ROOFING;
use crate::landmark_shapes::{BAR, Frame, LandmarkShapes, QUARTERED, Shape};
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
    let guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, FOOT as i16, None);
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();
    crate::bay::landmarks(true);
    let heart = (MID[1] - FOOT) as f32 * 0.1;
    let shapes = STROKES.iter().map(|&[turn, long, half]| {
        let (sin, cos) = turn.to_radians().sin_cos();
        Shape {
            kind: CLAY, form: BAR, frame: 0, flags: QUARTERED, cells: [1, 16], count: 1, every: 0.0,
            at: [0.0, heart, 0.0], p: [long * cos, long * sin, 0.0, 1.7, half, 0.0, 0.0, 0.0],
        }
    }).collect();
    let made = LandmarkPack {
        id: ID, flags: 0, reach: [-30.0, -2.0, -30.0, 30.0, 52.0, 30.0], night: [0.0; 12], volumes: vec![], owns_grid: None, surface_grid: None,
        tread_grid: None, mask_grid: None, decks: vec![], shapes: LandmarkShapes::new(vec![], vec![Frame::FOOT], shapes), house: None,
    };
    assert_eq!(crate::landmarks::load(&made.encode_lnd1()), 1);
    assert_eq!(crate::bay::hero(ID, MID[0], MID[2], FOOT, 100_000), 1);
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

/// Strikes each place half a second after the last, then waits until all of it has come to rest.
fn strike(b: &mut Bodies, hits: &[[i32; 3]]) {
    let step = |b: &mut Bodies| {
        b.out.clear();
        b.advance(1.0 / 60.0);
    };
    for &[x, y, z] in hits {
        b.blast([MID[0] + x, y, MID[2] + z], 12, None, false);
        for _ in 0..30 { step(b); }
    }
    for _ in 0..60 * 90 {
        if b.list.is_empty() && !b.display_support_pending() { return; }
        step(b);
    }
    panic!("{} bodies and {} boxes after a minute and a half", b.list.len(), b.far.len());
}

/// Its legs shot through, it came down in the middle and left its skin and the tips of its strokes in the air: the skin is
/// air to the solver, which never took it away, and the tips were held by the sides of the box they were asked about in.
fn falls(tier: Tier) {
    let (_bay, mut b) = world(tier);
    strike(&mut b, &[[-64, 66, -21], [-64, 66, -6], [-64, 66, 9], [60, 66, -9], [60, 66, 6], [60, 66, 21]]);
    let [cells, skin] = hanging(&mut b);
    // Of two million cells. (A lump may have come to rest against another that fell on since.)
    assert!(cells.len() < 1000 && skin.len() < 64, "{} cells and {} of skin hang, the highest {:?} {:?}", cells.len(), skin.len(), cells.last(), skin.last());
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
    b.trace_hold_slice(1);
    assert!(b.far.iter().any(|f| f.low == low && f.from_y == 300), "asked from where it was");
    assert!(b.followed.is_empty());
}
