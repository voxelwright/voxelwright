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
const STUCCO_PARAPET: i16 = 36;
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
}

fn plan_of(site: &Site) -> StuccoPlan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(w, corner, false, site.house_trade());
    let ground = common::plan_ground(site, HouseStyle::StuccoApartment, w, stair, door);
    let upper = common::plan_upper_layout(site, HouseStyle::StuccoApartment, w, d, corner, stair, door);

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let max_zone = ground.zones.iter().map(|z| z.floor).max().unwrap_or(ground.lobby);
    let default_ground_h = if ground.trade == HouseTrade::Stoop { 128 } else { LOBBY_STOREY };
    let min_ground_y = common::ground_clear_y(site, max_front, max_side, max_zone.max(ground.lobby), default_ground_h);
    let floors = common::allocate_floors(site, min_ground_y, default_ground_h);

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
        parapet: common::effective_parapet(STUCCO_PARAPET, site),
        wing_seams: site.extras.wing_seams,
    };
    StuccoPlan { plan, ground, upper }
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let sp = plan_of(site);
    let plan = &sp.plan;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = common::ground_halls(plan, &sp.ground, HouseStyle::StuccoApartment);
        let base_top = plan.first() - 16;
        let base_band = (site.dark_base() || !site.has_data_overrides()).then_some((p.base, base_top));
        common::shell(b, &p, plan, &steps, ShellOpts { base_band, clapboard: None, legacy_shell: false });
        common::build_ground_facade(b, &p, plan, &sp.ground, site, HouseStyle::StuccoApartment, base_top);
        common::build_upper_layout(b, &p, plan, site, &sp.upper, HouseStyle::StuccoApartment, p.body, 130);
        common::build_roofline(b, &p, plan, site, sp.upper.bay_mode, sp.upper.square_bay, p.body, HouseStyle::StuccoApartment, |b, p, plan| {
            stepped_parapet(b, p, [0, plan.w], plan.roof(), plan.parapet, STUCCO_STEP);
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| stepped_parapet(b, p, [-plan.d, 0], plan.roof(), plan.parapet, 0));
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| stepped_parapet(b, p, [0, plan.d], plan.roof(), plan.parapet, 0));
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| stepped_parapet(b, p, [0, plan.w], plan.roof(), plan.parapet, 0));
            }
            common::party_coping(b, plan, kind(CONCRETE, grey(3)));
        });
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, RoofOpts::APARTMENT);
        let (left_doors, right_doors) = common::ground_lobby_doors(plan, &sp.ground);
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::ground_for_trade(b, &p, plan, &sp.ground, site);
        common::clip_party_overhangs(b, plan, STUCCO_STEP + 14);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    let lowest = sp.ground.zones.iter().map(|z| z.floor).min().unwrap_or(plan.lobby).min(plan.lobby).min(sp.ground.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = if sp.upper.bay_mode != EffectiveBay::None || sp.ground.trade == HouseTrade::Stoop { 100 } else { 80 };
    let side_clear = if sp.upper.bay_mode != EffectiveBay::None { 72 } else { 48 };
    common::finish_house(b, site, plan, right, dig_y, front_clear, side_clear)
}
