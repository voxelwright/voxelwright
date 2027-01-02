//! The record a whole building is made from (`HSE1`, behind the place's rules in their pack).
//!
//! ```text
//! 'HSE1'  u32 houses
//! house   u64 the survey's outline it stands in for (`key`)
//!         i32 corner x, corner z (cm)   i32 turn (millionths of a radian)   i32 foot (cells)
//!         u16 width, depth (cm)   u8 style (0..=10)   u8 floors over the street storey (0..=10)
//!         u8 sides on a street   u8 trade (0..=4)   u8 colours (255: by the seed)
//!         u8 wall_ci (0: scheme, 1..=247: palette)   u8 eave_2dm (0: default, 20 cm steps)   u8 detail_flags
//!         u32 seed   i16 × 4 × 9 the ground along each side, cm over the foot
//! ```
//! Sides are front, left, right, back; their heights run with `a` (front and back) or `o` (left and right).
//! A home told as two storeys under an eave of 9 m is read as three (`Site::count_the_missed_storey`).

use super::form::{self, FarWall, Form};
use super::heads::Roofs;
use std::sync::Arc;

/// Heights told along each side.
pub const KNOTS: usize = 9;
/// What is at the pavement: grocery/retail, garages, formal lobby, café, or raised residential stoop.
pub const GROCERY: u8 = 0;
pub const GARAGES: u8 = 1;
pub const LOBBY: u8 = 2;
pub const CAFE: u8 = 3;
pub const STOOP: u8 = 4;
/// Highest valid surveyed wall palette byte (`248..=255` are reserved for glazing).
pub const MAX_WALL_CI: u8 = 247;
/// Highest valid upper-storey count over the ground floor (`0` = 1-storey, `10` = 11-storey tower).
pub const MAX_FLOORS: u8 = 10;
/// Bitfield shifts and flags in `HSE1` byte 35 (`detail_flags`).
pub const DETAIL_BAY_SHIFT: u8 = 0;
pub const DETAIL_ROOF_SHIFT: u8 = 2;
pub const DETAIL_WINDOW_SHIFT: u8 = 4;
pub const DETAIL_FIRE_ESCAPE: u8 = 1 << 6;
pub const DETAIL_DARK_BASE: u8 = 1 << 7;
/// Maximum whole-building records accepted in a single `HSE1`/`HSX1`/`HSX2` section (#2580).
/// San Francisco has ~184,000 building outlines; 524,288 gives ample headroom while bounding wire allocations.
pub const MAX_HOUSES: usize = 524_288;
pub const HOUSE_BYTES: usize = 40 + 2 * 4 * KNOTS;
/// From the street up to the eave, quarter cells: 9.0 m, where a home over garages or a lobby has three storeys. Of 299 of
/// them in San Francisco with an eave 9 to 11 m over the street, OpenStreetMap's mappers counted three or more in 282
/// (#3295). Raised Victorians, shops and offices do reach it with two.
const THREE_STOREY_HOME_EAVE: f32 = 360.0;
/// Byte width of one legacy `HSX1` extension record (8 bytes/house, decoded cleanly for backward compatibility).
pub const HSX1_BYTES: usize = 8;
/// Byte width of one enlarged `HSX2` extension record (16 bytes/house, aligned 1:1 with `HSE1`).
pub const HOUSE_EXTRAS_BYTES: usize = 16;

/// Extended architectural ornament bitflags in `HouseExtras::ornament` (`HSX1`/`HSX2` byte 1).
pub const ORN_PILASTERS: u8 = 1 << 0;
pub const ORN_ARCHED_LINTELS: u8 = 1 << 1;
pub const ORN_SPANDREL_PANELS: u8 = 1 << 2;
pub const ORN_AWNING: u8 = 1 << 3;
pub const ORN_TWIN_BAYS: u8 = 1 << 4;
pub const ORN_RECESSED_ENTRY: u8 = 1 << 5;
pub const ORN_SECONDARY_WING: u8 = 1 << 6;
pub const ORN_WARM_TRIM: u8 = 1 << 7;

/// Second architectural ornament / socket bitflags in `HouseExtras::ornament2` (`HSX2` byte 10).
pub const ORN2_RAILING: u8 = 1 << 0;
pub const ORN2_FASCIA: u8 = 1 << 1;
pub const ORN2_BLADE: u8 = 1 << 2;
pub const ORN2_BRACKET: u8 = 1 << 3;
pub const ORN2_PLANT: u8 = 1 << 4;
pub const ORN2_BALCONY: u8 = 1 << 5;
pub const ORN2_SHUTTERS: u8 = 1 << 6;

/// Extended roofline geometry encoded in `HouseExtras::roof_extra` (`HSX1`/`HSX2` byte 0).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum RoofExtra {
    #[default]
    Auto = 0,
    /// Full-width triangular front gable wall, raking bracketed eaves, pitched roof planes, and attic window.
    GablePeak = 1,
    /// Classical centered triangular pediment crest rising above a bracketed cornice.
    Pediment = 2,
    /// Steep dark-slate mansard attic roof skirt with dormers and iron cresting.
    Mansard = 3,
    /// Four-sided hipped roof (reserved).
    Hipped = 4,
    /// Spanish / Mediterranean overhanging terracotta barrel-tile eave skirt.
    TileEave = 5,
    /// Spanish / Mission Revival curved scalloped central parapet with terracotta coping.
    ShapedParapet = 6,
    /// Upturned corner eave / pagoda trim (reserved).
    PagodaEave = 7,
}

impl RoofExtra {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::GablePeak,
            2 => Self::Pediment,
            3 => Self::Mansard,
            4 => Self::Hipped,
            5 => Self::TileEave,
            6 => Self::ShapedParapet,
            7 => Self::PagodaEave,
            _ => Self::Auto,
        }
    }

    /// Whether this roofline extra currently has dedicated 3D voxel geometry implemented.
    #[inline]
    pub const fn is_drawn(self) -> bool {
        matches!(self, Self::Auto | Self::GablePeak | Self::Pediment | Self::Mansard | Self::TileEave | Self::ShapedParapet)
    }
}

/// Composite ground-floor bay pattern encoded in `HouseExtras::ground_pattern` (`HSX2` byte 6).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum GroundPattern {
    #[default]
    Auto = 0,
    /// Split ground floor: street-level garage bay(s) beside a raised residential stair stoop entry.
    GarageStoop = 1,
    /// Open recessed entrance courtyard / archway portal.
    Court = 2,
    /// Commercial storefront bay(s) paired with a wide residential stair entrance.
    ShopStair = 3,
}

impl GroundPattern {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::GarageStoop,
            2 => Self::Court,
            3 => Self::ShopStair,
            _ => Self::Auto,
        }
    }
}

/// Independent side-street ground treatment encoded in `HouseExtras::side_ground` (`HSX2` byte 7).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum SideGround {
    #[default]
    Auto = 0,
    /// Solid masonry plinth wall with high clerestory openings only.
    Plain = 1,
    /// Residential framed ground windows along the side street.
    Windows = 2,
    /// Side-street garage bay(s).
    Garages = 3,
    /// Commercial storefront bays wrapping the side street.
    Shop = 4,
}

impl SideGround {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Plain,
            2 => Self::Windows,
            3 => Self::Garages,
            4 => Self::Shop,
            _ => Self::Auto,
        }
    }
}

/// Decoupled exterior wall cladding material encoded in `HouseExtras::cladding` (`HSX2` byte 8).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Cladding {
    #[default]
    Auto = 0,
    Brick = 1,
    Stucco = 2,
    Clapboard = 3,
    Slats = 4,
    Concrete = 5,
    Stone = 6,
}

impl Cladding {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Brick,
            2 => Self::Stucco,
            3 => Self::Clapboard,
            4 => Self::Slats,
            5 => Self::Concrete,
            6 => Self::Stone,
            _ => Self::Auto,
        }
    }
}

/// Extended projecting bay shape encoded in `HouseExtras::bay_extra` (`HSX2` byte 9).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum BayExtra {
    #[default]
    Auto = 0,
    Round = 1,
    Turret = 2,
    Recessed = 3,
}

impl BayExtra {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Round,
            2 => Self::Turret,
            3 => Self::Recessed,
            _ => Self::Auto,
        }
    }
}

/// Pedestrian entry portal override encoded in `HouseExtras::entry_style` (`HSX2` byte 11).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum EntryStyle {
    #[default]
    Auto = 0,
    Standard = 1,
    DecoPortal = 2,
    ModernSide = 3,
    ArchedPortal = 4,
    RecessedAlcove = 5,
}

impl EntryStyle {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Standard,
            2 => Self::DecoPortal,
            3 => Self::ModernSide,
            4 => Self::ArchedPortal,
            5 => Self::RecessedAlcove,
            _ => Self::Auto,
        }
    }
}

/// Extended upper-storey window style encoded in `HouseExtras::win_extra` (`HSX2` byte 13).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum WindowExtra {
    #[default]
    Auto = 0,
    FullHeight = 1,
    Tripartite = 2,
    Arched = 3,
}

impl WindowExtra {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::FullHeight,
            2 => Self::Tripartite,
            3 => Self::Arched,
            _ => Self::Auto,
        }
    }
}

/// Optional per-house extended architectural grammar (`HSX2` section: 16 bytes/house, backward-compatible with 8-byte `HSX1`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HouseExtras {
    /// Byte 0: Extended roofline override (`RoofExtra`: `0 = Auto`, `1 = GablePeak`, `2 = Pediment`, `3 = Mansard`, ...).
    pub roof_extra: u8,
    /// Byte 1: Facade ornament bitmask (`ORN_*`).
    pub ornament: u8,
    /// Byte 2: Explicit upper window/bay column count (`0 = auto`, `1..=8`).
    pub bay_cols: u8,
    /// Byte 3: Sampled trim/pilaster colour palette index (`0 = auto`, `1..=247`).
    pub trim_ci: u8,
    /// Byte 4: Bitmask of sides (`FRONT=1, LEFT=2, RIGHT=4, BACK=8`) abutting a sibling wing of the same building.
    pub wing_seams: u8,
    /// Byte 4, high half: the sides that look on a yard, with nothing against them. They have windows and no street.
    pub yards: u8,
    /// Byte 5: Ground-floor storefront bay count hint (`0 = auto`, `1..=6`).
    pub shop_bays: u8,
    /// Byte 6: Composite ground-floor pattern (`GroundPattern`: `0 = Auto`, `1 = GarageStoop`, `2 = Court`, `3 = ShopStair`).
    pub ground_pattern: u8,
    /// Byte 7: Independent side-street ground treatment (`SideGround`).
    pub side_ground: u8,
    /// Byte 8: Decoupled exterior wall cladding material (`Cladding`).
    pub cladding: u8,
    /// Byte 9: Extended bay shape (`BayExtra`: `0 = Auto`, `1 = Round`, `2 = Turret`, `3 = Recessed`).
    pub bay_extra: u8,
    /// Byte 10: Second facade ornament / socket bitmask (`ORN2_*`: railings, fascia, blade, brackets, plants, balconies, shutters).
    pub ornament2: u8,
    /// Byte 11: Independent entry portal override (`EntryStyle`).
    pub entry_style: u8,
    /// Byte 12: Ground plinth/base colour palette index (`0 = auto`, `1..=247`).
    pub base_ci: u8,
    /// Byte 13: Extended upper window override (`WindowExtra`).
    pub win_extra: u8,
    /// Byte 14: measured gable rise from the requested eave in 10 cm cells.
    /// Zero preserves the style's roof.
    pub gable_rise_dm: u8,
    /// Byte 15 requests one dwelling with a private stair. Zero keeps the style's usual plan.
    pub single_home: bool,
    /// Byte 15 over its lowest bit: how light the roof is in the aerial picture, 1 (near white) to 15 (black), and 0 where
    /// that was not measured.
    pub roof_light: u8,
}

/// A set of sides as it is in the house's mirror image: left for right.
pub const fn mirrored_sides(s: u8) -> u8 {
    (s & 0b1001) | ((s & 0b10) << 1) | ((s & 0b100) >> 1)
}

impl HouseExtras {
    pub const DEFAULT: Self = Self {
        roof_extra: 0,
        ornament: 0,
        bay_cols: 0,
        trim_ci: 0,
        wing_seams: 0,
        yards: 0,
        shop_bays: 0,
        ground_pattern: 0,
        side_ground: 0,
        cladding: 0,
        bay_extra: 0,
        ornament2: 0,
        entry_style: 0,
        base_ci: 0,
        win_extra: 0,
        gable_rise_dm: 0,
        single_home: false,
        roof_light: 0,
    };

    #[inline]
    pub const fn is_default(&self) -> bool {
        self.roof_extra == 0
            && self.ornament == 0
            && self.bay_cols == 0
            && self.trim_ci == 0
            && self.wing_seams == 0
            && self.yards == 0
            && self.shop_bays == 0
            && self.ground_pattern == 0
            && self.side_ground == 0
            && self.cladding == 0
            && self.bay_extra == 0
            && self.ornament2 == 0
            && self.entry_style == 0
            && self.base_ci == 0
            && self.win_extra == 0
            && self.gable_rise_dm == 0
            && !self.single_home
            && self.roof_light == 0
    }

    #[inline]
    pub const fn has(&self, flag: u8) -> bool {
        self.ornament & flag != 0
    }

    #[inline]
    pub const fn has2(&self, flag: u8) -> bool {
        self.ornament2 & flag != 0
    }

    #[inline]
    pub const fn roof_kind(&self) -> RoofExtra {
        RoofExtra::from_u8(self.roof_extra)
    }

    #[inline]
    pub const fn ground_pattern_kind(&self) -> GroundPattern {
        GroundPattern::from_u8(self.ground_pattern)
    }

    #[inline]
    pub const fn side_ground_kind(&self) -> SideGround {
        SideGround::from_u8(self.side_ground)
    }

    #[inline]
    pub const fn cladding_kind(&self) -> Cladding {
        Cladding::from_u8(self.cladding)
    }

    #[inline]
    pub const fn bay_extra_kind(&self) -> BayExtra {
        BayExtra::from_u8(self.bay_extra)
    }

    #[inline]
    pub const fn entry_style_kind(&self) -> EntryStyle {
        EntryStyle::from_u8(self.entry_style)
    }

