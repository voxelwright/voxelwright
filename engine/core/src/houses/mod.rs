//! Whole buildings made from rules (#2580): inside and out, from one small record.
//!
//! A city's survey knows an outline and a height. A *whole* building is told by a record of a few dozen bytes instead
//! (`HSE1`, record.rs): its real lot, how the pavement climbs along it, its style, its use and a seed. The style is a rule
//! (edwardian.rs): proportions, how windows and bays follow one another, the rooms, the stairs, the shop, the roof. So the
//! houses of one street differ as their lots and slopes do, and are plainly by the same builder.
//!
//! What a rule makes is a [`House`]: *parts* (a window, a shelf: a few plain solids, each told once) and *places* (where a
//! part stands, and how it is turned). Nothing of it is a stored cell. A house stands in the world as a landmark does
//! (`landmarks::LandmarkPack::house`): the core asks it a column at a time at whatever cell size it draws, and every solid
//! says in which sizes it is drawn. Rooms are open in the two finest and solid from there on.
//!
//! Lengths are quarter cells, 2.5 cm: about an inch, which is what a carpenter's window is measured in. A house's own frame
//! runs `a` along its front, `y` up from its foot and `o` back from the front line; what is `o < 0` hangs over the pavement.

pub mod build;
mod brick_commercial;
pub mod choices;
mod common;
mod dress;
mod edwardian;
mod fittings;
mod form;
mod furniture;
mod gable;
mod general;
mod garage_front;
mod goods;
mod heads;
mod lettering;
mod modern_flat;
mod premises;
pub mod record;
mod rooms;
pub(crate) mod store;
mod stucco_apartment;
mod towers;
pub mod tuning;
mod victorian_flat;
mod yards;

pub use choices::HouseChoices;
pub(crate) use modern_flat::fits_measured_gable;
pub(crate) use form::FarWall;
pub(crate) use general::LINES;
pub(crate) use heads::{HEAD_WORDS, HeadSort};
pub use form::{Corner, Form, Look, Ring, Use, Volume, decode_prefix as decode_forms, encode as encode_forms};
pub use record::{
    BayExtra, BayOverride, Cladding, EntryStyle, GroundPattern, HouseExtras, HouseStyle, HouseTrade, RoofExtra, RoofOverride, SideGround, Site,
    WindowExtra, WindowOverride,
};
pub use tuning::HouseTuning;

use crate::fittings::{self as registry, Fitting, PlacedFitting};
use crate::tree::Kind;

/// Explicit fit-outs for the three shops of a divided brick corner, in site order.
/// Supplied directly or by a separate HSU1 rules section.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShopUse {
    Salon,
    Boutique,
}

impl ShopUse {
    /// A room keeps its colour when the corner is mirrored.
    fn hue(self, index: usize) -> u8 {
        match self {
            Self::Salon => [0, 10, 15][index],
            Self::Boutique => 14,
        }
    }
}

/// Quarter cells in a metre.
pub const Q: f32 = 40.0;

/// Upright box. (`p` is unused.)
pub const BOX: u8 = 0;
/// Its top climbs by `p[0]` from its low `a` to its high one (or `o`); `p[1]` thick, or down to its foot where that is 0.
pub const SLOPE_A: u8 = 1;
pub const SLOPE_O: u8 = 2;
/// An upright round in its plan box, `p[0]` thick (0: solid), its top drawn in to `p[1]` hundredths of its foot (0: straight).
pub const ROUND: u8 = 3;
/// A round lying along `a`, or `o`.
pub const PIPE_A: u8 = 4;
pub const PIPE_O: u8 = 5;
/// A box whose two corners at low `o` are cut at 45 degrees, `p[0]` along each side: a slanted bay.
pub const CANT: u8 = 6;
/// An eight-sided prism in its plan box: its top's half width `p[0]` (0: straight), `p[1]` thick (0: solid).
pub const OCT: u8 = 7;
/// A box with a round head `p[0]` high.
pub const ARCH: u8 = 8;
/// A half-ellipse projecting toward low `o` from `hi.o`, `p[0]` thick (0: solid). Used for curved bow bay windows.
pub const BOW: u8 = 9;
/// What lies inside ring `p[0]` of the house (`Ring`): all of it where `p[1]` is 0, a band that wide along its edge, or what
/// is left inside such a band where it is less than 0. A wall, a floor or a deck of any outline, in one solid.
pub const WITHIN: u8 = 10;
/// The same ring under a roof that climbs from its edge by `p[1]` hundredths, no higher than its box.
pub const HIP: u8 = 11;

/// Which cell sizes a solid is drawn in: bit k is cells of `1 << k`.
pub const NEAREST: u8 = 1;
pub const NEAR: u8 = 0b11;
pub const FAR: u8 = 0b11100;
pub const ALL: u8 = 0b11111;
/// Told in quarter cells, not whole ones.
pub const FINE: u8 = 1 << 7;
/// Goods, furniture, joinery: boards, tins and air, whose cells are nowhere near as full as a wall's. A car breaks it by what
/// it takes and weighs, however much of it there is (`bodies/breach.rs`).
pub const LIGHT_BUILT: u8 = 1 << 6;
/// A pane of a room that is lit of an evening or is not: each of a row, on each floor, by its own number.
pub const ROOMLIT: u8 = 1 << 5;

/// Bit 5 in `Part::fine_bits` / `Place::fine_bits`: part contains at least one non-ring `GLASS` solid.
const PART_HAS_GLASS: u8 = 1 << 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Solid {
    /// 0 cuts what was there.
    pub kind: Kind,
    pub form: u8,
    pub flags: u8,
    pub lo: [i16; 3],
    pub hi: [i16; 3],
    pub p: [i16; 2],
    /// How many there are, each `step[0]` further along `a` and `step[1]` higher.
    pub count: i16,
    pub step: [i16; 2],
}

impl Solid {
    /// The heights it holds over a place in its part's frame.
    #[inline]
    fn rows(&self, a: f32, o: f32) -> Option<(f32, f32)> {
        self.nth(a, o).map(|(lo, hi, _)| (lo, hi))
    }

    /// The same, and which of its row that is.
    #[inline]
    fn nth(&self, mut a: f32, o: f32) -> Option<(f32, f32, i32)> {
        let [a0, y0, o0] = self.lo.map(f32::from);
        let [a1, y1, o1] = self.hi.map(f32::from);
        if o < o0 || o >= o1 || a < a0 {
            return None;
        }
        let mut up = 0.0;
        let mut n = 0;
        if self.count > 1 {
            let step = f32::from(self.step[0]);
            let i = ((a - a0) / step).floor().min(f32::from(self.count - 1));
            n = i as i32;
            a -= i * step;
            up = i * f32::from(self.step[1]);
        }
        if a >= a1 {
            return None;
        }
        if self.form == BOX {
            return (y0 < y1).then_some((y0 + up, y1 + up, n));
        }
        let [p, q] = self.p.map(f32::from);
        let (lo, hi) = match self.form {
            SLOPE_A | SLOPE_O => {
                let t = if self.form == SLOPE_A { (a - a0) / (a1 - a0) } else { (o - o0) / (o1 - o0) };
                let top = y1 + p * t;
                (if q > 0.0 { top - q } else { y0 }, top)
            }
            ROUND => {
                let (half_a, half_o) = ((a1 - a0) * 0.5, (o1 - o0) * 0.5);
                let (da, d_o) = (a - a0 - half_a, o - o0 - half_o);
                let r = (da / half_a).hypot(d_o / half_o);
                if r > 1.0 || p > 0.0 && r < 1.0 - p / half_a.min(half_o) {
                    return None;
                }
                let top = q * 0.01;
                (y0, if q > 0.0 && r > top { y0 + (y1 - y0) * (1.0 - r) / (1.0 - top) } else { y1 })
            }
            PIPE_A | PIPE_O => {
                let (half_a, half_o) = ((a1 - a0) * 0.5, (o1 - o0) * 0.5);
                let off = if self.form == PIPE_A { (o - o0 - half_o) / half_o } else { (a - a0 - half_a) / half_a };
                let (mid, high) = ((y0 + y1) * 0.5, (y1 - y0) * 0.5 * (1.0 - off * off).max(0.0).sqrt());
                (mid - high, mid + high)
            }
            CANT => {
                if (a - a0).min(a1 - a) + (o - o0) < p {
                    return None;
                }
                (y0, y1)
            }
            OCT => {
                let (half_a, half_o) = ((a1 - a0) * 0.5, (o1 - o0) * 0.5);
                let (da, d_o) = ((a - a0 - half_a).abs(), (o - o0 - half_o).abs());
                let r = da.max(d_o).max((da + d_o) * std::f32::consts::FRAC_1_SQRT_2);
                if r > half_a || q > 0.0 && r < half_a - q {
                    return None;
                }
                (y0, if p > 0.0 && r > p { y0 + (y1 - y0) * (half_a - r) / (half_a - p) } else { y1 })
            }
            ARCH => {
                let half_a = (a1 - a0) * 0.5;
                let x = (a - a0 - half_a) / half_a;
                (y0, y1 - p + p * (1.0 - x * x).max(0.0).sqrt())
            }
            BOW => {
                let half_a = (a1 - a0) * 0.5;
                let da = a - a0 - half_a;
                let span_o = (o1 - o0).max(1.0);
                let r = (da / half_a).hypot((o1 - o) / span_o);
                if r > 1.0 || (p > 0.0 && r < 1.0 - p / half_a.min(span_o)) {
                    return None;
                }
                (y0, y1)
            }
            _ => (y0, y1),
        };
        (lo < hi).then_some((lo + up, hi + up, n))
    }

    /// `rows` of a solid that takes its plan from a ring, `deep` inside its edge.
    #[inline]
    fn ringed(&self, deep: f32) -> Option<(f32, f32)> {
        let [y0, y1, p] = [self.lo[1], self.hi[1], self.p[1]].map(f32::from);
        if deep <= 0.0 {
            return None;
        }
        if self.form == HIP {
            return Some((y0, (y0 + deep * p * 0.01).min(y1)));
        }
        (p == 0.0 || if p > 0.0 { deep < p } else { deep >= -p }).then_some((y0, y1))
    }

