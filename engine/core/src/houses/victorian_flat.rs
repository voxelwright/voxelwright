//! Pre-1906 San Francisco wood-frame clapboard Victorian flat (`HouseStyle::VictorianFlat`).
//!
//! Painted horizontal clapboard wood siding (`WOOD`), projecting twin canted bay windows with 45-degree
//! angled returns, tall narrow sash windows with pronounced ornate Victorian trim surrounds, raised
//! walkable stoop / stair entry up to the parlor floor, and ornate bracketed cornice crowned by a gabled crest.

use super::build::Builder;
use super::common::{self, Hall, Plan, Rhythm, RoofOpts, STOREY, ShellOpts, layout_stair, pick_scheme, round4};
use super::fittings::*;
use super::record::*;
use super::rooms;
use super::*;
use crate::kinds::*;

const STOOP_RISE: i16 = 32;
const PARLOR_STOREY: i16 = 136;
const VIC_PARAPET: i16 = 28;
const VIC_SILL: i16 = 22;
const VIC_HIGH: i16 = 74;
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
    Paint {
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
    }
}

struct VicPlan {
    plan: Plan,
    street_y: i16,
}

fn wing_bays(span: [i16; 2], split_corner: bool) -> (Vec<i16>, Vec<i16>) {
    let wide = span[1] - span[0];
    if wide < 110 {
        return (Vec::new(), if wide >= 56 { vec![(span[0] + span[1]) / 2] } else { Vec::new() });
    }
    if split_corner && wide > 330 {
        let (mut b0, mut w0) = wing_bays([span[0], 234], false);
        let (b1, w1) = wing_bays([246, span[1]], false);
        b0.extend(b1);
        w0.extend(w1);
        return (b0, w0);
    }
    if wide >= 270 {
        // Two symmetric canted bays flanking a tall narrow sash window.
        let mid = (span[0] + span[1]) / 2;
        let left_b = span[0] + wide / 4;
        let right_b = span[1] - wide / 4;
        (vec![left_b, right_b], vec![mid])
    } else {
        (vec![(span[0] + span[1]) / 2], Vec::new())
    }
}

fn plan_of(site: &Site) -> VicPlan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = layout_stair(w, corner, false);
    let street_y = round4(site.ground(FRONT, f32::from(door)) + 1.0);
    let lobby = street_y + STOOP_RISE;
    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let first = lobby.max(max_front + 24).max(max_side + 24) + PARLOR_STOREY;
    let floors: Vec<i16> = (0..=i16::from(site.floors)).map(|i| first + i * STOREY).collect();

    let (mut bays, mut windows) = (Vec::new(), vec![door]);
    let mut min_bay_wing = 124i16;
    for (span, is_corner_wing) in [([WALL, stair[0] - PARTITION], corner), ([stair[1] + PARTITION, w - WALL], false)] {
        if span[1] - span[0] >= 100 {
            let (wb, ww) = wing_bays(span, is_corner_wing);
            if !wb.is_empty() {
                min_bay_wing = min_bay_wing.min((span[1] - span[0]) / wb.len() as i16);
            }
            bays.extend(wb);
            windows.extend(ww);
        }
    }
    bays.sort_unstable();
    windows.sort_unstable();

    let bay_w = (min_bay_wing - 12).clamp(104, 124) & !3;
    let bay = Bay { w: bay_w, out: if bay_w < 114 { 32 } else { 36 } };

    let side = if corner {
        let (sb, sw) = wing_bays([60, d - 60], false);
        Rhythm { windows: sw, bays: sb }
    } else {
        Rhythm::default()
    };

    let plan = Plan {
        w, d, corner,
        shop: lobby,
        hall: lobby,
        low: None,
        lobby, floors,
        front: Rhythm { windows, bays },
        side,
        stair,
        bay,
        garages: Vec::new(),
        parapet: VIC_PARAPET,
    };
    VicPlan { plan, street_y }
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let vp = plan_of(site);
    let plan = &vp.plan;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = halls(plan);
        // Painted wood clapboard siding above the foundation plinth.
        common::shell(
            b,
            &p,
            plan,
            &steps,
            ShellOpts {
                base_band: Some((p.base, plan.lobby)),
                clapboard: Some((p.shade, 8)),
            },
        );
        parlor_storey(b, &p, &vp, site);
        upper_floors(b, &p, plan, site);
        crown(b, &p, plan);
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, RoofOpts::VICTORIAN);
        let left_doors = if plan.stair[0] - PARTITION - WALL >= 100 { vec![(74, plan.lobby)] } else { Vec::new() };
        let right_doors = if plan.w - WALL - plan.stair[1] - PARTITION >= 100 { vec![(74, plan.lobby)] } else { Vec::new() };
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::lobby_flank_rooms(b, &p, plan, site);
        common::clip_party_overhangs(b, plan, GABLE_PEAK + 32);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    common::finish_house(b, site, plan, right, vp.street_y.min(plan.lobby), 100, 72)
}

fn halls(plan: &Plan) -> Vec<Hall> {
    let wood = kind(WOOD, colour(2, 8));
    let tiles = kind(CONCRETE, colour(3, 7));
    let [s0, s1] = plan.stair;
    let back = plan.d - WALL;
    let mut out = vec![Hall { a: [(s0 - PARTITION).max(WALL), (s1 + PARTITION).min(plan.w - WALL)], o: [0, back], y: plan.lobby, floor: tiles }];
    if s0 - PARTITION - WALL >= 100 {
        out.push(Hall { a: [WALL, s0 - PARTITION], o: [0, back], y: plan.lobby, floor: wood });
    }
    if plan.w - WALL - s1 - PARTITION >= 100 {
        out.push(Hall { a: [s1 + PARTITION, plan.w - WALL], o: [0, back], y: plan.lobby, floor: wood });
    }
    out
}

