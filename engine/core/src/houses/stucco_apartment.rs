//! 1920s–1940s San Francisco stucco / Deco apartment block (`HouseStyle::StuccoApartment`).
//!
//! Smooth cream or terracotta stucco (`PLASTER`) facade with stepped Deco parapet and thin stone coping,
//! wide grouped / tripartite upper windows, dark stone ground base band, and full data-driven overrides
//! across wall colour, lidar eave height, architectural details, and all five [`HouseTrade`] ground uses.

use super::build::Builder;
use super::common::{self, EffectiveBay, GroundPlan, Plan, RoofOpts, ShellOpts, UpperLayout, pick_scheme, round4};
use super::fittings::*;
use super::record::*;
use super::rooms;
use super::*;
use crate::kinds::*;

const LOBBY_STOREY: i16 = 152;
const STUCCO_STEP: i16 = 20;

fn paint(site: &Site) -> Paint {
    let stucco = |h, t| kind(PLASTER, colour(h, t));
    // [stucco wall, trim, shade, dark stone base band, steel casement sash]
    let [body, trim, shade, base, sash] = pick_scheme(site, 21, &[
        [stucco(3, 0), stucco(3, 1), stucco(3, 7), kind(ROCK, grey(10)), kind(STEEL, grey(12))],
        [stucco(2, 1), stucco(3, 0), stucco(2, 7), kind(ROCK, grey(11)), kind(STEEL, colour(2, 9))],
        [stucco(3, 1), kind(CONCRETE, grey(2)), stucco(3, 8), kind(CONCRETE, grey(11)), kind(STEEL, grey(13))],
        [stucco(1, 2), stucco(3, 0), stucco(1, 7), kind(ROCK, grey(11)), kind(STEEL, grey(12))],
    ]);
    let mut p = Paint {
        body,
        base,
        trim,
        shade,
        accent: kind(CONCRETE, grey(9)),
        sash,
        shop: base,
        shop_light: trim,
        gold: kind(STEEL, colour(3, 4)),
        gilt: kind(WOOD, colour(3, 4)),
        door: kind(WOOD, colour(1, 6)),
        roof: kind(ROOFING, grey(9)),
        iron: kind(STEEL, grey(13)),
        room: [kind(PLASTER, colour(3, 0)), kind(PLASTER, colour(3, 1)), kind(PLASTER, colour(2, 1)), kind(PLASTER, grey(1))],
        floor: kind(WOOD, colour(2, 8)),
        cloth: [kind(PLASTER, colour(3, 0)), kind(PLASTER, colour(2, 1))],
    };
    common::apply_paint_overrides(&mut p, site);
    p
}

struct StuccoPlan {
    plan: Plan,
    ground: GroundPlan,
    upper: UpperLayout,
    choices: HouseChoices,
}

fn plan_of(site: &Site) -> StuccoPlan {
    let choices = HouseChoices::resolve(site);
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(site, &choices, w, d, corner);
    let mut ground = common::plan_ground(site, &choices, w, stair, door);
    let upper = common::plan_upper_layout(site, &choices, w, d, corner, stair, door);

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let default_ground_h = if ground.trade == HouseTrade::Stoop { 128 } else { LOBBY_STOREY };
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
    StuccoPlan { plan, ground, upper, choices }
}

pub(super) fn shell_plan(site: &Site, oriented: &Site) -> (Paint, Plan, Vec<common::PlacedBay>) {
    let layout = plan_of(oriented);
    (paint(site), layout.plan, layout.upper.placed_bays)
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let sp = plan_of(site);
    let plan = &sp.plan;
    let choices = &sp.choices;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = common::ground_halls(plan, &sp.ground, choices);
        let base_top = plan.first() - 16;
        let base_band = if site.dark_base() || !site.has_data_overrides() {
            Some((p.base, base_top))
        } else if site.extras.base_colour().is_some() {
            Some((p.base, if sp.ground.garage_stoop { sp.ground.lobby } else { base_top }))
        } else {
            None
        };
        common::shell(b, &p, plan, &steps, ShellOpts { base_band, clapboard: common::clapboard_opt(site, choices, p.shade), legacy_shell: false });
        common::build_ground_facade(b, &p, plan, &sp.ground, &sp.upper, site, choices, base_top);
        common::build_upper_layout(b, &p, plan, site, &sp.upper, choices, p.body, 130);
        common::build_roofline(b, &p, plan, site, &sp.upper, choices, p.body);
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, choices, RoofOpts::APARTMENT);
        let (left_doors, right_doors) = common::ground_lobby_doors(site, plan, &sp.ground);
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::ground_for_trade(b, &p, plan, &sp.ground, site, choices);
        common::clip_party_overhangs(b, plan, STUCCO_STEP + 14);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    if choices.cladding.brick_wear {
        common::push_brick_skin(&mut b.house, p.body, site.wall_ci > 0);
    }
    let lowest = sp.ground.zones.iter().map(|z| z.floor).min().unwrap_or(plan.lobby).min(plan.lobby).min(sp.ground.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = (if sp.upper.bay_mode != EffectiveBay::None || sp.upper.has_turret || sp.ground.trade == HouseTrade::Stoop || sp.ground.garage_stoop { 100 } else { 80 })
        .max(sp.upper.max_bay_out(FRONT) + 28);
    let side_clear = (if sp.upper.bay_mode != EffectiveBay::None || sp.upper.has_turret { 72 } else { 48 })
        .max(sp.upper.max_bay_out(LEFT).max(sp.upper.max_bay_out(RIGHT)) + 28);
    common::finish_house(b, site, plan, right, dig_y, front_clear, side_clear)
}
