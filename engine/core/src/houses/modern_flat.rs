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

fn plan_of(site: &Site) -> ModernPlan {
    let choices = HouseChoices::resolve(site);
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(site, &choices, w, d, corner);
    let mut ground = common::plan_ground(site, &choices, w, stair, door);
    let upper = common::plan_upper_layout(site, &choices, w, d, corner, stair, door);

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let default_ground_h = if ground.trade == HouseTrade::Stoop { 128 } else { MODERN_GROUND };
    let min_ground_y = common::ground_clear_y(site, &ground, max_front, max_side, default_ground_h);
    let floors = common::allocate_floors(site, min_ground_y, default_ground_h);
    common::settle_ground_to_plan(site, &mut ground, floors[0]);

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
        wing_seams: site.extras.wing_seams,
    };
    ModernPlan { plan, ground, upper, choices }
}

pub(super) fn shell_plan(site: &Site, oriented: &Site) -> (Paint, Plan, Vec<common::PlacedBay>) {
    let layout = plan_of(oriented);
    (paint(site), layout.plan, layout.upper.placed_bays)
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
        let base_band = (site.dark_base() || site.extras.base_colour().is_some()).then_some((p.base, base_top));
        common::shell(b, &p, plan, &steps, ShellOpts { base_band, clapboard: common::clapboard_opt(site, choices, p.shade), legacy_shell: false });
        common::build_ground_facade(b, &p, plan, &mp.ground, &mp.upper, site, choices, base_top);
        common::build_upper_layout(b, &p, plan, site, &mp.upper, choices, p.body, 210);
        common::build_roofline(b, &p, plan, site, &mp.upper, choices, p.body);
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, choices, RoofOpts::MODERN);
        let (left_doors, right_doors) = common::ground_lobby_doors(site, plan, &mp.ground);
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::ground_for_trade(b, &p, plan, &mp.ground, site, choices);
        common::clip_party_overhangs(b, plan, 24);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    if choices.cladding.brick_wear {
        common::push_brick_skin(&mut b.house, p.body, site.wall_ci > 0);
    }
    let lowest = mp.ground.zones.iter().map(|z| z.floor).min().unwrap_or(plan.lobby).min(plan.lobby).min(mp.ground.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = (if mp.upper.bay_mode != EffectiveBay::None || mp.upper.has_turret || mp.ground.trade == HouseTrade::Stoop || mp.ground.garage_stoop { 100 } else { 60 })
        .max(mp.upper.max_bay_out(FRONT) + 28);
    let side_clear = (if mp.upper.bay_mode != EffectiveBay::None || mp.upper.has_turret { 72 } else { 40 })
        .max(mp.upper.max_bay_out(LEFT).max(mp.upper.max_bay_out(RIGHT)) + 28);
    common::finish_house(b, site, plan, right, dig_y, front_clear, side_clear)
}
