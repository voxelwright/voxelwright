//! Per-slot architectural choice resolution (#2580).
//!
//! `HouseChoices::resolve(site)` is the single place in the whole-building engine where a legacy
//! [`HouseStyle`] preset combines with data overrides (`HSE1` bytes `33..=35` and `HSX2` extras)
//! into independent per-slot choices (`cladding`, `bay`, `window`, `roofline`, `ground`, `entry`,
//! `trim`). Shared builders in `common.rs` consume [`HouseChoices`] exclusively and never branch
//! on `HouseStyle`.

use super::common::{EffectiveBay, EffectiveWin};
use super::record::*;
use crate::kinds::*;
use crate::tree::Kind;

/// How projecting bay tops terminate under the roofline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BayCapStyle {
    Cornice,
    Parapet,
    FlatCoping,
}

/// Resolved street roofline crown geometry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoofCrown {
    /// Standard bracketed Edwardian/Victorian cornice (optional gabled front crest).
    Cornice { gabled_crest: bool },
    /// Heavy deep-bracketed commercial cornice.
    HeavyCornice,
    /// Stepped Deco/stucco parapet with optional central step height.
    SteppedParapet { step: i16 },
    /// Minimal flat metal coping.
    FlatCoping,
    /// Full-width 3D peaked triangular front gable with raking bargeboards and attic window.
    GablePeak,
    /// Bracketed cornice crowned by a classical centered triangular pediment.
    Pediment,
    /// Steep dark-slate mansard attic roof skirt with projecting dormers and iron cresting.
    Mansard,
    /// Simple four-sided pitched shingle hipped roof rising cleanly from overhanging street eaves.
    Hipped,
    /// Plain sloping front/side shingle hipped band following projecting bays over a flat rear deck.
    HipBand,
    /// Spanish / Mediterranean overhanging terracotta barrel-tile eave skirt.
    TileEave,
    /// Spanish / Mission Revival curved scalloped central parapet with terracotta coping.
    ShapedParapet,
}

/// Which material caps party-wall parapets along non-street lot lines.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PartyCoping {
    /// Matches `p.trim`.
    Trim,
    /// Fixed concrete tone (`grey(3)` for stucco parapet, `grey(5)` for cornice/commercial).
    ConcreteGrey(u8),
}

/// Ground-to-upper horizontal transition band.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PodiumBelt {
    HeavyMoulded,
    Slim,
    EdwardianBelt,
    WaterTable { stoop_at_lobby: bool },
}

/// Upper-floor stringcourse rhythm on multi-storey walls.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stringcourse {
    None,
    EveryUpperFloor { h: i16, out: i16 },
    TopFloorOnly,
}

/// Resolved exterior cladding material & surface behaviour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CladdingSlot {
    pub kind: Cladding,
    /// Whether rooftop stair bulkheads clad in trim-painted wood rather than main body masonry.
    pub wood_bulkhead: bool,
    /// Clapboard groove pitch in quarter cells (`Some(8)` for horizontal wood clapboard).
    pub clapboard_groove: Option<i16>,
    /// Whether to apply brick tonal weathering skin.
    pub brick_wear: bool,
}

/// Resolved projecting bay configuration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BaySlot {
    pub mode: EffectiveBay,
    pub extra: BayExtra,
    /// Explicit twin side-by-side bays request (`ORN_TWIN_BAYS`).
    pub twin_bays: bool,
    /// Style default: narrow/medium non-corner lots (`5.8..=9.75 m`) prefer full-width twin bays.
    pub auto_twin_narrow: bool,
    /// Whether canted bays use ornate Victorian trim wraps (`build_victorian_bay`).
    pub victorian_bay_trim: bool,
    /// Post-1930 plain wall-coloured square bay (no stepped corbel base, dark panel, or heavy cornice).
    pub plain_square: bool,
    /// How projecting bay tops terminate under the roofline.
    pub cap: BayCapStyle,
}

/// Resolved upper-storey window style and lintel ornament.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowSlot {
    pub mode: EffectiveWin,
    pub extra: WindowExtra,
    pub arched_lintels: bool,
}

