//! What stands in the rooms of a flat. Each is told once and stood wherever a plan wants it: its back is at o = 0, its middle
//! at a = 0, and it comes out into the room to high `o`.
//!
//! A cell of one kind costs nothing in quarter cells, and floors stand on the cells' own joints. So whatever is broad and level
//! has its top and its underside at a multiple of 4, and only its edges are told fine; and what stands with its back to a wall
//! is whole cells there, for nobody sees where the two meet (`stood`).

use super::build::Builder;
use super::fittings::PANE;
use super::*;
use crate::kinds::*;

const IN: u8 = NEAR;

fn wood(tone: u8) -> Kind {
    [kind(WOOD, colour(1, 5)), kind(WOOD, colour(2, 5)), kind(WOOD, colour(1, 9)), kind(WOOD, colour(2, 8))][usize::from(tone & 3)]
}

/// What covers a chair, a bed or a floor: plaster until cloth has a kind of its own (`13 | 128`, #2591).
pub fn cloth(colour: u8) -> Kind {
    kind(PLASTER, colour)
}

/// The colours one household likes.
pub fn cloths(n: u8) -> [Kind; 3] {
    let [a, b, c] = [
        [colour(1, 9), colour(3, 1), colour(0, 5)],
        [colour(8, 9), colour(4, 1), colour(2, 5)],
        [colour(14, 9), colour(2, 1), colour(1, 3)],
        [colour(0, 9), colour(3, 0), colour(14, 5)],
        [colour(3, 8), colour(9, 7), colour(10, 6)],
        [colour(20, 9), colour(1, 1), colour(3, 3)],
    ][usize::from(n % 6)];
    [cloth(a), cloth(b), cloth(c)]
}

fn put(b: &mut Builder, kind: Kind, a: [i16; 2], y: [i16; 2], o: [i16; 2]) {
    b.put(Solid::new(kind, a, y, o).fine().seen(IN));
}

fn detail(b: &mut Builder, kind: Kind, a: [i16; 2], y: [i16; 2], o: [i16; 2]) {
    b.put(Solid::new(kind, a, y, o).fine().seen(NEAREST));
}

/// The bulk of a thing whose back is at a wall.
pub fn stood(b: &mut Builder, kind: Kind, a: [i16; 2], y: [i16; 2], o: [i16; 2]) {
    let deep = (o[0] + 4).min(o[1]);
    b.put(Solid::new(kind, a, y, [o[0], deep]).seen(IN));
    put(b, kind, a, y, [deep, o[1]]);
}

/// A throw-pillow fabric that contrasts with both the sofa upholstery and pale plaster walls
/// (`colour(3, 0)` / `colour(3, 1)` read as square cutouts through the backrest from across a room, #3224).
fn pillow_cloth(accent: Kind, fallback: Kind) -> Kind {
    let ci = (accent >> 8) as u8;
    if ci >= 16 && (ci - 16) % 10 <= 1 {
        let hue = (ci - 16) / 10;
        cloth(colour(hue, 3))
    } else if ci == WHITE {
        fallback
    } else {
        accent
    }
}

pub fn sofa(b: &mut Builder, w: i16, of: [Kind; 3]) -> u16 {
    b.piece(format!("sofa {w} {of:?}"), |b| {
        let s = w / 2;
        put(b, of[0], [-s, s], [4, 12], [1, 33]);
        put(b, of[0], [-s, s], [12, 31], [1, 9]);
        for x in [-s, s - 7] {
            put(b, of[0], [x, x + 7], [4, 23], [1, 34]);
        }
        let inner = (w - 14).max(16);
        let n = (inner / 20).max(1);
        let each = inner / n;
        b.put(Solid::new(of[0], [-s + 7, -s + 6 + each], [12, 17], [9, 34]).fine().seen(NEAREST).row(n, each, 0));
        b.put(Solid::new(of[0], [-s + 7, -s + 6 + each], [17, 34], [8, 13]).fine().seen(NEAREST).row(n, each, 0));
        // Compact plump throw pillows tucked cleanly inside the armrests without breaking the arm silhouette (#3224).
        let p1 = pillow_cloth(of[1], of[2]);
        if w >= 48 {
            for (x0, x1, kind) in [(-s + 8, -s + 17, p1), (s - 17, s - 8, of[2])] {
                detail(b, kind, [x0, x1], [17, 25], [13, 16]);
                detail(b, kind, [x0 + 1, x1 - 1], [18, 24], [16, 17]);
            }
        } else {
            detail(b, p1, [-5, 5], [17, 24], [13, 16]);
            detail(b, p1, [-4, 4], [18, 23], [16, 17]);
        }
        for x in [-s + 2, s - 4] {
            for o in [3, 30] {
                detail(b, wood(0), [x, x + 2], [0, 4], [o, o + 2]);
            }
        }
    })
}

