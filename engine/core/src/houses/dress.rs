//! How a shop is dressed for the street (#2580): what its joinery is painted, the cloth over it, and the board its name goes
//! on. One rule for every style, from a grocer under two flats to the foot of a tower, so that a street of them differs
//! shop by shop and not building by building.

use super::build::Builder;
use super::fittings::*;
use super::*;
use crate::kinds::*;

/// The least a cloth's hem hangs over the pavement: 2.2 m.
const HEADROOM: i16 = 88;
/// How high the band over the windows is, where there is room for it, and the least that takes a board.
const BAND: i16 = 22;
const LEAST_BAND: i16 = 15;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Dress {
    pub wood: Kind,
    /// Its mouldings, a shade off it, and the letters on its board.
    pub light: Kind,
    pub letters: Kind,
    pub cloth: [Kind; 2],
    /// Whether a cloth hangs over it.
    pub shade: bool,
}

const CREAM: u8 = colour(3, 0);
const GOLD: u8 = colour(3, 3);

/// Joinery, its mouldings, the letters, and the two cloths that go with them.
const OLD: &[[u8; 5]] = &[
    // Bottle green, oxblood, navy, black, teal, ochre: the enamels of a San Francisco high street.
    [colour(10, 6), colour(10, 9), GOLD, colour(0, 4), CREAM],
    [colour(0, 6), colour(0, 5), GOLD, colour(0, 5), CREAM],
    [colour(15, 6), colour(15, 9), CREAM, colour(15, 5), CREAM],
    [grey(13), grey(11), GOLD, colour(23, 5), grey(13)],
    [colour(12, 5), colour(12, 8), CREAM, colour(12, 5), CREAM],
    [colour(3, 5), colour(3, 8), CREAM, colour(1, 4), CREAM],
    [colour(11, 5), colour(11, 8), GOLD, colour(0, 4), colour(0, 4)],
    [CREAM, colour(3, 1), colour(10, 6), colour(9, 5), CREAM],
    [colour(20, 6), colour(20, 9), GOLD, colour(21, 5), CREAM],
    [colour(14, 9), colour(14, 8), CREAM, colour(14, 5), CREAM],
    [colour(8, 9), colour(8, 8), CREAM, colour(9, 5), CREAM],
    [colour(1, 6), colour(2, 8), GOLD, colour(3, 4), CREAM],
    [colour(1, 5), colour(1, 8), CREAM, colour(2, 4), CREAM],
];
/// What stands well under plain concrete and glass.
const NEW: &[[u8; 5]] = &[
    [grey(12), grey(10), CREAM, grey(12), grey(12)],
    [grey(10), grey(8), CREAM, colour(12, 5), colour(12, 5)],
    [colour(2, 6), colour(2, 8), CREAM, colour(1, 5), colour(1, 5)],
    [colour(12, 9), colour(12, 8), CREAM, colour(3, 4), colour(3, 4)],
    [grey(3), grey(5), grey(13), colour(0, 5), colour(0, 5)],
    [colour(15, 9), colour(15, 8), CREAM, colour(15, 5), colour(15, 5)],
];

impl Dress {
    /// The `unit`th shop along a building whose wall is `body`.
    pub fn of(site: &Site, unit: usize, body: Kind, asked: bool) -> Self {
        let roll = |what: u32| site.choice(700 + unit as u32 * 8 + what);
        let new = matches!(site.house_style(), HouseStyle::ModernFlat | HouseStyle::PostwarGrid | HouseStyle::DarkOffice
            | HouseStyle::PostmodernStone | HouseStyle::GlassCurtain | HouseStyle::ResidentialSlab);
        let of = if new { NEW } else { OLD };
        // Neighbours under one roof never draw the same, and none is painted like the wall it stands in.
        let first = (site.choice(700) * of.len() as f32) as usize + unit * 5;
        let hue = |c: u8| if c < 16 { None } else { Some((c - 16) / 10) };
        let wall = common::material_colour(body);
        let [wood, light, letters, cloth, other] = (0..of.len()).map(|i| of[(first + i) % of.len()])
            .find(|s| s[0] != wall && (hue(s[0]) != hue(wall) || hue(wall).is_none())).unwrap_or(of[0]);
        let striped = roll(1) < 0.45;
        let paint = |c| kind(WOOD, c);
        Self {
            wood: paint(wood), light: paint(light), letters: paint(letters),
            cloth: [kind(PLASTER, cloth), kind(PLASTER, if striped { other } else { cloth })],
            shade: asked || roll(2) < if new { 0.3 } else { 0.75 },
        }
    }

