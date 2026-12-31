//! The ground beside a street (#2580): lots with no walk before them, plazas against a walk, and a whole building's
//! own paving out to it.

use super::*;

const TW: i32 = 128;

/// A flat tile of 64 m with no buildings: `sort` and `tint` say what each 50 cm sample is.
fn tile(sort: impl Fn(i32, i32) -> u8, tint: impl Fn(i32, i32) -> u8) -> Vec<u8> {
    let gw = 65i32;
    let mut b: Vec<u8> = Vec::new();
    for v in [0x3159_4142, 0, 0, 640, 10, gw, 0, 0, 5, TW, 0, 0, 0, 0, 0, 0] { b.extend(v.to_le_bytes()); }
    for _ in 0..gw * gw { b.extend(100i16.to_le_bytes()); }
    for _ in 0..TW * TW { b.extend(NONE.to_le_bytes()); }
    for read in [&sort as &dyn Fn(i32, i32) -> u8, &tint] {
        for j in 0..TW { b.extend((0..TW).map(|i| read(i, j))); }
    }
    b
}

fn stand(bytes: Vec<u8>) {
    STATE.with(|st| state_with_mut(&st.room, |b| *b = bytes));
    assert_eq!(load(), 1);
}

/// What is drawn at a place: the ground's kind, its whole cells over the survey and its top in quarter cells. The two
/// readers of a column and the one of a footing have to agree.
fn drawn(x: i32, z: i32) -> (Kind, i32, i32) {
    let c = STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let c = column(packs, x, z, 1);
        let kerbs = state_with_ref(&st.kerbs, |k| k.for_box(x, z, x + 1, z + 1));
        let own = state_with_ref(&st.heroes, |heroes| owned_column(packs, &[0], heroes, &[], &kerbs, &[], &[], false, x, z, 1, 0));
        assert_eq!((c.g, c.kerb, c.ground, c.road_top4), (own.g, own.kerb, own.ground, own.road_top4), "at {x}, {z}");
        (c.ground, c.g, c.kerb, c.road_top4.unwrap())
    }));
    assert_eq!(footing(x, z).0, c.1 + 1 + c.2, "footing at {x}, {z}");
    (c.0, c.2, c.3)
}

/// A lot under a freeway, along a kerb that runs askew of the samples. The corners of the road's samples that stuck out
/// past the kerb were laid as pavement: a row of loose blocks.
#[test]
fn a_kerb_with_no_walk_behind_it_is_one_unbroken_stone() {
    for strip in [YARD, GRASS_HERE] {
        reset();
        // z = 100 + x / 3, the road on the low side.
        let edge = |x: f32| 100.0 + x / 3.0;
        stand(tile(|i, j| if ((j * 5 + 2) as f32) < edge((i * 5 + 2) as f32) { ROAD } else { strip }, |_, _| grey(6)));
        assert_eq!(take_kerbs(&[(false, vec![[0, 100], [600, 300]])]), 1);
        for x in 60..560 {
            let line: Vec<_> = (0..60).map(|d| drawn(x, edge(x as f32) as i32 - 30 + d)).collect();
            let sort = |k: Kind| if material(k) == ASPHALT { 0 } else if k == road::PAVING { 1 } else { 2 };
            let sorts: Vec<_> = line.iter().map(|c| sort(c.0)).collect();
            assert!(sorts.is_sorted(), "{strip} at {x}: {sorts:?}");
            let stone = sorts.iter().filter(|&&s| s == 1).count();
            assert!((1..=3).contains(&stone), "{strip} at {x}: the stone is {stone} cells wide");
            let from = sorts.iter().position(|&s| s == 1).unwrap() as i32;
            assert!((from - 30).abs() <= 1, "{strip} at {x}: the stone begins {} cells off the kerb", from - 30);
        }
    }
    reset();
}

/// The lots by a motorway were told light or dark by what lay 3.5 m and 7 m off, and came out striped.
#[test]
fn a_lot_by_a_motorway_is_one_grey() {
    reset();
    stand(tile(|i, _| if i % 24 < 6 { ROAD } else { YARD }, |i, j| grey(3 + ((i + j) % 5) as u8)));
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        for (x, z) in (200..400).flat_map(|x| (200..230).map(move |z| (x, z))) {
            let (class, tint, sdf) = packs[0].surface_with_kerbs(x, z, None);
            if class & 7 != YARD { continue; }
            let (mut ground, mut kerb) = (kind(CONCRETE, tint), 0);
            apply_steep_slope(&packs[0], x, z, class, sdf, true, &mut ground, &mut kerb);
            assert_eq!(ground, kind(CONCRETE, grey(8)), "at {x}, {z}");
        }
    }));
    reset();
}

