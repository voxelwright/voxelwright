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
    assert!(lines.iter().fold(false, |moved, line| draw_back(&mut now, line) || moved));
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
        assert!(!lines.iter().fold(false, |moved, line| draw_back(&mut same, line) || moved));
        assert_eq!(same, other);
    }
}
