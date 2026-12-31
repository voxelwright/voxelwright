//! Anthropic's headquarters on a pier off Marina Green (#2356), made up for this world.
//!
//! Its floors are a loose stack of pages: thin ivory slabs with round corners, each laid a little off the one under it, with
//! gardens where a page lies back from the next. Clay fins stand along their edges in runs of uneven length, as words do in
//! lines. Through the middle runs a public reading room under a parabolic vault, open at both ends: from the Marina one
//! sees through the building to the Spark, and can walk there. A stair up the bay side goes from the deck to the roof.
//!
//! `u` is north, `w` east, heights over the water (`pier.rs`).

use std::sync::OnceLock;

use village_core::kinds::*;
use village_core::landmark_shapes::*;
use village_core::landmarks::LandmarkVolume;
use village_core::tree::Kind;

use crate::bridge::{Made, Told};
use crate::green::Green;
use crate::pier::*;

pub const REACH: [f32; 6] = [-146.0, -4.0, -98.0, SEAM, 56.0, 102.0];

const FOOT: u8 = 0;
/// `a` runs east and `o` south.
const CROSS: u8 = 1;
const WEST_EDGE: u8 = 2;
const EAST_EDGE: u8 = 3;

/// A page: the top of its slab, and where it runs from and to along and across.
struct Page {
    y: f32,
    at: [f32; 4],
    round: f32,
}

const fn page(y: f32, at: [f32; 4], round: f32) -> Page {
    Page { y, at, round }
}

/// The roof is the last.
const PAGES: [Page; 8] = [
    page(10.0, [-92.0, 6.0, -60.0, 58.0], 10.0),
    page(14.2, [-95.0, 3.0, -57.0, 61.0], 9.0),
    page(18.4, [-90.0, 5.0, -61.0, 55.0], 11.0),
    page(22.6, [-94.0, 0.0, -53.0, 57.0], 9.0),
    page(26.8, [-91.0, 2.0, -49.0, 50.0], 10.0),
    // The title page: it lies out over the arch, and the name stands on its edge.
    page(31.0, [-99.2, -8.0, -44.0, 52.0], 9.0),
    page(35.2, [-88.0, -14.0, -46.0, 42.0], 10.0),
    page(39.4, [-92.0, -24.0, -37.0, 36.0], 9.0),
];
const SLAB: f32 = 0.5;
/// The lobby, well back under the first page, and where trees stand in it in both wings.
const LOBBY: [f32; 4] = [-84.5, -1.5, -52.5, 50.5];
const LOBBY_TREES: [(f32, f32); 4] = [(-81.0, 18.0), (-62.0, 24.0), (-46.0, 32.0), (-5.0, 20.0)];
/// The glass stands this far back from the pages' edges.
const BACK: f32 = 2.4;

/// The reading room: half its width at the deck, how high its lining is over the deck, and from where to where it runs.
pub const HALF_SPAN: f32 = 13.0;
pub const RISE: f32 = 26.0;
pub const ROOM: [f32; 2] = [-98.0, 11.0];
/// Behind this the pages over the vault are cut open to the sky, this wide each way, and its ridge is glass.
const CLEFT: f32 = -62.0;
const CLEFT_HALF: f32 = 9.0;
/// Half the width of the glass along the ridge: what daylight the reading room has.
const RIDGE: f32 = 6.2;

const BRONZE: Kind = kind(STEEL, colour(2, 6));
const PANE: Kind = kind(GLASS, OWN);
/// Panes with a light on behind them by night, from low and amber to bright (`page/march-shade/lights.ts` `windowGlow`).
/// By day they are glass as any other.
const LIT: [Kind; 5] = [kind(GLASS, 249), kind(GLASS, 250), kind(GLASS, 251), kind(GLASS, 252), kind(GLASS, 254)];
/// No wall with windows to the engine, which by night would give the vault's back some.
const SHELL: Kind = kind(ROCK, WHITE);
const FLOOR: Kind = kind(WOOD, colour(2, 1));
/// The reading room's, worn smooth.
const HALL: Kind = kind(CONCRETE, colour(2, 0)) | POLISHED;
const RIB: Kind = kind(WOOD, colour(2, 3));
const CASE: Kind = kind(WOOD, colour(2, 6));
const SIGN: Kind = kind(LAMP, WHITE);
const ROOF_SIGN: Kind = kind(LAMP, colour(2, 2));
const ORANGE_KITE: Kind = kind(PLASTER, colour(1, 4));

pub fn shapes() -> &'static LandmarkShapes {
    static MADE: OnceLock<LandmarkShapes> = OnceLock::new();
    MADE.get_or_init(|| {
        let [west, east, _] = edge_frames();
        let frames = vec![Frame::FOOT, Frame { turn: [0.0, 1.0], ..Frame::FOOT }, west, east];
        let mut m = Made(Vec::new());
        edge(&mut m, WEST_EDGE, [side_from(WEST), SEAM], 1.0);
        edge(&mut m, EAST_EDGE, [side_from(EAST), SEAM], -1.0);
        arcade(&mut m);
        lobby(&mut m);
        for i in 0..PAGES.len() {
            storey(&mut m, i);
        }
        cores(&mut m);
        cleft(&mut m);
        vault(&mut m);
        reading_room(&mut m);
        stairs(&mut m);
        roof(&mut m);
        signs(&mut m);
        park(&mut m);
        LandmarkShapes::new(Vec::new(), frames, m.0).expect("the headquarters' shapes are valid")
    })
}

/// Shifts each of a page's sides in by `by`.
fn inset([u0, u1, w0, w1]: [f32; 4], by: f32) -> [f32; 4] {
    [u0 + by, u1 - by, w0 + by, w1 - by]
}

/// What two pages have in common.
fn common(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [a[0].max(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].min(b[3])]
}

