//! How a building of any outline and height is dressed (#2580): what its style makes of base, shaft, crown and roof. All of it
//! is proportion and colour; `general.rs` builds it. A survey measures a building and never draws it, so two of one style
//! differ as their outlines, their years and their seeds do.

use super::common::{material_colour, pick_scheme};
use super::record::*;
use super::*;
use crate::kinds::*;

/// One bay of one storey: what stands between two floors, over and over.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Grid {
    /// Windows in a bay, the wall between two bays and the wall between two windows of one.
    pub lights: i16,
    pub pier: i16,
    pub gap: i16,
    /// The wall under a window, from the floor, and over it, to the next.
    pub sill: i16,
    pub head: i16,
    /// How far in from the wall's face the pane stands.
    pub set: i16,
    /// Upright bars in a window and how wide its frame is.
    pub bars: i16,
    pub sash: i16,
    /// A bar across, this many hundredths up the window (0: none).
    pub rail: i16,
    /// The wall between a window and the one over it, and how far that is set back from the piers (less than 0: proud of them).
    pub panel: Option<(Kind, i16)>,
    /// An upright on each pier: how wide, how far out, and of what.
    pub fin: Option<(i16, i16, Kind)>,
    /// The same on each bar of the window.
    pub rib: Option<(i16, i16, Kind)>,
    /// A course at each floor: how high, how far out, and of what.
    pub band: Option<(i16, i16, Kind)>,
    /// A stone sill and a lintel.
    pub ledge: Option<Kind>,
    /// Every how many bays one has a balcony, and how far out it is.
    pub balcony: Option<(i16, i16)>,
    /// Every how many bays one is a window that stands out over the street, how far, and its sash.
    pub oriel: Option<(i16, i16)>,
    /// Its head is round.
    pub arch: bool,
    /// No windows: upright slats with the dark behind them, for the machines of a storey to breathe through.
    pub slats: bool,
}

impl Grid {
    /// The same in a bay narrower than it was drawn for, as on the short sides of a round corner.
    pub fn within(self, bay: i16) -> Self {
        let mut g = self;
        g.pier = g.pier.min(bay / 3);
        while g.lights > 1 && (bay - g.pier - g.gap * (g.lights - 1)) / g.lights < 24 {
            g.lights -= 1;
        }
        g.bars = g.bars.min((bay - g.pier) / g.lights / 24);
        g
    }
}

impl Grid {
    const PLAIN: Self = Self {
        lights: 1, pier: 24, gap: 12, sill: 32, head: 24, set: 6, bars: 0, sash: 2, rail: 0, panel: None, fin: None, rib: None,
        band: None, ledge: None, balcony: None, oriel: None, arch: false, slats: false,
    };
}

/// What stands on the edge of a roof.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Crown {
    /// A low wall with a cap.
    Parapet(i16),
    /// A heavy moulding on brackets, this far out, and a low wall over it.
    Cornice(i16),
    /// A wall of the front's own bays stood up in front of the machines.
    Screen(i16),
    /// A roof that climbs from the edge: hundredths, and how high at most.
    Hip(i16, i16),
}

/// What the street storey is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ground {
    /// Glass, and room for a tenant behind it.
    Shops,
    /// Somebody's front door, windows, and garage doors if it has them.
    Home { garage: bool },
    /// Doors that roll up, and light from high windows.
    Works,
}

