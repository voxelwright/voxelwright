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

use super::form::{self, Form};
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
}

impl HouseExtras {
    pub const DEFAULT: Self = Self {
        roof_extra: 0,
        ornament: 0,
        bay_cols: 0,
        trim_ci: 0,
        wing_seams: 0,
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
    };

    #[inline]
    pub const fn is_default(&self) -> bool {
        self.roof_extra == 0
            && self.ornament == 0
            && self.bay_cols == 0
            && self.trim_ci == 0
            && self.wing_seams == 0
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
        let s = self.wing_seams;
        let wing_seams = (s & 0b1001) | ((s & 0b10) << 1) | ((s & 0b100) >> 1);
        Self { wing_seams, ..*self }
    }

    #[inline]
    pub const fn encode_bytes(&self) -> [u8; HOUSE_EXTRAS_BYTES] {
        [
            self.roof_extra,
            self.ornament,
            self.bay_cols,
            self.trim_ci,
            self.wing_seams,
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
            self.single_home as u8,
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
        if b[3] > MAX_WALL_CI || b[4] > 15 || b[12] > MAX_WALL_CI || b[15] > 1 {
            return None;
        }
        if b[14] != 0 && (b[15] != 0 || b[0] != RoofExtra::GablePeak as u8 || !(10..=30).contains(&b[14])) {
            return None;
        }
        Some(Self {
            roof_extra: b[0],
            ornament: b[1],
            bay_cols: b[2],
            trim_ci: b[3],
            wing_seams: b[4],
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
            single_home: b[15] == 1,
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
    let (mut near, mut within) = (f32::INFINITY, false);
    for l in lines {
        let ([dx, dz], [wx, wz]) = ([x - l.from[0], z - l.from[1]], l.way);
        let t = (dx * wx + dz * wz).clamp(0.0, l.long);
        near = near.min((dx - wx * t).hypot(dz - wz * t));
        // Whether the line east of the place crosses this side.
        let end = dz - wz * l.long;
        if (dz >= 0.0) != (end >= 0.0) && dx < wx * dz / wz {
            within = !within;
        }
    }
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

    /// Whether this building brings no shop of its own and lets its street floor to directory shops.
    /// Matches [`super::House::let_out`] without building the house.
    #[inline]
    pub const fn let_out(&self) -> bool {
        self.uses_general_plan()
            && matches!(
                super::towers::ground_for(self.house_style(), self.house_trade()),
                super::towers::Ground::Shops
            )
    }

    /// Whether landmark-local `(u, w)` (metres) lies inside this building's lot without building the house.
    #[inline]
    pub fn in_lot(&self, origin: [f32; 2], u: f32, w: f32) -> bool {
        let (a, o) = ((u - origin[0]) * super::Q, (w - origin[1]) * super::Q);
        if let Some(ring) = self.form.as_ref().and_then(|f| f.rings.first()) {
            return ring.deep(a, o) >= 0.0;
        }
        a >= 0.0 && o >= 0.0 && a < f32::from(self.width) && o < f32::from(self.depth)
    }

    /// Conservative bounding box `[u0, y0, w0, u1, y1, w1]` in landmark-local metres guaranteed to
    /// enclose [`super::House::reach`] without building the house.
    pub fn conservative_reach(&self, origin: [f32; 2], tuning: super::tuning::HouseTuning) -> [f32; 6] {
        let tuning = tuning.clamped();
        let (mut lo_a, mut hi_a) = (0i32, i32::from(self.width));
        let (mut lo_o, mut hi_o) = (0i32, i32::from(self.depth));
        let (lo_y, hi_y);

        if self.uses_general_plan() {
            let mut min_g_cm = i32::MAX;
            let mut max_top_q = 0i32;
            if let Some(form) = &self.form {
                for ring in &form.rings {
                    let ([a0, o0], [a1, o1]) = ring.bounds();
                    lo_a = lo_a.min(i32::from(a0));
                    lo_o = lo_o.min(i32::from(o0));
                    hi_a = hi_a.max(i32::from(a1));
                    hi_o = hi_o.max(i32::from(o1));
                    for c in ring.loops.iter().flatten() {
                        min_g_cm = min_g_cm.min(i32::from(c.ground));
                    }
                }
                for v in &form.volumes {
                    max_top_q = max_top_q.max(i32::from(v.top) * 4);
                }
            } else {
                for &c in self.ground.iter().flatten() {
                    min_g_cm = min_g_cm.min(i32::from(c));
                }
                max_top_q = self.eave_q().map_or(150 + i32::from(self.floors) * 130, i32::from);
            }
            if min_g_cm == i32::MAX {
                min_g_cm = 0;
            }
            let min_g_q = (min_g_cm * 2) / 5;
            // Balconies, cornices, entrance hoods, mitred corners, and street clears stay well within 2.4 m.
            const MARGIN_XZ: i32 = 96;
            lo_a -= MARGIN_XZ;
            hi_a += MARGIN_XZ;
            lo_o -= MARGIN_XZ;
            hi_o += MARGIN_XZ;
            lo_y = min_g_q.min(0) - 128;
            let crown_margin = match self.house_style() {
                HouseStyle::PostmodernStone => 420,
                HouseStyle::GlassCurtain => 280,
                _ => 240,
            };
            hi_y = (max_top_q + crown_margin).max(lo_y + 240);
        } else {
            let out_scale = tuning.cornice_out_scale.max(tuning.bay_out_scale).max(1.0);
            let front_m = if self.on_street(FRONT) && !self.extras.seam_on(FRONT) {
                (112.0 * out_scale).ceil() as i32
            } else {
                96
            };
            let side_m = |side: usize| -> i32 {
                if self.extras.seam_on(side) {
                    16
                } else if self.on_street(side) {
                    (88.0 * out_scale).ceil() as i32
                } else {
                    68
                }
            };
            let back_m = if self.extras.seam_on(BACK) {
                16
            } else if self.on_street(BACK) {
                72
            } else {
                40
            };
            lo_a -= side_m(LEFT);
            hi_a += side_m(RIGHT);
            lo_o -= front_m;
            hi_o += back_m;

            let mut min_g_cm = 0i32;
            let mut max_g_cm = 0i32;
            for &c in self.ground.iter().flatten() {
                min_g_cm = min_g_cm.min(i32::from(c));
                max_g_cm = max_g_cm.max(i32::from(c));
            }
            let min_g_q = (min_g_cm * 2) / 5;
            let max_g_q = (max_g_cm * 2 + 4) / 5;
            lo_y = min_g_q.min(0) - 128;
            let base_roof = match self.eave_q() {
                Some(eq) => i32::from(eq) + i32::from(self.extras.gable_rise_dm) * 4,
                None => {
                    let g_h = (196.0 * tuning.ground_scale).ceil() as i32;
                    let u_h = (f32::from(self.floors) * 152.0 * tuning.storey_scale).ceil() as i32;
                    max_g_q.max(0) + g_h + u_h
                }
            };
            hi_y = base_roof + 320 + tuning.parapet_offset_q.max(0.0).ceil() as i32;
        }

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

    /// A survey key can have several wings. Resolve the key and front corner
    /// uniquely, then require the entire lot, slope and grammar to still match.
    pub fn resolve(&self, records: &[[u8; HOUSE_BYTES]], sites: &[Site]) -> Option<usize> {
        let i = records.iter().position(|r| r == self.house)?;
        let site = sites.get(i)?;
        // Also refuse two survey keys claiming the same physical frontage.
        if site.key == 0 || sites.iter().enumerate().any(|(j, other)| {
            i != j && other.corner == site.corner && (other.key == site.key || other.turn == site.turn)
        }) {
            return None;
        }
        // Legacy readers treat unknown grammar codes as Auto. An explicit
        // request must describe a known layout, without that fallback.
        let ex = &site.extras;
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
