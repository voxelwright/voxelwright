use super::*;

fn draw_back(verts: &mut [[i32; 3]], line: &LotLine, shop_lengths: Option<&[f32]>) -> bool {
    if line.street {
        fit_line(verts, line, shop_lengths, &[])
    } else {
        let original = verts.to_vec();
        fit_sides(verts, &original, &[*line])
    }
}

const STREET: i32 = 3 | 128 | 100 << 8;

fn survey(origin: i32) -> Pack {
    let ring = |lo, hi| {
        let (a, b) = (origin + lo, origin + hi);
        [[a, a, 0], [b, a, 0], [b, b, 0], [a, b, 4]]
    };
    let building = |first, count, lo, hi, eave_med| Building {
        first, count, low: [origin + lo; 2], high: [origin + hi; 2], eave_med,
        wall: 0, trim: 0, glass: None, storey: 32, module: 40, home: true, special: 0, ground_floor: 0,
        seed: 0, base: 0, has_surveyed_bays: false, guessed_wall: true, form: None, traits: BuildingTraits::default(),
    };
    let n = 36 * 36;
    Pack {
        tx0: origin, tz0: origin, tw: 36, tstep: 5,
        verts: [ring(-5, 170), ring(65, 95), ring(25, 50)].concat(),
        buildings: vec![building(0, 8, -5, 170, i32::from(NONE)), building(8, 4, 25, 50, 100)],
        class: (0..n).map(|i| if i % 7 == 0 { BUILT } else if i % 2 == 0 { ROAD } else { PAVEMENT }).collect(),
        tint: (0..n).map(|i| i as u8).collect(), top: (0..n).collect(), ..Pack::default()
    }
}

/// As the survey has the flats behind the corner of Clay and Powell: 1.4 m over the pavement of both streets.
#[test]
fn a_neighbour_goes_back_to_the_line_of_a_lot_beside_it() {
    let lines = crate::houses::Site::level([5_199_718, 6_689_868], -164_950, 0).four_lines();
    assert_eq!(lines.map(|l| l.street), [true, true, false, false]);
    let (front, side) = (lines[0], lines[1]);
    let place = |a: f32, o: f32| [0, 1].map(|i| (front.from[i] + front.way[i] * a + side.way[i] * o).round() as i32);
    let ring = |of: &[(f32, f32, i32)]| -> Vec<[i32; 3]> { of.iter().map(|&(a, o, l)| { let [x, z] = place(a, o); [x, z, l] }).collect() };
    let was = ring(&[
        (188.1, -14.1, STREET), (262.0, -14.0, STREET), (305.6, -13.8, 128), (305.6, -7.7, 128), (306.1, 50.1, 1), (371.6, 405.7, 1), (3.0, 409.3, STREET),
        (-12.3, 361.1, STREET), (-12.9, 243.4, STREET), (2.3, 194.2, 1), (180.1, 186.3, 4),
    ]);
    let mut now = was.clone();
    let moved = lines.iter().filter(|line| draw_back(&mut now, line, None)).count();
    assert!(moved > 0);
    for (i, (v, w)) in now.iter().zip(&was).enumerate() {
        let d = [v[0] as f32 - front.from[0], v[1] as f32 - front.from[1]];
        let (a, o) = (dot(d, front.way), dot(d, side.way));
        assert!(a > -1.0 && o > -1.0, "corner {i} is at {a}, {o}");
        // The lot is 18 m by 21 m: no slot is left between the two, nor does one stand in the other.
        assert!(a > 179.0 || o > 209.0, "corner {i} is on the lot, at {a}, {o}");
        assert_eq!(v[2], w[2]);
        if ![0, 1, 2, 3, 7, 8, 9, 10].contains(&i) {
            assert_eq!(v, w, "corner {i} was behind the line");
        }
    }
    let on = |i: usize, line: &crate::houses::record::LotLine| dot([now[i][0] as f32 - line.from[0], now[i][1] as f32 - line.from[1]], line.inward).abs() < 1.0;
    assert!(on(0, &lines[2]) && on(3, &lines[0]) && on(9, &lines[3]) && on(10, &lines[2]) && on(10, &lines[3]), "{now:?}");
    // One over the street, and one further along that does not touch the lot, stay where they are.
    for other in [
        ring(&[(0.0, -200.0, STREET), (180.0, -200.0, STREET), (180.0, -330.0, 1), (0.0, -330.0, 1 | 4)]),
        ring(&[(320.0, -12.0, STREET), (420.0, -12.0, STREET), (420.0, 200.0, 1), (320.0, 200.0, 1 | 4)]),
    ] {
        let mut same = other.clone();
        assert!(!lines.iter().any(|line| draw_back(&mut same, line, None)));
        assert_eq!(same, other);
    }
}