#[derive(Clone, Copy, Debug)]
pub struct Design {
    pub body: Kind,
    /// The street storeys' own wall.
    pub base: Kind,
    pub trim: Kind,
    pub frame: Kind,
    pub roof: Kind,
    pub plant: Kind,
    /// What its doors and shop fronts are framed in.
    pub metal: Kind,
    pub glass: u8,
    pub storey: i16,
    pub street: i16,
    /// From bay to bay, and the least wall at the end of a side.
    pub bay: i16,
    pub corner: i16,
    pub shaft: Grid,
    /// How many storeys over the street belong to the base, and how they are laid out.
    pub base_storeys: i16,
    pub base_grid: Grid,
    /// The same of the top.
    pub top_storeys: i16,
    pub top_grid: Grid,
    /// A course over the base and under the top: how high and how far out.
    pub belt: Option<(i16, i16)>,
    /// The crown of its highest roof, and of the steps below.
    pub crown: Crown,
    pub step: Crown,
    /// Whether a wall over a neighbour's roof has windows like a front.
    pub sides_open: bool,
    /// Whether the ground floor stands back behind its posts.
    pub open_street: bool,
    /// Whether every upright of the front comes down to the pavement.
    pub to_ground: bool,
    pub ground: Ground,
    /// The leaf of a front door.
    pub door: Kind,
    /// How far in it is dark behind its windows where they are too far off to be seen into: [`DARK_ROOM`], or in a
    /// building too thin for that, as far as the middle.
    pub dark: i16,
    /// It holds water, or gas: a round wall with no window in it and nothing on its lid.
    pub tank: bool,
}

impl Design {
    /// Whether what is thin on its fronts is drawn by the page from 50 m on, line by line, and is not in the world's cells there
    /// (`general::Lines`): fins of steel and the bars of a wall of glass are thinner than a cell of any of them.
    pub fn lined(&self) -> bool {
        let g = &self.shaft;
        let fins = g.fin.is_some_and(|(w, out, k)| w < 32 && out < 32 && (k == self.body || g.pier <= 4));
        let same = |t: &Grid| t.fin == g.fin && (t.fin.is_some() || t.pier.abs_diff(g.pier) <= 2);
        (fins || g.fin.is_none() && g.pier <= 10) && g.pier < 64 && g.lights == 1 && g.balcony.is_none() && g.oriel.is_none() && !self.tank
            && (self.base_storeys == 0 || same(&self.base_grid)) && (self.top_storeys == 0 || same(&self.top_grid))
    }
}

/// Whether a works is a tank: low, and as good as round. (The digesters of Bayview were round sheds with sash windows.)
fn is_tank(form: &super::Form) -> bool {
    let Some(ring) = form.rings.first().filter(|r| r.loops.len() == 1) else { return false };
    let edges = ring.edges();
    let round_: f32 = edges.iter().map(|e| e.long).sum();
    edges.len() >= 8 && 4.0 * std::f32::consts::PI * ring.area() > 0.92 * round_ * round_
        && form.volumes.iter().map(|v| v.top).max().unwrap_or(0) < 160
}

/// How deep the dark behind a far window is.
pub const DARK_ROOM: i16 = 200;

/// The same paint in another material's hand.
fn of(material: u8, k: Kind) -> Kind {
    kind(material, material_colour(k))
}

/// A shade lighter (less than 0) or darker. A wall in the sun and its base differ in depth, never in how vivid they are.
pub fn toned(k: Kind, by: i16) -> Kind {
    let c = i16::from(material_colour(k));
    let c = match c {
        1..=15 => (c + by).clamp(1, 15),
        16.. => {
            let (hue, mut tone) = ((c - 16) / 10, (c - 16) % 10);
            for _ in 0..by.abs() {
                tone = if by > 0 {
                    match tone { 0 | 1 => 7, 2 | 7 => 8, 3 | 4 => 5, 5 => 6, _ => 9 }
                } else {
                    match tone { 9 | 5 => 8, 8 | 3 => 7, 6 => 5, 4 => 3, _ => 0 }
                };
            }
            16 + hue * 10 + tone
        }
        _ => c,
    };
    k & 0xFF | (c as Kind) << 8
}

/// The coat of a pane with board at its back.
pub fn darker(glass: u8) -> u8 {
    match material_colour(toned(kind(GLASS, glass), 1)) {
        // (There is no coat past 241.)
        c if c > 241 => 14,
        c if c != glass => c,
        c if c >= 16 => 16 + (c - 16) / 10 * 10 + 6,
        c => c,
    }
}