/// A low table with what is left on it.
pub fn low_table(b: &mut Builder, w: i16, of: [Kind; 3]) -> u16 {
    b.piece(format!("low table {w} {of:?}"), |b| {
        let s = w / 2;
        put(b, wood(1), [-s, s], [13, 15], [0, 24]);
        put(b, wood(1), [-s + 2, s - 2], [4, 5], [2, 22]);
        for x in [-s, s - 2] {
            for o in [0, 22] {
                put(b, wood(1), [x, x + 2], [0, 13], [o, o + 2]);
            }
        }
        detail(b, of[2], [-s + 5, -s + 15], [15, 16], [6, 14]);
        detail(b, of[1], [-s + 6, -s + 14], [16, 17], [7, 14]);
        b.put(Solid::new(kind(PLASTER, WHITE), [4, 8], [15, 19], [9, 13]).form(ROUND, 1, 0).fine().seen(NEAREST));
        b.put(Solid::new(of[0], [-s + 4, -s + 6], [5, 9], [6, 16]).fine().seen(NEAREST).row(5, 2, 0));
    })
}

/// A rug, its near edge at o = 0. It lies in the floor's own cells, with its borders cut fine.
pub fn rug(b: &mut Builder, w: i16, d: i16, of: [Kind; 3]) -> u16 {
    b.part(format!("rug {w} {d} {of:?}"), |b| {
        let s = w / 2;
        for (i, kind) in [of[2], of[0]].into_iter().enumerate() {
            let e = i as i16 * 5;
            let (x, o) = ([-s + e, s - e], [e, d - e]);
            b.put(Solid::new(kind, x, [-4, 0], o).seen(IN));
            for edge in [[x[0], x[0] + 1], [x[1] - 1, x[1]]] {
                detail(b, kind, edge, [-4, 0], o);
            }
            for edge in [[o[0], o[0] + 1], [o[1] - 1, o[1]]] {
                detail(b, kind, x, [-4, 0], edge);
            }
        }
        let n = (w - 24) / 16;
        b.put(Solid::new(of[1], [-s + 14, -s + 18], [-1, 0], [d / 2 - 2, d / 2 + 2]).fine().seen(NEAREST).row(n, 16, 0));
    })
}

/// Rows of books, or of anything of about their size, standing on a shelf at `y`.
fn books(b: &mut Builder, a: [i16; 2], y: i16, o: [i16; 2], seed: i16) {
    let hues = [colour(0, 6), colour(14, 9), colour(3, 1), colour(8, 6), colour(1, 5), colour(2, 8), grey(11), colour(10, 9)];
    let mut x = a[0];
    let mut i = seed;
    while x + 3 < a[1] {
        let long = (5 + (i * 7) % 9).min(a[1] - x);
        let high = 7 + (i * 5) % 4;
        let gap = if i % 5 == 3 { 5 } else { 0 };
        for k in 0..3 {
            let first = x + k;
            if first >= x + long {
                break;
            }
            let of = kind(PLASTER, hues[((i * 3 + k * 5) % 8) as usize]);
            b.put(Solid::new(of, [first, first + 1], [y, y + high - k % 2], [o[0], o[1] - (i + k) % 2]).fine().seen(NEAREST).row((long - k + 2) / 3, 3, 0));
        }
        x += long + gap;
        i += 1;
    }
}

