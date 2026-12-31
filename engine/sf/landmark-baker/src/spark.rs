//! The Spark, a monument to Claude on a pier off Marina Green (#2356), made up for this world.
//!
//! Twelve strokes of glazed clay meet in one point 27 m over a still pool, uneven as if drawn by hand, and stand on their
//! two longest, on the axis of the reading room south of it. The deck round it is drawn as the same figure lying down. Round
//! the pool runs what it is for: FOR EVERYONE WHO EVER WROTE SOMETHING DOWN. Seats stand about it in pairs, each two facing
//! each other. One way over the water is a small orange bridge that says what it thinks it is.
//!
//! What is told here is told in the pier's frame (`pier.rs`: `u` north, `w` east, heights over the water). The landmark's
//! own middle is the Spark's, `AT` further out, since its light by night is told about its middle (`from_pier`).

use std::sync::OnceLock;

use village_core::kinds::*;
use village_core::landmark_shapes::*;
use village_core::landmarks::LandmarkVolume;
use village_core::tree::Kind;

use crate::bridge::{Made, Told, ORANGE};
use crate::green::Green;
use crate::letters::{line, Line};
use crate::pier::*;

pub const REACH: [f32; 6] = [SEAM - AT, -4.0, -98.0, END + 3.0 - AT, 50.0, 102.0];

/// Where it stands along the axis, and how high its middle is.
pub const AT: f32 = 84.0;
pub const HEART: f32 = 27.0;
/// The round pool, the island in it (across the deck and along it: one can walk round either foot), and the long arm of water
/// towards the reading room.
const POOL: f32 = 24.0;
const ISLAND: [f32; 2] = [11.5, 7.5];
/// The stones to the island come from the east, this far along the deck from its middle: past the foot there, not into it.
const STONES: f32 = 3.5;
const ARM: [f32; 2] = [24.0, 5.0];
/// The water's face, under the deck, and how far down what stands in it goes.
const WET: f32 = DECK - 0.1;
const BED: f32 = DECK - 0.5;

/// Each stroke: which way it goes, degrees up from the right as seen from the reading room; how long; half its width half
/// way and at its end; and how far its end is bent aside.
const STROKES: [[f32; 5]; 12] = [
    [94.0, 18.8, 2.0, 1.75, 0.5],
    [63.0, 15.2, 1.75, 2.0, -0.4],
    [36.0, 18.6, 1.95, 1.6, 0.6],
    [9.0, 14.4, 1.8, 1.9, -0.5],
    [-19.0, 17.6, 1.85, 1.7, 0.4],
    [-47.0, 14.0, 1.8, 1.6, -0.6],
    [-73.0, 25.8, 2.0, 2.1, 0.0],
    [-107.0, 26.0, 2.05, 1.95, 0.0],
    [-134.0, 14.8, 1.75, 1.8, 0.5],
    [-163.0, 18.2, 1.9, 1.6, -0.5],
    [166.0, 14.6, 1.75, 1.9, 0.4],
    [129.0, 18.4, 1.95, 1.7, -0.6],
];

const FOOT: u8 = 0;
const CROSS: u8 = 1;
const WEST_EDGE: u8 = 2;
const EAST_EDGE: u8 = 3;
const END_EDGE: u8 = 4;
/// The small bridge's: `a` runs south from its middle, `o` west.
const SPAN: u8 = 5;
/// The pool's: from its middle, north and east.
const ROUND_IT: u8 = 6;

/// Fired clay in small tiles, no two quite alike: roofing to the engine, which has no shine to bleach it and no windows by
/// night.
const GLAZE: Kind = kind(ROOFING, colour(1, 3));
/// Polished water is a pool somebody built (`page/march-shade-wgsl.ts` `waterFace`).
const STILL: Kind = kind(WATER, colour(13, 5)) | POLISHED;
const GLOW: Kind = kind(LAMP, WHITE);
/// The small bridge, over the pool from its bay side to the island. Seen from the east it stands before the one it takes
/// itself for, both from the side.
const SPAN_AT: f32 = 16.3;
const SPAN_HALF: f32 = 8.2;

