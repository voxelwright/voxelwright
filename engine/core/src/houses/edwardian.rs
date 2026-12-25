//! Edwardian flats over shops, about 1908: what went up all over San Francisco in the five years after the fire.
//!
//! The rule, from the street up. The shop floor lies at the pavement of the corner, and where the street falls away the
//! halls step down with it, so that every window keeps near the pavement: a street that falls a whole storey gets another
//! shop at its low end, with a mezzanine over it. Over the shop fronts and their cornice stand two to four floors of flats,
//! all alike. A front is made of *units* of about 7.5 m, each a plain sash window and a slanted bay; the stair stands behind
//! one of the plain windows and the street door under it. A corner turns in an eight-sided bay over a cut-off shop door. A
//! bracketed cornice goes round all of it, and behind that is a flat tarred roof with what flats need: a stair head,
//! skylights, vents, chimneys, a tank.

use super::build::Builder;
use super::common::{self, BAY, CORBEL, CUT, EffectiveBay, GARAGE_STOREY, Garage, HIGH, Hall, PARAPET, Plan, Rhythm, RoofOpts, SHOP_STOREY, SILL, STOREY, ShellOpts, TURRET, belt, displays, garage_at, garage_door, material_colour, pick_scheme, round4, shop_bar, split};
use super::fittings::*;
use super::record::*;
use super::rooms::{self, Display};
use super::*;
use crate::kinds::*;

pub fn plan_of(site: &Site) -> Plan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    if site.trade == GARAGES && !corner {
        return over_garages(site);
    }
    let from = if corner { 116 } else { 10 };
    let (front, side) = (rhythm(from, w - 12), rhythm(116, d - 10));
    // The stair goes behind the plain window nearest the middle of the front, or beside the party wall.
    let door = front.windows.iter().copied().min_by_key(|a| (a - w * 5 / 8).abs()).unwrap_or(w - 60);
    let stair = [door - 40, door + 40];
    let shop = round4(site.ground(FRONT, 24.0).max(if corner { site.ground(LEFT, 24.0) } else { f32::MIN }) + 1.0);
    let mid = site.ground(FRONT, f32::from(stair[0]) * 0.68);
    let hall = round4(mid.clamp(f32::from(shop - 48), f32::from(shop)));
    let end = round4(site.ground(FRONT, f32::from(w - 40)) + 1.0);
    let first = shop + SHOP_STOREY;
    let low = (shop - end >= 72).then(|| [end, end + 120]);
    let floors = (0..=i16::from(site.floors)).map(|i| first + i * STOREY).collect();
    Plan {
        w, d, corner, right_street: false, back_street: false, shop, hall, low,
        lobby: round4(site.ground(FRONT, f32::from(door)) + 1.0),
        floors, front, side, stair,
        bay: BAY,
        garages: Vec::new(),
        parapet: PARAPET,
        wing_seams: 0,
    }
}

/// Flats in the middle of a block, on a lot of 20 to 45 feet: the stair between two bays, or beside the one bay that a
/// lot of less than 25 has room for, and garages under them, each with its floor at its own bit of the pavement.
fn over_garages(site: &Site) -> Plan {
    let (w, d) = (site.width, site.depth);
    let door = if w >= 310 { w / 2 } else { 52 };
    let stair = [door - 40, door + 40];
    let rooms: Vec<[i16; 2]> = [[WALL, stair[0] - PARTITION], [stair[1] + PARTITION, w - WALL]].into_iter().filter(|r| r[1] - r[0] >= 100).collect();
    let ground = |a: i16| round4(site.ground(FRONT, f32::from(a)) + 1.0);
    let lobby = ground(door);
    let floors_at = rooms.iter().map(|r| ground((r[0] + r[1]) / 2));
    let first = floors_at.clone().max().unwrap_or(lobby).max(lobby) + GARAGE_STOREY;
    let garages: Vec<Garage> = rooms.iter().zip(floors_at).map(|(r, floor)| Garage { a: *r, floor, door: [(r[1] - r[0] - 20).min(104) & !1, 86] }).collect();
    let narrow = rooms.iter().map(|r| r[1] - r[0]).min().unwrap_or(124);
    let wide = (narrow - 4).min(BAY.w) & !3;
    Plan {
        w, d, lobby, stair, garages,
        corner: false,
        right_street: false,
        back_street: false,
        shop: lobby,
        hall: rooms.iter().map(|r| ground((r[0] + r[1]) / 2)).min().unwrap_or(lobby),
        low: None,
        floors: (0..=i16::from(site.floors)).map(|i| first + i * STOREY).collect(),
        front: Rhythm { windows: vec![door], bays: rooms.iter().map(|r| (r[0] + r[1]) / 2).collect() },
        side: Rhythm::default(),
        bay: Bay { w: wide, out: if wide < 116 { 30 } else { 36 } },
        parapet: PARAPET,
        wing_seams: 0,
    }
}