/// Street-storey ground usage shared by [`design`] and [`Site::let_out`].
pub(super) const fn ground_for(style: HouseStyle, trade: HouseTrade) -> Ground {
    match trade {
        _ if matches!(style, HouseStyle::Works) => Ground::Works,
        HouseTrade::Garages => Ground::Home { garage: true },
        HouseTrade::Stoop => Ground::Home { garage: false },
        HouseTrade::Grocery | HouseTrade::Lobby | HouseTrade::Cafe => Ground::Shops,
    }
}

pub fn design(site: &Site, look: &Look) -> Design {
    let style = site.house_style();
    let ground = ground_for(style, site.house_trade());
    let home = matches!(ground, Ground::Home { .. });
    let mut d = match style {
        HouseStyle::Edwardian | HouseStyle::VictorianFlat | HouseStyle::StuccoApartment | HouseStyle::ModernFlat if home => dwelling(site, look, style),
        HouseStyle::SteppedMasonry | HouseStyle::Edwardian | HouseStyle::VictorianFlat | HouseStyle::BrickCommercial | HouseStyle::StuccoApartment => masonry(site, look, style),
        HouseStyle::PostwarGrid | HouseStyle::ModernFlat => postwar(site, look),
        HouseStyle::DarkOffice => dark(site, look),
        HouseStyle::PostmodernStone => postmodern(site, look),
        HouseStyle::GlassCurtain => curtain(site, look),
        HouseStyle::ResidentialSlab => residential(site, look),
        HouseStyle::Works => works(site, look),
    };
    d.ground = ground;
    d.roof = super::common::deck(site, d.roof);
    // A building of two or three floors has a street storey not much higher than the rest, and no base or top to speak of.
    let high = site.form.as_ref().and_then(|f| f.volumes.iter().map(|v| v.top).max()).unwrap_or(0) * 4;
    if home {
        (d.street, d.open_street) = (d.street.min(d.storey), false);
    }
    if high < 640 && ground != Ground::Works {
        (d.street, d.storey) = (d.street.min(d.storey + 20), d.storey.min(140));
        (d.base_storeys, d.top_storeys, d.open_street) = (0, 0, false);
        if let Crown::Cornice(out) = d.crown {
            d.crown = Crown::Cornice(out.min(18));
        }
    }
    let given = |cm: u16, own: i16, low: i16, high: i16| if cm == 0 { own } else { ((i32::from(cm) * 2 / 5) as i16).clamp(low, high) };
    d.storey = given(look.storey, d.storey, 100, 220);
    d.street = given(look.street, d.street, 110, 520);
    d.bay = given(look.bay, d.bay, 40, 480);
    if look.glass != 0 {
        d.glass = look.glass;
    }
    d.dark = site.form.as_ref().map_or(site.width.min(site.depth), |form| {
        let rooms = form.volumes.iter().filter(|v| v.usage == super::Use::Rooms);
        let across = |ring: &super::Ring| { let ([a0, o0], [a1, o1]) = ring.bounds(); (a1 - a0).min(o1 - o0) };
        rooms.filter_map(|v| form.rings.get(usize::from(v.ring)).map(across)).min().unwrap_or(i16::MAX)
    }).clamp(0, DARK_ROOM * 2) / 2;
    d.tank = ground == Ground::Works && site.form.as_ref().is_some_and(|form| is_tank(form));
    if d.tank {
        (d.body, d.crown) = (of(CONCRETE, d.body), Crown::Parapet(12));
        d.plant = d.body;
    }
    // (A walk behind the posts, and shops behind the walk, need a building as deep as that.)
    d.open_street &= d.dark >= DARK_ROOM;
    d
}

/// What was measured of a wall, or one of the style's own.
fn walls(site: &Site, own: &[Kind]) -> Kind {
    let picked = pick_scheme(site, 51, own);
    site.wall_colour().map_or(picked, |c| kind(material(picked), c))
}

fn trims(site: &Site, body: Kind, look: &Look) -> Kind {
    let c = if look.accent != 0 { Some(look.accent) } else { site.extras.trim_colour() };
    c.map_or(toned(body, -1), |c| kind(CONCRETE, c))
}