/// The directory still names this shop's surveyed front. The party walls on either side must still meet the new lots.
#[test]
fn a_shop_keeps_its_front_when_the_lots_beside_it_change() {
    let lot = |x| {
        let mut site = crate::houses::Site::level([x * 10, 0], 0, 0);
        site.streets = 1;
        site.lot_lines()
    };
    let (left, right) = (lot(-180), lot(200));
    for lots in [[left.clone(), right.clone()], [right, left]] {
        for ground_floor in [0, 1, 2] {
            let verts = vec![[-8, -12, STREET], [208, -12, 0], [208, 150, 0], [-8, 150, 4]];
            let b = Building {
                first: 0, count: verts.len(), low: [-8, -12], high: [208, 150], ground_floor,
                wall: 0, trim: 0, glass: None, storey: 32, module: 40, home: true, special: 0,
                seed: 0, base: 0, has_surveyed_bays: false, guessed_wall: true, eave_med: 100,
                form: None, traits: BuildingTraits::default(),
            };
            let edge_len = wall_lengths(&verts).collect();
            let mut pack = Pack { buildings: vec![b], verts, edge_len, ..Pack::default() };
            pack.line_up(&lots);
            let front = if ground_floor == 1 { -12 } else { 0 };
            assert_eq!(pack.verts, [[0, front, STREET], [200, front, 0], [200, 150, 0], [0, 150, 4]]);
            assert_eq!(pack.edge_len[0], 200.0);
        }
    }
}

#[test]
fn a_shop_on_one_street_does_not_pin_the_garage_on_the_other() {
    let [front, side, ..] = crate::houses::Site::level([0, 0], 0, 0).four_lines();
    let garage = STREET | (4 << 24);
    for lines in [[front, side], [side, front]] {
        let mut ring = [[-12, -10, STREET], [140, -10, 0], [140, 150, 0], [-12, 150, garage | 4]];
        let lengths = wall_lengths(&ring).collect::<Vec<_>>();
        for line in lines {
            draw_back(&mut ring, &line, Some(&lengths));
        }
        assert_eq!(ring, [[0, -10, STREET], [140, -10, 0], [140, 150, 0], [0, 150, garage | 4]]);
    }
}

/// A bay projects from a wall already on the street. Its returns must still have depth after the
/// adjoining wall meets the new lot, whichever line is visited first.
#[test]
fn an_attached_front_keeps_its_bay_beyond_the_lot() {
    let mut site = crate::houses::Site::level([0, 0], 0, 0);
    site.streets = 1;
    let [street, side, ..] = site.four_lines();
    for lines in [[street, side], [side, street]] {
        let mut ring = [
            [7, 0, STREET], [-30, 0, STREET], [-30, -9, STREET], [-65, -9, STREET],
            [-65, 0, STREET], [-90, 0, 0], [-90, 140, 0], [7, 140, 4],
        ];
        let mut want = ring;
        want[0][0] = 0;
        want[7][0] = 0;
        for line in lines {
            draw_back(&mut ring, &line, None);
        }
        assert_eq!(ring, want);
        assert!(within(&ring, -50, -8));
        assert!(within(&ring, -1, 70) && !within(&ring, 0, 70));
    }
}