/// Resolved roofline crown, parapet defaults, and bay-capping ordering.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RooflineSlot {
    pub crown: RoofCrown,
    pub requested_extra: RoofExtra,
    pub roof_access: RoofAccess,
    pub parapet_default: i16,
    pub crest_peak: i16,
    pub party_coping: PartyCoping,
    /// Preserves exact painter/place order between styles whose default crown wraps bays inline
    /// (`Edwardian`, `VictorianFlat`) vs flat styles where bay caps emit after the wall crown.
    pub inline_bay_caps: bool,
    /// Whether `RoofOverride::StyleDefault` was overridden explicitly.
    pub explicit_override: bool,
}

/// Resolved ground-floor trade, split pattern, side-street rule, and garage/lobby specs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GroundSlot {
    pub trade: HouseTrade,
    pub pattern: GroundPattern,
    pub side_ground: SideGround,
    pub garage_max_w: i16,
    pub garage_h: i16,
    pub modern_garage_door: bool,
    pub lobby_floor: Kind,
    pub prefer_side_stair: bool,
}

/// Resolved pedestrian entry portal and shopfront recess behaviour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EntrySlot {
    pub portal: EntryStyle,
    /// Whether `HSX2::entry_style` explicitly requested a portal style rather than using the style default.
    pub explicit_portal: bool,
    pub recessed_shop_entry: bool,
}

/// Resolved trim, belt, stringcourse, and facade socket/ornament choices.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TrimSlot {
    pub podium_belt: PodiumBelt,
    pub stringcourse: Stringcourse,
    pub fire_escape: bool,
    pub pilasters: bool,
    pub spandrel_panels: bool,
    pub awning: bool,
    pub warm_trim: bool,
    pub railings: bool,
    pub fascia_sign: bool,
    pub blade_sign: bool,
    pub brackets: bool,
    pub plants: bool,
    pub balconies: bool,
    pub shutters: bool,
}

/// Complete set of resolved per-slot architectural choices for a whole building.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HouseChoices {
    pub cladding: CladdingSlot,
    pub bay: BaySlot,
    pub window: WindowSlot,
    pub roofline: RooflineSlot,
    pub ground: GroundSlot,
    pub entry: EntrySlot,
    pub trim: TrimSlot,
}

