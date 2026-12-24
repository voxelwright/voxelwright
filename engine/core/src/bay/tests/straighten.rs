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
fn a_round_corner_and_a_deep_court_stay_as_they_are() {
    // A quarter circle of 5 m, in sides of about 1.3 m, between two short walls; then a court 4 m deep.
    let mut round = vec![[0, 0, STREET]];
    round.extend((0..=6).map(|i| { let a = i as f32 * std::f32::consts::FRAC_PI_2 / 6.0; [60 + (50.0 * a.sin()).round() as i32, (50.0 - 50.0 * a.cos()).round() as i32, STREET] }));
    round.extend([[110, 120, 1], [0, 120, 1 | 4]]);
    let was = round.clone();
    straighten(&mut round);
    assert!(long_edges(&round).len() >= 7, "the turn is still round: {was:?} -> {round:?}");
    let court = vec![[0, 0, STREET], [40, 0, STREET], [40, 40, STREET], [70, 40, STREET], [70, 0, STREET], [110, 0, 1], [110, 120, 1], [0, 120, 1 | 4]];
    let mut same = court.clone();
    assert!(!straighten(&mut same));
    assert_eq!(same, court);
}
