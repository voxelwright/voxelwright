//! Post-1945 midcentury / modern San Francisco concrete flat (`HouseStyle::ModernFlat`).
//!
//! Flat architectural concrete (`CONCRETE`) facade with zero projecting bays, flat roof with minimal low
//! metal coping, wide horizontal ribbon window bands divided by slim dark steel mullions, and a ground
//! floor featuring wide horizontal garage opening(s) paired with a deeply recessed cedar-lined side entry.

use super::build::Builder;
use super::common::{self, BAY, Garage, Hall, Plan, Rhythm, RoofOpts, STOREY, ShellOpts, layout_stair, pick_scheme, round4};
use super::fittings::*;
use super::record::*;
use super::rooms;
use super::*;
use crate::kinds::*;

const MODERN_GROUND: i16 = 136;
const MODERN_PARAPET: i16 = 14;
const RIBBON_SILL: i16 = 36;
const RIBBON_HIGH: i16 = 52;

fn paint(site: &Site) -> Paint {
    let conc = |c| kind(CONCRETE, c);
    // [concrete wall, anodized steel trim/coping, concrete shadow, dark concrete garage/plinth, warm wood entry]
    let [body, trim, shade, accent, door] = pick_scheme(site, 41, &[
        [conc(grey(3)), kind(STEEL, grey(12)), conc(grey(6)), conc(grey(10)), kind(WOOD, colour(2, 5))],
        [conc(colour(3, 1)), kind(STEEL, grey(6)), conc(colour(3, 7)), conc(grey(12)), kind(WOOD, colour(1, 5))],
        [conc(grey(4)), kind(STEEL, grey(13)), conc(grey(7)), conc(grey(11)), kind(WOOD, colour(2, 7))],
        [conc(colour(2, 7)), kind(STEEL, grey(12)), conc(colour(2, 8)), conc(grey(10)), kind(WOOD, colour(1, 6))],
    ]);
    Paint {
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
    }
}

struct ModernPlan {
    plan: Plan,
    /// `(center, width, panes)` for front and side wide horizontal ribbon bands.
    front_ribbons: Vec<(i16, i16, i16)>,
    side_ribbons: Vec<(i16, i16, i16)>,
}

/// Computes wide horizontal ribbon window bands for a room wing without crossing `corner_flat`'s `x0` partition.
fn ribbon_wing_windows(span: [i16; 2], split_corner: bool) -> Vec<(i16, i16, i16)> {
    let wide = span[1] - span[0];
    if wide < 72 {
        return Vec::new();
    }
    if split_corner && wide > 330 {
        let mut out = ribbon_wing_windows([span[0], 234], false);
        out.extend(ribbon_wing_windows([246, span[1]], false));
        return out;
    }
    let n = if wide >= 340 { 2 } else { 1 };
    let cell = wide / n;
    (0..n)
        .map(|i| {
            let mid = span[0] + (i32::from(wide) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16;
            let ww = (cell - 20).clamp(80, 224) & !1;
            let panes = (ww / 46).clamp(2, 5);
            (mid, ww, panes)
        })
        .collect()
}

fn plan_of(site: &Site) -> ModernPlan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = layout_stair(w, corner, true);
    let ground = |a: i16| round4(site.ground(FRONT, f32::from(a)) + 1.0);
    let lobby = ground(door);

    let mut garages = Vec::new();
    for span in [[WALL, stair[0] - PARTITION], [stair[1] + PARTITION, w - WALL]] {
        let wide = span[1] - span[0];
        if wide >= 100 {
            let floor = ground((span[0] + span[1]) / 2);
            let door_w = (wide - 24).clamp(88, 196) & !1;
            garages.push(Garage { a: span, floor, door: [door_w, 88] });
        }
    }

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let max_gar = garages.iter().map(|g| g.floor).max().unwrap_or(lobby);
    let first = lobby.max(max_gar).max(max_front).max(max_side) + MODERN_GROUND;
    let floors: Vec<i16> = (0..=i16::from(site.floors)).map(|i| first + i * STOREY).collect();

    let mut front_ribbons = Vec::new();
    let left_span = [WALL, stair[0] - PARTITION];
    if left_span[1] - left_span[0] >= 80 {
        front_ribbons.extend(ribbon_wing_windows(left_span, corner));
    }
    // Sleek stair strip window above the recessed side entry.
    front_ribbons.push((door, 56, 2));
    let right_span = [stair[1] + PARTITION, w - WALL];
    if right_span[1] - right_span[0] >= 80 {
        front_ribbons.extend(ribbon_wing_windows(right_span, false));
    }
    front_ribbons.sort_unstable_by_key(|&(c, _, _)| c);

    let side_ribbons: Vec<(i16, i16, i16)> = if corner {
        ribbon_wing_windows([24, d - 24], false)
    } else {
        Vec::new()
    };

    let markers = |wins: &[(i16, i16, i16)]| -> Vec<i16> {
        let mut out = Vec::new();
        for &(c, ww, _) in wins {
            let steps = (ww / 44).max(1);
            for i in 0..=steps {
                out.push(c - ww / 2 + 16 + i * (ww - 32).max(0) / steps);
            }
        }
        out
    };
    let hall = garages.iter().map(|g| g.floor).min().unwrap_or(lobby);
    let plan = Plan {
        w, d, corner,
        shop: lobby,
        hall,
        low: None,
        lobby, floors,
        front: Rhythm { windows: markers(&front_ribbons), bays: Vec::new() },
        side: Rhythm { windows: markers(&side_ribbons), bays: Vec::new() },
        stair,
        bay: BAY,
        garages,
        parapet: MODERN_PARAPET,
    };
    ModernPlan { plan, front_ribbons, side_ribbons }
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let mp = plan_of(site);
    let plan = &mp.plan;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = halls(plan);
        let base_top = plan.first() - 12;
        common::shell(b, &p, plan, &steps, ShellOpts { base_band: Some((p.base, base_top)), clapboard: None });
        ground_storey(b, &p, plan, site, base_top);
        upper_floors(b, &p, &mp, site);
        // Flat roof with minimal low coping — zero cornice overhang, zero brackets.
        flat_coping(b, &p, [0, plan.w], plan.top());
        if plan.corner {
            b.at(0.0, 0.0, 0.0, 6, |b| flat_coping(b, &p, [-plan.d, 0], plan.top()));
        }
        common::party_coping(b, plan, p.trim);
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, RoofOpts::MODERN);
        let left_doors: Vec<(i16, i16)> = plan.garages.iter().filter(|g| g.a[1] <= plan.stair[0]).map(|_| (74, plan.lobby)).collect();
        let right_doors: Vec<(i16, i16)> = plan.garages.iter().filter(|g| g.a[0] >= plan.stair[1]).map(|_| (74, plan.lobby)).collect();
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::modern_garage_ground(b, &p, plan, site);
        common::clip_party_overhangs(b, plan, 8);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    let lowest = plan.garages.iter().map(|g| g.floor).min().unwrap_or(plan.lobby).min(plan.lobby);
    common::finish_house(b, site, plan, right, lowest, 60, 40)
}

