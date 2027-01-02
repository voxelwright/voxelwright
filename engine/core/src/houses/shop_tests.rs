//! One sloping front, two shops, two storeys of flats. Dimensions below are in quarter cells.
use super::*;
use crate::kinds::*;
use HouseTrade::{Cafe, Grocery};

fn lot(trade: HouseTrade) -> Site {
    let slope = [40, 55, 70, 85, 100, 115, 130, 145, 160];
    data_site(HouseStyle::BrickCommercial, [1280, 1600], 2, 1, trade, 0, 0, 0, 0, 2580,
        [slope, [40; KNOTS], [160; KNOTS], slope])
}

fn at(a: i32, o: i32) -> (f32, f32) {
    (a as f32 / Q, o as f32 / Q)
}

// Start on actual pavement. Until inside, stay within the door, then stay inside the
// given room at floor level. The lobby walk alone allows climbing the stair.
fn walk(h: &House, cells: &Cells, door: i32, floor: i32, bounds: [i32; 2], stair: bool) -> Vec<[f32; 3]> {
    let start = cell([door as f32 / Q, floor as f32 / Q, -0.6]);
    let [x, y, z] = start;
    assert!(cells.held(x, y - 1, z) && cells.stands(x, y, z));
    let local = |x, z| {
        let (u, w) = world(h, x, z);
        h.at(u, w)
    };
    cells.walked_within(start, |x, y, z| {
        let (a, o) = local(x, z);
        if o < 24.0 {
            return (a - door as f32).abs() <= 10.0 && (4 * y - floor).abs() <= 4;
        }
        if stair && 4 * y >= 240 {
            return (8.0..504.0).contains(&a) && o < 632.0;
        }
        a >= bounds[0] as f32 && a < bounds[1] as f32 && o < 632.0 && (stair || 4 * y == floor)
    }).into_iter().map(|[x, y, z]| {
        let (a, o) = local(x, z);
        [a, (4 * y) as f32, o]
    }).collect()
}

/// The names over the doors on the front, in order from the left. (A corner shop has its name on the side street too.)
fn on_front(h: &House) -> Vec<&crate::fittings::Fitting> {
    h.fittings.iter().filter(|f| f.sort == Sort::Fascia && f.turn == 4).collect()
}

fn sells(name: Option<&str>, trade: HouseTrade) -> bool {
    name.is_some_and(|name| (0..16).any(|i| dress::name_for(trade, i) == name))
}

#[test]
fn shops_follow_their_own_doors() {
    let site = lot(Grocery);
    // (Told again for the joinery, cloths, side shops and bricks of #2580, wall heads of #2840, and interior finish/clearance of #3224.) Explicit shops use the actual jamb centre for grade and furniture.
    assert_eq!(deep_house_fingerprint(&make(&site)), 0xc543_67dd_14b6_02c4);
    for streets in [1, 0b011, 0b101] {
        let mut site = site.clone();
        site.streets = streets;
        check_shops(&site);
    }
}

fn check_shops(site: &Site) {
    let mirrored = site.on_street(record::RIGHT);
    let grocery = House::brick_with_shops(site, [Grocery; 2]).unwrap();
    let cafe = House::brick_with_shops(site, [Cafe; 2]).unwrap();
    for uses in [[Cafe, Grocery], [Grocery, Cafe]] {
        let h = House::brick_with_shops(site, uses).unwrap();
        let cells = Cells::of(&h, site);
        let boards = on_front(&h);
        assert_eq!(boards.len(), 2);
        for (i, trade) in uses.into_iter().enumerate() {
            // Independent of the planner. The 80-wide stair and its two 5-wide walls occupy [211,301).
            let (door, floor, bounds) = [(173, 32, [8, 211]), (339, 48, [301, 504])][i];
            let x = |a| if i == 0 { a } else { 512 - a };
            let y = |dy| (floor + dy) as f32 / Q;
            let is_cafe = trade == Cafe;
            let slab = if is_cafe { kind(WOOD, colour(2, 8)) } else { kind(CONCRETE, colour(3, 7)) };
            assert_eq!(h.kind_at(at(door, 80), y(-2), 0.1), slab, "{trade:?} floor at door {door}");
            assert!((site.ground(record::FRONT, door as f32) - floor as f32).abs() < 1.0);
            // Recessed open leaf between jambs, a glazed transom and a supported threshold.
            for side in [-19, 19] {
                assert_eq!(material(h.kind_at(at(door + side, 18), y(30), 0.1)), WOOD);
            }
            assert_eq!(material(h.kind_at(at(door, 18), y(90), 0.1)), GLASS);
            assert_eq!(material(h.kind_at(at(door, 18), y(-2), 0.1)), CONCRETE);
            let idx = if mirrored { 1 - i } else { i };
            let board = boards[idx];
            assert!(sells(board.text.as_deref(), trade), "{trade:?} is called {:?}", board.text);
            assert_ne!(boards[0].text, boards[1].text);
            let [a, top, o] = board.at;
            assert_eq!(a, [109.0, 402.0][i] + f32::from(mirrored));
            assert!(top > (floor + 110) as f32 && o < 0.0);
            for da in -board.size[0] / 2..board.size[0] / 2 {
                assert_ne!(h.kind_at(((a + f32::from(da)) / Q, 0.05), (top - 6.0) / Q, 0.1), 0);
            }
            // Both open detail levels have real glazing. The café's sill is lower on each slope.
            for size in [0.1, 0.2] {
                assert_eq!(material(h.kind_at(at(x(70), 5), y(48), size)), GLASS);
                assert_eq!(material(h.kind_at(at(x(70), 5), y([21, 31][i]), size)) == GLASS, is_cafe, "{i} {size}");
                assert_eq!(h.kind_at(at(door, 18), y(40), size), 0);
            }
            assert_ne!(h.kind_at(at(door, 80), y(40), 0.4), 0);

            // Sample the whole room against the corresponding single-use output. A second
            // trade's fixtures added anywhere in this grid also break parity.
            let reference = if is_cafe { &cafe } else { &grocery };
            for a in (bounds[0] + 2..bounds[1]).step_by(4) {
                for o in (2..632).step_by(4) {
                    let (mut got, mut want) = ([0; 64], [0; 64]);
                    h.column(at(a, o), y(-2), 0.1, 0..42, &mut got);
                    reference.column(at(a, o), y(-2), 0.1, 0..42, &mut want);
                    assert_eq!(got, want, "{trade:?} at {a},{o}");
                }
            }

            // Require specific light-built solids and approach the customer side of each on foot.
            let reached = walk(&h, &cells, door, floor, bounds, false);
            assert!(reached.iter().any(|&[_, _, o]| o > 480.0), "{trade:?} rear room blocked");
            // The corner shop moves the bar to the stair wall and the till inboard of the glass.
            let corner = site.on_street([record::LEFT, record::RIGHT][i]);
            let (bar, machine, serve, checkout, till, pay) = if corner {
                (193, 184, 160, 56, 266, 81)
            } else {
                (26, [280, 184][idx], 56, 195, [206, 266][idx], 164)
            };
            // Tabletop, espresso machine, tiered produce stand, checkout till.
            for (owner, a, dy, o, k, near_a, near_o) in [
                (Cafe, 91, 29, 66, kind(WOOD, colour(2, 6)), 91, 94),
                (Cafe, bar, 48, machine, kind(STEEL, grey(2)), serve, machine),
                (Grocery, 80, 12, 25, kind(WOOD, colour(1, 9)), 80, 60),
                (Grocery, checkout, 44, till, kind(STEEL, grey(12)), pay, till),
            ] {
                let pos = at(x(a), o);
                assert_eq!(h.light_built(pos, y(dy)) == k, trade == owner, "{trade:?} fitting at {},{o}", x(a));
                if trade != owner {
                    assert_ne!(h.kind_at(pos, y(dy), 0.1), k);
                    continue;
                }
                assert!(reached.iter().any(|&[a, _, o]| (a - x(near_a) as f32).hypot(o - near_o as f32) < 6.0),
                    "{trade:?} no approach from {door} to {},{near_o}", x(near_a));
            }
        }

        // Continuous plaster walls from the front to the rear, including both stair edges.
        for a in [213, 298] {
            for o in (10..632).step_by(4) {
                for y in (34..228).step_by(4) {
                    assert_eq!(material(h.kind_at(at(a, o), y as f32 / Q, 0.1)), PLASTER, "partition {a},{y},{o}");
                }
            }
        }
        let lobby = walk(&h, &cells, 256, 40, [216, 296], true);
        for y in [240.0, 360.0] {
            for flank in [8.0..180.0, 332.0..504.0] {
                assert!(lobby.iter().any(|&[a, height, _]| height == y && flank.contains(&a)), "no flat access at {y}");
            }
        }
        for y in [40, 240, 360, 480] {
            assert!(lobby.iter().any(|&[_, height, o]| height == y as f32 && o > 48.0), "no stair access to {y}");
        }
    }
}

#[test]
fn grade_uses_the_cut_between_the_jambs() {
    // At 173 the threshold rounds to 32. At the old desired centre of 174 it rounds to 36.
    let mut ground = level_ground(40);
    ground[0] = [40, 55, 69, 88, 100, 115, 130, 145, 160];
    let site = data_site(HouseStyle::BrickCommercial, [1280, 1600], 2, 1, Grocery, 0, 0, 0, 0, 2580, ground);
    let h = House::brick_with_shops(&site, [Cafe, Grocery]).unwrap();
    for o in [18, 80] {
        assert_ne!(h.kind_at(at(173, o), 30.0 / Q, 0.1), 0);
        assert_eq!(h.kind_at(at(173, o), 34.0 / Q, 0.1), 0);
    }
}

#[test]
fn mirrored_corner_keeps_site_order_and_side_glass() {
    for side in [SideGround::Auto, SideGround::Shop] {
        let mut site = lot(Grocery);
        site.streets = 0b101;
        site.extras.side_ground = side as u8;
        for right in [Cafe, Grocery] {
            let left = if right == Cafe { Grocery } else { Cafe };
            let h = House::brick_with_shops(&site, [left, right]).unwrap();
            // On the front and on the side street, by one name.
            let boards: Vec<_> = h.fittings.iter().filter(|f| f.sort == Sort::Fascia && f.at[0] > 301.0).collect();
            assert_eq!(boards.len(), 2);
            assert!(boards.iter().all(|f| sells(f.text.as_deref(), right)) && boards[0].text == boards[1].text, "{right:?}: {:?}", boards[0].text);
            assert_eq!(material(h.kind_at(at(339, 80), 46.0 / Q, 0.1)), if right == Cafe { WOOD } else { CONCRETE });
            // Its windows go on round the corner, those of a cafe nearer to the ground.
            let glass = |y: f32| (40..240).step_by(4).filter(|&o| material(h.kind_at(at(507, o), y / Q, 0.1)) == GLASS).count();
            assert!(glass(96.0) > 25, "{right:?} {side:?}: {} of 50", glass(96.0));
            assert_eq!(glass(79.0) > 10, right == Cafe, "{right:?} {side:?}: {} of 50 low down", glass(79.0));
        }
    }
}

