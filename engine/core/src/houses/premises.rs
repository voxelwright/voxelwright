//! What stands behind the glass at the foot of a building planned by its outline (`general.rs`): a shop for each front that
//! is let, and the hall inside the door (#2580). A few of the things of `goods.rs` and `furniture.rs` each, so that no front
//! looks into the dark.

use super::build::Builder;
use super::dress::Dress;
use super::fittings::*;
use super::furniture::*;
use super::goods::*;
use super::rooms::{Room, Side};
use super::*;
use crate::kinds::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Fit {
    Grocer,
    Cafe,
    Clothes,
    Books,
    Salon,
    Gallery,
}

impl Fit {
    /// Its trade as the record says it, or one of all that a street has where that is no more than "a tenant".
    pub fn of(trade: HouseTrade, roll: f32) -> Self {
        let of: &[Self] = match trade {
            HouseTrade::Cafe => &[Self::Cafe, Self::Cafe, Self::Grocer],
            HouseTrade::Grocery => &[Self::Grocer, Self::Clothes, Self::Books, Self::Salon, Self::Grocer],
            _ => &[Self::Cafe, Self::Clothes, Self::Gallery, Self::Cafe, Self::Books, Self::Grocer, Self::Salon],
        };
        of[((roll * of.len() as f32) as usize).min(of.len() - 1)]
    }

    pub fn name(self, roll: usize) -> &'static str {
        let of: &[&str] = match self {
            Self::Grocer => &["MARKET", "PRODUCE", "PROVISIONS", "PHARMACY"],
            Self::Cafe => &["CAFE", "COFFEE", "BAKERY", "BISTRO", "DELI", "NOODLES"],
            Self::Clothes => &["TAILOR", "BOUTIQUE", "SHIRTS", "OUTFITTER"],
            Self::Books => &["BOOKS", "STATIONER", "RECORDS", "MAPS & PRINTS"],
            Self::Salon => &["SALON", "BARBER", "HAIR"],
            Self::Gallery => &["GALLERY", "TRAVEL", "OPTICIAN", "BANK"],
        };
        of[roll % of.len()]
    }
}

/// The way in from a shop's door, clear of what stands in its window.
const AISLE: i16 = 52;
/// The least room, from its glass to its back wall, that is gone into.
pub(super) const LEAST: i16 = 60;

const WALLS: [u8; 6] = [colour(3, 0), colour(2, 0), colour(12, 0), colour(1, 0), colour(3, 7), grey(1)];

/// What the walls of a shop are painted.
pub(super) fn wall_of(seed: i32) -> Kind {
    kind(PLASTER, WALLS[(seed & 0xFFFF) as usize % WALLS.len()])
}