pub fn bookcase(b: &mut Builder, w: i16, h: i16, seed: i16) -> u16 {
    b.piece(format!("bookcase {w} {h} {seed}"), |b| {
        let (s, of) = (w / 2, wood(seed as u8));
        stood(b, of, [-s, s], [0, h], [0, 11]);
        let shelves = (h - 6) / 14;
        for i in 0..shelves {
            let y = 4 + i * 14;
            // (No deeper than the books: behind them it is one with its back.)
            put(b, 0, [-s + 2, s - 2], [y, y + 12], [6, 11]);
            books(b, [-s + 2, s - 2 - (seed + i) % 3 * 5], y, [6, 10], seed + i);
        }
        detail(b, of, [-s - 1, s + 1], [h, h + 2], [4, 12]);
    })
}

/// A lamp on a pole; `b.lamp` is for who stands it.
/// A lamp's shade or bulb: it glows, or is a pale one in a room where the lamps are out of an evening.
fn bulb(b: &Builder) -> Kind {
    kind(if b.out { PLASTER } else { LAMP }, colour(3, 1))
}

pub fn floor_lamp(b: &mut Builder) -> u16 {
    b.piece(format!("floor lamp {}", b.out), |b| {
        let brass = kind(STEEL, colour(3, 5));
        b.put(Solid::new(brass, [-5, 5], [0, 1], [3, 13]).form(ROUND, 0, 0).fine().seen(IN));
        put(b, brass, [0, 1], [1, 56], [8, 9]);
        b.put(Solid::new(bulb(b), [-7, 7], [50, 62], [1, 15]).form(ROUND, 0, 70).fine().seen(IN));
    })
}

pub fn chair(b: &mut Builder, of: Kind) -> u16 {
    b.piece(format!("chair {of}"), |b| {
        let w = wood(0);
        put(b, w, [-8, 8], [16, 18], [0, 16]);
        detail(b, of, [-7, 7], [18, 19], [2, 16]);
        for x in [-8, 6] {
            put(b, w, [x, x + 2], [0, 36], [0, 2]);
            put(b, w, [x, x + 2], [0, 16], [14, 16]);
        }
        put(b, w, [-8, 8], [32, 36], [0, 1]);
        b.put(Solid::new(w, [-4, -3], [18, 32], [0, 1]).fine().seen(NEAREST).row(3, 3, 0));
    })
}

/// A table `w` by `d` laid for a meal, its middle at (0, 0).
pub fn table(b: &mut Builder, w: i16, d: i16, of: [Kind; 3]) -> u16 {
    b.piece(format!("table {w} {d} {of:?}"), |b| {
        let (s, t) = (w / 2, d / 2);
        put(b, wood(0), [-s, s], [28, 30], [-t, t]);
        for x in [-s + 1, s - 4] {
            for o in [-t + 1, t - 4] {
                put(b, wood(0), [x, x + 3], [0, 27], [o, o + 3]);
            }
        }
        detail(b, of[1], [-s, s], [30, 31], [-4, 4]);
        for o in [-t + 2, t - 9] {
            b.put(Solid::new(kind(PLASTER, WHITE), [-s + 6, -s + 13], [30, 31], [o, o + 7]).form(ROUND, 0, 0).fine().seen(NEAREST).row((w - 6) / 20, 20, 0));
        }
        b.put(Solid::new(of[2], [-4, 4], [31, 35], [-4, 4]).form(ROUND, 0, 0).fine().seen(NEAREST));
        for (a, o, hue) in [(-3, -2, colour(0, 4)), (0, -3, colour(1, 4)), (-1, 1, colour(5, 4)), (1, 0, colour(0, 4))] {
            b.put(Solid::new(kind(PLASTER, hue), [a, a + 3], [34, 37], [o, o + 3]).form(ROUND, 0, 40).fine().seen(NEAREST));
        }
    })
}

