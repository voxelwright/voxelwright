//! 1920s–1940s San Francisco stucco / Deco apartment block (`HouseStyle::StuccoApartment`).
//!
//! Smooth cream or terracotta stucco (`PLASTER`) facade with zero projecting bays, stepped Deco parapet
//! and thin stone coping instead of ornate Victorian brackets, wide grouped / tripartite upper windows,
//! and a deeply recessed formal entrance lobby portal set into a dark stone ground base band.

use super::build::Builder;
use super::common::{self, BAY, Hall, Plan, Rhythm, RoofOpts, STOREY, ShellOpts, layout_stair, pick_scheme, round4};
use super::fittings::*;
use super::record::*;
use super::rooms;
use super::*;
use crate::kinds::*;

const LOBBY_STOREY: i16 = 152;
const STUCCO_PARAPET: i16 = 36;
const STUCCO_STEP: i16 = 20;
const STUCCO_SILL: i16 = 28;
const STUCCO_HIGH: i16 = 64;

fn paint(site: &Site) -> Paint {
    let stucco = |h, t| kind(PLASTER, colour(h, t));
    // [stucco wall, trim, shade, dark stone base band, steel casement sash]
    let [body, trim, shade, base, sash] = pick_scheme(site, 21, &[
        [stucco(3, 0), stucco(3, 1), stucco(3, 7), kind(ROCK, grey(10)), kind(STEEL, grey(12))],
        [stucco(2, 1), stucco(3, 0), stucco(2, 7), kind(ROCK, grey(11)), kind(STEEL, colour(2, 9))],
        [stucco(3, 1), kind(CONCRETE, grey(2)), stucco(3, 8), kind(CONCRETE, grey(11)), kind(STEEL, grey(13))],
        [stucco(1, 2), stucco(3, 0), stucco(1, 7), kind(ROCK, grey(11)), kind(STEEL, grey(12))],
    ]);
    Paint {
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
    }
}

struct StuccoPlan {
    plan: Plan,
    /// `(center, width, panes)` for front and side grouped / tripartite windows.
    front_wins: Vec<(i16, i16, i16)>,
    side_wins: Vec<(i16, i16, i16)>,
}

/// Splits a room-wing span into wide tripartite (3-pane) window bays while avoiding `rooms::corner_flat`'s `x0` wall.
fn grouped_wing_windows(span: [i16; 2], split_corner: bool) -> Vec<(i16, i16, i16)> {
    let wide = span[1] - span[0];
    if wide < 76 {
        return Vec::new();
    }
    if split_corner && wide > 330 {
        // Keep a clean masonry pier near `a = 240` for `corner_flat`'s partition `x0`.
        let mut out = grouped_wing_windows([span[0], 234], false);
        out.extend(grouped_wing_windows([246, span[1]], false));
        return out;
    }
    let n = ((f32::from(wide) / 168.0).round() as i16).clamp(1, 3);
    let cell = wide / n;
    (0..n)
        .map(|i| {
            let mid = span[0] + (i32::from(wide) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16;
            let ww = (cell - 32).clamp(64, 108) & !1;
            let panes = if ww >= 84 { 3 } else { 2 };
            (mid, ww, panes)
        })
        .collect()
}

fn plan_of(site: &Site) -> StuccoPlan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = layout_stair(w, corner, false);
    let lobby = round4(site.ground(FRONT, f32::from(door)) + 1.0);
    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let first = lobby.max(max_front).max(max_side) + LOBBY_STOREY;
    let floors: Vec<i16> = (0..=i16::from(site.floors)).map(|i| first + i * STOREY).collect();

    let mut front_wins = Vec::new();
    let left_span = [WALL, stair[0] - PARTITION];
    if left_span[1] - left_span[0] >= 80 {
        front_wins.extend(grouped_wing_windows(left_span, corner));
    }
    front_wins.push((door, 54, 2));
    let right_span = [stair[1] + PARTITION, w - WALL];
    if right_span[1] - right_span[0] >= 80 {
        front_wins.extend(grouped_wing_windows(right_span, false));
    }
    front_wins.sort_unstable_by_key(|&(c, _, _)| c);

    let side_wins: Vec<(i16, i16, i16)> = if corner {
        grouped_wing_windows([24, d - 24], false)
    } else {
        Vec::new()
    };

    // Expand window markers across each wide window's span so `rooms::clear_of` never slices glass.
    let markers = |wins: &[(i16, i16, i16)]| -> Vec<i16> {
        let mut out = Vec::new();
        for &(c, ww, _) in wins {
            out.push(c);
            if ww >= 80 {
                out.push(c - ww / 2 + 24);
                out.push(c + ww / 2 - 24);
            }
        }
        out
    };
    let plan = Plan {
        w, d, corner,
        shop: lobby,
        hall: lobby,
        low: None,
        lobby, floors,
        front: Rhythm { windows: markers(&front_wins), bays: Vec::new() },
        side: Rhythm { windows: markers(&side_wins), bays: Vec::new() },
        stair,
        bay: BAY,
        garages: Vec::new(),
        parapet: STUCCO_PARAPET,
    };
    StuccoPlan { plan, front_wins, side_wins }
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let sp = plan_of(site);
    let plan = &sp.plan;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = halls(plan);
        let base_top = plan.first() - 16;
        common::shell(b, &p, plan, &steps, ShellOpts { base_band: Some((p.base, base_top)), clapboard: None });
        ground_storey(b, &p, &sp, site, base_top);
        upper_floors(b, &p, &sp, site);
        // Stepped Deco parapet & thin coping — zero ornate brackets.
        stepped_parapet(b, &p, [0, plan.w], plan.roof(), plan.parapet, STUCCO_STEP);
        if plan.corner {
            b.at(0.0, 0.0, 0.0, 6, |b| stepped_parapet(b, &p, [-plan.d, 0], plan.roof(), plan.parapet, 0));
        }
        common::party_coping(b, plan, kind(CONCRETE, grey(3)));
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, RoofOpts::APARTMENT);
        let left_doors = if plan.stair[0] - PARTITION - WALL >= 100 { vec![(74, plan.lobby)] } else { Vec::new() };
        let right_doors = if plan.w - WALL - plan.stair[1] - PARTITION >= 100 { vec![(74, plan.lobby)] } else { Vec::new() };
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::lobby_flank_rooms(b, &p, plan, site);
        common::clip_party_overhangs(b, plan, STUCCO_STEP + 10);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    common::finish_house(b, site, plan, right, plan.lobby, 80, 48)
}