fn halls(plan: &Plan) -> Vec<Hall> {
    let garage_floor = kind(CONCRETE, grey(8));
    let foyer_floor = kind(CONCRETE, grey(5));
    let [s0, s1] = plan.stair;
    let back = plan.d - WALL;
    let mut out: Vec<Hall> = plan.garages.iter().map(|g| Hall { a: g.a, o: [0, back], y: g.floor, floor: garage_floor }).collect();
    out.push(Hall { a: [(s0 - PARTITION).max(WALL), (s1 + PARTITION).min(plan.w - WALL)], o: [0, back], y: plan.lobby, floor: foyer_floor });
    out
}

fn ground_storey(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, base_top: i16) {
    // Crisp flush metal reveal separating the ground concrete podium from upper storeys.
    b.put(Solid::new(p.trim, [0, plan.w], [base_top - 2, base_top + 1], [-1, INTO]).fine().seen(ALL));
    if plan.corner {
        b.at(0.0, 0.0, 0.0, 6, |b| {
            b.put(Solid::new(p.trim, [-plan.d, 0], [base_top - 2, base_top + 1], [-1, INTO]).fine().seen(ALL));
        });
    }
    // Wide modern ground garage opening(s).
    for g in &plan.garages {
        let span = g.a[1] - g.a[0];
        if span >= 340 {
            // Wide flank: twin wide modern garage doors separated by a crisp concrete pier.
            let each_w = ((span - 44) / 2).clamp(112, 180) & !1;
            for mid in [g.a[0] + span / 4, g.a[1] - span / 4] {
                let g_y = round4(site.ground(FRONT, f32::from(mid)) + 1.0).clamp(g.floor - 8, g.floor + 8);
                let door = modern_garage_door(b, p, each_w, g.door[1]);
                b.stand(door, f32::from(mid), f32::from(g_y), 0.0, 0, false);
            }
        } else {
            let mid = f32::from(g.a[0] + g.a[1]) * 0.5;
            let door = modern_garage_door(b, p, g.door[0], g.door[1]);
            b.stand(door, mid, f32::from(g.floor), 0.0, 0, false);
        }
    }
    // Deeply recessed cedar-lined side entry vestibule (always open and walkable!).
    modern_side_entry(b, p, f32::from(plan.door()), f32::from(plan.lobby), 48, 88);
}

fn upper_floors(b: &mut Builder, p: &Paint, mp: &ModernPlan, site: &Site) {
    let plan = &mp.plan;
    let floors = &plan.floors;
    let dress = |side: usize, k: usize, n: usize| (site.choice((side * 1000 + k * 83 + n * 23) as u32 + 210) * 32.0) as u8;
    for (side, ribbons) in [(0usize, &mp.front_ribbons), (1, &mp.side_ribbons)] {
        if side == 1 && !plan.corner {
            continue;
        }
        let turn = [0, 6][side];
        for (k, &(pos, ww, panes)) in ribbons.iter().enumerate() {
            let (a, o) = if side == 0 { (f32::from(pos), 0.0) } else { (0.0, f32::from(pos)) };
            for (n, &y) in floors[..floors.len() - 1].iter().enumerate() {
                let win = ribbon_window(b, p, ww, RIBBON_HIGH, panes, dress(side, k, n));
                b.at(a, f32::from(y + RIBBON_SILL), o, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
    }
}