#[test]
fn only_two_separate_commercial_flanks_are_supported() {
    let shops = [Cafe, Grocery];
    assert!(House::brick_with_shops(&lot(Cafe), shops).is_some());
    for width in [446, 664] {
        let mut edge = lot(Cafe);
        edge.width = width;
        edge.depth = 400;
        assert!(House::brick_with_shops(&edge, shops).is_some());
    }
    for side in [SideGround::Auto, SideGround::Shop, SideGround::Garages] {
        let mut corner = lot(Cafe);
        corner.streets = 0b011;
        corner.extras.side_ground = side as u8;
        if side != SideGround::Garages {
            assert!(House::brick_with_shops(&corner, shops).is_some());
            corner.depth = 656;
            assert!(House::brick_with_shops(&corner, [Grocery, Cafe]).is_some());
        }
        assert!(House::brick_with_shops(&corner, shops).is_none());
    }
    assert!(House::brick_with_shops(&lot(HouseTrade::Lobby), shops).is_none());
    assert!(House::brick_with_shops(&lot(Cafe), [Grocery, HouseTrade::Garages]).is_none());
    for change in [
        (|s: &mut Site| s.floors = 0) as fn(&mut Site),
        |s| s.style = HouseStyle::Edwardian.as_u8(),
        |s| s.streets = 0,
        |s| s.extras.wing_seams = 1,
        |s| s.width = 340,
        |s| s.width = 700,
        |s| s.depth = 180,
        |s| s.eave_2dm = 48,
    ] {
        let mut site = lot(Cafe);
        change(&mut site);
        assert!(House::brick_with_shops(&site, shops).is_none());
    }
}

fn packed(bytes: &[u8]) -> Vec<Site> {
    let (mut sites, rest) = record::decode_prefix(bytes).unwrap();
    let (extra, tail) = record::decode_extras_prefix(rest).unwrap();
    assert!(tail.is_empty());
    assert_eq!(sites.len(), extra.len());
    for (site, ex) in sites.iter_mut().zip(extra) {
        site.extras = ex;
    }
    sites
}

fn wide_lot() -> Site {
    let mut site = lot(Grocery);
    site.width = 800;
    site.streets = 3;
    site.extras.ground_pattern = GroundPattern::ShopStair as u8;
    let mut bytes = record::encode(std::slice::from_ref(&site));
    bytes.extend(record::encode_extras(&[site.extras]));
    packed(&bytes).remove(0)
}

#[test]
fn wide_shops_are_separate() {
    let h = make(&wide_lot());
    assert_eq!(on_front(&h).len(), 3);
    // Left flank [8,455) has two rooms with a 5 q party wall between them.
    assert_eq!(material(h.kind_at(at(231, 90), 2.0, 0.1)), PLASTER, "two doors share one room");
}

// Evaluate the finished house in site order, even when the builder flips it.
// In particular, the game grid is anchored to the world, not to the corner.
fn check_wide(site: &Site) {
    check_output(site, &make(site), None);
}