fn halls(plan: &Plan) -> Vec<Hall> {
    let terrazzo = kind(CONCRETE, colour(3, 1));
    let wood = kind(WOOD, colour(2, 8));
    let [s0, s1] = plan.stair;
    let back = plan.d - WALL;
    let mut out = vec![Hall { a: [(s0 - PARTITION).max(WALL), (s1 + PARTITION).min(plan.w - WALL)], o: [0, back], y: plan.lobby, floor: terrazzo }];
    if s0 - PARTITION - WALL >= 100 {
        out.push(Hall { a: [WALL, s0 - PARTITION], o: [0, back], y: plan.lobby, floor: wood });
    }
    if plan.w - WALL - s1 - PARTITION >= 100 {
        out.push(Hall { a: [s1 + PARTITION, plan.w - WALL], o: [0, back], y: plan.lobby, floor: wood });
    }
    out
}

fn ground_storey(b: &mut Builder, p: &Paint, sp: &StuccoPlan, site: &Site, base_top: i16) {
    let plan = &sp.plan;
    // Crisp horizontal stone water-table belt capping the dark stone base band.
    b.put(Solid::new(p.trim, [0, plan.w], [base_top - 4, base_top + 2], [-4, INTO]).fine().seen(ALL));
    if plan.corner {
        b.at(0.0, 0.0, 0.0, 6, |b| {
            b.put(Solid::new(p.trim, [-plan.d, 0], [base_top - 4, base_top + 2], [-4, INTO]).fine().seen(ALL));
        });
    }
    // Deeply recessed formal Deco entrance lobby portal at `plan.door()`.
    deco_lobby_portal(b, p, f32::from(plan.door()), f32::from(plan.lobby), 54, 90);

    // Flanking ground-floor grouped windows set cleanly above the dark stone plinth.
    for &(mid, ww, panes) in &sp.front_wins {
        if (mid - plan.door()).abs() < 60 {
            continue;
        }
        let g_hi = round4(site.ground_between(FRONT, f32::from(mid - ww / 2), f32::from(mid + ww / 2))[1]);
        let sill = (plan.lobby + 34).max(g_hi + 22);
        let h = (base_top - 14 - sill).min(52);
        if h >= 28 {
            let win = grouped_window(b, p, ww.min(92), h, panes, 2);
            b.stand(win, f32::from(mid), f32::from(sill), 0.0, 0, false);
        }
    }
    if plan.corner {
        for &(pos, ww, panes) in &sp.side_wins {
            let g_hi = round4(site.ground_between(LEFT, f32::from(pos - ww / 2), f32::from(pos + ww / 2))[1]);
            let sill = (plan.lobby + 34).max(g_hi + 22);
            let h = (base_top - 14 - sill).min(52);
            if h >= 28 {
                let win = grouped_window(b, p, ww.min(84), h, panes, 4);
                b.at(0.0, f32::from(sill), f32::from(pos), 6, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
    }
}

fn upper_floors(b: &mut Builder, p: &Paint, sp: &StuccoPlan, site: &Site) {
    let plan = &sp.plan;
    let floors = &plan.floors;
    let dress = |side: usize, k: usize, n: usize| (site.choice((side * 1000 + k * 79 + n * 19) as u32 + 130) * 32.0) as u8;
    for (side, wins) in [(0usize, &sp.front_wins), (1, &sp.side_wins)] {
        if side == 1 && !plan.corner {
            continue;
        }
        let turn = [0, 6][side];
        for (k, &(pos, ww, panes)) in wins.iter().enumerate() {
            let (a, o) = if side == 0 { (f32::from(pos), 0.0) } else { (0.0, f32::from(pos)) };
            for (n, &y) in floors[..floors.len() - 1].iter().enumerate() {
                let win = grouped_window(b, p, ww, STUCCO_HIGH, panes, dress(side, k, n));
                b.at(a, f32::from(y + STUCCO_SILL), o, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
    }
}
