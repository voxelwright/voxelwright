//! What a shop holds: shelves of goods, crates of fruit, a counter, cold cases, washing machines. As in furniture.rs a thing
//! has its back at o = 0 and its middle at a = 0. A shelf is told once and stood many times, so a shop costs a few kinds of
//! shelf however long it is.

use super::build::Builder;
use super::furniture::stood;
use super::*;
use crate::kinds::*;

const IN: u8 = NEAR;

fn put(b: &mut Builder, kind: Kind, a: [i16; 2], y: [i16; 2], o: [i16; 2]) {
    b.put(Solid::new(kind, a, y, o).fine().seen(IN));
}

fn detail(b: &mut Builder, kind: Kind, a: [i16; 2], y: [i16; 2], o: [i16; 2]) {
    b.put(Solid::new(kind, a, y, o).fine().seen(NEAREST));
}

/// One shelf's front row of goods between `a`, standing at `y`, in runs of one kind of thing each.
fn stock(b: &mut Builder, a: [i16; 2], y: i16, o: [i16; 2], high: i16, seed: i32) {
    let hues = [colour(0, 4), colour(3, 4), colour(14, 4), colour(8, 5), colour(1, 4), colour(3, 0), colour(12, 5), colour(20, 5), colour(0, 5), colour(4, 1), colour(16, 5), colour(2, 5)];
    let mut x = a[0];
    let mut i = 0;
    while x < a[1] - 4 {
        let roll = |k: i32| crate::hash::hash(seed * 57 + i, k, 23) & 0xffff;
        let of = |k: i32, m: u8| kind(m, hues[(roll(k) % 12) as usize]);
        let long = (10 + (roll(1) % 11) as i16).min(a[1] - x);
        match roll(2) % 5 {
            // Tins, two high.
            0 | 1 => {
                let n = long / 4;
                for up in 0..(high / 5).min(2) {
                    b.put(Solid::new(of(3, PLASTER), [x, x + 3], [y + up * 5, y + up * 5 + 4], [o[1] - 5, o[1] - 1]).fine().seen(NEAREST).row(n, 4, 0));
                    b.put(Solid::new(kind(STEEL, grey(3)), [x, x + 3], [y + up * 5 + 4, y + up * 5 + 5], [o[1] - 5, o[1] - 1]).fine().seen(NEAREST).row(n, 4, 0));
                }
            }
            // Boxes, with a label of another colour.
            2 | 3 => {
                let (w, h) = (4 + (roll(4) % 3) as i16, (high - 1 - (roll(5) % 3) as i16).max(5));
                let n = (long / (w + 1)).max(1);
                b.put(Solid::new(of(6, PLASTER), [x, x + w], [y, y + h], [o[0] + 1, o[1] - 1]).fine().seen(NEAREST).row(n, w + 1, 0));
                b.put(Solid::new(of(7, PLASTER), [x, x + w], [y + h / 3, y + h * 2 / 3], [o[1] - 2, o[1] - 1]).fine().seen(NEAREST).row(n, w + 1, 0));
            }
            // Bottles with a neck.
            _ => {
                let n = long / 4;
                let h = (high - 4).max(4);
                b.put(Solid::new(of(8, GLASS), [x, x + 3], [y, y + h], [o[1] - 5, o[1] - 2]).fine().seen(NEAREST).row(n, 4, 0));
                b.put(Solid::new(of(9, PLASTER), [x, x + 3], [y + 1, y + h - 2], [o[1] - 3, o[1] - 1]).fine().seen(NEAREST).row(n, 4, 0));
                b.put(Solid::new(of(9, PLASTER), [x + 1, x + 2], [y + h, y + h + 3], [o[1] - 4, o[1] - 3]).fine().seen(NEAREST).row(n, 4, 0));
            }
        }
        // From a few metres off a run is a block of its colour.
        b.put(Solid::new(of(if roll(2) % 5 < 2 { 3 } else if roll(2) % 5 < 4 { 6 } else { 8 }, PLASTER), [x, x + long - 1], [y, y + high - 2], [o[0] + 1, o[1] - 1]).fine().seen(0b10));
        x += long + 1;
        i += 1;
    }
}