fn masonry(site: &Site, look: &Look, style: HouseStyle) -> Design {
    let brick = |c| kind(BRICK, c);
    let stone = |c| kind(CONCRETE, c);
    let bricked = style == HouseStyle::BrickCommercial || site.extras.cladding_kind() == Cladding::Brick
        || site.extras.cladding_kind() == Cladding::Auto && look.variant == 0 && site.choice(61) < 0.35;
    let mut body = if bricked {
        walls(site, &[brick(colour(1, 8)), brick(colour(2, 8)), brick(colour(1, 9)), brick(colour(2, 2))])
    } else {
        walls(site, &[stone(colour(2, 7)), stone(colour(3, 0)), stone(colour(2, 0)), stone(grey(3)), stone(colour(2, 1))])
    };
    if bricked {
        body = of(BRICK, body);
    }
    // Terracotta and limestone: paler than the brick, a shade off the stone.
    let trim = if look.accent == 0 && site.extras.trim_ci == 0 && bricked { stone(colour(2, 7)) } else { trims(site, body, look) };
    let sash = if look.frame != 0 { kind(STEEL, look.frame) } else { pick_scheme(site, 52, &[kind(STEEL, grey(12)), kind(STEEL, colour(10, 9)), kind(STEEL, colour(2, 6))]) };
    // One window to a bay, two, or three close together.
    let lights = match look.variant { v @ 1..=3 => i16::from(v), _ => [2, 2, 1, 3][(site.choice(62) * 4.0) as usize & 3] };
    let bay = [84, 156, 212][lights as usize - 1] + (site.choice(63) * 12.0) as i16;
    let shaft = Grid { lights, pier: 40, gap: 14, sill: 30, head: 30, set: 6, rail: 50, sash: 2, ledge: Some(trim), panel: (lights > 1).then_some((toned(body, 1), 2)), ..Grid::PLAIN };
    let base_grid = Grid { pier: 34, sill: 24, head: 26, ledge: None, panel: Some((toned(trim, 1), 3)), ..shaft };
    let tall = site.choice(64) < 0.6;
    let top_grid = Grid { pier: 30, sill: 28, head: 26, panel: Some((trim, 2)), fin: Some((16, 4, trim)), arch: tall, ..shaft };
    Design { dark: DARK_ROOM, tank: false,
        body, base: trim, trim, frame: sash, roof: kind(ROOFING, grey(9)), plant: of(material(body), toned(body, 1)), metal: kind(STEEL, colour(2, 9)),
        glass: colour(13, 9), storey: 144, street: 210, bay, corner: 28, shaft, base_storeys: 2, base_grid, top_storeys: 2, top_grid,
        belt: Some((14, 8)), crown: Crown::Cornice(30), step: Crown::Cornice(12), sides_open: false, open_street: false, to_ground: false, ground: Ground::Shops, door: METAL,
    }
}

