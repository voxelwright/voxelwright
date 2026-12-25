//! Pre-1906 San Francisco wood-frame clapboard Victorian flat (`HouseStyle::VictorianFlat`).
//!
//! Painted horizontal clapboard wood siding (`WOOD`), projecting twin canted bay windows with 45-degree
//! angled returns, tall narrow sash windows with pronounced ornate Victorian trim surrounds, ornate bracketed
//! cornice crowned by a gabled crest, and full data-driven overrides across wall colour, lidar eave height,
//! detail flags, and all five [`HouseTrade`] ground uses.

use super::build::Builder;
use super::common::{self, EffectiveBay, GroundPlan, Plan, RoofOpts, STOOP_RISE, ShellOpts, UpperLayout, pick_scheme, round4};
use super::fittings::*;
use super::record::*;
use super::rooms;
use super::*;
use crate::kinds::*;

const PARLOR_STOREY: i16 = 136;
const VIC_PARAPET: i16 = 28;
const GABLE_PEAK: i16 = 36;

fn paint(site: &Site) -> Paint {
    let wood = |h, t| kind(WOOD, colour(h, t));
    // [clapboard body, bright trim, clapboard groove shade, bay/hood accent, front door]
    let [body, trim, shade, accent, door] = pick_scheme(site, 31, &[
        [wood(8, 2), wood(3, 0), wood(8, 7), wood(9, 6), wood(1, 5)],
        [wood(14, 1), kind(WOOD, WHITE + 1), wood(14, 7), wood(15, 6), wood(1, 6)],
        [wood(3, 1), kind(WOOD, WHITE + 1), wood(3, 7), wood(0, 6), wood(1, 5)],
        [wood(0, 7), wood(3, 0), wood(0, 8), wood(22, 6), wood(1, 5)],
    ]);
    let mut p = Paint {
        body,
        base: kind(CONCRETE, grey(7)),
        trim,
        shade,
        accent,
        sash: kind(WOOD, grey(12)),
        shop: accent,
        shop_light: trim,
        gold: kind(STEEL, colour(3, 4)),
        gilt: kind(WOOD, colour(3, 4)),
        door,
        roof: kind(ROOFING, grey(10)),
        iron: kind(STEEL, grey(13)),
        room: [kind(PLASTER, colour(3, 1)), kind(PLASTER, colour(8, 1)), kind(PLASTER, colour(1, 1)), kind(PLASTER, colour(14, 1))],
        floor: kind(WOOD, colour(2, 8)),
        cloth: [kind(PLASTER, colour(0, 5)), kind(PLASTER, colour(3, 0))],
    };
    common::apply_paint_overrides(&mut p, site);
    p
}

struct VicPlan {
    plan: Plan,
    ground: GroundPlan,
    upper: UpperLayout,
}

fn plan_of(site: &Site) -> VicPlan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(w, corner, false, site.house_trade());
    let ground = common::plan_ground(site, HouseStyle::VictorianFlat, w, stair, door);
    let upper = common::plan_upper_layout(site, HouseStyle::VictorianFlat, w, d, corner, stair, door);

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let max_zone = ground.zones.iter().map(|z| z.floor).max().unwrap_or(ground.lobby);
    let default_ground_h = if ground.trade == HouseTrade::Stoop {
        PARLOR_STOREY
    } else {
        STOOP_RISE + PARLOR_STOREY
    };
    let grade_pad = if ground.trade == HouseTrade::Stoop { 24 } else { 0 };
    let min_ground_y = common::ground_clear_y(
        site,
        max_front + grade_pad,
        if corner { max_side + grade_pad } else { i16::MIN },
        max_zone.max(ground.lobby),
        default_ground_h,
    );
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
        parapet: common::effective_parapet(VIC_PARAPET, site),
        wing_seams: site.extras.wing_seams,
    };
    VicPlan { plan, ground, upper }
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let vp = plan_of(site);
    let plan = &vp.plan;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = common::ground_halls(plan, &vp.ground, HouseStyle::VictorianFlat);
        let base_top = plan.first() - 16;
        let band_top = if site.dark_base() {
            base_top
        } else if vp.ground.trade == HouseTrade::Stoop {
            vp.ground.lobby
        } else {
            vp.ground.lobby + 20
        };
        common::shell(
            b,
            &p,
            plan,
            &steps,
            ShellOpts {
                base_band: Some((p.base, band_top)),
                clapboard: Some((p.shade, 8)),
                legacy_shell: false,
            },
        );
        common::build_ground_facade(b, &p, plan, &vp.ground, site, HouseStyle::VictorianFlat, base_top);
        common::build_upper_layout(b, &p, plan, site, &vp.upper, HouseStyle::VictorianFlat, p.body, 170);
        common::build_roofline(b, &p, plan, site, vp.upper.bay_mode, vp.upper.square_bay, p.body, HouseStyle::VictorianFlat, |b, p, plan| {
            let top = plan.top();
            cornice(b, p, [0, plan.w], top);
            if plan.floors.len() >= 2 {
                for &a in &plan.front.bays {
                    b.at(f32::from(a), 0.0, 0.0, 0, |b| match vp.upper.bay_mode {
                        EffectiveBay::Canted => plan.bay.cornice(b, p, top),
                        EffectiveBay::Square => vp.upper.square_bay.cornice(b, p, p.body, plan.roof(), top),
                        EffectiveBay::None => {}
                    });
                }
            }
            let crest_w = (plan.w / 2).clamp(112, 220);
            gabled_crest(b, p, f32::from(plan.w) * 0.5, crest_w, top, GABLE_PEAK);
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| cornice(b, p, [-plan.d, 0], top));
                if plan.floors.len() >= 2 {
                    for &o in &plan.side.bays {
                        b.at(0.0, 0.0, f32::from(o), 6, |b| match vp.upper.bay_mode {
                            EffectiveBay::Canted => plan.bay.cornice(b, p, top),
                            EffectiveBay::Square => vp.upper.square_bay.cornice(b, p, p.body, plan.roof(), top),
                            EffectiveBay::None => {}
                        });
                    }
                }
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| cornice(b, p, [0, plan.d], top));
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| cornice(b, p, [0, plan.w], top));
            }
            common::party_coping(b, plan, kind(CONCRETE, grey(5)));
        });
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, RoofOpts::VICTORIAN);
        let (left_doors, right_doors) = common::ground_lobby_doors(plan, &vp.ground);
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::ground_for_trade(b, &p, plan, &vp.ground, site);
        common::clip_party_overhangs(b, plan, GABLE_PEAK + 32);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    let lowest = vp.ground.zones.iter().map(|z| z.floor).min().unwrap_or(plan.lobby).min(plan.lobby).min(vp.ground.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = if vp.upper.bay_mode != EffectiveBay::None || vp.ground.trade == HouseTrade::Stoop { 100 } else { 80 };
    let side_clear = if vp.upper.bay_mode != EffectiveBay::None { 72 } else { 48 };
    common::finish_house(b, site, plan, right, dig_y, front_clear, side_clear)
}