/// Shelves against a wall, `w` wide and `h` high.
pub fn shelves(b: &mut Builder, w: i16, h: i16, frame: Kind, seed: i32) -> u16 {
    b.piece(format!("shelves {w} {h} {frame} {seed}"), |b| {
        let s = w / 2;
        // (Its back is as deep as a shelf is empty behind the goods: what is not seen is one solid.)
        stood(b, frame, [-s, s], [0, h], [0, 6]);
        put(b, frame, [-s, s], [0, 5], [4, 16]);
        for x in [-s, s - 1] {
            put(b, frame, [x, x + 1], [0, h], [4, 14]);
        }
        let n = (h - 5) / 15;
        for i in 0..n {
            let y = 5 + i * 15;
            put(b, frame, [-s, s], [y - 1, y], [6, 15]);
            detail(b, kind(PLASTER, WHITE), [-s, s], [y - 2, y], [15, 16]);
            stock(b, [-s + 2, s - 1], y, [5, 14], 13, seed * 11 + i32::from(i));
        }
        put(b, frame, [-s, s], [h - 1, h], [4, 15]);
    })
}

/// A row of shelves to be walked round, its middle at o = 0.
pub fn gondola(b: &mut Builder, w: i16, frame: Kind, seed: i32) -> u16 {
    b.piece(format!("gondola {w} {frame} {seed}"), |b| {
        let (s, h) = (w / 2, 58);
        put(b, frame, [-s, s], [0, h - 8], [-5, 5]);
        put(b, frame, [-s, s], [h - 8, h], [-1, 1]);
        put(b, frame, [-s, s], [0, 5], [-14, 14]);
        for i in 0..4 {
            let y = 5 + i * 13;
            let deep = 14 - i;
            put(b, frame, [-s, s], [y - 1, y], [-deep, deep]);
            for o in [-deep - 1, deep] {
                detail(b, kind(PLASTER, colour(3, 4)), [-s, s], [y - 2, y], [o, o + 1]);
            }
            stock(b, [-s + 1, s - 1], y, [4, deep], 11, seed * 13 + i32::from(i));
            // (The other side's goods face the other way: told from the middle out.)
            mirrored(b, [-s + 1, s - 1], y, deep, 11, seed * 17 + i32::from(i));
        }
    })
}

/// `stock` for the side that looks to low `o`: boxes only.
fn mirrored(b: &mut Builder, a: [i16; 2], y: i16, deep: i16, high: i16, seed: i32) {
    let hues = [colour(1, 4), colour(13, 5), colour(3, 1), colour(0, 5), colour(8, 5), colour(4, 4), colour(18, 5), colour(2, 4)];
    let (mut x, mut i) = (a[0], 0);
    while x < a[1] - 4 {
        let roll = |k: i32| crate::hash::hash(seed * 71 + i, k, 29) & 0xffff;
        let long = (9 + (roll(1) % 12) as i16).min(a[1] - x);
        let (w, h) = (3 + (roll(2) % 4) as i16, high - 1 - (roll(3) % 5) as i16);
        let (body, label) = (kind(PLASTER, hues[(roll(4) % 8) as usize]), kind(PLASTER, hues[(roll(5) % 8) as usize]));
        b.put(Solid::new(body, [x, x + w], [y, y + h], [-deep + 1, -5]).fine().seen(IN).row((long / (w + 1)).max(1), w + 1, 0));
        b.put(Solid::new(label, [x, x + w], [y + h / 3, y + h * 2 / 3], [-deep + 1, -deep + 2]).fine().seen(NEAREST).row((long / (w + 1)).max(1), w + 1, 0));
        x += long + 1;
        i += 1;
    }
}

/// A crate `w` wide and 18 deep of one kind of fruit, tilted to who looks at it: its low edge is at high `o`.
fn crate_of(b: &mut Builder, a: i16, w: i16, y: i16, o: i16, fruit: (Kind, i16), leafy: bool) {
    let slats = kind(WOOD, colour(2, 7));
    let deep = 18;
    b.put(Solid::new(slats, [a, a + w], [y, y + 11], [o, o + deep]).form(SLOPE_O, -6, 0).fine().seen(IN));
    b.put(Solid::new(0, [a + 1, a + w - 1], [y + 2, y + 13], [o + 1, o + deep - 1]).fine().seen(NEAREST));
    let (of, r) = fruit;
    let heap = b_tone(of);
    b.put(Solid::new(heap, [a + 1, a + w - 1], [y + 2, y + 9], [o + 1, o + deep - 1]).form(SLOPE_O, -6, 0).fine().seen(IN));
    let rows = (deep - 2) / r;
    for j in 0..rows {
        let low = y + 9 - 6 * (j * r + r / 2) / deep - 1;
        let shift = if j % 2 == 0 { 0 } else { r / 2 };
        let n = (w - 2 - shift) / r;
        let (from, to) = (a + 1 + shift, o + 1 + j * r);
        if leafy {
            b.put(Solid::new(of, [from, from + r], [low, low + r + j % 2], [to, to + r]).form(ROUND, 0, 30).fine().seen(NEAREST).row(n, r, 0));
        } else {
            b.put(Solid::new(if (j + a) % 3 == 0 { heap } else { of }, [from, from + r], [low, low + r], [to, to + r]).form(ROUND, 0, 60).fine().seen(NEAREST).row(n, r, 0));
        }
    }
    // The card with its price.
    detail(b, kind(PLASTER, WHITE), [a + w / 2 - 3, a + w / 2 + 3], [y + 8, y + 14], [o + 1, o + 2]);
}