fn postwar(site: &Site, look: &Look) -> Design {
    let stone = |c| kind(CONCRETE, c);
    let body = walls(site, &[stone(colour(3, 0)), stone(grey(1)), stone(colour(2, 7)), stone(grey(4))]);
    let frame = kind(STEEL, if look.frame != 0 { look.frame } else { pick_scheme(site, 52, &[grey(3), grey(5), grey(12)]) });
    let trim = trims(site, body, look);
    let glass = pick_scheme(site, 53, &[colour(12, 9), colour(13, 9), grey(12)]);
    let shaft = match if look.variant != 0 { look.variant } else { 1 + (site.choice(62) * 4.0) as u8 } {
        // The frame itself: posts and floors, and all between them window.
        1 => Grid { pier: 18, sill: 26, head: 14, set: 9, bars: 1, panel: Some((toned(body, 1), 6)), ..Grid::PLAIN },
        // Bands of wall between long windows.
        2 => Grid { pier: 10, sill: 38, head: 22, set: 5, bars: 5, ..Grid::PLAIN },
        // Slender uprights from the street to the roof, dark panels between.
        3 => Grid { pier: 14, sill: 30, head: 12, set: 7, bars: 1, panel: Some((kind(STEEL, pick_scheme(site, 54, &[grey(12), grey(11), colour(2, 6)])), 5)), fin: Some((12, 14, body)), ..Grid::PLAIN },
        // A box of concrete round each window.
        _ => Grid { pier: 26, sill: 34, head: 26, set: 10, ledge: None, ..Grid::PLAIN },
    };
    let bay = match (shaft.pier, shaft.fin.is_some()) { (10, _) => 336, (_, true) => 124, (18, _) => 150, _ => 92 };
    // Its highest storeys are machines behind upright slats.
    let slats = Grid { lights: 1, pier: 12, sill: 4, head: 4, set: 8, bars: 0, sash: 0, panel: None, slats: true, ..shaft };
    let tall = site.form.as_ref().is_some_and(|f| f.volumes.iter().any(|v| v.top > 900));
    Design { dark: DARK_ROOM, tank: false,
        body, base: trim, trim, frame, roof: kind(ROOFING, grey(6)), plant: of(STEEL, toned(body, 1)), metal: kind(STEEL, grey(5)),
        glass, storey: 146, street: 200, bay, corner: 12, shaft, base_storeys: 0, base_grid: shaft, top_storeys: if tall { 1 + i16::from(site.choice(67) < 0.5) } else { 0 }, top_grid: slats,
        belt: None, crown: Crown::Parapet(28), step: Crown::Parapet(28), sides_open: true, open_street: site.choice(65) < 0.6, to_ground: shaft.fin.is_some(), ground: Ground::Shops, door: METAL,
    }
}

fn dark(site: &Site, look: &Look) -> Design {
    let steel = |c| kind(STEEL, c);
    // Painted, or gone dull: bright steel this dark would show nothing but the sky.
    let dull = |c| kind(CONCRETE, c);
    let body = walls(site, &[dull(grey(12)), dull(colour(2, 6)), dull(colour(1, 9)), dull(grey(10))]);
    let frame = if look.frame != 0 { dull(look.frame) } else { toned(body, 1) };
    let glass = pick_scheme(site, 53, &[grey(13), colour(2, 6), colour(13, 6), colour(3, 6)]);
    let variant = if look.variant != 0 { look.variant } else { 1 + (site.choice(62) * 3.0) as u8 };
    let shaft = match variant {
        // Steel uprights all the way up, thin and close.
        1 => Grid { pier: 10, sill: 28, head: 12, set: 6, panel: Some((toned(body, 1), 4)), fin: Some((6, 10, body)), ..Grid::PLAIN },
        // Flush: dark glass and darker panels in one plane.
        2 => Grid { pier: 6, sill: 34, head: 16, set: 2, bars: 1, ..Grid::PLAIN },
        // Bays of stone, each a cant of window between piers.
        _ => Grid { pier: 34, sill: 20, head: 14, set: 10, bars: 2, panel: Some((toned(body, 1), 7)), fin: Some((22, 10, body)), ..Grid::PLAIN },
    };
    Design { dark: DARK_ROOM, tank: false,
        body, base: body, trim: toned(body, -1), frame, roof: kind(ROOFING, grey(9)), plant: toned(body, 1), metal: steel(grey(11)),
        glass, storey: 156, street: 300, bay: [60, 124, 200][usize::from(variant - 1).min(2)], corner: 8, shaft, base_storeys: 0, base_grid: shaft,
        top_storeys: 1, top_grid: Grid { sill: 120, head: 16, ..shaft }, belt: None, crown: Crown::Parapet(40), step: Crown::Parapet(30), sides_open: true,
        open_street: true, to_ground: false, ground: Ground::Shops, door: METAL,
    }
}

