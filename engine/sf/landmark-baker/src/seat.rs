//! The Saved Seat (#2378): a bench for two on Tank Hill, with the whole city in front of it. The small creature that lives
//! on the pier (`pier.rs`) has one side, and has kept the other.
//!
//! `u` is north, over the city, and `w` east, from the bench's middle, in metres; heights are over the hill's top there.

use std::sync::OnceLock;

use village_core::kinds::*;
use village_core::landmark_shapes::*;
use village_core::landmarks::LandmarkVolume;
use village_core::tree::Kind;

use crate::bridge::{Made, Told};
use crate::green::{leaves, noise, Green, BARK};
use crate::pier::{CLAY, CLAY_DEEP, EYE, IVORY, SLATE, TIMBER, TURF, WARM};

pub const REACH: [f32; 6] = [-9.0, -5.0, -10.0, 9.0, 9.0, 10.0];

/// The hilltop is uneven by some 40 cm: this is the top of it, and the ground is made up to it about the bench.
pub const FLOOR: f32 = 0.4;
/// What is level: its middle north of the bench, half its size north and east with round corners, and how far out the
/// made ground has come down to the hill.
const LEVEL: [f32; 5] = [0.9, 3.45, 3.65, 1.05, 3.0];
/// The low wall at the brink: its near face, its far one, half its length and its top.
const WALL: [f32; 2] = [3.9, 4.35];
const WALL_HALF: f32 = 3.5;
const WALL_TOP: f32 = FLOOR + 0.62;
/// The seat's top, the back's (seen from behind, the creature's eyes would be just over it) and half the bench's length.
pub const SEAT: f32 = FLOOR + 0.45;
const BACK: [f32; 2] = [SEAT + 0.1, SEAT + 0.45];
const HALF: f32 = 1.2;
/// Where the free place is.
pub const FREE: f32 = 0.6;

const TREE: [f32; 3] = [-2.4, 0.3, -5.0];
/// The lantern in the tree, over the back of the bench, and a small one on the wall: its light's foot.
const LANTERN: [f32; 3] = [-1.2, FLOOR + 2.4, -1.0];
const LIGHT: [f32; 3] = [4.125, WALL_TOP + 0.025, -3.1];
/// The swing's board: over the slope beside the bench.
const SWING: [f32; 3] = [-1.7, 0.0, -7.6];
const BOUGH: f32 = 4.7;
/// Earth that feet have bared.
const WORN: Kind = kind(EARTH, colour(2, 8));