/// The same colour a little darker: what lies under.
fn b_tone(of: Kind) -> Kind {
    let own = (of >> 8) as u8;
    let tone = own.wrapping_sub(16) % 10;
    if own < 16 || !(3..=4).contains(&tone) { of } else { of + (1 << 8) }
}

/// What can lie in a crate, and whether it is leaves.
fn fruit(n: i32) -> ((Kind, i16), bool) {
    let round = |hue, tone, r| ((kind(PLASTER, colour(hue, tone)), r), false);
    let leaf = |hue, tone, r| ((kind(LEAVES, colour(hue, tone)), r), true);
    [round(1, 4, 4), round(0, 4, 4), round(3, 4, 3), round(5, 4, 4), leaf(8, 5, 6), round(0, 5, 3), round(18, 6, 4), round(2, 4, 4), leaf(7, 3, 5), round(4, 4, 4), round(3, 2, 3), leaf(9, 6, 6)][(n.rem_euclid(12)) as usize]
}

/// Crates of fruit on a stand, one step behind another, looking to high `o`: `w` wide, its foot board `h` high.
pub fn produce(b: &mut Builder, w: i16, h: i16, steps: i16, seed: i32) -> u16 {
    b.piece(format!("produce {w} {h} {steps} {seed}"), |b| {
        let s = w / 2;
        let of = kind(WOOD, colour(1, 9));
        for j in 0..steps {
            let o = (steps - 1 - j) * 17;
            let y = h + j * 9;
            put(b, of, [-s, s], [0, y], [o, o + 18]);
            let n = (w / 24).max(1);
            for i in 0..n {
                let (kind, leafy) = fruit(seed + i32::from(i) * 5 + i32::from(j) * 7);
                crate_of(b, -s + i * (w / n), w / n - 1, y, o, kind, leafy);
            }
        }
    })
}

/// The counter with its till, sweets in front and a shelf of papers.
pub fn counter(b: &mut Builder, w: i16, front: Kind, light: Kind) -> u16 {
    b.piece(format!("counter {w} {front} {light}"), |b| {
        let s = w / 2;
        put(b, front, [-s, s], [0, 38], [4, 24]);
        put(b, kind(WOOD, colour(1, 5)), [-s - 2, s + 2], [38, 41], [0, 27]);
        let n = w / 22;
        b.put(Solid::new(light, [-s + 2, -s + w / n - 2], [6, 34], [24, 25]).fine().seen(NEAREST).row(n, w / n, 0));
        b.put(Solid::new(front, [-s + 4, -s + w / n - 4], [8, 32], [24, 25]).fine().seen(NEAREST).row(n, w / n, 0));
        // The till.
        let black = kind(STEEL, grey(12));
        put(b, black, [-s + 6, -s + 20], [41, 47], [6, 20]);
        b.put(Solid::new(black, [-s + 7, -s + 19], [47, 57], [8, 12]).form(SLOPE_O, -3, 0).fine().seen(NEAREST));
        detail(b, kind(LAMP, colour(13, 2)), [-s + 8, -s + 18], [49, 55], [7, 8]);
        // Jars of sweets.
        for i in 0..3 {
            let x = s - 30 + i * 9;
            b.put(Solid::new(kind(PLASTER, [colour(0, 4), colour(3, 4), colour(12, 3)][i as usize]), [x, x + 6], [41, 49], [15, 21]).form(ROUND, 0, 0).fine().seen(NEAREST));
            b.put(Solid::new(kind(STEEL, grey(3)), [x, x + 6], [49, 50], [15, 21]).form(ROUND, 0, 0).fine().seen(NEAREST));
        }
    })
}

