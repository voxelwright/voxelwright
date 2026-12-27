//! Post-1945 midcentury / modern San Francisco concrete flat (`HouseStyle::ModernFlat`).
//!
//! Flat architectural concrete (`CONCRETE`) facade with minimal low metal coping, wide horizontal ribbon
//! window bands divided by slim dark steel mullions, and full data-driven overrides across wall colour,
//! lidar eave height, architectural details, and all five [`HouseTrade`] ground uses.

use super::build::Builder;
use super::common::{self, EffectiveBay, GroundPlan, Plan, RoofOpts, ShellOpts, UpperLayout, pick_scheme, round4};
use super::fittings::*;
use super::record::*;
use super::rooms;
use super::*;
use crate::kinds::*;

const MODERN_GROUND: i16 = 136;

fn paint(site: &Site) -> Paint {
    let conc = |c| kind(CONCRETE, c);
    // [concrete wall, anodized steel trim/coping, concrete shadow, dark concrete garage/plinth, warm wood entry]
    let [body, trim, shade, accent, door] = pick_scheme(site, 41, &[
        [conc(grey(3)), kind(STEEL, grey(12)), conc(grey(6)), conc(grey(10)), kind(WOOD, colour(2, 5))],
        [conc(colour(3, 1)), kind(STEEL, grey(6)), conc(colour(3, 7)), conc(grey(12)), kind(WOOD, colour(1, 5))],
        [conc(grey(4)), kind(STEEL, grey(13)), conc(grey(7)), conc(grey(11)), kind(WOOD, colour(2, 7))],
        [conc(colour(2, 7)), kind(STEEL, grey(12)), conc(colour(2, 8)), conc(grey(10)), kind(WOOD, colour(1, 6))],
    ]);
    let mut p = Paint {
        body,
        base: conc(grey(9)),
        trim,
        shade,
        accent,
        sash: trim,
        shop: accent,
        shop_light: trim,
        gold: kind(STEEL, grey(4)),
        gilt: kind(WOOD, colour(2, 5)),
        door,
        roof: kind(ROOFING, grey(10)),
        iron: kind(STEEL, grey(13)),
        room: [kind(PLASTER, WHITE), kind(PLASTER, grey(1)), kind(PLASTER, colour(3, 0)), kind(PLASTER, grey(2))],
        floor: kind(WOOD, colour(2, 7)),
        cloth: [kind(PLASTER, grey(2)), kind(PLASTER, colour(3, 0))],
    };
    common::apply_paint_overrides(&mut p, site);
    p
}

struct ModernPlan {
    plan: Plan,
    ground: GroundPlan,
    upper: UpperLayout,
    choices: HouseChoices,
}

#[cfg(test)]
pub(super) fn test_plan(site: &Site) -> Plan {
    plan_of(site).plan
}

fn plan_of(site: &Site) -> ModernPlan {
    let choices = HouseChoices::resolve(site);
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(site, &choices, w, d, corner);
    let ground = common::plan_ground(site, &choices, w, stair, door);
    let upper = common::plan_upper_layout(site, &choices, w, d, corner, stair, door);

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let max_zone = ground.zones.iter().map(|z| z.floor).max().unwrap_or(ground.lobby);
    let measured = site.extras.gable_rise_dm != 0;
    let default_ground_h = if ground.trade == HouseTrade::Stoop { 128 } else { MODERN_GROUND };
    let min_ground_y = common::ground_clear_y(site, max_front, max_side, max_zone.max(ground.lobby), default_ground_h);
    let floors = if measured {
        // Lower only what the measured eave requires. Leave at least
        // 2.4 m clear under the 30 cm slab, including on a sloping front.
        common::allocate_floors_with_minimum(site, min_ground_y, MODERN_GROUND, 96 + SLAB)
    } else {
        common::allocate_floors(site, min_ground_y, default_ground_h)
    };
    let gable = measured.then(|| {
        let deck = *floors.last().unwrap();
        let ridge = i16::from(site.eave_2dm) * 8 + i16::from(site.extras.gable_rise_dm) * 4;
        super::gable::Gable { width: w, deck, ridge: ridge.clamp(deck + 40, deck + 120) }
    });

    let shop = ground.zones.first().map_or(ground.lobby, |z| z.floor);
    let hall = ground.zones.iter().map(|z| z.floor).min().unwrap_or(ground.lobby);
    let plan = Plan {
        w,
        d,
        corner,
        right_street: site.on_street(RIGHT),
        back_street: site.on_street(BACK),
        shop,
        hall,
        low: None,
        lobby: ground.lobby,
        floors,
        front: upper.front.clone(),
        side: upper.side.clone(),
        stair,
        bay: upper.bay,
        garages: ground.garages.clone(),
        parapet: common::effective_parapet(&choices, site),
        gable,
        wing_seams: site.extras.wing_seams,
    };
    ModernPlan { plan, ground, upper, choices }
}

