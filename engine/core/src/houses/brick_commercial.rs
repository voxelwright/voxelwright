//! Chinatown / downtown San Francisco brick commercial-over-shopfront (`HouseStyle::BrickCommercial`, 1907–1929).
//!
//! Flat load-bearing brick facade with zero projecting bay windows, deep-recessed tall single/paired sash windows
//! crowned by flat stone lintels and sills, heavy bracketed commercial cornice, wide plate-glass + multi-light
//! transom ground shopfront with walkable commercial entrance(s), and an optional central wrought-iron fire escape.
//! Zero synthetic striped awnings.

use super::build::Builder;
use super::common::{self, BAY, Hall, Plan, Rhythm, RoofOpts, SHOP_STOREY, STOREY, ShellOpts, layout_stair, pick_scheme, round4, window_centers_in};
use super::fittings::*;
use super::record::*;
use super::rooms;
use super::*;
use crate::kinds::*;

const COMM_PARAPET: i16 = 32;
const COMM_SILL: i16 = 24;
const COMM_HIGH: i16 = 72;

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
    Paint {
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
    }
}

struct CommPlan {
    plan: Plan,
    /// `(window_center, width, paired)` for front and side upper floors.
    front_wins: Vec<(i16, i16, bool)>,
    side_wins: Vec<(i16, i16, bool)>,
    /// Ground commercial zones `(a_span, floor_y)`.
    zones: Vec<([i16; 2], i16)>,
    /// Optional central fire-escape center `a`.
    fire_escape_at: Option<i16>,
}

fn plan_of(site: &Site) -> CommPlan {
    let (w, d) = (site.width, site.depth);
    let corner = site.on_street(LEFT);
    let (door, stair) = layout_stair(w, corner, false);
    let ground = |side: usize, t: i16| round4(site.ground(side, f32::from(t)) + 1.0);
    let lobby = ground(FRONT, door);

    let mut zones = Vec::new();
    for span in [[WALL, stair[0] - PARTITION], [stair[1] + PARTITION, w - WALL]] {
        if span[1] - span[0] >= 100 {
            let floor = ground(FRONT, (span[0] + span[1]) / 2);
            zones.push((span, floor));
        }
    }
    let max_front = round4(site.ground_between(FRONT, 0.0, f32::from(w))[1]);
    let max_side = if corner { round4(site.ground_between(LEFT, 0.0, f32::from(d))[1]) } else { i16::MIN };
    let max_zone = zones.iter().map(|&(_, y)| y).max().unwrap_or(lobby);
    let first = max_zone.max(lobby).max(max_front).max(max_side) + SHOP_STOREY;
    let floors: Vec<i16> = (0..=i16::from(site.floors)).map(|i| first + i * STOREY).collect();

    // Regular commercial window bays across each flank, plus single tall sash over the stair hall.
    let mut front_wins = Vec::new();
    for &(span, _) in &zones {
        let centers = window_centers_in(span[0] + 8, span[1] - 8, 128);
        let bay_w = if centers.is_empty() { 0 } else { (span[1] - span[0] - 16) / centers.len() as i16 };
        for c in centers {
            let paired = bay_w >= 112;
            let ww = if paired { 66.min(bay_w - 28) } else { 38.min((bay_w - 18).max(28)) };
            front_wins.push((c, ww & !1, paired));
        }
    }
    front_wins.push((door, 38, false));
    front_wins.sort_unstable_by_key(|&(c, _, _)| c);

    let side_wins: Vec<(i16, i16, bool)> = if corner {
        let centers = window_centers_in(28, d - 28, 132);
        centers.into_iter().map(|c| (c, 42, false)).collect()
    } else {
        Vec::new()
    };

    // Place a single central wrought-iron fire escape on wide multi-storey fronts (`>= 9 m`, `>= 2` upper storeys).
    let fire_escape_at = if w >= 360 && site.floors >= 2 {
        front_wins.iter().map(|&(c, _, _)| c).min_by_key(|&c| (c - w / 2).abs()).filter(|&c| c >= 60 && c <= w - 60)
    } else {
        None
    };

    let front = Rhythm {
        windows: front_wins.iter().map(|&(c, _, _)| c).collect(),
        bays: Vec::new(),
    };
    let side = Rhythm {
        windows: side_wins.iter().map(|&(c, _, _)| c).collect(),
        bays: Vec::new(),
    };
    let shop = zones.first().map_or(lobby, |&(_, y)| y);
    let hall = zones.iter().map(|&(_, y)| y).min().unwrap_or(lobby);
    let plan = Plan {
        w, d, corner, shop, hall,
        low: None,
        lobby, floors, front, side, stair,
        bay: BAY,
        garages: Vec::new(),
        parapet: COMM_PARAPET,
    };
    CommPlan { plan, front_wins, side_wins, zones, fire_escape_at }
}