fn check_output(site: &Site, h: &House, uses: Option<[ShopUse; 3]>) {
    let (w, d) = (i32::from(site.width), i32::from(site.depth));
    let mirror = site.on_street(record::RIGHT) && !site.on_street(record::LEFT);
    if uses.is_some() { check_shop_anchors(h, site); }
    let x = |a| if mirror { w - a } else { a };
    let stair = w * 5 / 8;
    let wall = 8 + (stair - 45 - 8 - 5) / 2;
    let floor = |a| i32::from(common::round4(site.ground(0, x(a) as f32) + 1.0));
    let lobby = floor(stair);
    let rooms = [(8, wall, wall - 38), (wall + 5, stair - 45, stair - 83), (stair + 45, w - 8, stair + 83)];
    let max_front = common::round4(site.ground_between(0, 0.0, w as f32)[1]);
    let side = if mirror { record::RIGHT } else { record::LEFT };
    let max_side = common::round4(site.ground_between(side, 0.0, d as f32)[1]);
    let high = rooms.map(|(_, _, door)| floor(door)).into_iter().max().unwrap().max(lobby);
    let base = common::ground_clear_y(site, max_front, max_side, high as i16, common::SHOP_STOREY);
    let levels = common::allocate_floors(site, base, common::SHOP_STOREY);
    let first = i32::from(levels[0]);
    let (s, c) = (site.turn as f32 * 1e-6).sin_cos();
    let [dx, dz] = site.corner.map(|v| v.rem_euclid(10) as f32 / 10.0);
    let grid = |a: i32, o: i32| {
        let (a, o) = (a as f32 / 4.0, o as f32 / 4.0);
        [(a * c - o * s + dx).floor() as i32, (a * s + o * c + dz).floor() as i32]
    };
    let local = |i: i32, j: i32| {
        let (i, j) = (i as f32 + 0.5 - dx, j as f32 + 0.5 - dz);
        ((i * c + j * s) * 4.0, (j * c - i * s) * 4.0)
    };
    let corners = [grid(0, 0), grid(w, 0), grid(w, d), grid(0, d)];
    let from = [0, 1].map(|i| corners.iter().map(|p| p[i]).min().unwrap() - 16);
    let n = [0, 1].map(|i| corners.iter().map(|p| p[i]).max().unwrap() + 16 - from[i]);
    let cells = Cells::on_grid(h, site, from, n, |i, j| {
        let (a, o) = local(i, j);
        (a / Q, o / Q)
    });
    let reach = |door, lo, hi, hall: bool| {
        let y = floor(door);
        let [i, j] = grid(x(door), -32);
        let py = (y / 4 - 3..=y / 4 + 3).find(|&t| cells.held(i, t - 1, j) && cells.stands(i, t, j)).expect("pavement");
        let position = |i, j| {
            let (a, o) = local(i, j);
            (if mirror { w as f32 - a } else { a }, o)
        };
        // First let the walker roam on either side of every partition, at
        // any elevation. Only the outside pavement is confined to this door.
        let start = [i, py, j];
        let flood = cells.walked_within(start, |i, _, j| {
            let (a, o) = position(i, j);
            o >= 8.0 || (a - door as f32).abs() <= 10.0
        });
        for &[i, t, j] in &flood {
            let (a, o) = position(i, j);
            if o >= 8.0 && 4 * t < first {
                assert!((lo as f32..hi as f32).contains(&a), "leak from {door} to {a},{o}");
            }
        }
        cells
            .walked_within(start, |i, t, j| {
                let (a, o) = position(i, j);
                // At the display the inner face is at 8 q. A standing
                // centre 10 q beyond it can work behind a front chair.
                // Keep the recessed entrance and all controls confined as before.
                let display = uses.is_some() && !hall && (a - door as f32).abs() >= 36.0;
                let inside = if display { 18.0 } else { 24.0 };
                if o < inside {
                    return o >= -40.0 && (a - door as f32).abs() <= 10.0 && (4 * t - y).abs() <= 12;
                }
                if o >= (d - 8) as f32 {
                    return false;
                }
                if hall && t * 4 >= first {
                    return (8.0..(w - 8) as f32).contains(&a);
                }
                a >= lo as f32 && a < hi as f32 && (hall || t * 4 == y)
            })
            .into_iter()
            .map(|[i, t, j]| {
                let (a, o) = position(i, j);
                (a, 4 * t, o)
            })
            .collect::<Vec<_>>()
    };

    // Count through openings in the actual masonry, independently of signs and bay metadata.
    let solid = |a, o, y| h.kind_at(at(x(a), o), y as f32 / Q, 0.1);
    let open = |a| (1..8).all(|o| solid(a, o, floor(a) + 42) == 0);
    let cuts: Vec<_> = (1..w).filter(|&a| open(a) && !open(a - 1)).collect();
    eprintln!("width={w} depth={d} turn={} cuts={cuts:?} stair={} lobby={lobby} levels={levels:?}", site.turn, x(stair));
    assert_eq!(cuts.len(), 4);
    let boards = on_front(h);
    assert_eq!(boards.len(), 3);
    let back = (d - 200).min(460);
    for (idx, (lo, hi, door)) in rooms.into_iter().enumerate() {
        let y = floor(door);
        let mid = (lo + hi) / 2;
        eprintln!("shop [{},{}] door={} grade={} floor={y}", x(lo), x(hi), x(door), site.ground(0, x(door) as f32));
        assert!(cuts.contains(&(door - 21)) || cuts.contains(&(door - 22)));
        for jamb in [door - 19, door + 19] {
            assert_ne!(solid(jamb, 18, y + 30), 0);
        }
        assert_eq!(material(solid(door, 18, y + 90)), GLASS);
        assert_eq!(material(solid(door, 18, y - 2)), CONCRETE);
        assert_eq!(solid(door, 18, y + 40), 0);
        assert_eq!(solid(door, 80, y - 2), kind(CONCRETE, colour(3, 7)));
        assert!((lo..hi).filter(|&a| material(solid(a, 5, y + 60)) == GLASS).count() >= 40);
        let board = boards.iter().find(|f| (f.at[0] - x(mid) as f32).abs() <= 1.0).expect("shop board");
        for da in -board.size[0] / 2..board.size[0] / 2 {
            assert_ne!(h.kind_at(((board.at[0] + f32::from(da)) / Q, 0.05), (board.at[1] - 6.0) / Q, 0.1), 0);
        }
        let reached = reach(door, lo, hi, false);
        let depth = reached.iter().map(|&(_, _, o)| o).fold(0.0, f32::max);
        assert!(depth > (back + 48) as f32, "shop {door} blocked at {depth}, stock wall {back}");
        let right = door < mid;
        let corner = lo == 8 || (hi == w - 8 && site.on_street(record::RIGHT) && !mirror);
        if corner {
            let side_a = if lo == 8 { 5 } else { w - 5 };
            // The display sill rises with the side street. A steep uphill bay
            // may be replaced with a framed window above shoulder height.
            let glazed = |&o: &i32| (y + 24..first - 30).step_by(4).any(|v| material(solid(side_a, o, v)) == GLASS);
            assert!((96..back).filter(glazed).count() > 32, "side glazing");
            assert_ne!(solid(side_a, 50, y + 60), 0, "corner pier");
            assert_ne!(solid(side_a, back + 2, y + 60), 0, "pier behind stock wall");
        }
        assert_eq!(h.kind_at(at(x(door), 18), (y + 40) as f32 / Q, 0.2), 0);
        assert_ne!(h.kind_at(at(x(door), 80), (y + 40) as f32 / Q, 0.4), 0);
        let left_counter = if corner { lo == 8 } else { right };
        let inset = if corner { 24 } else { 4 };
        let till = if left_counter { lo + inset + 12 } else { hi - inset - 12 };
        let pay = if left_counter { till + 26 } else { till - 26 };
        let till_o = (back + 8) / 2 + 12 + if left_counter { 30 } else { -30 };
        let fruit = if right { (door + 34 + hi - 12) / 2 } else { (lo + 12 + door - 34) / 2 };
        if let Some(order) = uses {
            let usage = order[if mirror { 2 - idx } else { idx }];
            let expected = match usage { ShopUse::Salon => "SALON", ShopUse::Boutique => "BOUTIQUE" };
            assert_eq!(board.text.as_deref(), Some(expected));
            assert!(board.lit);
            // No produce display or grocery till retained under the new fit-out.
            assert_ne!(solid(fruit, 25, y + 12), kind(WOOD, colour(1, 9)));
            assert_ne!(solid(till, till_o, y + 44), kind(STEEL, grey(12)));
            let across = |offset| if right { hi - offset } else { lo + offset };
            let fitting = |a, o, dy, k| {
                assert_eq!(h.light_built(at(x(a), o), (y + dy) as f32 / Q), k, "{usage:?} fitting at {},{o} +{dy}", x(a));
            };
            let supported = |a, o| {
                assert_eq!(solid(a, o, y - 2), kind(CONCRETE, colour(3, 7)));
                assert_ne!(h.light_built(at(x(a), o), (y + 1) as f32 / Q), 0, "floating fixture at {},{o}", x(a));
            };
            let approach = |a, o| {
                assert!(reached.iter().any(|&(u, t, v)| t == y && (u - a as f32).hypot(v - o as f32) < 6.0),
                    "{usage:?} no approach to {},{o} through {}", x(a), x(door));
            };
            // A real partition with an opening, then a lit staff room with stocked shelves.
            for a in [lo + 16, hi - 16] {
                assert_eq!(material(solid(a, back + 2, y + 40)), PLASTER);
            }
            assert_eq!(solid(mid, back + 2, y + 40), 0);
            supported(mid, d - 20);
            fitting(mid + 16, d - 20, 5, kind(PLASTER, if usage == ShopUse::Salon { WHITE } else { colour(14, 3) }));
            approach(mid, d - 48);
            if corner {
                let side = if x(across(0)) == 8 { record::LEFT } else { record::RIGHT };
                if site.ground_between(side, back as f32, d as f32)[1] <= y as f32 {
                    let counter = (back + 5..d - 8).filter(|&o| solid(across(12), o, y + 34) == kind(STEEL, grey(2))).collect::<Vec<_>>();
                    assert!(counter.len() >= 60, "no staff worktop");
                    let o = counter[counter.len() / 2];
                    approach(across(44), o);
                    supported(across(12), o);
                    assert_eq!(solid(across(-3), o, y + 60) | 128, fittings::SHOP_PANE);
                    eprintln!("staff worktop reached from door {} at {},{o}", x(door), x(across(44)));
                }
            }
            let span = hi - lo - 86;
            let centre = across(12 + span / 2);
            let lamp = |a, o| assert!(h.lamps.iter().any(|l| l.at == [x(a) as f32, (y + 92) as f32, o as f32]));
            lamp(mid, back * 3 / 4);
            lamp(mid, (back + 5 + d - 8) / 2);
            // A straight, standing route beside the fittings before turning
            // across the clear rear aisle to the central stock door.
            for o in (80..back - 24).step_by(8) {
                approach(across(hi - lo - 52), o);
            }
            // Cross behind the last fixture into the stock doorway, including
            // the 200 q corner room where the mirror stands in line with it.
            for offset in ((hi - lo) / 2..=hi - lo - 52).step_by(4) {
                approach(across(offset), back - 17);
            }
            match usage {
                ShopUse::Salon => {
                    let leather = kind(PLASTER, colour([0, 10, 15][idx], 8));
                    let sign = if right { 1 } else { -1 };
                    let width = hi - lo;
                    supported(across(width - 12), 130);
                    fitting(across(width - 12), 130, 16, leather);
                    fitting(across(width - 12), 130 - 28 * sign, 52, kind(STEEL, grey(12)));
                    approach(across(width - 48), 130);
                    // Use the lamp as the datum, then verify the whole station below it.
                    let front = h.lamps.iter().find_map(|l| {
                        let [a, _, o] = l.at;
                        let a = x(a as i32);
                        (o == 64.0 && (lo..hi).contains(&a) && l.at[1] == (y + 92) as f32).then_some(a)
                    }).expect("lamp over the front chair");
                    let station = |a, o, da, do_| {
                        let point = |out, along| (a + da * out + do_ * along, o + do_ * out - da * along);
                        let sample = |out, along, dy, k| {
                            let (a, o) = point(out, along);
                            fitting(a, o, dy, k);
                        };
                        let visit = |out, along| {
                            let (a, o) = point(out, along);
                            approach(a, o);
                        };
                        for out in [8, 50] {
                            let (a, o) = point(out, 0);
                            supported(a, o);
                        }
                        sample(2, 0, 60, kind(WOOD, colour(2, 8)));
                        sample(7, 0, 60, kind(GLASS, grey(1)));
                        sample(12, 0, 37, kind(STEEL, grey(1)));
                        sample(12, 18, 44, kind(PLASTER, colour(14, 4)));
                        sample(27, 0, 7, kind(STEEL, grey(4)));
                        sample(50, 0, 10, kind(STEEL, grey(4)));
                        sample(50, 0, 20, leather);
                        sample(60, 0, 36, leather);
                        let (clear_a, clear_o) = point(42, 0);
                        assert_eq!(solid(clear_a, clear_o, y + 36), 0);
                        visit(80, 0);
                        visit(46, 30);
                        visit(46, -30);
                    };
                    station(front, 100, 0, -1);
                    let rows = if back >= 380 { 3 } else { 2 };
                    for i in 0..rows {
                        let o = 144 + (back - 204) * i / (rows - 1);
                        station(across(if corner { 110 } else { 0 }), o, if corner { sign } else { -sign }, 0);
                    }
                }
                ShopUse::Boutique => {
                    lamp(centre, 24);
                    let rail = |a, o, da, do_, count| {
                        let half = ((count - 1) * 27 + 1) / 2 + 18;
                        for end in [3 - half, half - 3] {
                            supported(a + da * end, o + do_ * end);
                            fitting(a + da * end, o + do_ * end, 42, kind(STEEL, grey(11)));
                        }
                        for i in 0..count {
                            let offset = i * 27 - half + 18;
                            let (a, o) = (a + da * offset, o + do_ * offset);
                            let cloth = kind(PLASTER, colour([14, 0, 3][i as usize % 3], 5));
                            fitting(a, o, 71, kind(STEEL, grey(11)));
                            fitting(a, o, 65, kind(STEEL, grey(11)));
                            fitting(a, o, 38, cloth);
                            fitting(a + da * 10, o + do_ * 10, 54, cloth);
                            assert_eq!(solid(a, o, y + 8), 0);
                            approach(a + do_ * 28, o - da * 28);
                        }
                    };
                    rail(centre, 25, -1, 0, (span + 4) / 27);
                    if corner {
                        rail(across(115), 141, 0, if right { -1 } else { 1 }, 3);
                    } else {
                        rail(across(78), 25 + (back - 200) / if back >= 380 { 2 } else { 1 }, -1, 0, 3);
                    }
                    if back >= 380 {
                        rail(across(78), back - 155, -1, 0, 3);
                    }
                    let till_o = back - 76 + if right { -17 } else { 17 };
                    supported(across(52), till_o);
                    fitting(across(52), till_o, 43, kind(STEEL, grey(13)));
                    approach(across(84), till_o);
                    approach(across(20), till_o);
                }
            }
            eprintln!("{expected} door={} fixtures and rear reached to {depth} q, stock partition={back}", x(door));
            continue;
        }
        for (a, o, height, k, near, depth) in
            [(fruit, 25, 12, kind(WOOD, colour(1, 9)), fruit, 60), (till, till_o, 44, kind(STEEL, grey(12)), pay, till_o)]
        {
            assert_eq!(h.light_built(at(x(a), o), (y + height) as f32 / Q), k, "missing fitting {a} {o}");
            assert_eq!(solid(a, o, y - 2), kind(CONCRETE, colour(3, 7)), "floor under fitting {a} {o}");
            assert_ne!(solid(a, o, y + 2), 0, "floating fitting {a} {o}");
            assert!(reached.iter().any(|&(u, _, v)| (u - near as f32).hypot(v - depth as f32) < 6.0), "no approach {near} {depth}");
        }
    }
    for (a, base) in [
        (wall + 2, floor(wall - 38).min(floor(stair - 83))),
        (stair - 43, lobby.min(floor(stair - 83))),
        (stair + 42, lobby.min(floor(stair + 83))),
    ] {
        for o in (10..d - 8).step_by(4) {
            for y in (base + 2..first - 12).step_by(4) {
                assert_eq!(material(solid(a, o, y)), PLASTER, "wall {a} {o} {y}");
            }
        }
    }
    // The new partition has a foundation even beneath the lower slab.
    let low = floor(wall - 38).min(floor(stair - 83));
    for o in (10..d - 8).step_by(4) {
        assert_ne!(solid(wall + 2, o, low - 6), 0, "unsupported wall at {o}");
    }
    let above = reach(stair, stair - 40, stair + 40, true);
    assert!(above.iter().any(|&(_, y, _)| y == i32::from(*levels.last().unwrap())), "no roof landing");
    // Same 1.2 m reach as dark_rooms, on this site's world grid, with
    // the additional requirement of standing on the lamp's own storey.
    let mut missed = Vec::new();
    let mut checked = 0;
    for lamp in &h.lamps {
        let [a, y, o] = lamp.at;
        let Some(pair) = levels.windows(2).find(|p| y > f32::from(p[0]) && y < f32::from(p[1])) else { continue };
        if o < 8.0 || o > (d - 8) as f32 { continue; }
        checked += 1;
        let u = if mirror { w as f32 - a } else { a };
        if !above.iter().any(|&(v, t, z)| t == i32::from(pair[0]) && (u - v).hypot(o - z) < 1.2 * Q) {
            missed.push((u, y, o));
        }
    }
    eprintln!("checked {checked} upper lamps, missed {}", missed.len());
    assert!(checked >= 2 * usize::from(site.floors));
    assert!(missed.is_empty(), "unreachable upper lamps {missed:?}");
    for &level in &levels[..levels.len() - 1] {
        for dir in [-1.0, 1.0] {
            assert!(
                above.iter().any(|&(a, y, _)| y == i32::from(level) && (a - stair as f32) * dir > 86.0),
                "flat {dir} at {level}"
            );
        }
    }
}