/// A round-cornered box over a page's outline.
fn slab(m: &mut Made, kind: Kind, [u0, u1, w0, w1]: [f32; 4], round: f32, [y0, y1]: [f32; 2]) -> &mut Shape {
    let half = [(u1 - u0) * 0.5, (w1 - w0) * 0.5];
    m.add(FOOT, kind, BOX, [(u0 + u1) * 0.5, y0, (w0 + w1) * 0.5], &[half[0], half[1], half[0], half[1], y1 - y0, round.max(0.05)])
}

/// A row of numbers that look like chance and are the same at every bake.
struct Dice(u32);

impl Dice {
    fn roll(&mut self, least: u32, most: u32) -> u32 {
        self.0 = self.0.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        least + (self.0 >> 16) % (most - least + 1)
    }
}

/// Glass round a floor, one cell thick at whatever size the cells are, and air inside. Lights are on behind some of it,
/// a few bays at a time, `lit` in ten.
fn glazed(m: &mut Made, at: [f32; 4], round: f32, y: [f32; 2], lit: u32) {
    const BAY: f32 = 1.8;
    slab(m, PANE, at, round, y);
    let mut dice = Dice((y[0] * 971.0) as u32 + lit);
    let [u0, u1, w0, w1] = at;
    for (frame, from, to, o) in [(FOOT, u0, u1, w0 + 0.5), (FOOT, u0, u1, w1 - 0.5), (CROSS, w0, w1, 0.5 - u1), (CROSS, w0, w1, -u0 - 0.5)] {
        let mut a = from + round;
        while a < to - round - BAY {
            let bays = (dice.roll(1, 4) as f32 * BAY).min(to - round - a);
            if dice.roll(1, 10) <= lit {
                m.run(frame, LIT[dice.roll(0, 4) as usize], [a, a + bays], y, o, 0.5);
            }
            a += bays;
        }
    }
    for cells in [1, 2, 4, 8, 16] {
        let thick = f32::from(cells) * 0.1;
        slab(m, 0, inset(at, thick), round - thick, y).cells(cells, cells);
    }
}

/// The open ground floor: a lobby well back behind a ring of columns.
fn arcade(m: &mut Made) {
    let (at, top) = (PAGES[0].at, PAGES[0].y - SLAB);
    glazed(m, LOBBY, 6.0, [DECK, top], 7);
    for u in [at[0] + 1.8, at[1] - 1.8] {
        m.add(CROSS, IVORY, TUBE, [at[2] + 12.0, DECK, -u], &[0.42, 0.42, 0.0, top - DECK, 1.0]).with(THIN).each(7.8, 13);
    }
    for w in [at[2] + 1.8, at[3] - 1.8] {
        m.add(FOOT, IVORY, TUBE, [at[0] + 11.0, DECK, w], &[0.42, 0.42, 0.0, top - DECK, 1.0]).with(THIN).each(7.6, 11);
    }
    // Two ways in from the deck on each long side, under a clay hood.
    for u in [-76.0, -12.0] {
        for (w, out) in [(LOBBY[2], -1.0), (LOBBY[3], 1.0)] {
            m.block(FOOT, CLAY, [u, DECK, w], [2.3, 0.9], 3.6);
            m.block(FOOT, 0, [u, DECK, w - out * 0.2], [1.9, 1.4], 3.1);
        }
    }
}

/// What stands in the lobby, the same in both wings: a desk to be met at, sofas round low tables, long tables to work at, a
/// ring of light over each, and trees in tubs.
fn lobby(m: &mut Made) {
    let top = PAGES[0].y - SLAB;
    slab(m, IVORY, inset(LOBBY, 0.1), 5.9, [top - 0.1, top]).cells(1, 4);
    // Seven tubes to a line. The two lines that run clear of the cores light the room, with the rings between them.
    for (w, lights) in [(16.5, LIGHTS), (22.5, 0), (28.5, 0), (34.5, 0), (40.5, LIGHTS), (46.5, 0)] {
        m.block(FOOT, WARM, [LOBBY[0] + 8.5, top - 0.2, w], [5.3, 0.06], 0.1).with(MIRROR_O | THIN | lights).each(11.0, 7).cells(1, 4);
    }
    let soft = |m: &mut Made, kind: Kind, at: [f32; 2], half: [f32; 2], high: f32| {
        m.block(FOOT, kind, [at[0], DECK, at[1]], half, high).with(MIRROR_O | QUARTERED).cells(1, 4);
    };
    soft(m, TIMBER, [-78.5, 24.0], [0.45, 3.4], 1.12);
    soft(m, CLAY, [-78.1, 24.0], [0.12, 3.5], 0.95);
    for u in [-69.0, -36.0, -8.0] {
        for (du, dw, half) in [(-2.6, 0.0, [0.45, 1.7]), (2.6, 0.0, [0.45, 1.7]), (0.0, 2.7, [1.7, 0.45])] {
            soft(m, CLAY, [u + du, 28.0 + dw], half, 0.44);
        }
        for (du, dw, half) in [(-3.0, 0.0, [0.14, 1.7]), (3.0, 0.0, [0.14, 1.7]), (0.0, 3.1, [1.7, 0.14])] {
            soft(m, CLAY_DEEP, [u + du, 28.0 + dw], half, 0.88);
        }
        soft(m, IVORY, [u, 28.0], [0.8, 0.8], 0.36);
        for (r, y, lights) in [(2.3, top - 1.5, 0), (1.4, top - 2.2, LIGHTS)] {
            m.add(FOOT, WARM, TUBE, [u, y, 28.0], &[r, r, 0.12, 0.1, 1.0, 0.12]).with(MIRROR_O | THIN | QUARTERED | lights).cells(1, 4);
        }
    }
    for w in [20.0, 38.0] {
        m.block(FOOT, TIMBER, [-40.0, DECK + 0.72, w], [3.2, 0.6], 0.07).with(MIRROR_O | THIN | QUARTERED).each(8.0, 2).cells(1, 4);
        m.block(FOOT, SLATE, [-42.6, DECK, w], [0.05, 0.45], 0.72).with(MIRROR_O | THIN | QUARTERED).each(5.2, 2).cells(1, 2);
        m.block(FOOT, SLATE, [-34.6, DECK, w], [0.05, 0.45], 0.72).with(MIRROR_O | THIN | QUARTERED).each(5.2, 2).cells(1, 2);
        for side in [-1.05, 1.05] {
            m.block(FOOT, CLAY, [-42.4, DECK, w + side], [0.21, 0.21], 0.46).with(MIRROR_O | QUARTERED).each(1.6, 9).cells(1, 2);
        }
        m.run(FOOT, WARM, [-43.0, -29.0], [top - 1.9, top - 1.82], w, 0.05).with(MIRROR_O | THIN | QUARTERED).cells(1, 4);
    }
    for (u, w) in LOBBY_TREES {
        soft(m, SLATE, [u, w], [0.6, 0.6], 0.7);
    }
}