    /// What it is in whole cells of 10 cm, which is what bodies meet: a pane thinner than that is as thick as one, or it
    /// stood in every sixth cell and was open between them. (The quarter cells take off again what is too much.)
    #[inline]
    fn whole(&self) -> Self {
        let mut wide = *self;
        if self.flags & FINE != 0 && crate::kinds::material(self.kind) == crate::kinds::GLASS {
            for i in [0, 2] {
                let more = (4 - (self.hi[i] - self.lo[i])).max(0);
                wide.lo[i] -= more / 2;
                wide.hi[i] += more - more / 2;
            }
        }
        wide
    }

    /// From where to where it reaches, all of a row of it.
    fn reach(&self) -> ([i32; 3], [i32; 3]) {
        let (mut lo, mut hi) = (self.lo.map(i32::from), self.hi.map(i32::from));
        if matches!(self.form, SLOPE_A | SLOPE_O) {
            let [climb, thick] = self.p.map(i32::from);
            let ends = [hi[1], hi[1] + climb];
            if thick > 0 {
                lo[1] = ends[0].min(ends[1]) - thick;
            }
            hi[1] = ends[0].max(ends[1]);
        }
        let more = i32::from(self.count.max(1) - 1);
        hi[0] += more * i32::from(self.step[0]);
        let climb = more * i32::from(self.step[1]);
        (lo[1], hi[1]) = (lo[1] + climb.min(0), hi[1] + climb.max(0));
        (lo, hi)
    }
}

/// Some solids told once and stood wherever a [`Place`] says.
#[derive(Clone, Copy, Debug, Default)]
pub struct Part {
    first: u32,
    count: u32,
    /// Of `count`, those up to `near` are seen from near by and those from `far` on in cells of 40 cm and up.
    near: u32,
    far: u32,
    /// The cell sizes any of it is drawn in, and whether any is `FINE`.
    flags: u8,
    /// Cell-size bits (0..5) where at least one `FINE` solid in this part is drawn, plus `PART_HAS_GLASS` (bit 5).
    fine_bits: u8,
    /// Whether it is a piece of furniture (`Builder::piece`).
    piece: bool,
    /// The box round all of it but what is ringed, in its own frame: most columns a slanted wall's box holds are not at it.
    lo: [i16; 3],
    hi: [i16; 3],
}

impl Part {
    /// Its solids that may be seen in the cells of a level.
    #[inline]
    fn told<'a>(&self, solids: &'a [Solid], bit: u8) -> &'a [Solid] {
        let some = if bit & NEAR != 0 { self.first..self.first + self.near.min(self.count) } else { self.first + self.far..self.first + self.count };
        solids.get(some.start as usize..some.end as usize).unwrap_or(&[])
    }
}

/// Parts of a quarter cell that a place is kept to: turned by 45 degrees, few things stand on whole ones.
const PLACED: f32 = 8.0;

#[derive(Clone, Copy, Debug)]
pub struct Place {
    at: [i32; 3],
    /// What it reaches in the house's frame, quarter cells.
    lo: [i16; 3],
    hi: [i16; 3],
    part: u16,
    /// Which of the house's own ways its `a` runs, counted from 1, or 0 for an eighth of a turn.
    way: u16,
    /// How many of it stand one over the other, each `rise` quarter cells higher: a floor of a building of many.
    up: u16,
    rise: i16,
    /// Eighths of a turn, and bit 3 where it is mirrored along `a`.
    turn: u8,
    /// Copy of `Part::flags` so per-level filtering skips places without touching `House::parts`.
    flags: u8,
    /// Copy of `Part::fine_bits`.
    fine_bits: u8,
}

/// A piece of furniture in a house (`Builder::piece`): which of its places, and which of those that stand one over the other.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Piece {
    place: u16,
    floor: u16,
}

/// A 10 cm cell that something of a piece is drawn in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PieceCell {
    /// Cells over the house's foot.
    pub up: i32,
    /// What most of the piece is there.
    pub kind: Kind,
    /// How much of the cell the piece fills.
    pub share: f32,
    /// Whether a body meets the cell, and meets it for the piece.
    pub stands: bool,
    /// Whether anything else of the house is drawn in it too.
    pub shared: bool,
}

const EIGHTHS: [[f32; 2]; 8] = {
    const D: f32 = std::f32::consts::FRAC_1_SQRT_2;
    [[1.0, 0.0], [D, D], [0.0, 1.0], [-D, D], [-1.0, 0.0], [-D, -D], [0.0, -1.0], [D, -D]]
};

impl Place {
    /// Which way its `a` runs in the house's frame, but for the mirroring.
    #[inline]
    fn along(&self, ways: &[[f32; 2]]) -> [f32; 2] {
        match self.way {
            0 => EIGHTHS[usize::from(self.turn & 7)],
            n => ways.get(usize::from(n) - 1).copied().unwrap_or(EIGHTHS[0]),
        }
    }

    #[inline]
    fn local(&self, ways: &[[f32; 2]], a: f32, o: f32) -> (f32, f32) {
        let [c, s] = self.along(ways);
        let (da, d_o) = (a - self.at[0] as f32 / PLACED, o - self.at[2] as f32 / PLACED);
        let la = da * c + d_o * s;
        (if self.turn & 8 != 0 { -la } else { la }, d_o * c - da * s)
    }
}

/// One upright face of a wall, for the page to draw flat (`bay::wall_planes`): from and to in plan, facing to the left of
/// that way (`n`), and its heights.
#[derive(Clone, Copy, Debug)]
pub struct Face {
    pub from: [f32; 2],
    pub to: [f32; 2],
    pub n: [f32; 2],
    pub y: [f32; 2],
    /// Whether it looks into a room.
    pub indoors: bool,
}

/// A shop front at the pavement, that whoever the city's directory has there can take.
#[derive(Clone, Copy, Debug)]
pub struct Front {
    /// From post to post in the line of its glass.
    pub glass: Face,
    /// Where the board with its name hangs, the middle of its top line (a `Sort::Fascia` of `fittings`).
    pub board: Option<[f32; 3]>,
}

/// Where a house's quarter cells lie in rows of their own: the grid they were told in, and the box it holds for. The page
/// draws their upright faces on it (`page/house-surface.ts`), for in the world's grid each is a flight of 2.5 cm steps.
#[derive(Clone, Copy, Debug)]
pub struct Lattice {
    pub at: [f32; 2],
    /// Eighths of a turn from the house's own frame.
    pub turn: u8,
    /// And that way itself.
    pub way: [f32; 2],
    /// How far along its two ways it holds, and between which heights.
    pub a: [i16; 2],
    pub o: [i16; 2],
    pub y: [i16; 2],
}

/// A lamp of a room or over a door: where it hangs, how warm it is, 0 (white) to 1, over a half in a home; and whether it is
/// out of an evening, because nobody is in that room.
#[derive(Clone, Copy, Debug)]
pub struct Lamp {
    pub at: [f32; 3],
    pub warm: f32,
    pub out: bool,
    /// Of a hall behind shop fronts: higher and brighter than a room's.
    pub hall: bool,
}

/// How a wall's paint or brick has worn: some of a kind's cells are another, `chance` in 256 each.
#[derive(Clone, Copy, Debug)]
pub struct Skin {
    pub of: Kind,
    pub to: [Kind; 3],
    pub chance: [u8; 3],
}

/// Ground a house lays inside its lot: from and to in plan, and the height of its top.
#[derive(Clone, Copy, Debug)]
pub struct Dig {
    pub lo: [i16; 2],
    pub hi: [i16; 2],
    pub y: i16,
}

/// Plan tiles the places are looked up by, in quarter cells: 80 cm.
const TILE: i32 = 32;

/// An emitted vehicle threshold, in house quarter cells. Its inward side
/// is to the left of the tangent, including for a mirrored house.
#[derive(Clone, Copy, Debug)]
pub(crate) struct GarageSill {
    pub at: [f32; 3],
    pub along: [f32; 2],
    pub width: i16,
}

#[derive(Clone, Debug, Default)]
pub struct House {
    solids: Vec<Solid>,
    parts: Vec<Part>,
    places: Vec<Place>,
    /// Outlines its solids are cut from, and the ways its walls run that are no eighth of a turn.
    rings: Vec<Ring>,
    ways: Vec<[f32; 2]>,
    /// The ring it stands on, where its lot is no rectangle.
    outline: Option<u16>,
    /// By whom a room is lit of an evening.
    seed: u32,
    /// What its panes are coated with by day: a swatch of the palette, or 0 for clear glass.
    pub glass: u8,
    /// The same of panes that no room is lit behind: there is board at their backs.
    pub board: u8,
    /// The paint of its clapboards, a colour of the walls; `NO_BOARDS` where it is clad in something else, 0 untold. Any
    /// other painted wood is trim, which is planed smooth: no boards are drawn on a sill, a cornice or a shop's post.
    pub boards: u8,
    /// From this height over its foot up, quarter cells. The panes of a shop and a lobby are clear.
    pub glass_from: i16,
    /// Whether its shops are let to whoever the city's directory has there (`Site::let_out`).
    pub let_out: bool,
    /// Union of `Part::fine_bits` across all placed parts (bits 0..5 = levels with `FINE` solids, bit 5 = has glass).
    fine_bits: u8,
    /// Its shop fronts at the pavement, each from post to post in the line of its glass, for the names over them.
    pub fronts: Vec<Front>,
    /// Which places stand over each tile, in painting order: `held[starts[i]..starts[i + 1]]`.
    from: [i32; 2],
    wide: i32,
    starts: Vec<u32>,
    held: Vec<u16>,
    lo: [i32; 3],
    hi: [i32; 3],
    /// The surveyed outline it stands in for (`Site::key`).
    pub key: u64,
    /// Collision-free fitting registry key (`key` for single-wing buildings, salted per wing for multi-wing lots).
    pub fitting_key: u64,
    /// Its lot's sides, which its neighbours keep to as well.
    pub lot_lines: Option<Vec<record::LotLine>>,
    /// Where `(a, o) = (0, 0)` is in its landmark's metres.
    pub origin: [f32; 2],
    /// The lot, and how far out over the street the house has cleared what was surveyed there.
    pub lot: [i16; 2],
    pub clears: [i16; 4],
    /// Street-edge ground knots (cm over `foot`) and street bitmask (excluding sibling wing seams) used to cap
    /// raw DEM embankment mounds inside recessed street aprons without ever raising lower sidewalks.
    pub apron_ground: [[i16; record::KNOTS]; 4],
    pub apron_streets: u8,
    pub(crate) garage_sills: Vec<GarageSill>,
    pub digs: Vec<Dig>,
    pub faces: Vec<Face>,
    pub lamps: Vec<Lamp>,
    /// What hangs on its walls and is no cell: awnings and the names of shops, in its own frame (`crate::fittings`).
    pub fittings: Vec<Fitting>,
    /// Those that are turned from its own frame by an odd eighth: the slanted sides of its bays.
    pub lattices: Vec<Lattice>,
    pub skins: Vec<Skin>,
}