pub fn house(site: &Site) -> House {
    let p = paint(site);
    let right = site.on_street(RIGHT) && !site.on_street(LEFT);
    let site = &if right { site.mirrored() } else { site.clone() };
    let cp = plan_of(site);
    let plan = &cp.plan;
    let mut b = Builder::default();
    let all = |b: &mut Builder| {
        let steps = halls(&cp);
        common::shell(b, &p, plan, &steps, ShellOpts::default());
        street_storey(b, &p, &cp, site);
        upper_floors(b, &p, &cp, site);
        if let Some(at) = cp.fire_escape_at {
            b.at(f32::from(at), 0.0, 0.0, 0, |b| fire_escape(b, &p, &plan.floors, 84));
        }
        // Heavy bracketed commercial cornice crowning the flat brick wall.
        let top = plan.top();
        heavy_cornice(b, &p, [0, plan.w], top);
        if plan.corner {
            b.at(0.0, 0.0, 0.0, 6, |b| heavy_cornice(b, &p, [-plan.d, 0], top));
        }
        common::party_coping(b, plan, kind(CONCRETE, grey(5)));
        rooms::light_courts(b, &p, plan);
        common::roof(b, &p, plan, site, RoofOpts::COMMERCIAL);
        // If `trade == GARAGES`, connect the ground commercial/service zones off the lobby as well.
        let (left_doors, right_doors) = lobby_doors(&cp, site.trade == GARAGES);
        rooms::stairs_and_flats(b, &p, plan, site, &left_doors, &right_doors);
        rooms::commercial_ground(b, &p, plan, &cp.zones);
        common::clip_party_overhangs(b, plan, 12);
    };
    if right { b.flip(f32::from(plan.w), all) } else { all(&mut b) }
    common::push_brick_skin(&mut b.house, p.body);
    let lowest = cp.zones.iter().map(|&(_, y)| y).min().unwrap_or(plan.lobby).min(plan.lobby);
    common::finish_house(b, site, plan, right, lowest, 80, 48)
}

fn halls(cp: &CommPlan) -> Vec<Hall> {
    let tiles = kind(CONCRETE, colour(3, 7));
    let plan = &cp.plan;
    let [s0, s1] = plan.stair;
    let back = plan.d - WALL;
    let mut out = Vec::new();
    for &(span, y) in &cp.zones {
        out.push(Hall { a: span, o: [0, back], y, floor: tiles });
    }
    out.push(Hall { a: [(s0 - PARTITION).max(WALL), (s1 + PARTITION).min(plan.w - WALL)], o: [0, back], y: plan.lobby, floor: tiles });
    out
}

fn lobby_doors(cp: &CommPlan, connect_all: bool) -> (Vec<(i16, i16)>, Vec<(i16, i16)>) {
    if !connect_all {
        return (Vec::new(), Vec::new());
    }
    let (mut left, mut right) = (Vec::new(), Vec::new());
    for &(span, y) in &cp.zones {
        if (y - cp.plan.lobby).abs() <= 16 {
            if span[1] <= cp.plan.stair[0] {
                left.push((74, cp.plan.lobby));
            } else if span[0] >= cp.plan.stair[1] {
                right.push((74, cp.plan.lobby));
            }
        }
    }
    (left, right)
}