pub fn shapes() -> &'static LandmarkShapes {
    static MADE: OnceLock<LandmarkShapes> = OnceLock::new();
    MADE.get_or_init(|| {
        let [west, east, end] = edge_frames();
        let cross = Frame { turn: [0.0, 1.0], ..Frame::FOOT };
        let from_pier = |f: Frame| Frame { origin: [f.origin[0] - AT, f.origin[1]], ..f };
        let frames = [Frame::FOOT, cross, west, east, end, Frame { origin: [AT + SPAN_AT, 0.0], turn: [-1.0, 0.0], ..Frame::FOOT }, Frame { origin: [AT, 0.0], ..Frame::FOOT }].map(from_pier).to_vec();
        let mut m = Made(Vec::new());
        edge(&mut m, WEST_EDGE, [SEAM, END], 1.0);
        edge(&mut m, EAST_EDGE, [SEAM, END], -1.0);
        edge(&mut m, END_EDGE, [WEST, EAST], 1.0);
        sun_deck(&mut m);
        pool(&mut m);
        small_bridge(&mut m);
        seats(&mut m);
        the_spark(&mut m);
        LandmarkShapes::new(Vec::new(), frames, m.0).expect("the monument's shapes are valid")
    })
}

/// A stroke's outline, `thin` metres in from its sides, from the middle out.
fn stroke([turn, long, middle, end, bend]: [f32; 5], thin: f32) -> [Vec<[f32; 2]>; 2] {
    let (sin, cos) = turn.to_radians().sin_cos();
    let at = |along: f32, aside: f32| [along * cos - aside * sin, along * sin + aside * cos];
    let (half, knee, tip) = (middle - thin, long * 0.52, long - thin);
    let root = (middle * 0.55 - thin).max(0.1);
    let last = end - thin;
    // Its end is a round one, in as many corners as show.
    let mut round = vec![at(knee, -half)];
    round.extend((0..=8).map(|i| {
        let (sin, cos) = (i as f32 * 22.5 - 90.0f32).to_radians().sin_cos();
        at(tip - last * 0.8 * (1.0 - cos), bend + last * sin)
    }));
    round.push(at(knee, half));
    [vec![at(0.0, -root), at(knee, -half), at(knee, half), at(0.0, root)], round]
}

/// The strokes, each with a smaller one on either face: one clean edge all round, and two flat faces.
fn the_spark(m: &mut Made) {
    for (thin, half) in [(0.0, 1.5), (0.45, 1.9)] {
        for one in STROKES {
            for part in stroke(one, thin) {
                m.prism(CROSS, GLAZE, &[part], [0.0, HEART], 1.0, 1.0, [-AT, half], QUARTERED);
            }
        }
    }
    // A line of light round its two feet.
    m.add(ROUND_IT, WARM, TUBE, [0.0, DECK + 0.04, 0.0], &[ISLAND[1] - 0.3, ISLAND[0] - 0.3, 0.12, 0.08, 1.0, 0.12]).with(THIN | QUARTERED).cells(1, 4);
}

fn pool(m: &mut Made) {
    let kerb = DECK + 0.4;
    // The kerbs, then the water inside them.
    m.add(ROUND_IT, STONE, TUBE, [0.0, BED, 0.0], &[POOL + 0.7, POOL + 0.7, 0.0, kerb - BED, 1.0]);
    m.run(FOOT, STONE, [ARM[0] - 0.7, AT - 18.0], [BED, kerb], 0.0, ARM[1] + 0.7);
    m.add(ROUND_IT, 0, TUBE, [0.0, WET, 0.0], &[POOL, POOL, 0.0, 1.0, 1.0]);
    m.run(FOOT, 0, [ARM[0], AT - 18.0], [WET, WET + 1.0], 0.0, ARM[1]);
    // The island, and stones to it from the east.
    m.add(ROUND_IT, STONE, TUBE, [0.0, BED, 0.0], &[ISLAND[1], ISLAND[0], 0.0, DECK + 0.05 - BED, 1.0]);
    m.add(CROSS, STONE, TUBE, [ISLAND[0] - 0.1, BED, -AT - STONES], &[0.85, 0.85, 0.0, DECK - BED, 1.0]).each(1.95, 7);
    m.run(FOOT, 0, [AT + STONES - 1.3, AT + STONES + 1.3], [DECK, kerb + 0.1], POOL + 0.1, 0.9);
    // Who it is from, on a low stone at the head of the water.
    let (u, w) = (ARM[0] - 3.4, 0.0);
    m.run(CROSS, SLATE, [w - 4.3, w + 4.3], [DECK - 0.1, DECK + 1.25], -u, 0.22);
    m.words(CROSS, GLOW, "THANKS FOR BUILDING", [w, DECK + 0.72], 0.4, 1.0, [-u + 0.24, 0.05], true, [1, 2]);
    m.words(CROSS, GLOW, "WITH ME", [w - 0.6, DECK + 0.16], 0.4, 1.0, [-u + 0.24, 0.05], true, [1, 2]);
    // A heart in square stones after it.
    for (row, cells) in [(0, &[2][..]), (1, &[1, 2, 3]), (2, &[0, 1, 2, 3, 4]), (3, &[0, 1, 2, 3, 4]), (4, &[1, 3])] {
        for &c in cells {
            m.block(CROSS, CLAY_DEEP, [w + 1.32 + c as f32 * 0.09, DECK + 0.16 + row as f32 * 0.09, -u + 0.24], [0.046, 0.05], 0.092).with(QUARTERED).cells(1, 2);
        }
    }
}