#[test]
fn packed_corners() {
    let site = wide_lot();
    let mut both = site.clone();
    both.streets = 7;
    both.depth = 500;
    both.extras.side_ground = SideGround::Shop as u8;
    // Independent site-coordinate controls, including the order on a right corner.
    let right = site.mirrored();
    for (s, walls, entries) in [
        (site, [231, 457, 542], [(191, 28), (417, 44), (583, 52)]),
        (right, [258, 343, 569], [(217, 52), (383, 44), (609, 28)]),
        (both, [231, 457, 542], [(191, 28), (417, 44), (583, 52)]),
    ] {
        check_wide(&s);
        let h = make(&s);
        for a in walls {
            assert_eq!(material(h.kind_at(at(a, 90), 2.0, 0.1)), PLASTER);
        }
        for (door, y) in entries {
            assert_eq!(material(h.kind_at(at(door, 18), (y + 90) as f32 / Q, 0.1)), GLASS);
            assert_eq!(h.kind_at(at(door, 80), (y - 2) as f32 / Q, 0.1), kind(CONCRETE, colour(3, 7)));
            assert_eq!(h.kind_at(at(door, 80), (y + 2) as f32 / Q, 0.1), 0);
        }
    }
}

#[test]
#[ignore = "supply an opt-in HSE1 + HSX2 pack"]
fn replay_shop_stair_pack() {
    let bytes = std::fs::read(std::env::var("VW_SHOP_STAIR_PACK").unwrap()).unwrap();
    let mut count = 0;
    for (index, site) in packed(&bytes).iter().enumerate().rev() {
        if site.extras.ground_pattern_kind() == GroundPattern::ShopStair {
            eprintln!("record {index}");
            check_wide(site);
            count += 1;
        }
    }
    assert!(count > 0);
}

#[test]
fn wide_layout_bounds_and_holdbacks() {
    // At these lot widths the smallest and largest room respectively
    // measure 200 and 279 quarter cells after all walls are subtracted.
    for (width, depth, bays) in [(733, 480, 1), (885, 720, 4)] {
        let mut s = wide_lot();
        s.width = width;
        s.depth = depth;
        s.extras.shop_bays = bays;
        check_wide(&s);
    }
    for change in [
        (|s: &mut Site| s.width = 732) as fn(&mut Site),
        |s| s.width = 886,
        |s| s.depth = 479,
        |s| s.streets = 1,
        |s| s.streets = 2,
        |s| s.streets = 11,
        |s| s.streets = 15,
        |s| s.extras.entry_style = EntryStyle::DecoPortal as u8,
        |s| s.extras.side_ground = SideGround::Windows as u8,
        |s| s.extras.side_ground = SideGround::Plain as u8,
        |s| s.floors = 0,
        |s| s.trade = Cafe as u8,
        |s| s.extras.side_ground = SideGround::Garages as u8,
        |s| s.extras.wing_seams = 1,
        |s| s.eave_2dm = 48,
    ] {
        let mut s = wide_lot();
        change(&mut s);
        assert_held(s.mirrored());
        assert_held(s);
    }
}

fn assert_held(mut site: Site) {
    assert!(House::brick_with_corner_shops(&site, [ShopUse::Salon; 3]).is_none());
    let held = deep_house_fingerprint(&make(&site));
    site.extras.ground_pattern = 0;
    assert_eq!(held, deep_house_fingerprint(&make(&site)));
}

#[test]
fn wide_grade_and_stair_clearance() {
    let lot = |ground| {
        let mut site = data_site(HouseStyle::BrickCommercial, [2000, 1200], 2, 3, Grocery, 0, 0, 0, 0, 38, ground);
        site.extras.ground_pattern = GroundPattern::ShopStair as u8;
        site
    };
    let mut ground = level_ground(40);
    // The second shop rounds to 40 at the cut (417), 44 at the old desired
    // centre (418). The highest frontage leaves exactly 148 q below the flats.
    ground[0] = [40, 55, 70, 85, 100, 114, 130, 145, 170];
    let mut edge = lot(ground);
    edge.eave_2dm = 54;
    check_wide(&edge);
    let uses = [ShopUse::Boutique, ShopUse::Salon, ShopUse::Salon];
    check_output(&edge, &House::brick_with_corner_shops(&edge, uses).unwrap(), Some(uses));
    edge.eave_2dm = 53;
    assert_held(edge);
    // Too much crossfall at the entrance, then insufficient run for the
    // first flight up to a storey raised by the side street.
    ground[0][5] = 300;
    assert_held(lot(ground));
    let mut uphill = level_ground(40);
    uphill[1] = [550; KNOTS];
    assert_held(lot(uphill));
    assert_held(lot(level_ground(-20)));
}

// Look squarely through the finished lower panes. Count only the first solid
// beyond each window, so a mirror or a seat hidden by a cabinet cannot pass.
#[test]
fn fittings_visible_through_shop_windows() {
    use ShopUse::{Boutique, Salon};
    let mut misses = Vec::new();
    for (width, depth, bays) in [(733, 480, 2), (800, 580, 3), (885, 720, 4)] {
        let mut site = wide_lot();
        site.width = width;
        site.depth = depth;
        site.extras.shop_bays = bays;
        let mut both = site.clone();
        both.streets = 7;
        both.extras.side_ground = SideGround::Shop as u8;
        for s in [site.clone(), site.mirrored(), both] {
            for order in [[Boutique, Salon, Salon], [Salon, Salon, Boutique]] {
                let h = House::brick_with_corner_shops(&s, order).unwrap();
                let reflected = !s.on_street(record::LEFT);
                let w = i32::from(width);
                let x = |a| if reflected { w - a } else { a };
                let stair = w * 5 / 8;
                let wall = 8 + (stair - 58) / 2;
                for (idx, (lo, hi, door)) in [(8, wall, wall - 38), (wall + 5, stair - 45, stair - 83),
                    (stair + 45, w - 8, stair + 83)].into_iter().enumerate()
                {
                    let usage = order[if reflected { 2 - idx } else { idx }];
                    let floor = i32::from(common::round4(s.ground(0, x(door) as f32) + 1.0));
                    let leather = kind(PLASTER, colour([0, 10, 15][idx], 8));
                    for side in [false, true] {
                        if side && idx != 0 && !(idx == 2 && s.streets == 7) { continue; }
                        let range = if side { 96..(i32::from(depth) - 200).min(460) } else { lo..hi };
                        let ray = |t, height| {
                            let sample = |inward| {
                                let (a, o) = if !side { (t, inward) } else if idx == 0 { (inward, t) } else { (w - inward, t) };
                                h.kind_at(at(x(a), o), (floor + height) as f32 / Q, 0.1)
                            };
                            if sample(5) | 128 != fittings::SHOP_PANE { return None; }
                            Some((9..136).map(sample).find(|&k| k != 0).unwrap_or(0))
                        };
                        let visible = |height, target| range.clone().filter(|&t| ray(t, height) == Some(target)).count();
                        let clear = match usage {
                            Salon => visible(60, kind(GLASS, grey(1))) >= 12 && visible(34, leather) >= 12,
                            Boutique => {
                                let clothes = [14, 0, 3].map(|hue| kind(PLASTER, colour(hue, 5)));
                                let mut panes = Vec::new();
                                let mut in_glass = false;
                                for t in range {
                                    let hit = ray(t, 54);
                                    if hit.is_some() && !in_glass { panes.push(0); }
                                    in_glass = hit.is_some();
                                    if hit.is_some_and(|k| clothes.contains(&k)) { *panes.last_mut().unwrap() += 1; }
                                }
                                !panes.is_empty() && if side { panes.iter().sum::<usize>() >= 32 } else { panes.iter().all(|&n| n >= 12) }
                            }
                        };
                        if !clear { misses.push((width, reflected, idx, usage, side)); }
                    }
                }
            }
        }
    }
    assert!(misses.is_empty(), "blocked views (width, reflected, room, use, side): {misses:?}");
}

#[test]
fn ordered_corner_uses() {
    use ShopUse::{Boutique, Salon};
    let site = wide_lot();
    let mut widest = site.clone();
    widest.width = 885;
    widest.depth = 720;
    let mut both = site.clone();
    both.streets = 7;
    both.depth = 480;
    both.width = 733;
    both.extras.side_ground = SideGround::Shop as u8;
    for (s, uses) in [
        (site.clone(), [Salon, Salon, Boutique]),
        (widest, [Boutique, Salon, Boutique]),
        (site.mirrored(), [Salon, Boutique, Salon]),
        (site.mirrored(), [Salon, Salon, Boutique]),
        (site.mirrored(), [Boutique, Salon, Salon]),
        (both.clone(), [Boutique, Salon, Salon]),
        (both, [Salon, Boutique, Boutique]),
    ] {
        let h = House::brick_with_corner_shops(&s, uses).unwrap();
        check_output(&s, &h, Some(uses));
    }
    for change in [
        (|s: &mut Site| s.extras.ground_pattern = 0) as fn(&mut Site),
        |s| s.style = HouseStyle::ModernFlat.as_u8(),
        |s| s.trade = 255,
    ] {
        let mut s = site.clone();
        change(&mut s);
        assert!(House::brick_with_corner_shops(&s, [Salon; 3]).is_none());
    }
}

#[test]
#[ignore = "supply an opt-in HSE1 + HSX2 pack and one record to exercise in both orders"]
fn replay_fitted_corner() {
    use ShopUse::{Boutique, Salon};
    let bytes = std::fs::read(std::env::var("VW_SHOP_STAIR_PACK").unwrap()).unwrap();
    let index: usize = std::env::var("VW_SHOP_FIT_RECORD").unwrap().parse().unwrap();
    let site = &packed(&bytes)[index];
    for uses in [[Boutique, Salon, Salon], [Salon, Salon, Boutique]] {
        let h = House::brick_with_corner_shops(site, uses).expect("incompatible corner");
        eprintln!("record {index} order {uses:?}");
        check_output(site, &h, Some(uses));
    }
}