fn street_storey(b: &mut Builder, p: &Paint, cp: &CommPlan, site: &Site) {
    let plan = &cp.plan;
    let belt_top = plan.first() - 18;
    let head = belt_top - 22;
    // Stone entablature belt dividing commercial ground floor from upper brick storeys.
    for (dy, e, levels) in [([-14, -8], 4, ALL), ([-8, -2], 7, 0b111), ([-2, 0], 10, 0b111)] {
        b.put(Solid::new(p.trim, [0, plan.w], [belt_top + dy[0], belt_top + dy[1]], [-e, INTO]).fine().seen(levels));
    }
    // Granite pier plinths on front masonry corners/piers.
    let front_foot = round4(site.ground_between(FRONT, 0.0, f32::from(plan.w))[0]) - 16;
    b.put(Solid::new(p.base, [0, plan.w], [front_foot, front_foot + 24], [-1, 4]).fine().seen(0b111));

    // Residential/office stair lobby portal at `plan.door()` (always open and walkable!).
    let door_at = f32::from(plan.door());
    let lobby_y = plan.lobby;
    let lobby_door = street_door(b, p, 46, 86, 1);
    b.put(Solid::new(p.base, [plan.door() - 30, plan.door() + 30], [lobby_y - 20, lobby_y], [-8, 4]).fine());
    b.stand(lobby_door, door_at, f32::from(lobby_y), 0.0, 0, false);
    // Flat stone lintel + pilasters framing the commercial lobby entrance.
    let s = 23;
    for x in [plan.door() - s - 8, plan.door() + s] {
        b.put(Solid::new(p.trim, [x, x + 8], [lobby_y, lobby_y + 106], [-4, INTO]).fine());
    }
    b.put(Solid::new(p.trim, [plan.door() - s - 10, plan.door() + s + 10], [lobby_y + 104, lobby_y + 114], [-6, INTO]).fine());
    b.lamp(door_at, f32::from(lobby_y + 92), -8.0, 0.7);

    // Wide transom commercial shopfronts across every ground zone (no fake awnings!).
    let signs = ["DRY GOODS", "MERCHANT", "IMPORT CO", "MARKET"];
    for (idx, &(span, floor_y)) in cp.zones.iter().enumerate() {
        let wide = span[1] - span[0];
        let margin = 10;
        let inner = [span[0] + margin, span[1] - margin];
        let avail = inner[1] - inner[0];
        if avail < 64 {
            continue;
        }
        let door_w = 46.min(avail - 16);
        // Place the open commercial shop entrance cleanly at the inner edge toward the center of the lot.
        let door_mid = if span[0] < plan.stair[0] { inner[1] - door_w / 2 - 4 } else { inner[0] + door_w / 2 + 4 };
        let shop_entry = street_door(b, p, door_w, 88, 1);
        b.put(Solid::new(p.base, [door_mid - door_w / 2 - 4, door_mid + door_w / 2 + 4], [floor_y - 20, floor_y], [-8, 4]).fine());
        b.stand(shop_entry, f32::from(door_mid), f32::from(floor_y), 0.0, 0, false);

        // Remaining shopfront width holds 1..3 wide plate-glass + tall transom bays.
        let glass_span = if span[0] < plan.stair[0] {
            [inner[0], door_mid - door_w / 2 - 10]
        } else {
            [door_mid + door_w / 2 + 10, inner[1]]
        };
        let gw = glass_span[1] - glass_span[0];
        if gw >= 44 {
            let n_bays = (gw / 110).clamp(1, 3);
            let step = gw / n_bays;
            let bar = (head - 32).max(floor_y + 72);
            for k in 0..n_bays {
                let b0 = glass_span[0] + k * step;
                let b1 = b0 + step - 8;
                let bw = (b1 - b0).max(32);
                let [low, high] = site.ground_between(FRONT, f32::from(b0), f32::from(b1));
                let sill = (floor_y + 16).max(round4(high) + 14).min(bar - 24);
                let win = commercial_shopfront(b, p, bw, round4(low) - 16, sill, bar, head);
                b.stand(win, f32::from((b0 + b1) / 2), 0.0, 0.0, 0, false);
            }
        }
        // Solid fascia sign mounted on the masonry entablature band above the transom (never floating).
        if wide >= 130 && belt_top - head >= 20 {
            let name = signs[(site.seed as usize + idx) % signs.len()];
            let bw = board_width(name, 14).min(wide - 24);
            if bw >= 36 {
                name_board(b, [(span[0] + span[1]) / 2, belt_top - 4, -1], [bw, 14], [p.shop, p.gold, p.trim], name, [false, true], site.seed ^ (idx as u32 + 17));
            }
        }
    }

    // Side street commercial bays on corner lots.
    if plan.corner {
        b.at(0.0, 0.0, 0.0, 6, |b| {
            for (dy, e, levels) in [([-14, -8], 4, ALL), ([-8, -2], 7, 0b111), ([-2, 0], 10, 0b111)] {
                b.put(Solid::new(p.trim, [-plan.d, 0], [belt_top + dy[0], belt_top + dy[1]], [-e, INTO]).fine().seen(levels));
            }
        });
        let side_len = (plan.d - 80).max(0);
        let n_side = (side_len / 130).clamp(1, 4);
        let step = side_len / n_side.max(1);
        for k in 0..n_side {
            let o0 = 40 + k * step;
            let o1 = o0 + step - 18;
            if o1 - o0 < 40 {
                continue;
            }
            let [low, high] = site.ground_between(LEFT, f32::from(o0), f32::from(o1));
            let bar = (head - 30).max(plan.shop + 70);
            let sill = (plan.shop + 18).max(round4(high) + 16).min(bar - 20);
            if bar - sill >= 20 {
                let win = commercial_shopfront(b, p, o1 - o0, round4(low) - 16, sill, bar, head);
                b.at(0.0, 0.0, f32::from((o0 + o1) / 2), 6, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
    }
}

fn upper_floors(b: &mut Builder, p: &Paint, cp: &CommPlan, site: &Site) {
    let plan = &cp.plan;
    let floors = &plan.floors;
    let dress = |side: usize, k: usize, n: usize| (site.choice((side * 1000 + k * 73 + n * 17) as u32 + 90) * 32.0) as u8;
    for (side, wins) in [(0usize, &cp.front_wins), (1, &cp.side_wins)] {
        if side == 1 && !plan.corner {
            continue;
        }
        let turn = [0, 6][side];
        for (k, &(pos, ww, paired)) in wins.iter().enumerate() {
            let (a, o) = if side == 0 { (f32::from(pos), 0.0) } else { (0.0, f32::from(pos)) };
            for (n, &y) in floors[..floors.len() - 1].iter().enumerate() {
                let win = recessed_sash_window(b, p, ww, COMM_HIGH, paired, dress(side, k, n));
                b.at(a, f32::from(y + COMM_SILL), o, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
        // Subtle stone sill stringcourse on the top commercial storey.
        let long = if side == 0 { [0, plan.w] } else { [-plan.d, 0] };
        if floors.len() >= 3 {
            let y = floors[floors.len() - 2];
            b.at(0.0, 0.0, 0.0, turn, |b| b.put(Solid::new(p.trim, long, [y - 4, y], [-2, INTO]).fine().seen(0b111)));
        }
    }
}