/// One page and the floor that stands on it.
fn storey(m: &mut Made, i: usize) {
    let page = &PAGES[i];
    let (y, at, round) = (page.y, page.at, page.round);
    // The rail first: what stands on the page cuts it away.
    slab(m, BRONZE, inset(at, 0.12), round, [y + 1.0, y + 1.07]).with(QUARTERED).cells(1, 2);
    slab(m, 0, inset(at, 0.2), round, [y + 1.0, y + 1.07]).with(QUARTERED).cells(1, 2);
    for w in [at[2] + 0.16, at[3] - 0.16] {
        m.block(FOOT, BRONZE, [at[0] + round, y, w], [0.02, 0.02], 1.0).with(THIN | QUARTERED).each(2.5, ((at[1] - at[0] - round * 2.0) / 2.5) as u32 + 1).cells(1, 1);
    }
    for u in [at[0] + 0.16, at[1] - 0.16] {
        m.block(CROSS, BRONZE, [at[2] + round, y, -u], [0.02, 0.02], 1.0).with(THIN | QUARTERED).each(2.5, ((at[3] - at[2] - round * 2.0) / 2.5) as u32 + 1).cells(1, 1);
    }
    // A timber soffit under an ivory page, and turf on it.
    slab(m, TIMBER, inset(at, 0.3), round, [y - SLAB, y - 0.3]).cells(1, 2);
    // In coarse cells the page and its turf are one cell, and green from below too: a cell of soffit goes under it.
    for cells in [4, 8] {
        let one = f32::from(cells) * 0.1;
        slab(m, TIMBER, inset(at, 0.8), round, [y - one * 2.0, y - one]).cells(cells, cells);
    }
    slab(m, IVORY, at, round, [y - 0.35, y]).with(TOP);
    slab(m, TURF, inset(at, 1.3), round - 1.0, [y - 0.1, y]).with(TOP);
    let Some(next) = PAGES.get(i + 1) else { return };
    let top = next.y - SLAB;
    let within = common(at, next.at);
    let glass = inset(within, BACK);
    glazed(m, glass, round - 1.0, [y, top], if i < 5 { 5 } else { 7 });
    slab(m, FLOOR, inset(glass, 0.1), round - 1.0, [y - 0.1, y]).with(TOP).cells(1, 4);
    // Lines of light under the ceiling, and desks.
    for w in [19.0, 28.0, 37.0] {
        if w < glass[3] - 1.0 && -w > glass[2] + 1.0 {
            m.run(FOOT, WARM, [glass[0] + 2.0, glass[1] - 2.0], [top - 0.08, top], w, 0.1).with(MIRROR_O | THIN).cells(1, 4);
        }
        if w < 30.0 {
            m.block(FOOT, FLOOR, [glass[0] + 5.0, y + 0.7, w + 4.5], [0.9, 0.45], 0.06).with(MIRROR_O | THIN).each(4.4, ((glass[1] - glass[0] - 9.0) / 4.4) as u32).cells(1, 2);
        }
    }
    fins(m, i, within, [y, top]);
}

/// Runs of clay fins along a floor's edges, as long and as far apart as the words of a line.
fn fins(m: &mut Made, i: usize, at: [f32; 4], [y, top]: [f32; 2]) {
    const GAP: f32 = 0.9;
    let round = 9.0;
    let mut dice = Dice(7919 * (i as u32 + 1));
    let mut next = |least: u32, most: u32| dice.roll(least, most);
    // South and north (`a` runs east), then west and east.
    let sides = [
        (CROSS, -(at[0] + 0.6), at[2] + round, at[3] - round, 0),
        (CROSS, -(at[1] - 0.6), at[2] + round, at[3] - round, 3),
        (FOOT, at[2] + 0.6, at[0] + round, at[1] - round, 1),
        (FOOT, at[3] - 0.6, at[0] + round, at[1] - round, 1),
    ];
    for (frame, o, from, to, sparse) in sides {
        let mut a = from + next(0, 3) as f32 * GAP;
        loop {
            let count = next(2, 9);
            if a + count as f32 * GAP > to {
                break;
            }
            let clay = match next(0, 9) {
                0..=5 => CLAY,
                6 | 7 => CLAY_DEEP,
                8 => TIMBER,
                _ => SLATE,
            };
            // The name stands over the arch, in front of plain glass.
            let named = frame == CROSS && sparse == 0 && i == 5 && a + count as f32 * GAP > -17.0 && a < 17.0;
            if !named {
                m.block(frame, clay, [a, y, o], [0.07, 0.3], top - y).with(THIN).each(GAP, count).cells(1, 2);
                m.block(frame, clay, [a, y, o], [0.1, 0.3], top - y).with(THIN).each(GAP * 2.0, count.div_ceil(2)).cells(4, 4);
            }
            a += (count + 1 + next(1, 3) + sparse * next(1, 4)) as f32 * GAP;
        }
    }
}