/// A bed, its head at the wall.
pub fn bed(b: &mut Builder, w: i16, of: [Kind; 3]) -> u16 {
    b.piece(format!("bed {w} {of:?}"), |b| {
        let s = w / 2;
        put(b, wood(0), [-s - 1, s + 1], [0, 40], [0, 3]);
        put(b, wood(0), [-s, s], [4, 8], [3, 84]);
        put(b, wood(0), [-s - 1, s + 1], [0, 22], [82, 85]);
        put(b, kind(PLASTER, WHITE), [-s + 1, s - 1], [8, 20], [3, 81]);
        put(b, of[0], [-s, s], [8, 20], [26, 82]);
        detail(b, of[1], [-s, s], [19, 21], [26, 32]);
        put(b, of[2], [-s - 1, s + 1], [8, 20], [62, 78]);
        let each = if w > 44 { s } else { w };
        b.put(Solid::new(kind(PLASTER, WHITE), [-s + 3, -s + each - 2], [20, 25], [5, 18]).fine().seen(NEAREST).row(w / each, each, 0));
        b.put(Solid::new(of[1], [-s + 5, -s + each - 4], [21, 28], [11, 17]).fine().seen(NEAREST).row(w / each, each, 0));
    })
}

/// A small chest by the bed with a lamp on it.
pub fn nightstand(b: &mut Builder) -> u16 {
    b.piece(format!("nightstand {}", b.out), |b| {
        put(b, wood(0), [-8, 8], [2, 20], [0, 14]);
        detail(b, 0, [-6, 6], [12, 13], [13, 14]);
        detail(b, kind(STEEL, colour(3, 5)), [-1, 1], [15, 16], [14, 15]);
        b.put(Solid::new(kind(PLASTER, colour(13, 2)), [-3, 3], [20, 27], [4, 10]).form(ROUND, 0, 60).fine().seen(NEAREST));
        b.put(Solid::new(bulb(b), [-5, 5], [27, 35], [2, 12]).form(ROUND, 0, 70).fine().seen(IN));
    })
}

pub fn wardrobe(b: &mut Builder, w: i16, tone: u8) -> u16 {
    b.piece(format!("wardrobe {w} {tone}"), |b| {
        let (s, of) = (w / 2, wood(tone));
        stood(b, of, [-s, s], [0, 84], [0, 24]);
        detail(b, of, [-s - 1, s + 1], [82, 86], [4, 26]);
        let n = w / 20;
        let each = w / n;
        b.put(Solid::new(0, [-s + 1, -s + each - 1], [16, 80], [23, 24]).fine().seen(NEAREST).row(n, each, 0));
        b.put(Solid::new(of, [-s + 4, -s + each - 4], [20, 76], [23, 24]).fine().seen(NEAREST).row(n, each, 0));
        b.put(Solid::new(kind(STEEL, colour(3, 5)), [-s + each - 4, -s + each - 3], [42, 48], [24, 25]).fine().seen(NEAREST).row(n, each, 0));
        detail(b, 0, [-s + 1, s - 1], [14, 15], [23, 24]);
        // Boxes put away on top.
        detail(b, kind(WOOD, colour(2, 7)), [-s + 3, -s + 17], [86, 93], [3, 18]);
        detail(b, cloth(colour(0, 9)), [-s + 19, -s + 32], [86, 92], [5, 20]);
    })
}

pub fn desk(b: &mut Builder) -> u16 {
    b.piece("desk".into(), |b| {
        let of = wood(1);
        put(b, of, [-26, 26], [28, 30], [0, 26]);
        put(b, of, [-26, -10], [3, 28], [1, 25]);
        put(b, of, [23, 25], [0, 28], [1, 25]);
        for y in [11, 19] {
            detail(b, 0, [-25, -11], [y, y + 1], [24, 25]);
        }
        // A screen, a keyboard, papers, a jar of pens.
        let black = kind(STEEL, grey(13));
        detail(b, black, [-10, 14], [35, 50], [5, 6]);
        detail(b, kind(LAMP, colour(14, 2)), [-9, 13], [36, 49], [6, 7]);
        detail(b, black, [0, 4], [30, 36], [3, 6]);
        detail(b, black, [-7, 9], [30, 31], [14, 20]);
        detail(b, kind(PLASTER, WHITE), [-24, -14], [30, 31], [8, 20]);
        b.put(Solid::new(kind(PLASTER, colour(0, 5)), [18, 22], [30, 34], [6, 10]).form(ROUND, 0, 0).fine().seen(NEAREST));
        b.put(Solid::new(kind(PLASTER, colour(3, 4)), [19, 20], [34, 38], [7, 8]).fine().seen(NEAREST).row(2, 1, 1));
    })
}