    #[inline]
    pub const fn win_extra_kind(&self) -> WindowExtra {
        WindowExtra::from_u8(self.win_extra)
    }

    #[inline]
    pub const fn seam_on(&self, side: usize) -> bool {
        (self.wing_seams >> side) & 1 != 0
    }

    #[inline]
    pub const fn trim_colour(&self) -> Option<u8> {
        if self.trim_ci == 0 {
            None
        } else if self.trim_ci <= MAX_WALL_CI {
            Some(self.trim_ci)
        } else {
            Some(MAX_WALL_CI)
        }
    }

    #[inline]
    pub const fn base_colour(&self) -> Option<u8> {
        if self.base_ci == 0 {
            None
        } else if self.base_ci <= MAX_WALL_CI {
            Some(self.base_ci)
        } else {
            Some(MAX_WALL_CI)
        }
    }

    #[inline]
    pub const fn mirrored(&self) -> Self {
        Self { wing_seams: mirrored_sides(self.wing_seams), yards: mirrored_sides(self.yards), ..*self }
    }

    #[inline]
    pub const fn encode_bytes(&self) -> [u8; HOUSE_EXTRAS_BYTES] {
        [
            self.roof_extra,
            self.ornament,
            self.bay_cols,
            self.trim_ci,
            self.wing_seams | self.yards << 4,
            self.shop_bays,
            self.ground_pattern,
            self.side_ground,
            self.cladding,
            self.bay_extra,
            self.ornament2,
            self.entry_style,
            self.base_ci,
            self.win_extra,
            self.gable_rise_dm,
            self.single_home as u8 | self.roof_light << 1,
        ]
    }

    #[inline]
    pub fn read_hsx1(b: &[u8; HSX1_BYTES]) -> Option<Self> {
        if b[3] > MAX_WALL_CI || b[4] > 15 || b[6] != 0 || b[7] != 0 {
            return None;
        }
        Some(Self {
            roof_extra: b[0],
            ornament: b[1],
            bay_cols: b[2],
            trim_ci: b[3],
            wing_seams: b[4],
            shop_bays: b[5],
            ..Self::DEFAULT
        })
    }

    #[inline]
    pub fn read(b: &[u8; HOUSE_EXTRAS_BYTES]) -> Option<Self> {
        if b[3] > MAX_WALL_CI || b[12] > MAX_WALL_CI || b[15] > 31 {
            return None;
        }
        if b[14] != 0 && (b[15] & 1 != 0 || b[0] != RoofExtra::GablePeak as u8 || !(10..=30).contains(&b[14])) {
            return None;
        }
        Some(Self {
            roof_extra: b[0],
            ornament: b[1],
            bay_cols: b[2],
            trim_ci: b[3],
            wing_seams: b[4] & 15,
            yards: b[4] >> 4,
            shop_bays: b[5],
            ground_pattern: b[6],
            side_ground: b[7],
            cladding: b[8],
            bay_extra: b[9],
            ornament2: b[10],
            entry_style: b[11],
            base_ci: b[12],
            win_extra: b[13],
            gable_rise_dm: b[14],
            single_home: b[15] & 1 != 0,
            roof_light: b[15] >> 1,
        })
    }
}

pub const FRONT: usize = 0;
pub const LEFT: usize = 1;
pub const RIGHT: usize = 2;
pub const BACK: usize = 3;

/// San Francisco whole-building architectural style encoded in byte 28 (`style`) of `HSE1` (#2580).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum HouseStyle {
    /// Post-1906 Edwardian flats over shops or garages (existing default, bit-for-bit stable).
    #[default]
    Edwardian = 0,
    /// 1907–1929 Chinatown / downtown brick commercial-over-shopfront with flat facade and deep recessed sash.
    BrickCommercial = 1,
    /// 1920s–1940s smooth cream/terracotta stucco apartment block with stepped parapet, tripartite windows, and formal portal.
    StuccoApartment = 2,
    /// Pre-1906 wood-frame horizontal clapboard flat with twin canted bays, tall narrow sash, raised stoop, and gabled crest.
    VictorianFlat = 3,
    /// Post-1945 midcentury/modern flat with flat concrete facade, low coping, wide ribbon windows, and ground garage + side entry.
    ModernFlat = 4,
    /// 1905–1941 masonry block of offices or flats: a stone base, plain shaft of single windows, a rich crown, steps in it.
    SteppedMasonry = 5,
    /// 1946–1972 block or slab with its frame on show: a grid of concrete or stone, or bands of it between long windows.
    PostwarGrid = 6,
    /// 1963–1985 office tower of dark metal, stone or bronze glass: upright fins or flush dark skin over an open ground floor.
    DarkOffice = 7,
    /// 1978–1999 tower in light stone panels: cut corners and steps, square windows, a crown that is a shape.
    PostmodernStone = 8,
    /// 1996 to now: a skin of glass from the ground to the top.
    GlassCurtain = 9,
    /// A block of many flats: balconies in stacks, plain walls between them.
    ResidentialSlab = 10,
    /// A workshop or a shed: brick, stucco or block between posts, factory sash high up, doors that roll.
    Works = 11,
}

impl HouseStyle {
    /// The styles that have a plan for a plain lot, in wire-code order (`0..=4`).
    pub const ALL: [Self; 5] = [
        Self::Edwardian,
        Self::BrickCommercial,
        Self::StuccoApartment,
        Self::VictorianFlat,
        Self::ModernFlat,
    ];

    /// Converts a raw `HSE1` style byte into a typed [`HouseStyle`], rejecting unknown reserved codes.
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Edwardian),
            1 => Some(Self::BrickCommercial),
            2 => Some(Self::StuccoApartment),
            3 => Some(Self::VictorianFlat),
            4 => Some(Self::ModernFlat),
            5 => Some(Self::SteppedMasonry),
            6 => Some(Self::PostwarGrid),
            7 => Some(Self::DarkOffice),
            8 => Some(Self::PostmodernStone),
            9 => Some(Self::GlassCurtain),
            10 => Some(Self::ResidentialSlab),
            11 => Some(Self::Works),
            _ => None,
        }
    }

    #[inline]
    pub const fn as_u8(self) -> u8 {
        self as u8
    }
}

/// Ground-floor street use encoded in byte 31 (`trade`) of `HSE1` (#2580).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum HouseTrade {
    /// Retail/grocery shopfront with breakable display glass, recessed door, checkout counter, and stocked shelves.
    #[default]
    Grocery = 0,
    /// Ground-floor garage doors plus residential side/central entry and interior parking/storage hall.
    Garages = 1,
    /// Formal apartment/office lobby: recessed glass entry portal, stone surround, reception/mailboxes, elevator core, stairs.
    Lobby = 2,
    /// Café/restaurant shopfront: wide street glazing, espresso bar counter, dining tables/stools, pendant lights.
    Cafe = 3,
    /// Raised residential stoop stair entry with parlor-level rooms.
    Stoop = 4,
}

impl HouseTrade {
    /// All supported ground-floor trades in wire-code order (`0..=4`).
    pub const ALL: [Self; 5] = [Self::Grocery, Self::Garages, Self::Lobby, Self::Cafe, Self::Stoop];

    /// Converts a raw `HSE1` trade byte into a typed [`HouseTrade`], rejecting unknown codes (`> 4`).
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Grocery),
            1 => Some(Self::Garages),
            2 => Some(Self::Lobby),
            3 => Some(Self::Cafe),
            4 => Some(Self::Stoop),
            _ => None,
        }
    }

    #[inline]
    pub const fn as_u8(self) -> u8 {
        self as u8
    }
}

/// Architectural bay window override packed in `detail_flags` bits `0..2`.
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum BayOverride {
    #[default]
    StyleDefault = 0,
    None = 1,
    Canted = 2,
    Square = 3,
}

impl BayOverride {
    #[inline]
    pub const fn from_bits(v: u8) -> Self {
        match v & 0b11 {
            1 => Self::None,
            2 => Self::Canted,
            3 => Self::Square,
            _ => Self::StyleDefault,
        }
    }

    #[inline]
    pub const fn as_bits(self) -> u8 {
        self as u8
    }
}

/// Architectural roofline edge override packed in `detail_flags` bits `2..4`.
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum RoofOverride {
    #[default]
    StyleDefault = 0,
    Flat = 1,
    Parapet = 2,
    Cornice = 3,
}

impl RoofOverride {
    #[inline]
    pub const fn from_bits(v: u8) -> Self {
        match v & 0b11 {
            1 => Self::Flat,
            2 => Self::Parapet,
            3 => Self::Cornice,
            _ => Self::StyleDefault,
        }
    }

    #[inline]
    pub const fn as_bits(self) -> u8 {
        self as u8
    }
}

/// Architectural upper-storey window style override packed in `detail_flags` bits `4..6`.
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum WindowOverride {
    #[default]
    StyleDefault = 0,
    Sash = 1,
    Grouped = 2,
    Ribbon = 3,
}

impl WindowOverride {
    #[inline]
    pub const fn from_bits(v: u8) -> Self {
        match v & 0b11 {
            1 => Self::Sash,
            2 => Self::Grouped,
            3 => Self::Ribbon,
            _ => Self::StyleDefault,
        }
    }

    #[inline]
    pub const fn as_bits(self) -> u8 {
        self as u8
    }
}

/// Packs typed architectural detail overrides into the `HSE1` byte 35 (`detail_flags`) bitfield.
#[inline]
pub const fn pack_detail_flags(bay: BayOverride, roof: RoofOverride, window: WindowOverride, fire_escape: bool, dark_base: bool) -> u8 {
    (bay.as_bits() << DETAIL_BAY_SHIFT)
        | (roof.as_bits() << DETAIL_ROOF_SHIFT)
        | (window.as_bits() << DETAIL_WINDOW_SHIFT)
        | if fire_escape { DETAIL_FIRE_ESCAPE } else { 0 }
        | if dark_base { DETAIL_DARK_BASE } else { 0 }
}

/// An outline's bounds in one number: 21 bits for each corner's west and north, 11 for its width and depth, in cells.
/// Two buildings share one only where they share all four, or where both are over 204 m long.
pub fn key(low: [i32; 2], high: [i32; 2]) -> u64 {
    let corner = |v: i32| ((v + (1 << 20)).clamp(0, (1 << 21) - 1)) as u64;
    let size = |i: usize| (high[i] - low[i]).clamp(0, 2047) as u64;
    corner(low[0]) << 43 | corner(low[1]) << 22 | size(0) << 11 | size(1)
}

/// One side of a lot: `long` from `from` along `way`, the lot on its `inward` side.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LotLine {
    pub from: [f32; 2],
    pub way: [f32; 2],
    pub inward: [f32; 2],
    pub long: f32,
    /// Whether it lies on a street, or against a neighbour.
    pub street: bool,
}

