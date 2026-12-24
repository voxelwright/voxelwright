use super::*;

const STREET: i32 = 3 | 128 | 100 << 8;

/// A 100 by 120 lot with its front along z = 0, whose survey steps out for a slanted bay from 20 to 60 and back for a well.
fn stepped() -> Vec<[i32; 3]> {
    vec![
        [0, 0, STREET], [20, 0, STREET], [28, -8, STREET | 8 << 24], [52, -8, STREET], [60, 0, STREET], [80, 0, STREET], [80, 6, 1],
        [84, 6, STREET], [84, 0, STREET], [100, 0, 1], [100, 120, 1], [0, 120, 1 | 4],
    ]
}

fn long_edges(ring: &[[i32; 3]]) -> Vec<(f32, i32)> {
    (0..ring.len()).map(|i| (edge(ring, i).2, ring[i][2])).filter(|e| e.0 >= 1.0).collect()
}

#[test]
fn a_front_that_steps_becomes_one_wall_on_the_lot_line() {
    for turn in 0..12 {
        let mut ring = stepped();
        ring[11][2] &= !4;
        ring.rotate_left(turn);
        ring[11][2] |= 4;
        assert!(straighten(&mut ring));
        let left = long_edges(&ring);
        assert_eq!(left.len(), 4, "turn {turn}: {ring:?}");
        let wall = left.iter().find(|e| e.1 & 2 != 0).expect("a street wall");
        assert_eq!(wall.0, 100.0, "turn {turn}");
        assert_eq!(wall.1 & !4, STREET | 8 << 24, "the front keeps its eave, and the door of the bay");
        assert!(ring.iter().all(|v| (0..=120).contains(&v[1])), "nothing stands over the pavement: {ring:?}");
        assert_eq!(ring.iter().filter(|v| v[2] & 4 != 0).count(), 1);
        assert!(ring[11][2] & 4 != 0, "the ring still ends where it ended");
    }
}

#[test]
fn a_corner_keeps_both_of_its_streets() {
    // The second street runs up x = 100, with a bay of its own.
    let mut ring = vec![
        [0, 0, STREET], [30, 0, STREET], [30, -7, STREET], [60, -7, STREET], [60, 0, STREET], [100, 0, STREET], [100, 40, STREET], [108, 48, STREET],
        [108, 60, STREET], [100, 68, STREET], [100, 120, 1], [0, 120, 1 | 4],
    ];
    assert!(straighten(&mut ring));
    let left = long_edges(&ring);
    assert_eq!(left.iter().filter(|e| e.1 & 2 != 0).map(|e| e.0).collect::<Vec<_>>(), [100.0, 120.0], "{ring:?}");
    assert_eq!(left.len(), 4);
}

#[test]
fn a_round_corner_stays_round_and_a_deep_court_as_it_is() {
    // A quarter circle of 5 m, in sides of about 1.3 m, between two short walls; then a court 4 m deep.
    let mut round = vec![[0, 0, STREET]];
    round.extend((0..=6).map(|i| { let a = i as f32 * std::f32::consts::FRAC_PI_2 / 6.0; [60 + (50.0 * a.sin()).round() as i32, (50.0 - 50.0 * a.cos()).round() as i32, STREET] }));
    round.extend([[110, 120, 1], [0, 120, 1 | 4]]);
    straighten(&mut round);
    // Its sides may become fewer, each wide enough for a window, but they go round the same circle.
    let sides: Vec<Point> = (0..round.len()).map(|i| edge(&round, i)).filter(|e| e.2 >= 1.0).map(|e| e.1).collect();
    assert!((5..=9).contains(&sides.len()), "{round:?}");
    assert!(sides.windows(2).take(sides.len() - 3).all(|s| dot(s[0], s[1]) > 0.7), "no sharp corner on the turn: {round:?}");
    for v in round.iter().filter(|v| v[0] > 60 && v[1] < 50) {
        let off = ((v[0] - 60) as f32).hypot((v[1] - 50) as f32) - 50.0;
        assert!(off.abs() <= 3.0, "{v:?} is {off} cells off the circle");
    }
    let court = vec![[0, 0, STREET], [40, 0, STREET], [40, 40, STREET], [70, 40, STREET], [70, 0, STREET], [110, 0, 1], [110, 120, 1], [0, 120, 1 | 4]];
    let mut same = court.clone();
    assert!(!straighten(&mut same));
    assert_eq!(same, court);
}

/// Clay and Powell (#2580): the survey has the flats round the corner's back 1.4 m over the pavement of both streets.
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