fn paint(site: &Site) -> Paint {
    // Wall, its trim, the trim's shade, the bays' panels, the shop front.
    let brick = |h, t| kind(BRICK, colour(h, t));
    let wood = |h, t| kind(WOOD, colour(h, t));
    let [body, trim, shade, accent, shop] = pick_scheme(site, 1, &[
        [brick(1, 3), wood(3, 0), wood(3, 7), wood(11, 9), wood(10, 6)],
        [brick(2, 3), wood(4, 0), wood(3, 7), wood(13, 9), wood(13, 6)],
        [wood(3, 2), wood(3, 0), wood(2, 7), wood(1, 5), wood(0, 6)],
        [wood(12, 1), kind(WOOD, WHITE + 1), wood(13, 7), wood(13, 5), wood(14, 6)],
        [wood(1, 1), wood(3, 0), wood(1, 7), wood(0, 5), wood(1, 6)],
        [wood(9, 1), wood(4, 0), wood(9, 7), wood(9, 9), wood(9, 6)],
    ]);
    Paint {
        body,
        base: kind(CONCRETE, grey(9)),
        trim,
        shade,
        accent,
        sash: kind(WOOD, material_colour(shop)),
        shop,
        shop_light: kind(WOOD, material_colour(shop) + 3),
        gold: kind(STEEL, colour(3, 4)),
        gilt: kind(WOOD, colour(3, 4)),
        door: kind(WOOD, colour(1, 5)),
        roof: kind(ROOFING, grey(9)),
        iron: kind(STEEL, grey(13)),
        room: [kind(PLASTER, colour(3, 1)), kind(PLASTER, colour(8, 1)), kind(PLASTER, colour(1, 1)), kind(PLASTER, colour(13, 1))],
        floor: kind(WOOD, colour(2, 8)),
        cloth: [kind(PLASTER, colour(0, 5)), kind(PLASTER, colour(3, 0))],
    }
}

/// One front's units between `from` and `to`.
fn rhythm(from: i16, to: i16) -> Rhythm {
    let long = f32::from(to - from);
    let n = (long / 300.0).round().max(1.0);
    let unit = long / n;
    let (mut windows, mut bays) = (Vec::new(), Vec::new());
    for i in 0..n as i32 {
        let at = |t: f32| (f32::from(from) + (i as f32 + t) * unit) as i16;
        if unit > 340.0 {
            windows.extend([at(0.15), at(0.85)]);
            bays.push(at(0.5));
        } else if unit > 215.0 {
            windows.push(at(0.21));
            bays.push(at(0.64));
        } else {
            bays.push(at(0.5));
        }
    }
    Rhythm { windows, bays }
}

pub fn house(site: &Site) -> House {
    if site.is_legacy_edwardian() {
        return legacy_house(site);
    }
    data_driven_house(site)
}