/// What holds the wings up: clay towers with the lifts in them.
fn cores(m: &mut Made) {
    let high = PAGES[7].y - SLAB - DECK;
    m.block(FOOT, CLAY, [-54.0, DECK, 33.0], [8.0, 3.2], high).with(MIRROR_O);
    m.block(FOOT, TIMBER, [-22.0, DECK, 26.0], [3.0, 5.0], high - 8.4).with(MIRROR_O);
    // What each says to whoever comes through from the reading room.
    m.words(FOOT, IVORY, "HELLO WORLD", [-54.0, DECK + 1.7], 1.4, 1.0, [-29.75, 0.07], true, [1, 2]);
    m.words(FOOT, IVORY, "HOW CAN I HELP", [-54.0, DECK + 1.8], 1.15, -1.0, [29.75, 0.07], true, [1, 2]);
}

/// The cleft over the vault's back, and the glass along its sides.
fn cleft(m: &mut Made) {
    m.run(FOOT, 0, [CLEFT, 30.0], [PAGES[4].y, 60.0], 0.0, CLEFT_HALF);
    for i in 4..7 {
        let glass = inset(common(PAGES[i].at, PAGES[i + 1].at), BACK);
        let y = [PAGES[i].y, PAGES[i + 1].y - SLAB];
        m.run(FOOT, PANE, [CLEFT, glass[1]], y, CLEFT_HALF + 0.05, 0.05).with(MIRROR_O | THIN);
        m.run(CROSS, PANE, [-CLEFT_HALF, CLEFT_HALF], y, -(CLEFT - 0.05), 0.05).with(THIN);
    }
    for page in &PAGES[5..8] {
        m.run(FOOT, BRONZE, [CLEFT, page.at[1]], [page.y + 1.0, page.y + 1.07], CLEFT_HALF + 0.1, 0.03).with(MIRROR_O | THIN | QUARTERED).cells(1, 2);
    }
}

/// The vault: ivory outside, timber boards inside on glued ribs, and a ridge of glass where the sky is over it.
fn vault(m: &mut Made) {
    let (mid, half) = (-(ROOM[0] + ROOM[1]) * 0.5, (ROOM[1] - ROOM[0]) * 0.5);
    // All that the floors have in it goes, by an outline that runs inside the shell's thickness.
    let (span, rise) = (HALF_SPAN + 0.35, RISE + 0.35);
    let side: Vec<[f32; 2]> = (0..=12).map(|i| i as f32 / 12.0).map(|t| [span * (1.0 - t * t), rise * (1.0 - (1.0 - t * t).powi(2))]).collect();
    let mut outline: Vec<[f32; 2]> = side.iter().map(|p| [p[0], p[1]]).collect();
    outline.extend(side.iter().rev().skip(1).map(|p| [-p[0], p[1]]));
    m.prism(CROSS, 0, &[outline], [0.0, DECK], 1.0, 1.0, [mid, half + 0.6], 0);
    let arch = |m: &mut Made, kind: Kind, span: f32, rise: f32, [o, long]: [f32; 2], deep: f32, wide: Option<f32>| -> usize {
        m.add(CROSS, kind, CURVE, [0.0, DECK + rise, o], &[wide.unwrap_or(span + 0.5), 0.0, -rise / (span * span), long, deep]);
        m.0.len() - 1
    };
    let (shell, boards) = (arch(m, SHELL, HALF_SPAN + 0.6, RISE + 0.6, [mid, half], 0.3, None), arch(m, TIMBER, HALF_SPAN + 0.05, RISE + 0.05, [mid, half], 0.27, None));
    m.0[shell].with(THIN);
    m.0[boards].cells(1, 4);
    let coarse = arch(m, TIMBER, HALF_SPAN - 0.2, RISE - 0.2, [mid, half], 0.3, None);
    m.0[coarse].with(THIN).cells(8, 16);
    let (from, to) = (CLEFT + 1.0, ROOM[1] - 3.0);
    let ridge = [-(from + to) * 0.5, (to - from) * 0.5];
    arch(m, 0, HALF_SPAN + 0.3, RISE + 0.3, ridge, 0.72, Some(RIDGE));
    let glass = arch(m, PANE, HALF_SPAN + 0.6, RISE + 0.6, ridge, 0.06, Some(RIDGE + 0.05));
    m.0[glass].with(THIN);
    let count = ((ROOM[1] - ROOM[0] - 3.0) / 4.0) as usize;
    for i in 0..=count {
        let u = ROOM[0] + 1.7 + i as f32 * 4.0;
        let rib = arch(m, RIB, HALF_SPAN - 0.35, RISE - 0.4, [-u, 0.16], 0.34, Some(HALF_SPAN - 0.1));
        m.0[rib].cells(1, 4);
    }
    // The two mouths' rims.
    for u in [ROOM[0] + 0.6, ROOM[1] - 0.6] {
        arch(m, SHELL, HALF_SPAN + 0.7, RISE + 0.7, [-u, 0.6], 0.75, Some(HALF_SPAN + 1.3));
    }
}