fn postmodern(site: &Site, look: &Look) -> Design {
    let stone = |c| kind(CONCRETE, c);
    let body = walls(site, &[stone(colour(2, 7)), stone(colour(1, 0)), stone(colour(2, 0)), stone(grey(2))]);
    let trim = trims(site, body, look);
    let dark = toned(body, 2);
    let frame = kind(STEEL, if look.frame != 0 { look.frame } else { pick_scheme(site, 52, &[grey(11), colour(10, 9), colour(1, 9)]) });
    let panel = kind(STEEL, pick_scheme(site, 54, &[grey(11), grey(12), colour(1, 9), colour(12, 9)]));
    let variant = if look.variant != 0 { look.variant } else { 1 + (site.choice(62) * 2.0) as u8 };
    let shaft = match variant {
        // Square windows in a plain wall, in pairs.
        1 => Grid { lights: 2, pier: 32, gap: 12, sill: 32, head: 24, set: 5, bars: 1, rail: 70, band: Some((5, 1, dark)), ..Grid::PLAIN },
        // Stone piers with glass between them.
        _ => Grid { pier: 36, sill: 24, head: 14, set: 8, bars: 2, panel: Some((panel, 5)), fin: Some((20, 5, body)), ..Grid::PLAIN },
    };
    let (top_grid, crown) = match variant {
        // The same wall closed over the last floors, with deep square openings in it, and carried up past the roof.
        1 => (Grid { sill: 44, head: 40, pier: 48, gap: 30, set: 16, bars: 0, rail: 0, band: None, ..shaft }, Crown::Parapet(90)),
        _ => (
            Grid { sill: 20, head: 12, panel: Some((panel, 4)), fin: Some((14, 6, trim)), band: None, ..shaft },
            if site.choice(66) < 0.4 { Crown::Hip(90, 260) } else { Crown::Cornice(14) },
        ),
    };
    Design { dark: DARK_ROOM, tank: false,
        body, base: dark, trim, frame, roof: kind(ROOFING, grey(7)), plant: toned(body, 1), metal: kind(STEEL, colour(2, 8)),
        glass: pick_scheme(site, 53, &[colour(12, 9), colour(13, 9), colour(14, 6)]), storey: 152, street: 280, bay: 176, corner: 20, shaft,
        base_storeys: 2, base_grid: Grid { sill: 20, fin: Some((24, 5, dark)), band: None, ..shaft }, top_storeys: 3, top_grid,
        belt: Some((12, 6)), crown, step: Crown::Parapet(34), sides_open: true,
        open_street: false, to_ground: false, ground: Ground::Shops, door: METAL,
    }
}

fn curtain(site: &Site, look: &Look) -> Design {
    let steel = |c| kind(STEEL, c);
    let glass = if look.glass != 0 { look.glass } else { pick_scheme(site, 53, &[colour(14, 5), colour(13, 8), colour(14, 8), colour(12, 8)]) };
    // What is solid of it is a thin line at the corners and the roof.
    let body = pick_scheme(site, 51, &[steel(grey(6)), steel(grey(8)), steel(grey(10))]);
    let frame = steel(if look.frame != 0 { look.frame } else { pick_scheme(site, 52, &[grey(7), grey(9), grey(11)]) });
    // The panes over the floors have board behind them: a darker field of the same glass (`House::board`).
    let board = super::fittings::PANE;
    let shaft = match if look.variant != 0 { look.variant } else { 1 + (site.choice(62) * 3.0) as u8 } {
        1 => Grid { pier: 2, sill: 26, head: 8, set: 2, bars: 1, panel: Some((board, 1)), rib: Some((2, 5, frame)), ..Grid::PLAIN },
        2 => Grid { pier: 2, sill: 6, head: 26, set: 2, bars: 1, rail: 0, panel: Some((board, 1)), band: Some((3, 4, frame)), ..Grid::PLAIN },
        _ => Grid { pier: 4, sill: 22, head: 10, set: 3, bars: 0, panel: Some((board, 1)), fin: Some((3, 14, frame)), ..Grid::PLAIN },
    };
    Design { dark: DARK_ROOM, tank: false,
        body, base: toned(body, 1), trim: frame, frame, roof: kind(ROOFING, grey(4)), plant: steel(grey(5)), metal: steel(grey(4)),
        glass, storey: 160, street: 320, bay: 124, corner: 4, shaft, base_storeys: 0, base_grid: shaft, top_storeys: 0, top_grid: shaft,
        belt: None, crown: Crown::Screen(110), step: Crown::Parapet(40), sides_open: true, open_street: site.choice(65) < 0.5, to_ground: false, ground: Ground::Shops, door: METAL,
    }
}