    /// Unified architectural dress for a single-tenant anchor commercial building (`ANC1`, #3232):
    /// uses the restrained dark enamel/metal palette across the entire frontage with no café striped awnings.
    pub fn anchor(site: &Site, body: Kind) -> Self {
        let first = (site.choice(700) * NEW.len() as f32) as usize;
        let hue = |c: u8| if c < 16 { None } else { Some((c - 16) / 10) };
        let wall = common::material_colour(body);
        let [wood, light, letters, cloth, _] = (0..NEW.len()).map(|i| NEW[(first + i) % NEW.len()])
            .find(|s| s[0] != wall && (hue(s[0]) != hue(wall) || hue(wall).is_none())).unwrap_or(NEW[0]);
        let paint = |c| kind(WOOD, c);
        Self {
            wood: paint(wood), light: paint(light), letters: paint(letters),
            cloth: [kind(PLASTER, cloth), kind(PLASTER, cloth)],
            shade: false,
        }
    }

    /// The house's paint with this shop's own joinery in it.
    pub fn paint(&self, p: &Paint) -> Paint {
        Paint { base: self.wood, trim: self.light, shade: self.light, shop: self.wood, shop_light: self.light, sash: self.wood, door: self.wood, gold: self.letters, cloth: self.cloth, ..*p }
    }
}

/// Where the band over a shop's windows goes: over the lintel of the highest, and under `cap`.
pub(super) fn band(head: i16, cap: i16) -> Option<[i16; 2]> {
    // (Whole cells: a cloth's fixings look for the wall in the cell under its rail.)
    let from = (head + 6 + 3) & !3;
    let to = (from + BAND).min(cap);
    (to - from >= LEAST_BAND).then_some([from, to])
}

/// The painted front that a shop's windows and doors are let into: a skin from the pavement to its band, posts at both ends
/// with a foot and a cap, and a moulding over the band. The openings are cut into it afterwards.
pub(super) fn joinery(b: &mut Builder, d: &Dress, [x0, x1]: [i16; 2], foot: i16, band: [i16; 2], posts: [bool; 2]) {
    let [y0, y1] = band;
    b.put(Solid::new(d.wood, [x0, x1], [foot, y1], [-1, INTO]).fine().seen(NEAR));
    // From a block off a front is its colour. (A skin thinner than a cell is not there.)
    b.put(Solid::new(d.wood, [x0, x1], [foot, y1], [0, WALL]).seen(FAR));
    b.put(Solid::new(d.wood, [x0, x1], [y0, y1], [-3, INTO]).fine().seen(NEAR));
    b.put(Solid::new(d.light, [x0, x1], [y0 - 1, y0 + 1], [-4, INTO]).fine().seen(NEAREST));
    for (x, there) in [(x0, posts[0]), (x1 - 8, posts[1])] {
        if !there {
            continue;
        }
        b.put(Solid::new(d.wood, [x, x + 8], [foot, y1], [-4, INTO]).fine().seen(NEAR));
        b.put(Solid::new(d.light, [x + 2, x + 6], [foot + 34, y0 - 8], [-5, -4]).fine().seen(NEAREST));
        b.put(Solid::new(d.light, [x - 1, x + 9], [y0 - 4, y0], [-6, INTO]).fine().seen(NEAR));
    }
    b.put(Solid::new(d.light, [x0 - 2, x1 + 2], [y1 - 1, y1 + 2], [-7, INTO]).fine().seen(NEAR));
    b.put(Solid::new(d.wood, [x0 - 1, x1 + 1], [y1 - 3, y1 - 1], [-5, INTO]).fine().seen(NEAREST));
}