/// The offline fitter currently supplies a centered ridge for a single
/// street-facing garage and flat. Reject an impossible pair of heights
/// before replacing any part of the installed city.
pub(crate) fn fits_measured_gable(site: &Site) -> bool {
    if site.house_style() != HouseStyle::ModernFlat || site.house_trade() != HouseTrade::Garages
        || site.streets != 1 || site.floors != 1 || site.eave_2dm == 0
        || site.extras.wing_seams != 0 || site.extras.has(ORN_SECONDARY_WING)
        || site.extras.ground_pattern != 0 || site.extras.bay_extra != 0
        || !matches!(site.bay_override(), BayOverride::None | BayOverride::StyleDefault)
    {
        return false;
    }
    let mp = plan_of(site);
    let Some(roof) = mp.plan.gable else { return false };
    let requested = i16::from(site.eave_2dm) * 8;
    let [left, right] = mp.plan.stair;
    // One through-flat beside the stair. Permit one 20 cm wire increment
    // of clearance adjustment at the eave, with no change to the ridge.
    left - WALL - PARTITION < 100 && mp.plan.w - WALL - right - PARTITION >= 100
        && (roof.deck - requested).abs() <= 8
        && roof.ridge == requested + i16::from(site.extras.gable_rise_dm) * 4
        && mp.upper.bay_mode == EffectiveBay::None && !mp.upper.has_turret
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let mp = plan_of(site);
    let plan = &mp.plan;
    let choices = &mp.choices;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = common::ground_halls(plan, &mp.ground, choices);
        let base_top = plan.first() - 12;
        let base_band = site.dark_base().then_some((p.base, base_top));
        common::shell(b, &p, plan, &steps, ShellOpts { base_band, clapboard: choices.cladding.clapboard_groove.map(|g| (p.shade, g)), legacy_shell: false });
        common::build_ground_facade(b, &p, plan, &mp.ground, site, choices, base_top);
        common::build_upper_layout(b, &p, plan, site, &mp.upper, choices, p.body, 210);
        common::build_roofline(b, &p, plan, &mp.upper, choices, p.body);
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, choices, RoofOpts::MODERN);
        rooms::stairs_and_flats(b, &p, plan, site, &mp.ground);
        rooms::ground_for_trade(b, &p, plan, &mp.ground, site);
        common::clip_party_overhangs(b, plan, 24);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    if choices.cladding.brick_wear {
        common::push_brick_skin(&mut b.house, p.body, site.wall_ci > 0);
    }
    let lowest = mp.ground.zones.iter().map(|z| z.floor).min().unwrap_or(plan.lobby).min(plan.lobby).min(mp.ground.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = if mp.upper.bay_mode != EffectiveBay::None || mp.upper.has_turret || mp.ground.trade == HouseTrade::Stoop || mp.ground.garage_stoop { 100 } else { 60 };
    let side_clear = if mp.upper.bay_mode != EffectiveBay::None || mp.upper.has_turret { 72 } else { 40 };
    common::finish_house(b, site, plan, right, dig_y, front_clear, side_clear)
}