impl House {
    /// Sorts the places into tiles using two-pass CSR counting (zero per-tile heap allocations). Called once, when all is placed.
    fn settle(&mut self) {
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        let mut fine_bits = 0u8;
        for p in &self.places {
            fine_bits |= p.fine_bits;
            for i in 0..3 {
                lo[i] = lo[i].min(i32::from(p.lo[i]));
                hi[i] = hi[i].max(i32::from(p.hi[i]));
            }
        }
        self.fine_bits = fine_bits;
        if self.places.is_empty() {
            (lo, hi) = ([0; 3], [0; 3]);
        }
        (self.lo, self.hi) = (lo, hi);
        self.from = [lo[0].div_euclid(TILE), lo[2].div_euclid(TILE)];
        self.wide = hi[0].div_euclid(TILE) + 1 - self.from[0];
        let deep = hi[2].div_euclid(TILE) + 1 - self.from[1];
        let n_tiles = (self.wide * deep) as usize;
        let mut counts = vec![0u32; n_tiles];
        for p in &self.places {
            self.tiles(p, deep, |tile| counts[tile] += 1);
        }
        self.starts.clear();
        self.starts.reserve_exact(n_tiles + 1);
        let mut cursor = 0u32;
        for &c in &counts {
            self.starts.push(cursor);
            cursor += c;
        }
        self.starts.push(cursor);
        let mut held = vec![0u16; cursor as usize];
        // Reuse `counts` as per-tile write cursors initialized from `starts`.
        counts.copy_from_slice(&self.starts[..n_tiles]);
        for (i, p) in self.places.iter().enumerate() {
            self.tiles(p, deep, |tile| {
                held[counts[tile] as usize] = i as u16;
                counts[tile] += 1;
            });
        }
        self.held = held;
        self.solids.shrink_to_fit();
        self.parts.shrink_to_fit();
        self.places.shrink_to_fit();
        self.faces.shrink_to_fit();
        self.rings.shrink_to_fit();
        self.ways.shrink_to_fit();
    }

    /// The tiles of the plan a place stands over. One that is turned stands over few of those in the box round it: a wall
    /// 40 m long at a slant was looked at from every tile between its ends, and the lists were half of what a tower weighs.
    fn tiles(&self, p: &Place, deep: i32, mut take: impl FnMut(usize)) {
        let span = |lo: i16, hi: i16, from: i32, wide: i32| {
            (i32::from(lo).div_euclid(TILE) - from).max(0)..=((i32::from(hi) - 1).div_euclid(TILE) - from).min(wide - 1)
        };
        let skewed = p.way != 0 || p.turn & 1 != 0;
        let part = self.parts[usize::from(p.part)];
        let [c, s] = p.along(&self.ways);
        // (Half a tile from its middle to its side, along the place's own axes, and a cell for what is rounded.)
        let half = TILE as f32 * 0.5 * (c.abs() + s.abs()) + 1.0;
        for z in span(p.lo[2], p.hi[2], self.from[1], deep) {
            for x in span(p.lo[0], p.hi[0], self.from[0], self.wide) {
                if skewed {
                    let mid = |i: i32, from: i32| ((i + from) * TILE + TILE / 2) as f32;
                    let (a, o) = p.local(&self.ways, mid(x, self.from[0]), mid(z, self.from[1]));
                    let off = |v: f32, i: usize| v + half < f32::from(part.lo[i]) || v - half > f32::from(part.hi[i]);
                    if off(a, 0) || off(o, 2) {
                        continue;
                    }
                }
                take((z * self.wide + x) as usize);
            }
        }
    }

    /// How far inside its own outline a place is, quarter cells: less than 0 outside. None where its lot is a rectangle.
    #[inline]
    fn deep(&self, a: f32, o: f32) -> Option<f32> {
        self.outline.and_then(|i| self.rings.get(usize::from(i))).map(|r| r.deep(a, o))
    }

    #[inline]
    fn over(&self, a: f32, o: f32) -> &[u16] {
        let (x, z) = ((a.floor() as i32).div_euclid(TILE) - self.from[0], (o.floor() as i32).div_euclid(TILE) - self.from[1]);
        if x < 0 || z < 0 || x >= self.wide {
            return &[];
        }
        let i = (z * self.wide + x) as usize;
        match (self.starts.get(i), self.starts.get(i + 1)) {
            (Some(&from), Some(&to)) => self.held.get(from as usize..to as usize).unwrap_or(&[]),
            _ => &[],
        }
    }

    /// Every solid that holds something over (a, o) between the heights `y`, in painting order: its kind, its flags and its
    /// lower and upper side. Returns `(ring_id, ring_deep)` for the last evaluated ring so callers can reuse `in_lot`.
    fn each(&self, some: &[u16], (a, o): (f32, f32), y: [f32; 2], bit: u8, whole: bool, mut take: impl FnMut(Kind, u8, f32, f32)) -> (u16, f32) {
        let mut ring = (u16::MAX, 0.0f32);
        for &i in some {
            let Some(place) = self.places.get(usize::from(i)) else { continue };
            if place.flags & bit == 0
                || a < f32::from(place.lo[0]) || a >= f32::from(place.hi[0]) || o < f32::from(place.lo[2]) || o >= f32::from(place.hi[2])
                || y[1] < f32::from(place.lo[1]) || y[0] > f32::from(place.hi[1])
            {
                continue;
            }
            let Some(part) = self.parts.get(usize::from(place.part)) else { continue };
            let (la, lo) = place.local(&self.ways, a, o);
            if la < f32::from(part.lo[0]) || la >= f32::from(part.hi[0]) || lo < f32::from(part.lo[2]) || lo >= f32::from(part.hi[2]) {
                continue;
            }
            let foot = place.at[1] as f32 / PLACED;
            // Which of those that stand one over the other come between the heights.
            let rise = f32::from(place.rise);
            let floors = if place.up > 1 {
                let from = ((y[0] - foot - f32::from(part.hi[1])) / rise).floor().max(0.0) as i32;
                let to = ((y[1] - foot - f32::from(part.lo[1])) / rise).ceil().min(f32::from(place.up) - 1.0) as i32;
                from..to + 1
            } else {
                0..1
            };
            let solids = part.told(&self.solids, bit);
            for floor in floors {
                let foot = foot + floor as f32 * rise;
                for solid in solids {
                    if solid.flags & bit == 0 {
                        continue;
                    }
                    if solid.form >= WITHIN {
                        let id = solid.p[0] as u16;
                        if ring.0 != id {
                            ring = (id, self.rings.get(usize::from(id)).map_or(-1.0, |r| r.deep(a, o)));
                        }
                        if let Some((from, to)) = solid.ringed(ring.1) {
                            take(solid.kind, solid.flags, from + foot, to + foot);
                        }
                    } else if solid.flags & ROOMLIT != 0 {
                        let res = if whole && solid.flags & FINE != 0 && crate::kinds::material(solid.kind) == crate::kinds::GLASS {
                            solid.whole().nth(la, lo)
                        } else {
                            solid.nth(la, lo)
                        };
                        if let Some((from, to, n)) = res {
                            take(self.lit(solid.kind, i, n, floor), solid.flags, from + foot, to + foot);
                        }
                    } else {
                        let res = if whole && solid.flags & FINE != 0 && crate::kinds::material(solid.kind) == crate::kinds::GLASS {
                            solid.whole().rows(la, lo)
                        } else {
                            solid.rows(la, lo)
                        };
                        if let Some((from, to)) = res {
                            take(solid.kind, solid.flags, from + foot, to + foot);
                        }
                    }
                }
            }
        }
        ring
    }

    /// A pane's own light: the codes past `kind` say how warm its room is of an evening (`bay::detail::window_glass`).
    #[inline]
    fn lit(&self, kind: Kind, place: u16, n: i32, floor: i32) -> Kind {
        let roll = crate::hash::hash3(n, floor, i32::from(place), self.seed ^ 0x517C_C1B7);
        // A tenant has a floor or a run of it: whole stretches are at work or have gone home.
        let run = crate::hash::hash3(n / 6, floor, 77, self.seed) % 100;
        if roll % 100 >= if run < 22 { 74 } else { 13 } {
            return kind;
        }
        kind + (match (roll >> 8) % 100 { 0..28 => 1, 28..62 => 2, 62..82 => 3, 82..94 => 4, _ => 5 } << 8)
    }

    /// Its fittings as they hang in the world, with the house stood as `site` says.
    pub fn hung(&self, site: &Site) -> impl Iterator<Item = PlacedFitting> {
        let turn = f64::from(site.turn) * 1e-6;
        let (s, c) = turn.sin_cos();
        // (A fitting's own yaw runs against the site's turn, which is from east to south.)
        let yaw = registry::radians_to_yaw16(-turn as f32);
        let fkey = if self.fitting_key != 0 { self.fitting_key } else { site.key };
        self.fittings.iter().zip(0..).filter_map(move |(f, n)| {
            let [a, y, o] = f.at.map(|v| f64::from(v) * 0.25);
            let [x, z] = site.corner.map(|v| f64::from(v) * 0.1);
            let at = registry::cells_to_pos32([x + a * c - o * s, f64::from(site.foot) + y, z + a * s + o * c])?;
            Some(PlacedFitting::from_fitting(fkey, n, f, at, yaw))
        })
    }

    /// Where a place in the landmark's metres is in the house's own frame.
    #[inline]
    pub fn at(&self, u: f32, w: f32) -> (f32, f32) {
        ((u - self.origin[0]) * Q, (w - self.origin[1]) * Q)
    }

