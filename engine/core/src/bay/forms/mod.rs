//! Architectural forms (#2580): what kind of building stands on a lot, one file for each.
//!
//! The survey gives a building its outline, height, ground and doors. Its form decides the rest of the street fronts:
//! where the windows go, how the wall is made and what stands out from it. Everything here is a pure function of a
//! place on one wall, in cells of 10 cm, so a front is the same in every tile, thread and session that draws it.
//!
//! What a form may count on, and must keep:
//! * A shop's front (`frontage::Shop`) is laid before the form is asked. It owns the wall from the pavement to its belt,
//!   with piers between its sections that carry the wall above. A form never opens, moves or rests on a shop window.
//! * Garages, stoops and entries that the survey placed are cut first too.
//! * Storeys are `Wall::floor`, `fy` and `storey`, never `Building::storey`: the survey's roof line rarely falls on a whole
//!   number of storeys, so each wall divides its own height evenly between its first floor and its cornice (`crown`).
//! * `relief` may reach `OUT` cells from the wall and no lower than the clearance over the pavement (`Wall::clear`).

use super::architecture::Scheme;
use super::*;

#[allow(dead_code, reason = "shared pieces that the forms still to be drawn use")]
pub(super) mod parts;
pub(super) mod joinery;
mod italianate;
mod stick;
mod queen_anne;
mod edwardian_flats;
mod edwardian_shops;
mod workers_cottage;
mod stucco_row;
mod marina_house;
mod marina_apartments;
mod mission_revival;
mod apartment_house;
mod residential_hotel;
mod commercial_row;
mod terracotta_office;
mod curtain_wall;
mod brick_warehouse;
mod concrete_loft;
mod midcentury_apartments;
mod midcentury_house;
mod modern_infill;
mod terraced_block;
mod chinatown_association;
mod chinatown_shops;
mod industrial_shed;
mod supermarket;
mod big_box;
mod bank_hall;
mod car_showroom;
mod garage_building;
mod church;
mod school;

/// The kinds of building. The numbers are the pack's (`engine/sf/architecture/forms.json` holds the same list), so add
/// at the end and never renumber.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
pub(super) enum Form {
    /// The front every building had before: the pack gives it colours only.
    #[default]
    Plain = 0,
    Italianate = 1,
    Stick = 2,
    QueenAnne = 3,
    EdwardianFlats = 4,
    EdwardianShops = 5,
    WorkersCottage = 6,
    StuccoRow = 7,
    MarinaHouse = 8,
    MarinaApartments = 9,
    MissionRevival = 10,
    ApartmentHouse = 11,
    ResidentialHotel = 12,
    CommercialRow = 13,
    TerracottaOffice = 14,
    CurtainWall = 15,
    BrickWarehouse = 16,
    ConcreteLoft = 17,
    MidcenturyApartments = 18,
    MidcenturyHouse = 19,
    ModernInfill = 20,
    TerracedBlock = 21,
    ChinatownAssociation = 22,
    ChinatownShops = 23,
    IndustrialShed = 24,
    Supermarket = 25,
    BigBox = 26,
    BankHall = 27,
    CarShowroom = 28,
    GarageBuilding = 29,
    Church = 30,
    School = 31,
}

const FORMS: [Form; 32] = {
    use Form::*;
    [
        Plain, Italianate, Stick, QueenAnne, EdwardianFlats, EdwardianShops, WorkersCottage, StuccoRow, MarinaHouse,
        MarinaApartments, MissionRevival, ApartmentHouse, ResidentialHotel, CommercialRow, TerracottaOffice, CurtainWall,
        BrickWarehouse, ConcreteLoft, MidcenturyApartments, MidcenturyHouse, ModernInfill, TerracedBlock,
        ChinatownAssociation, ChinatownShops, IndustrialShed, Supermarket, BigBox, BankHall, CarShowroom, GarageBuilding,
        Church, School,
    ]
};

impl Form {
    pub(super) fn of(n: u32) -> Option<Self> {
        FORMS.get(n as usize).copied()
    }

    /// Whether it is built of brick or concrete, whatever its front is faced with; the others are wood frames.
    pub(super) fn is_masonry(self) -> bool {
        use Form::*;
        matches!(self, ApartmentHouse | ResidentialHotel | CommercialRow | TerracottaOffice | CurtainWall | BrickWarehouse | ConcreteLoft
            | ChinatownAssociation | ChinatownShops | IndustrialShed | Supermarket | BigBox | BankHall | CarShowroom | GarageBuilding | Church | School)
    }
}