/// A yard's grey was the aerial picture's, a sample at a time.
#[test]
fn a_plaza_is_not_a_patchwork_of_samples() {
    reset();
    // Noise over the whole of it, and beyond x = 320 a dark lot.
    stand(tile(|_, _| YARD, |i, j| grey(if i < 64 { [2, 4, 6, 3][((i * 7 + j * 13) % 4) as usize] } else { [7, 8][((i + j) % 2) as usize] })));
    let mut seen = Vec::new();
    for z in 100..500 {
        let row: Vec<Kind> = (100..540).map(|x| drawn(x, z).0).collect();
        let changes: Vec<usize> = (1..row.len()).filter(|&i| row[i] != row[i - 1]).collect();
        assert_eq!(changes.len(), 1, "row {z}: {changes:?}");
        assert_eq!((row[0], row[439]), (kind(CONCRETE, grey(6)), kind(CONCRETE, grey(8))));
        seen.push(changes[0]);
    }
    assert!(seen.windows(2).all(|w| w[0].abs_diff(w[1]) <= 2), "the line between the two greys is stepped: {seen:?}");
    reset();
}

/// The walk stands a cell over its street, and the plaza behind it did not: a riser of 10 cm all along.
#[test]
fn the_ground_comes_up_to_the_walk_beside_it() {
    for soft in [YARD, GRASS_HERE] {
        reset();
        stand(tile(|i, j| if j < 20 { ROAD } else if j < 30 + i / 8 { PAVEMENT } else { soft }, |_, _| grey(6)));
        for x in 50..600 {
            let tops: Vec<i32> = (120..300).map(|z| drawn(x, z).2).collect();
            assert!(tops.windows(2).all(|w| (0..=1).contains(&(w[0] - w[1]))), "{soft} at {x}: {tops:?}");
            assert_eq!((tops[0], tops[179]), (408, 404), "{soft} at {x}");
        }
    }
    reset();
}

/// A whole building stands back from the outline the survey had of it, and paves its own margin. Between that and the
/// walk the survey's yard lay a cell lower, a trench along the shop fronts.
#[test]
fn the_walk_goes_on_to_a_whole_buildings_front() {
    let read = |front: Option<i32>, planted: bool| {
        reset();
        landmarks(true);
        let sort = |_, j| if j < 20 { ROAD } else if j < 26 { PAVEMENT } else if planted && j == 28 { GRASS_HERE } else { YARD };
        // One small building of the survey far off, so that the tile has some.
        let mut bytes = tile(sort, |_, _| grey(6));
        bytes[48..56].copy_from_slice(&[1i32, 4].map(i32::to_le_bytes).concat());
        for v in [0, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, 32 | 30 << 8 | 1 << 16 | 7 << 24, 100] { bytes.extend(v.to_le_bytes()); }
        for v in [[600i32, 600, 3], [630, 600, 1], [630, 630, 1], [600, 630, 1 | 4]] { bytes.extend(v.map(i32::to_le_bytes).concat()); }
        if let Some(front) = front {
            let mut site = crate::houses::Site::level([2000, front * 10], 0, 101);
            site.streets = 1;
            for (id, [x, z], foot, turn) in landmarks::raise(&[site]) { assert_eq!(hero(id, x, z, foot, turn), 1); }
        }
        stand(bytes);
        assert_eq!(kerb_payload(&[(false, vec![[0, 100], [600, 100]])], &[]), 1);
        (130..front.unwrap_or(172) - 2).map(|z| drawn(230, z)).map(|(k, _, top)| (k == road::PAVING, top)).collect::<Vec<_>>()
    };
    let bare = read(None, false);
    assert!(bare.iter().any(|c| !c.0), "the survey has a yard there");
    let paved = read(Some(172), false);
    assert!(paved.iter().all(|c| c.0) && paved.windows(2).all(|w| (w[0].1 - w[1].1).abs() <= 1), "{paved:?}");
    let bed = read(Some(172), true);
    assert!(bed.iter().any(|c| !c.0), "a planted strip stays: {bed:?}");
    reset();
}

/// Towns past the survey have no walls in the coarsest tiles, only samples of town ground 16 m wide. All of them one pale
/// concrete, Oakland and Berkeley lay on their hills like snow.
#[test]
fn a_town_across_the_bay_is_roofs_streets_and_gardens() {
    reset();
    let mut b = tile(|_, _| YARD, |_, _| grey(5));
    // The same tile as the coarsest grid has it: 16 m a sample, and its size with it.
    for (at, v) in [(3usize, 20480i32), (4, 320), (8, 160)] { b[at * 4..at * 4 + 4].copy_from_slice(&v.to_le_bytes()); }
    stand(b);
    let mut seen = std::collections::BTreeMap::new();
    let (mut pale, mut all) = (0, 0);
    for i in 4..124 { for j in 4..124 {
        let c = STATE.with(|st| state_with_ref(&st.packs, |packs| column(packs, i * 160 + 80, j * 160 + 80, 256).ground));
        *seen.entry(material(c)).or_insert(0) += 1;
        pale += (material(c) == CONCRETE && c == kind(CONCRETE, repair::YARD_GREYS[0])) as i32;
        all += 1;
    } }
    assert!(pale * 5 < all, "{pale} of {all} are the pale concrete of a yard");
    assert!(seen[&GRASS] * 4 > all && seen[&GRASS] * 2 < all, "{seen:?}: a quarter to a half of it is green");
    assert!(seen[&ASPHALT] * 8 > all, "{seen:?}: streets");
}