/// The small orange one: towers, cables, hangers, and a deck two abreast.
fn small_bridge(m: &mut Made) {
    let (tower, half, floor) = (5.0, 1.35, DECK + 0.45);
    let head = floor + 3.7;
    let sag = 3.0;
    m.block(SPAN, ORANGE, [0.0, floor - 0.22, 0.0], [SPAN_HALF, half], 0.22).with(THIN | QUARTERED);
    m.block(SPAN, kind(ASPHALT, OWN), [0.0, floor - 0.05, 0.0], [SPAN_HALF, half - 0.2], 0.05).with(TOP | QUARTERED).cells(1, 2);
    for end in [-1.0, 1.0] {
        m.bar(SPAN, STONE, [end * (SPAN_HALF - 0.1), floor - 0.14, 0.0], [end * (SPAN_HALF + 1.2), DECK - 0.1, 0.0], [half, 0.14]);
    }
    m.block(SPAN, ORANGE, [tower, BED, half + 0.14], [0.16, 0.13], floor + 2.1 - BED).with(MIRROR_A | MIRROR_O | THIN | QUARTERED);
    m.block(SPAN, ORANGE, [tower, floor + 2.1, half + 0.14], [0.12, 0.1], head - floor - 2.1).with(MIRROR_A | MIRROR_O | THIN | QUARTERED);
    for up in [2.1, 2.85, 3.5] {
        m.block(SPAN, ORANGE, [tower, floor + up, 0.0], [0.1, half + 0.1], 0.16).with(MIRROR_A | THIN | QUARTERED).cells(1, 4);
    }
    m.add(SPAN, ORANGE, CURVE, [0.0, head - sag, half + 0.14], &[tower, 0.0, sag / (tower * tower), 0.05, 0.05]).with(MIRROR_O | ROUND | THIN | JOINED | QUARTERED).cells(1, 4);
    m.bar(SPAN, ORANGE, [tower, head, half + 0.14], [SPAN_HALF, floor + 0.1, half + 0.14], [0.05, 0.05]).with(MIRROR_A | MIRROR_O | QUARTERED).cells(1, 4);
    for i in 0..9 {
        let a = i as f32 * 0.56;
        m.block(SPAN, ORANGE, [a, floor, half + 0.14], [0.015, 0.015], head - sag + sag * (a / tower) * (a / tower) - floor).with(MIRROR_A | MIRROR_O | THIN | QUARTERED).cells(1, 1);
    }
    m.block(SPAN, ORANGE, [0.0, floor + 0.95, half + 0.06], [SPAN_HALF, 0.03], 0.05).with(MIRROR_O | THIN | QUARTERED).cells(1, 1);
    // What it says, on a board where one steps on.
    let a = -SPAN_HALF - 1.6;
    m.block(SPAN, ORANGE, [a, DECK - 0.1, half + 2.3], [0.06, 1.95], 1.25).with(THIN | QUARTERED).cells(1, 4);
    let face = [a - AT - SPAN_AT - 0.06, 0.05];
    m.words(CROSS, IVORY, "I AM THE", [-half - 2.3, DECK + 0.72], 0.3, -1.0, face, true, [1, 1]);
    m.words(CROSS, IVORY, "GOLDEN GATE BRIDGE", [-half - 2.3, DECK + 0.22], 0.24, -1.0, face, true, [1, 1]);
}