/// How far inside a lot a place is, in cells; less than 0 outside.
pub fn lot_depth(lines: &[LotLine], [x, z]: [f32; 2]) -> f32 {
    let (mut near2, mut within) = (f32::INFINITY, false);
    for l in lines {
        let ([dx, dz], [wx, wz]) = ([x - l.from[0], z - l.from[1]], l.way);
        let t = (dx * wx + dz * wz).clamp(0.0, l.long);
        let ex = dx - wx * t;
        let ez = dz - wz * t;
        near2 = near2.min(ex * ex + ez * ez);
        // Whether the line east of the place crosses this side.
        let end = dz - wz * l.long;
        if (dz >= 0.0) != (end >= 0.0) && dx < wx * dz / wz {
            within = !within;
        }
    }
    let near = near2.sqrt();
    if within { near } else { -near }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Site {
    /// The survey's outline that this house stands in for.
    pub key: u64,
    /// The lot's front corner, cm of the world, and which way its front runs.
    pub corner: [i32; 2],
    pub turn: i32,
    /// The height its own zero is at, in cells.
    pub foot: i32,
    /// The lot, quarter cells.
    pub width: i16,
    pub depth: i16,
    pub style: u8,
    pub floors: u8,
    /// Bit i: side i stands on a street.
    pub streets: u8,
    pub trade: u8,
    /// Which of its style's colours it is painted in; 255 leaves it to the seed.
    pub scheme: u8,
    /// Exact surveyed/calibrated wall colour palette byte (`0` = style scheme/seed; `1..=247` = palette index).
    pub wall_ci: u8,
    /// Measured lidar eave height above `foot` in 20 cm steps (`0` = style default; `1..=255` => `0.2..51.0 m`).
    pub eave_2dm: u8,
    /// Architectural detail override bitfield (bay, roof, window, fire escape, dark base; `0` = legacy style defaults).
    pub detail_flags: u8,
    pub seed: u32,
    ground: [[i16; KNOTS]; 4],
    /// Optional extended architectural grammar from trailing `HSX1` section (all zeros when absent).
    pub extras: HouseExtras,
    /// The outline and the masses of a building that is no plain lot (`HSV1`, form.rs).
    pub form: Option<Arc<Form>>,
    /// Runtime rule (`ANC1`): wide commercial building occupied by a single anchor tenant (#3232).
    pub single_tenant: bool,
}

impl Site {
    /// A corner lot of 18 by 21 metres on level ground.
    #[cfg(test)]
    pub(crate) fn level(corner: [i32; 2], turn: i32, foot: i32) -> Self {
        Self {
            key: 1, corner, turn, foot, width: 720, depth: 840, style: 0, floors: 3, streets: 0b11, trade: 0,
            scheme: 255, wall_ci: 0, eave_2dm: 0, detail_flags: 0, seed: 1909, ground: [[0; KNOTS]; 4],
            extras: HouseExtras::DEFAULT,
            form: None,
            single_tenant: false,
        }
    }

    /// Typed architectural style for this site, gracefully defaulting unknown raw values to [`HouseStyle::Edwardian`].
    #[inline]
    pub const fn house_style(&self) -> HouseStyle {
        match HouseStyle::from_u8(self.style) {
            Some(s) => s,
            None => HouseStyle::Edwardian,
        }
    }

    /// Typed ground-floor trade for this site, gracefully defaulting unknown raw values to [`HouseTrade::Grocery`].
    #[inline]
    pub const fn house_trade(&self) -> HouseTrade {
        match HouseTrade::from_u8(self.trade) {
            Some(t) => t,
            None => HouseTrade::Grocery,
        }
    }

    /// Surveyed wall palette index when overridden (`1..=247`), or `None` to use the style scheme/seed.
    #[inline]
    pub const fn wall_colour(&self) -> Option<u8> {
        if self.wall_ci == 0 {
            None
        } else if self.wall_ci <= MAX_WALL_CI {
            Some(self.wall_ci)
        } else {
            Some(MAX_WALL_CI)
        }
    }

    /// Measured lidar eave height above `foot` in quarter cells (`eave_2dm * 8`), or `None` when `eave_2dm == 0`.
    #[inline]
    pub const fn eave_q(&self) -> Option<i16> {
        if self.eave_2dm == 0 {
            None
        } else {
            Some(self.eave_2dm as i16 * 8)
        }
    }

    /// Whether its front is one that the bake gives to homes. The use itself is not in the record. Of the baked city's garage
    /// fronts 0.4 % are of shops and offices, of its lobbies with bays over the street 0.5 %, and of those with grouped
    /// windows under a cornice none.
    fn is_home_by_its_front(&self) -> bool {
        match self.house_trade() {
            HouseTrade::Garages => true,
            HouseTrade::Lobby => match self.bay_override() {
                BayOverride::Canted | BayOverride::Square => true,
                BayOverride::StyleDefault | BayOverride::None => {
                    self.roof_override() == RoofOverride::Cornice && self.window_override() == WindowOverride::Grouped
                }
            },
            HouseTrade::Grocery | HouseTrade::Cafe | HouseTrade::Stoop => false,
        }
    }

    /// Counts the storey that the city's records missed (#3295). The bake took half the fall of the whole lot off the eave
    /// to guess how high it stands over the street. Where the hill climbs behind the house that is wrong: homes of 9 m were
    /// told as two storeys, and both were stretched up to the eave.
    ///
    /// The third goes in only where three fit under the measured eave, so the roof never rises over it. What stays as it
    /// was told: a shop, an office and a raised stoop, whose two storeys can be this tall; a gable, whose measured eave may
    /// be its ridge; a wing, which has the storeys of the building it belongs to; and a private house, whose plan is for two.
    fn count_the_missed_storey(&mut self) {
        use super::common::{MIN_GROUND_H, MIN_UPPER_Q, STOOP_RISE};
        let Some(eave) = self.eave_q() else { return };
        let plain = matches!(
            self.house_style(),
            HouseStyle::Edwardian | HouseStyle::StuccoApartment | HouseStyle::VictorianFlat | HouseStyle::ModernFlat
        ) && self.form.is_none();
        let gabled = matches!(self.extras.roof_kind(), RoofExtra::GablePeak | RoofExtra::Mansard);
        let wing = self.extras.wing_seams != 0 || self.extras.has(ORN_SECONDARY_WING);
        if self.floors != 1 || !plain || gabled || wing || self.extras.single_home || !self.is_home_by_its_front() {
            return;
        }
        let mut front = self.ground[FRONT];
        front.sort_unstable();
        let street = f32::from(front[KNOTS / 2]) * 0.4;
        let highest = f32::from(front[KNOTS - 1]) * 0.4;
        let entry = if self.extras.ground_pattern_kind() == GroundPattern::GarageStoop { STOOP_RISE } else { 4 };
        let three = f32::from(entry + MIN_GROUND_H + 2 * MIN_UPPER_Q);
        if f32::from(eave) - street >= THREE_STOREY_HOME_EAVE && f32::from(eave) - highest >= three {
            self.floors = 2;
        }
    }

    #[inline]
    pub const fn bay_override(&self) -> BayOverride {
        BayOverride::from_bits(self.detail_flags >> DETAIL_BAY_SHIFT)
    }

    #[inline]
    pub const fn roof_override(&self) -> RoofOverride {
        RoofOverride::from_bits(self.detail_flags >> DETAIL_ROOF_SHIFT)
    }

    #[inline]
    pub const fn window_override(&self) -> WindowOverride {
        WindowOverride::from_bits(self.detail_flags >> DETAIL_WINDOW_SHIFT)
    }

    #[inline]
    pub const fn fire_escape(&self) -> bool {
        self.detail_flags & DETAIL_FIRE_ESCAPE != 0
    }

    #[inline]
    pub const fn dark_base(&self) -> bool {
        self.detail_flags & DETAIL_DARK_BASE != 0
    }

    /// Whether any of the `HSE1` bytes `33..=35` or `HSX1` extras carry non-zero architectural data.
    #[inline]
    pub const fn has_data_overrides(&self) -> bool {
        self.wall_ci != 0 || self.eave_2dm != 0 || self.detail_flags != 0 || !self.extras.is_default()
    }

    /// Whether this record matches the legacy Edwardian bit-identical contract (`bytes 33..35 == 0`, `HSX1` default, `floors >= 1`, `trade <= 1`).
    #[inline]
    pub const fn is_legacy_edwardian(&self) -> bool {
        matches!(self.house_style(), HouseStyle::Edwardian)
            && !self.has_data_overrides()
            && self.floors >= 1
            && (self.trade == GROCERY || (self.trade == GARAGES && self.streets & 0b10 == 0 && self.streets & 0b100 == 0))
    }

    /// The same lot seen in a mirror, `a` from its other corner.
    pub fn mirrored(&self) -> Self {
        let mut ground = [self.ground[FRONT], self.ground[RIGHT], self.ground[LEFT], self.ground[BACK]];
        ground[FRONT].reverse();
        ground[BACK].reverse();
        let streets = self.streets & 0b1001 | (self.streets & 0b10) << 1 | (self.streets & 0b100) >> 1;
        Self { streets, ground, extras: self.extras.mirrored(), ..self.clone() }
    }

    /// The sides of its lot in cells of the world: of a plain one four, numbered as `FRONT` and the others are.
    pub fn lot_lines(&self) -> Vec<LotLine> {
        let (s, c) = (self.turn as f32 * 1e-6).sin_cos();
        let (along, back) = ([c, s], [-s, c]);
        let [wide, deep] = [self.width, self.depth].map(|v| f32::from(v) * 0.25);
        let at = |a: f32, o: f32| [0, 1].map(|i| self.corner[i] as f32 * 0.1 + along[i] * a + back[i] * o);
        if let Some(outline) = self.form.as_ref().and_then(|f| f.rings.first()) {
            let turned = |v: [f32; 2]| [0, 1].map(|i| along[i] * v[0] + back[i] * v[1]);
            return outline.edges().iter().map(|e| LotLine {
                from: at(e.from[0] * 0.25, e.from[1] * 0.25), way: turned(e.way), inward: turned(e.inward), long: e.long * 0.25, street: e.street,
            }).collect();
        }
        let line = |side: usize, from: [f32; 2], way: [f32; 2], inward: [f32; 2], long: f32| LotLine { from, way, inward, long, street: self.on_street(side) };
        vec![
            line(FRONT, at(0.0, 0.0), along, back, wide),
            line(LEFT, at(0.0, 0.0), back, along, deep),
            line(RIGHT, at(wide, 0.0), back, along.map(|v| -v), deep),
            line(BACK, at(0.0, deep), along, back.map(|v| -v), wide),
        ]
    }

    /// The sides of a plain lot.
    #[cfg(test)]
    pub(crate) fn four_lines(&self) -> [LotLine; 4] {
        self.lot_lines().try_into().expect("four sides")
    }

    pub fn on_street(&self, side: usize) -> bool {
        self.streets >> side & 1 != 0
    }

    /// The ground beside a side, `t` quarter cells along it, in quarter cells over the foot.
    pub fn ground(&self, side: usize, t: f32) -> f32 {
        let long = f32::from(if matches!(side, FRONT | BACK) { self.width } else { self.depth });
        let f = (t / long).clamp(0.0, 1.0) * (KNOTS - 1) as f32;
        let i = (f as usize).min(KNOTS - 2);
        let Some(&[a, b]) = self.ground.get(side).and_then(|g| g.get(i..i + 2)).and_then(|g| g.first_chunk::<2>()) else { return 0.0 };
        (f32::from(a) + f32::from(b - a) * (f - i as f32)) * 0.4
    }

    /// Raw 9-knot ground profile (cm over `foot`) along all four sides.
    #[inline]
    pub(crate) const fn ground_knots(&self) -> [[i16; KNOTS]; 4] {
        self.ground
    }

    #[cfg(test)]
    pub(crate) fn set_ground_knots(&mut self, ground: [[i16; KNOTS]; 4]) {
        self.ground = ground;
    }

    /// Lowest and highest of nine evenly spaced samples along part of a side.
    pub fn ground_between(&self, side: usize, from: f32, to: f32) -> [f32; 2] {
        (0..=8).map(|i| self.ground(side, from + (to - from) * i as f32 / 8.0)).fold([f32::INFINITY, f32::NEG_INFINITY], |[l, h], v| [l.min(v), h.max(v)])
    }

    /// Lowest and highest ground under an opening or its trim, in quarter cells.
    /// A short crest can fall between evenly spaced samples. The profile is linear
    /// between its knots, so test the knots and clip the outer ones to the jambs.
    pub(super) fn opening_grade(&self, side: usize, mid: i16, half_width: i16) -> [f32; 2] {
        let length = f32::from(if matches!(side, FRONT | BACK) { self.width } else { self.depth });
        let (mid, half) = (f32::from(mid), f32::from(half_width));
        let mut low = f32::INFINITY;
        let mut high = f32::NEG_INFINITY;
        for i in 0..KNOTS {
            let t = length * i as f32 / (KNOTS - 1) as f32;
            let y = self.ground(side, t.clamp(mid - half, mid + half));
            low = low.min(y);
            high = high.max(y);
        }
        [low, high]
    }

    /// A number of this house's own, 0 up to but not 1, for the choice named `what`.
    pub fn choice(&self, what: u32) -> f32 {
        (crate::hash::hash(self.seed as i32, what as i32, 0x5EED) >> 8) as f32 / (1u32 << 24) as f32
    }

    /// Encodes this site into its fixed 112-byte `HSE1` record representation.
    pub fn encode_record(&self) -> [u8; HOUSE_BYTES] {
        let mut b = [0u8; HOUSE_BYTES];
        let cm = |q: i16| ((u32::from(q.max(0) as u16) * 5) / 2).min(u32::from(u16::MAX)) as u16;
        b[0..8].copy_from_slice(&self.key.to_le_bytes());
        b[8..12].copy_from_slice(&self.corner[0].to_le_bytes());
        b[12..16].copy_from_slice(&self.corner[1].to_le_bytes());
        b[16..20].copy_from_slice(&self.turn.to_le_bytes());
        b[20..24].copy_from_slice(&self.foot.to_le_bytes());
        b[24..26].copy_from_slice(&cm(self.width).to_le_bytes());
        b[26..28].copy_from_slice(&cm(self.depth).to_le_bytes());
        b[28] = self.style;
        b[29] = self.floors;
        b[30] = self.streets;
        b[31] = self.trade;
        b[32] = self.scheme;
        b[33] = self.wall_ci;
        b[34] = self.eave_2dm;
        b[35] = self.detail_flags;
        b[36..40].copy_from_slice(&self.seed.to_le_bytes());
        for (i, v) in self.ground.iter().flatten().enumerate() {
            let at = 40 + i * 2;
            b[at..at + 2].copy_from_slice(&v.to_le_bytes());
        }
        b
    }

    /// Decodes a `Site` from a raw 112-byte `HSE1` record, optional raw `HSX1`/`HSX2` extras bytes,
    /// and optional decoded `Form`.
    pub(crate) fn decode_from_raw(
        b: &[u8; HOUSE_BYTES],
        hsx: &[u8],
        hsx_stride: u8,
        form: Option<Form>,
    ) -> Option<Self> {
        let mut site = Self::read(b)?;
        site.extras = match hsx_stride {
            0 => HouseExtras::DEFAULT,
            8 => HouseExtras::read_hsx1(hsx.first_chunk::<HSX1_BYTES>()?)?,
            16 => HouseExtras::read(hsx.first_chunk::<HOUSE_EXTRAS_BYTES>()?)?,
            _ => return None,
        };
        site.form = form.map(Arc::new);
        site.count_the_missed_storey();
        Some(site)
    }

    fn read(b: &[u8; HOUSE_BYTES]) -> Option<Self> {
        let i32_at = |at: usize| Some(i32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?));
        let i16_at = |at: usize| Some(i16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?));
        let u16_at = |at: usize| Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?));
        let mut ground = [[0; KNOTS]; 4];
        for (i, v) in ground.iter_mut().flatten().enumerate() {
            *v = i16_at(40 + i * 2)?;
        }
        // (cm to quarter cells: four in 10.)
        let quarter = |cm: u16| i16::try_from((u32::from(cm) * 2 + 2) / 5).ok();
        let [style, floors, streets, trade] = *b.get(28..32)?.first_chunk::<4>()?;
        let [scheme, wall_ci, eave_2dm, detail_flags] = *b.get(32..36)?.first_chunk::<4>()?;
        let site = Self {
            key: u64::from_le_bytes(b.get(..8)?.try_into().ok()?),
            corner: [i32_at(8)?, i32_at(12)?],
            turn: i32_at(16)?,
            foot: i32_at(20)?,
            width: quarter(u16_at(24)?)?,
            depth: quarter(u16_at(26)?)?,
            style, floors, streets, trade,
            scheme, wall_ci, eave_2dm, detail_flags,
            seed: i32_at(36)? as u32,
            ground,
            extras: HouseExtras::DEFAULT,
            form: None,
            single_tenant: false,
        };
        let sound = site.width >= 20 && site.depth >= 20
            && HouseStyle::from_u8(site.style).is_some()
            && site.floors <= MAX_FLOORS
            && site.streets <= 15
            && HouseTrade::from_u8(site.trade).is_some()
            && site.wall_ci <= MAX_WALL_CI
            && site.ground.iter().flatten().all(|v| (-1000..=3000).contains(v));
        sound.then_some(site)
    }

    /// Whether its style can plan it: a plain lot has its sizes, and a form its own.
    pub fn planned(&self) -> bool {
        self.form.is_some() || (112..=2400).contains(&self.width) && (160..=3200).contains(&self.depth)
    }

    /// Whether `houses::make` can safely build this record without panicking.
    pub fn can_build(&self) -> bool {
        if !self.planned()
            || self.width < 20
            || self.depth < 20
            || HouseStyle::from_u8(self.style).is_none()
            || self.floors > MAX_FLOORS
            || self.streets > 15
            || HouseTrade::from_u8(self.trade).is_none()
            || self.wall_ci > MAX_WALL_CI
        {
            return false;
        }
        if let Some(form) = &self.form {
            if form.rings.is_empty()
                || form.volumes.is_empty()
                || form.rings.iter().any(|r| r.loops.is_empty())
                || form.volumes.iter().any(|v| usize::from(v.ring) >= form.rings.len())
            {
                return false;
            }
        }
        true
    }

    /// Landmark-local `(u, w)` origin of `(a, o) = (0, 0)` in metres.
    #[inline]
    pub fn origin(&self) -> [f32; 2] {
        let [dx, dz] = [0, 1].map(|i| self.corner[i].rem_euclid(10) as f32 * 0.01);
        let (s, c) = (self.turn as f32 * 1e-6).sin_cos();
        [dx * c + dz * s, dz * c - dx * s]
    }

    /// Whether `houses::make` dispatches this record to the general plan (`general::house`).
    #[inline]
    pub const fn uses_general_plan(&self) -> bool {
        self.form.is_some()
            || !matches!(
                self.house_style(),
                HouseStyle::Edwardian
                    | HouseStyle::BrickCommercial
                    | HouseStyle::StuccoApartment
                    | HouseStyle::VictorianFlat
                    | HouseStyle::ModernFlat
            )
    }

    /// Whether the shops at its street are for whoever the city's directory has there: all but the corner shop of the one
    /// plan that is frozen. Matches [`super::House::let_out`] without building the house.
    #[inline]
    pub const fn let_out(&self) -> bool {
        if self.uses_general_plan() {
            return matches!(super::towers::ground_for(self.house_style(), self.house_trade()), super::towers::Ground::Shops);
        }
        matches!(self.house_trade(), HouseTrade::Grocery | HouseTrade::Cafe) && !self.is_legacy_edwardian()
    }

    /// Whether landmark-local `(u, w)` (metres) lies inside this building's lot without building the house.
    #[inline]
    pub fn in_lot(&self, origin: [f32; 2], u: f32, w: f32) -> bool {
        let (a, o) = ((u - origin[0]) * super::Q, (w - origin[1]) * super::Q);
        if let Some(ring) = self.form.as_ref().and_then(|f| f.rings.first()) {
            return ring.deep(a, o) >= 0.0;
        }
        if self.uses_general_plan() {
            return a >= 0.0 && o >= 0.0 && a <= f32::from(self.width) && o <= f32::from(self.depth);
        }
        a >= 0.0 && o >= 0.0 && a < f32::from(self.width) && o < f32::from(self.depth)
    }

    /// Conservative bounding box `[u0, y0, w0, u1, y1, w1]` in landmark-local metres guaranteed to
    /// enclose [`super::House::reach`] without building the house.
    pub fn conservative_reach(&self, origin: [f32; 2], tuning: super::tuning::HouseTuning) -> [f32; 6] {
        let tuning = tuning.clamped();
        let ([lo_a, lo_y, lo_o], [hi_a, hi_y, hi_o]) = if self.uses_general_plan() {
            self.general_conservative_reach()
        } else {
            self.non_general_conservative_reach(tuning)
        };
        let [u, w] = origin;
        [
            lo_a as f32 / super::Q + u,
            lo_y as f32 / super::Q,
            lo_o as f32 / super::Q + w,
            hi_a as f32 / super::Q + u,
            hi_y as f32 / super::Q,
            hi_o as f32 / super::Q + w,
        ]
    }

    fn general_conservative_reach(&self) -> ([i32; 3], [i32; 3]) {
        use super::towers::{Crown, Ground};

        // (`general::Plan::wall_alone`: nothing stands on it or out of it, and great cells show it at most one of them thick.)
        if let Some(form) = self.form.as_ref().filter(|f| super::general::is_wall(&f.rings[0])) {
            let (mut lo, mut hi) = ([0, 0, -40], [i32::from(self.width), i32::MIN, i32::from(self.depth)]);
            for v in &form.volumes {
                let (from, to) = form.rings[usize::from(v.ring)].bounds();
                let over = (66 - i32::from((to[0] - from[0]).min(to[1] - from[1]))).max(2);
                for (i, axis) in [0, 2].into_iter().enumerate() {
                    lo[axis] = lo[axis].min(i32::from(from[i]) - over);
                    hi[axis] = hi[axis].max(i32::from(to[i]) + over);
                }
                hi[1] = hi[1].max(i32::from(v.top) * 4 + 8);
            }
            let low = form.rings[0].edges().iter().map(|e| e.ground[0]).fold(f32::INFINITY, f32::min).floor() as i32;
            lo[1] = low - 84;
            return (lo, hi);
        }

        let default_look = super::Look::default();
        let look = self.form.as_ref().map_or(&default_look, |f| &f.look);
        let d = super::towers::design(self, look);

        let mut box_xz = [i32::MAX, i32::MAX, i32::MIN, i32::MIN];
        let include_pt = |b: &mut [i32; 4], a: f32, o: f32| {
            b[0] = b[0].min(a.floor() as i32);
            b[1] = b[1].min(o.floor() as i32);
            b[2] = b[2].max(a.ceil() as i32);
            b[3] = b[3].max(o.ceil() as i32);
        };

        // Plan edges of ring 0 plus heights of all volumes.
        let mut low_q = i32::MAX;
        let mut max_rooms_top_q = i32::MIN;
        let mut has_non_rooms = false;
        let mut max_non_rooms_vol_q = i32::MIN;

        let grid_balcony = |g: super::towers::Grid| g.balcony.map_or(0i32, |(_, out)| i32::from(out) + 5);
        let grid_oriel = |g: super::towers::Grid| g.oriel.map_or(0i32, |(_, out)| i32::from(out) + 2);
        let grid_fin = |g: super::towers::Grid| {
            g.fin.map_or(0i32, |(_, out, _)| i32::from(out))
                .max(g.rib.map_or(0i32, |(_, out, _)| i32::from(out)))
                .max(g.band.map_or(0i32, |(_, out, _)| i32::from(out)))
        };
        let balcony_out = grid_balcony(d.shaft).max(grid_balcony(d.base_grid)).max(grid_balcony(d.top_grid));
        let oriel_out = grid_oriel(d.shaft).max(grid_oriel(d.base_grid)).max(grid_oriel(d.top_grid));
        let fin_out = grid_fin(d.shaft).max(grid_fin(d.base_grid)).max(grid_fin(d.top_grid));
        let crown_out = match d.crown { Crown::Cornice(o) => i32::from(o), _ => 0 }
            .max(match d.step { Crown::Cornice(o) => i32::from(o), _ => 0 });
        let belt_out = d.belt.map_or(0i32, |(_, o)| i32::from(o) + 4);
        let door_out = if d.ground == Ground::Shops { 52 } else { 14 };
        let out_street = balcony_out.max(oriel_out).max(crown_out).max(belt_out).max(fin_out).max(door_out) + 8;
        let out_nonstreet = balcony_out.max(crown_out).max(belt_out).max(fin_out) + 8;
        let end_margin = (crown_out.max(belt_out).max(16) + 6) as f32;
        let min_bay_clear = if d.corner <= 8 { 20.0f32 } else { 40.0f32 };

        let include_edge_strips = |b: &mut [i32; 4], from: [f32; 2], way: [f32; 2], inward: [f32; 2], long: f32, turns: [f32; 2], ground: [f32; 2], street: bool, is_front: bool, rooms: bool, single_storey: bool, rooms_top_est: i32, floors_ground_est: i32| {
            let out_m = if street { out_street } else { out_nonstreet } as f32;
            // (A face narrower than the widest cell is told as wide as one from afar.)
            let end_margin = end_margin + (64.0 - long).max(0.0) * 0.5;
            let p0 = [from[0] - way[0] * end_margin, from[1] - way[1] * end_margin];
            let p1 = [from[0] + way[0] * (long + end_margin), from[1] + way[1] * (long + end_margin)];
            include_pt(b, p0[0] - inward[0] * out_m, p0[1] - inward[1] * out_m);
            include_pt(b, p1[0] - inward[0] * out_m, p1[1] - inward[1] * out_m);
            let corner_end = |turn: f32| if turn.abs() < 0.4 { 2.0 } else { f32::from(d.corner).min(long * 0.12) };
            let clear = long - corner_end(turns[0]).max(corner_end(turns[1])) * 2.0;
            if rooms && clear >= min_bay_clear {
                let n_bays = (clear / f32::from(d.bay)).round().max(1.0) as i32;
                let has_sub_ground = (floors_ground_est as f32) > ground[0].min(ground[1]) + 60.0;
                let min_open_h = if d.ground == Ground::Shops { 96 } else { 76 };
                let grade_ref = if n_bays <= 1 {
                    let m = ((clear as i32) & !1).min(i32::from(d.bay) * 3 / 2) as f32;
                    let f0 = ((long - m) * 0.5 / long).clamp(0.0, 0.5);
                    let g_a = ground[0] + (ground[1] - ground[0]) * f0;
                    let g_b = ground[0] + (ground[1] - ground[0]) * (1.0 - f0);
                    g_a.max(g_b)
                } else {
                    ground[0].min(ground[1])
                };
                let grade_blocks = single_storey && (grade_ref.ceil() as i32) > rooms_top_est - min_open_h;
                let has_car = matches!(d.ground, Ground::Home { garage: true } | Ground::Works);
                let has_far_bays = if grade_blocks {
                    false
                } else if !single_storey || has_sub_ground || d.ground == Ground::Shops || !street || n_bays > 1 {
                    true
                } else {
                    !is_front && !has_car
                };
                if has_far_bays {
                    // (What is behind a door is as deep as this in the thinnest building too.)
                    let dark = f32::from(d.dark.max(96));
                    // `general.rs` far_bays / far_pane project `DARK` as far as `Design::dark` inward (behind WALK = 104 too).
                    let in_m = if d.ground == Ground::Shops && street && d.open_street && long > 480.0 {
                        dark + 110.0
                    } else {
                        dark + 6.0
                    };
                    include_pt(b, from[0] - way[0] * 6.0 + inward[0] * in_m, from[1] - way[1] * 6.0 + inward[1] * in_m);
                    include_pt(b, from[0] + way[0] * (long + 6.0) + inward[0] * in_m, from[1] + way[1] * (long + 6.0) + inward[1] * in_m);
                }
            }
        };

        // (A room is nearer to its own street than to any other side: half of the least way across is the most.)
        let across = self.form.as_ref().and_then(|f| f.rings.first()).map_or(self.width.min(self.depth), |r| {
            let ([a0, o0], [a1, o1]) = r.bounds();
            (a1 - a0).min(o1 - o0)
        });
        let include_hall_lamps = |b: &mut [i32; 4], from: [f32; 2], way: [f32; 2], inward: [f32; 2], long: f32, street: bool| {
            if d.ground != Ground::Shops || !street || long <= 120.0 || across < 84 {
                return;
            }
            let deep = (if d.open_street && long > 480.0 { 214.0f32 } else { 110.0f32 }).min(f32::from(across) * 0.5);
            let n = ((long / 360.0).round() as i32).clamp(1, 8);
            for j in [0, n - 1] {
                let t = long * (j as f32 + 0.5) / n as f32;
                let a = (from[0] + way[0] * t + inward[0] * deep).round();
                let o = (from[1] + way[1] * t + inward[1] * deep).round();
                include_pt(b, a - 15.0, o - 15.0);
                include_pt(b, a + 15.0, o + 15.0);
            }
        };

        let include_lobby_desk = |b: &mut [i32; 4], from: [f32; 2], way: [f32; 2], inward: [f32; 2], long: f32, street: bool| {
            if d.ground != Ground::Shops || !street || long <= 120.0 || across < 380 {
                return;
            }
            // Mirrors `general.rs` `Plan::street` lobby desk at `p + inward * 260` with `[-62..62] x [-2..28]` (+4 `tell_part`).
            let mid = [from[0] + way[0] * (long * 0.5) + inward[0] * 260.0, from[1] + way[1] * (long * 0.5) + inward[1] * 260.0];
            for la in [-67.0f32, 67.0] {
                for lo in [-7.0f32, 33.0] {
                    include_pt(b, mid[0] + way[0] * la + inward[0] * lo, mid[1] + way[1] * la + inward[1] * lo);
                }
            }
        };

        let floors_ground_q: i32;
        let mut ring0_span = (0i32, 0i32);

        if let Some(form) = &self.form {
            let mut ring_has_rooms = vec![false; form.rings.len()];
            for v in &form.volumes {
                let top_q = i32::from(v.top) * 4;
                match v.usage {
                    super::Use::Rooms => {
                        max_rooms_top_q = max_rooms_top_q.max(top_q);
                        if let Some(slot) = ring_has_rooms.get_mut(usize::from(v.ring)) {
                            *slot = true;
                        }
                    }
                    super::Use::Plant | super::Use::Mast => {
                        has_non_rooms = true;
                        max_non_rooms_vol_q = max_non_rooms_vol_q.max(top_q);
                        if v.usage == super::Use::Mast {
                            if let Some(ring) = form.rings.get(usize::from(v.ring)) {
                                let ([a0, o0], [a1, o1]) = ring.bounds();
                                let (ca, co) = (f32::from((a0 + a1) / 2), f32::from((o0 + o1) / 2));
                                include_pt(&mut box_xz, ca - 26.0, co - 26.0);
                                include_pt(&mut box_xz, ca + 26.0, co + 26.0);
                            }
                        }
                    }
                }
            }
            let edges0 = form.rings.first().map_or_else(Vec::new, |r| r.edges());
            for e in &edges0 {
                low_q = low_q.min(e.ground[0].floor() as i32);
                include_hall_lamps(&mut box_xz, e.from, e.way, e.inward, e.long, e.street);
            }
            let front = edges0
                .iter()
                .enumerate()
                .max_by(|(_, p), (_, q)| (p.street, p.long).partial_cmp(&(q.street, q.long)).unwrap_or(std::cmp::Ordering::Equal));
            let front_long = front.map_or(0.0f32, |(_, fe)| fe.long);
            if let Some((_, fe)) = front {
                floors_ground_q = (fe.ground_at(fe.long * 0.5) / 4.0).round() as i32 * 4;
                include_lobby_desk(&mut box_xz, fe.from, fe.way, fe.inward, fe.long, fe.street);
            } else {
                floors_ground_q = 0;
            }
            let rooms_top_est = max_rooms_top_q.max(floors_ground_q + 100);
            let high_est = rooms_top_est - floors_ground_q;
            let given_ok = |n: i32| n > 1 && (100..=230).contains(&((high_est - i32::from(d.street)) / (n - 1).max(1)));
            let single_storey = match i32::from(form.look.storeys) {
                1 => true,
                n if given_ok(n) => false,
                _ => high_est < i32::from(d.street) + i32::from(d.storey) * 2 / 3,
            };
            for (ri, ring) in form.rings.iter().enumerate() {
                let ([a0, o0], [a1, o1]) = ring.bounds();
                if ri == 0 {
                    ring0_span = (i32::from(a1) - i32::from(a0), i32::from(o1) - i32::from(o0));
                }
                include_pt(&mut box_xz, f32::from(a0) - 4.0, f32::from(o0) - 4.0);
                include_pt(&mut box_xz, f32::from(a1) + 4.0, f32::from(o1) + 4.0);
                let edges = ring.edges();
                let rooms = ring_has_rooms[ri];
                for e in &edges {
                    let is_front = e.street && (e.long - front_long).abs() < 0.5;
                    include_edge_strips(&mut box_xz, e.from, e.way, e.inward, e.long, e.turns, e.ground, e.street, is_front, rooms, single_storey, rooms_top_est, floors_ground_q);
                }
            }
        } else {
            let (w, h) = (f32::from(self.width), f32::from(self.depth));
            ring0_span = (i32::from(self.width), i32::from(self.depth));
            include_pt(&mut box_xz, -4.0, -4.0);
            include_pt(&mut box_xz, w + 4.0, h + 4.0);
            let high = self.eave_q().unwrap_or(150 + i16::from(self.floors) * 130);
            max_rooms_top_q = i32::from(high / 4) * 4;

            let corner_g = |side: usize, t: i16| ((self.ground(side, f32::from(t)) * 2.5) as i16) as f32 * 0.4;
            let g0 = corner_g(FRONT, 0);
            let g1 = corner_g(RIGHT, 0);
            let g2 = corner_g(BACK, self.width);
            let g3 = corner_g(LEFT, self.depth);
            let plain_edges = [
                ([0.0f32, 0.0], [1.0f32, 0.0], [0.0f32, 1.0], w, self.on_street(FRONT), [g0, g1]),
                ([w, 0.0], [0.0, 1.0], [-1.0, 0.0], h, self.on_street(RIGHT), [g1, g2]),
                ([w, h], [-1.0, 0.0], [0.0, -1.0], w, self.on_street(BACK), [g2, g3]),
                ([0.0, h], [0.0, -1.0], [1.0, 0.0], h, self.on_street(LEFT), [g3, g0]),
            ];
            let mut best_front = 0usize;
            for (i, &(_, _, _, long, street, ground)) in plain_edges.iter().enumerate() {
                low_q = low_q.min(ground[0].floor() as i32);
                let prev = plain_edges[best_front];
                if (street, long).partial_cmp(&(prev.4, prev.3)).is_some_and(|o| o.is_gt() || o.is_eq()) {
                    best_front = i;
                }
            }
            let fe = plain_edges[best_front];
            let mid_g = (fe.5[0] + fe.5[1]) * 0.5;
            floors_ground_q = (mid_g / 4.0).round() as i32 * 4;
            let rooms_top_est = max_rooms_top_q.max(floors_ground_q + 100);
            let single_storey = rooms_top_est - floors_ground_q < i32::from(d.street) + i32::from(d.storey) * 2 / 3;
            for &(from, way, inward, long, street, ground) in &plain_edges {
                let is_front = street && (long - w).abs() < 0.5;
                include_edge_strips(&mut box_xz, from, way, inward, long, [1.0, 1.0], ground, street, is_front, true, single_storey, rooms_top_est, floors_ground_q);
                include_hall_lamps(&mut box_xz, from, way, inward, long, street);
            }
            include_lobby_desk(&mut box_xz, fe.0, fe.1, fe.2, fe.3, fe.4);
        }

        // `general.rs` calls `b.done(site, [0, 40, 0, 0])` which always includes `[0, width] x [-40, depth]`.
        let lo_a = box_xz[0].min(0);
        let hi_a = box_xz[2].max(i32::from(self.width));
        let lo_o = box_xz[1].min(-40);
        let hi_o = box_xz[3].max(i32::from(self.depth));

        if low_q == i32::MAX {
            low_q = 0;
        }
        if max_rooms_top_q == i32::MIN {
            max_rooms_top_q = 0;
        }

        // Exact floor/roof height from `general.rs::Floors::lay` (`roof = max_rooms_top.max(ground + 100)`).
        let foot_q = low_q.min(floors_ground_q) - 48;
        let rooms_top_q = max_rooms_top_q.max(floors_ground_q + 100);
        let machines_h = if ring0_span.0 > 104 && ring0_span.1 > 104 { 70 } else { 0 };
        let crown_add = match d.crown {
            Crown::Parapet(h) | Crown::Screen(h) => i32::from(h).max(machines_h),
            Crown::Cornice(_) => 26i32.max(machines_h),
            Crown::Hip(_, h) => i32::from(h),
        };
        // The coarse levels raise the head of a wall by half a cell of theirs (`heads::far_head`).
        let mut hi_y = rooms_top_q + crown_add + 8 + 32;
        if has_non_rooms {
            // `Plan::masses` raises plant/mast masses over a lower rooms roof to at least `m.foot + 60`,
            // plus plant parapet `+8` (+4 padding).
            let non_rooms_top = max_non_rooms_vol_q.max(rooms_top_q + 60) + 12 + 32;
            hi_y = hi_y.max(non_rooms_top);
        }
        let lo_y = foot_q.min(low_q - 84);

        ([lo_a, lo_y, lo_o], [hi_a, hi_y, hi_o])
    }

    fn non_general_conservative_reach(&self, tuning: super::tuning::HouseTuning) -> ([i32; 3], [i32; 3]) {
        use super::common::{
            GARAGE_STOREY, MAX_GROUND_H, MAX_UPPER_Q, MIN_GROUND_H, MIN_UPPER_Q, SHOP_STOREY, STOOP_RISE, STOREY, round4,
            round4_i32,
        };
        use super::fittings::SLAB;

        let out_scale = tuning.cornice_out_scale.max(tuning.bay_out_scale).max(1.0);
        let corner_street = self.on_street(LEFT) || self.on_street(RIGHT);
        let front_m = if self.on_street(FRONT) && !self.extras.seam_on(FRONT) {
            (108.0 * out_scale).ceil() as i32
        } else if corner_street && self.extras.wing_seams == 0 {
            // `clip_party_overhangs` skips `[-90, 4]` when `corner && wing_seams == 0`; only side cornice/turret returns reach front
            // (and what `from_afar` widens to a cell of theirs).
            (66.0 * out_scale).ceil() as i32
        } else {
            96
        };
        let side_m = |side: usize| -> i32 {
            if self.extras.seam_on(side) {
                16
            } else if self.on_street(side) {
                (86.0 * out_scale).ceil() as i32
            } else {
                68
            }
        };
        let back_m = if self.extras.seam_on(BACK) {
            16
        } else if self.on_street(BACK) || self.extras.yards >> BACK & 1 != 0 {
            68
        } else {
            36
        };
        let lo_a = -side_m(LEFT);
        let hi_a = i32::from(self.width) + side_m(RIGHT);
        let lo_o = -front_m;
        let mut hi_o = i32::from(self.depth) + back_m;

        let mut min_street_cm = 0i32;
        for side in 0..4 {
            if self.on_street(side) || side == FRONT {
                for &c in &self.ground[side] {
                    min_street_cm = min_street_cm.min(i32::from(c));
                }
            }
        }
        let min_street_q = (min_street_cm * 2) / 5;
        let min_front_q = (self.ground[FRONT].iter().copied().min().unwrap_or(0) as i32 * 2) / 5;
        let lo_y = (-84i32).min(min_street_q - 36);

        let style = self.house_style();
        let trade = self.house_trade();
        let default_ground_h: i16 = match style {
            HouseStyle::Edwardian => match trade {
                HouseTrade::Grocery | HouseTrade::Cafe => SHOP_STOREY,
                HouseTrade::Garages => GARAGE_STOREY,
                HouseTrade::Lobby => 152,
                HouseTrade::Stoop => 136,
            },
            HouseStyle::BrickCommercial => if trade == HouseTrade::Stoop { 144 } else { SHOP_STOREY },
            HouseStyle::StuccoApartment => if trade == HouseTrade::Stoop { 128 } else { 152 },
            HouseStyle::VictorianFlat => if trade == HouseTrade::Stoop { 136 } else { STOOP_RISE + 136 },
            HouseStyle::ModernFlat => if trade == HouseTrade::Stoop { 128 } else { 136 },
            _ => SHOP_STOREY,
        };
        let minimum_ground_h: i16 = if style == HouseStyle::ModernFlat && self.extras.gable_rise_dm != 0 {
            96 + SLAB
        } else {
            MIN_GROUND_H.min(default_ground_h)
        };
        let grade_pad: i16 = if style == HouseStyle::VictorianFlat && trade == HouseTrade::Stoop {
            24
        } else {
            0
        };

        let max_front = round4(self.ground_between(FRONT, 0.0, f32::from(self.width))[1]) + grade_pad;
        let corner_side = if self.on_street(LEFT) {
            Some(LEFT)
        } else if self.on_street(RIGHT) {
            Some(RIGHT)
        } else {
            None
        };
        let max_side = corner_side.map_or(i16::MIN, |side| {
            round4(self.ground_between(side, 0.0, f32::from(self.depth))[1]) + grade_pad
        });
        let stoop_bump = if trade == HouseTrade::Stoop { STOOP_RISE } else { 4 };
        let base_front = max_front + stoop_bump;

        // Mirrors `common::ground_clear_y` with upper-bound safety on `floor_max`.
        let min_ground_y: i32 = if self.eave_2dm == 0 || max_side <= base_front {
            i32::from(base_front.max(max_side))
        } else {
            let target = i32::from(self.eave_2dm) * 8;
            let min_stack = i32::from(self.floors) * i32::from(MIN_UPPER_Q);
            let min_gh = i32::from(MIN_GROUND_H.min(default_ground_h));
            if i32::from(base_front.max(max_side)) + min_gh + min_stack <= target {
                i32::from(base_front.max(max_side))
            } else if let Some(side) = corner_side {
                let front_half = round4(self.ground_between(side, 0.0, f32::from(self.depth) * 0.5)[1]) + grade_pad;
                if i32::from(base_front.max(front_half)) + min_gh + min_stack <= target {
                    i32::from(base_front.max(front_half))
                } else {
                    i32::from(base_front)
                }
            } else {
                i32::from(base_front)
            }
        };

        // Mirrors `common::allocate_floors_with_minimum` using the explicit `tuning`.
        let n = i32::from(self.floors);
        let (first_q, step_q, roof_q): (i32, i32, i32) = if self.eave_2dm == 0 {
            let gh = if tuning.is_default() {
                i32::from(default_ground_h)
            } else {
                i32::from(super::HouseTuning::scale_q4(default_ground_h, tuning.ground_scale, MIN_GROUND_H, 280))
            };
            let st = if tuning.is_default() {
                i32::from(STOREY)
            } else {
                i32::from(super::HouseTuning::scale_q4(STOREY, tuning.storey_scale, 96, 200))
            };
            let first = min_ground_y + gh;
            (first, st, first + n * st)
        } else {
            let target = i32::from(self.eave_2dm) * 8;
            let min_first = min_ground_y + i32::from(minimum_ground_h);
            let default_first = min_ground_y + i32::from(default_ground_h);
            let max_first = min_ground_y + i32::from(MAX_GROUND_H.max(default_ground_h));
            if n == 0 {
                let base_roof = round4_i32(target).clamp(min_first, min_ground_y + 320);
                let roof = if tuning.is_default() || (tuning.ground_scale - 1.0).abs() < 1e-4 {
                    base_roof
                } else {
                    let gh = super::HouseTuning::scale_q4((base_roof - min_ground_y) as i16, tuning.ground_scale, MIN_GROUND_H, 320);
                    min_ground_y + i32::from(gh)
                };
                (roof, 0, roof)
            } else {
                let mut best = (i32::MAX, i32::MAX, default_first, i32::from(STOREY));
                let mut h = i32::from(MIN_UPPER_Q);
                while h <= i32::from(MAX_UPPER_Q) {
                    let first = round4_i32(target - n * h).clamp(min_first, max_first);
                    let err = (first + n * h - target).abs();
                    let dev = (first - default_first).abs();
                    if (err, dev) < (best.0, best.1) {
                        best = (err, dev, first, h);
                    }
                    h += 4;
                }
                let (_, _, mut first, mut step) = best;
                if !tuning.is_default() {
                    if (tuning.ground_scale - 1.0).abs() >= 1e-4 {
                        let gh = super::HouseTuning::scale_q4((first - min_ground_y) as i16, tuning.ground_scale, MIN_GROUND_H, 280);
                        first = min_ground_y + i32::from(gh);
                    }
                    if (tuning.storey_scale - 1.0).abs() >= 1e-4 {
                        step = i32::from(super::HouseTuning::scale_q4(step as i16, tuning.storey_scale, 96, 200));
                    }
                }
                (first, step, first + n * step)
            }
        };

        // On shallow multi-storey non-general lots (`d < 440 q`), interior stair flights in `rooms.rs`
        // (`rooms.rs:321-356`: `60 + 32 + (n1 + n2) * s_run` or `140 + (n1 + n2) * 10`) and upper flights
        // (`max_end = (d - 64).max(160)`) can extend past `self.depth`.
        if self.floors >= 1 && self.depth < 440 {
            let max_end = 264i32.min(i32::from(self.depth) - 64).max(160);
            let (_, _, upper_end, _) = super::common::flight_params(step_q as i16, max_end as i16);
            let ground_rise = (first_q - min_front_q).max(0);
            let steps = ((ground_rise + 7) / 8).max(1) + 1;
            let avail_top = (i32::from(self.depth) - 68).max(180);
            let ground_end = if self.is_legacy_edwardian() || 100 + steps * 10 + 40 <= avail_top {
                140 + steps * 10
            } else {
                let r = ((avail_top - 92) / steps).clamp(8, 10);
                92 + steps * r
            };
            let stair_o = (i32::from(upper_end) + 52).max(ground_end + 16);
            hi_o = hi_o.max(stair_o);
        }

        let parapet_q = (36 + tuning.parapet_offset_q.round() as i32).clamp(14, 80);
        let mut roof_add = parapet_q + 60;
        if self.floors >= 1 {
            roof_add = roof_add.max(112); // stair bulkhead + trim
        }
        if self.floors >= 4 && self.width >= 280 && self.depth >= 420 {
            roof_add = roof_add.max(124); // mechanical penthouse + exhaust stacks
        }
        if matches!(style, HouseStyle::Edwardian | HouseStyle::BrickCommercial)
            && self.floors >= 2
            && self.width >= 320
            && self.depth >= 460
        {
            roof_add = roof_add.max(164); // rooftop water tank
        }
        let has_corner_turret = style == HouseStyle::Edwardian
            && ((self.on_street(LEFT) && !self.extras.seam_on(LEFT))
                || (self.on_street(RIGHT) && !self.extras.seam_on(RIGHT)));
        if has_corner_turret {
            roof_add = roof_add.max(parapet_q + 128); // octagonal turret + finial
        }
        if style == HouseStyle::ModernFlat && self.extras.gable_rise_dm != 0 {
            roof_add = roof_add.max(124); // measured gable ridge clamped to deck + 120
        } else if matches!(style, HouseStyle::Edwardian | HouseStyle::VictorianFlat | HouseStyle::StuccoApartment) {
            roof_add = roof_add.max(120); // GablePeak crown + gable chimney
        }

        let hi_y = roof_q + roof_add + 8 + 32;
        ([lo_a, lo_y, lo_o], [hi_a, hi_y, hi_o])
    }
}