    /// Returns the tight `[a_lo, a_hi, o_lo, o_hi]` box of all `FINE` places at `bit` overlapping the sector box,
    /// or `None` when no `FINE` place overlaps it.
    pub fn fine_bounds_in_box(&self, a: [f32; 2], y: [f32; 2], o: [f32; 2], bit: u8) -> Option<[f32; 4]> {
        if self.fine_bits & bit == 0
            || (self.hi[1] as f32) < y[0] || (self.lo[1] as f32) > y[1]
            || (self.hi[0] as f32) < a[0] || (self.lo[0] as f32) > a[1]
            || (self.hi[2] as f32) < o[0] || (self.lo[2] as f32) > o[1]
        {
            return None;
        }
        let mut b = [f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY];
        let mut any = false;
        for p in &self.places {
            if p.fine_bits & bit != 0
                && f32::from(p.hi[0]) >= a[0] && f32::from(p.lo[0]) <= a[1]
                && f32::from(p.hi[2]) >= o[0] && f32::from(p.lo[2]) <= o[1]
                && f32::from(p.hi[1]) >= y[0] && f32::from(p.lo[1]) <= y[1]
            {
                b[0] = b[0].min(f32::from(p.lo[0]));
                b[1] = b[1].max(f32::from(p.hi[0]));
                b[2] = b[2].min(f32::from(p.lo[2]));
                b[3] = b[3].max(f32::from(p.hi[2]));
                any = true;
            }
        }
        any.then_some(b)
    }

    /// Same as `column`, using a pre-filtered sector place list when available (`Some(list)`), and returning `in_lot(u, w)`
    /// while reusing any outline `Ring::deep` already evaluated during `each`.
    pub fn column_with_places(
        &self,
        places: Option<&[u16]>,
        (u, w): (f32, f32),
        mid: f32,
        s: f32,
        bit: u8,
        rows: std::ops::Range<usize>,
        out: &mut [Kind; 64],
    ) -> bool {
        let (a, o) = self.at(u, w);
        let (mid, s) = (mid * Q, s * Q);
        let span = [mid + (rows.start as f32 - 1.0) * s, mid + (rows.end as f32 + 1.0) * s];
        let mut ring = (u16::MAX, 0.0f32);
        if span[1] >= self.lo[1] as f32 && span[0] <= self.hi[1] as f32 {
            let some = match places {
                Some(list) => list,
                None => self.over(a, o),
            };
            if !some.is_empty() {
                let mut any_written = false;
                ring = self.each(some, (a, o), span, bit, bit == NEAREST, |kind, _, lo, hi| {
                    let (from, to) = (row(lo, mid, s).max(rows.start as i32), row(hi, mid, s).min(rows.end.min(64) as i32));
                    if from < to && let Some(cells) = out.get_mut(from as usize..to as usize) {
                        cells.fill(kind);
                        any_written = true;
                    }
                });
                if any_written && bit & NEAR != 0 && !self.skins.is_empty() {
                    for i in rows {
                        if let Some(k) = out.get_mut(i).filter(|k| **k != 0) {
                            *k = self.worn(*k, a, mid + i as f32 * s, o);
                        }
                    }
                }
            }
        }
        if let Some(oi) = self.outline {
            if ring.0 == oi {
                return ring.1 >= 0.0;
            }
            return self.rings.get(usize::from(oi)).is_some_and(|r| r.deep(a, o) >= 0.0);
        }
        a >= 0.0 && o >= 0.0 && a < f32::from(self.lot[0]) && o < f32::from(self.lot[1])
    }

    /// Collects places active at `bit` overlapping the house-frame box (quarter cells) in painting order.
    /// Returns `Some(true)` if all matching places fit within `cap` (with `out` populated), or `None` when callers
    /// should fall back to per-column tile lookup `over(a, o)`.
    pub fn collect_sector_places(&self, a: [f32; 2], y: [f32; 2], o: [f32; 2], bit: u8, cap: usize, out: &mut Vec<u16>) -> Option<bool> {
        out.clear();
        if (self.hi[1] as f32) < y[0] || (self.lo[1] as f32) > y[1]
            || (self.hi[0] as f32) < a[0] || (self.lo[0] as f32) > a[1]
            || (self.hi[2] as f32) < o[0] || (self.lo[2] as f32) > o[1]
        {
            return Some(true);
        }
        for (i, p) in self.places.iter().enumerate() {
            if p.flags & bit == 0
                || f32::from(p.hi[0]) < a[0] || f32::from(p.lo[0]) > a[1]
                || f32::from(p.hi[2]) < o[0] || f32::from(p.lo[2]) > o[1]
                || f32::from(p.hi[1]) < y[0] || f32::from(p.lo[1]) > y[1]
            {
                continue;
            }
            if out.len() >= cap {
                out.clear();
                return None;
            }
            out.push(i as u16);
        }
        Some(true)
    }

    /// What it makes of the cells `rows` of a column, `mid` the middle of cell 0 over its foot in metres, `s` their size.
    pub fn column(&self, (u, w): (f32, f32), mid: f32, s: f32, rows: std::ops::Range<usize>, out: &mut [Kind; 64]) {
        self.column_with_places(None, (u, w), mid, s, level(s * Q), rows, out);
    }

    /// What of a 10 cm cell is light built, or 0: its middle is `mid` over the foot, in metres.
    pub fn light_built(&self, (u, w): (f32, f32), mid: f32) -> Kind {
        let (a, o) = self.at(u, w);
        let (mid, s) = (mid * Q, 0.1 * Q);
        let mut made = (0, 0);
        self.each(self.over(a, o), (a, o), [mid - s, mid + s], NEAREST, true, |kind, flags, lo, hi| {
            if row(lo, mid, s) <= 0 && row(hi, mid, s) > 0 {
                made = (kind, flags);
            }
        });
        if made.1 & LIGHT_BUILT != 0 { made.0 } else { 0 }
    }

    /// The piece of furniture that a place is, at the height `y` (quarter cells), if it is one.
    fn piece_of(&self, i: u16, y: f32) -> Option<Piece> {
        let place = self.places.get(usize::from(i))?;
        let part = self.parts.get(usize::from(place.part)).filter(|p| p.piece && place.flags & NEAREST != 0)?;
        let over = y - place.at[1] as f32 / PLACED - f32::from(part.lo[1]);
        let floor = if place.up > 1 { (over / f32::from(place.rise)).floor().clamp(0.0, f32::from(place.up) - 1.0) } else { 0.0 };
        Some(Piece { place: i, floor: floor as u16 })
    }

    /// The place a 10 cm cell stands by, or none where it is air to a body: the last that has its middle, `mid` quarter cells up.
    fn stands_by(&self, (a, o): (f32, f32), mid: f32) -> Option<u16> {
        self.over(a, o).iter().copied().filter(|i| {
            let mut has = false;
            self.each(std::slice::from_ref(i), (a, o), [mid - 4.0, mid + 4.0], NEAREST, true, |_, _, lo, hi| has |= row(lo, mid, 4.0) <= 0 && row(hi, mid, 4.0) > 0);
            has
        }).last()
    }

    /// The piece of furniture a 10 cm cell stands by. `mid`: its middle over the foot, in metres.
    pub fn piece_at(&self, (u, w): (f32, f32), mid: f32) -> Option<Piece> {
        self.stands_by(self.at(u, w), mid * Q).and_then(|i| self.piece_of(i, mid * Q))
    }

    /// The pieces that anything is drawn of in a 10 cm column between two heights (cells over the foot): a table's top is
    /// thinner than a cell, and may stand in none.
    pub fn pieces_in(&self, (u, w): (f32, f32), axis: [f32; 2], y: [i32; 2], out: &mut Vec<Piece>) {
        let y = y.map(|v| v as f32 * 4.0);
        for (a, o) in self.quarter_columns((u, w), axis) {
            for &i in self.over(a, o) {
                if self.places.get(usize::from(i)).and_then(|p| self.parts.get(usize::from(p.part))).is_none_or(|p| !p.piece) {
                    continue;
                }
                self.each(&[i], (a, o), y, NEAREST, false, |_, _, lo, hi| {
                    let (lo, hi) = (lo.max(y[0]), hi.min(y[1]));
                    if let Some(piece) = self.piece_of(i, (lo + hi) * 0.5).filter(|p| lo < hi && !out.contains(p)) {
                        out.push(piece);
                    }
                });
            }
        }
    }

    /// The middles of the 4 x 4 columns of quarter cells in a 10 cm column, in the house's frame.
    fn quarter_columns(&self, (u, w): (f32, f32), [c, n]: [f32; 2]) -> [(f32, f32); 16] {
        let (a, o) = self.at(u, w);
        std::array::from_fn(|i| {
            let (x, z) = ((i % 4) as f32 - 1.5, (i / 4) as f32 - 1.5);
            (a + x * c + z * n, o + z * c - x * n)
        })
    }

    /// The box of a piece over the ground, low and high `u`, `w` in metres.
    pub fn piece_plan(&self, piece: Piece) -> Option<[f32; 4]> {
        let p = self.places.get(usize::from(piece.place))?;
        let m = |v: i16, k: usize| f32::from(v) / Q + self.origin[k];
        Some([m(p.lo[0], 0), m(p.lo[2], 1), m(p.hi[0], 0), m(p.hi[2], 1)])
    }