fn legacy_house(site: &Site) -> House {
    let p = paint(site);
    // The rules are told for a corner on the left; the other one is its mirror.
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let plan = plan_of(site);
    let mut b = Builder::default();
    b.legacy_lights = true;
    let all = |b: &mut Builder| {
        let steps = halls(&plan);
        common::shell(b, &p, &plan, &steps, ShellOpts { legacy_shell: true, ..ShellOpts::default() });
        if plan.garages.is_empty() {
            street_storey(b, &p, &plan, site);
        } else {
            garage_storey(b, &p, &plan, site);
        }
        flats(b, &p, &plan, site);
        if plan.corner {
            turret(b, &p, &plan, site);
        }
        crown(b, &p, &plan);
        rooms::light_courts(b, &p, &plan);
        common::roof(b, &p, &plan, site, RoofOpts::EDWARDIAN);
        rooms::inside(b, &p, &plan, site);
        common::clip_party_overhangs(b, &plan, 8);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    common::push_brick_skin(&mut b.house, p.body, false);
    let lowest = plan.low.map_or(plan.lobby.min(plan.hall), |l| l[0]);
    common::finish_house(b, site, &plan, right, lowest, 100, 72)
}

/// Data-driven Edwardian generator used whenever `HSE1` carries non-zero `wall_ci`, `eave_2dm`, `detail_flags`,
/// `floors == 0`, expanded trades (`Lobby`, `Cafe`, `Stoop`), or corner `Garages`.
fn data_driven_house(site: &Site) -> House {
    let mut p = paint(site);
    common::apply_paint_overrides(&mut p, site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = common::layout_stair_for(w, corner, false, site.house_trade());
    let gp = common::plan_ground(site, HouseStyle::Edwardian, w, stair, door);
    let upper = common::plan_upper_layout(site, HouseStyle::Edwardian, w, d, corner, stair, door);

    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let max_zone = gp.zones.iter().map(|z| z.floor).max().unwrap_or(gp.lobby);
    let default_ground_h = match gp.trade {
        HouseTrade::Grocery | HouseTrade::Cafe => SHOP_STOREY,
        HouseTrade::Garages => GARAGE_STOREY,
        HouseTrade::Lobby => 152,
        HouseTrade::Stoop => 136,
    };
    let min_ground_y = common::ground_clear_y(site, max_front, max_side, max_zone.max(gp.lobby), default_ground_h);
    let floors = common::allocate_floors(site, min_ground_y, default_ground_h);
    let shop = gp.zones.first().map_or(gp.lobby, |z| z.floor);
    let hall = gp.zones.iter().map(|z| z.floor).min().unwrap_or(gp.lobby);
    let plan = Plan {
        w,
        d,
        corner,
        right_street: site.on_street(RIGHT),
        back_street: site.on_street(BACK),
        shop,
        hall,
        low: None,
        lobby: gp.lobby,
        floors,
        front: upper.front.clone(),
        side: upper.side.clone(),
        stair,
        bay: upper.bay,
        garages: gp.garages.clone(),
        parapet: common::effective_parapet(PARAPET, site),
        wing_seams: site.extras.wing_seams,
    };

    let mut b = Builder::default();
    let bay_wall = if site.wall_ci > 0 { p.body } else { p.trim };
    let all = |b: &mut Builder| {
        let steps = common::ground_halls(&plan, &gp, HouseStyle::Edwardian);
        let base_top = plan.first() - 18;
        let base_band = if site.dark_base() {
            Some((p.base, base_top))
        } else if gp.trade == HouseTrade::Stoop {
            Some((p.base, gp.lobby))
        } else {
            None
        };
        common::shell(b, &p, &plan, &steps, ShellOpts { base_band, clapboard: None, legacy_shell: false });
        common::build_ground_facade(b, &p, &plan, &gp, site, HouseStyle::Edwardian, base_top);
        common::build_upper_layout(b, &p, &plan, site, &upper, HouseStyle::Edwardian, bay_wall, 50);
        common::build_roofline(b, &p, &plan, site, upper.bay_mode, upper.square_bay, bay_wall, HouseStyle::Edwardian, |b, p, plan| {
            let top = plan.top();
            cornice(b, p, [0, plan.w], top);
            if plan.floors.len() >= 2 {
                for &a in &plan.front.bays {
                    b.at(f32::from(a), 0.0, 0.0, 0, |b| match upper.bay_mode {
                        EffectiveBay::Canted => plan.bay.cornice(b, p, top),
                        EffectiveBay::Square => upper.square_bay.cornice(b, p, bay_wall, plan.roof(), top),
                        EffectiveBay::None => {}
                    });
                }
                if plan.corner {
                    b.at(0.0, 0.0, 0.0, 6, |b| cornice(b, p, [-plan.d, 0], top));
                    for &o in &plan.side.bays {
                        b.at(0.0, 0.0, f32::from(o), 6, |b| match upper.bay_mode {
                            EffectiveBay::Canted => plan.bay.cornice(b, p, top),
                            EffectiveBay::Square => upper.square_bay.cornice(b, p, bay_wall, plan.roof(), top),
                            EffectiveBay::None => {}
                        });
                    }
                }
            } else if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| cornice(b, p, [-plan.d, 0], top));
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| cornice(b, p, [0, plan.d], top));
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| cornice(b, p, [0, plan.w], top));
            }
            common::party_coping(b, plan, kind(CONCRETE, grey(5)));
        });
        rooms::light_courts(b, &p, &plan);
        common::roof(b, &p, &plan, site, RoofOpts::EDWARDIAN);
        let (left_doors, right_doors) = common::ground_lobby_doors(&plan, &gp);
        rooms::stairs_and_flats(b, &p, &plan, site, &left_doors, &right_doors);
        rooms::ground_for_trade(b, &p, &plan, &gp, site);
        common::clip_party_overhangs(b, &plan, 24);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    common::push_brick_skin(&mut b.house, p.body, site.wall_ci > 0);
    let lowest = gp.zones.iter().map(|z| z.floor).min().unwrap_or(gp.lobby).min(gp.lobby).min(gp.street_y);
    let dig_y = common::dig_level(site, lowest);
    let front_clear = if upper.bay_mode != EffectiveBay::None || gp.trade == HouseTrade::Stoop { 100 } else { 80 };
    let side_clear = if upper.bay_mode != EffectiveBay::None { 72 } else { 48 };
    common::finish_house(b, site, &plan, right, dig_y, front_clear, side_clear)
}

fn p_garage() -> Kind {
    kind(CONCRETE, grey(8))
}