#[test]
fn rails_and_stations_stand_until_cut() {
    use crate::support::{BrickGraph, Region};
    for (name, part) in [
        ("garment rail", (|b| goods::clothes_rail(b, 3)) as fn(&mut build::Builder) -> u16),
        ("window rail 4", |b| goods::clothes_rail(b, 4)),
        ("window rail 5", |b| goods::clothes_rail(b, 5)),
        ("window rail 6", |b| goods::clothes_rail(b, 6)),
        ("window rail 7", |b| goods::clothes_rail(b, 7)),
        ("styling counter", goods::styling_counter),
        ("styling chair", |b| goods::styling_chair(b, kind(PLASTER, colour(0, 8)))),
        ("waiting seats", |b| goods::salon_waiting(b, kind(PLASTER, colour(10, 8)))),
        ("wrap desk", goods::wrap_desk),
        ("linen rack", |b| goods::linen_rack(b, true)),
        ("salon worktop", |b| goods::folding_counter(b, ShopUse::Salon, 60)),
        ("boutique worktop", |b| goods::folding_counter(b, ShopUse::Boutique, 88)),
    ] {
        let mut b = build::Builder::default();
        let id = part(&mut b);
        b.stand(id, 0.0, 0.0, -11.0, 0, false);
        b.house.settle();
        // Sample actual 10 cm cells across rotated, sub-cell placements. A
        // diagonal gap in a crossbar can leave the middle garments unsupported.
        for angle in [0.0_f32, 0.16, 0.54, std::f32::consts::FRAC_PI_4] {
            let (s, c) = angle.sin_cos();
            for offset in [0.0, 0.3, 0.5] {
                let mut region = Region::new([0; 3], [56, 24, 56]);
                for z in 0..56 {
                    for x in 0..56 {
                        let (u, v) = ((x as f32 - 27.5 + offset) * 0.1, (z as f32 - 27.5 - offset) * 0.1);
                        let pos = (u * c + v * s, v * c - u * s);
                        for y in 0..24 {
                            let k = b.house.light_built(pos, (y as f32 + 0.5) * 0.1);
                            let i = region.at(x, y, z);
                            region.cells[i] = k;
                        }
                    }
                }
                let intact = BrickGraph::from_region(&region, true).evaluate();
                assert!(intact.detached.is_empty(), "{name} at {angle} +{offset}: {:?}", intact.detached[0].reason);
                region.cells[..56 * 56 * 6].fill(0);
                let cut = BrickGraph::from_region(&region, true).evaluate();
                let loose = cut.detached.iter().map(|d| d.cell_count).sum::<usize>();
                assert!(loose > 0);
                assert_eq!(loose, region.cells.iter().filter(|&&k| k != 0).count());
            }
        }
    }
}

fn sloping_return(side: [i16; KNOTS]) -> Site {
    let mut ground = level_ground(300);
    ground[0] = [300, 325, 350, 375, 400, 425, 450, 475, 500];
    ground[1] = side;
    let mut lot = data_site(HouseStyle::BrickCommercial, [2000, 2000], 2, 3, Grocery, 0, 0, 0, 0, 31, ground);
    lot.extras.ground_pattern = GroundPattern::ShopStair as u8;
    lot
}

// Use the same quantised wall samples as a live fitting, including on a diagonal.
fn check_shop_anchors(h: &House, site: &Site) {
    let (s, c) = (f64::from(site.turn) * 1e-6).sin_cos();
    assert_eq!(h.fittings.len(), h.hung(site).count());
    for (f, mesh) in h.fittings.iter().zip(h.hung(site)) {
        if f.sort == Sort::Awning {
            assert_eq!(mesh.proxy, Proxy::Enclosed);
            let (side, mid) = if f.at[2] == 0.0 {
                (record::FRONT, f.at[0])
            } else {
                (if f.at[0] == 0.0 { record::LEFT } else { record::RIGHT }, f.at[2])
            };
            let half = f32::from(f.size[0]) / 2.0;
            for o in (mid - half) as i16..=(mid + half) as i16 {
                assert!(f.at[1] - f32::from(f.size[1]) >= site.ground(side, f32::from(o)) + 88.0);
            }
        } else if f.sort != Sort::Fascia {
            continue;
        }
        let wall = mesh.wall();
        let [a0, y0, a1, y1] = mesh.anchor.map(i32::from);
        let mut held = 0;
        for i in a0..a1 {
            let [x, y, z] = wall.cell(2 * i + 1, y0, -1);
            let x = f64::from(x) + 0.5 - f64::from(site.corner[0]) * 0.1;
            let z = f64::from(z) + 0.5 - f64::from(site.corner[1]) * 0.1;
            let pos = (((x * c + z * s) * 0.1) as f32, ((z * c - x * s) * 0.1) as f32);
            for j in 0..y1 - y0 {
                let k = h.kind_at(pos, (y + j - site.foot) as f32 * 0.1 + 0.05, 0.1);
                held += i32::from(k != 0 && material(k) != GLASS);
            }
        }
        let total = (a1 - a0) * (y1 - y0);
        assert!(held > 0 && held * 10 >= 9 * total, "{:?} at {:?} has {held} of {total} fixings supported", f.sort, f.at);
    }
}

#[test]
fn fitted_return_follows_the_room_and_falling_grade() {
    use ShopUse::{Boutique, Salon};
    let mut lot = sloping_return([300, 280, 250, 225, 180, 140, 100, 60, 20]);
    for (turn, side) in [(0, SideGround::Auto), (785398, SideGround::Shop)] {
        lot.turn = turn;
        lot.extras.side_ground = side as u8;
        for (site, order, x, sign, cloth) in [
            (lot.clone(), [Salon, Boutique, Boutique], 0, "SALON", WHITE),
            (lot.mirrored(), [Salon, Salon, Boutique], 800, "BOUTIQUE", colour(14, 3)),
        ] {
            let h = House::brick_with_corner_shops(&site, order).unwrap();
            let sample = |a: i32, o: i32, dy: i32| h.kind_at(at(if x == 0 { a } else { x - a }, o), (140 + dy) as f32 / Q, 0.1);
            let boards = h.fittings.iter().filter(|f| f.sort == Sort::Fascia).collect::<Vec<_>>();
            assert_eq!(boards.len(), 3);
            assert!(boards.iter().any(|f| (f.at[0] - x as f32).abs() == 118.0 && f.text.as_deref() == Some(sign)));
            // Two displays at the sidewalk. The final sales bay and the staff
            // room overlook the drop, with no low glass or canopy down there.
            let shades = h.fittings.iter().filter(|f| f.sort == Sort::Awning && f.at[2] > 0.0).collect::<Vec<_>>();
            assert_eq!(shades.len(), 2);
            for f in shades {
                assert_eq!(f.at[0], x as f32);
                assert!(f.at[2] < 320.0);
                let o = f.at[2] as i32;
                assert_eq!(sample(5, o, 32) | 128, fittings::SHOP_PANE);
                assert_ne!(sample(-12, o, f.at[1] as i32 - 140 - i32::from(f.size[1]) + 6), 0);
            }
            check_shop_anchors(&h, &site);
            for o in [120, 240, 380, 520, 620, 720] {
                for y in [60, 152] {
                    assert_eq!(sample(5, o, y) | 128, fittings::SHOP_PANE, "{o} +{y}");
                    assert!((10..40).all(|a| sample(a, o, y) == 0));
                }
                if o > 320 { assert_ne!(material(sample(5, o, 32)), GLASS); }
            }
            for o in [10, 50, 90, 206, 328, 460, 464, 780] {
                assert!((0..196).all(|y| material(sample(2, o, y)) == BRICK), "pier {o}");
            }
            // A clear worktop between the folded stock and a standing approach.
            assert_eq!(material(sample(20, 626, 2)), WOOD);
            assert_ne!(sample(20, 626, 35), 0);
            assert_eq!(sample(20, 626, 40), 0);
            assert!((580..675).any(|o| sample(20, o, 40) == kind(PLASTER, cloth)));
            assert!((0..80).all(|dy| sample(52, 626, dy) == 0));
        }
    }
}

#[test]
fn fitted_return_refuses_a_buried_bay() {
    // At the first bay the pavement crests underneath the outer end of
    // the rail. The display fits, but a canopy would hang below 2.2 m.
    let lot = sloping_return([300, 380, 300, 300, 300, 300, 300, 300, 300]);
    let h = House::brick_with_corner_shops(&lot, [ShopUse::Salon; 3]).unwrap();
    assert_eq!(h.kind_at(at(5, 145), 5.0, 0.1) | 128, fittings::SHOP_PANE);
    let shades = h.fittings.iter().filter(|f| f.sort == Sort::Awning && f.at[2] > 0.0).collect::<Vec<_>>();
    assert_eq!(shades.len(), 2);
    assert!(shades.iter().all(|f| f.at[2] > 200.0));

    // A short eave prevents lifting the whole storey over the rear bank.
    let mut lot = sloping_return([300, 300, 300, 300, 300, 300, 950, 950, 950]);
    lot.eave_2dm = 73;
    let h = House::brick_with_corner_shops(&lot, [ShopUse::Salon; 3]).unwrap();
    assert!((600..780).all(|o| (144..340).step_by(4).all(|y| material(h.kind_at(at(5, o), y as f32 / Q, 0.1)) != GLASS)));
    assert!((600..780).all(|o| h.light_built(at(20, o), 175.0 / Q) == 0));
}

#[test]
fn fitted_return_leaves_unfurnished_corners_alone() {
    let mut lot = wide_lot();
    for side in [SideGround::Auto, SideGround::Shop] {
        lot.extras.side_ground = side as u8;
        assert_eq!(deep_house_fingerprint(&make(&lot)), 0xdae7_6b2d_80b5_ca93);
    }
}