#[test]
fn a_bay_does_not_pin_a_wall_alongside_the_lot() {
    let [street, ..] = crate::houses::Site::level([0, 0], 0, 0).four_lines();
    let mut ring = [
        [-70, 0, 0], [-70, -8, STREET], [-40, -8, 0], [-40, 0, STREET],
        [-10, 0, 0], [-10, -12, STREET], [90, -12, 0], [90, -60, 0], [-100, -60, 4],
    ];
    assert!(draw_back(&mut ring, &street, None));
    assert_eq!((ring[5][1], ring[6][1]), (0, 0));
    assert_eq!((ring[1][1], ring[2][1]), (-8, -8));
}

/// Rounding onto the crossing street leaves the end of the bay 0.3 cells inside the front's span.
#[test]
fn rounding_at_either_end_of_a_corner_lot_does_not_flatten_the_bay() {
    for (corner, side, end, out) in [(7, 1, 1, -1), (3, 2, 180, 1)] {
        let mut site = crate::houses::Site::level([corner, 0], 0, 0);
        site.streets = 1 | (1 << side);
        let lot = site.lot_lines();
        let x = |d| end + out * d;
        for lines in [[lot[0], lot[side]], [lot[side], lot[0]]] {
            let mut ring = [
                [x(9), 0, STREET], [x(9), -9, STREET], [x(45), -9, 0], [x(45), 0, STREET],
                [x(80), 0, 0], [x(80), 120, 0], [x(9), 120, 4],
            ];
            let mut want = ring;
            for i in [0, 1, 6] {
                want[i][0] = end;
            }
            for line in lines {
                draw_back(&mut ring, &line, None);
            }
            assert_eq!(ring, want);
        }
    }
}

/// A rear corner can be in the fitting strip of the side without being alongside it.
#[test]
fn a_side_does_not_cut_the_diagonally_opposite_corner() {
    let [_, side, ..] = crate::houses::Site::level([0, 0], 0, 0).four_lines();
    let end = side.long as i32;
    let mut ring = [[15, end + 10, 0], [90, end + 10, 0], [90, end + 110, 0], [15, end + 110, 4]];
    let was = ring;
    assert!(!draw_back(&mut ring, &LotLine { street: false, ..side }, None));
    assert_eq!(ring, was);
}

/// The next frontage has its own building line. Cutting its returns back to the
/// extension of ours leaves the tip of a deep bay sticking out on its own.
#[test]
fn a_staggered_front_keeps_its_returns_and_joins_at_the_side() {
    let mut site = crate::houses::Site::level([0, 0], 0, 0);
    site.streets = 1;
    let [front, side, ..] = site.four_lines();
    for lines in [[front, side], [side, front]] {
        let mut ring = [
            [0, -10, STREET], [-15, -10, STREET], [-24, -22, STREET], [-48, -22, STREET],
            [-57, -10, STREET], [-90, -10, 0], [-90, 140, 0], [5, 140, 4],
        ];
        let mut want = ring;
        want[7][0] = 0;
        for line in lines {
            draw_back(&mut ring, &line, None);
        }
        assert_eq!(ring, want);
    }
}

#[test]
fn a_wall_across_the_street_does_not_expand_into_the_walk() {
    let [front, ..] = crate::houses::Site::level([0, 0], 0, 0).four_lines();
    for gap in [9, 12] {
        let mut ring = [[5, -gap, STREET], [160, -gap, 0], [160, -100, 0], [5, -100, 4]];
        let was = ring;
        assert!(!draw_back(&mut ring, &front, None));
        assert_eq!(ring, was);
    }
}

#[test]
fn a_straight_neighbouring_front_still_clears_the_pavement() {
    let [front, ..] = crate::houses::Site::level([0, 0], 0, 0).four_lines();
    let mut ring = [[-6, -12, STREET], [-95, -10, 0], [-95, 140, 0], [-6, 140, 4]];
    assert!(draw_back(&mut ring, &front, None));
    assert_eq!((ring[0][1], ring[1][1]), (0, 0));
}