/// Books, a gallery, long tables and lamps.
fn reading_room(m: &mut Made) {
    let ends = [-92.0, 5.0];
    let (long, mid) = (ends[1] - ends[0], (ends[0] + ends[1]) * 0.5);
    m.run(FOOT, CASE, ends, [DECK, DECK + 8.2], 10.62, 0.42).with(MIRROR_O);
    let spines = [colour(1, 3), colour(3, 1), colour(11, 8), colour(15, 8), colour(6, 9), colour(0, 9), colour(2, 2), colour(3, 7), grey(11), colour(16, 8), colour(1, 5), colour(12, 6), colour(2, 8)].map(|c| kind(PLASTER, c));
    for row in 0..14usize {
        let y = DECK + 0.35 + row as f32 * 0.52 + if row >= 7 { 0.5 } else { 0.0 };
        let hue = |k: usize| spines[(row * 5 + k * 7) % spines.len()];
        // A row of one colour, and over it four others, each at its own step: no two metres of it are alike.
        m.block(FOOT, hue(0), [mid, y, 10.24], [long * 0.5, 0.09], 0.34).with(MIRROR_O).cells(1, 8);
        for (k, (wide, every, high)) in [(0.1, 0.55, 0.38), (0.075, 0.8, 0.3), (0.15, 1.3, 0.4), (0.05, 0.425, 0.36), (0.125, 2.15, 0.26)].into_iter().enumerate() {
            let step = every + row as f32 * 0.025;
            m.block(FOOT, hue(k + 1), [ends[0] + 0.3 + (row * (k + 3)) as f32 * 0.075, y, 10.22], [wide, 0.1], high).with(MIRROR_O | THIN | QUARTERED).each(step, (long / step) as u32 - 1).cells(1, 2);
        }
        m.block(FOOT, CASE, [mid, y + 0.42, 10.2], [long * 0.5, 0.14], 0.05).with(MIRROR_O | THIN | QUARTERED).cells(1, 1);
    }
    m.block(FOOT, CASE, [ends[0] + 0.2, DECK, 10.18], [0.06, 0.17], 8.2).with(MIRROR_O | THIN).each(4.0, (long / 4.0) as u32 + 1).cells(1, 4);
    // The gallery half way up, its rail, and a stair to it on each side.
    let floor = DECK + 4.05;
    m.run(FOOT, TIMBER, ends, [floor - 0.12, floor], 9.5, 0.7).with(MIRROR_O | THIN);
    m.run(FOOT, BRONZE, ends, [floor + 1.0, floor + 1.06], 8.85, 0.04).with(MIRROR_O | THIN | QUARTERED).cells(1, 2);
    m.block(FOOT, BRONZE, [ends[0] + 0.1, floor, 8.85], [0.02, 0.02], 1.0).with(MIRROR_O | THIN | QUARTERED).each(0.5, (long / 0.5) as u32).cells(1, 1);
    let foot = -34.0;
    m.run(FOOT, 0, [foot + 6.0, foot + 8.6], [floor + 0.05, floor + 1.2], 8.85, 0.15).with(MIRROR_O);
    m.bar(FOOT, TIMBER, [foot, DECK - 0.12, 8.25], [foot + 6.6, floor - 0.12, 8.25], [0.6, 0.12]).with(MIRROR_O);
    m.run(FOOT, TIMBER, [foot + 6.5, foot + 8.6], [floor - 0.12, floor], 8.4, 0.75).with(MIRROR_O | THIN);
    m.bar(FOOT, BRONZE, [foot, DECK + 1.0, 7.68], [foot + 6.6, floor + 1.0, 7.68], [0.03, 0.03]).with(MIRROR_O | QUARTERED).cells(1, 2);
    // Ways through to the wings.
    for u in [-76.0, -44.0, -12.0] {
        m.run(FOOT, CLAY, [u - 2.1, u + 2.1], [DECK, DECK + 3.8], 10.9, 0.95).with(MIRROR_O);
        m.run(FOOT, 0, [u - 1.7, u + 1.7], [DECK, DECK + 3.0], 11.5, 3.4).with(MIRROR_O);
    }
    // Over the doors, what it is all for.
    for (u, word) in [(-76.0, "HELPFUL"), (-44.0, "HONEST"), (-12.0, "HARMLESS")] {
        for (w, way) in [(-9.93, 1.0), (9.93, -1.0)] {
            m.words(FOOT, IVORY, word, [u, DECK + 3.17], 0.46, way, [w, 0.05], true, [1, 2]);
        }
    }
    // Long tables either side of a clear way 9 m wide, a stool every so often and a lamp on each.
    let tables = 11;
    m.block(FOOT, TIMBER, [-84.0, DECK + 0.72, 5.9], [2.9, 0.55], 0.07).with(MIRROR_O | THIN | QUARTERED).each(8.0, tables).cells(1, 4);
    for end in [-2.5, 2.5] {
        m.block(FOOT, SLATE, [-84.0 + end, DECK, 5.9], [0.05, 0.4], 0.72).with(MIRROR_O | THIN | QUARTERED).each(8.0, tables).cells(1, 2);
    }
    for (u, w) in [(-86.0, 5.0), (-84.4, 5.0), (-82.3, 5.0), (-85.2, 6.8), (-83.2, 6.8)] {
        m.block(FOOT, CLAY, [u, DECK, w], [0.2, 0.2], 0.46).with(MIRROR_O | QUARTERED).each(8.0, tables).cells(1, 2);
    }
    for off in [-1.4, 1.4] {
        m.block(FOOT, BRONZE, [-84.0 + off, DECK + 0.79, 5.9], [0.015, 0.015], 0.4).with(MIRROR_O | THIN | QUARTERED).each(8.0, tables).cells(1, 1);
        m.block(FOOT, WARM, [-84.0 + off, DECK + 1.14, 5.9], [0.2, 0.09], 0.12).with(MIRROR_O | THIN | QUARTERED).each(8.0, tables).cells(1, 2);
    }
    // None before a door.
    m.run(FOOT, 0, [-79.4, -72.6], [DECK, DECK + 1.4], 5.9, 1.4).with(MIRROR_O | QUARTERED).each(32.0, 3);
    // Lamps hung from the vault at all heights, each line of them at its own step.
    for (first, w, up, every) in [(-91.0, -6.4, 12.5, 12.0), (-87.0, 6.8, 11.0, 12.0), (-89.0, -3.2, 17.0, 16.0), (-83.0, 3.6, 19.5, 16.0), (-81.0, -4.9, 14.6, 20.0), (-79.0, 5.3, 15.4, 20.0)] {
        let (y, top) = (DECK + up, DECK + RISE * (1.0 - (w / HALF_SPAN) * (w / HALF_SPAN)));
        let count = ((3.0 - first) / every) as u32 + 1;
        m.block(FOOT, BRONZE, [first, y, w], [0.012, 0.012], top - y).with(THIN | QUARTERED).each(every, count).cells(1, 1);
        // The two lowest lines of them are enough to read by.
        let lights = if up < 13.0 { LIGHTS } else { 0 };
        m.add(FOOT, WARM, TUBE, [first, y - 0.3, w], &[0.3, 0.3, 0.0, 0.36, 0.7]).with(THIN | QUARTERED | lights).each(every, count).cells(1, 8);
    }
}

