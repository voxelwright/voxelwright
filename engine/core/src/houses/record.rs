//! The record a whole building is made from (`HSE1`, behind the place's rules in their pack).
//!
//! ```text
//! 'HSE1'  u32 houses
//! house   u64 the survey's outline it stands in for (`key`)
//!         i32 corner x, corner z (cm)   i32 turn (millionths of a radian)   i32 foot (cells)
//!         u16 width, depth (cm)   u8 style (0..=4)   u8 floors over the street storey (0..=10)
//!         u8 sides on a street   u8 trade (0..=4)   u8 colours (255: by the seed)
//!         u8 wall_ci (0: scheme, 1..=247: palette)   u8 eave_2dm (0: default, 20 cm steps)   u8 detail_flags
//!         u32 seed   i16 × 4 × 9 the ground along each side, cm over the foot
//! ```
//! Sides are front, left, right, back; their heights run with `a` (front and back) or `o` (left and right).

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
pub const HOUSE_BYTES: usize = 40 + 2 * 4 * KNOTS;
/// Byte width of one legacy `HSX1` extension record (8 bytes/house, decoded cleanly for backward compatibility).
pub const HSX1_BYTES: usize = 8;
/// Byte width of one enlarged `HSX2` extension record (16 bytes/house, aligned 1:1 with `HSE1`).
pub const HOUSE_EXTRAS_BYTES: usize = 16;
/// Byte width of one footprint-measured outline bay record in an `HSB1` section (12 bytes/bay).
pub const HOUSE_BAY_BYTES: usize = 12;
/// Maximum number of outline bays accepted in a single `HSB1` section.
pub const MAX_HOUSE_BAYS: usize = 524_288;

/// Bay window shape code encoded in `HSB1` byte 5 (`BaySpec::shape`).
pub const BAY_SHAPE_CANTED: u8 = 0;
pub const BAY_SHAPE_SQUARE: u8 = 1;
pub const BAY_SHAPE_ROUND: u8 = 2;

/// One footprint-measured projecting bay on a building street side (`HSB1`, #2580).
/// All geometric lengths are stored in quarter cells (`2.5 cm`, matching [`Site::width`] and [`Site::depth`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct BaySpec {
    /// Street side index (`FRONT = 0`, `LEFT = 1`, `RIGHT = 2`, `BACK = 3`).
    pub side: u8,
    /// Bay shape (`BAY_SHAPE_CANTED = 0`, `BAY_SHAPE_SQUARE = 1`, `BAY_SHAPE_ROUND = 2`).
    pub shape: u8,
    /// Bay center along the side (`a` on `FRONT`/`BACK`, `o` on `LEFT`/`RIGHT`) in quarter cells.
    pub at: i16,
    /// Bay base width along the wall in quarter cells.
    pub w: i16,
    /// Bay outward projection depth in quarter cells.
    pub out: i16,
}

impl BaySpec {
    #[inline]
    pub const fn mirrored(self, width_q: i16) -> Self {
        match self.side as usize {
            FRONT | BACK => Self { at: width_q.saturating_sub(self.at), ..self },
            LEFT => Self { side: RIGHT as u8, ..self },
            RIGHT => Self { side: LEFT as u8, ..self },
            _ => self,
        }
    }

    #[inline]
    pub fn encode_bytes(self, house_index: u32) -> [u8; HOUSE_BAY_BYTES] {
        let cm = |q: i16| ((u32::from(q.max(0) as u16) * 5) / 2).min(u32::from(u16::MAX)) as u16;
        let mut b = [0u8; HOUSE_BAY_BYTES];
        b[0..4].copy_from_slice(&house_index.to_le_bytes());
        b[4] = self.side;
        b[5] = self.shape;
        b[6..8].copy_from_slice(&cm(self.at).to_le_bytes());
        b[8..10].copy_from_slice(&cm(self.w).to_le_bytes());
        b[10..12].copy_from_slice(&cm(self.out).to_le_bytes());
        b
    }

