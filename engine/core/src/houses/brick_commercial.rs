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
    choices: HouseChoices,
}

fn plan_of(site: &Site, shops: Option<[HouseTrade; 2]>, wide: bool) -> Option<CommPlan> {
    let choices = HouseChoices::resolve(site);
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(site, &choices, w, d, corner);
    let mut ground = common::plan_ground_with_shops(site, &choices, w, stair, door, shops);
    if wide {
        // The grocery shell reserves a deeper rear partition than café prep,
        // keeping it clear of the final side display.
        // Rear windows are spaced across the whole elevation and can straddle a partition.
        if !corner || !site.on_street(FRONT) || site.on_street(BACK) || site.floors == 0 || site.extras.wing_seams != 0
            || ground.trade != HouseTrade::Grocery || d < 480 || choices.entry.portal != EntryStyle::Standard
            || !matches!(choices.ground.side_ground, SideGround::Auto | SideGround::Shop)
        {
            return None;
        }
        common::divide_corner_shops(site, &mut ground)?;
    }
    let upper = common::plan_upper_layout(site, &choices, w, d, corner, stair, door);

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
        parapet: common::effective_parapet(&choices, site),
        gable: None,
        wing_seams: site.extras.wing_seams,
        yards: site.extras.yards,
    };
    if wide {
        // Reserve the belt above the highest display and enough run for both
        // stair flights (60 entry + 32 landing + 56 exit + 8 rear wall +
        // one 8 q tread for rounding). Check grade across every entry.
        let mut entries = ground.zones.iter().map(|z| (z.door_mid, z.floor)).chain([(door, ground.lobby)]);
        if plan.first() - max_front.max(max_zone) < 148 || plan.first() - ground.lobby > d - 164
            || entries.any(|(x, y)| {
                y < 0 || site.ground_between(FRONT, f32::from(x - 22), f32::from(x + 22))
                    .into_iter().any(|g| (g - f32::from(y)).abs() > 12.0)
            })
        {
            return None;
        }
    }
    if let Some(shops) = shops {
        // A garage opening would lead into shop fittings. Beyond 16 m the last side
        // display can cut across the café prep partition (420 q from the front).
        for (side, trade) in [LEFT, RIGHT].into_iter().zip(shops) {
            if site.on_street(side) && !plan.seam_on(side) {
                match choices.ground.side_ground {
                    SideGround::Garages => return None,
                    SideGround::Auto | SideGround::Shop if trade == HouseTrade::Cafe && d > 640 => return None,
                    _ => {}
                }
            }
        }
        // Reserve depth for the stair flights and headroom for the display, sign and belt.
        // A narrow flank loses fittings. A wide one gets two doors into a single room.
        if plan.seam_on(FRONT) || d < 400 || plan.first() - max_front.max(max_zone) < 148
            || ground.zones.len() != 2
            || ground.zones.iter().any(|z| !(170..common::SPLIT_SHOP_WIDTH).contains(&(z.a[1] - z.a[0])))
        {
            return None;
        }
    }
    Some(CommPlan { plan, ground, upper, choices })
}

impl House {
    /// Build two shops in increasing order along the site's front, one each side of the residential stair.
    /// Accepts grocery and café uses on a commercial brick site. Returns None unless both
    /// stair flanks fit single-door shops. This input is local to this build, outside the site record.
    pub fn brick_with_shops(site: &Site, shops: [HouseTrade; 2]) -> Option<Self> {
        let retail = |t| matches!(t, HouseTrade::Cafe | HouseTrade::Grocery);
        if site.house_style() != HouseStyle::BrickCommercial || !site.on_street(FRONT) || site.floors == 0
            || !HouseTrade::from_u8(site.trade).is_some_and(retail) || !shops.into_iter().all(retail)
        {
            return None;
        }
        build(site, Request::Pair(shops))
    }

    /// Fit a complete ShopStair corner in increasing order along the original site front.
    /// A rejected request builds nothing, including on sites where the packed pattern
    /// alone would silently revert to a shared room.
    pub fn brick_with_corner_shops(site: &Site, uses: [ShopUse; 3]) -> Option<Self> {
        if site.house_style() != HouseStyle::BrickCommercial || HouseTrade::from_u8(site.trade) != Some(HouseTrade::Grocery)
            || site.extras.ground_pattern_kind() != GroundPattern::ShopStair
        {
            return None;
        }
        build(site, Request::Corner(uses)).map(|mut house| {
            house.let_out = false;
            house
        })
    }
}

pub fn house(site: &Site) -> House {
    build(site, Request::Packed).expect("default commercial plan accepts every site")
}

enum Request {
    Packed,
    Pair([HouseTrade; 2]),
    Corner([ShopUse; 3]),
}

fn build(site: &Site, request: Request) -> Option<House> {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let cp = match request {
        Request::Packed if site.extras.ground_pattern_kind() == GroundPattern::ShopStair => {
            plan_of(site, None, true).or_else(|| plan_of(site, None, false))?
        }
        Request::Packed => plan_of(site, None, false)?,
        Request::Pair(mut shops) => {
            if right { shops.reverse(); }
            plan_of(site, Some(shops), false)?
        }
        Request::Corner(mut uses) => {
            let mut cp = plan_of(site, None, true)?;
            if right { uses.reverse(); }
            for (zone, usage) in cp.ground.zones.iter_mut().zip(uses) {
                zone.usage = common::ZoneUse::Fitted(usage);
            }
            cp
        }
    };
    let plan = &cp.plan;
    let choices = &cp.choices;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = common::ground_halls(plan, &cp.ground, choices);
        let base_top = plan.first() - 18;
        let base_band = if site.dark_base() {
            Some((p.base, base_top))
        } else if cp.ground.trade == HouseTrade::Stoop || cp.ground.garage_stoop {
            Some((p.base, cp.ground.lobby))
        } else {
            None
        };
        common::shell(b, &p, plan, site, &steps, ShellOpts { base_band, legacy_shell: false });
        common::build_ground_facade(b, &p, plan, &cp.ground, site, choices, base_top);
        common::build_upper_layout(b, &p, plan, site, &cp.upper, choices, p.body, 90);
        common::build_roofline(b, &p, plan, &cp.upper, choices, p.body);
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, choices, RoofOpts::COMMERCIAL);
        rooms::stairs_and_flats(b, &p, plan, site, &cp.ground);
        rooms::ground_for_trade(b, &p, plan, &cp.ground, site);
        common::clip_party_overhangs(b, plan, 24);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    if choices.cladding.brick_wear {
        common::push_brick_skin(&mut b.house, p.body, site.wall_ci > 0);
    }
    let lowest = cp.ground.zones.iter().map(|z| z.floor).min().unwrap_or(plan.lobby).min(plan.lobby).min(cp.ground.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = if cp.upper.bay_mode != EffectiveBay::None || cp.upper.has_turret || cp.ground.trade == HouseTrade::Stoop || cp.ground.garage_stoop { 100 } else { 80 };
    let side_clear = if cp.upper.bay_mode != EffectiveBay::None || cp.upper.has_turret { 72 } else { 48 };
    Some(common::finish_house(b, site, plan, right, dig_y, front_clear, side_clear))
}