/// The floors of the street storey, from the corner on.
fn halls(plan: &Plan) -> Vec<Hall> {
    let tiles = kind(CONCRETE, colour(3, 7));
    let boards = kind(WOOD, colour(2, 8));
    let [s0, s1] = plan.stair;
    let split = split(plan);
    let back = plan.d - WALL;
    if !plan.garages.is_empty() {
        let mut out: Vec<Hall> = plan.garages.iter().map(|g| Hall { a: g.a, o: [0, back], y: g.floor, floor: p_garage() }).collect();
        out.push(Hall { a: [(s0 - PARTITION).max(WALL), s1 + PARTITION], o: [0, back], y: plan.lobby, floor: tiles });
        return out;
    }
    let mut out = vec![
        Hall { a: [0, split], o: [0, back], y: plan.shop, floor: boards },
        Hall { a: [split, s0 - PARTITION], o: [0, back], y: plan.hall, floor: boards },
        Hall { a: [s0 - PARTITION, s1 + PARTITION], o: [0, back], y: plan.lobby, floor: tiles },
    ];
    let end = s1 + PARTITION;
    match plan.low {
        Some([low, _]) => out.push(Hall { a: [end, plan.w - WALL], o: [0, back], y: low, floor: tiles }),
        None => out.push(Hall { a: [end, plan.w - WALL], o: [0, back], y: plan.lobby, floor: tiles }),
    }
    out
}

fn street_storey(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let line = plan.first() - CORBEL;
    let head = line - 40;
    let bar = shop_bar(plan);
    let [s0, s1] = plan.stair;
    let from = if plan.corner { CUT + 10 } else { 12 };
    let module = (s0 - PARTITION - from) / 3;
    // Painted boards from the small lights up to the cornice: no brick shows in a shop front.
    let boards = |b: &mut Builder, a: [i16; 2]| b.put(Solid::new(p.shop, a, [head, line - 20], [-1, INTO]).fine());
    boards(b, [if plan.corner { CUT - 10 } else { 0 }, from + 3 * module + 6]);
    for (i, d) in displays(plan, site, FRONT).into_iter().enumerate() {
        let part = shop_window(b, p, d.w, d.foot, d.sill, bar, head);
        b.stand(part, f32::from(d.mid), 0.0, 0.0, 0, false);
        let end = post(b, p, 12, d.foot, d.sill, head);
        b.stand(end, f32::from(d.at), 0.0, 0.0, 0, false);
        if i == 2 {
            b.stand(end, f32::from(d.at + module), 0.0, 0.0, 0, false);
        }
        let mut cloth = *p;
        if i == 1 {
            cloth.cloth[0] = kind(PLASTER, colour(10, 5));
        }
        b.at(f32::from(d.mid), 0.0, 0.0, 0, |b| shade(b, &cloth, &d, site, FRONT, bar));
    }
    let shop_end = from + 3 * module + 6;
    shop_cornice(b, p, [if plan.corner { CUT - 10 } else { 0 }, shop_end], line, 22);
    let name = if site.choice(9) < 0.5 { "GROCERY" } else { "MARKET" };
    let board = line - 12;
    let w = board_width(name, 16).min(shop_end - from - 8);
    name_board(b, [(from + shop_end) / 2, board, -1], [w, 16], [p.shop, p.gold, p.shop_light], name, [false, true], site.seed);
    if plan.corner {
        for (i, d) in displays(plan, site, LEFT).into_iter().enumerate() {
            let part = shop_window(b, p, d.w, d.foot, d.sill, bar, head);
            b.at(0.0, 0.0, f32::from(d.mid), 6, |b| b.stand(part, 0.0, 0.0, 0.0, 0, false));
            let end = post(b, p, 12, d.foot, d.sill, head);
            b.at(0.0, 0.0, f32::from(d.at), 6, |b| b.stand(end, 0.0, 0.0, 0.0, 0, false));
            if i == 2 {
                b.at(0.0, 0.0, f32::from(d.at + module), 6, |b| b.stand(end, 0.0, 0.0, 0.0, 0, false));
            }
            b.at(0.0, 0.0, f32::from(d.mid), 6, |b| shade(b, p, &d, site, LEFT, bar));
        }
        let end = from + 3 * module + 6;
        b.at(0.0, 0.0, 0.0, 6, |b| {
            boards(b, [-end, -(CUT - 10)]);
            shop_cornice(b, p, [-end, -(CUT - 10)], line, 22);
            name_board(b, [-(from + end) / 2, board, -1], [board_width(name, 16).min(end - from - 8), 16], [p.shop, p.gold, p.shop_light], name, [false, true], site.seed);
            belt(b, p, [-plan.d, -end], line);
        });
        side_street(b, p, plan, site, end);
        corner_door(b, p, plan, site, head);
    }
    belt(b, p, [shop_end, plan.w], line);
    // The street door, under the stair's window.
    let door = street_door(b, p, 46, 86, 1);
    let at = f32::from(plan.door());
    let y = f32::from(plan.lobby);
    b.put(Solid::new(kind(ROCK, grey(3)), [plan.door() - 30, plan.door() + 30], [plan.lobby - 20, plan.lobby], [-10, 4]).fine());
    b.stand(door, at, y, 0.0, 0, false);
    portal(b, p, at, y, 46, 104, true);
    low_shop(b, p, plan, site, [s1 + PARTITION, plan.w]);
}