/// The stair: each flight's middle along `u`, one to a page.
const LANES: [f32; 8] = [7.9, 9.8, 7.9, 9.8, 7.9, -6.6, -12.6, -22.6];

/// The stair from the deck to the roof up the bay side, first beside the pages and then over their terraces.
fn stairs(m: &mut Made) {
    let (near, far) = (26.0f32, 34.0f32);
    let mut y = DECK;
    for (i, (u, page)) in LANES.into_iter().zip(&PAGES).enumerate() {
        let first = i % 2 == 0;
        // The first climbs half as far again as the others.
        let from = if i == 0 { near - 5.0 } else if first { near } else { far };
        let to = if first { far } else { near };
        let ahead = (to - from).signum();
        m.bar(CROSS, IVORY, [from - ahead * 0.2, y - 0.2, -u], [to, page.y - 0.14, -u], [0.95, 0.14]);
        for side in [-0.95, 0.95] {
            m.bar(CROSS, BRONZE, [from, y + 1.0, -u - side], [to, page.y + 1.0, -u - side], [0.03, 0.03]).with(QUARTERED).cells(1, 2);
            m.bar(CROSS, BRONZE, [from, y + 0.5, -u - side], [to, page.y + 0.5, -u - side], [0.012, 0.012]).with(QUARTERED).cells(1, 1);
        }
        // The landing runs back over the page's edge, and the page's rail opens for it.
        let (inner, outer) = (page.at[1] - 0.6, if i < 5 { 10.8 } else { u + 1.0 });
        let middle = to + ahead * 1.2;
        m.block(CROSS, 0, [middle, page.y, -page.at[1] + 0.2], [1.2, 0.5], 1.2);
        m.block(CROSS, IVORY, [middle, page.y - 0.3, -(inner + outer) * 0.5], [1.2, (outer - inner) * 0.5], 0.3).with(TOP);
        m.run(CROSS, BRONZE, [middle - 1.2, middle + 1.2], [page.y + 1.0, page.y + 1.06], -outer + 0.05, 0.03).with(THIN | QUARTERED).cells(1, 2);
        y = page.y;
    }
    // Two thin masts carry the lower landings.
    for w in [near - 2.2, far + 2.2] {
        m.block(CROSS, BRONZE, [w, DECK, -10.7], [0.1, 0.1], PAGES[4].y - DECK).with(THIN);
    }
}

/// The roof: a lantern room, panels for the sun, benches, and one who sits looking at the bridge.
fn roof(m: &mut Made) {
    let y = PAGES[7].y;
    let room = [-88.0, -66.0, -16.0, 18.0];
    glazed(m, inset(room, 2.0), 4.0, [y, y + 3.4], 9);
    slab(m, TIMBER, inset(room, 0.3), 6.0, [y + 3.4, y + 3.6]).cells(1, 4);
    slab(m, IVORY, room, 6.0, [y + 3.6, y + 3.9]).with(TOP);
    m.block(FOOT, WARM, [-86.0 + 4.0, y + 3.3, 1.0], [0.1, 12.0], 0.1).with(THIN).each(6.0, 3).cells(1, 4);
    m.add(FOOT, kind(GLASS, colour(15, 6)), BOX, [-86.4, y + 4.1, 1.0], &[1.0, 14.0, 1.0, 14.0, 0.12]).with(THIN).each(2.8, 7);
    // A walk round the garden, and benches along it.
    m.run(FOOT, FLOOR, [-62.0, -27.0], [y - 0.1, y], 22.0, 1.4).with(MIRROR_O | TOP).cells(1, 4);
    m.block(FOOT, TIMBER, [-56.0, y + 0.4, 24.6], [1.3, 0.28], 0.08).with(MIRROR_O | THIN | QUARTERED).each(9.0, 4).cells(1, 2);
    m.critter(FOOT, CLAY_DEEP, [-31.0, y, -34.6], 1.5, -1.0);
}

/// The name over the arch, the line on the roof for whoever comes from the Golden Gate, and the creature by the door.
fn signs(m: &mut Made) {
    let page = &PAGES[5];
    m.run(CROSS, 0, [-15.0, 15.0], [page.y + 0.05, page.y + 1.2], -(page.at[0] + 0.2), 0.2);
    let (size, o) = (3.0, -(page.at[0] + 0.4));
    let long = m.words(CROSS, SIGN, "ANTHROP\\C", [0.0, page.y + 0.6], size, 1.0, [o, 0.16], true, [1, 3]);
    m.stones(CROSS, SIGN, "ANTHROP\\C", [-10.4, page.y + 0.6], 0.4, 1.0, [o, 0.2]);
    m.run(CROSS, SLATE, [-long * 0.5 - 0.3, long * 0.5 + 0.3], [page.y + 0.48, page.y + 0.6], o, 0.08).with(THIN).cells(1, 3);
    let (y, w) = (PAGES[7].y, PAGES[7].at[2] + 1.6);
    let mid = -58.0;
    let long = m.words(FOOT, ROOF_SIGN, "KEEP THINKING", [mid, y + 1.6], 5.6, -1.0, [w, 0.2], true, [1, 3]);
    m.stones(FOOT, ROOF_SIGN, "KEEP THINKING", [mid + 26.0 + 0.6, y + 0.6], 0.8, -1.0, [w, 0.4]);
    for up in [1.45, 4.3, 7.25] {
        m.run(FOOT, SLATE, [mid - long * 0.5 - 0.6, mid + long * 0.5 + 0.6], [y + up, y + up + 0.12], w + 0.38, 0.06).with(THIN).cells(1, 3);
    }
    let posts = (long / 4.0) as u32 + 1;
    m.block(FOOT, SLATE, [mid - long * 0.5, y, w + 0.38], [0.08, 0.08], 7.3).with(THIN).each(long / (posts - 1) as f32, posts).cells(1, 3);
    for i in 0..posts {
        let u = mid - long * 0.5 + i as f32 * long / (posts - 1) as f32;
        m.bar(FOOT, SLATE, [u, y + 6.8, w + 0.38], [u, y, w + 4.0], [0.06, 0.06]).cells(1, 2);
    }
    m.critter(CROSS, CLAY_DEEP, [-22.0, DECK - 0.1, 109.0], 1.7, 1.0);
}