/// Open cold cases, lit inside, along a wall. (No glass doors: a second pane behind a window's mirrors the sky.)
pub fn cold_case(b: &mut Builder, doors: i16, seed: i32) -> u16 {
    b.piece(format!("cold case {doors} {seed}"), |b| {
        let w = doors * 30;
        let s = w / 2;
        let steel = kind(STEEL, grey(11));
        stood(b, steel, [-s, s], [0, 88], [0, 28]);
        put(b, 0, [-s + 2, s - 2], [8, 78], [10, 28]);
        detail(b, kind(PLASTER, WHITE), [-s + 2, s - 2], [8, 78], [9, 10]);
        for i in 0..4 {
            let y = 9 + i * 17;
            put(b, kind(STEEL, grey(4)), [-s + 2, s - 2], [y - 1, y], [10, 24]);
            stock(b, [-s + 3, s - 2], y, [10, 22], 14, seed * 19 + i32::from(i));
        }
        // The posts, and a light down each.
        b.put(Solid::new(steel, [-s, -s + 2], [8, 78], [24, 28]).fine().seen(IN).row(doors, 30, 0));
        put(b, steel, [s - 2, s], [8, 78], [24, 28]);
        b.put(Solid::new(kind(LAMP, grey(0)), [-s + 2, -s + 3], [10, 76], [23, 24]).fine().seen(NEAREST).row(doors, 30, 0));
        put(b, kind(LAMP, colour(13, 1)), [-s + 2, s - 2], [80, 86], [27, 29]);
    })
}

/// Cartons in a stack.
pub fn cartons(b: &mut Builder, seed: i16) -> u16 {
    b.piece(format!("cartons {seed}"), |b| {
        let card = [kind(WOOD, colour(2, 7)), kind(WOOD, colour(2, 8)), kind(WOOD, colour(3, 7))];
        for (i, (x, y, o, w, h)) in [(-18, 0, 2, 20, 16), (3, 0, 0, 17, 20), (-15, 16, 4, 18, 14), (4, 20, 1, 14, 12), (-12, 30, 5, 13, 10)].into_iter().enumerate() {
            if i as i16 >= 3 + seed % 3 {
                break;
            }
            put(b, card[(i + seed as usize) % 3], [x, x + w], [y, y + h], [o, o + w]);
            detail(b, kind(PLASTER, colour(2, 1)), [x + w / 2 - 1, x + w / 2 + 1], [y + h / 2, y + h + 1], [o, o + w + 1]);
        }
    })
}

/// A washing machine, or a dryer two high.
pub fn washer(b: &mut Builder, two: bool) -> u16 {
    b.piece(format!("washer {two}"), |b| {
        let (white, steel, dark) = (kind(STEEL, grey(0)), kind(STEEL, grey(4)), kind(GLASS, grey(12)));
        for i in 0..1 + i16::from(two) {
            let y = i * 37;
            put(b, white, [-14, 14], [y + 1, y + 37], [1, 29]);
            b.put(Solid::new(steel, [-10, 10], [y + 6, y + 26], [29, 31]).form(PIPE_O, 0, 0).fine().seen(IN));
            b.put(Solid::new(dark, [-7, 7], [y + 9, y + 23], [29, 32]).form(PIPE_O, 0, 0).fine().seen(IN));
            detail(b, kind(PLASTER, colour(13, 4)), [-14, 14], [y + 29, y + 35], [29, 30]);
            detail(b, kind(LAMP, colour(8, 3)), [8, 10], [y + 31, y + 33], [30, 31]);
            b.put(Solid::new(steel, [-11, -7], [y + 30, y + 34], [30, 32]).form(PIPE_O, 0, 0).fine().seen(NEAREST));
        }
    })
}

pub fn bench(b: &mut Builder, w: i16) -> u16 {
    b.piece(format!("bench {w}"), |b| {
        let s = w / 2;
        b.put(Solid::new(kind(WOOD, colour(2, 5)), [-s, s], [16, 18], [0, 4]).fine().seen(IN));
        put(b, kind(WOOD, colour(2, 5)), [-s, s], [16, 18], [5, 9]);
        put(b, kind(WOOD, colour(2, 5)), [-s, s], [16, 18], [10, 14]);
        for x in [-s + 3, s - 5] {
            put(b, kind(STEEL, grey(12)), [x, x + 2], [0, 16], [1, 13]);
        }
        // A basket of washing left on it.
        put(b, kind(PLASTER, colour(13, 3)), [s - 26, s - 10], [18, 26], [1, 13]);
        detail(b, kind(PLASTER, colour(0, 1)), [s - 25, s - 11], [24, 29], [2, 12]);
        detail(b, kind(PLASTER, colour(14, 3)), [s - 22, s - 15], [28, 31], [4, 10]);
    })
}

