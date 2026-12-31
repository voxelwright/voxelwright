//! What stands over the decks of flat roofs, for a page that draws it whole where the world's cells are greater than it is
//! thick (#2840): the heads of the walls, and the larger machines. A turned parapet of 25 cm is a row of teeth in cells of 20.

use super::common::effective_parapet;
use super::fittings::WALL;
use super::general;
use super::towers::Crown;
use super::record::*;
use super::*;

/// How many numbers of a [`super::FarWall`] tell its head.
pub(crate) const HEAD_WORDS: usize = 2;

/// What the box is the page draws at the top of a wall: from its outer plane `thick` in, and from its deck `high` up (quarter cells).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HeadSort {
    /// A parapet: a cap on the wall's own stuff.
    Parapet = 0,
    /// A screen of glass: what its outer side is of the cells say, as they do of the front under it.
    Screen = 1,
    /// No wall's: a machine that stands on a roof, `thick` from side to side, on a curb of `body`.
    Machine = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Head {
    pub thick: i16,
    pub high: i16,
    pub cap: Kind,
    pub body: Kind,
    pub sort: HeadSort,
}

impl Head {
    pub const fn parapet(thick: i16, high: i16, cap: Kind, body: Kind) -> Self {
        Self { thick, high, cap, body, sort: HeadSort::Parapet }
    }

    /// Two numbers an f32 holds whole: what the cap is of and what the rest is, twelve bits of a kind each; how thick it is (7
    /// bits), how high (10) and what it is (2).
    pub fn told(&self) -> [f32; HEAD_WORDS] {
        let of = |k: Kind| u32::from(k & 15) | u32::from(k >> 8) << 4;
        let n = |v: i16, most: i16| v.clamp(0, most) as u32;
        [(of(self.cap) | of(self.body) << 12) as f32, (n(self.thick, 127) | n(self.high, 1023) << 7 | (self.sort as u32) << 17) as f32]
    }
}

/// How far in the head of a wall goes in the cells of a level past the nearest, and how far over its own top (quarter cells): as
/// far as closes it at any bearing, and no row of the top may be missing where the page looks for it. What of a cell stands
/// out of the head the page passes by. (Half a cell over would have every row. The page looks for a surface's light 0.95 of a
/// cell out from it, and that must be over the cells: tops had dark specks. The last 10 cm of a head in 80 may have none.)
pub(super) const fn far_head(level: u8, thick: i16) -> [i16; 2] {
    let cell = 4 << level;
    [if thick > cell { thick } else { cell }, cell * 13 / 32]
}

/// The kinds and machines of a building's roofs, worked out once from its plan.
pub(crate) struct Roofs {
    pub cap: Kind,
    pub body: Kind,
    pub plant: Kind,
    /// Of one of the five plain styles: the heads of its four sides, where they are flat.
    pub sides: [Option<Head>; 4],
    /// Each a box: its middle, which way it is long, half its length, and from what height over the building's foot.
    pub machines: Vec<([f32; 2], [f32; 2], i16, i16, Head)>,
}

impl Roofs {
    pub fn of(site: &Site) -> Option<Self> {
        if site.uses_general_plan() { general::roofs(site) } else { Self::plain(site) }
    }

    fn plain(site: &Site) -> Option<Self> {
        // (The one plan that is frozen keeps its caps of stone.)
        if site.is_legacy_edwardian() || site.extras.gable_rise_dm != 0 {
            return None;
        }
        let p = paint(site);
        let choices = HouseChoices::resolve(site);
        let high = effective_parapet(&choices, site);
        let sides = [FRONT, RIGHT, BACK, LEFT].map(|side| (side, side == FRONT || site.on_street(side)));
        let mut out = [None; 4];
        for (side, street) in sides {
            let head = |cap, body| Some(Head::parapet(WALL, high, cap, body));
            out[side] = match choices.roofline.crown {
                choices::RoofCrown::GablePeak => None,
                _ if !street => {
                    let yard = 1u8 << side;
                    head(p.roof, if site.extras.yards & yard != 0 { yards::skin(&p, site) } else { common::PARTY })
                }
                choices::RoofCrown::FlatCoping => head(p.trim, p.body),
                choices::RoofCrown::SteppedParapet { step } if side != FRONT || step < 12 || site.width < 240 => head(fittings::DECO_COPING, p.body),
                _ => None,
            };
        }
        Some(Self { cap: p.trim, body: p.body, plant: p.body, sides: out, machines: Vec::new() })
    }

    /// What is round a roof of a general building: of rooms, with its crown, or of a plant room (None); `highest` of its roofs or not.
    pub fn head(&self, crown: Option<Crown>, highest: bool) -> Option<Head> {
        let (high, thick) = general::edge_of(crown, highest);
        let head = Head::parapet(thick, high, self.cap, if crown.is_some() { self.body } else { self.plant });
        // (A screen has no cap: it is of one stuff to its top.)
        (high > 0).then_some(if thick < general::EDGE { Head { cap: self.body, sort: HeadSort::Screen, ..head } } else { head })
    }

    /// The larger machines of a building whose foot is `foot` over the sea: `at` says where a place of its plan is.
    pub fn stood(&self, foot: f32, at: impl Fn(f32, f32) -> (f32, f32), [along, back]: [[f32; 2]; 2], mut emit: impl FnMut(FarWall)) {
        for &(mid, way, half, y, head) in &self.machines {
            let (n, deep) = ([way[1], -way[0]], f32::from(head.thick) * 0.5);
            let (x, z) = at((mid[0] + n[0] * deep) * 0.25, (mid[1] + n[1] * deep) * 0.25);
            let base = foot + f32::from(y) * 0.25;
            let out = [along[0] * n[0] + back[0] * n[1], along[1] * n[0] + back[1] * n[1]];
            emit(FarWall { head: Some(head), ..FarWall::new(x, z, f32::from(half) * 0.25, out, base, base + f32::from(head.high) * 0.25, 0.0) });
        }
    }
}

/// What a house of a plain style is painted in.
fn paint(site: &Site) -> fittings::Paint {
    match site.house_style() {
        HouseStyle::BrickCommercial => brick_commercial::paint(site),
        HouseStyle::StuccoApartment => stucco_apartment::paint(site),
        HouseStyle::VictorianFlat => victorian_flat::paint(site),
        HouseStyle::ModernFlat => modern_flat::paint(site),
        _ => {
            let mut p = edwardian::paint(site);
            common::apply_paint_overrides(&mut p, site);
            p
        }
    }
}