fn residential(site: &Site, look: &Look) -> Design {
    let stone = |c| kind(CONCRETE, c);
    let body = walls(site, &[stone(grey(1)), stone(colour(3, 0)), stone(colour(2, 0)), stone(grey(4))]);
    let trim = trims(site, body, look);
    let frame = kind(STEEL, if look.frame != 0 { look.frame } else { pick_scheme(site, 52, &[grey(2), grey(12), colour(2, 6)]) });
    let shaft = Grid { lights: 1, pier: 54, sill: 26, head: 20, set: 6, bars: 2, band: Some((SLAB_SHOWN, 1, trim)), balcony: Some((if look.variant == 1 { 1 } else { 2 }, 56)), ..Grid::PLAIN };
    Design { dark: DARK_ROOM, tank: false,
        body, base: toned(body, 1), trim, frame, roof: kind(ROOFING, grey(5)), plant: toned(body, 1), metal: kind(STEEL, grey(10)),
        glass: colour(13, 9), storey: 114, street: 170, bay: 176, corner: 26, shaft, base_storeys: 0, base_grid: Grid { balcony: None, ..shaft }, top_storeys: 0,
        top_grid: shaft, belt: None, crown: Crown::Parapet(40), step: Crown::Parapet(40), sides_open: true, open_street: false, to_ground: false, ground: Ground::Shops, door: METAL,
    }
}

/// A house or a few flats of boards or stucco, painted.
fn dwelling(site: &Site, look: &Look, style: HouseStyle) -> Design {
    let (wood, stucco) = (|h, t| kind(WOOD, colour(h, t)), |h, t| kind(PLASTER, colour(h, t)));
    let white = kind(WOOD, grey(0));
    // Body, trim and door go together.
    let [own, trim, door] = match style {
        HouseStyle::VictorianFlat | HouseStyle::Edwardian => pick_scheme(site, 51, &[
            [wood(3, 0), white, wood(1, 6)], [wood(14, 7), white, wood(0, 6)], [wood(3, 7), wood(3, 0), wood(10, 6)], [wood(8, 7), white, wood(1, 6)],
            [wood(14, 1), white, wood(3, 5)], [wood(2, 7), white, wood(14, 6)], [wood(4, 7), wood(3, 0), wood(1, 6)], [kind(WOOD, grey(3)), white, wood(0, 6)],
            [wood(14, 8), white, wood(3, 5)], [wood(0, 7), wood(3, 0), wood(1, 6)], [kind(WOOD, grey(1)), wood(14, 8), wood(1, 6)], [wood(3, 1), white, wood(10, 6)],
        ]),
        HouseStyle::ModernFlat => pick_scheme(site, 51, &[
            [kind(PLASTER, grey(2)), kind(STEEL, grey(11)), wood(2, 5)], [stucco(3, 0), kind(STEEL, grey(10)), wood(1, 5)],
            [kind(PLASTER, grey(6)), kind(STEEL, grey(12)), wood(2, 5)], [stucco(2, 7), kind(STEEL, grey(11)), wood(1, 6)],
        ]),
        _ => pick_scheme(site, 51, &[
            [stucco(3, 0), white, wood(1, 6)], [stucco(2, 0), white, wood(10, 6)], [stucco(3, 7), stucco(3, 0), wood(1, 6)], [stucco(1, 0), white, wood(1, 5)],
            [stucco(14, 0), white, wood(14, 6)], [stucco(9, 0), white, wood(1, 6)], [kind(PLASTER, grey(1)), stucco(3, 7), wood(0, 6)], [stucco(3, 1), stucco(3, 0), wood(2, 6)],
        ]),
    };
    let body = site.wall_colour().map_or(own, |c| kind(material(own), c));
    let sash = if look.frame != 0 { kind(WOOD, look.frame) } else if style == HouseStyle::ModernFlat { trim } else { pick_scheme(site, 52, &[white, white, kind(WOOD, grey(12))]) };
    let shaft = match style {
        HouseStyle::VictorianFlat => Grid { lights: 1, pier: 58, sill: 26, head: 18, set: 5, rail: 50, ledge: Some(trim), oriel: Some((2, 30)), ..Grid::PLAIN },
        HouseStyle::Edwardian => Grid { lights: 1, pier: 54, sill: 28, head: 20, set: 5, rail: 50, ledge: Some(trim), oriel: (site.choice(63) < 0.7).then_some((2, 28)), ..Grid::PLAIN },
        HouseStyle::ModernFlat => Grid { lights: 1, pier: 36, sill: 24, head: 16, set: 6, bars: 1, ..Grid::PLAIN },
        _ => Grid { lights: 1, pier: 56, sill: 30, head: 22, set: 6, bars: 1, rail: 70, ledge: Some(trim), oriel: (site.choice(63) < 0.4).then_some((2, 24)), ..Grid::PLAIN },
    };
    let bay = match style { HouseStyle::VictorianFlat => 104, HouseStyle::Edwardian => 112, HouseStyle::ModernFlat => 132, _ => 122 };
    let old = matches!(style, HouseStyle::VictorianFlat | HouseStyle::Edwardian);
    Design { dark: DARK_ROOM, tank: false,
        body, base: if old { body } else { toned(body, 1) }, trim, frame: sash, roof: kind(ROOFING, pick_scheme(site, 55, &[grey(6), grey(8), grey(10), colour(2, 9)])), plant: toned(body, 1),
        metal: kind(STEEL, grey(11)), glass: colour(13, 9), storey: if old { 126 } else { 114 }, street: 112, bay, corner: 20, shaft, base_storeys: 0,
        base_grid: shaft, top_storeys: 0, top_grid: shaft, belt: old.then_some((8, 5)), crown: if old { Crown::Cornice(18) } else { Crown::Parapet(18) },
        step: Crown::Parapet(16), sides_open: false, open_street: false, to_ground: false, ground: Ground::Home { garage: true }, door,
    }
}