/// A work bench with tools hung over it, and what a garage gathers.
pub fn workbench(b: &mut Builder, w: i16) -> u16 {
    b.piece(format!("workbench {w}"), |b| {
        let s = w / 2;
        let (wood, steel) = (kind(WOOD, colour(2, 8)), kind(STEEL, grey(5)));
        put(b, wood, [-s, s], [32, 36], [0, 26]);
        for x in [-s + 1, s - 5] {
            for o in [2, 20] {
                put(b, wood, [x, x + 4], [0, 32], [o, o + 4]);
            }
        }
        put(b, wood, [-s + 2, s - 2], [8, 10], [2, 24]);
        detail(b, kind(WOOD, colour(3, 7)), [-s, s], [44, 72], [0, 1]);
        for i in 0..(w / 12) {
            let x = -s + 4 + i * 12;
            let long = 8 + (i * 5) % 9;
            detail(b, steel, [x, x + 1], [68 - long, 68], [1, 2]);
            detail(b, [kind(WOOD, colour(1, 5)), kind(PLASTER, colour(0, 5))][(i % 2) as usize], [x - 1, x + 2], [64 - long, 68 - long], [1, 2]);
        }
        put(b, kind(STEEL, colour(0, 5)), [-s + 6, -s + 24], [36, 45], [6, 16]);
        for (x, hue) in [(-s + 6, colour(3, 4)), (-s + 16, colour(14, 5)), (-s + 27, grey(6))] {
            b.put(Solid::new(kind(STEEL, hue), [x, x + 8], [10, 19], [6, 14]).form(ROUND, 0, 0).fine().seen(NEAREST));
        }
    })
}

/// Tyres in a pile.
pub fn tyres(b: &mut Builder) -> u16 {
    b.piece("tyres".into(), |b| {
        for i in 0..4 {
            b.put(Solid::new(kind(PLASTER, grey(13)), [-13, 13], [i * 9, i * 9 + 8], [i % 2, 26 + i % 2]).form(ROUND, 6, 0).fine().seen(IN));
        }
    })
}

/// Espresso bar counter with chrome espresso machine, glass pastry vitrine, cups, and menu board (`HouseTrade::Cafe`).
/// Built via `Builder::thing` so every cell is `LIGHT_BUILT` and crashable by a vehicle.
pub fn espresso_bar(b: &mut Builder, w: i16, front: Kind, light: Kind) -> u16 {
    let w = w.max(64);
    b.piece(format!("espresso bar {w} {front} {light}"), |b| {
        let s = w / 2;
        let wood_top = kind(WOOD, colour(1, 5));
        let chrome = kind(STEEL, grey(2));
        let dark = kind(STEEL, grey(12));
        let cup = kind(PLASTER, WHITE);
        // Timber/tiled service counter base & overhanging hardwood bar top.
        put(b, front, [-s, s], [0, 38], [4, 24]);
        put(b, wood_top, [-s - 2, s + 2], [38, 41], [0, 27]);
        let n = (w / 20).max(2);
        let each = w / n;
        b.put(Solid::new(light, [-s + 2, -s + each - 2], [5, 34], [24, 25]).fine().seen(NEAREST).row(n, each, 0));
        // Chrome commercial espresso machine with group heads and cup warmer stack.
        let m0 = -s + 6;
        let m1 = (m0 + 26).min(0);
        put(b, chrome, [m0, m1], [41, 58], [6, 20]);
        detail(b, dark, [m0 + 2, m1 - 2], [43, 52], [19, 21]);
        detail(b, kind(LAMP, colour(0, 4)), [m0 + 3, m0 + 5], [53, 55], [20, 21]);
        b.put(Solid::new(cup, [m0 + 3, m0 + 6], [58, 62], [9, 12]).form(ROUND, 0, 0).fine().seen(NEAREST).row(((m1 - m0 - 6) / 5).max(1), 5, 0));
        // Clear glass pastry vitrine display case on the customer side of the bar.
        let p0 = (s - 30).max(m1 + 6);
        let p1 = s - 4;
        if p1 - p0 >= 14 {
            put(b, dark, [p0, p1], [41, 43], [8, 23]);
            put(b, super::fittings::PANE, [p0, p1], [43, 57], [22, 23]);
            put(b, super::fittings::PANE, [p0, p1], [56, 57], [8, 23]);
            for (i, hue) in [colour(2, 4), colour(3, 3), colour(1, 4)].into_iter().enumerate() {
                let px = p0 + 3 + i as i16 * ((p1 - p0 - 6) / 3).max(4);
                if px + 4 <= p1 {
                    b.put(Solid::new(kind(PLASTER, hue), [px, px + 4], [43, 47], [12, 18]).form(ROUND, 0, 50).fine().seen(NEAREST));
                }
            }
        }
    })
}