/// Where the one with the kite stands, and how high over the deck.
const HILL: [f32; 3] = [-52.0, 1.2, 84.0];

/// On the lawns: tables to eat at, benches along the water, and one of the small ones flying a kite.
fn park(m: &mut Made) {
    let [u, up, w] = HILL;
    let hand = [u + 1.4, DECK + up + 0.9, w];
    m.critter(FOOT, CLAY_DEEP, [u, DECK + up - 0.1, w], 0.8, -1.0);
    let kite = [u + 13.0, DECK + up + 17.0, w - 4.0];
    let mut from = hand;
    for t in [0.35f32, 0.7, 1.0] {
        // The line sags.
        let to = [hand[0] + (kite[0] - hand[0]) * t, hand[1] + (kite[1] - hand[1]) * t.powf(1.35), hand[2] + (kite[2] - hand[2]) * t];
        m.bar(FOOT, IVORY, from, to, [0.012, 0.012]).with(QUARTERED).cells(1, 1);
        from = to;
    }
    // The kite is the Spark over again.
    for i in 0..6 {
        let (sin, cos) = (i as f32 * 30.0 + 12.0f32).to_radians().sin_cos();
        let r = if i % 2 == 0 { 1.15 } else { 0.95 };
        m.bar(FOOT, ORANGE_KITE, [kite[0] - cos * r, kite[1] - sin * r, kite[2]], [kite[0] + cos * r, kite[1] + sin * r, kite[2]], [0.09, 0.09]).with(QUARTERED).cells(1, 4);
    }
    for i in 0..7 {
        let t = i as f32 * 0.42;
        m.block(FOOT, if i % 2 == 0 { IVORY } else { ORANGE_KITE }, [kite[0] + 0.7 + t * 0.8, kite[1] - 1.2 - t, kite[2] + (t * 2.0).sin() * 0.3], [0.13, 0.03], 0.16).with(THIN | QUARTERED).cells(1, 1);
    }
    for (u, w) in [(-88.0, 74.0), (-61.0, 73.6), (-34.0, 73.6), (-9.0, 73.0), (-80.0, -74.6), (-55.0, -75.0), (-28.0, -75.4), (-4.0, -75.6)] {
        let y = DECK - 0.05;
        m.block(FOOT, TIMBER, [u, y + 0.72, w], [1.0, 0.4], 0.06).with(THIN | QUARTERED).cells(1, 4);
        m.block(FOOT, TIMBER, [u, y + 0.42, w - 0.78], [1.0, 0.15], 0.05).with(THIN | QUARTERED).cells(1, 2);
        m.block(FOOT, TIMBER, [u, y + 0.42, w + 0.78], [1.0, 0.15], 0.05).with(THIN | QUARTERED).cells(1, 2);
        m.block(FOOT, SLATE, [u - 0.7, y, w], [0.05, 0.8], 0.42).with(THIN | QUARTERED).each(1.4, 2).cells(1, 2);
        m.block(FOOT, SLATE, [u - 0.7, y, w], [0.05, 0.1], 0.72).with(THIN | QUARTERED).each(1.4, 2).cells(1, 2);
    }
}

/// The paving: warm stone, and lines of clay that come from all along the seawall, meet at the door and go through the
/// reading room as one.
pub fn surface(u: f32, w: f32) -> Option<Kind> {
    if !ours(u, w) || inside(u, w) < 0.4 {
        return None;
    }
    let t = ((-99.0 - u) / 21.0).clamp(0.0, 1.0);
    let spread = t * t * (3.0 - 2.0 * t);
    if (-5..=5).any(|k: i32| (w - k as f32 * 9.0 * spread).abs() < 0.3 + 0.15 * spread) {
        return Some(CLAY_PAVING);
    }
    if (ROOM[0]..ROOM[1]).contains(&u) && w.abs() < HALF_SPAN {
        return Some(HALL);
    }
    if (LOBBY[0]..LOBBY[1]).contains(&u) && (LOBBY[2]..LOBBY[3]).contains(&w) {
        return Some(FLOOR);
    }
    if lawn(u, w) > 0.0 {
        return Some(TURF);
    }
    // Planting along the wings' feet and the deck's two sides.
    let foot = PAGES[0].at;
    let bed = |u0: f32, u1: f32, w0: f32, w1: f32| (u0..u1).contains(&u) && (w0..w1).contains(&w);
    if bed(foot[0] - 4.0, foot[1] - 8.0, foot[2] - 7.0, foot[2] - 2.5) || bed(foot[0] - 4.0, foot[1] - 8.0, foot[3] + 3.5, foot[3] + 8.0) || bed(-116.0, -104.0, -58.0, -30.0) || bed(-111.0, -103.0, 30.0, 58.0) {
        return Some(TURF);
    }
    Some(paved(u, w))
}