/// A shop between `a`, from `o[0]` behind its glass to `o[1]`, or no more than its window where the corner of the building
/// leaves it no room (`o` is then shallow). `door` is the middle of its door, where the shop has one of its own, and
/// `open` are those of its sides that are glass: nothing stands against them.
#[expect(clippy::too_many_arguments)]
pub(super) fn shop(b: &mut Builder, d: &Dress, fit: Fit, a: [i16; 2], o: [i16; 2], [y, high]: [i16; 2], door: Option<i16>, open: [bool; 2], seed: i32) {
    let [a0, a1] = a;
    let wide = a1 - a0;
    let (wood, steel) = (kind(WOOD, colour(2, 7)), kind(STEEL, colour(3, 0)));
    let wall = wall_of(seed);
    let deep = o[1] - o[0];
    let r = Room { a, o, y, high };
    let whole = deep >= LEAST;
    if whole {
        // Its back wall and the two beside it, as thick as a pane is seen through at the next level.
        b.put(Solid::new(wall, a, [y, y + high], [o[1], o[1] + PARTITION]).seen(NEAR));
        for (x, _) in [a0, a1 - 4].into_iter().zip(open).filter(|(_, open)| !open) {
            b.put(Solid::new(wall, [x, x + 4], [y, y + high], [o[0] + 10, o[1]]).seen(NEAR));
        }
        // Boards, tiles or carpet: not the hall's stone.
        let floor = match fit {
            Fit::Grocer => kind(CONCRETE, colour(3, 7)),
            Fit::Salon => kind(CONCRETE, grey(3)),
            Fit::Gallery => kind(PLASTER, grey(7)),
            _ => kind(WOOD, colour(2, 8)),
        };
        b.put(Solid::new(floor, a, [y - 4, y], [o[0], o[1]]).seen(NEAR));
    }
    let (left, mid, right) = (a0 + wide / 4, (a0 + a1) / 2, a1 - wide / 4);
    // The middle of the window, or of the longer part of it beside a door.
    let away = door.map_or(mid, |at| if at > mid { (a0 + at - AISLE / 2) / 2 } else { (a1 + at + AISLE / 2) / 2 });
    // What stands in the window, no wider than `half` to each side: not in the way of the door.
    let window = |b: &mut Builder, part: u16, x: i16, o_: i16, turn: u8, half: i16| {
        if deep < 90 || door.is_some_and(|at| (at - x).abs() < half + AISLE / 2) {
            return;
        }
        b.stand(part, f32::from(x), f32::from(y), f32::from(o[0] + o_), turn, false);
    };
    let shelf_h = (high - 24).clamp(48, 84);
    // The back wall, clear of the way in from another side that is glass.
    let (b0, b1) = (a0 + if open[0] { AISLE } else { 0 }, a1 - if open[1] { AISLE } else { 0 });
    let (along, back) = (((b1 - b0 - 16) / 8 * 8).max(40), (b0 + b1) / 2);
    let roomy = deep >= 120;
    if !whole {
        // No more than the window: its goods on shelves with a wall at their back.
        b.put(Solid::new(wall, a, [y, y + high], [o[1], o[1] + PARTITION]).seen(NEAR));
        let stock = shelves(b, along.min(168), shelf_h, wood, 7 + (seed & 7));
        return r.set(b, Side::Back, mid, 0, stock);
    }
    // A corner shop's other window, and the middle of a big floor, by what it sells.
    let long = ((deep - 130) / 8 * 8).clamp(40, 96);
    let shown = |b: &mut Builder| match fit {
        Fit::Grocer => (produce(b, long, 18, 2, 6 + (seed & 3)), 40),
        Fit::Cafe => (cafe_table_set(b, d.cloth[0]), 36),
        Fit::Clothes => (clothes_rail(b, (long / 27).clamp(2, 4)), 26),
        Fit::Books | Fit::Gallery => (low_table(b, long.min(64), cloths(seed as u8)), 34),
        Fit::Salon => (plant(b, 10, 48, seed & 7), 24),
    };
    for (x, turn, _) in [(a0, 2, open[0]), (a1, 6, open[1])].into_iter().filter(|(_, _, open)| *open) {
        let (part, out) = shown(b);
        let x = if x == a0 { a0 + out } else { a1 - out };
        b.stand(part, f32::from(x), f32::from(y), f32::from(r.mid().1 + 24), turn, false);
    }
    if wide >= 190 && deep >= 190 && !matches!(fit, Fit::Grocer | Fit::Cafe) {
        let (part, _) = shown(b);
        b.stand(part, f32::from(mid), f32::from(y), f32::from(r.mid().1 + 6), 0, false);
    }
    match fit {
        Fit::Grocer => {
            // Beside the door as long as they can be: to either side of it, or of the middle.
            let from = door.unwrap_or(mid);
            for [lo, hi] in [[a0 + 8, from - AISLE / 2], [from + AISLE / 2, a1 - 8]] {
                let long = (hi - lo - 4).min(112) / 8 * 8;
                if long >= 40 {
                    let stand_ = produce(b, long, 18, 2, 5 + (seed & 3));
                    window(b, stand_, (lo + hi) / 2, 40, 4, long / 2);
                }
            }
            let stock = shelves(b, along.min(168), shelf_h, steel, 7 + (seed & 7));
            r.set(b, Side::Back, back, 0, stock);
            if wide >= 150 && deep >= 200 {
                let island = gondola(b, (deep - 130).clamp(48, 112), steel, 11 + (seed & 3));
                b.stand(island, f32::from(mid), f32::from(y), f32::from(r.mid().1 + 14), 2, false);
            }
            if roomy && open != [true; 2] {
                let till = counter(b, 72, d.wood, d.light);
                r.set(b, if open[1] { Side::Left } else { Side::Right }, r.mid().1 + 10, 8, till);
            }
        }
        Fit::Cafe => {
            let set = cafe_table_set(b, d.cloth[0]);
            for x in [left, right] {
                window(b, set, x, 34, 0, 26);
            }
            if roomy {
                let bar = espresso_bar(b, (b1 - b0 - 60).clamp(64, 136), d.wood, d.light);
                r.set(b, Side::Back, back, 34, bar);
            }
            let menu = shelves(b, (b1 - b0 - 60).clamp(48, 136) / 8 * 8, shelf_h, wood, 23 + (seed & 3));
            r.set(b, Side::Back, back, 0, menu);
            if deep >= 180 {
                b.stand(set, f32::from(mid), f32::from(y), f32::from(o[0] + 96), 0, false);
            }
            let palm = plant(b, 9, 44, seed & 7);
            window(b, palm, a0 + 20, 20, 0, 14);
        }
        Fit::Clothes => {
            let rail = clothes_rail(b, ((wide / 2 - 40) / 27).clamp(2, 4));
            for x in [left, right] {
                window(b, rail, x, 26, 4, ((wide / 2 - 40) / 27).clamp(2, 4) * 14);
            }
            if roomy {
                let desk = wrap_desk(b);
                r.set(b, Side::Back, back, 40, desk);
            }
            let rack = linen_rack(b, false);
            for x in if b1 - b0 >= 180 { vec![back - 44, back + 44] } else { vec![back] } {
                r.set(b, Side::Back, x, 0, rack);
            }
            if deep >= 190 && open != [true; 2] {
                r.set(b, if open[0] { Side::Right } else { Side::Left }, r.mid().1, 6, rail);
            }
        }
        Fit::Books => {
            let table = low_table(b, (wide / 3).clamp(36, 64), cloths(seed as u8));
            window(b, table, away, 36, 0, 32);
            let case = bookcase(b, 44, shelf_h.min(80), (seed & 7) as i16);
            let n = (b1 - b0 - 12) / 46;
            for i in 0..n {
                r.set(b, Side::Back, back - (n - 1) * 23 + i * 46, 0, case);
            }
            for i in 0..((deep - 50) / 46).min(4) {
                for (side, _) in [Side::Left, Side::Right].into_iter().zip(open).filter(|(_, open)| !open) {
                    r.set(b, side, o[1] - 24 - i * 46, 4, case);
                }
            }
        }
        Fit::Salon => {
            let leather = d.cloth[0];
            let waiting = salon_waiting(b, leather);
            window(b, waiting, away, 34, 4, 40);
            let (station, chair) = (styling_counter(b), styling_chair(b, leather));
            let n = ((b1 - b0 - 20) / 64).clamp(1, 4);
            for i in 0..n {
                let x = back - (n - 1) * 32 + i * 64;
                r.set(b, Side::Back, x, 0, station);
                if roomy {
                    r.set(b, Side::Back, x, 50, chair);
                }
            }
        }
        Fit::Gallery => {
            let palm = plant(b, 10, 48, seed & 7);
            for x in [a0 + 24, a1 - 24] {
                window(b, palm, x, 24, 0, 16);
            }
            if roomy {
                let desk = reception_desk(b, (wide / 2).clamp(60, 104), d.wood, d.light);
                r.set(b, Side::Back, back, 60, desk);
            }
            let part = (b1 - b0) / 4;
            for (i, x) in [b0 + part, b1 - part].into_iter().enumerate() {
                let art = picture(b, 44, 32, (seed as u8 & 7) + i as u8);
                r.set(b, Side::Back, x, 0, art);
            }
            if roomy && open != [true; 2] {
                let seat = sofa(b, 60, cloths(seed as u8));
                r.set(b, if open[0] { Side::Right } else { Side::Left }, r.mid().1, 4, seat);
            }
        }
    }
}