/// A kitchen along a wall: cupboards, a sink, a cooker, tiles, cupboards over them and a fridge at its end.
pub fn kitchen(b: &mut Builder, w: i16, seed: u8) -> u16 {
    b.thing(format!("kitchen {w} {seed}"), |b| {
        let front = [kind(WOOD, colour(9, 7)), kind(WOOD, WHITE + 1), kind(WOOD, colour(3, 1)), kind(WOOD, colour(14, 9))][usize::from(seed & 3)];
        let (steel, white) = (kind(STEEL, grey(4)), kind(PLASTER, WHITE));
        let s = w / 2;
        let end = s - 28;
        stood(b, front, [-s, end], [4, 34], [0, 23]);
        stood(b, kind(STEEL, grey(12)), [-s, end], [0, 4], [0, 20]);
        stood(b, kind(WOOD, colour(1, 5)), [-s, end], [32, 36], [0, 21]);
        put(b, kind(WOOD, colour(1, 5)), [-s, end], [34, 36], [21, 25]);
        // Tiles behind, in courses.
        detail(b, white, [-s, end], [36, 56], [0, 1]);
        let n = (end + s) / 20;
        let each = (end + s) / n.max(1);
        b.put(Solid::new(0, [-s, -s + 1], [5, 33], [22, 23]).fine().seen(NEAREST).row(n, each, 0));
        detail(b, 0, [-s, end], [26, 27], [22, 23]);
        b.put(Solid::new(steel, [-s + each / 2 - 3, -s + each / 2 + 3], [23, 24], [23, 24]).fine().seen(NEAREST).row(n, each, 0));
        b.put(Solid::new(steel, [-s + each / 2 - 3, -s + each / 2 + 3], [29, 30], [23, 24]).fine().seen(NEAREST).row(n, each, 0));
        // The sink under its tap.
        let sink = -s + each + 2;
        detail(b, steel, [sink, sink + 18], [30, 36], [5, 21]);
        detail(b, 0, [sink + 1, sink + 17], [31, 36], [6, 20]);
        detail(b, steel, [sink + 8, sink + 9], [36, 44], [3, 4]);
        detail(b, steel, [sink + 8, sink + 9], [43, 44], [3, 11]);
        // The cooker, its rings and a pan.
        let cook = end - each - 4;
        stood(b, kind(STEEL, grey(1)), [cook, cook + 22], [0, 36], [0, 25]);
        detail(b, kind(GLASS, grey(13)), [cook + 3, cook + 19], [10, 24], [25, 26]);
        detail(b, steel, [cook + 3, cook + 19], [26, 27], [25, 27]);
        b.put(Solid::new(kind(STEEL, grey(13)), [cook + 3, cook + 9], [36, 37], [4, 10]).form(ROUND, 0, 0).fine().seen(NEAREST).row(2, 10, 0));
        b.put(Solid::new(kind(STEEL, grey(13)), [cook + 3, cook + 9], [36, 37], [14, 20]).form(ROUND, 0, 0).fine().seen(NEAREST).row(2, 10, 0));
        b.put(Solid::new(kind(STEEL, colour(0, 5)), [cook + 2, cook + 10], [37, 42], [13, 21]).form(ROUND, 0, 0).fine().seen(NEAREST));
        // Things on the worktop.
        b.put(Solid::new(kind(PLASTER, colour(3, 1)), [-s + 3, -s + 7], [36, 43], [4, 8]).form(ROUND, 0, 0).fine().seen(NEAREST).row(3, 5, -1));
        // Cupboards over it, a hood over the cooker.
        for (from, to) in [(-s, cook - 1), (cook + 23, end)] {
            if to - from >= 12 {
                stood(b, front, [from, to], [56, 80], [0, 13]);
                let n = ((to - from) / 18).max(1);
                b.put(Solid::new(0, [from, from + 1], [57, 79], [12, 13]).fine().seen(NEAREST).row(n, (to - from) / n, 0));
            }
        }
        put(b, steel, [cook, cook + 22], [58, 62], [0, 18]);
        put(b, steel, [cook + 7, cook + 15], [62, 84], [0, 10]);
        // The fridge, with notes on its door.
        stood(b, kind(STEEL, grey(1)), [end + 1, s], [0, 72], [1, 27]);
        detail(b, 0, [end + 1, s], [48, 49], [26, 27]);
        detail(b, steel, [end + 3, end + 4], [30, 46], [27, 28]);
        detail(b, steel, [end + 3, end + 4], [51, 62], [27, 28]);
        for (a, y, hue) in [(12, 38, colour(3, 1)), (18, 34, colour(0, 2)), (13, 56, colour(13, 1))] {
            detail(b, kind(PLASTER, hue), [end + a, end + a + 5], [y, y + 6], [27, 28]);
        }
    })
}