/// The front a form draws, or none where it has no file yet and keeps the ordinary one in its scheme's colours.
#[inline]
pub(super) fn front(form: Form) -> Option<&'static dyn Front> {
    match form {
        Form::Plain => None,
        Form::Italianate => italianate::FRONT,
        Form::Stick => stick::FRONT,
        Form::QueenAnne => queen_anne::FRONT,
        Form::EdwardianFlats => edwardian_flats::FRONT,
        Form::EdwardianShops => edwardian_shops::FRONT,
        Form::WorkersCottage => workers_cottage::FRONT,
        Form::StuccoRow => stucco_row::FRONT,
        Form::MarinaHouse => marina_house::FRONT,
        Form::MarinaApartments => marina_apartments::FRONT,
        Form::MissionRevival => mission_revival::FRONT,
        Form::ApartmentHouse => apartment_house::FRONT,
        Form::ResidentialHotel => residential_hotel::FRONT,
        Form::CommercialRow => commercial_row::FRONT,
        Form::TerracottaOffice => terracotta_office::FRONT,
        Form::CurtainWall => curtain_wall::FRONT,
        Form::BrickWarehouse => brick_warehouse::FRONT,
        Form::ConcreteLoft => concrete_loft::FRONT,
        Form::MidcenturyApartments => midcentury_apartments::FRONT,
        Form::MidcenturyHouse => midcentury_house::FRONT,
        Form::ModernInfill => modern_infill::FRONT,
        Form::TerracedBlock => terraced_block::FRONT,
        Form::ChinatownAssociation => chinatown_association::FRONT,
        Form::ChinatownShops => chinatown_shops::FRONT,
        Form::IndustrialShed => industrial_shed::FRONT,
        Form::Supermarket => supermarket::FRONT,
        Form::BigBox => big_box::FRONT,
        Form::BankHall => bank_hall::FRONT,
        Form::CarShowroom => car_showroom::FRONT,
        Form::GarageBuilding => garage_building::FRONT,
        Form::Church => church::FRONT,
        Form::School => school::FRONT,
    }
}

/// One building type. Every method is asked about one cell and must be cheap: no allocation, no loops over the wall.
pub(super) trait Front: Sync {
    /// The window this place on the wall belongs to, in the storey it is in. The caller fits it under the roof line and
    /// over a shop's sign or a rising pavement. Return none behind a projecting bay.
    fn opening(&self, w: &Wall) -> Option<Opening>;

    /// A cell of the wall itself, where it is not plain `body`: a belt, a panel, bricks, tiles. `Some(0)` cuts it away.
    /// Asked outside the openings only, to three cells deep.
    fn skin(&self, _w: &Wall) -> Option<Kind> {
        None
    }

    /// A cell that stands out from the wall, `w.far` cells from it: cornice, bay, hood, balcony.
    fn relief(&self, _w: &Wall) -> Option<Kind> {
        None
    }

    /// Whether a cell of the glass at this place is a bar of the sash. The ordinary one is a meeting rail across the
    /// middle, with a mullion for about every 1.1 m of width.
    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        parts::sash(o)
    }

    /// The bay whose width this place is in, if this wall has bays. `joinery.rs` draws them close by as flat faces.
    fn bay(&self, _w: &Wall) -> Option<joinery::Projection> {
        None
    }

    /// How many cells under the roof line the cornice and its frieze take. The storeys share the rest.
    fn crown(&self) -> i32 {
        3
    }

    /// How far the street wall rises over the surveyed roof line at `u` cells along a wall `long` cells wide.
    fn parapet(&self, _b: &Building, _u: f32, _long: f32) -> i32 {
        0
    }

    /// The most `parapet` ever returns.
    fn tallest_parapet(&self) -> i32 {
        0
    }
}

/// The curve over a window.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[allow(dead_code, reason = "for the forms still to be drawn")]
pub(super) enum Curve {
    #[default]
    Flat,
    Segmental,
    Round,
}