    /// What a piece has in a 10 cm column: every cell with a quarter cell of it, whether or not that is air to a body.
    pub fn piece_column(&self, piece: Piece, (u, w): (f32, f32), axis: [f32; 2], out: &mut Vec<PieceCell>) {
        let Some(place) = self.places.get(usize::from(piece.place)) else { return };
        let Some(part) = self.parts.get(usize::from(place.part)) else { return };
        let (a, o) = self.at(u, w);
        if a < f32::from(place.lo[0]) - 4.0 || a > f32::from(place.hi[0]) + 4.0 || o < f32::from(place.lo[2]) - 4.0 || o > f32::from(place.hi[2]) + 4.0 {
            return;
        }
        let foot = place.at[1] as f32 / PLACED + f32::from(piece.floor) * f32::from(place.rise);
        let low = ((foot + f32::from(part.lo[1])) / 4.0).floor() as i32;
        let n = (((foot + f32::from(part.hi[1])) / 4.0).ceil() as i32 - low).clamp(0, 256) as usize;
        let y = [low as f32 * 4.0, (low as f32 + n as f32) * 4.0];
        // The quarter rows that a solid takes, from the lowest of these cells up.
        let rows = |lo: f32, hi: f32| {
            let at = |v: f32| (v - y[0] - 0.5).ceil().clamp(0.0, n as f32 * 4.0) as usize;
            at(lo)..at(hi)
        };
        let columns = self.quarter_columns((u, w), axis);
        let (mut made, mut any) = (vec![[0 as Kind; 64]; n], false);
        for (k, &(a, o)) in columns.iter().enumerate() {
            self.each(&[piece.place], (a, o), y, NEAREST, false, |kind, _, lo, hi| rows(lo, hi).for_each(|r| {
                made[r / 4][k * 4 + r % 4] = kind;
                any = true;
            }));
        }
        // (Most columns round a piece have nothing of it, and what else is in them is not asked.)
        if !any {
            return;
        }
        // The place each of these cells stands by (`stands_by`), and whether anything else is drawn in it.
        let (mut by, mut others) = (vec![None; n], vec![false; n]);
        for &i in self.over(a, o) {
            self.each(&[i], (a, o), y, NEAREST, true, |_, _, lo, hi| {
                for (r, by) in by.iter_mut().enumerate() {
                    let mid = y[0] + r as f32 * 4.0 + 2.0;
                    if row(lo, mid, 4.0) <= 0 && row(hi, mid, 4.0) > 0 {
                        *by = Some(i);
                    }
                }
            });
        }
        for (a, o) in columns {
            for &i in self.over(a, o).iter().filter(|&&i| i != piece.place) {
                self.each(&[i], (a, o), y, NEAREST, false, |_, _, lo, hi| rows(lo, hi).for_each(|r| others[r / 4] = true));
            }
        }
        for (i, made) in made.iter().enumerate() {
            // What most of it is: a seat of boards with a cloth on it is of boards.
            let most = made.iter().filter(|&&k| k != 0).max_by_key(|&&k| (made.iter().filter(|&&other| other == k).count(), k));
            let Some(&kind) = most else { continue };
            out.push(PieceCell { up: low + i as i32, kind, share: made.iter().filter(|&&k| k != 0).count() as f32 / 64.0, stands: by[i] == Some(piece.place), shared: others[i] });
        }
    }

    /// The pieces of furniture it has: the middle of each one's box and how large it is, quarter cells of its own frame.
    #[cfg(test)]
    pub fn furniture(&self) -> Vec<([f32; 3], [i16; 3])> {
        let whole = |p: &&Place| self.parts[usize::from(p.part)].piece;
        self.places.iter().filter(whole).map(|p| ([0, 1, 2].map(|k| f32::from(p.lo[k] + p.hi[k]) * 0.5), [0, 1, 2].map(|k| p.hi[k] - p.lo[k]))).collect()
    }

    pub fn kind_at(&self, (u, w): (f32, f32), mid: f32, s: f32) -> Kind {
        let (a, o) = self.at(u, w);
        let (mid, s) = (mid * Q, s * Q);
        let mut made = 0;
        self.each(self.over(a, o), (a, o), [mid - s, mid + s], level(s), level(s) == NEAREST, |kind, _, lo, hi| {
            if row(lo, mid, s) <= 0 && row(hi, mid, s) > 0 {
                made = kind;
            }
        });
        if made == 0 || level(s) & NEAR == 0 { made } else { self.worn(made, a, mid, o) }
    }

    /// Whether any of it that is told in quarter cells comes within `reach` metres of a column, between two heights.
    pub fn fine_within(&self, (u, w): (f32, f32), reach: f32, y: [f32; 2], s: f32) -> bool {
        let (a, o) = self.at(u, w);
        let (reach, bit) = (reach * Q, level(s * Q));
        if self.fine_bits & bit == 0
            || (self.lo[0] as f32) >= a + reach || (self.hi[0] as f32) <= a - reach
            || (self.lo[2] as f32) >= o + reach || (self.hi[2] as f32) <= o - reach
            || (self.lo[1] as f32) >= y[1] * Q || (self.hi[1] as f32) <= y[0] * Q
        {
            return false;
        }
        let (y0, y1) = (y[0] * Q, y[1] * Q);
        self.places.iter().any(|p| {
            p.fine_bits & bit != 0
                && f32::from(p.lo[0]) < a + reach && f32::from(p.hi[0]) > a - reach
                && f32::from(p.lo[2]) < o + reach && f32::from(p.hi[2]) > o - reach
                && f32::from(p.lo[1]) < y1 && f32::from(p.hi[1]) > y0
        })
    }