fn parlor_storey(b: &mut Builder, p: &Paint, vp: &VicPlan, site: &Site) {
    let plan = &vp.plan;
    let water_table = plan.lobby;
    // Wooden water-table molding separating the stone foundation from the horizontal clapboards.
    b.put(Solid::new(p.trim, [0, plan.w], [water_table - 4, water_table + 1], [-3, INTO]).fine().seen(ALL));
    if plan.corner {
        b.at(0.0, 0.0, 0.0, 6, |b| {
            b.put(Solid::new(p.trim, [-plan.d, 0], [water_table - 4, water_table + 1], [-3, INTO]).fine().seen(ALL));
        });
    }
    // Raised walkable Victorian stoop + open panelled front door + porch hood.
    raised_stoop(b, p, f32::from(plan.door()), vp.street_y, STOOP_RISE, 46, 86);

    // Tall narrow paired parlor sash windows under each canted bay on the raised ground storey.
    let parlor_sill = plan.lobby + 20;
    let parlor_h = (plan.first() - SLAB - 18 - parlor_sill).clamp(48, 72);
    for (k, &bay_a) in plan.front.bays.iter().enumerate() {
        for (j, off) in [-24i16, 24].into_iter().enumerate() {
            let x = bay_a + off;
            if (x - plan.door()).abs() < 46 || x < WALL + 20 || x > plan.w - WALL - 20 {
                continue;
            }
            let win = victorian_sash_window(b, p, 30, parlor_h, (k * 4 + j) as u8 + 1);
            b.stand(win, f32::from(x), f32::from(parlor_sill), 0.0, 0, false);
        }
        // Cast-iron basement grille vent in the foundation plinth under the bay.
        let g = round4(site.ground(FRONT, f32::from(bay_a)));
        if water_table - g >= 20 {
            let vent = b.part("vic foundation vent".into(), |b| {
                b.put(Solid::new(p.iron, [-12, 12], [0, 10], [-1, 1]).fine().seen(0b11));
                b.put(Solid::new(0, [-10, 10], [2, 3], [-1, 1]).fine().seen(NEAREST).row(3, 0, 2));
            });
            b.stand(vent, f32::from(bay_a), f32::from(water_table - 16), 0.0, 0, false);
        }
    }
    if plan.corner {
        for (k, &bay_o) in plan.side.bays.iter().enumerate() {
            let win = victorian_sash_window(b, p, 32, parlor_h, (k * 3) as u8 + 5);
            b.at(0.0, f32::from(parlor_sill), f32::from(bay_o), 6, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
        }
    }
}

fn upper_floors(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let floors = &plan.floors;
    let dress = |side: usize, bay: usize, n: usize, i: usize| (site.choice((side * 1000 + bay * 100 + n * 10 + i) as u32 + 170) * 32.0) as u8;
    for (side, rhythm) in [(0usize, &plan.front), (1, &plan.side)] {
        if side == 1 && !plan.corner {
            continue;
        }
        let turn = [0, 6][side];
        let place = |v: i16| if side == 0 { (f32::from(v), 0.0) } else { (0.0, f32::from(v)) };
        for (k, &v) in rhythm.bays.iter().enumerate() {
            let (a, o) = place(v);
            b.at(a, 0.0, o, turn, |b| build_victorian_bay(&plan.bay, b, p, floors, VIC_SILL, VIC_HIGH, |n, i| dress(side, k, n, i)));
        }
        for (k, &v) in rhythm.windows.iter().enumerate() {
            let (a, o) = place(v);
            for (n, &y) in floors[..floors.len() - 1].iter().enumerate() {
                let win = victorian_sash_window(b, p, 32, VIC_HIGH, dress(side, 10 + k, n, 0));
                b.at(a, f32::from(y + VIC_SILL), o, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
        let long = if side == 0 { [0, plan.w] } else { [-plan.d, 0] };
        for &y in &floors[1..floors.len() - 1] {
            b.at(0.0, 0.0, 0.0, turn, |b| b.put(Solid::new(p.trim, long, [y - 5, y], [-3, 3]).fine().seen(0b111)));
        }
    }
}

fn crown(b: &mut Builder, p: &Paint, plan: &Plan) {
    let top = plan.top();
    cornice(b, p, [0, plan.w], top);
    for &a in &plan.front.bays {
        b.at(f32::from(a), 0.0, 0.0, 0, |b| plan.bay.cornice(b, p, top));
    }
    // Ornate Victorian gabled crest crowning the front facade.
    let crest_w = (plan.w / 2).clamp(112, 220);
    gabled_crest(b, p, f32::from(plan.w) * 0.5, crest_w, top, GABLE_PEAK);
    if plan.corner {
        b.at(0.0, 0.0, 0.0, 6, |b| cornice(b, p, [-plan.d, 0], top));
        for &o in &plan.side.bays {
            b.at(0.0, 0.0, f32::from(o), 6, |b| plan.bay.cornice(b, p, top));
        }
    }
    common::party_coping(b, plan, kind(CONCRETE, grey(5)));
}