/// The hill as this release's own tile has it, a metre at a time from 9 m south and 10 m west on, in cells of 10 cm over the
/// bench's ground.
#[rustfmt::skip]
const HILL: [[i8; 21]; 19] = [
    [-16, -12, -8, -4, -2, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, -2, -3, -5, -6, -8],
    [-18, -14, -12, -10, -8, -4, -1, 0, 0, 0, 0, 0, 0, 0, -1, -2, -4, -5, -6, -8, -9],
    [-18, -14, -12, -10, -8, -8, -4, 0, 0, 0, 0, 0, 0, -1, -2, -3, -5, -6, -7, -9, -11],
    [-17, -14, -12, -10, -8, -4, 0, 0, 0, 0, 0, 0, -1, -1, -2, -4, -6, -7, -8, -10, -12],
    [-14, -9, -6, -4, -2, 0, 1, 1, 1, 1, 0, 0, -1, -2, -3, -5, -7, -8, -10, -11, -13],
    [-12, -6, -4, -2, 0, 2, 2, 2, 2, 1, 0, 0, -1, -2, -4, -5, -7, -9, -11, -13, -15],
    [-11, -5, -3, -2, 1, 3, 4, 4, 3, 1, 0, 0, -1, -3, -4, -6, -8, -10, -12, -14, -16],
    [-15, -9, -5, -3, 0, 2, 4, 4, 3, 2, 1, 0, -2, -3, -5, -6, -8, -10, -12, -15, -17],
    [-19, -17, -12, -6, -1, 1, 2, 2, 2, 2, 1, 0, -2, -3, -5, -7, -9, -11, -13, -16, -18],
    [-22, -21, -18, -11, -4, -1, 0, 1, 2, 2, 1, 1, -1, -3, -5, -7, -9, -11, -14, -17, -20],
    [-23, -22, -20, -15, -7, -2, 0, 1, 1, 1, 2, 2, 0, -2, -4, -7, -9, -11, -14, -17, -19],
    [-24, -23, -22, -19, -13, -6, -2, -1, 0, 1, 2, 2, 1, -1, -4, -7, -9, -11, -14, -17, -18],
    [-26, -25, -24, -21, -17, -11, -5, -2, -1, 0, 1, 2, 2, 0, -3, -6, -8, -11, -14, -17, -19],
    [-29, -26, -25, -24, -21, -16, -9, -3, -1, 0, 3, 4, 3, 0, -2, -4, -7, -11, -15, -18, -20],
    [-44, -32, -26, -24, -22, -20, -14, -6, -2, -1, 0, 1, 0, -4, -6, -6, -7, -11, -15, -18, -20],
    [-68, -49, -33, -28, -26, -27, -25, -17, -9, -8, -9, -9, -11, -16, -19, -16, -13, -14, -17, -20, -21],
    [-79, -68, -50, -39, -38, -39, -38, -32, -24, -20, -21, -21, -24, -29, -31, -29, -25, -23, -22, -23, -26],
    [-85, -81, -72, -62, -56, -51, -46, -41, -36, -31, -28, -31, -36, -40, -40, -39, -35, -31, -29, -31, -35],
    [-89, -87, -84, -79, -72, -64, -56, -50, -45, -41, -39, -42, -47, -49, -47, -45, -43, -40, -39, -42, -44],
];

/// How high the hill is at a place.
fn hill(u: f32, w: f32) -> Option<f32> {
    let (a, b) = (u + 9.0, w + 10.0);
    let at = |i: f32, k: f32| HILL.get(i as usize)?.get(k as usize).map(|&y| f32::from(y) * 0.1);
    if a < 0.0 || b < 0.0 {
        return None;
    }
    let (i, k) = (a.floor().min(17.0), b.floor().min(19.0));
    let (s, t) = (a - i, b - k);
    let low = at(i, k)? * (1.0 - t) + at(i, k + 1.0)? * t;
    let high = at(i + 1.0, k)? * (1.0 - t) + at(i + 1.0, k + 1.0)? * t;
    (s <= 1.0 && t <= 1.0).then_some(low * (1.0 - s) + high * s)
}

/// The ground made up about the bench: level as far as the wall, then down into the hill. None where the hill is as it was.
pub fn lay(u: f32, w: f32) -> Option<f32> {
    let hill = hill(u, w)?;
    let [mid, half_u, half_w, round, out] = LEVEL;
    let off = ((u - mid).abs() - half_u + round).max(0.0).hypot((w.abs() - half_w + round).max(0.0)) - round;
    let t = (off / out).clamp(0.0, 1.0);
    let made = FLOOR + (hill - FLOOR) * t * t * (3.0 - 2.0 * t);
    (off <= 0.0 || made > hill + 0.05).then_some(made)
}

/// Grass, bared before the bench and along the way one comes up to it.
pub fn surface(u: f32, w: f32) -> Option<Kind> {
    let grain = |v: f32, by: f32| (v / by).floor() as i32;
    let ragged = noise(grain(u, 0.4), 0, grain(w, 0.4), 3) * 0.3 + noise(grain(u, 0.2), 0, grain(w, 0.2), 4) * 0.2;
    let before = ((u - 0.4) / 1.5).hypot((w - 0.2) / 2.2) + ragged < 1.1;
    let way = (-9.0..0.5).contains(&u) && (w - 2.1 - 0.35 * (u * 0.8).sin() + 0.02 * u * u).abs() + ragged < 0.75;
    if before || way { Some(WORN) } else { lay(u, w).map(|_| TURF) }
}