    /// Transforms the 16 quarter subcolumns into `place`'s local frame and returns `(local_mask, la_min, la_max, lo_min, lo_max)`.
    fn place_subcolumns(
        &self,
        place: &Place,
        part: &Part,
        sub_a: &[f32; 16],
        sub_o: &[f32; 16],
        la_arr: &mut [f32; 16],
        lo_arr: &mut [f32; 16],
    ) -> (u16, f32, f32, f32, f32) {
        let (plo0, phi0, plo2, phi2) = (f32::from(place.lo[0]), f32::from(place.hi[0]), f32::from(place.lo[2]), f32::from(place.hi[2]));
        let (ptlo0, pthi0, ptlo2, pthi2) = (f32::from(part.lo[0]), f32::from(part.hi[0]), f32::from(part.lo[2]), f32::from(part.hi[2]));
        let [pc, ps] = place.along(&self.ways);
        let (at_a, at_o) = (place.at[0] as f32 / PLACED, place.at[2] as f32 / PLACED);
        let mirror = place.turn & 8 != 0;
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            use core::arch::wasm32::*;
            let (vplo0, vphi0, vplo2, vphi2) = (f32x4_splat(plo0), f32x4_splat(phi0), f32x4_splat(plo2), f32x4_splat(phi2));
            let (vptlo0, vpthi0, vptlo2, vpthi2) = (f32x4_splat(ptlo0), f32x4_splat(pthi0), f32x4_splat(ptlo2), f32x4_splat(pthi2));
            let (vat_a, vat_o) = (f32x4_splat(at_a), f32x4_splat(at_o));
            let (vpc, vps) = (f32x4_splat(pc), f32x4_splat(ps));
            let vinf = f32x4_splat(f32::INFINITY);
            let vninf = f32x4_splat(f32::NEG_INFINITY);
            let (mut vmin_a, mut vmax_a, mut vmin_o, mut vmax_o) = (vinf, vninf, vinf, vninf);
            let mut local_mask = 0u16;
            for g in 0..4usize {
                let b = g * 4;
                let sa = f32x4(sub_a[b], sub_a[b + 1], sub_a[b + 2], sub_a[b + 3]);
                let so = f32x4(sub_o[b], sub_o[b + 1], sub_o[b + 2], sub_o[b + 3]);
                let in_p = v128_and(
                    v128_and(f32x4_ge(sa, vplo0), f32x4_lt(sa, vphi0)),
                    v128_and(f32x4_ge(so, vplo2), f32x4_lt(so, vphi2)),
                );
                let da = f32x4_sub(sa, vat_a);
                let d_o = f32x4_sub(so, vat_o);
                let raw_la = f32x4_add(f32x4_mul(da, vpc), f32x4_mul(d_o, vps));
                let la = if mirror { f32x4_neg(raw_la) } else { raw_la };
                let lo = f32x4_sub(f32x4_mul(d_o, vpc), f32x4_mul(da, vps));
                let in_pt = v128_and(
                    v128_and(f32x4_ge(la, vptlo0), f32x4_lt(la, vpthi0)),
                    v128_and(f32x4_ge(lo, vptlo2), f32x4_lt(lo, vpthi2)),
                );
                let valid = v128_and(in_p, in_pt);
                let bits = i32x4_bitmask(valid) as u16;
                if bits != 0 {
                    local_mask |= bits << b;
                    la_arr[b] = f32x4_extract_lane::<0>(la);
                    la_arr[b + 1] = f32x4_extract_lane::<1>(la);
                    la_arr[b + 2] = f32x4_extract_lane::<2>(la);
                    la_arr[b + 3] = f32x4_extract_lane::<3>(la);
                    lo_arr[b] = f32x4_extract_lane::<0>(lo);
                    lo_arr[b + 1] = f32x4_extract_lane::<1>(lo);
                    lo_arr[b + 2] = f32x4_extract_lane::<2>(lo);
                    lo_arr[b + 3] = f32x4_extract_lane::<3>(lo);
                    vmin_a = f32x4_min(vmin_a, v128_bitselect(la, vinf, valid));
                    vmax_a = f32x4_max(vmax_a, v128_bitselect(la, vninf, valid));
                    vmin_o = f32x4_min(vmin_o, v128_bitselect(lo, vinf, valid));
                    vmax_o = f32x4_max(vmax_o, v128_bitselect(lo, vninf, valid));
                }
            }
            if local_mask == 0 {
                return (0, f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY);
            }
            let la_min = f32x4_extract_lane::<0>(vmin_a).min(f32x4_extract_lane::<1>(vmin_a)).min(f32x4_extract_lane::<2>(vmin_a).min(f32x4_extract_lane::<3>(vmin_a)));
            let la_max = f32x4_extract_lane::<0>(vmax_a).max(f32x4_extract_lane::<1>(vmax_a)).max(f32x4_extract_lane::<2>(vmax_a).max(f32x4_extract_lane::<3>(vmax_a)));
            let lo_min = f32x4_extract_lane::<0>(vmin_o).min(f32x4_extract_lane::<1>(vmin_o)).min(f32x4_extract_lane::<2>(vmin_o).min(f32x4_extract_lane::<3>(vmin_o)));
            let lo_max = f32x4_extract_lane::<0>(vmax_o).max(f32x4_extract_lane::<1>(vmax_o)).max(f32x4_extract_lane::<2>(vmax_o).max(f32x4_extract_lane::<3>(vmax_o)));
            return (local_mask, la_min, la_max, lo_min, lo_max);
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let mut local_mask = 0u16;
            let (mut la_min, mut la_max, mut lo_min, mut lo_max) = (f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY);
            for s in 0..16 {
                let (sa, so) = (sub_a[s], sub_o[s]);
                if sa < plo0 || sa >= phi0 || so < plo2 || so >= phi2 {
                    continue;
                }
                let (da, d_o) = (sa - at_a, so - at_o);
                let raw_la = da * pc + d_o * ps;
                let la = if mirror { -raw_la } else { raw_la };
                let lo = d_o * pc - da * ps;
                if la >= ptlo0 && la < pthi0 && lo >= ptlo2 && lo < pthi2 {
                    local_mask |= 1u16 << s;
                    la_arr[s] = la;
                    lo_arr[s] = lo;
                    la_min = la_min.min(la);
                    la_max = la_max.max(la);
                    lo_min = lo_min.min(lo);
                    lo_max = lo_max.max(lo);
                }
            }
            (local_mask, la_min, la_max, lo_min, lo_max)
        }
    }

    fn box_hit_mask(la_arr: &[f32; 16], lo_arr: &[f32; 16], local_mask: u16, a0: f32, a1: f32, o0: f32, o1: f32) -> u16 {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            use core::arch::wasm32::*;
            let (va0, va1, vo0, vo1) = (f32x4_splat(a0), f32x4_splat(a1), f32x4_splat(o0), f32x4_splat(o1));
            let mut hit = 0u16;
            for g in 0..4usize {
                let b = g * 4;
                if (local_mask >> b) & 0xF == 0 {
                    continue;
                }
                let la = f32x4(la_arr[b], la_arr[b + 1], la_arr[b + 2], la_arr[b + 3]);
                let lo = f32x4(lo_arr[b], lo_arr[b + 1], lo_arr[b + 2], lo_arr[b + 3]);
                let ok = v128_and(
                    v128_and(f32x4_ge(la, va0), f32x4_lt(la, va1)),
                    v128_and(f32x4_ge(lo, vo0), f32x4_lt(lo, vo1)),
                );
                hit |= (i32x4_bitmask(ok) as u16) << b;
            }
            return hit & local_mask;
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let mut hit = 0u16;
            let mut m = local_mask;
            while m != 0 {
                let s = m.trailing_zeros() as usize;
                m &= m - 1;
                if la_arr[s] >= a0 && la_arr[s] < a1 && lo_arr[s] >= o0 && lo_arr[s] < o1 {
                    hit |= 1u16 << s;
                }
            }
            hit
        }
    }

    /// A column of cells `s` metres wide in cells a quarter of that, `foot` the height of row 0's lower side: `out` has the
    /// 4 x 4 thinner columns, x first, of 256 rows. Answers a bit for each whole cell that is to be taken from it. `axis`
    /// is which way `u` runs in the world's grid.
    pub fn quarters(&self, (u, w): (f32, f32), axis: [f32; 2], foot: f32, s: f32, near: &mut Vec<u16>, out: &mut [[Kind; 256]; 16]) -> u64 {
        let (foot, whole) = (foot * Q, s * Q);
        let bit = level(whole);
        if self.fine_bits & bit == 0 {
            return 0;
        }
        let top_y = foot + 64.0 * whole;
        if (self.hi[1] as f32) < foot || (self.lo[1] as f32) > top_y {
            return 0;
        }
        let (a, o) = self.at(u, w);
        let half = whole * 0.75;
        if (self.hi[0] as f32) < a - half || (self.lo[0] as f32) > a + half
            || (self.hi[2] as f32) < o - half || (self.lo[2] as f32) > o + half
        {
            return 0;
        }
        let fine = whole * 0.25;
        let [c, n] = axis;
        // Exact conservative AABB of the 16 subcolumn centres so we skip computing them when no FINE place overlaps.
        let sub_span = 1.5 * fine * (c.abs() + n.abs()) + 1e-4;
        let (min_a, max_a, min_o, max_o) = (a - sub_span, a + sub_span, o - sub_span, o + sub_span);
        near.clear();
        let mut any = false;
        let mut unique_tiles = 0u8;
        // The column's square may lie over up to four tiles; keep exact corner lookup, filter places by tight subcolumn AABB.
        let corners = [self.over(a - half, o - half), self.over(a + half, o - half), self.over(a - half, o + half), self.over(a + half, o + half)];
        for (idx, some) in corners.iter().enumerate() {
            if some.is_empty() || corners[..idx].iter().any(|c| std::ptr::eq(*c, *some)) {
                continue;
            }
            unique_tiles += 1;
            for &i in *some {
                let Some(p) = self.places.get(usize::from(i)) else { continue };
                if p.flags & bit == 0
                    || f32::from(p.lo[0]) > max_a || f32::from(p.hi[0]) <= min_a
                    || f32::from(p.lo[2]) > max_o || f32::from(p.hi[2]) <= min_o
                    || f32::from(p.hi[1]) < foot || f32::from(p.lo[1]) > top_y
                {
                    continue;
                }
                if p.way != 0 {
                    let Some(part) = self.parts.get(usize::from(p.part)) else { continue };
                    let ((la, lo), past) = (p.local(&self.ways, a, o), half * std::f32::consts::SQRT_2);
                    if la + past < f32::from(part.lo[0]) || la - past > f32::from(part.hi[0]) || lo + past < f32::from(part.lo[2]) || lo - past > f32::from(part.hi[2]) {
                        continue;
                    }
                }
                any |= p.fine_bits & bit != 0;
                near.push(i);
            }
        }
        if !any {
            return 0;
        }
        if unique_tiles > 1 {
            near.sort_unstable();
            near.dedup();
        }
        let mut sub_a = [0.0f32; 16];
        let mut sub_o = [0.0f32; 16];
        for i in 0..16 {
            let (x, z) = (((i % 4) as f32 - 1.5) * fine, ((i / 4) as f32 - 1.5) * fine);
            sub_a[i] = a + x * c + z * n;
            sub_o[i] = o + z * c - x * n;
        }
        let mid = foot + fine * 0.5;
        let mut ring_id = u16::MAX;
        let mut ring_valid = 0u16;
        let mut ring_vals = [0.0f32; 16];
        let mut la_arr = [0.0f32; 16];
        let mut lo_arr = [0.0f32; 16];

        // Pass 1: find the exact set of whole cells `told` touched by any `FINE` solid at this level.
        let mut told = 0u64;
        let mut skip_near = 0u64;
        for (nidx, &i) in near.iter().enumerate() {
            let Some(place) = self.places.get(usize::from(i)) else { continue };
            if place.fine_bits & bit == 0 {
                continue;
            }
            let p_from = row(f32::from(place.lo[1]), mid, fine).max(0);
            let p_to = row(f32::from(place.hi[1]), mid, fine).min(256);
            if p_from >= p_to {
                continue;
            }
            let (pf, pl) = (p_from as u32 / 4, (p_to as u32 - 1) / 4);
            let p_bits = (u64::MAX >> (63 - (pl - pf))) << pf;
            if (p_bits & !told) == 0 {
                continue;
            }
            let Some(part) = self.parts.get(usize::from(place.part)) else { continue };
            let (local_mask, la_min, la_max, lo_min, lo_max) = self.place_subcolumns(place, part, &sub_a, &sub_o, &mut la_arr, &mut lo_arr);
            if local_mask == 0 {
                if nidx < 64 {
                    skip_near |= 1u64 << nidx;
                }
                continue;
            }
            let p_foot = place.at[1] as f32 / PLACED;
            let rise = f32::from(place.rise);
            let floors = if place.up > 1 {
                let from = ((foot - p_foot - f32::from(part.hi[1])) / rise).floor().max(0.0) as i32;
                let to = ((top_y - p_foot - f32::from(part.lo[1])) / rise).ceil().min(f32::from(place.up) - 1.0) as i32;
                from..to + 1
            } else {
                0..1
            };
            let solids = part.told(&self.solids, bit);
            let need = FINE | bit;
            for solid in solids {
                if solid.flags & need != need {
                    continue;
                }
                if solid.form == BOX && solid.count == 1 {
                    let [a0, y0, o0] = solid.lo.map(f32::from);
                    let [a1, y1, o1] = solid.hi.map(f32::from);
                    if y0 >= y1 || la_max < a0 || la_min >= a1 || lo_max < o0 || lo_min >= o1 {
                        continue;
                    }
                    let solid_bits = floor_told_bits(y0, y1, p_foot, rise, floors.clone(), mid, fine);
                    if (solid_bits & !told) == 0 {
                        continue;
                    }
                    if Self::box_hit_mask(&la_arr, &lo_arr, local_mask, a0, a1, o0, o1) != 0 {
                        told |= solid_bits;
                        if (p_bits & !told) == 0 {
                            break;
                        }
                    }
                } else if solid.form >= WITHIN {
                    let id = solid.p[0] as u16;
                    if ring_id != id {
                        ring_id = id;
                        ring_valid = 0;
                    }
                    let ring = self.rings.get(usize::from(id));
                    let mut m = local_mask;
                    while m != 0 {
                        let s = m.trailing_zeros() as usize;
                        m &= m - 1;
                        if ring_valid & (1u16 << s) == 0 {
                            ring_vals[s] = ring.map_or(-1.0, |r| r.deep(sub_a[s], sub_o[s]));
                            ring_valid |= 1u16 << s;
                        }
                        if let Some((y0, y1)) = solid.ringed(ring_vals[s]) {
                            told |= floor_told_bits(y0, y1, p_foot, rise, floors.clone(), mid, fine);
                        }
                    }
                } else {
                    let [a0, _, o0] = solid.lo.map(f32::from);
                    let [a1, _, o1] = solid.hi.map(f32::from);
                    if lo_max < o0 || lo_min >= o1 || la_max < a0 || (solid.count <= 1 && la_min >= a1) {
                        continue;
                    }
                    let mut m = local_mask;
                    while m != 0 {
                        let s = m.trailing_zeros() as usize;
                        m &= m - 1;
                        if let Some((y0, y1)) = solid.rows(la_arr[s], lo_arr[s]) {
                            told |= floor_told_bits(y0, y1, p_foot, rise, floors.clone(), mid, fine);
                        }
                    }
                }
            }
        }
        if told == 0 {
            return 0;
        }

        // Pass 2: zero and paint only the active vertical window `[q_lo, q_hi)` across all 16 subcolumns in painting order.
        let cy_lo = told.trailing_zeros() as usize;
        let cy_hi = (64 - told.leading_zeros()) as usize;
        let (q_lo, q_hi) = (cy_lo * 4, cy_hi * 4);
        for column in out.iter_mut() {
            column[q_lo..q_hi].fill(0);
        }
        let y_clip = [
            (foot + q_lo as f32 * fine - fine).max(foot),
            (foot + q_hi as f32 * fine + fine).min(top_y),
        ];
        let (q_lo_i, q_hi_i) = (q_lo as i32, q_hi as i32);

        for (nidx, &i) in near.iter().enumerate() {
            if nidx < 64 && (skip_near >> nidx) & 1 != 0 {
                continue;
            }
            let Some(place) = self.places.get(usize::from(i)) else { continue };
            if y_clip[1] < f32::from(place.lo[1]) || y_clip[0] > f32::from(place.hi[1]) {
                continue;
            }
            let Some(part) = self.parts.get(usize::from(place.part)) else { continue };
            let (local_mask, la_min, la_max, lo_min, lo_max) = self.place_subcolumns(place, part, &sub_a, &sub_o, &mut la_arr, &mut lo_arr);
            if local_mask == 0 {
                continue;
            }
            let p_foot = place.at[1] as f32 / PLACED;
            let rise = f32::from(place.rise);
            let floors = if place.up > 1 {
                let from = ((y_clip[0] - p_foot - f32::from(part.hi[1])) / rise).floor().max(0.0) as i32;
                let to = ((y_clip[1] - p_foot - f32::from(part.lo[1])) / rise).ceil().min(f32::from(place.up) - 1.0) as i32;
                from..to + 1
            } else {
                0..1
            };
            let solids = part.told(&self.solids, bit);
            for floor in floors {
                let f_foot = p_foot + floor as f32 * rise;
                for solid in solids {
                    if solid.flags & bit == 0 {
                        continue;
                    }
                    if solid.form == BOX && solid.count == 1 {
                        let [a0, y0, o0] = solid.lo.map(f32::from);
                        let [a1, y1, o1] = solid.hi.map(f32::from);
                        if y0 >= y1 || la_max < a0 || la_min >= a1 || lo_max < o0 || lo_min >= o1 {
                            continue;
                        }
                        let (from, to) = (row(y0 + f_foot, mid, fine).max(q_lo_i), row(y1 + f_foot, mid, fine).min(q_hi_i));
                        if from >= to {
                            continue;
                        }
                        let mut hit = Self::box_hit_mask(&la_arr, &lo_arr, local_mask, a0, a1, o0, o1);
                        if hit == 0 {
                            continue;
                        }
                        let kind = if solid.flags & ROOMLIT != 0 { self.lit(solid.kind, i, 0, floor) } else { solid.kind };
                        let (uf, ut) = (from as usize, to as usize);
                        while hit != 0 {
                            let s = hit.trailing_zeros() as usize;
                            hit &= hit - 1;
                            out[s][uf..ut].fill(kind);
                        }
                    } else if solid.form >= WITHIN {
                        let id = solid.p[0] as u16;
                        if ring_id != id {
                            ring_id = id;
                            ring_valid = 0;
                        }
                        let ring = self.rings.get(usize::from(id));
                        let mut m = local_mask;
                        while m != 0 {
                            let s = m.trailing_zeros() as usize;
                            m &= m - 1;
                            if ring_valid & (1u16 << s) == 0 {
                                ring_vals[s] = ring.map_or(-1.0, |r| r.deep(sub_a[s], sub_o[s]));
                                ring_valid |= 1u16 << s;
                            }
                            if let Some((y0, y1)) = solid.ringed(ring_vals[s]) {
                                let (from, to) = (row(y0 + f_foot, mid, fine).max(q_lo_i), row(y1 + f_foot, mid, fine).min(q_hi_i));
                                if from < to {
                                    out[s][from as usize..to as usize].fill(solid.kind);
                                }
                            }
                        }
                    } else {
                        let [a0, _, o0] = solid.lo.map(f32::from);
                        let [a1, _, o1] = solid.hi.map(f32::from);
                        if lo_max < o0 || lo_min >= o1 || la_max < a0 || (solid.count <= 1 && la_min >= a1) {
                            continue;
                        }
                        let roomlit = solid.flags & ROOMLIT != 0;
                        let mut m = local_mask;
                        while m != 0 {
                            let s = m.trailing_zeros() as usize;
                            m &= m - 1;
                            if roomlit {
                                if let Some((y0, y1, n)) = solid.nth(la_arr[s], lo_arr[s]) {
                                    let (from, to) = (row(y0 + f_foot, mid, fine).max(q_lo_i), row(y1 + f_foot, mid, fine).min(q_hi_i));
                                    if from < to {
                                        out[s][from as usize..to as usize].fill(self.lit(solid.kind, i, n, floor));
                                    }
                                }
                            } else if let Some((y0, y1)) = solid.rows(la_arr[s], lo_arr[s]) {
                                let (from, to) = (row(y0 + f_foot, mid, fine).max(q_lo_i), row(y1 + f_foot, mid, fine).min(q_hi_i));
                                if from < to {
                                    out[s][from as usize..to as usize].fill(solid.kind);
                                }
                            }
                        }
                    }
                }
            }
        }
        if !self.skins.is_empty() {
            for (i, column) in out.iter_mut().enumerate() {
                let (sa, so) = (sub_a[i], sub_o[i]);
                let mut left = told;
                while left != 0 {
                    let cell = left.trailing_zeros() as usize;
                    left &= left - 1;
                    for (j, k) in column[cell * 4..cell * 4 + 4].iter_mut().enumerate().filter(|(_, k)| **k != 0) {
                        *k = self.worn(*k, sa, foot + ((cell * 4 + j) as f32 + 0.5) * fine, so);
                    }
                }
            }
        }
        told
    }

    /// The coat of the pane in each row of a column of 64 cells, as `quarters` takes it, and which way its wall looks: a level
    /// normal in the house's own frame. A pane is told flat along its wall. Nothing in the rows no pane comes into.
    pub fn coats(&self, (u, w): (f32, f32), foot: f32, s: f32, out: &mut [Option<(u8, [f32; 2])>; 64]) {
        if self.fine_bits & PART_HAS_GLASS == 0 {
            return;
        }
        let (a, o) = self.at(u, w);
        let (foot, whole) = (foot * Q, s * Q);
        let (bit, half) = (level(whole), whole * std::f32::consts::FRAC_1_SQRT_2);
        let corners = [self.over(a - half, o - half), self.over(a + half, o - half), self.over(a - half, o + half), self.over(a + half, o + half)];
        let mut stack = [0u16; 32];
        let mut stack_len = 0usize;
        let mut overflow = Vec::new();
        let mut unique_tiles = 0u8;
        for (n, some) in corners.iter().enumerate() {
            if some.is_empty() || corners[..n].iter().any(|c| std::ptr::eq(*c, *some)) {
                continue;
            }
            unique_tiles += 1;
            for &i in *some {
                let Some(p) = self.places.get(usize::from(i)) else { continue };
                if p.fine_bits & PART_HAS_GLASS == 0 || p.flags & bit == 0
                    || a + half <= f32::from(p.lo[0]) || a - half >= f32::from(p.hi[0])
                    || o + half <= f32::from(p.lo[2]) || o - half >= f32::from(p.hi[2])
                {
                    continue;
                }
                if overflow.is_empty() {
                    if stack_len < stack.len() {
                        stack[stack_len] = i;
                        stack_len += 1;
                    } else {
                        overflow.extend_from_slice(&stack);
                        overflow.push(i);
                    }
                } else {
                    overflow.push(i);
                }
            }
        }
        let slice: &[u16] = if !overflow.is_empty() {
            if unique_tiles > 1 {
                overflow.sort_unstable();
                overflow.dedup();
            }
            &overflow
        } else {
            if unique_tiles > 1 && stack_len > 1 {
                stack[..stack_len].sort_unstable();
                let mut w = 1usize;
                for r in 1..stack_len {
                    if stack[r] != stack[w - 1] {
                        stack[w] = stack[r];
                        w += 1;
                    }
                }
                stack_len = w;
            }
            &stack[..stack_len]
        };
        for &i in slice {
            let p = &self.places[usize::from(i)];
            let Some(part) = self.parts.get(usize::from(p.part)) else { continue };
            let (la, lo) = p.local(&self.ways, a, o);
            let [c, n] = p.along(&self.ways);
            for solid in self.solids.get(part.first as usize..(part.first + part.count) as usize).unwrap_or(&[]) {
                if solid.flags & bit == 0 || solid.form >= WITHIN || crate::kinds::material(solid.kind) != crate::kinds::GLASS { continue }
                let (from, to) = solid.reach();
                if la + half < from[0] as f32 || la - half > to[0] as f32 || lo + half < from[2] as f32 || lo - half > to[2] as f32 { continue }
                // Whether one of its row stands before the middle of the cell, and not the gap between two.
                let step = i32::from(solid.step[0]) as f32;
                let nth = if solid.count > 1 && step > 0.0 { ((la - from[0] as f32) / step).floor().clamp(0.0, f32::from(solid.count - 1)) } else { 0.0 };
                let before = (0.0..f32::from(solid.hi[0] - solid.lo[0])).contains(&(la - from[0] as f32 - nth * step));
                for floor in 0..i32::from(p.up.max(1)) {
                    let up = p.at[1] as f32 / PLACED + (floor * i32::from(p.rise)) as f32 - foot;
                    let [low, high] = [from[1], to[1]].map(|y| (y as f32 + up) / whole);
                    let told = (if solid.flags & ROOMLIT != 0 || self.board == 0 { self.glass } else { self.board }, [-n, c]);
                    // A cell has the coat of the pane at its middle. One that only comes into it tells it where nothing else does:
                    // in cells of 80 cm the windows took the darker field over each floor, and a tower was one blank sheet.
                    for row in low.floor().max(0.0) as usize..high.ceil().clamp(0.0, 64.0) as usize {
                        let mid = row as f32 + 0.5;
                        if out[row].is_none() || (before && low <= mid && mid < high) {
                            out[row] = Some(told);
                        }
                    }
                }
            }
        }
    }

    /// The kind a cell has worn to: bricks and boards of a wall are not all alike. (In cells of 40 cm and up they are: one
    /// brick in ten of another colour came out as blots a yard long all over a tower.)
    #[inline]
    fn worn(&self, kind: Kind, a: f32, y: f32, o: f32) -> Kind {
        let Some(skin) = self.skins.iter().find(|s| s.of == kind) else { return kind };
        // A course is 10 cm and a run of it 40 cm, broken over the one below. A patch is a few of them together.
        let course = (y / 4.0).floor() as i32;
        let along = ((a + o) / 16.0 + f32::from((course & 1) as i16) * 0.5).floor() as i32;
        let patch = crate::hash::hash((a + o) as i32 >> 6, course >> 3, 91) & 255;
        let mut roll = (crate::hash::hash(along, course, 17) & 255) as i32 + if patch < 60 { -40 } else { 14 };
        for (to, chance) in skin.to.iter().zip(skin.chance) {
            roll -= i32::from(chance);
            if roll < 0 {
                return *to;
            }
        }
        kind
    }

    /// The top of the ground the house lays at a place of its lot, metres over its foot.
    pub fn dug(&self, u: f32, w: f32) -> Option<f32> {
        let (a, o) = self.at(u, w);
        if self.deep(a, o).is_some_and(|d| d < 0.0) {
            return None;
        }
        self.digs.iter().find(|d| a >= f32::from(d.lo[0]) && a < f32::from(d.hi[0]) && o >= f32::from(d.lo[1]) && o < f32::from(d.hi[1])).map(|d| f32::from(d.y) / Q)
    }

    /// Upper elevation cap (metres over `foot`) for terrain inside the paved street apron strip around the lot.
    /// Shaves raw hillside embankment mounds on recessed setbacks cleanly down to the building's street grade
    /// without ever raising lower sidewalks or cutting across party walls / sibling wing seams.
    pub fn apron_cap(&self, u: f32, w: f32) -> Option<f32> {
        if self.apron_streets == 0 || self.outline.is_some() {
            return None;
        }
        let (a, o) = self.at(u, w);
        let [lw, ld] = self.lot.map(f32::from);
        if a >= 0.0 && o >= 0.0 && a < lw && o < ld {
            return None;
        }
        let [left_c, front_c, right_c, back_c] = self.clears.map(f32::from);
        let interp = |side: usize, span: f32, along: f32| -> f32 {
            let t = (along / span.max(1.0)).clamp(0.0, 1.0) * (record::KNOTS - 1) as f32;
            let i = (t.floor() as usize).min(record::KNOTS - 2);
            let f = t - i as f32;
            let g = &self.apron_ground[side];
            (f32::from(g[i]) * (1.0 - f) + f32::from(g[i + 1]) * f) * 0.01
        };
        let has_front = self.apron_streets & (1 << record::FRONT) != 0 && front_c > 0.0;
        let has_left = self.apron_streets & (1 << record::LEFT) != 0 && left_c > 0.0;
        let has_right = self.apron_streets & (1 << record::RIGHT) != 0 && right_c > 0.0;
        let has_back = self.apron_streets & (1 << record::BACK) != 0 && back_c > 0.0;
        if has_front && o < 0.0 && o >= -front_c && a >= 0.0 && a < lw {
            return Some(interp(record::FRONT, lw, a));
        }
        if has_left && a < 0.0 && a >= -left_c && o >= 0.0 && o < ld {
            return Some(interp(record::LEFT, ld, o));
        }
        if has_right && a >= lw && a < lw + right_c && o >= 0.0 && o < ld {
            return Some(interp(record::RIGHT, ld, o));
        }
        if has_back && o >= ld && o < ld + back_c && a >= 0.0 && a < lw {
            return Some(interp(record::BACK, lw, a));
        }
        if has_front && has_left && a < 0.0 && a >= -left_c && o < 0.0 && o >= -front_c {
            return Some(interp(record::FRONT, lw, 0.0).min(interp(record::LEFT, ld, 0.0)));
        }
        if has_front && has_right && a >= lw && a < lw + right_c && o < 0.0 && o >= -front_c {
            return Some(interp(record::FRONT, lw, lw).min(interp(record::RIGHT, ld, 0.0)));
        }
        if has_back && has_left && a < 0.0 && a >= -left_c && o >= ld && o < ld + back_c {
            return Some(interp(record::BACK, lw, 0.0).min(interp(record::LEFT, ld, ld)));
        }
        if has_back && has_right && a >= lw && a < lw + right_c && o >= ld && o < ld + back_c {
            return Some(interp(record::BACK, lw, lw).min(interp(record::RIGHT, ld, ld)));
        }
        None
    }

    pub fn in_lot(&self, u: f32, w: f32) -> bool {
        let (a, o) = self.at(u, w);
        if let Some(deep) = self.deep(a, o) {
            return deep >= 0.0;
        }
        a >= 0.0 && o >= 0.0 && a < f32::from(self.lot[0]) && o < f32::from(self.lot[1])
    }

    /// Its lot, and the strip of pavement round it that the old outline stood on.
    pub fn clears(&self, u: f32, w: f32) -> bool {
        let (a, o) = self.at(u, w);
        let [left, front, right, back] = self.clears.map(f32::from);
        if let Some(deep) = self.deep(a, o) {
            return deep >= -front;
        }
        a >= -left && o >= -front && a < f32::from(self.lot[0]) + right && o < f32::from(self.lot[1]) + back
    }

    /// What it reaches in its landmark's metres: (u, y, w) from and to.
    pub fn reach(&self) -> [f32; 6] {
        let [left, front, right, back] = self.clears.map(i32::from);
        let lo = [self.lo[0].min(-left), self.lo[1], self.lo[2].min(-front)];
        let hi = [self.hi[0].max(i32::from(self.lot[0]) + right), self.hi[1], self.hi[2].max(i32::from(self.lot[1]) + back)];
        let [u, w] = self.origin;
        [lo[0] as f32 / Q + u, lo[1] as f32 / Q, lo[2] as f32 / Q + w, hi[0] as f32 / Q + u, hi[1] as f32 / Q, hi[2] as f32 / Q + w]
    }

    /// The grids its quarter cells lie in: each one's origin (its landmark's metres), eighths of a turn and box, quarter
    /// cells. The first is the house's own and holds all of it.
    pub fn grids(&self) -> impl Iterator<Item = Lattice> + '_ {
        let [u, w] = self.origin;
        let all = [0, 1, 2].map(|i| [self.lo[i] as i16, self.hi[i] as i16]);
        let own = Lattice { at: [0.0; 2], turn: 0, way: [1.0, 0.0], a: all[0], o: all[2], y: all[1] };
        std::iter::once(own).chain(self.lattices.iter().copied()).map(move |l| Lattice { at: [l.at[0] / Q + u, l.at[1] / Q + w], ..l })
    }

    pub fn heap_bytes(&self) -> usize {
        self.solids.capacity() * size_of::<Solid>()
            + self.parts.capacity() * size_of::<Part>()
            + self.places.capacity() * size_of::<Place>()
            + self.starts.capacity() * 4
            + self.held.capacity() * 2
            + self.garage_sills.capacity() * size_of::<GarageSill>()
            + self.digs.capacity() * size_of::<Dig>()
            + self.faces.capacity() * size_of::<Face>() + self.fronts.capacity() * size_of::<Front>()
            + self.lamps.capacity() * size_of::<Lamp>()
            + self.lattices.capacity() * size_of::<Lattice>()
            + self.skins.capacity() * size_of::<Skin>()
            + self.ways.capacity() * size_of::<[f32; 2]>()
            + self.rings.iter().map(Ring::heap_bytes).sum::<usize>()
    }

    /// How many solids, parts and places it is told by.
    pub fn counts(&self) -> [usize; 3] {
        [self.solids.len(), self.parts.len(), self.places.len()]
    }
}

