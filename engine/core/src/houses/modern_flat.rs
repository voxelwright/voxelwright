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
const MODERN_PARAPET: i16 = 14;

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
}

fn plan_of(site: &Site) -> ModernPlan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(w, corner, true, site.house_trade());
    let ground = common::plan_ground(site, HouseStyle::ModernFlat, w, stair, door);
    let upper = common::plan_upper_layout(site, HouseStyle::ModernFlat, w, d, corner, stair, door);

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let max_zone = ground.zones.iter().map(|z| z.floor).max().unwrap_or(ground.lobby);
    let default_ground_h = if ground.trade == HouseTrade::Stoop { 128 } else { MODERN_GROUND };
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
        parapet: common::effective_parapet(MODERN_PARAPET, site),
        wing_seams: site.extras.wing_seams,
    };
    ModernPlan { plan, ground, upper }
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let mp = plan_of(site);
    let plan = &mp.plan;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = common::ground_halls(plan, &mp.ground, HouseStyle::ModernFlat);
        let base_top = plan.first() - 12;
        let base_band = site.dark_base().then_some((p.base, base_top));
        common::shell(b, &p, plan, &steps, ShellOpts { base_band, clapboard: None, legacy_shell: false });
        common::build_ground_facade(b, &p, plan, &mp.ground, site, HouseStyle::ModernFlat, base_top);
        common::build_upper_layout(b, &p, plan, site, &mp.upper, HouseStyle::ModernFlat, p.body, 210);
        common::build_roofline(b, &p, plan, site, mp.upper.bay_mode, mp.upper.square_bay, p.body, HouseStyle::ModernFlat, |b, p, plan| {
            flat_coping(b, p, [0, plan.w], plan.top());
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| flat_coping(b, p, [-plan.d, 0], plan.top()));
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| flat_coping(b, p, [0, plan.d], plan.top()));
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| flat_coping(b, p, [0, plan.w], plan.top()));
            }
            common::party_coping(b, plan, p.trim);
        });
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, RoofOpts::MODERN);
        let (left_doors, right_doors) = common::ground_lobby_doors(plan, &mp.ground);
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::ground_for_trade(b, &p, plan, &mp.ground, site);
        common::clip_party_overhangs(b, plan, 24);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    let lowest = mp.ground.zones.iter().map(|z| z.floor).min().unwrap_or(plan.lobby).min(plan.lobby).min(mp.ground.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = if mp.upper.bay_mode != EffectiveBay::None || mp.ground.trade == HouseTrade::Stoop { 100 } else { 60 };
    let side_clear = if mp.upper.bay_mode != EffectiveBay::None { 72 } else { 40 };
    common::finish_house(b, site, plan, right, dig_y, front_clear, side_clear)
}