/// Gives the houses of a section their extras and forms, both of which may stand behind it. None where any of it is unsound.
pub fn attach(sites: &mut [Site], extras: Option<Vec<HouseExtras>>, forms: Option<Vec<(usize, Form)>>) -> Option<()> {
    if let Some(extras) = extras {
        if extras.len() != sites.len() {
            return None;
        }
        for (site, ex) in sites.iter_mut().zip(extras) {
            site.extras = ex;
        }
    }
    for (i, form) in forms.into_iter().flatten() {
        sites.get_mut(i)?.form = Some(Arc::new(form));
    }
    sites.iter_mut().for_each(Site::count_the_missed_storey);
    sites.iter().all(Site::planned).then_some(())
}

pub fn starts(bytes: &[u8]) -> bool {
    bytes.starts_with(b"HSE1")
}

/// Encodes a slice of whole-building [`Site`] records into a binary `HSE1` section.
pub fn encode(sites: &[Site]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + sites.len().saturating_mul(HOUSE_BYTES));
    out.extend_from_slice(b"HSE1");
    out.extend_from_slice(&(sites.len() as u32).to_le_bytes());
    for site in sites {
        out.extend_from_slice(&site.encode_record());
    }
    out
}

/// Encodes per-house [`HouseExtras`] into a trailing `HSX2` section (16 bytes per house).
pub fn encode_extras(extras: &[HouseExtras]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + extras.len().saturating_mul(HOUSE_EXTRAS_BYTES));
    out.extend_from_slice(b"HSX2");
    out.extend_from_slice(&(extras.len() as u32).to_le_bytes());
    for ex in extras {
        out.extend_from_slice(&ex.encode_bytes());
    }
    out
}