#[test]
fn splayed_bays_survive_a_lap_and_a_shift_across_the_pull_limit() {
    let mut site = crate::houses::Site::level([0, 0], 0, 0);
    site.streets = 1;
    let [front, side, ..] = site.four_lines();
    for lap in [0, 2, 5] {
        for (base, tip, run) in [(-10, -21, 14), (-10, -19, 9), (3, -6, 9)] {
            for lines in [[front, side], [side, front]] {
                let mut ring = [
                    [lap, base, STREET], [-15, base, STREET], [-15 - run, tip, STREET], [-55, tip, STREET],
                    [-55 - run, base, STREET], [-90, base, 0], [-90, 140, 0], [lap, 140, 4],
                ];
                let mut want = ring;
                want[0][0] = 0;
                want[7][0] = 0;
                for line in lines {
                    draw_back(&mut ring, &line, None);
                }
                assert_eq!(ring, want);
            }
        }
    }
}

/// An angled bay cheek can start on the party wall and end beyond its tip.
/// Extending that outside corner to the party line widens the bay over the walk.
#[test]
fn an_exposed_bay_corner_does_not_expand_onto_the_sidewalk() {
    let mut site = crate::houses::Site::level([0, 0], 0, 0);
    site.streets = 1;
    let [_, side, ..] = site.four_lines();
    for back in [false, true] {
        let z = |d| if back { side.long as i32 - d } else { d };
        for reverse in [false, true] {
            let mut ring = [
                [3, z(3), STREET], [-3, z(-6), STREET], [-24, z(-6), STREET],
                [-30, z(4), STREET], [-66, z(4), 0], [-66, z(58), 0], [4, z(58), 0],
            ];
            if reverse {
                ring.reverse();
                let flags = ring.map(|p| p[2]);
                for i in 0..ring.len() {
                    ring[i][2] = flags[(i + 1) % ring.len()];
                }
            }
            let mut want = ring;
            want[0][0] = 0;
            want[6][0] = 0;
            assert!(draw_back(&mut ring, &side, None));
            assert_eq!(ring, want);
        }
    }
}

#[test]
fn both_corners_of_a_square_bay_stay_on_its_return() {
    let mut site = crate::houses::Site::level([0, 0], 0, 0);
    site.streets = 1;
    let [_, side, ..] = site.four_lines();
    for back in [false, true] {
        let z = |d| if back { side.long as i32 - d } else { d };
        for reverse in [false, true] {
            let mut ring = [
                [0, z(4), STREET], [-6, z(4), STREET], [-6, z(-9), STREET], [-40, z(-9), STREET],
                [-40, z(4), STREET], [-70, z(4), 0], [-70, z(120), 0], [0, z(120), 0],
            ];
            if reverse {
                ring.reverse();
                let flags = ring.map(|p| p[2]);
                for i in 0..ring.len() {
                    ring[i][2] = flags[(i + 1) % ring.len()];
                }
            }
            let was = ring;
            draw_back(&mut ring, &side, None);
            assert_eq!(ring, was);
        }
    }
}

/// A long building runs along the back of a lot and reaches the next street.
/// Only its free end can move to that street. The far end must stay joined.
#[test]
fn a_distant_street_does_not_reopen_a_shared_wall() {
    let mut neighbour = crate::houses::Site::level([-4800, -2160], 0, 0);
    neighbour.streets = 1;
    let street = crate::houses::Site::level([0, 0], 0, 0).lot_lines();
    let lot = neighbour.lot_lines();
    for lots in [[lot.clone(), street.clone()], [street, lot]] {
        for z in [-11, -6] {
            let mut pack = survey(0);
            pack.verts = vec![
                [-450, z, 0], [-340, z, 0], [-257, -11, STREET],
                [-9, -11, 0], [-9, 80, 0], [-450, 80, 4],
            ];
            pack.buildings.truncate(1);
            let b = &mut pack.buildings[0];
            b.count = pack.verts.len();
            b.eave_med = 100;
            b.low = [-450, -11];
            b.high = [-9, 80];
            let was = pack.verts.clone();
            pack.edge_len = wall_lengths(&was).collect();
            pack.line_up(&lots);
            assert_eq!(&pack.verts[..2], &[[-450, -6, 0], [-340, -6, 0]]);
            assert_eq!(&pack.verts[2..4], &[[-257, 0, STREET], [-9, 0, 0]]);
            pack.undo_lots();
            assert_eq!(pack.verts, was);
        }
    }
}

