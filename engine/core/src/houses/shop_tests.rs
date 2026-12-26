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

#[test]
fn shops_follow_their_own_doors() {
    let site = lot(Grocery);
    // Pinned on the unmodified builder. Explicit shops use the actual jamb centre for grade and furniture.
    assert_eq!(deep_house_fingerprint(&make(&site)), 0x1176_e89a_3711_43b9);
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
        let boards: Vec<_> = h.fittings.iter().filter(|f| f.sort == Sort::Fascia).collect();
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
            let expected = if is_cafe { ["CAFE", "COFFEE"] } else { ["DRY GOODS", "MERCHANT"] };
            assert_eq!(board.text.as_deref(), Some(expected[idx]));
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
            let board = h.fittings.iter().find(|f| f.sort == Sort::Fascia && f.at[0] > 301.0).unwrap();
            assert_eq!(board.text.as_deref(), Some(if right == Cafe { "CAFE" } else { "DRY GOODS" }));
            assert_eq!(material(h.kind_at(at(339, 80), 46.0 / Q, 0.1)), if right == Cafe { WOOD } else { CONCRETE });
            assert_eq!(material(h.kind_at(at(507, 120), 96.0 / Q, 0.1)), GLASS);
            assert_eq!(material(h.kind_at(at(507, 120), 79.0 / Q, 0.1)) == GLASS, right == Cafe);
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