/// The street storey under flats with no shop: a garage under each bay, the street door between them under its hood.
fn garage_storey(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let line = plan.first() - CORBEL;
    let foot = round4(site.ground_between(FRONT, 0.0, f32::from(plan.w))[0]) - 12;
    // Rusticated: a joint every 30 cm.
    b.put(Solid::new(0, [0, plan.w], [line - 13, line - 12], [0, 1]).fine().seen(NEAREST).row((line - foot) / 12, 0, -12));
    for g in &plan.garages {
        let mid = f32::from(g.a[0] + g.a[1]) * 0.5;
        let door = garage_door(b, p, g.door[0], g.door[1]);
        b.stand(door, mid, f32::from(g.floor), 0.0, 0, false);
        // Where the street has fallen away there is room for lights over the door.
        let over = line - g.floor - g.door[1] - 6;
        if over >= 54 {
            let light = window(b, p, 34, (over - 26).min(48), 16);
            for a in [-26.0, 26.0] {
                b.stand(light, mid + a, f32::from(line - 16 - (over - 26).min(48)), 0.0, 0, false);
            }
        }
        let vent = b.part("garage vent".into(), |b| {
            b.put(Solid::new(p.shade, [-8, 8], [0, 7], [-1, 1]).fine().seen(0b11));
            b.put(Solid::new(0, [-7, 7], [1, 2], [-1, 1]).fine().seen(NEAREST).row(3, 0, 2));
        });
        b.stand(vent, f32::from(g.a[0] + 8), f32::from(g.floor + 10), 0.0, 0, false);
    }
    belt(b, p, [0, plan.w], line);
    let (at, y) = (f32::from(plan.door()), f32::from(plan.lobby));
    b.put(Solid::new(kind(ROCK, grey(3)), [plan.door() - 30, plan.door() + 30], [plan.lobby - 20, plan.lobby], [-10, 4]).fine());
    let door = street_door(b, p, 46, 76, 1);
    b.stand(door, at, y, 0.0, 0, false);
    portal(b, p, at, y, 46, 94, line - plan.lobby >= 130);
}

/// An awning on the rail over a shop window's plate glass, where one can walk under it.
fn shade(b: &mut Builder, p: &Paint, d: &Display, site: &Site, side: usize, bar: i16) {
    let [_, ground] = site.ground_between(side, f32::from(d.at - 3), f32::from(d.at + d.w + 15));
    if f32::from(bar + 4 - DROP) - ground >= 74.0 {
        b.at(0.0, f32::from(bar + 4), 0.0, 0, |b| awning(b, p, d.w + 6, site.seed ^ d.at as u32));
    }
}

/// Pilasters and a hood round a street door `w` wide and `h` high.
fn portal(b: &mut Builder, p: &Paint, a: f32, y: f32, w: i16, h: i16, pediment: bool) {
    let p = *p;
    let part = b.part(format!("portal {w} {h} {pediment}"), |b| {
        let s = w / 2;
        for x in [-s - 13, s + 1] {
            b.put(Solid::new(p.trim, [x, x + 12], [0, h], [-5, 2]).fine());
            b.put(Solid::new(p.trim, [x - 1, x + 13], [0, 14], [-7, 2]).fine().seen(0b11));
            b.put(Solid::new(p.trim, [x - 1, x + 13], [h - 8, h], [-8, 2]).fine().seen(0b11));
            b.put(Solid::new(p.shade, [x + 3, x + 4], [18, h - 12], [-6, -5]).fine().seen(NEAREST).row(3, 3, 0));
        }
        b.put(Solid::new(p.trim, [-s - 14, s + 14], [h, h + 14], [-6, 2]).fine());
        b.put(Solid::new(p.accent, [-s, s], [h + 3, h + 11], [-7, -6]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-s - 18, s + 18], [h + 14, h + 18], [-14, 2]).fine());
        // A low pediment, where there is room for one.
        if !pediment {
            return;
        }
        b.put(Solid::new(p.trim, [-s - 18, 0], [h + 14, h + 18], [-12, 2]).form(SLOPE_A, 16, 0).fine());
        b.put(Solid::new(p.trim, [0, s + 18], [h + 14, h + 34], [-12, 2]).form(SLOPE_A, -16, 0).fine());
    });
    b.stand(part, a, y, 0.0, 0, false);
    let glass = kind(LAMP, colour(3, 1));
    for x in [-f32::from(w) * 0.5 - 22.0, f32::from(w) * 0.5 + 22.0] {
        let lantern = b.part("lantern".into(), |b| {
            // On a board on the wall, under a hood of the same wood.
            b.put(Solid::new(p.shade, [-4, 4], [-7, 8], [-2, 0]).fine().seen(0b11));
            b.put(Solid::new(glass, [-3, 3], [-5, 5], [-8, -2]).fine().seen(0b11));
            b.put(Solid::new(p.shade, [-4, 4], [5, 7], [-9, -2]).fine().seen(NEAREST));
        });
        b.stand(lantern, a + x, y + 74.0, 0.0, 0, false);
        b.lamp(a + x, y + 74.0, -10.0, 0.6);
    }
}