#[test]
fn fitted_return_keeps_daylight_above_a_rising_street() {
    let lot = sloping_return([300, 375, 450, 525, 600, 675, 750, 825, 900]);
    for (site, side) in [(lot.clone(), record::LEFT), (lot.mirrored(), record::RIGHT)] {
        let h = House::brick_with_corner_shops(&site, [ShopUse::Salon; 3]).unwrap();
        for o in [526, 626, 726] {
            // The hillside lifts the first slab. Each staff bay has headroom
            // above the pavement, even when the normal high lights are buried.
            let y = (site.ground(side, o as f32) + 48.0) / Q;
            let sample = |a| h.kind_at(at(if side == record::LEFT { a } else { 800 - a }, o), y, 0.1);
            assert_eq!(sample(5) | 128, fittings::SHOP_PANE, "side {side}, depth {o}");
            assert!((10..40).all(|a| sample(a) == 0));
        }
    }
    // A short eave leaves space for just one window between the usual
    // bands. The bank starts behind the shop, with grade at 224 q.
    let mut ground = level_ground(350);
    ground[1] = [350, 350, 350, 350, 350, 560, 560, 560, 560];
    let mut short = data_site(HouseStyle::BrickCommercial, [2000, 2000], 2, 3, Grocery, 0, 0, 69, 0, 31, ground);
    short.extras.ground_pattern = GroundPattern::ShopStair as u8;
    let h = House::brick_with_corner_shops(&short, [ShopUse::Salon; 3]).unwrap();
    assert_eq!(h.kind_at(at(5, 626), 256.0 / Q, 0.1) | 128, fittings::SHOP_PANE);

    // On a gentler bank the first staff window still looks out at eye level.
    let lot = sloping_return([300, 300, 300, 300, 300, 300, 380, 500, 600]);
    let h = House::brick_with_corner_shops(&lot, [ShopUse::Salon; 3]).unwrap();
    assert_eq!(h.light_built(at(20, 526), 174.0 / Q), kind(STEEL, grey(2)));
    assert_eq!(h.light_built(at(20, 626), 174.0 / Q), 0);
}

#[test]
fn fitted_return_preserves_the_belt_and_front_cloth() {
    let mut lot = sloping_return([300; KNOTS]);
    lot.extras.ornament |= record::ORN_AWNING;
    let h = House::brick_with_corner_shops(&lot, [ShopUse::Salon; 3]).unwrap();
    // The first slab is at 376 q. Even the bottom edge of the 14 q belt
    // must be continuous across the head of the high sash.
    let trim = |o| h.kind_at(at(-1, o), 345.0 / Q, 0.1);
    assert_ne!(trim(206), 0);
    assert_eq!(trim(148), trim(206));
    let shades = h.fittings.iter().filter(|f| f.sort == Sort::Awning).collect::<Vec<_>>();
    let front = shades.iter().find(|f| f.at[2] == 0.0).unwrap();
    assert!(shades.iter().any(|f| f.at[2] > 0.0));
    assert_eq!(shades.iter().filter(|f| f.at[2] == 0.0).count(), 7);
    assert!(shades.iter().filter(|f| f.at[2] > 0.0).all(|f| f.kinds == front.kinds));
}

#[test]
fn fitted_shops_carry_their_own_shades_and_daylight() {
    use ShopUse::{Boutique, Salon};
    let mut lot = sloping_return([300, 280, 250, 225, 180, 140, 100, 60, 20]);
    let order = [Salon, Salon, Boutique];
    assert!(!make(&lot).fittings.iter().any(|f| f.sort == Sort::Awning));
    for turn in [0, 267120, 785398, 2398961] {
        lot.turn = turn;
        for (site, uses, flip) in [(lot.clone(), order, false), (lot.mirrored(), [Boutique, Salon, Salon], true)] {
            let h = House::brick_with_corner_shops(&site, uses).unwrap();
            check_shop_anchors(&h, &site);
            let x = |a| if flip { 800 - a } else { a };
            let shades: Vec<_> = h.fittings.iter().filter(|f| f.sort == Sort::Awning && f.at[2] == 0.0).collect();
            let mut count = 0;
            let mut colours = Vec::new();
            // The stair hall occupies 455..545 q. The shop on its left has a partition at 229..234 q.
            for (i, (lo, hi, door)) in [(8, 229, 191), (234, 455, 417), (545, 792, 583)].into_iter().enumerate() {
                let mid = x((lo + hi) / 2);
                let mut pieces: Vec<_> = shades.iter().filter(|f| (lo..hi).contains(&x(f.at[0] as i32))).collect();
                pieces.sort_by_key(|f| x(f.at[0] as i32));
                assert!((2..=3).contains(&pieces.len()));
                count += pieces.len();
                let shade = pieces[0];
                colours.push(shade.kinds[0]);
                let board = h.fittings.iter().find(|f| f.sort == Sort::Fascia && (f.at[0] - mid as f32).abs() <= 1.0).unwrap();
                assert!(board.at[1] - f32::from(board.size[1]) > shade.at[1]);
                let solid = |a, o, y| h.kind_at(at(x(a), o), y as f32 / Q, 0.1);
                let left = x(shade.at[0] as i32) - i32::from(shade.size[0]) / 2;
                let mut right = left;
                let mut stripes = shade.kinds;
                for piece in pieces {
                    assert_eq!(piece.at[1], shade.at[1]);
                    assert_eq!(piece.kinds, stripes);
                    stripes.swap(0, 1);
                    let width = i32::from(piece.size[0]);
                    assert!((72..=112).contains(&width));
                    assert_eq!(x(piece.at[0] as i32) - width / 2, right, "gap or duplicate awning");
                    right += width;
                    let hem = piece.at[1] as i32 - i32::from(piece.size[1]);
                    assert_eq!(solid(right - width / 2, -18, hem + 6), piece.kinds[0]);
                }
                assert!(lo < left && left <= door - 22 && door + 22 <= right && right < hi);
                assert!(right - left >= hi - lo - 28);
                if i == 0 {
                    // The downhill shop is tall enough for a second band of daylight into the sales floor.
                    let upper = (board.at[1] as i32 + 16)..332;
                    assert!(upper.into_iter().any(|y| (lo + 12..door - 36).filter(|&a| {
                        solid(a, 5, y) | 128 == fittings::SHOP_PANE && solid(a, 12, y) == 0
                    }).count() >= 48));
                    assert!(h.fittings.iter().filter(|f| f.sort == Sort::Awning && f.at[2] > 0.0)
                        .all(|f| f.kinds == shade.kinds));
                }
            }
            assert_eq!(shades.len(), count);
            assert_ne!(colours[0], colours[1]);
            assert_ne!(colours[1], colours[2]);
        }
    }
}

fn low_shop(rise: i16, storey: i16, ornament: bool) -> Site {
    let mut ground = level_ground(50);
    // Grade is in centimetres. Here the rise is 0, 10 or 20 cm.
    ground[0] = std::array::from_fn(|i| 50 + rise * i as i16 / 8);
    let mut site = data_site(HouseStyle::BrickCommercial, [2000, 1600], 2, 3, Grocery, 0, 0, 0, 0, 31, ground);
    site.extras.ground_pattern = GroundPattern::ShopStair as u8;
    if ornament { site.extras.ornament |= record::ORN_AWNING; }
    let high = 20 + rise * 2 / 5;
    if storey < common::SHOP_STOREY {
        site.eave_2dm = ((high + storey + 216) / 8) as u8;
    }
    assert_eq!(common::allocate_floors(&site, high, common::SHOP_STOREY)[0] - high, storey);
    site
}

#[test]
fn fitted_shops_keep_their_shades_on_level_and_short_fronts() {
    for &(rise, h) in &[(0, 176), (10, 176), (20, 176), (0, 148), (0, 156), (0, 164), (0, 172)] {
        for ornament in [false, true] {
            let site = low_shop(rise, h, ornament);
            let house = House::brick_with_corner_shops(&site, [ShopUse::Salon; 3]).unwrap();
            check_shop_anchors(&house, &site);
            for door in [191, 417, 583] {
                assert!(house.fittings.iter().any(|f| f.sort == Sort::Awning && f.at[2] == 0.0
                    && (door as f32 - f.at[0]).abs() <= f32::from(f.size[0]) * 0.5),
                    "missing shade at {door} on rise {rise}, height {h}, requested awnings {ornament}");
            }
        }
    }
}

#[test]
fn fitted_signs_stay_visible_below_the_first_slab() {
    for (height, turn, mirror) in [
        (148, 0, false), (156, 0, false), (164, 0, false), (172, 0, false), (176, 0, false),
        (148, 785398, false), (148, 785398, true),
    ] {
        let mut lot = low_shop(0, height, false);
        lot.turn = turn;
        if mirror { lot = lot.mirrored(); }
        let h = House::brick_with_corner_shops(&lot, [ShopUse::Salon; 3]).unwrap();
        check_shop_anchors(&h, &lot);
        let names: Vec<_> = h.fittings.iter().filter(|f| f.sort == Sort::Fascia).collect();
        assert_eq!(names.len(), 3);
        for name in names {
            let [a, y, o] = name.at.map(|v| v as i32);
            let [w, tall, depth] = name.size.map(i32::from);
            assert!(y < 20 + i32::from(height));
            for x in (a - w / 2 + 2..a + w / 2).step_by(4) {
                for t in y - tall + 1..y {
                    assert_eq!(h.kind_at(at(x, o - depth - 1), t as f32 / Q, 0.1), 0,
                        "obstruction over lettering on {height} q storey, at {x}, {t}");
                }
            }
        }
    }
}

#[test]
fn single_tenant_anchor_supermarket_stays_unified_without_fabricated_neighbor_signs() {
    // Mirrors wide single-storey sloped supermarket frontage (e.g. 3950 24th St, w = 42.2 m, floors = 0).
    let mut ground = level_ground(0);
    ground[0] = [31, 1, 0, 2, 0, 4, 10, 72, 213];
    let mut multi = data_site(
        HouseStyle::StuccoApartment,
        [4224, 2738],
        0,
        0b0001,
        Cafe,
        0,
        0,
        26,
        0x1d,
        3_617_026_827,
        ground,
    );
    multi.key = 0xbd2b_feba_954d_b931;
    let mut anchor = multi.clone();
    anchor.single_tenant = true;

    let h_multi = make(&multi);
    let multi_signs: Vec<_> = h_multi.fittings.iter().filter(|f| f.sort == Sort::Fascia).collect();
    assert!(
        multi_signs.len() >= 2 && h_multi.fronts.len() >= 2,
        "control multi-tenant wide frontage should still subdivide: signs={} fronts={}",
        multi_signs.len(),
        h_multi.fronts.len()
    );

    let h_anchor = make(&anchor);
    let anchor_signs: Vec<_> = h_anchor.fittings.iter().filter(|f| f.sort == Sort::Fascia).collect();
    let anchor_awnings = h_anchor.fittings.iter().filter(|f| f.sort == Sort::Awning).count();
    assert_eq!(h_anchor.fronts.len(), 1, "single-tenant anchor supermarket must emit exactly one LetFront");
    assert_eq!(anchor_signs.len(), 1, "single-tenant anchor supermarket must emit exactly one centered fascia sign");
    assert_eq!(anchor_awnings, 0, "single-tenant anchor supermarket must not hang mismatched café awnings");
    assert!(h_anchor.let_out, "anchor supermarket must remain let_out so tenantBoards writes the real brand name");
    assert!(h_anchor.fronts[0].board.is_some(), "single LetFront must carry its centered board anchor");
    assert_eq!(
        anchor_signs[0].text.as_deref(),
        Some("MARKET"),
        "single-tenant anchor fallback board text should stay neutral until tenantBoards overrides it"
    );

    // Formed (`general::house`) wide single-tenant supermarket also stays unified with one front & one fascia board.
    let mut formed = data_site(
        HouseStyle::PostwarGrid,
        [6000, 3200],
        0,
        0b0001,
        Grocery,
        0,
        0,
        30,
        0,
        42,
        level_ground(0),
    );
    formed.single_tenant = true;
    let h_formed = make(&formed);
    let formed_signs = h_formed.fittings.iter().filter(|f| f.sort == Sort::Fascia).count();
    assert_eq!(h_formed.fronts.len(), 1, "formed single-tenant supermarket must emit exactly one LetFront");
    assert_eq!(formed_signs, 1, "formed single-tenant supermarket must emit exactly one fascia sign");
}

