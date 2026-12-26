use super::*;

const STREET: i32 = 3 | 128 | 100 << 8;

/// As the survey has the flats behind the corner of Clay and Powell: 1.4 m over the pavement of both streets.
#[test]
fn a_neighbour_goes_back_to_the_line_of_a_lot_beside_it() {
    let lines = crate::houses::Site::level([5_199_718, 6_689_868], -164_950, 0).lot_lines();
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
    for lots in [[left, right], [right, left]] {
        for ground_floor in [0, 1, 2] {
            let verts = vec![[-8, -12, STREET], [208, -12, 0], [208, 150, 0], [-8, 150, 4]];
            let b = Building {
                first: 0, count: verts.len(), low: [-8, -12], high: [208, 150], ground_floor,
                wall: 0, trim: 0, glass: None, storey: 32, module: 40, home: true, special: 0,
                seed: 0, base: 0, has_surveyed_bays: false, guessed_wall: true, eave_med: 100,
                traits: BuildingTraits::default(),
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
    let [front, side, ..] = crate::houses::Site::level([0, 0], 0, 0).lot_lines();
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