/// Twelve pairs of seats, each two turned to one another, and a lamp behind them.
fn seats(m: &mut Made) {
    let up = DECK + 0.45;
    for i in 0..12 {
        let turn = (15.0 + i as f32 * 30.0f32).to_radians();
        // The way in from the reading room and the two ways over the water stay clear.
        let (sin, cos) = turn.sin_cos();
        let at = |out: f32, aside: f32| [cos * out - sin * aside, sin * out + cos * aside];
        let [a, o] = at(35.5, 0.0);
        posts(m, ROUND_IT, [a, DECK - 0.1, o], 1.0, 1);
        for side in [-1.0f32, 1.0] {
            let seat = |m: &mut Made, aside: f32, y: f32, half: [f32; 2]| {
                let (a, b) = (at(30.0, side * aside), at(32.2, side * aside));
                m.add(ROUND_IT, TIMBER, BAR, [a[0], y, a[1]], &[b[0] - a[0], 0.0, b[1] - a[1], half[0], half[1]]).with(QUARTERED).cells(1, 4);
            };
            seat(m, 1.15, up - 0.04, [0.27, 0.05]);
            seat(m, 1.46, up + 0.3, [0.05, 0.22]);
            for out in [30.3, 31.9] {
                let p = at(out, side * 1.2);
                m.block(ROUND_IT, SLATE, [p[0], DECK - 0.1, p[1]], [0.05, 0.05], 0.55).with(THIN | QUARTERED).cells(1, 2);
            }
        }
    }
}

/// A timber deck that rises to the bay: to lie on in the sun, and a fine run-up for whoever comes too fast.
fn sun_deck(m: &mut Made) {
    // (Between two of the edge's lamps.)
    let (u, w, long) = (125.0, -67.0, 9.5);
    m.run(FOOT, 0, [u - long, u + long + 6.0], [DECK + 0.13, DECK + 5.0], w, 6.6);
    m.add(FOOT, TIMBER, BOX, [u, DECK - 0.1, w], &[long, 6.5, 0.05, 6.5, 2.9, 0.0, long - 0.05, 0.0]);
    m.run(FOOT, SLATE, [u + long - 0.12, u + long + 0.05], [DECK - 0.1, DECK + 2.8], w, 6.5);
    m.critter(FOOT, CLAY_DEEP, [118.0, DECK - 0.1, -84.0], 1.3, -1.0);
}

/// How far out from the Spark and round it a place is, and the nearest stroke's own line there: how far off, along, long.
fn figure(u: f32, w: f32) -> (f32, [f32; 3]) {
    let (du, dw) = (u - AT, w);
    let mut best = [f32::INFINITY, 0.0, 0.0];
    for [turn, long, ..] in STROKES {
        // Lying down: what points up from the water points north, over the bay.
        let (sin, cos) = turn.to_radians().sin_cos();
        let (along, off) = (du * sin + dw * cos, (du * cos - dw * sin).abs());
        if along > 0.0 && off < best[0] {
            best = [off, along, long];
        }
    }
    (du.hypot(dw), best)
}

/// Whether the pool is here rather than the deck.
fn wet(u: f32, w: f32) -> bool {
    (u - AT).hypot(w) < POOL + 0.3 || ((ARM[0] - 0.3..AT).contains(&u) && w.abs() < ARM[1] + 0.3)
}

/// `pier::ours` about the Spark.
pub fn owns(u: f32, w: f32) -> bool {
    ours(u + AT, w)
}

/// The ground's height about the Spark: the deck's, and the water's face in the pool.
pub fn deck_top(u: f32, w: f32) -> Option<f32> {
    let u = u + AT;
    deck(u, w).map(|y| if wet(u, w) { WET } else { y })
}