/// Decodes a leading `HSX2` (16 B/house) or legacy `HSX1` (8 B/house) house-extras section, returning `(extras, trailing_bytes)`.
pub fn decode_extras_prefix(bytes: &[u8]) -> Option<(Vec<HouseExtras>, &[u8])> {
    let magic = bytes.get(..4)?;
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if n > MAX_HOUSES {
        return None;
    }
    match magic {
        b"HSX2" => {
            let end = 8usize.checked_add(n.checked_mul(HOUSE_EXTRAS_BYTES)?)?;
            let body = bytes.get(8..end)?;
            let rest = bytes.get(end..)?;
            let extras = body.as_chunks::<HOUSE_EXTRAS_BYTES>().0.iter().map(HouseExtras::read).collect::<Option<Vec<_>>>()?;
            Some((extras, rest))
        }
        b"HSX1" => {
            let end = 8usize.checked_add(n.checked_mul(HSX1_BYTES)?)?;
            let body = bytes.get(8..end)?;
            let rest = bytes.get(end..)?;
            let extras = body.as_chunks::<HSX1_BYTES>().0.iter().map(HouseExtras::read_hsx1).collect::<Option<Vec<_>>>()?;
            Some((extras, rest))
        }
        _ => None,
    }
}

/// Every house of a section at the start of `bytes`, returning the remaining trailing slice.
pub fn decode_prefix(bytes: &[u8]) -> Option<(Vec<Site>, &[u8])> {
    let (sites, _, rest) = decode_with_records(bytes)?;
    Some((sites, rest))
}