/// The hall inside the door, `a` wide: a desk before the lifts, seats, and something green.
pub(super) fn lobby(b: &mut Builder, d: &Dress, a: [i16; 2], o: [i16; 2], y: i16, seed: i32) {
    let r = Room { a, o, y, high: 100 };
    let (mid, wide) = ((a[0] + a[1]) / 2, a[1] - a[0]);
    let lift = elevator_doors(b, kind(CONCRETE, colour(3, 0)), kind(STEEL, colour(3, 4)));
    let n = ((wide - 8) / 66).clamp(1, 6);
    for i in 0..n {
        r.set(b, Side::Back, mid - (n - 1) * 33 + i * 66, 0, lift);
    }
    let desk = reception_desk(b, 100.min(wide - 40).max(60), d.wood, d.light);
    r.set(b, Side::Back, mid, 84, desk);
    let palm = plant(b, 12, 56, seed & 7);
    for x in [a[0] + 22, a[1] - 22] {
        b.stand(palm, f32::from(x), f32::from(y), f32::from(o[0] + 60), 0, false);
    }
    if wide >= 180 {
        let seat = sofa(b, 64, cloths(seed as u8));
        r.set(b, Side::Left, o[0] + 130, 8, seat);
        r.set(b, Side::Right, o[0] + 130, 8, seat);
    }
}
