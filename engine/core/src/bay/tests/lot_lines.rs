use super::*;

const STREET: i32 = 3 | 128 | 100 << 8;

#[test]
fn a_ground_sample_one_step_away_ends_the_search() {
    let mut probes = 0;
    let from = nearest_ground([6, 6], |_| { probes += 1; true });
    assert_eq!(from, Some([6, 5]));
    assert!(probes <= 4, "{probes} candidates for adjacent ground");
}

#[test]
fn distance_ties_keep_ring_and_side_order() {
    let pick = |open: &[[i32; 2]]| nearest_ground([0, 0], |c| open.contains(&c));
    assert_eq!(pick(&[[0, -5], [3, 4]]), Some([3, 4]));
    assert_eq!(pick(&[[4, 4], [0, -5]]), Some([0, -5]));
    assert_eq!(pick(&[[2, -1], [-1, 2], [-2, -1], [-1, -2]]), Some([-1, -2]));
    assert_eq!(pick(&[[6, 6], [0, 7]]), Some([6, 6]));
    assert_eq!(pick(&[[0, 7]]), None);
}

fn survey(origin: i32) -> Pack {
    let ring = |lo, hi| {
        let (a, b) = (origin + lo, origin + hi);
        [[a, a, 0], [b, a, 0], [b, b, 0], [a, b, 4]]
    };
    let building = |first, count, lo, hi, eave_med| Building {
        first, count, low: [origin + lo; 2], high: [origin + hi; 2], eave_med,
        wall: 0, trim: 0, glass: None, storey: 32, module: 40, home: true, special: 0, ground_floor: 0,
        seed: 0, base: 0, has_surveyed_bays: false, guessed_wall: true, traits: BuildingTraits::default(),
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

/// Original all-lots and six-ring scan. Read only the incoming tile, even where an earlier cell already found ground.
fn check_outline(mut pack: Pack, lots: &[[LotLine; 4]]) {
    let (mut class, mut top, mut tint) = (pack.class.clone(), pack.top.clone(), pack.tint.clone());
    let was = &pack.verts[..8];
    let at = |[k, j]: [i32; 2]| (j * pack.tw + k) as usize;
    for (cell @ [k, j], [x, z]) in pack.cells_about(0) {
        let on_lot = lots.iter().any(|lot| lot.iter().all(|l| dot(sub([x as f32 + 0.5, z as f32 + 0.5], l.from), l.inward) > 4.0));
        if !within(was, x, z) || on_lot || pack.point_inside(&pack.buildings[1], x, z) {
            continue;
        }
        let from = (1..=6i32).flat_map(|r| (-r..=r).flat_map(move |a| [[a, -r], [a, r], [-r, a], [r, a]]))
            .map(|[dx, dz]| (dx * dx + dz * dz, [k + dx, j + dz]))
            .filter(|(_, c)| c.iter().all(|v| (0..pack.tw).contains(v)))
            .filter(|&(_, c)| pack.class[at(c)] & BUILT == 0 && !within(was, pack.tx0 + c[0] * 5 + 2, pack.tz0 + c[1] * 5 + 2))
            .min_by_key(|e| e.0);
        let to = at(cell);
        if let Some((_, c)) = from {
            let i = at(c);
            (class[to], top[to], tint[to]) = (pack.class[i], pack.top[i], pack.tint[i]);
        } else {
            (class[to], top[to]) = (YARD, NONE);
        }
    }
    pack.clear_outline(0, lots);
    assert_eq!(pack.class, class);
    assert_eq!(pack.top, top);
    assert_eq!(pack.tint, tint);
}

#[test]
fn clearing_by_a_neighbour_and_a_yard_matches_the_full_scan() {
    for origin in [-150, 520_000] {
        let lot = |x, z, turn| {
            let mut site = crate::houses::Site::level([origin * 10 + x, origin * 10 + z], turn, 0);
            (site.width, site.depth) = (240, 340);
            site.lot_lines()
        };
        // The first side lies exactly four cells from a row of sample centres.
        let lots = [lot(600, 335, 0), lot(920, 20, 713_000), lot(30, 1210, -610_000), lot(-3000, 50, 0)];
        check_outline(survey(origin), &lots[..1]);
        check_outline(survey(origin), &lots);
        check_outline(survey(origin), &[]);
        let mut blocked = survey(origin);
        blocked.class.fill(BUILT);
        check_outline(blocked, &[]);
    }
}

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
    let moved = lines.iter().filter(|line| draw_back(&mut now, line)).count();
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
        assert!(!lines.iter().any(|line| draw_back(&mut same, line)));
        assert_eq!(same, other);
    }
}