/// A blank edge of zero length separates the windows from the party wall. It
/// can close the slot without changing the window run, in either winding.
#[test]
fn the_party_wall_meets_the_lot_without_stretching_the_street_return() {
    let mut site = crate::houses::Site::level([0, 0], 0, 0);
    site.streets = 1;
    let [_, side, ..] = site.four_lines();
    for reverse in [false, true] {
        let mut ring = [[-60, 17, STREET], [-9, 17, 0], [-9, 17, 0], [-8, 144, 0], [-60, 144, 0]];
        let mut want = ring;
        want[2][0] = 0;
        want[3][0] = 0;
        for verts in [&mut ring, &mut want] {
            if reverse {
                verts.reverse();
                verts[4][2] = 0;
                verts[3][2] = STREET;
            }
            verts.rotate_left(2);
            verts[4][2] |= 4;
        }
        assert!(draw_back(&mut ring, &side, None));
        assert_eq!(ring, want);
        for z in 17..144 {
            assert!(within(&ring, -1, z) && !within(&ring, 0, z));
        }
    }
}

/// A long wall continues beyond the lot. The blank step on the shared
/// side folds flat in the fit, leaving a corner for the turn onto the lot.
#[test]
fn the_end_of_a_shared_wall_does_not_shear_the_exposed_span() {
    let line = LotLine { from: [0.0, 0.0], way: [1.0, 0.0], inward: [0.0, 1.0], long: 180.0, street: false };
    for (end, sign) in [(0, 1), (180, -1)] {
        let x = |d| end + sign * d;
        let mut ring = [
            [x(-80), 8, 1], [end, 8, 0], [x(34), 0, 0], [x(34), -7, 0],
            [x(96), -8, 0], [x(96), -90, 0], [x(-80), -90, 4],
        ];
        let mut want = ring;
        want[2][0] = end;
        want[3][1] = 0;
        want[4][1] = 0;
        assert!(draw_back(&mut ring, &line, None));
        assert_eq!(ring, want);
        for i in x(-80).min(x(96))..x(-80).max(x(96)) {
            let limit = if (i < end) == (sign > 0) { 8 } else { 0 };
            assert!(within(&ring, i, limit - 1) && !within(&ring, i, limit));
        }
    }
}

/// Do not turn a duplicate along a straight party wall into a new
/// corner. The street face alongside the lot end still needs to move.
#[test]
fn a_duplicate_on_the_party_wall_stays_with_its_neighbours() {
    let line = LotLine { from: [0.0, 0.0], way: [1.0, 0.0], inward: [0.0, 1.0], long: 100.0, street: false };
    for off in [-3, 3] {
        let mut ring = [
            [-12, -70, 0], [130, -70, 0], [130, off, 0], [60, off, 0],
            [60, off, 0], [0, off, STREET | 4],
        ];
        assert!(draw_back(&mut ring, &line, None));
        assert_eq!(ring[3..], [[60, 0, 0], [60, 0, 0], [0, 0, STREET | 4]]);
    }
}