/// Along is east and across is south, the way one reads who comes up the hill.
const FOOT: u8 = 0;
const CROSS: u8 = 1;

pub fn shapes() -> &'static LandmarkShapes {
    static MADE: OnceLock<LandmarkShapes> = OnceLock::new();
    MADE.get_or_init(|| {
        let mut m = Made(Vec::new());
        wall(&mut m);
        bench(&mut m);
        sitter(&mut m);
        mugs(&mut m);
        lanterns(&mut m);
        swing(&mut m);
        poppies(&mut m);
        let frames = vec![Frame::FOOT, Frame { turn: [0.0, 1.0], ..Frame::FOOT }];
        LandmarkShapes::new(Vec::new(), frames, m.0).expect("the seat's shapes are valid")
    })
}

/// It keeps the ground in, and says what there is to say, right under the city.
fn wall(m: &mut Made) {
    let [near, far] = WALL;
    m.run(CROSS, IVORY, [-WALL_HALF, WALL_HALF], [-3.0, WALL_TOP], -(near + far) * 0.5, (far - near) * 0.5);
    m.words(CROSS, CLAY_DEEP, "LOOK WHAT YOU MADE", [0.0, FLOOR + 0.13], 0.36, 1.0, [0.02 - near, 0.03], true, [1, 2]);
}

/// Everything small is told in the world's finest cells, and in whole ones is one at least: a body does not walk through it.
fn fine(m: &mut Made, from: usize, to: u16) {
    for shape in &mut m.0[from..] {
        shape.with(THIN | QUARTERED).cells(1, to);
    }
}

/// Slats on two iron feet. Its back says whose the free side is.
fn bench(m: &mut Made) {
    let first = m.0.len();
    for a in [-HALF + 0.25, HALF - 0.25] {
        for o in [-0.2, 0.25] {
            m.block(CROSS, SLATE, [a, FLOOR, o], [0.03, 0.03], 0.4);
        }
        m.block(CROSS, SLATE, [a, SEAT - 0.075, 0.03], [0.03, 0.26], 0.025);
        m.block(CROSS, SLATE, [a, SEAT - 0.05, 0.3], [0.03, 0.025], BACK[1] - SEAT);
    }
    for o in [-0.19, -0.05, 0.09, 0.23] {
        m.block(CROSS, TIMBER, [0.0, SEAT - 0.05, o], [HALF, 0.0625], 0.05);
    }
    m.block(CROSS, TIMBER, [0.0, BACK[0], 0.3], [HALF, 0.025], BACK[1] - BACK[0]);
    fine(m, first, 4);
    m.words(CROSS, IVORY, "SAVED", [FREE, BACK[0] + 0.05], 0.25, 1.0, [0.3375, 0.0125], true, [1, 2]);
}

/// Who keeps it: on three books, to see over the wall, with its feet over the edge.
fn sitter(m: &mut Made) {
    let first = m.0.len();
    let (a, y) = (-FREE, SEAT + 0.15);
    for (i, (off, cover)) in [(0.02, kind(PLASTER, colour(14, 6))), (-0.03, IVORY), (0.01, kind(PLASTER, colour(3, 3)))].into_iter().enumerate() {
        m.block(CROSS, cover, [a + off, SEAT + i as f32 * 0.05, 0.02], [0.28, 0.19], 0.05);
    }
    m.block(CROSS, CLAY_DEEP, [a, y, 0.02], [0.375, 0.2], 0.5);
    for side in [-1.0, 1.0] {
        m.block(CROSS, CLAY_DEEP, [a + side * 0.4375, y + 0.175, 0.0], [0.0625, 0.1], 0.125);
        for apart in [0.15, 0.2625] {
            m.block(CROSS, CLAY_DEEP, [a + side * apart, y - 0.2, -0.2375], [0.0375, 0.0375], 0.25);
        }
    }
    fine(m, first, 4);
    let eyes = m.0.len();
    for side in [-1.0, 1.0] {
        m.block(CROSS, EYE, [a + side * 0.175, y + 0.25, -0.18], [0.0375, 0.0125], 0.125);
    }
    fine(m, eyes, 1);
}