/// Compact café dining table with cups and two wooden café stools/chairs, centered at `(0, 0)` (`HouseTrade::Cafe`).
/// Built via `Builder::thing` (`LIGHT_BUILT`) so vehicles smash cleanly through front-window seating.
pub fn cafe_table_set(b: &mut Builder, seat_cloth: Kind) -> u16 {
    b.piece(format!("cafe table set {seat_cloth}"), |b| {
        let iron = kind(STEEL, grey(12));
        let top = kind(WOOD, colour(2, 6));
        let cup = kind(PLASTER, WHITE);
        // Cast-iron pedestal base + square/round café tabletop (`65 x 65 cm`).
        b.put(Solid::new(iron, [-7, 7], [0, 2], [-7, 7]).form(ROUND, 0, 0).fine().seen(IN));
        put(b, iron, [-2, 2], [2, 28], [-2, 2]);
        put(b, top, [-13, 13], [28, 30], [-13, 13]);
        // Coffee cups and plates on the tabletop.
        b.put(Solid::new(cup, [-8, -5], [30, 33], [-3, 0]).form(ROUND, 0, 0).fine().seen(NEAREST));
        b.put(Solid::new(cup, [5, 8], [30, 33], [1, 4]).form(ROUND, 0, 0).fine().seen(NEAREST));
        // Two flanking wooden café chairs/stools (`a = ±19`).
        for side in [-1i16, 1] {
            let cx = side * 19;
            put(b, top, [cx - 6, cx + 6], [16, 18], [-6, 6]);
            detail(b, seat_cloth, [cx - 5, cx + 5], [18, 19], [-5, 5]);
            for dx in [-5, 4] {
                for dz in [-5, 4] {
                    put(b, iron, [cx + dx, cx + dx + 1], [0, 16], [dz, dz + 1]);
                }
            }
            let back_x = if side < 0 { cx - 6 } else { cx + 5 };
            put(b, top, [back_x, back_x + 1], [18, 33], [-6, 6]);
        }
    })
}

/// Formal apartment/office lobby reception desk with brass inlay, ledger, and warm desk lamp (`HouseTrade::Lobby`).
pub fn reception_desk(b: &mut Builder, w: i16, front: Kind, trim: Kind) -> u16 {
    let w = w.max(60);
    b.piece(format!("reception desk {w} {front} {trim}"), |b| {
        let s = w / 2;
        let marble = kind(CONCRETE, colour(3, 0));
        let brass = kind(STEEL, colour(3, 4));
        put(b, front, [-s, s], [0, 38], [4, 24]);
        put(b, marble, [-s - 2, s + 2], [38, 41], [0, 26]);
        // Raised guest transaction shelf & brass reveal trim.
        put(b, marble, [-s + 6, s - 6], [41, 45], [16, 26]);
        detail(b, brass, [-s + 2, s - 2], [34, 36], [24, 25]);
        detail(b, trim, [-s + 4, s - 4], [6, 32], [24, 25]);
        // Warm banker's desk lamp & guest register book.
        put(b, brass, [s - 18, s - 14], [41, 49], [8, 12]);
        detail(b, kind(LAMP, colour(8, 3)), [s - 21, s - 11], [49, 53], [7, 13]);
        detail(b, kind(PLASTER, WHITE), [-8, 8], [45, 47], [17, 24]);
    })
}