/// Even a single cell taken off the free end of an exposed wall
/// redistributes windows. Keep it when it ends in the outer wall.
#[test]
fn a_rounded_join_keeps_the_window_anchor_through_both_side_fits() {
    let mut site = crate::houses::Site::level([0, 0], 0, 0);
    site.streets = 1;
    let lot = site.lot_lines();
    let mut pack = survey(0);
    pack.verts = vec![
        [-70, 201, 1], [2, 201, 0], [33, 210, 0], [33, 218, 0],
        [90, 218, 0], [90, 270, 0], [-70, 270, 4],
    ];
    pack.buildings.truncate(1);
    let b = &mut pack.buildings[0];
    b.count = pack.verts.len();
    b.eave_med = 100;
    b.low = [-70, 201];
    b.high = [90, 270];
    let was = pack.verts.clone();
    pack.edge_len = wall_lengths(&was).collect();
    pack.line_up(&[lot]);
    assert_eq!(&pack.verts[..2], &was[..2]);
    assert_eq!(pack.edge_len[0], 72.0);
    assert_eq!(&pack.verts[2..5], &[[0, 210, 0], [33, 210, 0], [90, 210, 0]]);
    pack.undo_lots();
    assert_eq!(pack.verts, was);
}

/// On a slant, rounding both ends to nearest can leave a row of
/// isolated air columns outside the lot between two solid walls.
#[test]
fn a_sloping_join_covers_every_cell_up_to_the_lot() {
    let line = LotLine { from: [0.0, 0.4], way: [0.8, 0.6], inward: [-0.6, 0.8], long: 180.0, street: false };
    let mut ring = [[44, -42, STREET], [14, -2, 0], [14, -2, 0], [94, 58, 0], [124, 18, 4]];
    assert!(draw_back(&mut ring, &line, None));
    assert_eq!(ring[1], [14, -2, 0]);
    for x in 0..100 {
        for z in 0..80 {
            let d = sub([x as f32 + 0.5, z as f32 + 0.5], line.from);
            if (12.0..108.0).contains(&dot(d, line.way)) && (-2.0..0.0).contains(&dot(d, line.inward)) {
                assert!(within(&ring, x, z), "gap at {x}, {z}");
            }
        }
    }
}

#[test]
fn closing_one_end_keeps_the_other_return_with_or_without_a_duplicate() {
    for offset in [0.0, 0.4] {
        let line = LotLine { from: [offset, 0.0], way: [0.0, 1.0], inward: [1.0, 0.0], long: 180.0, street: false };
        for twin in [false, true] {
            let mut ring = vec![[-60, 17, STREET], [-9, 17, 0], [-9, 17, 0]];
            if twin {
                ring.push([-9, 144, 0]);
            }
            let rear = ring.len();
            let end = if twin { -9 } else { 0 };
            ring.extend([[end, 144, STREET], [-60, 144, 4]]);
            assert!(draw_back(&mut ring, &line, None));
            assert_eq!(ring[1][0], -9);
            assert_eq!(ring[rear][0], end);
            for z in 17..144 {
                assert!(within(&ring, -1, z) && !within(&ring, 1, z));
            }
        }
    }
}

#[test]
fn either_side_can_meet_the_back_after_crossing_the_lot_end() {
    let mut site = crate::houses::Site::level([0, 0], 0, 0);
    site.streets = 1;
    for (end, sign) in [(0, 1), (180, -1)] {
        for lap in [0, 1, 2, 10] {
            let x = |d| end + sign * d;
            let mut pack = survey(0);
            pack.verts = vec![
                [x(9), 280, 1], [x(9), 210 - lap, 0], [end, 177, 0], [x(-8), 177, 0],
                [x(-8), 120, 0], [x(-60), 120, 0], [x(-60), 280, 4],
            ];
            pack.buildings.truncate(1);
            let b = &mut pack.buildings[0];
            b.count = pack.verts.len();
            b.eave_med = 100;
            b.low = [x(-60).min(x(9)), 120];
            b.high = [x(-60).max(x(9)), 280];
            pack.edge_len = wall_lengths(&pack.verts).collect();
            pack.line_up(&[site.lot_lines()]);
            assert_eq!(pack.verts[1], [x(9), 210 - if lap <= 2 { lap } else { 0 }, 0]);
            assert_eq!(pack.verts[2], [end, 210, 0]);
            assert_eq!(pack.verts[3], [end, 177, 0]);
        }
    }
}