/// Bath, basin with its glass, and closet along one wall, 100 wide.
pub fn bathroom(b: &mut Builder, tiles: Kind) -> u16 {
    b.thing(format!("bathroom {tiles}"), |b| {
        let (white, steel) = (kind(PLASTER, WHITE), kind(STEEL, grey(4)));
        detail(b, tiles, [-50, 50], [0, 48], [0, 1]);
        put(b, white, [-50, -22], [0, 22], [1, 60]);
        put(b, 0, [-47, -25], [6, 22], [4, 57]);
        detail(b, steel, [-37, -35], [22, 30], [2, 4]);
        detail(b, cloth(colour(13, 1)), [-22, -21], [10, 80], [2, 26]);
        // The basin on its foot.
        put(b, white, [-12, 10], [28, 34], [1, 18]);
        put(b, 0, [-9, 7], [30, 34], [4, 16]);
        put(b, white, [-3, 1], [0, 28], [3, 9]);
        detail(b, steel, [-2, 0], [34, 39], [2, 3]);
        detail(b, kind(GLASS, grey(1)), [-10, 8], [46, 72], [1, 2]);
        detail(b, kind(LAMP, colour(3, 0)), [-8, 6], [74, 77], [1, 4]);
        // The closet.
        put(b, white, [22, 40], [0, 16], [8, 28]);
        detail(b, 0, [25, 37], [10, 16], [12, 26]);
        put(b, white, [22, 40], [14, 34], [1, 8]);
        detail(b, cloth(colour(13, 2)), [-48, -24], [0, 1], [64, 84]);
    })
}

/// A picture in its frame, hung with its middle at the height of the eyes.
pub fn picture(b: &mut Builder, w: i16, h: i16, n: u8) -> u16 {
    b.piece(format!("picture {w} {h} {n}"), |b| {
        let (s, y) = (w / 2, 62 - h / 2);
        let [sky, land, thing] = [
            [colour(13, 1), colour(8, 9), colour(0, 5)],
            [colour(3, 0), colour(1, 3), colour(14, 5)],
            [colour(1, 1), colour(2, 5), colour(8, 6)],
            [colour(14, 9), colour(14, 5), colour(3, 1)],
        ][usize::from(n & 3)];
        put(b, wood(n), [-s, s], [y, y + h], [0, 2]);
        detail(b, kind(PLASTER, sky), [-s + 2, s - 2], [y + 2, y + h - 2], [1, 2]);
        detail(b, kind(PLASTER, land), [-s + 2, s - 2], [y + 2, y + 2 + h / 3], [1, 2]);
        detail(b, kind(PLASTER, thing), [-s / 3, s / 4], [y + h / 4, y + h * 2 / 3], [1, 2]);
    })
}