/// Keep the original records available for exact comparisons during rules load.
pub(crate) fn decode_with_records(bytes: &[u8]) -> Option<(Vec<Site>, &[[u8; HOUSE_BYTES]], &[u8])> {
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if !starts(bytes) || n > MAX_HOUSES {
        return None;
    }
    let end = 8usize.checked_add(n.checked_mul(HOUSE_BYTES)?)?;
    let body = bytes.get(8..end)?;
    let rest = bytes.get(end..)?;
    let records = body.as_chunks::<HOUSE_BYTES>().0;
    let sites = records.iter().map(Site::read).collect::<Option<Vec<_>>>()?;
    Some((sites, records, rest))
}

/// Every house of a section and what stands behind it, or None where any of it is unsound.
pub fn decode(bytes: &[u8]) -> Option<Vec<Site>> {
    let (mut sites, mut rest) = decode_prefix(bytes)?;
    let (mut extras, mut forms) = (None, None);
    if rest.starts_with(b"HSX") {
        let (told, next) = decode_extras_prefix(rest)?;
        (extras, rest) = (Some(told), next);
    }
    if rest.starts_with(b"HSV1") {
        let (told, next) = form::decode_prefix(rest)?;
        (forms, rest) = (Some(told), next);
    }
    attach(&mut sites, extras, forms)?;
    rest.is_empty().then_some(sites)
}

/// One explicit corner per rules pack. Keep the source record verbatim since decoding
/// centimetres to quarter cells can round two different widths to the same value.
pub fn encode_shop_uses(house: &[u8; HOUSE_BYTES], extras: &HouseExtras, uses: [super::ShopUse; 3]) -> Vec<u8> {
    use super::ShopUse;
    let mut out = b"HSU1\x03".to_vec();
    out.extend(uses.map(|usage| match usage {
        ShopUse::Salon => 1,
        ShopUse::Boutique => 2,
    }));
    out.extend(house);
    out.extend(extras.encode_bytes());
    out
}

pub(crate) struct ShopRequest<'a> {
    pub uses: [super::ShopUse; 3],
    house: &'a [u8; HOUSE_BYTES],
    extras: &'a [u8; HOUSE_EXTRAS_BYTES],
}

impl<'a> ShopRequest<'a> {
    pub fn decode_prefix(bytes: &'a [u8]) -> Option<(Self, &'a [u8])> {
        use super::ShopUse;
        let ([a, b, c], rest) = bytes.strip_prefix(b"HSU1\x03")?.split_first_chunk()?;
        let usage = |tag| match tag {
            1 => Some(ShopUse::Salon),
            2 => Some(ShopUse::Boutique),
            _ => None,
        };
        let uses = [usage(*a)?, usage(*b)?, usage(*c)?];
        let (house, rest) = rest.split_first_chunk()?;
        let (extras, rest) = rest.split_first_chunk()?;
        Some((Self { uses, house, extras }, rest))
    }

    /// Resolves this shop request directly over raw `HSE1` and `HSX1`/`HSX2` bytes without decoding all `Site`s.
    pub(crate) fn resolve_raw(&self, records: &[[u8; HOUSE_BYTES]], hsx_body: &[u8], hsx_stride: u8) -> Option<usize> {
        let i = records.iter().position(|r| r == self.house)?;
        let rec = &records[i];
        let key = raw_key(rec);
        let corner = raw_corner(rec);
        let turn = raw_turn(rec);
        if key == 0 || records.iter().enumerate().any(|(j, other)| {
            i != j && raw_corner(other) == corner && (raw_key(other) == key || raw_turn(other) == turn)
        }) {
            return None;
        }
        let ex = raw_extras(hsx_body, hsx_stride, i)?;
        if ex.encode_bytes() != *self.extras || ex.roof_kind() as u8 != ex.roof_extra
            || ex.ground_pattern_kind() as u8 != ex.ground_pattern || ex.side_ground_kind() as u8 != ex.side_ground
            || ex.cladding_kind() as u8 != ex.cladding || ex.bay_extra_kind() as u8 != ex.bay_extra
            || ex.entry_style_kind() as u8 != ex.entry_style || ex.win_extra_kind() as u8 != ex.win_extra
        {
            return None;
        }
        Some(i)
    }
}

// ── Zero-allocation raw record validation and field accessors (#2580) ────────

#[inline]
pub(crate) fn raw_key(b: &[u8; HOUSE_BYTES]) -> u64 {
    u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
}

#[inline]
pub(crate) fn raw_corner(b: &[u8; HOUSE_BYTES]) -> [i32; 2] {
    [
        i32::from_le_bytes([b[8], b[9], b[10], b[11]]),
        i32::from_le_bytes([b[12], b[13], b[14], b[15]]),
    ]
}

#[inline]
pub(crate) fn raw_turn(b: &[u8; HOUSE_BYTES]) -> i32 {
    i32::from_le_bytes([b[16], b[17], b[18], b[19]])
}

#[inline]
pub(crate) fn raw_foot(b: &[u8; HOUSE_BYTES]) -> i32 {
    i32::from_le_bytes([b[20], b[21], b[22], b[23]])
}

#[inline]
pub(crate) fn raw_width_q(b: &[u8; HOUSE_BYTES]) -> i16 {
    let cm = u16::from_le_bytes([b[24], b[25]]);
    ((u32::from(cm) * 2 + 2) / 5) as i16
}

#[inline]
pub(crate) fn raw_depth_q(b: &[u8; HOUSE_BYTES]) -> i16 {
    let cm = u16::from_le_bytes([b[26], b[27]]);
    ((u32::from(cm) * 2 + 2) / 5) as i16
}

#[inline]
pub(crate) fn raw_floors(b: &[u8; HOUSE_BYTES]) -> u8 {
    b[29]
}

#[inline]
pub(crate) fn raw_streets(b: &[u8; HOUSE_BYTES]) -> u8 {
    b[30]
}

#[inline]
pub(crate) fn raw_origin(b: &[u8; HOUSE_BYTES]) -> [f32; 2] {
    let corner = raw_corner(b);
    let [dx, dz] = [0, 1].map(|i| corner[i].rem_euclid(10) as f32 * 0.01);
    let (s, c) = (raw_turn(b) as f32 * 1e-6).sin_cos();
    [dx * c + dz * s, dz * c - dx * s]
}

#[inline]
pub(crate) fn raw_uses_general_plan(b: &[u8; HOUSE_BYTES], has_form: bool) -> bool {
    has_form
        || !matches!(
            HouseStyle::from_u8(b[28]).unwrap_or(HouseStyle::Edwardian),
            HouseStyle::Edwardian
                | HouseStyle::BrickCommercial
                | HouseStyle::StuccoApartment
                | HouseStyle::VictorianFlat
                | HouseStyle::ModernFlat
        )
}

/// [`Site::let_out`] as far as a row says it: None for a shop that may be of the one plan that is frozen.
#[inline]
pub(crate) fn raw_let_out(b: &[u8; HOUSE_BYTES], has_form: bool) -> Option<bool> {
    let style = HouseStyle::from_u8(b[28]).unwrap_or(HouseStyle::Edwardian);
    let trade = HouseTrade::from_u8(b[31]).unwrap_or(HouseTrade::Grocery);
    if raw_uses_general_plan(b, has_form) {
        return Some(matches!(super::towers::ground_for(style, trade), super::towers::Ground::Shops));
    }
    if !matches!(trade, HouseTrade::Grocery | HouseTrade::Cafe) {
        return Some(false);
    }
    (style != HouseStyle::Edwardian).then_some(true)
}

/// Whether a row leaves a place for a garage door at all: its trade or its style has them, or it has a side street.
#[inline]
pub(crate) fn raw_may_have_garage(b: &[u8; HOUSE_BYTES], has_form: bool) -> bool {
    use super::towers::Ground;
    let style = HouseStyle::from_u8(b[28]).unwrap_or(HouseStyle::Edwardian);
    let trade = HouseTrade::from_u8(b[31]).unwrap_or(HouseTrade::Grocery);
    if raw_uses_general_plan(b, has_form) {
        return matches!(super::towers::ground_for(style, trade), Ground::Works | Ground::Home { garage: true });
    }
    trade == HouseTrade::Garages || raw_streets(b) & 0b110 != 0
}

#[inline]
pub(crate) fn raw_planned(b: &[u8; HOUSE_BYTES], has_form: bool) -> bool {
    if has_form {
        return true;
    }
    let w = raw_width_q(b);
    let d = raw_depth_q(b);
    (112..=2400).contains(&w) && (160..=3200).contains(&d)
}