/// The name in the middle of a band, and where a tenant's would go (`Front::board`).
pub(super) fn board(b: &mut Builder, d: &Dress, [x0, x1]: [i16; 2], [y0, y1]: [i16; 2], out: i16, name: &str, seed: u32) -> Option<[i16; 3]> {
    board_capped(b, d, [x0, x1], [y0, y1], out, name, seed, 176)
}

/// Wider anchor fascia signboard for single-tenant commercial frontages (`ANC1`, #3232).
pub(super) fn board_anchor(b: &mut Builder, d: &Dress, [x0, x1]: [i16; 2], [y0, y1]: [i16; 2], out: i16, name: &str, seed: u32) -> Option<[i16; 3]> {
    board_capped(b, d, [x0, x1], [y0, y1], out, name, seed, 240)
}

fn board_capped(b: &mut Builder, d: &Dress, [x0, x1]: [i16; 2], [y0, y1]: [i16; 2], out: i16, name: &str, seed: u32, max_wide: i16) -> Option<[i16; 3]> {
    let high = if y1 - y0 >= 21 { 16 } else { 12 };
    let room = (x1 - x0 - 16) / 4 * 4;
    if room < 36 {
        return None;
    }
    // As wide as the band lets it be, up to two and a half times its letters': whoever takes the shop has a name of its own.
    let wide = (board_width(name, high) * 5 / 2 / 4 * 4).clamp(board_width(name, high).min(room), room).min(max_wide);
    let at = [(x0 + x1) / 2, (y0 + y1 + high) / 2, out];
    name_board(b, at, [wide, high], [d.wood, d.letters, d.light], name, [false, true], seed);
    Some(at)
}

/// Whether a cloth hung from `rail` clears the heads of who walks under it, `ground` being the highest pavement there.
pub(super) fn clears(rail: i16, ground: i16) -> bool {
    rail - DROP - ground >= HEADROOM
}

/// One cloth from post to post, in lengths that meet: stripes run on from one to the next.
pub(super) fn cloth(b: &mut Builder, mut of: [Kind; 2], iron: Kind, [x0, x1]: [i16; 2], rail: i16, seed: u32) {
    let (mid, width) = ((x0 + x1) / 2, (x1 - x0) / 8 * 8);
    // Five stripes per piece of cloth. Divide the common rail in whole pairs of cells so each piece
    // has a separate line of fixings, with no gaps at the joins.
    let count = ((width + 44) / 88).max(1);
    let edge = |i| mid - width / 2 + 8 * ((i * (width / 8) + count / 2) / count);
    for i in 0..count {
        let (lo, hi) = (edge(i), edge(i + 1));
        b.at(f32::from((lo + hi) / 2), f32::from(rail), 0.0, 0, |b| awning_of(b, of, iron, hi - lo, seed ^ i as u32));
        of.swap(0, 1);
    }
}

/// What is over the door of a shop that no one in the city's directory has taken.
pub(super) fn name_for(trade: HouseTrade, roll: usize) -> &'static str {
    let of: &[&str] = match trade {
        HouseTrade::Cafe => &["CAFE", "COFFEE", "BAKERY", "BISTRO", "DINER", "TEA ROOM", "TAQUERIA", "NOODLES"],
        _ => &["DRY GOODS", "MERCHANT", "GROCERY", "MARKET", "PRODUCE", "PROVISIONS", "CORNER STORE", "FRUIT & WINE"],
    };
    of[roll % of.len()]
}