/// The shop at the low end of a falling street, with a mezzanine window or two over it.
fn low_shop(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, a: [i16; 2]) {
    let Some([floor, mezzanine]) = plan.low else { return };
    let w = plan.w - WALL;
    b.put(Solid::new(p.floor, [a[0], w], [mezzanine - SLAB, mezzanine], [WALL, plan.d - WALL]).seen(NEAR));
    b.put(Solid::new(kind(PLASTER, WHITE), [a[0], w], [mezzanine - SLAB, mezzanine - SLAB + 4], [WALL, plan.d - WALL]).seen(NEAR));
    let head = mezzanine - 26;
    let door_w = 48;
    let door = street_door(b, p, door_w, 74, 1);
    let at = a[1] - 14 - door_w / 2;
    b.put(Solid::new(p.shop, [a[0] + 4, a[1] - 4], [round4(site.ground(FRONT, f32::from(a[1]))) - 24, mezzanine - 24], [-1, 5]).fine());
    b.stand(door, f32::from(at), f32::from(floor), 0.0, 0, false);
    let glass = [a[0] + 14, at - door_w / 2 - 8];
    let [low, high] = site.ground_between(FRONT, f32::from(glass[0]), f32::from(glass[1]));
    let sill = (floor + 14).max(round4(high) + 10);
    let display = shop_window(b, p, glass[1] - glass[0], round4(low) - 12, sill, head - 18, head);
    b.stand(display, f32::from(glass[0] + glass[1]) * 0.5, 0.0, -1.0, 0, false);
    shop_cornice(b, p, [a[0] + 2, a[1]], mezzanine + 12, 25);
    let w = board_width("LAUNDRY", 20).min(a[1] - a[0] - 8);
    name_board(b, [(a[0] + a[1]) / 2, mezzanine, -1], [w, 20], [p.shop, p.gold, p.shop_light], "LAUNDRY", [false, false], site.seed ^ 1);
    let n = ((a[1] - a[0]) / 90).max(1);
    for i in 0..n {
        let at = f32::from(a[0]) + f32::from(a[1] - a[0]) * (f32::from(i) + 0.5) / f32::from(n);
        let window = window(b, p, 40, 60, 3 + 2 * i as u8);
        b.stand(window, at, f32::from(mezzanine + SILL + 8), 0.0, 0, false);
    }
}

/// The side street past the shop: a store-room's high windows and a garage.
fn side_street(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, from: i16) {
    let first = plan.first() - CORBEL + SLAB;
    let long = plan.d - from;
    if long < 180 {
        return;
    }
    let garage = plan.d - 90;
    if let Some([floor, h]) = garage_at(plan, site) {
        let door = garage_door(b, p, 104, h);
        b.at(0.0, f32::from(floor), f32::from(garage), 6, |b| b.stand(door, 0.0, 0.0, 0.0, 0, false));
    }
    let n = ((garage - 60 - from) / 80).clamp(0, 3);
    for i in 0..n {
        let o = f32::from(from) + f32::from(garage - 60 - from) * (f32::from(i) + 0.5) / f32::from(n);
        let ground = site.ground(LEFT, o);
        let sill = round4(ground).max(plan.shop) + 48;
        let high = (first - 26 - sill).min(44);
        if high >= 24 {
            let window = window(b, p, 34, high, 16);
            b.at(0.0, f32::from(sill), o, 6, |b| b.stand(window, 0.0, 0.0, 0.0, 0, false));
        }
    }
}