#[inline]
pub(crate) fn raw_extras(hsx_body: &[u8], hsx_stride: u8, idx: usize) -> Option<HouseExtras> {
    match hsx_stride {
        0 => Some(HouseExtras::DEFAULT),
        8 => {
            let start = idx * HSX1_BYTES;
            let chunk = hsx_body.get(start..start + HSX1_BYTES)?.first_chunk::<HSX1_BYTES>()?;
            HouseExtras::read_hsx1(chunk)
        }
        16 => {
            let start = idx * HOUSE_EXTRAS_BYTES;
            let chunk = hsx_body.get(start..start + HOUSE_EXTRAS_BYTES)?.first_chunk::<HOUSE_EXTRAS_BYTES>()?;
            HouseExtras::read(chunk)
        }
        _ => None,
    }
}

#[inline]
pub(crate) fn raw_wing_seams(hsx_body: &[u8], hsx_stride: u8, idx: usize) -> u8 {
    match hsx_stride {
        8 => hsx_body.get(idx * HSX1_BYTES + 4).copied().unwrap_or(0),
        16 => hsx_body.get(idx * HOUSE_EXTRAS_BYTES + 4).copied().unwrap_or(0) & 15,
        _ => 0,
    }
}

#[inline]
pub(crate) fn raw_yards(hsx_body: &[u8], hsx_stride: u8, idx: usize) -> u8 {
    match hsx_stride {
        16 => hsx_body.get(idx * HOUSE_EXTRAS_BYTES + 4).copied().unwrap_or(0) >> 4,
        _ => 0,
    }
}

#[inline]
pub(crate) fn raw_has_explicit_plan(hsx_body: &[u8], hsx_stride: u8, idx: usize) -> bool {
    if hsx_stride != 16 {
        return false;
    }
    let off = idx * HOUSE_EXTRAS_BYTES;
    let gable = hsx_body.get(off + 14).copied().unwrap_or(0);
    let single = hsx_body.get(off + 15).copied().unwrap_or(0) & 1 != 0;
    gable != 0 || single
}

/// Validates a single 112-byte `HSE1` record in place (exact same invariants as `Site::read`).
#[inline]
pub(crate) fn validate_raw_record(b: &[u8; HOUSE_BYTES]) -> bool {
    let w_cm = u16::from_le_bytes([b[24], b[25]]);
    let d_cm = u16::from_le_bytes([b[26], b[27]]);
    let Ok(w) = i16::try_from((u32::from(w_cm) * 2 + 2) / 5) else { return false };
    let Ok(d) = i16::try_from((u32::from(d_cm) * 2 + 2) / 5) else { return false };
    if w < 20
        || d < 20
        || HouseStyle::from_u8(b[28]).is_none()
        || b[29] > MAX_FLOORS
        || b[30] > 15
        || HouseTrade::from_u8(b[31]).is_none()
        || b[33] > MAX_WALL_CI
    {
        return false;
    }
    for i in 0..(4 * KNOTS) {
        let at = 40 + i * 2;
        let v = i16::from_le_bytes([b[at], b[at + 1]]);
        if !(-1000..=3000).contains(&v) {
            return false;
        }
    }
    true
}

/// Re-export form validation/indexing for `bay::load_rules` without exposing private `houses::form`.
pub(crate) fn validate_hsv_section(bytes: &[u8]) -> Option<(Vec<(u32, u32)>, usize, &[u8])> {
    form::validate_and_index(bytes)
}

/// Re-export single-form on-demand decode for `bay::load_rules`.
pub(crate) fn decode_form_at(hsv_section: &[u8], off: u32) -> Option<(usize, Form)> {
    form::decode_at(hsv_section, off)
}

/// Validates an `HSE1` section in place without decoding `Site` structs, returning `(count, trailing_bytes)`.
pub(crate) fn validate_hse_section(bytes: &[u8]) -> Option<(usize, &[u8])> {
    if !starts(bytes) {
        return None;
    }
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if n > MAX_HOUSES {
        return None;
    }
    let end = 8usize.checked_add(n.checked_mul(HOUSE_BYTES)?)?;
    let body = bytes.get(8..end)?;
    let rest = bytes.get(end..)?;
    let records = body.as_chunks::<HOUSE_BYTES>().0;
    if !records.iter().all(validate_raw_record) {
        return None;
    }
    Some((n, rest))
}

/// Validates an `HSX1` or `HSX2` section in place without allocating `Vec<HouseExtras>`,
/// returning `(count, stride, trailing_bytes)`.
pub(crate) fn validate_hsx_section(bytes: &[u8]) -> Option<(usize, u8, &[u8])> {
    let magic = bytes.get(..4)?;
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if n > MAX_HOUSES {
        return None;
    }
    match magic {
        b"HSX2" => {
            let end = 8usize.checked_add(n.checked_mul(HOUSE_EXTRAS_BYTES)?)?;
            let body = bytes.get(8..end)?;
            let rest = bytes.get(end..)?;
            let ok = body.as_chunks::<HOUSE_EXTRAS_BYTES>().0.iter().all(|b| HouseExtras::read(b).is_some());
            ok.then_some((n, HOUSE_EXTRAS_BYTES as u8, rest))
        }
        b"HSX1" => {
            let end = 8usize.checked_add(n.checked_mul(HSX1_BYTES)?)?;
            let body = bytes.get(8..end)?;
            let rest = bytes.get(end..)?;
            let ok = body.as_chunks::<HSX1_BYTES>().0.iter().all(|b| HouseExtras::read_hsx1(b).is_some());
            ok.then_some((n, HSX1_BYTES as u8, rest))
        }
        _ => None,
    }
}

/// Evaluates `Site::in_lot` directly from raw record/form bytes without cloning or decoding a `Site`.
#[inline]
pub(crate) fn raw_in_lot(
    rec: &[u8; HOUSE_BYTES],
    hsv_section: &[u8],
    form_off: Option<u32>,
    origin: [f32; 2],
    u: f32,
    w: f32,
) -> bool {
    let (a, o) = ((u - origin[0]) * super::Q, (w - origin[1]) * super::Q);
    if let Some(off) = form_off {
        if let Some(d) = form::raw_deep_ring0(hsv_section, off, a, o) {
            return d >= 0.0;
        }
    }
    let width = f32::from(raw_width_q(rec));
    let depth = f32::from(raw_depth_q(rec));
    if raw_uses_general_plan(rec, form_off.is_some()) {
        a >= 0.0 && o >= 0.0 && a <= width && o <= depth
    } else {
        a >= 0.0 && o >= 0.0 && a < width && o < depth
    }
}

/// Writes `Site::lot_lines` into `out` directly from raw record/form bytes (zero per-house `Vec` alloc).
pub(crate) fn raw_lot_lines_into(
    rec: &[u8; HOUSE_BYTES],
    hsv_section: &[u8],
    form_off: Option<u32>,
    out: &mut Vec<LotLine>,
) {
    let corner = raw_corner(rec);
    let turn = raw_turn(rec);
    if let Some(off) = form_off {
        if form::raw_ring0_lot_lines_into(hsv_section, off, corner, turn, out) {
            return;
        }
    }
    let (s, c) = (turn as f32 * 1e-6).sin_cos();
    let (along, back) = ([c, s], [-s, c]);
    let [wide, deep] = [raw_width_q(rec), raw_depth_q(rec)].map(|v| f32::from(v) * 0.25);
    let at = |a: f32, o: f32| [0, 1].map(|i| corner[i] as f32 * 0.1 + along[i] * a + back[i] * o);
    let streets = raw_streets(rec);
    let on_street = |side: usize| (streets >> side) & 1 != 0;
    let line = |side: usize, from: [f32; 2], way: [f32; 2], inward: [f32; 2], long: f32| LotLine {
        from,
        way,
        inward,
        long,
        street: on_street(side),
    };
    out.clear();
    out.reserve(4);
    out.push(line(FRONT, at(0.0, 0.0), along, back, wide));
    out.push(line(LEFT, at(0.0, 0.0), back, along, deep));
    out.push(line(RIGHT, at(wide, 0.0), back, along.map(|v| -v), deep));
    out.push(line(BACK, at(0.0, deep), along, back.map(|v| -v), wide));
}

/// Computes `Site::lot_lines` directly from raw record/form bytes without decoding a full `Site` or `Form`.
pub(crate) fn raw_lot_lines(
    rec: &[u8; HOUSE_BYTES],
    hsv_section: &[u8],
    form_off: Option<u32>,
) -> Vec<LotLine> {
    let mut out = Vec::with_capacity(4);
    raw_lot_lines_into(rec, hsv_section, form_off, &mut out);
    out
}

