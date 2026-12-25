//! Chinatown / downtown San Francisco brick commercial-over-shopfront (`HouseStyle::BrickCommercial`, 1907–1929).
//!
//! Flat load-bearing brick facade (with optional data-driven bay/window/roofline/fire-escape/plinth overrides),
//! deep-recessed tall single/paired sash windows crowned by flat stone lintels and sills, heavy bracketed commercial
//! cornice, and walkable/crashable ground floors across all five [`HouseTrade`] variants.

use super::build::Builder;
use super::common::{self, EffectiveBay, GroundPlan, Plan, RoofOpts, SHOP_STOREY, ShellOpts, UpperLayout, pick_scheme, round4};
use super::fittings::*;
use super::record::*;
use super::rooms;
use super::*;
use crate::kinds::*;

const COMM_PARAPET: i16 = 32;

fn paint(site: &Site) -> Paint {
    let brick = |h, t| kind(BRICK, colour(h, t));
    let stone = |h, t| kind(CONCRETE, colour(h, t));
    let wood = |h, t| kind(WOOD, colour(h, t));
    // [brick wall, stone lintel/cornice trim, stone shade, dark base plinth, storefront frame]
    let [body, trim, shade, base, shop] = pick_scheme(site, 11, &[
        [brick(1, 5), stone(3, 1), stone(3, 7), kind(ROCK, grey(10)), wood(1, 6)],
        [brick(2, 3), stone(3, 0), stone(2, 7), kind(ROCK, grey(11)), wood(10, 6)],
        [brick(0, 8), stone(2, 1), stone(2, 7), kind(CONCRETE, grey(11)), kind(STEEL, grey(13))],
        [brick(3, 7), stone(3, 0), stone(3, 8), kind(ROCK, grey(10)), wood(0, 6)],
    ]);
    let mut p = Paint {
        body,
        base,
        trim,
        shade,
        accent: kind(BRICK, colour(1, 8)),
        sash: kind(WOOD, grey(12)),
        shop,
        shop_light: kind(CONCRETE, grey(5)),
        gold: kind(STEEL, colour(3, 4)),
        gilt: kind(WOOD, colour(3, 4)),
        door: kind(WOOD, colour(1, 6)),
        roof: kind(ROOFING, grey(10)),
        iron: kind(STEEL, grey(13)),
        room: [kind(PLASTER, colour(3, 1)), kind(PLASTER, colour(2, 1)), kind(PLASTER, colour(3, 0)), kind(PLASTER, grey(2))],
        floor: kind(WOOD, colour(2, 8)),
        cloth: [kind(PLASTER, colour(3, 0)), kind(PLASTER, grey(2))],
    };
    common::apply_paint_overrides(&mut p, site);
    p
}

struct CommPlan {
    plan: Plan,
    ground: GroundPlan,
    upper: UpperLayout,
}

fn plan_of(site: &Site) -> CommPlan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(w, corner, false, site.house_trade());
    let ground = common::plan_ground(site, HouseStyle::BrickCommercial, w, stair, door);
    let upper = common::plan_upper_layout(site, HouseStyle::BrickCommercial, w, d, corner, stair, door);

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let max_zone = ground.zones.iter().map(|z| z.floor).max().unwrap_or(ground.lobby);
    let default_ground_h = if ground.trade == HouseTrade::Stoop { 144 } else { SHOP_STOREY };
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
        parapet: common::effective_parapet(COMM_PARAPET, site),
        wing_seams: site.extras.wing_seams,
    };
    CommPlan { plan, ground, upper }
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let cp = plan_of(site);
    let plan = &cp.plan;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = common::ground_halls(plan, &cp.ground, HouseStyle::BrickCommercial);
        let base_top = plan.first() - 18;
        let base_band = if site.dark_base() {
            Some((p.base, base_top))
        } else if cp.ground.trade == HouseTrade::Stoop {
            Some((p.base, cp.ground.lobby))
        } else {
            None
        };
        common::shell(b, &p, plan, &steps, ShellOpts { base_band, clapboard: None, legacy_shell: false });
        common::build_ground_facade(b, &p, plan, &cp.ground, site, HouseStyle::BrickCommercial, base_top);
        common::build_upper_layout(b, &p, plan, site, &cp.upper, HouseStyle::BrickCommercial, p.body, 90);
        common::build_roofline(b, &p, plan, site, cp.upper.bay_mode, cp.upper.square_bay, p.body, HouseStyle::BrickCommercial, |b, p, plan| {
            let top = plan.top();
            heavy_cornice(b, p, [0, plan.w], top);
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| heavy_cornice(b, p, [-plan.d, 0], top));
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| heavy_cornice(b, p, [0, plan.d], top));
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| heavy_cornice(b, p, [0, plan.w], top));
            }
            common::party_coping(b, plan, kind(CONCRETE, grey(5)));
        });
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, RoofOpts::COMMERCIAL);
        let (left_doors, right_doors) = common::ground_lobby_doors(plan, &cp.ground);
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::ground_for_trade(b, &p, plan, &cp.ground, site);
        common::clip_party_overhangs(b, plan, 24);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    common::push_brick_skin(&mut b.house, p.body, site.wall_ci > 0);
    let lowest = cp.ground.zones.iter().map(|z| z.floor).min().unwrap_or(plan.lobby).min(plan.lobby).min(cp.ground.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = if cp.upper.bay_mode != EffectiveBay::None || cp.ground.trade == HouseTrade::Stoop { 100 } else { 80 };
    let side_clear = if cp.upper.bay_mode != EffectiveBay::None { 72 } else { 48 };
    common::finish_house(b, site, plan, right, dig_y, front_clear, side_clear)
}