    #[inline]
    pub fn read(b: &[u8; HOUSE_BAY_BYTES]) -> Option<(u32, Self)> {
        let house_index = u32::from_le_bytes(*b.get(0..4)?.first_chunk::<4>()?);
        let side = b[4];
        let shape = b[5];
        let at_cm = u16::from_le_bytes(*b.get(6..8)?.first_chunk::<2>()?);
        let w_cm = u16::from_le_bytes(*b.get(8..10)?.first_chunk::<2>()?);
        let out_cm = u16::from_le_bytes(*b.get(10..12)?.first_chunk::<2>()?);
        if side > 3 || shape > BAY_SHAPE_ROUND || at_cm > 8000 || !(80..=600).contains(&w_cm) || !(30..=200).contains(&out_cm) {
            return None;
        }
        let quarter = |cm: u16| i16::try_from((u32::from(cm) * 2 + 2) / 5).ok();
        Some((
            house_index,
            Self {
                side,
                shape,
                at: quarter(at_cm)?,
                w: quarter(w_cm)?,
                out: quarter(out_cm)?,
            },
        ))
    }
}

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
/// Explicit dark window sash / trim preference (era/use/cladding-driven: e.g. 1980-on anodized frames, commercial/concrete).
pub const ORN2_DARK_SASH: u8 = 1 << 7;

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
    /// Four-sided pitched hipped shingle roof (`eave_2dm` = gutter, high nibble of `roof_extra` = rise in 20 cm steps).
    Hipped = 4,
    /// Spanish / Mediterranean overhanging terracotta barrel-tile eave skirt.
    TileEave = 5,
    /// Spanish / Mission Revival curved scalloped central parapet with terracotta coping.
    ShapedParapet = 6,
    /// Upturned corner eave / pagoda trim (reserved).
    PagodaEave = 7,
    /// Plain sloping front/side shingle hipped band following projecting bays over a flat rear deck (no dormers/cresting).
    HipBand = 8,
}

impl RoofExtra {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v & 0x0F {
            1 => Self::GablePeak,
            2 => Self::Pediment,
            3 => Self::Mansard,
            4 => Self::Hipped,
            5 => Self::TileEave,
            6 => Self::ShapedParapet,
            7 => Self::PagodaEave,
            8 => Self::HipBand,
            _ => Self::Auto,
        }
    }

    /// Whether this roofline extra currently has dedicated 3D voxel geometry implemented.
    #[inline]
    pub const fn is_drawn(self) -> bool {
        matches!(
            self,
            Self::Auto
                | Self::GablePeak
                | Self::Pediment
                | Self::Mansard
                | Self::Hipped
                | Self::TileEave
                | Self::ShapedParapet
                | Self::HipBand
        )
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
    /// Post-1930 plain wall-coloured rectangular bay box (no stepped corbel base, no dark apron panel, no heavy top cornice).
    PlainSquare = 4,
}

impl BayExtra {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Round,
            2 => Self::Turret,
            3 => Self::Recessed,
            4 => Self::PlainSquare,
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

/// Rooftop stair-access form encoded in `HouseExtras::roof_access` (`HSX2` byte 14).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum RoofAccess {
    #[default]
    Auto = 0,
    /// Compact low waterproof roof hatch (`<= 0.5 m` high) for 2–3 storey houses and flats.
    Hatch = 1,
    /// Full walk-in rooftop stair bulkhead (`2.4 m` high) for taller blocks and apartments.
    Bulkhead = 2,
}