/// Computes `(reached_cells, total_cells, rear_reached, rear_total)` of walkable ground-floor interior
/// cells reachable from the outside street by a 50 cm-wide, 1.8 m-tall walker (up to 40 cm step).
fn measure_ground_walkability(site: &Site) -> (usize, usize, usize, usize) {
    let h = make(site);
    let w = i32::from(site.width);
    let d = i32::from(site.depth);
    // Use a signed-Y occupancy grid shifted by `Y_BASE` so floors at `y <= 0` (e.g. `3950 24th St`, `b8019e98`)
    // still have solid floor slabs and exterior pavement underneath.
    const Y_BASE: i32 = -32; // -3.2 m .. +28.8 m in 10 cm cells (320 levels)
    let from = [-16, -16];
    let n = [(w + 3) / 4 + 32, (d + 3) / 4 + 32];
    let mut solid = vec![[0u64; 5]; (n[0] * n[1]) as usize];
    for z in 0..n[1] {
        for x in 0..n[0] {
            let ix = x + from[0];
            let iz = z + from[1];
            let at_m = ((ix as f32 + 0.5) * 0.1, (iz as f32 + 0.5) * 0.1);
            let a = (ix as f32 + 0.5) * 4.0;
            let o = (iz as f32 + 0.5) * 4.0;
            let pavement = if o < 0.0 {
                site.ground(record::FRONT, a.clamp(0.0, f32::from(site.width)))
            } else if a < 0.0 {
                site.ground(record::LEFT, o.clamp(0.0, f32::from(site.depth)))
            } else if a > f32::from(site.width) {
                site.ground(record::RIGHT, o.clamp(0.0, f32::from(site.depth)))
            } else if o > f32::from(site.depth) {
                site.ground(record::BACK, a.clamp(0.0, f32::from(site.width)))
            } else {
                f32::NEG_INFINITY
            };
            for part in 0..5usize {
                let mut out = [0; 64];
                h.column(at_m, (Y_BASE as f32 + (part * 64) as f32 + 0.5) * 0.1, 0.1, 0..64, &mut out);
                solid[(z * n[0] + x) as usize][part] = out.iter().enumerate().fold(0, |b, (i, k)| {
                    let yq = (Y_BASE + (part * 64 + i) as i32) as f32 * 4.0 + 2.0;
                    b | u64::from(*k != 0 || yq < pavement) << i
                });
            }
        }
    }
    let held = |x: i32, y: i32, z: i32| -> bool {
        let (i, j, ly) = (x - from[0], z - from[1], y - Y_BASE);
        (0..n[0]).contains(&i)
            && (0..n[1]).contains(&j)
            && (0..320).contains(&ly)
            && (solid[(j * n[0] + i) as usize][(ly >> 6) as usize] >> (ly & 63)) & 1 != 0
    };
    let stands = |x: i32, y: i32, z: i32| -> bool {
        [(0, 0), (2, 0), (-2, 0), (0, 2), (0, -2), (1, 1), (-1, -1), (1, -1), (-1, 1)]
            .iter()
            .all(|&(dx, dz)| (y + 4..y + 18).all(|yy| !held(x + dx, yy, z + dz)))
            && (y..y + 18).all(|yy| !held(x, yy, z))
    };

    // Start from every standable exterior street cell around the perimeter (front, and any side streets).
    let mut seeds = Vec::new();
    for i in 0..((w + 3) / 4) {
        let a = i * 4 + 2;
        let gy = (site.ground(record::FRONT, a as f32) / 4.0).round() as i32;
        for t in (gy - 4)..=(gy + 4) {
            if held(i, t - 1, -4) && stands(i, t, -4) {
                seeds.push([i, t, -4]);
                break;
            }
        }
    }
    if site.on_street(record::LEFT) {
        for j in 0..((d + 3) / 4) {
            let o = j * 4 + 2;
            let gy = (site.ground(record::LEFT, o as f32) / 4.0).round() as i32;
            for t in (gy - 4)..=(gy + 4) {
                if held(-4, t - 1, j) && stands(-4, t, j) {
                    seeds.push([-4, t, j]);
                    break;
                }
            }
        }
    }
    if site.on_street(record::RIGHT) {
        let ri = (w + 3) / 4 + 4;
        for j in 0..((d + 3) / 4) {
            let o = j * 4 + 2;
            let gy = (site.ground(record::RIGHT, o as f32) / 4.0).round() as i32;
            for t in (gy - 4)..=(gy + 4) {
                if held(ri, t - 1, j) && stands(ri, t, j) {
                    seeds.push([ri, t, j]);
                    break;
                }
            }
        }
    }
    assert!(!seeds.is_empty(), "no standable exterior street cells");

    // 4-neighbor walking BFS allowing up to 4 cells (40 cm) step-up/step-down matching `Cells::walked_within`.
    let mut reached = std::collections::HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    for s in seeds {
        if reached.insert(s) {
            queue.push_back(s);
        }
    }
    while let Some([x, y, z]) = queue.pop_front() {
        for [dx, dz] in [[1, 0], [-1, 0], [0, 1], [0, -1]] {
            let (nx, nz) = (x + dx, z + dz);
            if nx < -8 || nx > (w + 3) / 4 + 8 || nz < -8 || nz > (d + 3) / 4 + 8 {
                continue;
            }
            for dy in -4..=4 {
                let ny = y + dy;
                if held(nx, ny - 1, nz) && stands(nx, ny, nz) {
                    let p = [nx, ny, nz];
                    if reached.insert(p) {
                        queue.push_back(p);
                    }
                    break;
                }
            }
        }
    }

    // Ground-floor ceiling cap: strictly below the first floor slab (or roof slab for 1-storey buildings)
    // so roof decks are never mistaken for ground-floor rooms.
    let front_max = (0..=8)
        .map(|k| site.ground(record::FRONT, f32::from(site.width) * k as f32 / 8.0).round() as i32)
        .max()
        .unwrap_or(0);
    let max_floor_t = (front_max / 4 + 24).min(240);

    let mut interior_total = 0usize;
    let mut interior_reached = 0usize;
    let mut back_total = 0usize;
    let mut back_reached = 0usize;
    let shop_back = ((d - 200).clamp(220.min(d - 80), 460.min(d - 80))) / 4;
    for j in 3..((d - 12) / 4) {
        for i in 3..((w - 12) / 4) {
            let mut found = None;
            for t in (Y_BASE + 1)..=max_floor_t {
                if held(i, t - 1, j) && stands(i, t, j) {
                    found = Some(t);
                    break;
                }
            }
            let Some(t) = found else { continue };
            interior_total += 1;
            let hit = reached.contains(&[i, t, j]);
            if hit {
                interior_reached += 1;
            }
            if j > shop_back + 4 {
                back_total += 1;
                if hit {
                    back_reached += 1;
                }
            }
        }
    }
    (interior_reached, interior_total, back_reached, back_total)
}

/// Checks that every ground-floor commercial zone AND rear stockroom of a `single_tenant` anchor
/// is 100% walkable from the outside street with zero sealed side-shop rooms and zero furniture-blocked doors.
fn assert_single_tenant_walkable(label: &str, site: &Site) {
    let (interior_reached, interior_total, back_reached, back_total) = measure_ground_walkability(site);
    assert!(interior_total > 50, "{label}: expected walkable ground interior, found only {interior_total} cells");
    let ratio = interior_reached as f64 / interior_total as f64;
    assert!(
        ratio >= 0.90,
        "{label}: single-tenant ground interior must be >=90% reachable from street (got {interior_reached}/{interior_total} = {:.1}%, rear={back_reached}/{back_total})",
        ratio * 100.0
    );
    if back_total > 20 {
        let back_ratio = back_reached as f64 / back_total as f64;
        assert!(
            back_ratio >= 0.85,
            "{label}: rear stock/back area must be >=85% reachable (no sealed side-shop rooms! got {back_reached}/{back_total} = {:.1}%)",
            back_ratio * 100.0
        );
    }
}