/// Emits outer wall planes and pitched roof slope planes in 10 cm world cells relative to `field_corner` in XZ directly from raw
/// `HSE1` + `HSX` + `HSV1` bytes (zero heap allocations, no house build).
#[allow(clippy::too_many_arguments)]
pub(crate) fn raw_far_walls(
    rec: &[u8; HOUSE_BYTES],
    hsx_body: &[u8],
    hsx_stride: u8,
    idx: usize,
    hsv_section: &[u8],
    form_off: Option<u32>,
    field_corner: [i32; 2],
    min_len: f32,
    bars: Option<&super::general::Bars>,
    roofs: Option<&Roofs>,
    mut emit: impl FnMut(FarWall),
) {
    let corner = raw_corner(rec);
    let turn = raw_turn(rec);
    let foot = raw_foot(rec);
    let seed = i32::from_le_bytes([rec[36], rec[37], rec[38], rec[39]]) as u32;
    if let Some(off) = form_off {
        if form::raw_volume_walls(
            hsv_section, off, corner, turn, foot, rec[28], rec[31], seed, field_corner, min_len, bars, roofs, &mut emit,
        ) {
            return;
        }
    }
    let (s, c) = (turn as f32 * 1e-6).sin_cos();
    let (along, back) = ([c, s], [-s, c]);
    let ox = (corner[0] - field_corner[0] * 10) as f32 * 0.1;
    let oz = (corner[1] - field_corner[1] * 10) as f32 * 0.1;
    let at = |a: f32, o: f32| (ox + along[0] * a + back[0] * o, oz + along[1] * a + back[1] * o);

    // Stack-only Site decode (zero heap allocations) for exact generator roof/parapet/crown geometry.
    let Some(mut site) = Site::read(rec) else { return };
    if hsx_stride > 0 {
        let off = idx.saturating_mul(usize::from(hsx_stride));
        if let Some(slice) = hsx_body.get(off..off + usize::from(hsx_stride)) {
            site.extras = match hsx_stride {
                8 => slice.first_chunk::<HSX1_BYTES>().and_then(HouseExtras::read_hsx1).unwrap_or(HouseExtras::DEFAULT),
                16 => slice.first_chunk::<HOUSE_EXTRAS_BYTES>().and_then(HouseExtras::read).unwrap_or(HouseExtras::DEFAULT),
                _ => HouseExtras::DEFAULT,
            };
        }
    }
    if form_off.is_none() {
        site.count_the_missed_storey();
    }
    let wide = f32::from(site.width) * 0.25;
    let deep = f32::from(site.depth) * 0.25;
    let mut min_g_cm = 0i16;
    for &v in site.ground.iter().flatten() {
        min_g_cm = min_g_cm.min(v);
    }
    let base = (foot + i32::from(min_g_cm) / 10 - 12) as f32;

    if raw_uses_general_plan(rec, false) {
        // Plain-lot building routed through `general::house` (`Form::plain`).
        let high_q = site.eave_q().unwrap_or(150 + i16::from(site.floors) * 130);
        let style = site.house_style();
        let trade = site.house_trade();
        let ground_use = super::towers::ground_for(style, trade);
        let home = matches!(ground_use, super::towers::Ground::Home { .. });
        use super::towers::Crown;
        let crown = match style {
            HouseStyle::Edwardian | HouseStyle::VictorianFlat | HouseStyle::StuccoApartment | HouseStyle::ModernFlat if home => {
                if matches!(style, HouseStyle::VictorianFlat | HouseStyle::Edwardian) { Crown::Cornice(18) } else { Crown::Parapet(18) }
            }
            HouseStyle::SteppedMasonry | HouseStyle::Edwardian | HouseStyle::VictorianFlat | HouseStyle::BrickCommercial | HouseStyle::StuccoApartment => Crown::Cornice(30),
            HouseStyle::PostwarGrid | HouseStyle::ModernFlat => Crown::Parapet(28),
            HouseStyle::DarkOffice => Crown::Parapet(40),
            HouseStyle::PostmodernStone => {
                let v = 1 + (site.choice(62) * 2.0) as u8;
                if v == 1 { Crown::Parapet(90) } else if site.choice(66) < 0.4 { Crown::Hip(90, 260) } else { Crown::Cornice(14) }
            }
            HouseStyle::GlassCurtain => Crown::Screen(110),
            HouseStyle::ResidentialSlab => Crown::Parapet(40),
            HouseStyle::Works => Crown::Parapet(26),
        };
        let (top_dm, flag, hip) = match crown {
            Crown::Parapet(h) | Crown::Screen(h) => (foot as f32 + f32::from(high_q + h) * 0.25, 0.0, None),
            Crown::Cornice(_) => (foot as f32 + f32::from(high_q + 26) * 0.25, -1.0, None),
            Crown::Hip(pitch, high) => (foot as f32 + f32::from(high_q) * 0.25, -1.0, Some((f32::from(pitch) * 0.01, f32::from(high) * 0.25))),
        };
        let sides = [
            (wide, wide * 0.5, 0.0, [-back[0], -back[1]]),
            (wide, wide * 0.5, deep, back),
            (deep, 0.0, deep * 0.5, [-along[0], -along[1]]),
            (deep, wide, deep * 0.5, along),
        ];
        let head = roofs.and_then(|r| r.head(Some(crown), true));
        for (len, ma, mo, n) in sides {
            if len < min_len { continue; }
            let (mx, mz) = at(ma, mo);
            emit(FarWall { head, ..FarWall::new(mx, mz, len * 0.5, n, base, top_dm, flag) });
            if let Some((slope, hip_h)) = hip {
                emit(FarWall::new(mx, mz, len * 0.5, n, top_dm, top_dm + hip_h, slope));
            }
        }
        if let Some(roofs) = roofs {
            roofs.stood(foot as f32, at, [along, back], emit);
        }
        return;
    }

    // Exact floor/roof height & crown resolution for the 5 plain house styles (matches `common::allocate_floors`).
    use super::choices::{HouseChoices, RoofCrown};
    use super::common::{MIN_GROUND_H, MIN_UPPER_Q, MAX_GROUND_H, MAX_UPPER_Q, SHOP_STOREY, GARAGE_STOREY, STOREY, STOOP_RISE, round4};
    use super::fittings::SLAB;
    let choices = HouseChoices::resolve(&site);
    let parapet_q = i32::from(super::common::effective_parapet(&choices, &site));
    let tuning = super::tuning::active().clamped();
    let style = site.house_style();
    let trade = site.house_trade();
    let default_ground_h: i16 = match style {
        HouseStyle::Edwardian => match trade {
            HouseTrade::Grocery | HouseTrade::Cafe => SHOP_STOREY,
            HouseTrade::Garages => GARAGE_STOREY,
            HouseTrade::Lobby => 152,
            HouseTrade::Stoop => 136,
        },
        HouseStyle::BrickCommercial => if trade == HouseTrade::Stoop { 144 } else { SHOP_STOREY },
        HouseStyle::StuccoApartment => if trade == HouseTrade::Stoop { 128 } else { 152 },
        HouseStyle::VictorianFlat => if trade == HouseTrade::Stoop { 136 } else { STOOP_RISE + 136 },
        HouseStyle::ModernFlat => if trade == HouseTrade::Stoop { 128 } else { 136 },
        _ => SHOP_STOREY,
    };
    let measured_gable = style == HouseStyle::ModernFlat && site.extras.gable_rise_dm != 0;
    let minimum_ground_h: i16 = if measured_gable { 96 + SLAB } else { MIN_GROUND_H.min(default_ground_h) };
    let grade_pad: i16 = if style == HouseStyle::VictorianFlat && trade == HouseTrade::Stoop { 24 } else { 0 };
    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(site.width))[1]) + grade_pad;
    let corner_side = if site.on_street(LEFT) { Some(LEFT) } else { None };
    let max_side = corner_side.map_or(i16::MIN, |side| round4(site.ground_between(side, 0.0, f32::from(site.depth))[1]) + grade_pad);
    let stoop_bump = if trade == HouseTrade::Stoop { STOOP_RISE } else { 4 };
    let base_front = max_front + stoop_bump;
    let min_ground_y = i32::from(super::common::ground_clear_y(&site, max_front, max_side, base_front, default_ground_h));
    let n = i32::from(site.floors);
    let round4_i32 = |v: i32| ((v + 2).div_euclid(4)) * 4;
    let roof_q: i32 = if site.eave_2dm == 0 {
        let gh = if tuning.is_default() { i32::from(default_ground_h) } else { i32::from(super::HouseTuning::scale_q4(default_ground_h, tuning.ground_scale, MIN_GROUND_H, 280)) };
        let st = if tuning.is_default() { i32::from(STOREY) } else { i32::from(super::HouseTuning::scale_q4(STOREY, tuning.storey_scale, 96, 200)) };
        min_ground_y + gh + n * st
    } else {
        let target = i32::from(site.eave_2dm) * 8;
        let min_first = min_ground_y + i32::from(minimum_ground_h);
        let default_first = min_ground_y + i32::from(default_ground_h);
        let max_first = min_ground_y + i32::from(MAX_GROUND_H.max(default_ground_h));
        if n == 0 {
            let base_roof = round4_i32(target).clamp(min_first, min_ground_y + 320);
            if tuning.is_default() || (tuning.ground_scale - 1.0).abs() < 1e-4 {
                base_roof
            } else {
                min_ground_y + i32::from(super::HouseTuning::scale_q4((base_roof - min_ground_y) as i16, tuning.ground_scale, MIN_GROUND_H, 320))
            }
        } else {
            let mut best = (i32::MAX, i32::MAX, default_first, i32::from(STOREY));
            let mut h = i32::from(MIN_UPPER_Q);
            while h <= i32::from(MAX_UPPER_Q) {
                let first = round4_i32(target - n * h).clamp(min_first, max_first);
                let err = (first + n * h - target).abs();
                let dev = (first - default_first).abs();
                if (err, dev) < (best.0, best.1) {
                    best = (err, dev, first, h);
                }
                h += 4;
            }
            let (_, _, mut first, mut step) = best;
            if !tuning.is_default() {
                if (tuning.ground_scale - 1.0).abs() >= 1e-4 {
                    first = min_ground_y + i32::from(super::HouseTuning::scale_q4((first - min_ground_y) as i16, tuning.ground_scale, MIN_GROUND_H, 280));
                }
                if (tuning.storey_scale - 1.0).abs() >= 1e-4 {
                    step = i32::from(super::HouseTuning::scale_q4(step as i16, tuning.storey_scale, 96, 200));
                }
            }
            first + n * step
        }
    };

    let crown = choices.roofline.crown;
    let roof_dm = foot as f32 + roof_q as f32 * 0.25;
    let top_dm = foot as f32 + (roof_q + parapet_q) as f32 * 0.25;

    // Measured gable (`ModernFlat`) or peaked gable (`RoofCrown::GablePeak`): emit 2 pitched roof planes + gable walls.
    let gable_ridge_dm = if measured_gable {
        let ridge_q = (i32::from(site.eave_2dm) * 8 + i32::from(site.extras.gable_rise_dm) * 4)
            .clamp(roof_q + 40, roof_q + 120);
        let mid_q = f32::from(site.width / 2);
        let eave_y = foot as f32 + (roof_q + 4) as f32 * 0.25;
        let ridge_y = foot as f32 + (ridge_q - 2) as f32 * 0.25;
        let run_l = (mid_q * 0.25).max(1.0);
        let run_r = ((f32::from(site.width) - mid_q) * 0.25).max(1.0);
        let o_mid = (deep - 3.0) * 0.5;
        let o_half = (deep + 3.0) * 0.5;
        let (lx, lz) = at(0.0, o_mid);
        emit(FarWall::new(lx, lz, o_half, [-along[0], -along[1]], eave_y, ridge_y, (ridge_y - eave_y) / run_l));
        let (rx, rz) = at(wide, o_mid);
        emit(FarWall::new(rx, rz, o_half, along, eave_y, ridge_y, (ridge_y - eave_y) / run_r));
        Some(foot as f32 + ridge_q as f32 * 0.25)
    } else if crown == RoofCrown::GablePeak {
        let peak_q = (i32::from(site.width) * 2 / 5).clamp(72, 120);
        let half_q = i32::from(site.width / 2);
        let eave_y = foot as f32 + (roof_q + 12) as f32 * 0.25;
        let ridge_y = foot as f32 + (roof_q + peak_q + 14) as f32 * 0.25;
        let run = ((half_q + 8) as f32 * 0.25).max(1.0);
        let slope = (ridge_y - eave_y) / run;
        let o_mid = (deep - 2.0) * 0.5;
        let o_half = (deep + 5.0) * 0.5;
        let (lx, lz) = at(-2.0, o_mid);
        emit(FarWall::new(lx, lz, o_half, [-along[0], -along[1]], eave_y, ridge_y, slope));
        let (rx, rz) = at(wide + 2.0, o_mid);
        emit(FarWall::new(rx, rz, o_half, along, eave_y, ridge_y, slope));
        Some(ridge_y)
    } else {
        None
    };

    let side_is_street = |side: usize| side == FRONT || site.on_street(side);
    let side_wall_flag = |side: usize| -> f32 {
        if gable_ridge_dm.is_some() {
            return -1.0;
        }
        let st = side_is_street(side);
        if !st {
            return 0.0; // non-street party/yard walls end cleanly in flat `party_coping`
        }
        match crown {
            RoofCrown::FlatCoping => 0.0,
            RoofCrown::SteppedParapet { step } => if side == FRONT && step >= 12 && site.width >= 240 { -1.0 } else { 0.0 },
            RoofCrown::Cornice { .. }
            | RoofCrown::HeavyCornice
            | RoofCrown::Pediment
            | RoofCrown::Mansard
            | RoofCrown::TileEave
            | RoofCrown::ShapedParapet
            | RoofCrown::GablePeak => -1.0,
        }
    };

    let head = |side: usize| roofs.filter(|_| gable_ridge_dm.is_none()).and_then(|r| r.sides[side]);
    let emit_street_skirt = |emit: &mut dyn FnMut(FarWall), mx: f32, mz: f32, half: f32, n: [f32; 2]| {
        if crown == RoofCrown::Mansard {
            // `fittings::mansard_roof`: `o = -6..22 q`, `y = roof + 6 .. roof + 66 q`.
            let ex = mx + n[0] * 1.5;
            let ez = mz + n[1] * 1.5;
            emit(FarWall::new(ex, ez, half, n, roof_dm + 1.5, roof_dm + 16.5, 60.0 / 28.0));
        } else if crown == RoofCrown::TileEave {
            // `fittings::tile_eave`: `o = -16..4 q`, `y = top - 14 .. top + 6 q`, material = BRICK (+100 tag).
            let ex = mx + n[0] * 4.0;
            let ez = mz + n[1] * 4.0;
            emit(FarWall::new(ex, ez, half, n, top_dm - 3.5, top_dm + 1.5, 101.0));
        }
    };

    if wide >= min_len {
        let hw = wide * 0.5;
        if !site.extras.seam_on(FRONT) {
            let (fx, fz) = at(hw, 0.0);
            let n_f = [-back[0], -back[1]];
            let ty = gable_ridge_dm.unwrap_or(top_dm);
            emit(FarWall { head: head(FRONT), ..FarWall::new(fx, fz, hw, n_f, base, ty, side_wall_flag(FRONT)) });
            emit_street_skirt(&mut emit, fx, fz, hw, n_f);
        }
        if !site.extras.seam_on(BACK) {
            let (bx, bz) = at(hw, deep);
            let ty = gable_ridge_dm.unwrap_or(top_dm);
            emit(FarWall { head: head(BACK), ..FarWall::new(bx, bz, hw, back, base, ty, side_wall_flag(BACK)) });
            if site.on_street(BACK) {
                emit_street_skirt(&mut emit, bx, bz, hw, back);
            }
        }
    }
    if deep >= min_len {
        let hd = deep * 0.5;
        if !site.extras.seam_on(LEFT) {
            let (lx, lz) = at(0.0, hd);
            let n_l = [-along[0], -along[1]];
            let ty = if gable_ridge_dm.is_some() { roof_dm + 1.0 } else { top_dm };
            emit(FarWall { head: head(LEFT), ..FarWall::new(lx, lz, hd, n_l, base, ty, side_wall_flag(LEFT)) });
            if site.on_street(LEFT) {
                emit_street_skirt(&mut emit, lx, lz, hd, n_l);
            }
        }
        if !site.extras.seam_on(RIGHT) {
            let (rx, rz) = at(wide, hd);
            let ty = if gable_ridge_dm.is_some() { roof_dm + 1.0 } else { top_dm };
            emit(FarWall { head: head(RIGHT), ..FarWall::new(rx, rz, hd, along, base, ty, side_wall_flag(RIGHT)) });
            if site.on_street(RIGHT) {
                emit_street_skirt(&mut emit, rx, rz, hd, along);
            }
        }
    }
}

/// Fast zero-allocation plan-only conservative bound `[u0, w0, u1, w1]` (landmark-local metres)
/// guaranteed to enclose `Site::conservative_reach`'s `[u0, w0, u1, w1]` for spatial bucketing.
#[inline]
pub(crate) fn raw_fast_plan_reach(
    rec: &[u8; HOUSE_BYTES],
    hsx_body: &[u8],
    hsx_stride: u8,
    idx: usize,
    hsv_section: &[u8],
    form_off: Option<u32>,
    tuning: super::tuning::HouseTuning,
) -> [f32; 4] {
    let origin = raw_origin(rec);
    let w = i32::from(raw_width_q(rec));
    let d = i32::from(raw_depth_q(rec));
    let (lo_a, lo_o, hi_a, hi_o) = if raw_uses_general_plan(rec, form_off.is_some()) {
        // Encloses `general_conservative_reach`: ring corners + [0..w, -40..d] + max(out_street<=68, in_m<=310, desk<=293).
        const GENERAL_PAD: i32 = 320;
        let (mut a0, mut o0, mut a1, mut o1) = (0i32, -40i32, w, d);
        if let Some(off) = form_off {
            if let Some(([fa0, fo0], [fa1, fo1])) = form::raw_bounds(hsv_section, off) {
                a0 = a0.min(i32::from(fa0));
                o0 = o0.min(i32::from(fo0));
                a1 = a1.max(i32::from(fa1));
                o1 = o1.max(i32::from(fo1));
            }
        }
        (a0 - GENERAL_PAD, o0 - GENERAL_PAD, a1 + GENERAL_PAD, o1 + GENERAL_PAD)
    } else {
        let tuning = tuning.clamped();
        let out_scale = tuning.cornice_out_scale.max(tuning.bay_out_scale).max(1.0);
        let streets = raw_streets(rec);
        let seams = raw_wing_seams(hsx_body, hsx_stride, idx);
        let yards = raw_yards(hsx_body, hsx_stride, idx);
        let on_st = |side: usize| (streets >> side) & 1 != 0;
        let seam_on = |side: usize| (seams >> side) & 1 != 0;
        let corner_street = on_st(LEFT) || on_st(RIGHT);
        let front_m = if on_st(FRONT) && !seam_on(FRONT) {
            (108.0 * out_scale).ceil() as i32
        } else if corner_street && seams == 0 {
            (60.0 * out_scale).ceil() as i32
        } else {
            96
        };
        let side_m = |side: usize| -> i32 {
            if seam_on(side) {
                16
            } else if on_st(side) {
                (86.0 * out_scale).ceil() as i32
            } else {
                68
            }
        };
        let back_m = if seam_on(BACK) {
            16
        } else if on_st(BACK) || (yards >> BACK) & 1 != 0 {
            68
        } else {
            36
        };
        let mut hi_o = d + back_m;
        if raw_floors(rec) >= 1 && d < 440 {
            // Conservative upper bound on shallow-lot stair extension in `non_general_conservative_reach`.
            hi_o = hi_o.max(600);
        }
        (-side_m(LEFT), -front_m, w + side_m(RIGHT), hi_o)
    };
    let [u, ww] = origin;
    [
        lo_a as f32 / super::Q + u,
        lo_o as f32 / super::Q + ww,
        hi_a as f32 / super::Q + u,
        hi_o as f32 / super::Q + ww,
    ]
}