impl RoofAccess {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Hatch,
            2 => Self::Bulkhead,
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
    /// Byte 14: Rooftop stair-access form (`RoofAccess`: `0 = Auto`, `1 = Hatch`, `2 = Bulkhead`).
    pub roof_access: u8,
    /// Byte 15: Whole-front ground-floor distinct shop unit count (`0 = auto`, `1..=8`, used for 1-storey commercial strips).
    pub shop_units: u8,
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
        roof_access: 0,
        shop_units: 0,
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
            && self.roof_access == 0
            && self.shop_units == 0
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
        RoofExtra::from_u8(self.roof_extra & 0x0F)
    }

    /// Optional roof vertical rise in quarter cells encoded in the high nibble of `roof_extra`
    /// (`0` = style/roof default, `1..=15` in `20 cm` = `8 q` steps up to `3.0 m`).
    #[inline]
    pub const fn roof_rise_q(&self) -> i16 {
        ((self.roof_extra >> 4) as i16) * 8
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
    pub const fn roof_access_kind(&self) -> RoofAccess {
        RoofAccess::from_u8(self.roof_access)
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
            self.roof_access,
            self.shop_units,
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
        if b[3] > MAX_WALL_CI || b[4] > 15 || b[12] > MAX_WALL_CI || b[14] > 2 || b[15] > 8 {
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
            roof_access: b[14],
            shop_units: b[15],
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
}

impl HouseStyle {
    /// All supported architectural styles in wire-code order (`0..=4`).
    pub const ALL: [Self; 5] = [
        Self::Edwardian,
        Self::BrickCommercial,
        Self::StuccoApartment,
        Self::VictorianFlat,
        Self::ModernFlat,
    ];

    /// Converts a raw `HSE1` style byte into a typed [`HouseStyle`], rejecting unknown reserved codes (`> 4`).
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Edwardian),
            1 => Some(Self::BrickCommercial),
            2 => Some(Self::StuccoApartment),
            3 => Some(Self::VictorianFlat),
            4 => Some(Self::ModernFlat),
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
#[derive(Clone, Copy, Debug)]
pub struct LotLine {
    pub from: [f32; 2],
    pub way: [f32; 2],
    pub inward: [f32; 2],
    pub long: f32,
    /// Whether it lies on a street, or against a neighbour.
    pub street: bool,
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
    /// Optional footprint-measured projecting bays from trailing `HSB1` section (empty when absent).
    pub bays: Vec<BaySpec>,
}

impl Site {
    /// A corner lot of 18 by 21 metres on level ground.
    #[cfg(test)]
    pub(crate) fn level(corner: [i32; 2], turn: i32, foot: i32) -> Self {
        Self {
            key: 1, corner, turn, foot, width: 720, depth: 840, style: 0, floors: 3, streets: 0b11, trade: 0,
            scheme: 255, wall_ci: 0, eave_2dm: 0, detail_flags: 0, seed: 1909, ground: [[0; KNOTS]; 4],
            extras: HouseExtras::DEFAULT,
            bays: Vec::new(),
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

    /// Whether any of the `HSE1` bytes `33..=35`, `HSX2` extras, or `HSB1` outline bays carry architectural data.
    #[inline]
    pub fn has_data_overrides(&self) -> bool {
        self.wall_ci != 0 || self.eave_2dm != 0 || self.detail_flags != 0 || !self.extras.is_default() || !self.bays.is_empty()
    }

    /// Whether this record matches the legacy Edwardian bit-identical contract (`bytes 33..35 == 0`, `HSX1` default, no `HSB1`, `floors >= 1`, `trade <= 1`).
    #[inline]
    pub fn is_legacy_edwardian(&self) -> bool {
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
        let bays = self.bays.iter().map(|b| b.mirrored(self.width)).collect();
        Self { streets, ground, extras: self.extras.mirrored(), bays, ..self.clone() }
    }

    /// The four sides of its lot in cells of the world, numbered as `FRONT` and the others are.
    pub fn lot_lines(&self) -> [LotLine; 4] {
        let (s, c) = (self.turn as f32 * 1e-6).sin_cos();
        let (along, back) = ([c, s], [-s, c]);
        let [wide, deep] = [self.width, self.depth].map(|v| f32::from(v) * 0.25);
        let at = |a: f32, o: f32| [0, 1].map(|i| self.corner[i] as f32 * 0.1 + along[i] * a + back[i] * o);
        let line = |side: usize, from: [f32; 2], way: [f32; 2], inward: [f32; 2], long: f32| LotLine { from, way, inward, long, street: self.on_street(side) };
        [
            line(FRONT, at(0.0, 0.0), along, back, wide),
            line(LEFT, at(0.0, 0.0), back, along, deep),
            line(RIGHT, at(wide, 0.0), back, along.map(|v| -v), deep),
            line(BACK, at(0.0, deep), along, back.map(|v| -v), wide),
        ]
    }

    /// True when the lot's front lies within ~4.6 degrees of a world cardinal axis (X or Z).
    /// Off-axis rotated lots skip protruding 2.5 cm fine clapboard groove bars that otherwise alias into comb/waffle gaps.
    #[inline]
    pub fn is_axis_aligned(&self) -> bool {
        let (s, c) = (self.turn as f32 * 1e-6).sin_cos();
        s.abs().min(c.abs()) <= 0.08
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

    /// The highest and the lowest ground along part of a side.
    pub fn ground_between(&self, side: usize, from: f32, to: f32) -> [f32; 2] {
        (0..=8).map(|i| self.ground(side, from + (to - from) * i as f32 / 8.0)).fold([f32::INFINITY, f32::NEG_INFINITY], |[l, h], v| [l.min(v), h.max(v)])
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
            bays: Vec::new(),
        };
        let sound = (112..=2400).contains(&site.width)
            && (160..=3200).contains(&site.depth)
            && HouseStyle::from_u8(site.style).is_some()
            && site.floors <= MAX_FLOORS
            && site.streets <= 15
            && HouseTrade::from_u8(site.trade).is_some()
            && site.wall_ci <= MAX_WALL_CI
            && site.ground.iter().flatten().all(|v| (-1000..=3000).contains(v));
        sound.then_some(site)
    }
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
    if n > 65_536 {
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

/// Encodes per-house [`BaySpec`] entries into a trailing `HSB1` section (12 bytes per bay).
pub fn encode_bays(bays: &[(u32, BaySpec)]) -> Vec<u8> {
    let n = bays.len().min(MAX_HOUSE_BAYS);
    let mut out = Vec::with_capacity(8 + n.saturating_mul(HOUSE_BAY_BYTES));
    out.extend_from_slice(b"HSB1");
    out.extend_from_slice(&(n as u32).to_le_bytes());
    for &(house_index, spec) in &bays[..n] {
        out.extend_from_slice(&spec.encode_bytes(house_index));
    }
    out
}

/// Decodes a leading `HSB1` footprint-bay section (12 bytes/bay), returning `((house_index, BaySpec) list, trailing_bytes)`.
pub fn decode_bays_prefix(bytes: &[u8]) -> Option<(Vec<(u32, BaySpec)>, &[u8])> {
    if bytes.get(..4)? != b"HSB1" {
        return None;
    }
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if n > MAX_HOUSE_BAYS {
        return None;
    }
    let end = 8usize.checked_add(n.checked_mul(HOUSE_BAY_BYTES)?)?;
    let body = bytes.get(8..end)?;
    let rest = bytes.get(end..)?;
    let bays = body.as_chunks::<HOUSE_BAY_BYTES>().0.iter().map(BaySpec::read).collect::<Option<Vec<_>>>()?;
    Some((bays, rest))
}

/// Every house of a section at the start of `bytes`, returning the remaining trailing slice.
pub fn decode_prefix(bytes: &[u8]) -> Option<(Vec<Site>, &[u8])> {
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if !starts(bytes) || n > 65_536 {
        return None;
    }
    let end = 8usize.checked_add(n.checked_mul(HOUSE_BYTES)?)?;
    let body = bytes.get(8..end)?;
    let rest = bytes.get(end..)?;
    let sites = body.as_chunks::<HOUSE_BYTES>().0.iter().map(Site::read).collect::<Option<Vec<_>>>()?;
    Some((sites, rest))
}

/// Every house of a section, or None where any of it is unsound.
pub fn decode(bytes: &[u8]) -> Option<Vec<Site>> {
    decode_prefix(bytes).and_then(|(sites, rest)| rest.is_empty().then_some(sites))
}