/// What the ring says, either side of the arm of water, for whoever comes from the reading room.
const WORDS: [&str; 2] = ["FOR EVERYONE WHO EVER", "WROTE SOMETHING DOWN"];
/// How far out the words' foot is, how high they are, and the ring they stand in.
const WORDS_AT: [f32; 2] = [28.4, 2.2];
const WORDS_RING: [f32; 2] = [25.0, 29.2];

/// Whether a letter of the ring covers a place `out` from the middle. They stand with their heads to the water, and run
/// from the west round by the south to the east, the way one reads them from outside.
fn worded(u: f32, w: f32, out: f32) -> bool {
    static LINES: OnceLock<[Line; 2]> = OnceLock::new();
    let [before, after] = LINES.get_or_init(|| WORDS.map(line));
    let [foot, high] = WORDS_AT;
    let (x, y) = (w.atan2(AT - u) * foot / high, (foot - out) / high);
    let clear = (ARM[1] + 1.8) / high;
    if x < 0.0 { before.holds(x + clear + before.long, y) } else { after.holds(x - clear, y) }
}

/// The paving about the Spark: the ring of words, and its own figure run out over the deck in clay.
pub fn surface(u: f32, w: f32) -> Option<Kind> {
    paving(u + AT, w)
}

/// How far inside the lawns between the strokes a place is: petals from the seats out to the walk round the water, and none
/// before the Spark on its axis.
fn petal(u: f32, w: f32, out: f32, [off, along]: [f32; 2]) -> f32 {
    let between = least(off - 3.2 - (along - 40.0) * 0.12, w.abs() - 20.0, 5.0);
    least(least(out - 40.0, 78.0 - out, 5.0), least(between, inside(u, w) - 8.0, 5.0), 5.0)
}

fn paving(u: f32, w: f32) -> Option<Kind> {
    if !ours(u, w) || inside(u, w) < 0.4 {
        return None;
    }
    if wet(u, w) {
        return Some(STILL);
    }
    let (out, [off, along, long]) = figure(u, w);
    let before_arm = u < ARM[0] && w.abs() < 0.3;
    if (WORDS_RING[0]..WORDS_RING[1]).contains(&out) {
        return Some(if worded(u, w, out) { CLAY_PAVING } else { STONE });
    }
    // Each stroke widens from the ring and stops short, one further out than the next.
    let end = 34.0 + (long - 14.0) * 5.5;
    if out > WORDS_RING[1] && off < 0.9 + (along - 29.0) * 0.045 && along < end {
        return Some(CLAY_PAVING);
    }
    if before_arm {
        return Some(CLAY_PAVING);
    }
    if petal(u, w, out, [off, along]) > 0.0 {
        return Some(TURF);
    }
    Some(paved(u, w))
}

pub fn green() -> [LandmarkVolume; 3] {
    let mut g = Green::default();
    // Olives on the turf between the strokes, none where they would stand before the Spark.
    let mut placed: Vec<[f32; 2]> = Vec::new();
    for i in 0..700 {
        let (turn, out) = (i as f32 * 2.399_963, 42.0 + (i % 12) as f32 * 3.0);
        let (u, w) = (AT + turn.cos() * out, turn.sin() * out);
        let clear = placed.iter().all(|p| (p[0] - u).hypot(p[1] - w) > 8.0);
        if paving(u, w) == Some(TURF) && paving(u + 1.2, w) == Some(TURF) && paving(u - 1.2, w) == Some(TURF) && clear && inside(u, w) > 5.0 {
            placed.push([u, w]);
            let high = g.between(4.6, 6.2);
            g.olive([u, DECK, w], high);
            g.bed([u - 1.5, DECK, w - 0.8], [u + 1.5, DECK, w + 0.8], 0.45);
        }
    }
    g.moved(-AT).volumes()
}

/// It glows from within by night, clay red, stronger the higher.
pub const NIGHT: [f32; 12] = [DECK + 1.0, HEART + 19.0, 10.0, 13.0, 1.0, 0.3, 0.12, 0.9, 0.0, 0.0, 0.0, 0.0];

/// The middle of each stroke half way out, in the pier's frame.
#[cfg(test)]
pub fn middles() -> [[f32; 3]; 12] {
    STROKES.map(|[turn, long, ..]| {
        let (sin, cos) = turn.to_radians().sin_cos();
        [AT, HEART + sin * long * 0.55, cos * long * 0.55]
    })
}