/// The cut-off corner: a double door across it, a column under the bay's floor, and a tiled way in.
fn corner_door(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, head: i16) {
    let first = plan.first();
    let ground = round4(site.ground(FRONT, 0.0).min(site.ground(LEFT, 0.0)));
    let y = plan.shop;
    let mid = f32::from(CUT) * 0.5;
    // Granite under the way in, where the pavement falls away from it, and tiles from the lot's corner to inside the door.
    let (granite, light, dark) = (kind(ROCK, grey(8)), kind(CONCRETE, colour(3, 0)), kind(CONCRETE, colour(10, 6)));
    for [a, o] in [[[0, CUT], [0, 4]], [[0, 4], [0, CUT]]] {
        b.put(Solid::new(granite, a, [ground - 12, y], o).fine());
    }
    b.put(Solid::new(light, [2, CUT], [y - 4, y], [2, CUT]).fine().seen(0b11));
    // A dark border in the tiles.
    for [a, o] in [[[6, CUT - 8], [6, 8]], [[6, 8], [6, CUT - 8]]] {
        b.put(Solid::new(dark, a, [y - 1, y], o).fine().seen(NEAREST));
    }
    b.at(mid, 0.0, mid, 7, |b| {
        // The corner is air up to the bay's floor.
        b.cut([-64, 64], [y, first - SLAB], [-70, 0]);
        let half = 45;
        b.put(Solid::new(p.shop, [-half, half], [ground - 40, head + 2], [0, WALL]));
        b.wall(p.shop, [-half, half], [head, first - SLAB], [0, WALL], NEAR, 3);
        let door = street_door(b, p, 64, 88, 2);
        b.stand(door, 0.0, f32::from(y), 0.0, 0, false);
        for x in [-half + 3, half - 3] {
            let post = post(b, p, 12, ground - 12, y + 16, head);
            b.stand(post, f32::from(x), 0.0, 0.0, 0, false);
        }
        b.put(Solid::new(p.shop_light, [-half, half], [head, head + 4], [-6, 2]).fine());
        b.put(Solid::new(dark, [-half, half], [y - 1, y], [-3, 0]).fine().seen(NEAREST));
        // The year, between the sill and the column.
        lettering::floor(b, "1909", dark, [0, y, -7], 1);
    });
    let c = 12.0;
    let column = b.part(format!("column {ground} {y} {first}"), |b| {
        let (foot, top) = (ground - 12, first - SLAB);
        b.put(Solid::new(p.shop, [-9, 9], [foot, y + 10], [-9, 9]).fine());
        b.put(Solid::new(p.shop_light, [-8, 8], [y + 10, y + 14], [-8, 8]).form(ROUND, 0, 0).fine().seen(0b11));
        b.put(Solid::new(p.shop, [-6, 6], [y + 10, top], [-6, 6]).form(ROUND, 0, 0).fine());
        b.put(Solid::new(p.shop_light, [-7, 7], [top - 20, top - 17], [-7, 7]).form(ROUND, 0, 0).fine().seen(0b11));
        b.put(Solid::new(p.shop_light, [-9, 9], [top - 14, top - 4], [-9, 9]).form(ROUND, 0, 0).fine().seen(0b11));
        b.put(Solid::new(p.shop_light, [-11, 11], [top - 6, top], [-11, 11]).fine());
    });
    b.stand(column, c, 0.0, c, 0, false);
    b.lamp(mid * 0.6, f32::from(first - SLAB - 8), mid * 0.6, 1.0);
    b.put(Solid::new(kind(LAMP, colour(3, 1)), [22, 30], [first - SLAB - 6, first - SLAB], [22, 30]).form(ROUND, 0, 0).fine().seen(0b11));
}

/// The windows and bays of the flats, floor by floor.
fn flats(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let floors = &plan.floors;
    let dress = |side: usize, bay: usize, n: usize, i: usize| (site.choice((side * 1000 + bay * 100 + n * 10 + i) as u32 + 50) * 32.0) as u8;
    for (side, rhythm) in [(0usize, &plan.front), (1, &plan.side)] {
        if side == 1 && !plan.corner {
            continue;
        }
        let turn = [0, 6][side];
        let place = |v: i16| if side == 0 { (f32::from(v), 0.0) } else { (0.0, f32::from(v)) };
        for (k, &v) in rhythm.bays.iter().enumerate() {
            let (a, o) = place(v);
            b.at(a, 0.0, o, turn, |b| plan.bay.build(b, p, floors, SILL, HIGH, |n, i| dress(side, k, n, i)));
        }
        for (k, &v) in rhythm.windows.iter().enumerate() {
            let (a, o) = place(v);
            for (n, &y) in floors[..floors.len() - 1].iter().enumerate() {
                // The stair's windows stand at its landings.
                let window = window(b, p, 40, HIGH, dress(side, 10 + k, n, 0));
                b.at(a, f32::from(y + SILL), o, turn, |b| b.stand(window, 0.0, 0.0, 0.0, 0, false));
            }
        }
        // A string course at each floor, between the bays.
        let long = if side == 0 { [0, plan.w] } else { [-plan.d, 0] };
        for &y in &floors[1..floors.len() - 1] {
            b.at(0.0, 0.0, 0.0, turn, |b| b.put(Solid::new(p.trim, long, [y - 6, y], [-2, 3]).fine().seen(0b111)));
        }
    }
}