#[test]
fn a_sloping_street_return_keeps_its_length_and_bounds_through_undo() {
    for turn in [-165_000, 165_000] {
        let mut site = crate::houses::Site::level([0, 0], turn, 0);
        site.streets = 1;
        let lot = site.lot_lines();
        let point = |along: f32, depth: f32, flags| {
            let [x, z] = [0, 1].map(|j| (lot[0].way[j] * along + lot[1].way[j] * depth).round() as i32);
            [x, z, flags]
        };
        let mut pack = survey(0);
        pack.verts = vec![
            point(-60.0, 17.0, STREET), point(-9.0, 17.0, 0), point(-9.0, 17.0, 0),
            point(-9.0, 144.0, 0), point(-60.0, 144.0, 4),
        ];
        pack.buildings.truncate(1);
        let b = &mut pack.buildings[0];
        b.count = pack.verts.len();
        b.eave_med = 100;
        b.low = [0, 1].map(|j| pack.verts.iter().map(|v| v[j]).min().unwrap());
        b.high = [0, 1].map(|j| pack.verts.iter().map(|v| v[j]).max().unwrap());
        let (low, high) = (b.low, b.high);
        let was = pack.verts.clone();
        pack.edge_len = wall_lengths(&was).collect();
        let lengths = pack.edge_len.clone();
        pack.line_up(&[lot]);
        assert_eq!(&pack.verts[..2], &was[..2]);
        assert_eq!(pack.edge_len[0], lengths[0]);
        assert!(pack.verts.iter().all(|v| (0..2).all(|j| (low[j]..=high[j]).contains(&v[j]))));
        pack.undo_lots();
        assert_eq!(pack.verts, was);
        assert_eq!(pack.edge_len, lengths);
    }
}

/// From afar the city is heights a cell wide and no outlines. The cells a whole building's walls ran through kept the height
/// and the paint of the one before it: red posts at the corners of a new tower (#2580).
#[test]
fn no_post_of_the_old_building_is_left_from_afar() {
    let (step, tw) = (20, 40);
    let n = (tw * tw) as usize;
    let mut p = Pack {
        gstep: step, gw: tw + 1, ground: vec![100; ((tw + 1) * (tw + 1)) as usize], tstep: step, tw,
        top: vec![NONE; n], class: vec![PAVEMENT; n], tint: vec![3; n], walls: vec![0; n], ..Pack::default()
    };
    // The old one, over the lot by part of a cell all round, and a lower neighbour against its right side.
    let (old, beside) = (kind(BRICK, 61) as u16, kind(PLASTER, 40) as u16);
    for j in 9..26 {
        for (across, top, wall) in [(9..26, 900, old), (26..32, 300, beside)] {
            for k in across {
                let i = (j * tw + k) as usize;
                (p.top[i], p.class[i], p.walls[i]) = (top, YARD | BUILT, wall);
            }
        }
    }
    let before = (p.top.clone(), p.class.clone(), p.tint.clone(), p.walls.clone());
    // Its lot: 195 to 505 cells each way, so the middles of the cells at its edges are outside.
    let mut site = crate::houses::Site::level([1950, 1950], 0, 100);
    (site.width, site.depth) = (1240, 1240);
    let lots = [site.lot_lines()];
    p.apply_lots(&lots);
    for j in 0..tw {
        for k in 0..tw {
            let i = (j * tw + k) as usize;
            let depth = crate::houses::record::lot_depth(&lots[0], [(k * step + step / 2) as f32, (j * step + step / 2) as f32]);
            if depth < 0.0 {
                assert!(p.top[i] < 900 && (p.class[i] & BUILT == 0 || p.walls[i] == beside), "a post of the old one at {k}, {j}");
            }
        }
    }
    assert_eq!((p.top[(15 * tw + 27) as usize], p.walls[(15 * tw + 27) as usize]), (300, beside), "the neighbour stays");
    p.undo_lots();
    assert_eq!((p.top, p.class, p.tint, p.walls), before);
}