/// Brushed-bronze/steel elevator doors with illuminated transom dial and call button panel (`HouseTrade::Lobby`).
pub fn elevator_doors(b: &mut Builder, trim: Kind, brass: Kind) -> u16 {
    b.thing(format!("elevator doors {trim} {brass}"), |b| {
        let bronze = kind(STEEL, colour(2, 7));
        let steel = kind(STEEL, grey(5));
        // Portal surround (`w = 52 q = 1.3 m`, `h = 88 q = 2.2 m`).
        put(b, trim, [-28, 28], [0, 92], [0, 4]);
        // Recessed twin bronze elevator leaves with center parting seam.
        put(b, bronze, [-22, -1], [0, 84], [2, 5]);
        put(b, bronze, [1, 22], [0, 84], [2, 5]);
        detail(b, steel, [-1, 1], [0, 84], [2, 5]);
        // Illuminated floor indicator dial over the transom & hall call button plate.
        detail(b, brass, [-12, 12], [85, 91], [4, 5]);
        detail(b, kind(LAMP, colour(3, 2)), [-6, 6], [86, 90], [5, 6]);
        detail(b, brass, [24, 27], [38, 48], [4, 5]);
        detail(b, kind(LAMP, colour(3, 1)), [25, 26], [42, 44], [5, 6]);
    })
}

/// A freestanding salon cabinet. The mirror has its own solid back even
/// when the station stands inboard of a street window.
pub fn styling_counter(b: &mut Builder) -> u16 {
    b.piece("styling counter".into(), |b| {
        let timber = kind(WOOD, colour(2, 8));
        let brass = kind(STEEL, colour(3, 4));
        put(b, timber, [-24, 24], [0, 36], [0, 16]);
        put(b, kind(STEEL, grey(1)), [-25, 25], [36, 39], [0, 19]);
        for y in [8, 19, 30] {
            detail(b, brass, [-5, 5], [y, y + 2], [16, 17]);
        }
        put(b, timber, [-19, 19], [39, 87], [0, 4]);
        put(b, brass, [-18, 18], [40, 86], [4, 6]);
        put(b, kind(GLASS, grey(1)), [-16, 16], [42, 84], [6, 9]);
        // Hair products with pump tops either side of the mirror.
        for (x, h, hue) in [(-20, 11, 8), (-14, 8, 3), (16, 10, 14)] {
            put(b, kind(PLASTER, colour(hue, 4)), [x, x + 4], [39, 39 + h], [10, 15]);
            detail(b, brass, [x + 1, x + 3], [39 + h, 42 + h], [11, 13]);
            detail(b, brass, [x, x + 3], [42 + h, 43 + h], [11, 13]);
        }
    })
}

/// A hydraulic chair looking back toward the counter at low o. The
/// footrest projects from the seat toward the mirror, the back faces the aisle.
pub fn styling_chair(b: &mut Builder, leather: Kind) -> u16 {
    b.piece(format!("styling chair {leather}"), |b| {
        let chrome = kind(STEEL, grey(4));
        b.put(Solid::new(chrome, [-13, 13], [0, 3], [-13, 13]).form(ROUND, 0, 0).fine().seen(IN));
        put(b, chrome, [-4, 4], [3, 18], [-4, 4]);
        put(b, leather, [-12, 12], [18, 23], [-12, 12]);
        put(b, leather, [-12, 12], [23, 43], [7, 13]);
        for x in [-14, 8] {
            put(b, chrome, [x, x + 6], [22, 28], [-8, 8]);
            put(b, leather, [x, x + 6], [28, 32], [-10, 9]);
        }
        put(b, chrome, [-3, 3], [8, 18], [-12, -6]);
        put(b, chrome, [-3, 3], [6, 10], [-22, -6]);
        put(b, chrome, [-10, 10], [6, 10], [-25, -19]);
    })
}

/// Two waiting seats and a check-in screen on the end cabinet, facing the room.
pub fn salon_waiting(b: &mut Builder, leather: Kind) -> u16 {
    b.piece(format!("salon waiting {leather}"), |b| {
        let wood = kind(WOOD, colour(2, 8));
        let steel = kind(STEEL, grey(12));
        put(b, wood, [-42, 14], [0, 14], [0, 23]);
        for a in [-42, -14] {
            put(b, leather, [a, a + 27], [14, 19], [0, 24]);
            put(b, leather, [a, a + 27], [19, 36], [0, 6]);
        }
        put(b, wood, [14, 42], [0, 37], [0, 23]);
        put(b, kind(STEEL, grey(1)), [13, 43], [37, 40], [0, 25]);
        put(b, steel, [25, 31], [40, 47], [10, 16]);
        put(b, steel, [19, 37], [47, 60], [8, 14]);
        detail(b, kind(LAMP, colour(13, 2)), [21, 35], [49, 58], [14, 15]);
    })
}