/// The gardens: trees along the deck, planting on every terrace, and what hangs over the pages' edges.
pub fn green() -> [LandmarkVolume; 3] {
    let mut g = Green::default();
    for (i, page) in PAGES.iter().enumerate() {
        let (at, r) = (page.at, page.round);
        // How far this page lies out from the one on it, side by side.
        let next = PAGES.get(i + 1).map_or([0.0; 4], |n| common(at, n.at));
        let out = [next[0] - at[0], at[1] - next[1], next[2] - at[2], at[3] - next[3]];
        let y = page.y;
        let stair = |w: f32| i >= 4 && (20.0..39.0).contains(&w);
        let sides: [([f32; 2], [f32; 2], f32, [f32; 2]); 4] = [
            ([at[0], at[2] + r], [at[0], at[3] - r], out[0], [1.0, 0.0]),
            ([at[1], at[2] + r], [at[1], at[3] - r], out[1], [-1.0, 0.0]),
            ([at[0] + r, at[2]], [at[1] - r, at[2]], out[2], [0.0, 1.0]),
            ([at[0] + r, at[3]], [at[1] - r, at[3]], out[3], [0.0, -1.0]),
        ];
        for (side, (from, to, deep, inward)) in sides.into_iter().enumerate() {
            let long = (to[0] - from[0]).hypot(to[1] - from[1]);
            let along = |t: f32| [from[0] + (to[0] - from[0]) * t / long, from[1] + (to[1] - from[1]) * t / long];
            let mut t = g.between(0.0, 6.0);
            while t < long - 4.0 {
                let run = g.between(4.0, 13.0).min(long - t);
                let (a, b) = (along(t), along(t + run));
                let over_door = side < 2 && a[1].max(b[1]) > -15.0 && a[1].min(b[1]) < 15.0;
                let on_stair = side == 1 && (stair(a[1]) || stair(b[1]) || (i < 5 && a[1].max(b[1]) > 20.0));
                if !over_door && !on_stair {
                    let at = |p: [f32; 2], back: f32| [p[0] + inward[0] * back, y, p[1] + inward[1] * back];
                    if side > 1 || deep > 1.5 {
                        g.trail(at(a, -0.1), at(b, -0.1), 2.6);
                    }
                    g.bed(at(a, 0.75), at(b, 0.75), if side == 0 { 0.4 } else { 0.55 });
                    if deep > 5.0 && run > 6.0 && i < 7 {
                        let mid = along(t + run * 0.5);
                        let high = g.between(2.6, 3.4);
                        g.olive(at(mid, 2.6), high);
                    }
                }
                t += run + g.between(2.0, 8.0);
            }
        }
    }
    let roof = PAGES[7].y;
    for (u, w, high) in [(-52.0, 28.5, 4.4), (-41.0, 30.0, 3.8), (-32.0, 27.5, 4.6), (-46.0, -29.0, 3.8), (-34.0, -28.0, 4.2), (-58.0, 14.0, 4.0), (-30.0, 14.5, 3.6), (-44.0, -14.0, 4.0), (-32.0, -13.0, 3.4)] {
        g.olive([u, roof, w], high);
    }
    for w in [-26.5, -18.0, 18.0, 26.5] {
        g.bed([-60.0, roof, w], [-27.0, roof, w], 0.5);
    }
    // On the deck: olives before the door, cypresses down the two sides.
    for (u, w) in [(-110.0, -52.0), (-106.0, -44.0), (-111.0, -36.0), (-106.0, 35.0), (-108.0, 45.0), (-105.6, 54.0)] {
        let high = g.between(5.0, 6.4);
        g.olive([u, DECK, w], high);
    }
    for i in 0..11 {
        let u = -88.0 + i as f32 * 8.0;
        for w in [-64.6, 63.8] {
            let high = g.between(7.0, 9.5);
            let u = u + g.between(-0.6, 0.6);
            g.cypress([u, DECK, w], high);
        }
    }
    for w in [-62.8, 61.8] {
        g.bed([-94.0, DECK, w], [-3.0, DECK, w], 0.5);
    }
    // Pines on the lawns, a few together and then none, and none on the hill with the kite.
    let mut placed: Vec<[f32; 2]> = Vec::new();
    for i in 0..900 {
        let (u, w) = (-120.0 + (i as f32 * 0.618_034).fract() * 126.0, -92.0 + (i as f32 * 0.414_214).fract() * 196.0);
        let grove = ((u * 0.11).sin() + (w * 0.17 + u * 0.05).cos()) > 0.35;
        let hill = (u - HILL[0]).hypot(w - HILL[2]) < 13.0;
        if lawn(u, w) > 2.2 && grove && !hill && placed.iter().all(|p| (p[0] - u).hypot(p[1] - w) > 6.5) {
            placed.push([u, w]);
            let foot = deck(u, w).unwrap_or(DECK) - 0.1;
            let high = g.between(8.5, 12.0);
            g.pine([u, foot, w], high);
        }
    }
    for (u, w) in LOBBY_TREES {
        for w in [w, -w] {
            g.olive([u, DECK + 0.6, w], 4.2);
        }
    }
    g.volumes()
}

/// No light on it from outside: its glass is lit pane by pane (`LIT`).
pub const NIGHT: [f32; 12] = [0.0; 12];

/// Walks the stair from the deck to the roof with `walk(from, way)`, which says how high a way ends.
#[cfg(test)]
pub fn climb(walk: impl Fn(f32, &[[f32; 2]]) -> f32) -> f32 {
    let mut y = DECK;
    for (i, u) in LANES.into_iter().enumerate() {
        let (from, to) = if i == 0 { (21.0, 35.0) } else if i % 2 == 0 { (25.0, 35.0) } else { (35.0, 25.0) };
        let mut way = vec![[u, from], [u, to]];
        // On to the foot of the next.
        if let Some(&next) = LANES.get(i + 1) {
            way.push([next, to]);
        }
        y = walk(y, &way);
        assert!((y - PAGES[i].y).abs() < 0.11, "flight {i} comes to {y} m");
    }
    y
}