/// Two of them.
fn mugs(m: &mut Made) {
    let first = m.0.len();
    for (a, kind) in [(-0.05, CLAY), (0.125, IVORY)] {
        m.block(CROSS, kind, [a, SEAT, -0.06], [0.0375, 0.0375], 0.1);
        m.block(CROSS, kind, [a + 0.05, SEAT + 0.025, -0.06], [0.0125, 0.0125], 0.05);
        m.block(CROSS, EYE, [a, SEAT + 0.075, -0.06], [0.0125, 0.0125], 0.025);
    }
    for shape in &mut m.0[first..] {
        shape.with(QUARTERED).cells(1, 1);
    }
}

/// They stay on.
fn lanterns(m: &mut Made) {
    let first = m.0.len();
    for ([u, y, w], half, high) in [(LANTERN, 0.075, 0.2), (LIGHT, 0.0625, 0.15)] {
        for (at, rim) in [(y - 0.025, 0.025), (y + high, 0.05)] {
            m.block(FOOT, SLATE, [u, at, w], [half + 0.025, half + 0.025], rim);
        }
    }
    let [u, y, w] = LANTERN;
    m.block(FOOT, SLATE, [u, y + 0.25, w], [0.0125, 0.0125], BOUGH - y - 0.25);
    fine(m, first, 2);
    let lights = m.0.len();
    m.block(FOOT, WARM, LANTERN, [0.075, 0.075], 0.2).with(LIGHTS);
    m.block(FOOT, WARM, LIGHT, [0.0625, 0.0625], 0.15).with(LIGHTS);
    fine(m, lights, 8);
}

/// A board on two ropes, from the bough that goes out over the slope.
fn swing(m: &mut Made) {
    let first = m.0.len();
    let [u, y, w] = SWING;
    for side in [-0.3, 0.3] {
        m.block(CROSS, kind(WOOD, colour(2, 7)), [w + side, y, -u], [0.0125, 0.0125], BOUGH - y);
    }
    m.block(CROSS, TIMBER, [w, y - 0.05, -u], [0.375, 0.125], 0.05);
    fine(m, first, 2);
}

/// The city's own, along the wall and the edge of the bared earth, where nobody treads.
fn poppies(m: &mut Made) {
    let first = m.0.len();
    let (stalk, petal) = (kind(LEAVES, colour(7, 6)), kind(PLASTER, colour(3, 4)));
    let mut plant = |u: f32, w: f32, tall: f32| {
        let Some(y) = lay(u, w).filter(|_| surface(u, w) == Some(TURF)) else { return };
        // (From inside the cell of ground under it, so that none stands clear of a slope.)
        let foot = (y * 10.0).floor() * 0.1;
        m.block(FOOT, stalk, [u, foot, w], [0.0125, 0.0125], tall);
        m.block(FOOT, petal, [u, foot + tall, w], [0.0375, 0.0375], 0.05);
    };
    for i in 0..36 {
        let r = |salt: u32| noise(i, 5, 0, salt);
        plant(WALL[0] - 0.1 - r(1) * 0.4, WALL_HALF * (i as f32 / 17.5 - 1.0) + r(7) * 0.15, 0.05 + r(2) * 0.1);
    }
    for i in 0..60 {
        let r = |salt: u32| noise(i, 6, 0, salt);
        let (turn, out) = (i as f32 * 2.4, 1.05 + r(3) * 0.4);
        plant(0.4 + 1.5 * out * turn.cos(), 0.2 + 2.2 * out * turn.sin(), 0.1 + r(4) * 0.15);
    }
    // (In fine cells alone: one walks through them.)
    for shape in &mut m.0[first..] {
        shape.with(QUARTERED).cells(1, 1);
    }
}