/// A lamp hung from the ceiling at y = 0.
pub fn pendant(b: &mut Builder, drop: i16, w: i16, shade: Kind) -> u16 {
    b.piece(format!("pendant {drop} {w} {shade} {}", b.out), |b| {
        let s = w / 2;
        detail(b, kind(STEEL, grey(13)), [0, 1], [-drop, 0], [0, 1]);
        b.put(Solid::new(shade, [-s, s], [-drop - s, -drop], [-s, s]).form(ROUND, 0, 30).fine().seen(IN));
        b.put(Solid::new(bulb(b), [-s + 1, s - 1], [-drop - s - 1, -drop - s + 1], [-s + 1, s - 1]).form(ROUND, 0, 0).fine().seen(IN));
    })
}

/// A leafy plant in a pot, `r` to each side and `h` high: a cloud of small leaves, no two of its branches alike.
pub fn plant(b: &mut Builder, r: i16, h: i16, seed: i32) -> u16 {
    b.piece(format!("plant {r} {h} {seed}"), |b| {
        let pot = (r * 2 / 3).max(3);
        let of = [kind(BRICK, colour(1, 5)), kind(PLASTER, grey(1)), kind(PLASTER, colour(13, 9))][(seed & 3).min(2) as usize];
        let rise = (h / 4).max(5);
        b.put(Solid::new(of, [-pot, pot], [0, rise], [-pot, pot]).form(ROUND, 0, 0).fine().seen(IN));
        b.put(Solid::new(of, [-pot - 1, pot + 1], [rise - 2, rise], [-pot - 1, pot + 1]).form(ROUND, 0, 0).fine().seen(NEAREST));
        let greens = [colour(7, 6), colour(8, 5), colour(7, 5), colour(6, 9), colour(9, 6)];
        for i in 0..(10 + h / 5) {
            let roll = |k: i32| (crate::hash::hash(seed * 31 + i32::from(i), k, 7) & 255) as f32 / 255.0;
            let up = roll(1);
            let wide = f32::from(r) * (0.35 + 0.65 * (up * std::f32::consts::PI).sin());
            let turn = roll(2) * std::f32::consts::TAU;
            let (a, o) = ((turn.cos() * wide * roll(3).sqrt()) as i16, (turn.sin() * wide * roll(3).sqrt()) as i16);
            let y = rise - 1 + (up * f32::from(h - rise - 3)) as i16;
            let (long, thick) = (2 + (roll(4) * 4.0) as i16, 1 + (roll(5) * 2.5) as i16);
            let (da, d_o) = if i % 2 == 0 { (long, 2) } else { (2, long) };
            b.put(Solid::new(kind(LEAVES, greens[(i % 5) as usize]), [a - da, a + da], [y, y + thick + 1], [o - d_o, o + d_o]).form(ROUND, 0, 50).fine().seen(if i % 3 == 0 { IN } else { NEAREST }));
        }
        detail(b, kind(WOOD, colour(1, 9)), [0, 1], [rise, h - 4], [0, 1]);
    })
}

/// A mirror over a small table by the door.
pub fn hall_table(b: &mut Builder) -> u16 {
    b.piece("hall table".into(), |b| {
        put(b, wood(0), [-14, 14], [28, 30], [0, 10]);
        for x in [-13, 11] {
            put(b, wood(0), [x, x + 2], [0, 28], [6, 8]);
        }
        detail(b, kind(STEEL, colour(3, 5)), [-11, 11], [44, 74], [0, 1]);
        detail(b, kind(GLASS, grey(1)), [-9, 9], [46, 72], [0, 2]);
        b.put(Solid::new(kind(PLASTER, colour(14, 5)), [-9, -4], [30, 38], [2, 7]).form(ROUND, 0, 0).fine().seen(NEAREST));
        detail(b, PANE, [6, 10], [30, 33], [3, 7]);
    })
}