/// The bit of a cell size, quarter cells.
#[inline]
fn level(s: f32) -> u8 {
    // Matches `1 << ((s * 0.25).max(1.0).log2().round() as u32).min(4)` without libm log2.
    if s < 5.656_854_2 {
        1
    } else if s < 11.313_708_5 {
        2
    } else if s < 22.627_417 {
        4
    } else if s < 45.254_834 {
        8
    } else {
        16
    }
}

/// The first row whose middle is at `y` or over it, `mid` the middle of row 0.
#[inline]
fn row(y: f32, mid: f32, s: f32) -> i32 {
    ((y - mid) / s - 1e-3).ceil() as i32
}

/// Explicit private stairs need one front, one occupied level above ground
/// and a measured height. The caller also verifies the site owns the whole lot.
pub(crate) fn fits_single_home(site: &Site) -> bool {
    if site.streets != 1 || site.floors != 1 || matches!(site.eave_2dm, 0 | 255)
        || !matches!(site.house_trade(), HouseTrade::Garages | HouseTrade::Stoop)
    {
        return false;
    }
    let house = match site.house_style() {
        HouseStyle::Edwardian => edwardian::data_plan(site),
        HouseStyle::StuccoApartment => stucco_apartment::plan_of(site),
        _ => return false,
    };
    rooms::family::Floor::fit(&house.plan, site, &house.ground).is_some()
}