/// A face-out rail with one hanger every 27 q. Each neck joins a hanger
/// on the crossbar. The sleeves, hems and air below remain distinct.
pub fn clothes_rail(b: &mut Builder, outfits: i16) -> u16 {
    b.piece(format!("clothes rail {outfits}"), |b| {
        let half = ((outfits - 1) * 27 + 1) / 2 + 18;
        let iron = kind(STEEL, grey(11));
        // A 4 q bar can become diagonally disconnected on the rotated 10 cm
        // collision grid. Keep the section wider than one cell diagonal.
        for x in [-half, half - 6] {
            put(b, iron, [x, x + 6], [0, 4], [0, 22]);
            put(b, iron, [x, x + 6], [4, 74], [8, 14]);
        }
        put(b, iron, [-half, half], [68, 74], [8, 14]);
        // A lower rail behind the clothes ties the uprights together and
        // supports the longer hems within the cloth's hanging span.
        put(b, iron, [-half, half], [24, 32], [3, 10]);
        // Support the longer span under the brace, behind the hems.
        if outfits > 3 {
            put(b, iron, [-4, 4], [0, 4], [0, 22]);
            put(b, iron, [-4, 4], [4, 24], [2, 8]);
        }
        for i in 0..outfits {
            let x = i * 27 - half + 18;
            let (hue, hem) = [(14, 29), (0, 12), (3, 24)][i as usize % 3];
            let cloth = kind(PLASTER, colour(hue, 5));
            put(b, iron, [x - 3, x + 3], [63, 68], [8, 14]);
            put(b, kind(WOOD, colour(2, 6)), [x - 7, x + 7], [60, 63], [8, 14]);
            put(b, cloth, [x - 12, x + 12], [49, 60], [8, 14]);
            put(b, cloth, [x - 8, x + 8], [hem, 49], [8, 14]);
            detail(b, kind(PLASTER, WHITE), [x - 4, x + 4], [57, 60], [7, 15]);
            if hem < 20 {
                put(b, cloth, [x - 11, x + 11], [hem, hem + 15], [8, 14]);
            }
        }
    })
}

/// A wrap desk with a register, folded fabric and a clear staff side.
pub fn wrap_desk(b: &mut Builder) -> u16 {
    b.piece("wrap desk".into(), |b| {
        let oak = kind(WOOD, colour(2, 5));
        let black = kind(STEEL, grey(13));
        put(b, oak, [-34, 34], [0, 37], [2, 24]);
        put(b, kind(STEEL, grey(2)), [-36, 36], [37, 40], [0, 26]);
        put(b, black, [-25, -9], [40, 45], [4, 19]);
        put(b, black, [-24, -10], [45, 55], [11, 17]);
        detail(b, kind(LAMP, colour(13, 2)), [-23, -11], [46, 54], [10, 11]);
        for (y, hue) in [(40, 14), (44, 3), (48, 0)] {
            put(b, kind(PLASTER, colour(hue, 5)), [9, 26], [y, y + 4], [5, 20]);
        }
    })
}

/// Folded towels or clothes in open cubbies in the staff room.
pub fn linen_rack(b: &mut Builder, towels: bool) -> u16 {
    b.piece(format!("linen {towels}"), |b| {
        let timber = kind(WOOD, colour(2, 7));
        put(b, timber, [-36, 36], [0, 75], [0, 4]);
        for x in [-36, -2, 32] {
            put(b, timber, [x, x + 4], [0, 75], [4, 20]);
        }
        for y in [0, 18, 36, 54, 72] {
            put(b, timber, [-36, 36], [y, y + 3], [4, 20]);
            if y < 72 {
                for (x, hue) in [(-28, 14), (7, 0)] {
                    for i in 0..3 {
                        let tint = if towels { grey(i) } else { colour(hue, 3 + i) };
                        let base = y + 3 + i16::from(i) * 4;
                        put(b, kind(PLASTER, tint), [x, x + 21], [base, base + 4], [5, 19]);
                    }
                }
            }
        }
    })
}

/// A 90 cm worktop on base cupboards, with a stack from the rear linen rack.
pub fn folding_counter(b: &mut Builder, usage: ShopUse, width: i16) -> u16 {
    let cloth = kind(PLASTER, match usage { ShopUse::Salon => WHITE, ShopUse::Boutique => colour(14, 3) });
    b.piece(format!("folding counter {width} {cloth}"), |b| {
        let s = width / 2;
        put(b, kind(WOOD, colour(2, 7)), [2 - s, s - 2], [0, 32], [0, 24]);
        put(b, kind(STEEL, grey(2)), [-s, s], [32, 36], [0, 26]);
        put(b, cloth, [s - 24, s - 4], [36, 44], [4, 20]);
    })
}