/// The corner's eight-sided bay, from over the shop door to its own roof.
fn turret(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let (mid, ap) = TURRET;
    let c = f32::from(mid);
    let floors = &plan.floors;
    let (first, top) = (plan.first(), plan.top());
    let ring = |kind: Kind, y: [i16; 2], e: i16| Solid::new(kind, [mid - ap - e, mid + ap + e], y, [mid - ap - e, mid + ap + e]).form(OCT, 0, 0);
    // Which of its sides show, and how much of the two that run into the fronts.
    let sides: [(u8, [i16; 2]); 5] = [(0, [-32, 32]), (7, [-32, 32]), (6, [-32, 32]), (1, [-32, 26]), (5, [-26, 32])];
    b.put(ring(p.trim, [first - SLAB, top + 6], 0).seen(FAR));
    for (turn, x) in sides.into_iter().filter(|(turn, _)| turn & 1 != 0) {
        b.at(c, 0.0, c, turn, |b| b.lattice(x, [-ap - 28, -ap + WALL + 2], [first - SLAB - 10, top + 6]));
    }
    b.cut([0, mid + 40], [first, plan.roof() - SLAB], [0, mid + 40]);
    for n in 0..floors.len() - 1 {
        let (low, ceiling) = (floors[n], floors[n + 1] - SLAB);
        b.put(ring(p.floor, [low - SLAB, low], 0).seen(NEAR));
        b.put(ring(kind(PLASTER, WHITE), [low - SLAB, low - SLAB + 4], 0).seen(NEAR));
        b.put(ring(0, [low, ceiling], -WALL).seen(NEAR));
        for (i, (turn, x)) in sides.into_iter().enumerate() {
            b.at(c, 0.0, c, turn, |b| {
                b.wall(p.trim, x, [low, ceiling], [-ap, -ap + WALL], NEAR, 3);
                let dress = (site.choice((n * 10 + i) as u32 + 900) * 32.0) as u8;
                let (wide, a) = if i < 3 { (38, 0.0) } else { (24, if i == 3 { -10.0 } else { 10.0 }) };
                let window = window(b, p, wide, HIGH, dress);
                b.stand(window, a, f32::from(low + SILL), -f32::from(ap), 0, false);
                let apron = panel(b, p.trim, p.accent, wide, SILL - 13);
                b.stand(apron, a, f32::from(low + 3), -f32::from(ap), 0, false);
            });
        }
    }
    // (The top floor's ceiling and the way up into its roof.)
    b.put(ring(p.trim, [plan.roof() - SLAB, plan.roof()], 0).seen(NEAR));
    for &y in &floors[..floors.len() - 1] {
        b.put(ring(p.trim, [y - 8, y + 1], 2).form(OCT, 0, WALL + 2).fine());
        b.put(ring(p.trim, [y - 1, y + 2], 5).form(OCT, 0, WALL + 5).fine().seen(0b111));
        b.put(ring(p.shade, [y - 5, y - 3], 3).form(OCT, 0, WALL + 3).fine().seen(NEAREST));
        // (Only outside: indoors the floor runs on.)
        b.put(Solid::new(0, [WALL, mid + ap + 8], [y, y + 2], [WALL, mid + ap + 8]).fine().seen(NEAR));
        b.put(ring(p.floor, [y - 4, y], -WALL).seen(NEAR));
        b.put(Solid::new(p.floor, [CUT / 2, mid + ap + 8], [y - 4, y], [CUT / 2, mid + ap + 8]).seen(NEAR));
    }
    // Under it, a shallow bowl of mouldings.
    for (i, e) in [-2, -5, -9].into_iter().enumerate() {
        let y = first - SLAB - 3 * (i as i16 + 1);
        b.put(ring(if i == 0 { p.trim } else { p.shade }, [y, y + 3], e).fine().seen(0b111));
    }
    b.cut([CUT - 4, mid + ap + 8], [first - SLAB - 9, first - SLAB], [CUT - 4, mid + ap + 8]);
    // Its drum over the roof, the cornice, and an eight-sided roof of slate with a finial.
    b.put(ring(p.trim, [plan.roof(), top], 0));
    for (kind, y, e, levels) in profile(p) {
        b.put(ring(kind, [top + y[0], top + y[1]], e).fine().seen(levels));
    }
    let bracket = bracket(b, p);
    for (turn, _) in sides {
        for x in [-20.0, 0.0, 20.0] {
            b.at(c, f32::from(top), c, turn, |b| b.stand(bracket, x, 0.0, -f32::from(ap), 0, false));
        }
    }
    let slate = kind(ROOFING, colour(10, 9));
    b.put(ring(slate, [top, top + 16], 22).form(OCT, 60, 0).fine());
    b.put(Solid::new(slate, [mid - 62, mid + 62], [top + 14, top + 92], [mid - 62, mid + 62]).form(OCT, 3, 0).fine());
    b.put(Solid::new(p.gold, [mid - 4, mid + 4], [top + 88, top + 96], [mid - 4, mid + 4]).form(ROUND, 0, 0).fine().seen(0b111));
    b.put(Solid::new(p.gold, [mid - 2, mid + 2], [top + 94, top + 122], [mid - 2, mid + 2]).form(ROUND, 0, 10).fine().seen(0b111));
}

/// The main cornice round the fronts.
fn crown(b: &mut Builder, p: &Paint, plan: &Plan) {
    let top = plan.top();
    let from = if plan.corner { TURRET.0 + 40 } else { 0 };
    cornice(b, p, [from, plan.w], top);
    for &a in &plan.front.bays {
        b.at(f32::from(a), 0.0, 0.0, 0, |b| plan.bay.cornice(b, p, top));
    }
    if plan.corner {
        b.at(0.0, 0.0, 0.0, 6, |b| cornice(b, p, [-plan.d, -from], top));
        for &o in &plan.side.bays {
            b.at(0.0, 0.0, f32::from(o), 6, |b| plan.bay.cornice(b, p, top));
        }
    }
    common::legacy_party_coping(b, plan, kind(CONCRETE, grey(5)));
}