/// The house a record tells, dispatched by its [`HouseStyle`].
fn floor_told_bits(y0: f32, y1: f32, p_foot: f32, rise: f32, floors: std::ops::Range<i32>, mid: f32, fine: f32) -> u64 {
    let mut bits = 0u64;
    for floor in floors {
        let f_foot = p_foot + floor as f32 * rise;
        let (from, to) = (row(y0 + f_foot, mid, fine).max(0), row(y1 + f_foot, mid, fine).min(256));
        if from < to {
            let (first, last) = (from as u32 / 4, (to as u32 - 1) / 4);
            bits |= (u64::MAX >> (63 - (last - first))) << first;
        }
    }
    bits
}

pub fn make(site: &Site) -> House {
    if site.form.is_some() {
        return general::house(site);
    }
    match site.house_style() {
        HouseStyle::Edwardian => edwardian::house(site),
        HouseStyle::BrickCommercial => brick_commercial::house(site),
        HouseStyle::StuccoApartment => stucco_apartment::house(site),
        HouseStyle::VictorianFlat => victorian_flat::house(site),
        HouseStyle::ModernFlat => modern_flat::house(site),
        // These have no plan of their own for a plain lot: it is an outline like any other.
        _ => general::house(site),
    }
}

/// The middle and width along the front, and the sill over the shop's floor, of each shop window on the front street.
#[cfg(test)]
pub(crate) fn shop_windows(site: &Site) -> Vec<[f32; 3]> {
    common::displays(&edwardian::plan_of(site), site, record::FRONT).iter().map(|d| [d.mid, d.w, d.sill - d.floor].map(f32::from)).collect()
}

#[cfg(test)]
mod form_tests;
#[cfg(test)]
pub(crate) mod tests;