impl Curve {
    /// Whether a place in the opening's box is under the curve. `below` counts down from the head.
    pub(super) fn holds(self, mu: f32, half: f32, below: i32) -> bool {
        let x = (mu / half.max(1.0)).abs().min(1.0);
        match self {
            Self::Flat => true,
            Self::Segmental => below as f32 + 0.5 >= x * x * (half * 0.35).max(2.0),
            Self::Round => below as f32 + 0.5 >= half * (1.0 - (1.0 - x * x).sqrt()),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Opening {
    /// Counts the openings of one storey of one wall, so that each has its own light and curtains.
    pub(super) index: i32,
    /// Cells from the opening's middle, and half its width.
    pub(super) mu: f32,
    pub(super) half: f32,
    /// Sill and head, in cells from the storey's floor.
    pub(super) foot: i32,
    pub(super) head: i32,
    pub(super) curve: Curve,
}

/// The floor lines of one wall. The street storey ends at `first`, and `count` storeys share the height up to `top`.
#[derive(Clone, Copy, Debug)]
pub(super) struct Floors {
    first: i32,
    count: i32,
    top: i32,
}

impl Floors {
    pub(super) fn of(form: &dyn Front, b: &Building, p: &Probe) -> Self {
        let eave = super::street_faces::edge_eave(p.looks, b.eave_med) - b.base;
        let top = (eave - form.crown()).max(1);
        let storey = b.storey.max(20);
        let round = |v: i32| ((v + storey / 2) / storey).max(0);
        match p.shop {
            Some(shop) => {
                // Over the highest shop of this wall, so that one floor runs above them all.
                let first = shop.bay_base.max(p.house.high + frontage::Shop::HEIGHT + 1);
                if first < top { Self { first, count: round(top - first), top } } else { Self { first, count: 0, top: first } }
            }
            None => {
                let all = round(top).max(1);
                Self { first: top / all, count: all - 1, top }
            }
        }
    }

    /// Where a storey starts, in cells above the building's base.
    pub(super) fn line(&self, floor: i32) -> i32 {
        match floor {
            ..=0 => 0,
            f if self.count == 0 => self.first + (f - 1) * 1000,
            f => self.first + (f - 1) * (self.top - self.first) / self.count,
        }
    }

    pub(super) fn at(&self, up: i32) -> i32 {
        if up < self.first || self.count == 0 {
            return 0;
        }
        let guess = (up - self.first) * self.count / (self.top - self.first).max(1) + 1;
        let guess = if up >= self.line(guess + 1) { guess + 1 } else { guess };
        // The crown belongs to the last storey.
        guess.min(self.count)
    }

    pub(super) fn last(&self) -> i32 {
        self.count
    }
}

/// One place on a street wall.
pub(super) struct Wall<'a> {
    pub(super) b: &'a Building,
    pub(super) p: &'a Probe,
    pub(super) s: &'a Scheme,
    pub(super) floors: Floors,
    /// Cells above the building's own base.
    pub(super) up: i32,
    /// The surveyed roof line on the same scale. `parapet` rises above it.
    pub(super) eave: i32,
    /// Cells above the pavement in front of this place.
    pub(super) street: i32,
    /// Cells from the wall's face: outward in `relief`, inward in `skin`.
    pub(super) far: f32,
    /// The size of the cell being drawn, in cells: 1 near, 2 and more farther away.
    pub(super) size: i32,
}

/// Which of the lots a wall runs across this place is in.
#[derive(Clone, Copy, Debug)]
pub(super) struct Lot {
    pub(super) index: i32,
    pub(super) u: f32,
    pub(super) wide: f32,
}

impl<'a> Wall<'a> {
    pub(super) fn new(form: &dyn Front, b: &'a Building, p: &'a Probe, up: i32, top: i32, street: i32, far: f32, size: i32) -> Self {
        Self { b, p, s: &b.arch.scheme, floors: Floors::of(form, b, p), up, eave: top - parapet_at(b, p), street, far, size }
    }

    /// The storey: 0 is the street's.
    pub(super) fn floor(&self) -> i32 {
        self.floors.at(self.up)
    }

    /// The height of this storey's floor above the base, and the storey's own height.
    pub(super) fn bottom(&self) -> i32 {
        self.floors.line(self.floor())
    }

    pub(super) fn storey(&self) -> i32 {
        let floor = self.floor();
        self.floors.line(floor + 1).min(self.floors.top) - self.floors.line(floor)
    }

    /// Whether this is the storey under the cornice.
    pub(super) fn last(&self) -> bool {
        self.floor() == self.floors.last()
    }

    /// Cells above the floor of this storey.
    pub(super) fn fy(&self) -> i32 {
        self.up - self.bottom()
    }

    /// Cells below the roof line: 0 is the last cell of the wall, negative is parapet.
    pub(super) fn down(&self) -> i32 {
        self.eave - self.up
    }

    pub(super) fn along(&self) -> f32 {
        self.p.along
    }

    pub(super) fn long(&self) -> f32 {
        self.p.long
    }

    /// Cells to the nearer end of the wall.
    pub(super) fn end(&self) -> f32 {
        self.p.along.min(self.p.long - self.p.along)
    }

    /// Where things may start to stand out over the pavement: the floor over a shop, or the first floor line that is
    /// clear of the pavement along this whole lot, which on a hill may be the second.
    pub(super) fn first(&self) -> i32 {
        if self.p.shop.is_some() {
            return self.floors.line(1);
        }
        let clear = self.p.house.high + 24;
        (1..=self.floors.last()).map(|f| self.floors.line(f)).find(|&y| y >= clear).unwrap_or(self.floors.top)
    }

    /// Whether a car goes in at the street storey: it takes the place of the windows there.
    pub(super) fn garage(&self) -> bool {
        self.p.house.garage.is_some() || self.p.looks >> 24 & 4 != 0
    }

    /// Whether a thing standing out here clears a person on the pavement.
    pub(super) fn clear(&self) -> bool {
        self.street >= 26
    }

    /// Divides a long wall into lots of about `wide` cells. A San Francisco lot is 25 feet, 76 cells.
    pub(super) fn lot(&self, wide: f32) -> Lot {
        let n = (self.p.long / wide).round().max(1.0);
        let each = self.p.long / n;
        let index = (self.p.along / each).floor().clamp(0.0, n - 1.0);
        Lot { index: index as i32, u: self.p.along - index * each, wide: each }
    }

    /// Which of `n` equal parts of a span of `wide` cells `u` is in, and how far it is from that part's middle.
    pub(super) fn part(u: f32, wide: f32, n: i32) -> (i32, f32) {
        let each = wide / n.max(1) as f32;
        let i = (u / each).floor().clamp(0.0, (n.max(1) - 1) as f32);
        (i as i32, u - (i + 0.5) * each)
    }

    #[allow(dead_code, reason = "for the forms still to be drawn")]
    /// A number of this building's own. The same `salt` always gives the same one.
    pub(super) fn roll(&self, salt: i32) -> u32 {
        style_c_key(self.b).rotate_left(7) ^ hash(salt, i32::from(self.b.arch.variant), 0x2580)
    }
}

/// How far the wall at this place rises over the surveyed roof line. Only over a street, where the eave was measured.
#[inline]
pub(super) fn parapet_at(b: &Building, p: &Probe) -> i32 {
    if !b.arch.listed || p.looks & 130 != 130 {
        return 0;
    }
    front(b.arch.form).map_or(0, |f| f.parapet(b, p.along, p.long))
}

/// The roof and the top of the wall at a place inside the outline. The parapet is a wall three cells thick along the
/// street, and the roof behind it stays as it was surveyed.
#[inline]
pub(super) fn raise(b: &Building, p: &Probe, roof: i32, wall_top: i32, pitched: bool, size: i32) -> (i32, i32) {
    if p.far >= 3.0 * size as f32 || pitched || (roof - wall_top).abs() > 4 {
        return (roof, wall_top);
    }
    let rise = parapet_at(b, p);
    (roof + rise, wall_top + rise)
}

/// Whether a building's street walls are drawn by a form, and not by the ordinary rules and the page's painted trim.
#[inline]
pub(super) fn drawn(b: &Building) -> bool {
    b.arch.listed && b.storey <= 60 && front(b.arch.form).is_some()
}

/// The form of a street wall, if it draws its own.
#[inline]
pub(super) fn of(b: &Building, p: &Probe) -> Option<&'static dyn Front> {
    if !b.arch.listed || p.looks & 3 != 3 || p.long < 8.0 || b.storey > 60 {
        return None;
    }
    front(b.arch.form)
}

/// Fits a form's opening under the roof line, over the shop below it and above a pavement that climbs past its sill.
pub(super) fn layout(form: &dyn Front, w: &Wall) -> Option<WindowBay> {
    let o = form.opening(w)?;
    let (b, p) = (w.b, w.p);
    let bottom = w.bottom();
    let belt = p.house.lintel.or_else(|| p.shop.map(|s| s.belt));
    let mut foot = belt.map_or(o.foot, |belt| o.foot.max(belt + 4 - bottom));
    if p.house.sill > 0 {
        foot = foot.max(p.house.sill - bottom);
    }
    let head = o.head.min(w.eave - form.crown().max(3) - 1 - bottom);
    Some(WindowBay {
        floor: w.floor(),
        fy: w.fy(),
        bay: o.index,
        mu: o.mu,
        half: o.half,
        bay_half_cap: o.half + 2.0,
        eff_foot: foot,
        eff_head: head,
        door: 0,
        // Two tiles number the same wall differently. Its place in the outline is the same in both.
        window_side: p.side.wrapping_sub(b.first as u32),
        has_opening: head - foot >= 9 && o.half >= SLIMMEST_SASH,
        curve: o.curve,
    })
}

#[cfg(test)]
#[path = "../tests/forms.rs"]
mod tests;