fn works(site: &Site, look: &Look) -> Design {
    let brick = |h, t| kind(BRICK, colour(h, t));
    // (Cement laid on by hand and painted, not slabs of concrete.)
    let plain = |c| kind(PLASTER, c);
    let body = walls(site, &[brick(1, 8), brick(2, 8), plain(grey(2)), plain(grey(4)), plain(colour(3, 0)), plain(colour(3, 7)), plain(colour(2, 7)), brick(1, 9)]);
    let trim = trims(site, body, look);
    let frame = kind(STEEL, if look.frame != 0 { look.frame } else { pick_scheme(site, 52, &[grey(11), colour(10, 9), grey(4)]) });
    // A lot of 25 feet has a door and a bay for the van.
    let bay = if site.width < 460 { 140 } else { pick_scheme(site, 57, &[160, 176, 196, 220]) };
    // Factory sash: many small panes from post to post.
    let shaft = Grid { lights: 1, pier: 44, sill: 44, head: 30, set: 7, bars: 4, rail: 50, sash: 2, ledge: Some(trim), ..Grid::PLAIN };
    Design { dark: DARK_ROOM, tank: false,
        body, base: body, trim, frame, roof: kind(ROOFING, pick_scheme(site, 55, &[grey(3), grey(5), grey(8)])), plant: kind(STEEL, grey(5)), metal: kind(STEEL, pick_scheme(site, 56, &[grey(4), grey(7), colour(10, 9), colour(14, 9)])),
        glass: colour(12, 9), storey: 168, street: 200, bay, corner: 24, shaft, base_storeys: 0, base_grid: shaft, top_storeys: 0, top_grid: shaft,
        belt: None, crown: Crown::Parapet(26), step: Crown::Parapet(20), sides_open: false, open_street: false, to_ground: false, ground: Ground::Works, door: kind(STEEL, grey(8)),
    }
}

/// A front door where nothing else is said of it.
pub const METAL: Kind = kind(STEEL, grey(11));
/// How much of a floor shows on a front.
const SLAB_SHOWN: i16 = 10;