/// A cypress the west wind has bent over the bench for a hundred years.
pub fn green() -> [LandmarkVolume; 3] {
    let mut g = Green::default();
    let dark = leaves(9, [6, 6, 5]);
    let [u, y, w] = TREE;
    let elbow = [u + 0.1, y + 2.3, w + 0.35];
    let fork = [u + 0.3, y + 3.7, w + 1.1];
    g.bough([u, y - 1.5, w], elbow, [0.34, 0.26], BARK);
    g.bough(elbow, fork, [0.26, 0.2], BARK);
    for (to, thick) in [
        ([LANTERN[0], BOUGH + 0.1, LANTERN[2] + 0.5], [0.17, 0.09]),
        ([-1.2, BOUGH + 0.9, 0.4], [0.17, 0.08]),
        ([-2.9, BOUGH + 0.6, -1.7], [0.15, 0.08]),
        ([SWING[0], BOUGH + 0.05, SWING[2] - 0.7], [0.17, 0.1]),
    ] {
        g.bough(fork, to, thick, BARK);
    }
    // Flat plates of leaf, longer the further the wind has carried them.
    for (at, reach) in [
        ([-1.6, 6.2, -3.6], [1.9, 0.75, 2.0]),
        ([0.0, 5.9, -1.9], [1.7, 0.6, 1.9]),
        ([-1.3, 6.35, 0.2], [1.6, 0.6, 2.1]),
        ([-2.9, 5.95, -1.6], [1.5, 0.55, 1.7]),
        ([-0.7, 6.9, -1.8], [1.6, 0.6, 2.2]),
        ([-1.8, 5.45, -6.6], [1.2, 0.5, 1.5]),
        ([-1.0, 6.75, 2.0], [0.9, 0.35, 1.2]),
    ] {
        g.clump(at, reach, dark);
    }
    g.volumes()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::heroes::THE_SAVED_SEAT;
    use crate::{bake_landmark, SF_JOBS};

    #[test]
    fn the_free_place_is_free_and_the_ground_about_it_goes_down_into_the_hill() {
        let pack = bake_landmark(SF_JOBS.iter().find(|j| j.id == THE_SAVED_SEAT).expect("ours"));
        let kind = |u: f32, y: f32, w: f32| pack.kind_at_world(u, y, y - FLOOR, w, 0.1, [1.0, 0.0]);
        for w in [FREE - 0.25, FREE, FREE + 0.25] {
            assert!((0..5).any(|i| kind(0.0, FLOOR + 0.35 + i as f32 * 0.05, w) != 0), "a seat at w {w}");
            for y in 0..18 {
                assert_eq!(kind(0.0, SEAT + 0.1 + y as f32 * 0.1, w), 0, "nothing on it at w {w}, {y} dm up");
                assert_eq!(kind(0.6, FLOOR + 0.05 + y as f32 * 0.1, w), 0, "nor before it");
            }
        }
        assert_ne!(kind(0.0, SEAT + 0.4, -FREE), 0, "somebody on the other");
        // The made ground is never under the hill, meets it all round, and one can walk down it.
        let mut laid = 0;
        for i in -90..90 {
            for k in -100..99 {
                let (u, w) = (i as f32 * 0.1, k as f32 * 0.1);
                let Some(was) = hill(u, w) else { continue };
                let now = |u: f32, w: f32| lay(u, w).or_else(|| hill(u, w));
                let here = now(u, w).expect("ground");
                laid += usize::from(lay(u, w).is_some());
                assert!(here > was - 0.05, "{here} m at ({u}, {w}), where the hill is at {was}");
                for (du, dw) in [(0.1, 0.0), (0.0, 0.1)] {
                    let Some(next) = now(u + du, w + dw) else { continue };
                    assert!((next - here).abs() < 0.2 || u > WALL[1], "a drop of {} m at ({u}, {w})", here - next);
                }
            }
        }
        assert!(laid > 5000, "{laid} places");
        assert!(SWING[1] - 0.05 - hill(SWING[0], SWING[2]).expect("a slope") > 0.35, "the swing swings");
        assert!(crate::letters::line("SAVED").long * 0.25 < HALF, "it stays on its own side");
    }
}