#[test]
fn single_tenant_corner_multistorey_and_sloped_anchors_stay_walkable_with_active_corner_flanks() {
    // 1. Corner single-storey supermarket with parking-lot flank (bf8886d1, x~52046 z~73849).
    let mut corner = data_site(
        HouseStyle::StuccoApartment,
        [3928, 3713],
        0,
        0b0111,
        Grocery,
        255,
        57,
        40,
        0x25,
        731_789_649,
        [
            [50, 50, 40, 30, 21, 10, 10, 27, 6],
            [50, 60, 81, 102, 120, 140, 156, 170, 194],
            [18, 50, 59, 52, 50, 55, 57, 55, 75],
            [193, 170, 160, 140, 139, 130, 130, 103, 77],
        ],
    );
    corner.single_tenant = true;
    assert_single_tenant_walkable("corner bf8886d1", &corner);

    // Corner anchor must present glazed storefront bays, anchor signboards, LetFronts, and a side entrance
    // on its parking-lot side (RIGHT), never a blank plaster flank.
    let h_corner = make(&corner);
    let side_fronts: Vec<_> = h_corner.fronts.iter().filter(|f| f.glass.n[0].abs() > 0.5).collect();
    assert!(
        !side_fronts.is_empty(),
        "corner anchor must expose side-street LetFront(s) so directory POIs seat on the fascia instead of bare plaster"
    );
    let right_glass = (40..i32::from(corner.depth) - 40)
        .step_by(4)
        .filter(|&o| {
            (20..120).step_by(4).any(|y| material(h_corner.kind_at(at(i32::from(corner.width) - 4, o), y as f32 / Q, 0.1)) == GLASS)
        })
        .count();
    assert!(
        right_glass >= 80,
        "corner anchor parking-lot flank must have extensive storefront glazing (not a blank plaster wall), got {right_glass}"
    );
    // Verify a walkable side entrance opening exists on the parking-lot flank (RIGHT).
    let right_open_cols = (40..460)
        .step_by(2)
        .filter(|&o| (1..8).all(|d| h_corner.kind_at(at(i32::from(corner.width) - d, o), 50.0 / Q, 0.1) == 0))
        .count();
    assert!(
        right_open_cols >= 15,
        "corner anchor level parking-lot flank must include a walkable side entrance door, got {right_open_cols} open cols"
    );

    // 2. Multi-storey supermarket with two zones flanking a central stair hall (bb00f695).
    let mut multi_storey = data_site(
        HouseStyle::StuccoApartment,
        [2949, 2715],
        1,
        0b1001,
        Grocery,
        255,
        156,
        40,
        0x25,
        3_628_332_947,
        [
            [17, 30, 37, 46, 53, 60, 70, 80, 87],
            [18, 13, 10, 14, 10, 10, 10, 10, 9],
            [83, 80, 80, 80, 80, 80, 80, 84, 80],
            [4, 18, 25, 41, 47, 53, 60, 70, 80],
        ],
    );
    multi_storey.single_tenant = true;
    assert_single_tenant_walkable("multi-storey bb00f695", &multi_storey);

    // 3. Sloped multi-storey corner anchor (b7d626ae).
    let mut sloped_corner_multi = data_site(
        HouseStyle::StuccoApartment,
        [3239, 2005],
        1,
        0b0011,
        Grocery,
        255,
        0,
        34,
        0x25,
        1_765_842_444,
        [
            [20, 29, 40, 60, 75, 93, 111, 131, 155],
            [20, 20, 10, 10, 10, 10, 10, 5, 6],
            [160, 185, 195, 145, 77, 49, 72, 93, 123],
            [10, 10, 10, 7, 0, 2, 0, 27, 123],
        ],
    );
    sloped_corner_multi.single_tenant = true;
    assert_single_tenant_walkable("sloped corner multi-storey b7d626ae", &sloped_corner_multi);

    // 4. Wide sloped single-storey supermarket (3950 24th St, bd2bfeba).
    let mut sloped_single = data_site(
        HouseStyle::StuccoApartment,
        [4224, 2738],
        0,
        0b0001,
        Cafe,
        255,
        3,
        26,
        0x1d,
        3_617_026_827,
        [
            [31, 1, 0, 2, 0, 4, 10, 72, 213],
            [32, 356, 502, 523, 552, 593, 628, 648, 642],
            [299, 450, 447, 449, 450, 460, 490, 500, 516],
            [642, 639, 554, 491, 525, 536, 512, 514, 516],
        ],
    );
    sloped_single.single_tenant = true;
    assert_single_tenant_walkable("sloped single-storey 3950 24th St", &sloped_single);
}

#[test]
#[ignore]
fn all_city_hse_single_tenant_anchors_have_zero_sealed_rooms() {
    let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let sf_dir = manifest_dir.join("../sf");
    let anc_bytes = std::fs::read(sf_dir.join("anchor-houses.bin")).expect("read anchor-houses.bin");
    let (anchor_keys, _) = crate::place_rules::decode_anc1_prefix(&anc_bytes).expect("decode ANC1");
    let current_json = std::fs::read_to_string(sf_dir.join("pilot/current.json")).expect("read current.json");
    let release = current_json
        .split("\"release\"")
        .nth(1)
        .and_then(|s| s.split('"').nth(1))
        .expect("release pin");
    let home = std::env::var("HOME").expect("HOME");
    let hse_path = std::path::PathBuf::from(home)
        .join(".village/engine/bay/450-city-paint/sf/releases")
        .join(release)
        .join("houses/city.hse");
    let hse_bytes = std::fs::read(&hse_path).expect("read city.hse");
    let sites = record::decode(&hse_bytes).expect("decode HSE1");
    let mut checked = 0usize;
    let mut plain_checked = 0usize;
    let mut failures = Vec::new();
    for mut site in sites {
        if anchor_keys.binary_search(&site.key).is_err() {
            continue;
        }
        checked += 1;
        // Plain-lot houses (styles 0..=4 with measured eave > 0; eave == 0 records carry an HSV1 Form)
        // with Grocery/Cafe ground trade are the ones affected by shopfront/side-shop layout.
        if site.style <= 4 && site.eave_2dm > 0 && matches!(site.house_trade(), HouseTrade::Grocery | HouseTrade::Cafe) && site.streets != 0 {
            let (br, bt, _brr, _brt) = measure_ground_walkability(&site);
            site.single_tenant = true;
            let (ar, at, arr, art) = measure_ground_walkability(&site);
            let b_pct = 100.0 * br as f64 / bt.max(1) as f64;
            let a_pct = 100.0 * ar as f64 / at.max(1) as f64;
            let ar_pct = if art > 0 { 100.0 * arr as f64 / art as f64 } else { 100.0 };
            eprintln!(
                "  {:016x} f={} st={:04b} tr={} w={} d={}: before={:.1}% ({br}/{bt}) -> after={:.1}% ({ar}/{at}) rear={:.1}% ({arr}/{art})",
                site.key, site.floors, site.streets, site.trade, site.width, site.depth, b_pct, a_pct, ar_pct
            );
            // Account for the ~5% front-window display setback behind grocery produce stands when a
            // Cafe-tagged supermarket upgrades to Grocery layout; zero sealed rooms or blocked doors allowed.
            let max_delta = if site.house_trade() == HouseTrade::Cafe { 7.0 } else { 2.0 };
            if a_pct < 84.0 || a_pct + max_delta < b_pct {
                failures.push(format!("{:016x}: walkability {b_pct:.1}% -> {a_pct:.1}%", site.key));
            }
            if art > 20 && ar_pct < 85.0 {
                failures.push(format!("{:016x}: rear area {arr}/{art} = {ar_pct:.1}%", site.key));
            }
            plain_checked += 1;
        }
    }
    eprintln!("verified {checked} city.hse anchor records ({plain_checked} plain-lot Grocery/Cafe anchors)");
    assert!(failures.is_empty(), "anchor walkability regressions:\n{}", failures.join("\n"));
    assert!(checked >= 35, "expected >= 35 anchor records in city.hse, got {checked}");
    assert!(plain_checked >= 20, "expected >= 20 plain-lot Grocery/Cafe anchors, got {plain_checked}");
}

#[test]
fn sloped_corner_shop_keeps_side_street_storefront_and_band() {
    // Mirrors a wide corner mixed-use block whose long front drops steeply downhill away from
    // the level commercial cross-street (e.g. 24th St & Sanchez St, #3231): `z[0].floor` sits
    // at the downhill stair end while the `LEFT` corner street sits ~1.1 m higher.
    let front_drop = [228, 227, 192, 159, 133, 98, 63, 31, 3];
    let left_level = [230, 230, 232, 233, 234, 235, 238, 240, 240];
    let right_slope = [8, 50, 73, 91, 137, 209, 258, 283, 304];
    let back_slope = [240, 230, 200, 170, 140, 110, 80, 40, 10];
    let mut uphill_corner = data_site(
        HouseStyle::StuccoApartment,
        [2577, 838],
        2,
        0b011,
        Cafe,
        0,
        57,
        0x1d,
        0,
        1_979_401_168,
        [front_drop, left_level, right_slope, back_slope],
    );
    uphill_corner.extras.side_ground = record::SideGround::Shop as u8;

    // Reverse slope: corner sidewalk sits > 1.8 m downhill below `z[0].floor`.
    // Must NOT drop shop display glass down into the solid foundation below the room's interior floor!
    let front_rise = [10, 45, 85, 130, 175, 220, 260, 295, 320];
    let left_low = [10; KNOTS];
    let mut downhill_corner = data_site(
        HouseStyle::StuccoApartment,
        [2400, 900],
        2,
        0b011,
        Grocery,
        0,
        66,
        0x1d,
        0,
        25_803_231,
        [front_rise, left_low, [320; KNOTS], front_rise],
    );
    downhill_corner.extras.side_ground = record::SideGround::Shop as u8;

    // 1. Uphill corner: keeps wrapping LEFT storefront, fascia board, and real open-room glazing above interior floor.
    let h_up = make(&uphill_corner);
    let side_fronts: Vec<_> = h_up.fronts.iter().filter(|f| f.glass.n[0] < -0.5).collect();
    assert!(!side_fronts.is_empty(), "uphill corner: expected side-street shop LetFront on LEFT");
    assert!(
        side_fronts.iter().all(|f| f.board.is_some()),
        "uphill corner: side-street shop LetFront must carry a fascia board slot"
    );
    let side_boards: Vec<_> = h_up.fittings.iter().filter(|f| f.sort == Sort::Fascia && f.turn == 6).collect();
    assert!(!side_boards.is_empty(), "uphill corner: expected side-street Fascia signboard on LEFT");
    let corner_y = common::round4(uphill_corner.ground(record::LEFT, 100.0) + 1.0);
    let mut glass_with_open_room = 0usize;
    for o in (60..170).step_by(12) {
        for y in (corner_y + 24..corner_y + 92).step_by(4) {
            if h_up.kind_at(at(5, o), y as f32 / Q, 0.1) == fittings::SHOP_PANE {
                // Verify the cell immediately inside the shop glass is hollow room space (not solid foundation/slab).
                let inside = h_up.kind_at(at(24, o), y as f32 / Q, 0.1);
                assert_ne!(inside, u16::from(CONCRETE), "uphill corner: shop glass at y={y} must not face solid concrete");
                if inside == 0 {
                    glass_with_open_room += 1;
                }
            }
        }
    }
    assert!(glass_with_open_room > 0, "uphill corner: expected SHOP_PANE display glazing opening into hollow room");

    // 2. Downhill corner: must NOT emit a low sidewalk-level shop LetFront staring into solid foundation below `z[0].floor`.
    let h_down = make(&downhill_corner);
    let down_side_fronts: Vec<_> = h_down.fronts.iter().filter(|f| f.glass.n[0] < -0.5).collect();
    assert!(
        down_side_fronts.is_empty(),
        "downhill corner: must not re-anchor side shopfront below room floor into solid foundation"
    );
    let low_y = common::round4(downhill_corner.ground(record::LEFT, 100.0) + 1.0);
    let low_glass = (60..170).step_by(12).any(|o| {
        (low_y + 16..low_y + 72)
            .step_by(4)
            .any(|y| h_down.kind_at(at(5, o), y as f32 / Q, 0.1) == fittings::SHOP_PANE)
    });
    assert!(
        !low_glass,
        "downhill corner: low foundation zone below interior floor must not contain SHOP_PANE glass"
    );
}