impl HouseChoices {
    /// Resolves `site.house_style()` defaults together with all `HSE1` and `HSX2` overrides in one place.
    pub fn resolve(site: &Site) -> Self {
        let style = site.house_style();
        let trade = site.house_trade();
        let ex = &site.extras;

        // 1. Cladding slot (explicit HSX2 override or style default).
        let default_cladding = match style {
            HouseStyle::Edwardian | HouseStyle::BrickCommercial => Cladding::Brick,
            HouseStyle::StuccoApartment => Cladding::Stucco,
            HouseStyle::VictorianFlat => Cladding::Clapboard,
            HouseStyle::ModernFlat => Cladding::Concrete,
        };
        let cladding_kind = match ex.cladding_kind() {
            Cladding::Auto => default_cladding,
            explicit => explicit,
        };
        let cladding = CladdingSlot {
            kind: cladding_kind,
            wood_bulkhead: matches!(style, HouseStyle::Edwardian | HouseStyle::VictorianFlat),
            clapboard_groove: match cladding_kind {
                Cladding::Clapboard => Some(8),
                Cladding::Slats => Some(6),
                _ => None,
            },
            brick_wear: cladding_kind == Cladding::Brick,
        };

        // 2. Bay slot.
        let bay_extra = ex.bay_extra_kind();
        let bay_mode = if let Some(first) = site.bays.first() {
            match first.shape {
                BAY_SHAPE_SQUARE => EffectiveBay::Square,
                BAY_SHAPE_ROUND => EffectiveBay::Round,
                _ => EffectiveBay::Canted,
            }
        } else if bay_extra == BayExtra::Round {
            EffectiveBay::Round
        } else {
            match site.bay_override() {
                BayOverride::StyleDefault => match style {
                    HouseStyle::Edwardian | HouseStyle::VictorianFlat => EffectiveBay::Canted,
                    HouseStyle::BrickCommercial | HouseStyle::StuccoApartment | HouseStyle::ModernFlat => EffectiveBay::None,
                },
                BayOverride::None => EffectiveBay::None,
                BayOverride::Canted => EffectiveBay::Canted,
                BayOverride::Square => EffectiveBay::Square,
            }
        };
        let default_bay_cap = match style {
            HouseStyle::Edwardian | HouseStyle::BrickCommercial | HouseStyle::VictorianFlat => BayCapStyle::Cornice,
            HouseStyle::StuccoApartment => BayCapStyle::Parapet,
            HouseStyle::ModernFlat => BayCapStyle::FlatCoping,
        };
        let requested_extra = ex.roof_kind();
        let bay_cap = match requested_extra {
            RoofExtra::Pediment => BayCapStyle::Cornice,
            RoofExtra::TileEave | RoofExtra::ShapedParapet => BayCapStyle::Parapet,
            RoofExtra::Mansard | RoofExtra::Hipped | RoofExtra::HipBand => BayCapStyle::FlatCoping,
            _ => match site.roof_override() {
                RoofOverride::StyleDefault => default_bay_cap,
                RoofOverride::Flat => BayCapStyle::FlatCoping,
                RoofOverride::Parapet => BayCapStyle::Parapet,
                RoofOverride::Cornice => BayCapStyle::Cornice,
            },
        };
        let bay = BaySlot {
            mode: bay_mode,
            extra: bay_extra,
            twin_bays: ex.has(ORN_TWIN_BAYS),
            auto_twin_narrow: matches!(style, HouseStyle::VictorianFlat),
            victorian_bay_trim: matches!(style, HouseStyle::VictorianFlat) && site.window_override() == WindowOverride::StyleDefault,
            plain_square: bay_extra == BayExtra::PlainSquare || matches!(style, HouseStyle::ModernFlat),
            cap: bay_cap,
        };

        // 3. Window slot.
        let win_mode = match site.window_override() {
            WindowOverride::StyleDefault => match style {
                HouseStyle::Edwardian => EffectiveWin::EdwardianSash,
                HouseStyle::BrickCommercial => EffectiveWin::RecessedSash,
                HouseStyle::StuccoApartment => EffectiveWin::Grouped,
                HouseStyle::VictorianFlat => EffectiveWin::VictorianSash,
                HouseStyle::ModernFlat => EffectiveWin::Ribbon,
            },
            WindowOverride::Sash => match style {
                HouseStyle::VictorianFlat => EffectiveWin::VictorianSash,
                HouseStyle::BrickCommercial => EffectiveWin::RecessedSash,
                _ => EffectiveWin::EdwardianSash,
            },
            WindowOverride::Grouped => EffectiveWin::Grouped,
            WindowOverride::Ribbon => EffectiveWin::Ribbon,
        };
        let win_extra = ex.win_extra_kind();
        let window = WindowSlot {
            mode: win_mode,
            extra: win_extra,
            arched_lintels: ex.has(ORN_ARCHED_LINTELS) || win_extra == WindowExtra::Arched,
        };

        // 4. Roofline slot.
        let heavy_cornice = matches!(style, HouseStyle::BrickCommercial);
        let (parapet_default, default_crown, default_party, inline_bay_caps) = match style {
            HouseStyle::Edwardian => (26, RoofCrown::Cornice { gabled_crest: false }, PartyCoping::ConcreteGrey(5), true),
            HouseStyle::BrickCommercial => (32, RoofCrown::HeavyCornice, PartyCoping::ConcreteGrey(5), false),
            HouseStyle::StuccoApartment => (36, RoofCrown::SteppedParapet { step: 20 }, PartyCoping::ConcreteGrey(3), false),
            HouseStyle::VictorianFlat => (28, RoofCrown::Cornice { gabled_crest: true }, PartyCoping::ConcreteGrey(5), true),
            HouseStyle::ModernFlat => (14, RoofCrown::FlatCoping, PartyCoping::Trim, false),
        };
        let (crown, party_coping, explicit_override) = match requested_extra {
            RoofExtra::GablePeak => (RoofCrown::GablePeak, default_party, true),
            RoofExtra::Pediment => (RoofCrown::Pediment, PartyCoping::ConcreteGrey(5), true),
            RoofExtra::Mansard => (RoofCrown::Mansard, default_party, true),
            RoofExtra::Hipped => (RoofCrown::Hipped, default_party, true),
            RoofExtra::HipBand => (RoofCrown::HipBand, default_party, true),
            RoofExtra::TileEave => (RoofCrown::TileEave, PartyCoping::ConcreteGrey(3), true),
            RoofExtra::ShapedParapet => (RoofCrown::ShapedParapet, PartyCoping::ConcreteGrey(3), true),
            _ => match site.roof_override() {
                RoofOverride::StyleDefault => (default_crown, default_party, false),
                RoofOverride::Flat => (RoofCrown::FlatCoping, PartyCoping::Trim, true),
                RoofOverride::Parapet => (RoofCrown::SteppedParapet { step: 20 }, PartyCoping::ConcreteGrey(3), true),
                RoofOverride::Cornice => (
                    if heavy_cornice { RoofCrown::HeavyCornice } else { RoofCrown::Cornice { gabled_crest: false } },
                    PartyCoping::ConcreteGrey(5),
                    true,
                ),
            },
        };
        let roofline = RooflineSlot {
            crown,
            requested_extra,
            roof_access: ex.roof_access_kind(),
            parapet_default,
            crest_peak: 36,
            party_coping,
            inline_bay_caps: inline_bay_caps && !explicit_override,
            explicit_override,
        };

        // 5. Ground slot.
        let is_modern = matches!(style, HouseStyle::ModernFlat);
        let lobby_floor = match (trade, is_modern) {
            (HouseTrade::Lobby, _) => kind(CONCRETE, colour(3, 1)),
            (HouseTrade::Garages, true) => kind(CONCRETE, grey(5)),
            _ => kind(CONCRETE, colour(3, 7)),
        };
        let ground = GroundSlot {
            trade,
            pattern: ex.ground_pattern_kind(),
            side_ground: ex.side_ground_kind(),
            garage_max_w: if is_modern { 196 } else { 116 },
            garage_h: if is_modern { 88 } else { 86 },
            modern_garage_door: is_modern,
            lobby_floor,
            prefer_side_stair: is_modern,
        };

        // 6. Entry slot.
        let default_portal = match style {
            HouseStyle::ModernFlat => EntryStyle::ModernSide,
            HouseStyle::StuccoApartment => EntryStyle::DecoPortal,
            HouseStyle::Edwardian | HouseStyle::BrickCommercial | HouseStyle::VictorianFlat => EntryStyle::Standard,
        };
        let raw_portal = ex.entry_style_kind();
        let portal = match raw_portal {
            EntryStyle::Auto => default_portal,
            explicit => explicit,
        };
        let entry = EntrySlot {
            portal,
            explicit_portal: raw_portal != EntryStyle::Auto,
            recessed_shop_entry: ex.has(ORN_RECESSED_ENTRY) || matches!(style, HouseStyle::BrickCommercial),
        };

        // 7. Trim & ornament slot.
        let podium_belt = match style {
            HouseStyle::BrickCommercial => PodiumBelt::HeavyMoulded,
            HouseStyle::ModernFlat => PodiumBelt::Slim,
            HouseStyle::Edwardian => PodiumBelt::EdwardianBelt,
            HouseStyle::StuccoApartment => PodiumBelt::WaterTable { stoop_at_lobby: false },
            HouseStyle::VictorianFlat => PodiumBelt::WaterTable { stoop_at_lobby: true },
        };
        let stringcourse = match style {
            HouseStyle::Edwardian => Stringcourse::EveryUpperFloor { h: 6, out: 2 },
            HouseStyle::VictorianFlat => Stringcourse::EveryUpperFloor { h: 5, out: 3 },
            HouseStyle::BrickCommercial => Stringcourse::TopFloorOnly,
            HouseStyle::StuccoApartment | HouseStyle::ModernFlat => Stringcourse::None,
        };
        let trim = TrimSlot {
            podium_belt,
            stringcourse,
            fire_escape: site.fire_escape() || (matches!(style, HouseStyle::BrickCommercial) && site.detail_flags == 0),
            pilasters: ex.has(ORN_PILASTERS),
            spandrel_panels: ex.has(ORN_SPANDREL_PANELS),
            awning: ex.has(ORN_AWNING),
            warm_trim: ex.has(ORN_WARM_TRIM),
            railings: ex.has2(ORN2_RAILING),
            fascia_sign: ex.has2(ORN2_FASCIA),
            blade_sign: ex.has2(ORN2_BLADE),
            brackets: ex.has2(ORN2_BRACKET),
            plants: ex.has2(ORN2_PLANT),
            balconies: ex.has2(ORN2_BALCONY),
            shutters: ex.has2(ORN2_SHUTTERS),
        };

        Self { cladding, bay, window, roofline, ground, entry, trim }
    }
}
