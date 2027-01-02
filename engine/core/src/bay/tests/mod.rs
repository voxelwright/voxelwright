mod curb_lines;
mod fit_cache;
mod lot_ground;
mod shop_rules;
mod survey_front;
mod period;
use super::*;

#[test]
fn grade_samples_keep_cross_slope_flat_at_a_cliff() {
    let [nw, n, w, c] = grade_samples([100.0, 100.7, 100.0, 100.7]);
    assert_eq!([nw, n], [w, c]);
    assert!((c - w - 0.4).abs() < 1e-5);
    assert!((c + w - 200.7).abs() < 2e-5, "a sharp rise shifted into the next cell");
    let [nw, n, w, c] = grade_samples([100.0, 100.0, 100.7, 100.7]);
    assert_eq!([nw, w], [n, c]);
    let ordinary = [100.0, 100.2, 100.1, 100.25];
    assert_eq!(grade_samples(ordinary), ordinary);
}

#[test]
fn raised_pavement_needs_support_under_both_layers() {
    let c = Column {
        g: 21, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 1, what: What::Open,
        fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
    };
    let mut cells = vec![0; SIDE * SIDE * SIDE];
    let boundary = EditBoundary::new();
    let mut rows = Vec::new();
    cells[at(0, 9, 0)] = c.ground;
    for support in [c.ground, 0] {
        cells[at(0, 10, 0)] = support;
        rows.clear();
        coarse_grade_rows(&c, &[], [49, 48, 48, 47], 1, 1, 2, 0, 0, 0,
            Some((&cells, 0, 0, &boundary)), &mut rows);
        assert_eq!(rows.iter().any(|r| r.y >= 48), support != 0, "upper kerb cap must follow the lower layer");
    }
    let mut edge = EditBoundary::new();
    for kind in [0, kind(crate::kinds::WOOD, OWN), c.ground] {
        edge.mark_run([0, 12, 0], 1, &Run { x0: 0, x1: 2, y: 21, z: 1, kind });
        rows.clear();
        coarse_grade_rows(&c, &[], [49, 48, 48, 47], 1, 1, 2, 0, 0, 12,
            Some((&cells, 0, 0, &edge)), &mut rows);
        assert_eq!(!rows.is_empty(), kind == c.ground, "two-layer kerb over {kind}");
    }
}

/// A pack of the bake's own shape, made here: a slope, a road and a pavement, one house.
fn pack() -> Vec<u8> {
    let (gw, tw) = (65i32, 128i32);
    let mut b: Vec<u8> = Vec::new();
    for v in [0x3159_4142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 1, 4, 1, 0] {
        b.extend(v.to_le_bytes());
    }
    for _ in 0..gw {
        for i in 0..gw {
            b.extend(((100 + i * 2) as i16).to_le_bytes());
        }
    }
    let inside = |i: i32, j: i32| (40..80).contains(&i) && (40..80).contains(&j);
    for j in 0..tw {
        for i in 0..tw {
            b.extend((if inside(i, j) { 260i16 } else { NONE }).to_le_bytes());
        }
    }
    for j in 0..tw {
        b.extend(std::iter::repeat_n(if j < 20 { ROAD } else if j < 30 { PAVEMENT } else { YARD }, tw as usize));
    }
    b.extend(std::iter::repeat_n(3u8, (tw * tw) as usize));
    for v in [0, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, 32 | 30 << 8 | 1 << 16 | 7 << 24, 140] {
        b.extend(v.to_le_bytes());
    }
    for v in [[200i32, 200, 3], [400, 200, 1], [400, 400, 1], [200, 400, 1 | 4]] {
        for n in v {
            b.extend(n.to_le_bytes());
        }
    }
    for n in [500i32, 500, 300, 1] {
        b.extend(n.to_le_bytes());
    }
    b
}

#[test]
fn a_setback_has_the_same_windows_in_the_streamed_sector_and_the_world() {
    reset();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = pack()));
    assert_eq!(load(), 1);
    let mut scratch = Scratch::new();
    for (rise, back, windows) in [(20, 0, false), (24, 0, false), (25, 0, true), (35, 35, false), (35, 11, false), (35, 10, true)] {
        STATE.with(|st| state_with_mut(&st.packs, |packs| {
            packs[0].roofs.clear(); // A stepped scan beyond the fitted-roof grammar.
            for j in 40..80 {
                let top = match j { ..46 => 260 - rise, 46..49 => 260, _ => 260 - back };
                packs[0].top[j * 128 + 40..j * 128 + 80].fill(top);
            }
            let z = 231; // Second cell behind the reveal, at the pane.
            let mut panes = 0;
            for x in 260..340 {
                let drawn = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, x, z, 1, 0).as_column(packs);
                let (world, _) = column_for_min_y(packs, x, z, 1, None);
                let step = |c: &Column<'_>| match c.what {
                    What::In(_, _, r, _) => (r.roof, r.step_below, r.step_far),
                    _ => panic!("missing stepped roof"),
                };
                assert_eq!(step(&drawn), step(&world), "rise={rise}, back={back}");
                assert_eq!(step(&world).1 < 260, windows);
                for y in 261 - i32::from(rise)..260 {
                    let cell = kind_at(&world, x, y, z, 1);
                    assert_eq!(kind_at(&drawn, x, y, z, 1), cell);
                    panes += usize::from(material(cell) == GLASS);
                }
            }
            assert_eq!(panes > 0, windows, "rise={rise}, back={back}");
        }));
        bump_gen();
        for lod in 0..=2 {
            for sy in (3 >> lod)..=(4 >> lod) {
                check_streamed_sector(&mut scratch, 4 >> lod, sy, 3 >> lod, lod);
            }
        }
    }
    reset();
}

#[test]
fn deep_wall_columns_keep_the_ground_storey_material() {
    with_pack(|| {
        let mut s = Scratch::new();
        let plinth = kind(CONCRETE, grey(8));
        STATE.with(|st| state_with_mut(&st.packs, |p| p[0].buildings[0].traits.base_kind = plinth));
        bump_gen();
        check_streamed_sector(&mut s, 4, 2, 4, 0);
        assert_eq!(s.cells[at(0, 32, 0)], plinth);
        s.cells[at(0, 32, 0)] = 0;
        let mut mask = [0; SIDE];
        mask[0] = 1;
        make_columns(&mut s, &mask).expect("rebuild the same column");
        assert_eq!(s.cells[at(0, 32, 0)], plinth);
    });
}

/// A whole building stands on its true lot, which is less than the survey had (#2580): what is left over is open ground again,
/// not a post as high as the old roof.
#[test]
fn nothing_is_left_of_an_outline_beside_the_lot_of_the_whole_building_in_its_place() {
    let mut site = crate::houses::Site::level([2300, 2000], 0, 0);
    (site.width, site.depth) = (680, 800);
    reset();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = pack()));
    assert_eq!(load(), 1);
    let clear = |lots: &[Vec<crate::houses::record::LotLine>]| STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let pack = &mut packs[0];
        pack.buildings[0].eave_med = i32::from(NONE);
        for (i, class) in pack.class.iter_mut().enumerate() {
            if (40..80).contains(&(i % 128)) && (40..80).contains(&(i / 128)) { *class |= BUILT; }
        }
        if !lots.is_empty() { pack.clear_outline(0, lots); }
    }));
    let standing = || (195..240).flat_map(|x| (190..410).step_by(3).map(move |z| [x, z])).filter(|&[x, z]| x < 230 && kind_single(x, 230, z) != 0).count();
    clear(&[]);
    bump_gen();
    assert!(standing() > 1000, "the survey's own cells stand without this");
    clear(&[site.lot_lines()]);
    bump_gen();
    assert_eq!(standing(), 0);
    assert_ne!(kind_single(300, 230, 300), 0, "the lot itself is the whole building's to answer for");
    reset();
}

/// A house can use the strip left by its old outline, even when its surveyed front grade lies below the road.
/// The adjoining public street still supplies its own surface, collision height and kerb.
#[test]
fn a_whole_buildings_apron_respects_the_existing_street() {
    let read = |front, foot, z| {
        reset();
        landmarks(true);
        if let Some(front) = front {
            let mut site = crate::houses::Site::level([800, front * 10], 0, foot);
            site.streets = 1;
            for (id, [x, z], foot, turn) in landmarks::raise(&[site]) {
                assert_eq!(hero(id, x, z, foot, turn), 1);
            }
        }
        STATE.with(|st| state_with_mut(&st.room, |b| *b = pack()));
        assert_eq!(load(), 1);
        // The surveyed kerb extends the road past the raster boundary at z=100.
        assert_eq!(take_kerbs(&[(false, vec![[0, 102], [600, 102]])]), 1);
        let x = 151;
        let sample = STATE.with(|st| state_with_ref(&st.packs, |packs| {
            let c = column(packs, x, z, 1);
            let kerbs = state_with_ref(&st.kerbs, |k| k.for_box(x, z, x + 1, z + 1));
            let own = state_with_ref(&st.heroes, |heroes| {
                owned_column(packs, &[0], heroes, &[], &kerbs, &[], &[], false, x, z, 1, 0)
            });
            assert_eq!((c.g, c.kerb, c.ground, c.road_top4), (own.g, own.kerb, own.ground, own.road_top4));
            (material(c.ground), c.kerb)
        }));
        let out = (sample, ground(x, z), footing(x, z).0, surface4(x, z));
        reset();
        out
    };
    let road = read(None, 0, 96);
    let edge = read(None, 0, 101);
    let pavement = read(None, 0, 104);
    assert_eq!(road.0, (ASPHALT, 0));
    assert_eq!(edge.0, (ASPHALT, 0));
    assert_eq!(pavement.0, (CONCRETE, 1));
    assert_eq!(read(Some(114), 160, 96), road, "a wider apron must not turn asphalt into a kerb");
    assert_eq!(read(Some(114), 127, 96), road, "a lower threshold must not cut into the roadway");
    assert_eq!(read(Some(114), 127, 101), edge, "a surveyed road edge stays asphalt past the raster boundary");
    assert_eq!(read(Some(114), 127, 104), pavement, "the sidewalk keeps its slope below the door");
    let yard = read(None, 0, 160);
    let reclaimed = read(Some(178), 127, 160);
    assert!(reclaimed.1 < yard.1);
    assert_eq!(reclaimed.0, (CONCRETE, 1));
}

#[test]
fn a_kerb_crossing_a_blended_grass_corner_keeps_its_grade_and_footing() {
    for placed in [false, true] {
        reset();
        if placed {
            let mut site = crate::houses::Site::level([800, 1230], 0, 118);
            site.streets = 1;
            for (id, [x, z], foot, turn) in landmarks::raise(&[site]) {
                assert_eq!(hero(id, x, z, foot, turn), 1);
            }
        }
        STATE.with(|s| *s.room.borrow_mut() = pack());
        assert_eq!(load(), 1);
        assert_eq!(take_kerbs(&[(false, vec![[0, 109], [600, 109]])]), 1);
        STATE.with(|s| state_with_mut(&s.packs, |packs| {
            let p = &mut packs[0];
            for (i, j) in [(29, 21), (29, 22), (30, 22)] {
                p.class[j * 128 + i] = GRASS_HERE;
            }
        }));
        STATE.with(|s| state_with_ref(&s.packs, |packs| {
            let (x, z) = (150, 109);
            let p = &packs[0];
            assert_eq!(p.class[p.cell(x, z).unwrap()] & 7, PAVEMENT);
            assert_eq!(p.surface(x, z).0 & 7, GRASS_HERE);
            let c = column(packs, x, z, 1);
            assert_eq!((material(c.ground), c.kerb), (CONCRETE, 1));
            assert_eq!(c.g, p.ground(x, z));
            assert_eq!(footing(x, z), (c.g + 2, true, 0));
        }));
    }
    reset();
}

/// A street lamp near its front goes on standing: over the pavement a whole building has its own bays and awnings and no more.
#[test]
fn a_lamp_stands_before_a_whole_building() {
    let post = [300, 160, 185, 300, 239, 185, 12, i32::from(kind(STEEL, grey(4)))];
    let mut bytes = pack();
    bytes.extend(b"SFST");
    bytes.extend(1u32.to_le_bytes());
    bytes.extend(post.iter().flat_map(|v| v.to_le_bytes()));
    reset();
    landmarks(true);
    let mut site = crate::houses::Site::level([2300, 2000], 0, 160);
    site.streets = 1;
    for (id, [x, z], foot, turn) in landmarks::raise(std::slice::from_ref(&site)) {
        assert_eq!(hero(id, x, z, foot, turn), 1);
    }
    STATE.with(|st| state_with_mut(&st.room, |b| *b = bytes));
    assert_eq!(load(), 1);
    assert!((200..215).any(|z| kind_single(300, 200, z) != 0), "the building is there");
    let stands = (170..235).filter(|&y| kind_single(300, y, 185) != 0).count();
    assert_eq!(stands, 65, "cells of a post 1.5 m before it");
    reset();
}

/// And a neighbour that comes up to the lot's side is there as high as its roof beside that, not as high as it is elsewhere.
#[test]
fn a_neighbours_roof_goes_on_to_the_side_of_the_lot() {
    let mut site = crate::houses::Site::level([4080, 2000], 0, 0);
    (site.width, site.depth, site.streets) = (400, 800, 1);
    reset();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = pack()));
    assert_eq!(load(), 1);
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let pack = &mut packs[0];
        for j in 40..80 { for i in 70..80 { pack.top[j * 128 + i] = 230; } }
        // (Its bounds are wider than its side here, as those of a building set askew are.)
        pack.buildings[0].high[0] = 420;
        pack.line_up(&[site.lot_lines()]);
        for z in [215, 300, 385] {
            assert_eq!((pack.top(398, z), pack.top(404, z)), (Some(230), Some(230)));
            assert!(pack.point_inside(&pack.buildings[0], 406, z), "it has come up to the lot");
        }
        assert_eq!(pack.top(300, 300), Some(260));
    }));
    reset();
}

/// What stands ahead of a body (#2498) is read a column at a time, and remembered: it says what asking each cell says, on a
/// wall nobody has touched, looked at again from a little higher, and once somebody has cut a hole in it.
#[test]
fn columns_ahead_say_what_each_cell_says() {
    use crate::{Edit, bodies::Ground};
    reset();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = pack()));
    assert_eq!(load(), 1);
    let mut ground = Ground::new();
    // From the yard into the house's wall at z 200, and along it.
    let looks = [([300.5, 170.5], [0.0, 1.0]), ([180.5, 196.5], [0.8, 0.6]), ([190.5, 210.5], [1.0, 0.0])];
    let mut seen = [0; 2];
    for cut in [false, true] {
        if cut {
            ground.push(Edit::Rows((195..206).flat_map(|z| (180..200).map(move |y| Run { x0: 290, x1: 310, y, z, kind: 0 })).collect()), false, None);
        }
        for (from, way) in looks {
            for y0 in [100, 103, 131, 160, 100] {
                let mut out = Vec::new();
                ground.world_columns(from, y0, way, 60, 3, 2.0, &mut out);
                assert_eq!(out.len(), 60 * 3 * 3);
                for (n, &word) in out.iter().enumerate() {
                    let (lane, step, w) = (n / 180, n / 3 % 60, n % 3);
                    let aside = (lane as f64 - 1.0) * 2.0;
                    let x = (from[0] + way[0] * step as f64 - way[1] * aside).floor() as i32;
                    let z = (from[1] + way[1] * step as f64 + way[0] * aside).floor() as i32;
                    for bit in 0..32 {
                        let y = y0 + (w * 32) as i32 + bit;
                        let stands = crate::kinds::material(ground.kind_no_alloc(x, y, z)) != 0;
                        assert_eq!(word >> bit & 1 != 0, stands, "cut {cut}, {x} {y} {z}");
                        seen[stands as usize] += 1;
                    }
                }
            }
        }
    }
    assert!(seen[0] > 10_000 && seen[1] > 10_000, "{seen:?}");
    reset();
}

/// A landmark's coarse cells lie over its fine ones (#1867): a coarse column is named by its middle, and adding half a
/// cell to that again read the next cell, so every landmark stood a coarse cell too far west and north at every level.
#[test]
fn a_landmark_stands_in_one_place_at_every_level() {
    use crate::landmarks::{self as l, LandmarkBrick, LandmarkPack, LandmarkVolume};
    const AT: [i32; 3] = [64, 320, 64];
    let steel = kind(STEEL, 5);
    // A wall askew to the grid, one cell thick, with a ledge.
    let wall = |x: i32, y: i32, z: i32| (0..40).contains(&y) && (3..45).contains(&z) && (x == 11 + z / 5 || y == 21 && x == 9 + z / 5);
    let volume = |step: i32| {
        let mut bricks = std::collections::BTreeMap::new();
        for (x, y, z) in (0..48).flat_map(|x| (0..48).flat_map(move |y| (0..48).map(move |z| (x, y, z)))).filter(|&(x, y, z)| wall(x, y, z)) {
            let [a, b, c] = [x / step, y / step, z / step];
            bricks.entry([a / 4, b / 4, c / 4]).or_insert([0; 64])[LandmarkBrick::bit_index(a as usize, b as usize, c as usize)] = steel;
        }
        LandmarkVolume::from_bricks(step as u16, bricks)
    };
    reset();
    landmarks(true);
    let made = LandmarkPack {
        id: 10001, flags: 0, reach: [0., 0., 0., 4.8, 4.8, 4.8], night: [0.; 12], volumes: [1, 2, 4, 8].map(volume).into(),
        owns_grid: None, surface_grid: None, tread_grid: None, mask_grid: None, decks: vec![], shapes: None, house: None,
    };
    assert_eq!(l::load(&made.encode_lnd1()), 1);
    assert_eq!(hero(10001, AT[0], AT[2], AT[1], 0), 1);
    STATE.with(|st| state_with_mut(&st.room, |b| *b = pack()));
    assert_eq!(load(), 1);
    let mut s = Scratch::new();
    for lod in 0..4 {
        let size = 1 << lod;
        // Both ways the world reads a column: a sector made whole, and one column at a time.
        let low = AT.map(|v| (v >> lod).div_euclid(64) * 64);
        s.start(low[0] / 64, low[1] / 64, low[2] / 64, lod);
        make_base(&mut s);
        STATE.with(|st| state_with_ref(&st.packs, |packs| {
            let mut solid = 0;
            // One coarse cell round the landmark too, as far as this sector goes: where a shifted one would stand.
            for cell in (-1..48 / size + 1).flat_map(|a| (-1..48 / size + 1).flat_map(move |b| (0..48 / size).map(move |c| [a, c, b]))) {
                let from = cell.map(|v| v * size);
                let want = (0..size).any(|i| (0..size).any(|j| (0..size).any(|k| wall(from[0] + i, from[1] + j, from[2] + k))));
                let [x, y, z] = [0, 1, 2].map(|i| AT[i] + from[i]);
                let c = column(packs, x + size / 2, z + size / 2, size);
                assert_eq!(kind_at(&c, x, y, z, size) == steel, want, "level {lod}, column at {cell:?}");
                let [i, j, k] = [x, y, z].map(|v| v >> lod);
                let (i, j, k) = (i - s.low[0], j - s.low[1], k - s.low[2]);
                if [i, j, k].iter().all(|v| (0..64).contains(v)) {
                    assert_eq!(s.cells[at(i as usize, j as usize, k as usize)] == steel, want, "level {lod}, sector at {cell:?}");
                    solid += i32::from(want);
                }
            }
            assert!(solid > 20, "level {lod}: {solid} cells seen in the sector");
        }));
    }
    l::drop_pack(10001);
    reset();
}

#[test]
fn reconstruction_keeps_kerb_outline_but_removes_generated_walls() {
    use crate::landmarks::{self as l, Grid2D, LandmarkPack, LandmarkVolume};
    reset();
    landmarks(true);
    let raw = pack();
    let mut cooked = Vec::new();
    write_bayc(&read(&raw).unwrap(), &mut cooked);
    let replacement = LandmarkPack {
        id: 10000, flags: l::FLAG_REPLACES_LOT, reach: [0., 0., 0., 20., 12., 20.],
        night: [0.; 12],
        volumes: vec![LandmarkVolume::from_bricks(1, [([0; 3], [kind(PLASTER, WHITE); 64])])],
        owns_grid: Some(Grid2D { u0_dm: 0, w0_dm: 0, step_dm: 1, nu: 200, nw: 200, data: vec![1; 40000] }),
        surface_grid: None, tread_grid: None, mask_grid: None, decks: vec![], shapes: None, house: None,
    };
    for bytes in [&raw, &cooked] {
        for offset in [None, Some(1), Some(0)] {
            reset();
            landmarks(true);
            if let Some(dx) = offset {
                assert_eq!(l::load(&replacement.encode_lnd1()), 1);
                assert_eq!(hero(10000, 200 + dx, 200, 140, 0), 1);
            }
            STATE.with(|st| st.room.borrow_mut().clone_from(bytes));
            assert_eq!(load(), 1);
            // A Cleave stops at the wall of whatever stands on the lot now, as it did before.
            assert!(building_at(300, 300).is_some(), "a cut would run on into the neighbour");
            STATE.with(|st| {
                let packs = st.packs.borrow();
                let p = &packs[0];
                assert!(p.outline_idx(300, 199, true).is_some(), "sidewalk lost its boundary");
                assert_eq!(p.building_idx(300, 199).is_none(), offset == Some(0));
                assert_eq!(p.building_inside(300, 300).is_none(), offset == Some(0));
            });
            if offset == Some(0) {
                street_faces::bay_street_faces_local(300, 160);
                assert_eq!(street_faces::bay_street_face_count(), 0, "generated facade survived");
            }
        }
    }
    reset();
}

#[test]
fn surveyed_open_lot_does_not_grow_walls_in_raw_or_cooked_tiles() {
    // Same sloping parcel as pack(), but lidar saw bare ground all the way across it.
    let top = 64 + 65 * 65 * 2;
    let offset = |i: usize, j: usize| top + 2 * (j * 128 + i);
    let survey = |height: fn(usize, usize) -> i16| {
        let mut raw = pack();
        for j in 40..80 {
            for i in 40..80 {
                let k = offset(i, j);
                raw[k..k + 2].copy_from_slice(&height(i, j).to_le_bytes());
            }
        }
        raw
    };
    let mut raw = survey(|i, _| 100 + i as i16);
    let mut cooked = Vec::new();
    clear();
    write_bayc(&read(&raw).unwrap(), &mut cooked);
    for bytes in [&raw, &cooked] {
        clear();
        let p = read(bytes).unwrap();
        assert_eq!(p.buildings.len(), 1, "preserve survey row numbers");
        assert!(p.building_idx(300, 300).is_none(), "ground-only footprint became a house");
        assert!(p.building_idx(300, 199).is_none(), "wall projection survived");
        STATE.with(|st| state_with_mut(&st.room, |r| r.clone_from(bytes)));
        assert_eq!(load(), 1);
        street_faces::bay_street_faces_local(300, 160);
        assert_eq!(street_faces::bay_street_face_count(), 0, "street facade survived");
        let ptr = wall_planes::bay_wall_field(300, 160);
        // SAFETY: the field header ends with the offset of the first wall.
        let first = unsafe { *ptr.add(3) } as usize;
        assert_eq!(first, wall_planes::bay_wall_field_words(), "wall plane survived");
    }
    clear();

    // Missing or contradictory evidence must keep the footprint. Even one surveyed
    // eave or a surviving roof section rules out an entirely open lot.
    let stands = |bytes: &[u8]| read(bytes).unwrap().building_inside(300, 300).is_some();
    assert!(stands(&survey(|_, _| NONE)), "a survey gap is not ground");
    assert!(stands(&survey(|i, _| if i < 50 { NONE } else { 100 + i as i16 })), "sparse survey");
    assert!(stands(&survey(|i, _| 110 + i as i16)), "low elevated surface");
    assert!(stands(&survey(|i, j| {
        if (45..50).contains(&j) && (55..60).contains(&i) { 240 } else { 100 + i as i16 }
    })), "surviving roof");
    let first_vertex = top + 128 * 128 * 4 + 24;
    let mut clipped = raw.clone();
    for vertex in [1, 2] {
        let k = first_vertex + 12 * vertex;
        clipped[k..k + 4].copy_from_slice(&680i32.to_le_bytes());
    }
    for j in 40..80 {
        for i in 80..128 {
            let k = offset(i, j);
            clipped[k..k + 2].copy_from_slice(&(100 + i as i16).to_le_bytes());
        }
    }
    assert!(stands(&clipped), "a roof may stand across the seam");
    raw[first_vertex + 8..first_vertex + 12].copy_from_slice(&(3i32 | 128 | 220 << 8).to_le_bytes());
    assert!(stands(&raw), "surveyed eave");

    // The cook doesn't have the full survey. The same cached bytes must
    // still work if a review is absent or names a slightly different row.
    let mut cooked = Vec::new();
    write_bayc(&read(&clipped).unwrap(), &mut cooked);
    for tile in [&clipped, &cooked] {
        for (lots, reviewed) in [(vec![[200, 200, 680, 400]], true), (vec![[200, 200, 681, 400]], false), (vec![], false)] {
            let rules = PlaceRules { cleared_lots: lots, ..PlaceRules::default() };
            STATE.with(|st| *st.room.borrow_mut() = rules.encode_wrl1());
            assert_eq!(load_rules(), 0);
            STATE.with(|st| st.room.borrow_mut().clone_from(tile));
            assert_eq!(load(), 1);
            assert_eq!(building_at(300, 300).is_none(), reviewed);
            assert_eq!(street_probe(300, 199)[3] == 0, reviewed, "wall projection");
            assert_eq!(drop(0, 0, 10), 0);
        }
    }
    reset();
}

#[test]
fn recycle_pack_holds_two_downtown_l0_packs() {
    reuse_packs(false);
    reuse_packs(true);
    let make_l0 = || Pack {
        cooked: true,
        gstep: 10,
        gw: 251,
        tw: 532,
        // ~2.15 MiB cooked L0 pack (matching real downtown SF L0 rasters + building verts)
        ground: vec![0i16; 251 * 251],
        top: vec![0i16; 532 * 532],
        class: vec![0u8; 532 * 532],
        tint: vec![0u8; 532 * 532],
        under_leaf_road: vec![0u8; 532 * 532],
        walls: vec![0u16; 532 * 532],
        generated: false,
        verts: vec![[0i32; 3]; 12_000],
        ..Pack::default()
    };
    let p1 = make_l0();
    let p2 = make_l0();
    assert!(p1.heap_bytes() > 2 * 1024 * 1024, "expected >2 MiB L0 pack, got {}", p1.heap_bytes());
    recycle_pack(p1);
    recycle_pack(p2);
    let pooled = STATE.with(|st| state_with_ref(&st.spare_packs, |pool| pool.len()));
    assert_eq!(pooled, 2, "6 MiB recycle pool must keep both ~2.15 MiB downtown L0 packs");
    let got1 = spare_pack(10, 251, 532);
    let got2 = spare_pack(10, 251, 532);
    assert!(got1.top.capacity() >= 532 * 532 && got2.top.capacity() >= 532 * 532);
    reuse_packs(false);
}

fn with_pack(f: impl FnOnce()) {
    let bytes = pack();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    f();
    clear();
}

/// A coarse pack of the same place: a sample every 16 m, flat ground at 300, nothing standing.
fn coarse() -> Vec<u8> {
    let mut b: Vec<u8> = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 640, 160, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] {
        b.extend(v.to_le_bytes());
    }
    b.extend(std::iter::repeat_n(300i16.to_le_bytes(), 25).flatten());
    b
}

/// Marks as the page hands them over (sf/marks.ts): one covered square and the segments given.
fn take_marks(segs: &[[i32; 5]]) -> i32 {
    let mut words = vec![0x4b52_414d, 1, segs.len() as i32, 0, 0, 1000, 1000];
    for s in segs { words.extend(s); }
    let bytes: Vec<u8> = words.iter().flat_map(|w| w.to_le_bytes()).collect();
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
    marks()
}

#[test]
fn a_kerb_inside_a_lot_cannot_cut_the_walk() {
    let mut b = pack();
    let class = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    b[class + 22 * 128..class + 30 * 128].fill(YARD);
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), room(b.len()), b.len()); }
    assert_eq!(load(), 1);
    assert_eq!(take_kerbs(&[(false, vec![[0, 113], [600, 113]])]), 1);
    let mut s = Scratch::new();
    s.start(0, 1, 1, 0);
    make(&mut s);
    for z in 100..110 {
        assert_eq!(material(top(30, z)), CONCRETE);
        assert_eq!(material(s.cells[at(30, 107 - 64, (z - 64) as usize)]), CONCRETE);
    }
    assert_eq!(material(top(30, 96)), ASPHALT);
    clear();
}

#[test]
fn a_kerb_lays_road_only_beside_road() {
    // The pack's road ends at z 100 and its pavement runs to z 150. A kerb along z 102 settles the road's edge; one
    // along z 145, as along a paper street, has the bake's road 4.5 m away and lays none (#364).
    with_pack(|| {
        assert_eq!(take_kerbs(&[(false, vec![[0, 102], [600, 102]]), (false, vec![[0, 145], [600, 145]])]), 2);
        let asphalt = |z: i32| (0..600).filter(|&x| material(top(x, z)) == ASPHALT).count();
        let (edge, paper) = (asphalt(101), (138..145).map(asphalt).sum::<usize>());
        println!("asphalt columns on pavement: {edge} beside the road's kerb, {paper} beside the far one");
        assert!(edge > 500, "the kerb along the road's edge lays its road");
        assert_eq!(paper, 0, "a kerb with no road beside it laid asphalt on the pavement");
    });
    STATE.with(|st| state_with_mut(&st.kerbs, |k| *k = Kerbs::default()));
}

#[test]
fn a_flight_of_steps_rises_in_level_treads_of_two_cells() {
    // The pack's pavement (z 100 to 150) climbs two cells a metre along x. Marked as steps west of x 320, its top goes
    // up two cells at a time with level treads a metre deep between; east of it the pavement is ramped (#364).
    let mut b = pack();
    let class = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for j in 20..30 {
        for i in 0..64 {
            b[class + j * 128 + i] |= STEPS;
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), room(b.len()), b.len()); }
    assert_eq!(load(), 1);
    let flight: Vec<i32> = (5..315).map(|x| surface4(x, 125)).collect();
    assert!(flight.iter().all(|&y| y % 8 == 0), "a tread between whole pairs of cells");
    assert!(flight.windows(2).all(|w| w[1] == w[0] || w[1] == w[0] + 8), "each riser two cells up");
    let risers = flight.windows(2).filter(|w| w[1] != w[0]).count();
    assert!((29..=32).contains(&risers), "a rise of 62 cells over 31 m makes about 31 risers, not {risers}");
    assert!((330..600).any(|x| surface4(x, 125) % 4 != 0), "the pavement beyond the flight is ramped");
    // A kerb 4 cells into the flight settles its first samples as road: road, not a rail of steel.
    assert_eq!(take_kerbs(&[(false, vec![[0, 104], [600, 104]])]), 1);
    let settled = (0..315).flat_map(|x| (100..104).map(move |z| (x, z)));
    let (road, steel) = settled.clone().fold((0, 0), |(r, s), (x, z)| match material(top(x, z)) {
        ASPHALT => (r + 1, s),
        STEEL => (r, s + 1),
        _ => (r, s),
    });
    STATE.with(|st| state_with_mut(&st.kerbs, |k| *k = Kerbs::default()));
    assert!(road > 1000, "the kerb settles the flight's first samples as road ({road})");
    assert_eq!(steel, 0, "a step settled as road kept its mark and became a rail");
    clear();
}

#[test]
fn marks_say_where_the_bakes_paint_is_not_drawn() {
    // A dashed lane line along x at z = 100 in a square from 0 to 1000: the square is covered, nothing else is.
    assert_eq!(take_marks(&[[0, 100, 400, 100, 2]]), 1);
    assert!(marked_place(10, 10) && marked_place(999, 999));
    assert!(!marked_place(-1, 10) && !marked_place(10, 1000));
    // Bytes that are not marks are refused, and leave what was held.
    STATE.with(|st| state_with_mut(&st.room, |r| *r = vec![1, 2, 3, 4]));
    assert_eq!(marks(), -1);
    take_marks(&[]);
}

#[test]
fn bay_diagonal_edge_cleared_by_center_run() {
    use crate::scratch::tests::{ghosts, lifted};
    // The pack's house, square and then with its south wall slanted (its second corner moved from z 200 to 237),
    // lifted whole over a cut at y 200 as `Bodies::take` lifts it: nothing a far copy shows may stay in the air.
    let verts = 64 + 65 * 65 * 2 + 128 * 128 * 2 + 128 * 128 + 128 * 128 + 24;
    let mut all = 0;
    for slant in [None, Some(237i32)] {
        let mut b = pack();
        if let Some(z) = slant {
            b[verts + 16..verts + 20].copy_from_slice(&z.to_le_bytes());
        }
        let at = room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(load(), 1);
        let take = lifted([190, 200, 190], [410, 300, 410]);
        assert!(take.len() > 1000, "the house stands over the cut ({} rows)", take.len());
        for lod in 1..=2u32 {
            let t = ghosts(lod, &take);
            println!("{lod} times coarser, slant {slant:?}: the house lifted leaves {} of the {} cells it reached standing, {} holes, {} specks", t.ghosts, t.reached, t.holes, t.specks);
            all += t.ghosts + t.specks;
        }
        clear();
    }
    assert_eq!(all, 0, "cells of a far copy of the Bay stand in the air where everything they cover was lifted away");
}

#[test]
fn a_cell_chipped_from_a_bay_wall_leaves_far_copies_whole() {
    use crate::scratch::tests::finest;
    use crate::{Edit, fill, scratch::Run, tree::SIDE};
    with_pack(|| {
        // Cells of the pack house's walls and roof, well over the ground: the first solid cell along a few lines.
        let mut chips = Vec::new();
        for (y, z) in [(220, 300), (240, 260), (230, 330)] {
            let mut first = None;
            finest([190, y, z], [300, y + 1, z + 1], &[], |c| first = first.or(Some(c)));
            chips.extend(first);
        }
        let mut top = None;
        finest([300, 200, 300], [301, 300, 301], &[], |c| top = Some(c));
        chips.extend(top);
        assert!(chips.len() >= 3, "the pack house stands where it is looked for: {chips:?}");
        for c in chips {
            for lod in 1..=3u32 {
                let side = (SIDE as i32) << lod;
                let key = c.map(|v| v.div_euclid(side));
                let (mut chipped, mut whole) = (Scratch::new(), Scratch::new());
                fill(&mut whole, key[0], key[1], key[2], lod, &[]);
                fill(&mut chipped, key[0], key[1], key[2], lod, &[Edit::Runs(vec![Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }])]);
                let differ = whole.cells.iter().zip(&chipped.cells).filter(|(a, b)| a != b).count();
                assert_eq!(differ, 0, "{lod} times coarser: one cell chipped from the Bay house at {c:?} changed {differ} cells");
            }
        }
    });
}

#[test]
fn measured_asphalt_reads_darker_than_pavement() {
    // The aerial's brightest road (4) and its darkest (11), as the column and the sector draw them (#450, #1114):
    // both the city's one asphalt grey, 9, which is 0.86 - 8/14 * 0.8 = 0.40 of white, darker than the 0.66 of a
    // pavement's concrete (#a9a69f, march.ts); read as its own colour the aerial made streets as pale as that, and
    // stepped from 8 to 12 by the aerial it laid blotches across the lanes.
    let mut bytes = pack();
    let classes = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    let tints = classes + 128 * 128;
    // The pack's road (z under 100) measured: its tint is 4 west of x 320 and 11 east of it.
    for j in 0..20 {
        for i in 0..128 {
            bytes[classes + j * 128 + i] = ROAD | 128;
            bytes[tints + j * 128 + i] = if i < 64 { 4 } else { 11 };
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);
    let drawn = |x: i32, z: i32| {
        let g = ground(x, z);
        let mut s = Scratch::new();
        s.start(x.div_euclid(64), g.div_euclid(64), z.div_euclid(64), 0);
        make(&mut s);
        (top(x, z), s.cells[at(x.rem_euclid(64) as usize, g.rem_euclid(64) as usize, z.rem_euclid(64) as usize)])
    };
    for (x, grey) in [(100, MEASURED_ASPHALT), (500, MEASURED_ASPHALT)] {
        let (column, sector) = drawn(x, 50);
        assert_eq!((material(column), (column >> 8) as u8), (ASPHALT, grey), "the column's road at x {x}");
        assert_eq!((material(sector), (sector >> 8) as u8), (ASPHALT, grey), "the sector's road at x {x}");
    }
    clear();
}

#[test]
fn a_graded_road_is_no_terrace_in_cells_of_20_cm() {
    // The pack's road (z under 100) climbs 20% along x. In cells of 20 cm a coarse cell is what its middle is, so
    // the road's top snapped to whole cells and was drawn as terraces 20 cm high every metre (#1114): its top cell
    // is now graded, a quarter of the cell (5 cm) at a time, to the ground's plane.
    with_pack(|| {
        let mut s = Scratch::new();
        s.finer = true;
        s.start(2, 1, 0, 1);
        make(&mut s);
        // The drawn top of a sub-column (in eighths of a 20 cm cell from the world's floor), finer cells included.
        let top8 = |cx: usize, cz: usize, sx: usize, sz: usize| -> i32 {
            for y in (0..SIDE).rev() {
                let n = at(cx, y, cz);
                let cell = s.cells[n];
                if cell == 0 {
                    continue;
                }
                let Some(&b) = s.fine_of.get(&(n as u32)).filter(|_| cell & crate::kinds::FINE != 0) else {
                    return (64 + y as i32) * 8 + 8;
                };
                for sy in (0..8).rev() {
                    if s.fine[b as usize][sx + 8 * sz + 64 * sy] != 0 {
                        return (64 + y as i32) * 8 + sy as i32 + 1;
                    }
                }
            }
            panic!("air at column {cx}");
        };
        let mut worst = 0;
        let mut prev = None;
        for cx in 4..60 {
            for sx in 0..8 {
                let t = top8(cx, 25, sx, 4);
                let x = (256 + cx * 2) as f32 + (sx as f32 + 0.5) / 4.0;
                let near = surface4(x.floor() as i32, 51);
                assert!((t - near).abs() <= 1, "L1 lost its L0 column at x {x}: {t} vs {near}");
                let truth = (100.0 + x * 0.2 + 1.0) * 4.0; // eighths of 20 cm are quarters of 10 cm
                assert!((t as f32 - truth).abs() <= 3.0, "the drawn top at x {x} is {t} eighths, the ground's {truth}");
                if let Some(p) = prev {
                    worst = worst.max(t - p);
                }
                prev = Some(t);
            }
        }
        println!("the largest step along the road: {worst} eighths of 20 cm");
        assert!(worst <= 2, "a step of {worst} eighths (2.5 cm each) across a graded road in cells of 20 cm");
    });
}

#[test]
fn unmeasured_road_uses_measured_asphalt_not_own() {
    // An unmeasured ROAD sample (no bit 128, e.g. under a car or shadow in aerial imagery) must still use
    // MEASURED_ASPHALT instead of falling back to dark OWN (`col=0`), which left dark square blotches (#1114).
    let mut bytes = pack();
    let classes = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    let tints = classes + 128 * 128;
    for j in 0..20 {
        for i in 0..128 {
            bytes[classes + j * 128 + i] = ROAD;
            bytes[tints + j * 128 + i] = 0;
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);
    let g = ground(100, 50);
    let col = top(100, 50);
    assert_eq!((material(col), (col >> 8) as u8), (ASPHALT, MEASURED_ASPHALT));
    let mut s = Scratch::new();
    s.start(100i32.div_euclid(64), g.div_euclid(64), 50i32.div_euclid(64), 0);
    make(&mut s);
    let sec = s.cells[at(100i32.rem_euclid(64) as usize, g.rem_euclid(64) as usize, 50i32.rem_euclid(64) as usize)];
    assert_eq!((material(sec), (sec >> 8) as u8), (ASPHALT, MEASURED_ASPHALT));
    clear();
}

#[test]
fn a_graded_road_under_a_tree_crown_stays_graded_at_20_cm() {
    // An overhanging tree crown (`What::Crown`) several metres above a sloped road must not disable L1 grading
    // and punch a 20 cm terrace drop under the canopy (#1114).
    let mut bytes = pack();
    let tops = 64 + 65 * 65 * 2;
    let classes = tops + 128 * 128 * 2;
    for z in 12..24 {
        for x in 56..68 {
            let i = z * 128 + x;
            bytes[tops + 2 * i..tops + 2 * i + 2].copy_from_slice(&280_i16.to_le_bytes());
            bytes[classes + i] = if z < 20 { ROAD | CANOPY } else { PAVEMENT | CANOPY };
        }
    }
    // Move pack()'s trunk from (500, 500) to (300, 105) on the pavement beside the road (23 cells from z=82)
    // so `tree_what` actually produces `TreeWhat::Crown` over the road strip at z=82 (cz=41).
    let trunk_at = bytes.len() - 16;
    for (k, v) in [300i32, 105, 280, (48 << 8) | 2 | TRUNK_SPECIES_KNOWN].into_iter().enumerate() {
        bytes[trunk_at + k * 4..trunk_at + (k + 1) * 4].copy_from_slice(&v.to_le_bytes());
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);
    assert_eq!(street_probe(300, 82)[3], 3, "road column (300, 82) must be under What::Crown (tag 3)");
    let mut s = Scratch::new();
    s.finer = true;
    s.start(2, 1, 0, 1);
    make(&mut s);
    // x = 300 (cx = 22), z = 82 (cz = 41) lies inside the canopy-marked strip (x/5 = 60, z/5 = 16).
    let top8 = |cx: usize, cz: usize, sx: usize, sz: usize| -> i32 {
        // Read under the crown (y < 32 in this sector, road is around y = 16).
        for y in (0..32).rev() {
            let n = at(cx, y, cz);
            let cell = s.cells[n];
            if cell == 0 { continue; }
            let Some(&b) = s.fine_of.get(&(n as u32)).filter(|_| cell & crate::kinds::FINE != 0) else {
                return (64 + y as i32) * 8 + 8;
            };
            for sy in (0..8).rev() {
                if s.fine[b as usize][sx + 8 * sz + 64 * sy] != 0 {
                    return (64 + y as i32) * 8 + sy as i32 + 1;
                }
            }
        }
        panic!("air under crown at cx {cx}");
    };
    let mut worst: i32 = 0;
    let mut prev: Option<i32> = None;
    for cx in 18..30 {
        for sx in 0..8 {
            let t = top8(cx, 41, sx, 4);
            if let Some(p) = prev { worst = worst.max((t - p).abs()); }
            prev = Some(t);
        }
    }
    clear();
    assert!(worst <= 2, "a step of {worst} eighths under a tree crown at 20 cm");
}

#[test]
fn surveyed_kerbs_hold_at_40_cm_lod2() {
    // Surveyed kerbs must still override the raster ROAD/PAVEMENT boundary at LOD 2 (40 cm cells, 102-205 m) so
    // distant diagonal kerbs do not revert to 50 cm raster staircases (#1114).
    with_pack(|| {
        // Pack raster has ROAD for z < 100 and PAVEMENT for z >= 100. Shift the kerb south to z = 112.
        assert_eq!(take_kerbs(&[(false, vec![[0, 112], [600, 112]])]), 1);
        let mut s = Scratch::new();
        s.start(0, 0, 0, 2);
        make(&mut s);
        // Column cz = 26 covers z in [104, 108) (middle z = 106): raster is PAVEMENT, kerb settles it as ROAD.
        let cx = 25usize; // x = 102
        let cz = 26usize; // z = 106
        let mut found = 0u16;
        for y in (0..SIDE).rev() {
            let c = s.cells[at(cx, y, cz)];
            if c != 0 { found = c; break; }
        }
        assert_eq!(material(found), ASPHALT, "LOD 2 column inside surveyed kerb should be ROAD asphalt, got {}", material(found));
    });
}

#[test]
fn a_road_below_foliage_uses_nearby_measured_asphalt() {
    let mut class = vec![CANOPY; 32*32];
    let mut tint = vec![colour(6,5); 32*32];
    assert!(road_greys(&class,&tint,32).is_empty());
    for (i,grey) in [(0,5),(1,7),(31,10)] {
        class[i] = 128;
        tint[i] = grey;
    }
    assert_eq!(road_greys(&class,&tint,32), [6,10,7,7]);
}

#[test]
fn conservatory_replaces_the_whole_surveyed_crown_of_a_matched_trunk() {
    // Reproduce the western stem in 190_277: lidar merges the two mapped
    // palms and gives it a 6.4 m radius. Its east rim is outside both new crowns.
    let mut bytes = pack();
    let tops = 64 + 65 * 65 * 2;
    let classes = tops + 128 * 128 * 2;
    for z in 96..104 {
        for x in 96..114 {
            let i = z * 128 + x;
            bytes[tops + 2 * i..tops + 2 * i + 2].copy_from_slice(&415_i16.to_le_bytes());
            bytes[classes + i] = CANOPY | GRASS_HERE;
        }
    }
    let end = bytes.len();
    bytes[end - 8..end - 4].copy_from_slice(&415_i32.to_le_bytes());
    bytes[end - 4..].copy_from_slice(&((64_i32 << 8) | 4).to_le_bytes());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);
    let rim = || {
        let mut sector = Scratch::new();
        sector.start(8, 6, 7, 0);
        make(&mut sector);
        let mut leaves = 0;
        for x in 560..565 {
            for z in 496..506 {
                for y in 384..410 {
                    if material(sector.cells[at(x - 512, y - 384, z - 448)]) == LEAVES { leaves += 1; }
                }
            }
        }
        leaves
    };
    assert!(rim() > 0, "fixture must emit a raw crown at its rim");
    let owns_all = landmarks::OwnsCell { mode: landmarks::OWNS_ALL, a_dm: 0, b_dm: 0 }.pack();
    let lnd = landmarks::LandmarkPack {
        id: 9001,
        flags: 0,
        reach: [-50.0, 50.0, 0.0, 25.0, -50.0, 50.0],
        night: [0.0; 12],
        volumes: Vec::new(),
        owns_grid: Some(landmarks::Grid2D {
            u0_dm: -200,
            w0_dm: -100,
            step_dm: 10,
            nu: 40,
            nw: 60,
            data: vec![owns_all; 40 * 60],
        }),
        surface_grid: None,
        tread_grid: None,
        mask_grid: None,
        decks: Vec::new(),
        shapes: None, house: None,
    };
    assert_eq!(landmarks::load(&lnd.encode_lnd1()), 1);
    hero(9001, 624, 153, 200, 0);
    assert_eq!(rim(), 0, "the displaced lidar stem still has a second crown");
    landmarks::drop_pack(9001);
    clear();
}

#[test]
fn measured_crowns_have_openings_and_keep_the_trunk() {
    let tint = colour(6, 5);
    let mut c = Column { g: 0, road_top4: None, ground: kind(EARTH, OWN), kerb: 0,
        what: What::Crown { foot: 25, top: 70, lower: None, trunk: None, tint, edge: 0.9 }, fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY };
    let mut gaps = 0;
    let mut leaves = 0;
    for x in 0..90 {
        for y in 25..70 {
            match kind_at(&c, x, y, 35, 1) {
                0 => gaps += 1,
                value if material(value) == LEAVES => leaves += 1,
                _ => panic!("unexpected crown material"),
            }
        }
    }
    assert!(gaps > 300 && leaves > 300);
    c.what = What::Crown { foot: 25, top: 70, lower: None, trunk: Some([0, 62]), tint, edge: 0.0 };
    assert!((1..=62).all(|y| kind_at(&c, 0, y, 35, 1) == kind(WOOD, colour(2, 9))));
}

#[test]
fn a_surveyed_grade_has_quarter_cell_risers_on_both_sides_of_zero() {
    let ground = kind(ASPHALT, grey(5));
    let mut c = Column { g: 3, road_top4: Some(17), ground, kerb: 0,
        what: What::Open, fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY };
    let mut rows = Vec::new();
    grade_rows(&c, 4, 2, 0, &mut rows);
    assert_eq!(rows.len(), 4);
    assert!(rows.iter().all(|r| r.y == 16 && r.kind == ground && r.x0 == 16 && r.x1 == 20));
    c.g = -2;
    c.road_top4 = Some(-5);
    rows.clear();
    grade_rows(&c, 4, 2, -64, &mut rows);
    assert_eq!(rows.len(), 4);
    assert!(rows.iter().all(|r| r.y == -5 && r.kind == 0));
    // A pavement a cell over the ground: its ramp is over its kerb, carved from the kerb's top cell when the grade
    // is under it and laid on it when over.
    c.g = 3;
    c.kerb = 1;
    c.road_top4 = Some(4 * 4 + 1);
    rows.clear();
    grade_rows(&c, 4, 2, 0, &mut rows);
    assert_eq!(rows.len(), 12);
    assert!(rows.iter().all(|r| r.y >= 17 && r.y < 20 && r.kind == 0));
    c.road_top4 = Some(5 * 4 + 2);
    rows.clear();
    grade_rows(&c, 4, 2, 0, &mut rows);
    assert_eq!(rows.len(), 8);
    assert!(rows.iter().all(|r| (r.y == 20 || r.y == 21) && r.kind == ground));
    // A tree's trunk stands in the kerb's top cell: the grade is not carved through it, nor laid over a trunk. A bush
    // standing on the ground's top cell keeps its foot too.
    c.what = What::Crown { foot: 25, top: 70, lower: None, trunk: Some([3, 40]), tint: 0, edge: 0.0 };
    for top4 in [4 * 4 + 2, 5 * 4 + 2] {
        c.road_top4 = Some(top4);
        rows.clear();
        grade_rows(&c, 4, 2, 0, &mut rows);
        assert!(rows.is_empty(), "{top4}: {} rows", rows.len());
    }
    c.kerb = 0;
    c.what = What::Crown { foot: 4, top: 20, lower: None, trunk: None, tint: 0, edge: 0.6 };
    c.road_top4 = Some(3 * 4 + 2);
    rows.clear();
    grade_rows(&c, 4, 2, 0, &mut rows);
    assert!(rows.is_empty(), "a bush's foot: {} rows", rows.len());
}

#[test]
fn a_far_sector_is_made_from_the_coarse_pack_and_a_pack_let_go_is_gone() {
    clear();
    for bytes in [pack(), coarse()] {
        let at = room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
        assert!(load() > 0);
    }
    // Near, the fine pack answers; in cells of 12.8 m the coarse one does, though the fine one is held.
    assert_eq!(ground(320, 320), 164);
    STATE.with(|st| state_with_ref(&st.packs, |p| {
        assert_eq!(column(p, 320, 320, 1).g, 164);
        assert_eq!(column(p, 320, 320, 128).g, 300);
    }));
    // The fine pack let go: the coarse one answers near too. Both let go: water, and the world is still the Bay's.
    assert_eq!(drop(0, 0, 10), 1);
    assert_eq!(ground(320, 320), 300);
    assert_eq!(drop(0, 0, 160), 0);
    assert_eq!(ground(320, 320), BED);
    assert!(on());
    clear();
}

#[test]
fn a_pack_is_read_and_bad_bytes_are_not() {
    assert!(read(&pack()).is_some());
    assert!(read(&pack()[..5000]).is_none());
    assert!(read(&[0u8; 64]).is_none());
    let mut wrong = pack();
    // A building that says it has more corners than there are.
    let rows = 64 + 65 * 65 * 2 + 128 * 128 * 4;
    wrong[rows + 4..rows + 8].copy_from_slice(&900i32.to_le_bytes());
    assert!(read(&wrong).is_none());
}

/// A pack with one painted wall on the house's first side: `cells` 6 wide, 5 high.
fn painted(cells: &[u8; 30]) -> Vec<u8> {
    let mut bytes = pack();
    bytes.extend(b"SFPT");
    bytes.extend(1u32.to_le_bytes());
    bytes.extend(0u32.to_le_bytes());
    bytes.extend(40i32.to_le_bytes());
    bytes.extend(6u16.to_le_bytes());
    bytes.extend(5u16.to_le_bytes());
    bytes.extend(cells);
    bytes
}

const SHOP_ROW: [i32; 12] = [0, 77, 12, 62, 34, 154, 1, 8, 1911, 2, 110, 1];

fn sff1(mut bytes: Vec<u8>, rows: &[[i32; 12]]) -> Vec<u8> {
    bytes.extend(b"SFF1");
    bytes.extend((rows.len() as u32).to_le_bytes());
    for word in rows.iter().flatten() {
        bytes.extend(word.to_le_bytes());
    }
    bytes
}

#[test]
fn sff1_optional_after_fixtures_and_paint_survives_cooking() {
    let mut both = pack();
    both.extend(b"SFST");
    both.extend(1u32.to_le_bytes());
    for word in [20i32, 100, 10, 20, 100, 30, 1, WIRE_DARK_KIND] {
        both.extend(word.to_le_bytes());
    }
    both.extend(&painted(&[colour(4, 7); 30])[pack().len()..]);
    let rows = [SHOP_ROW, [0, 77, 62, 98, -1, 158, 5, 0, 1911, 2, 110, 2],
        [3, 77, 0, 200, -1, 140, 0, 0, 1911, 2, 110, 0]];
    for raw in [pack(), painted(&[WHITE; 30]), both] {
        let mut plain = vec![];
        write_bayc(&read_bay1(&raw, true).unwrap(), &mut plain);
        let local = sff1(raw.clone(), &rows);
        STATE.with(|st| state_with_mut(&st.room, |r| *r = local));
        let len = cook(true);
        assert!(len > 0, "cook rejected local L0");
        let cooked = STATE.with(|st| state_with_ref(&st.cooked, Clone::clone));
        assert_eq!(cooked, sff1(plain.clone(), &rows));
        let mut replay = vec![];
        let p = read(&cooked).unwrap();
        write_bayc(&p, &mut replay);
        assert_eq!(replay, cooked);
        reuse_packs(true);
        recycle_pack(p);
        write_bayc(&read(&plain).unwrap(), &mut replay);
        reuse_packs(false);
        assert_eq!(replay, plain, "segments leaked from a recycled tile");
        assert!(read(&sff1(raw, &[])).is_none(), "empty trial uses no trailer");
    }
}

#[test]
fn sff1_rejects_bad_rows_and_trailing_bytes_raw_and_cooked() {
    let mut cooked = vec![];
    write_bayc(&read(&pack()).unwrap(), &mut cooked);
    for bytes in [pack(), cooked] {
        let mut good = sff1(bytes.clone(), &[SHOP_ROW]);
        assert!(read(&good).is_some());
        for end in bytes.len()+1..good.len() {
            assert!(read(&good[..end]).is_none(), "partial trailer {end}");
        }
        good.push(0);
        assert!(read(&good).is_none());
        good[bytes.len()+4..bytes.len()+8].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(read(&good).is_none());
        for (at, val) in [(0,-1),(0,4),(1,0),(2,-1),(3,12),(3,201),(4,-2),(4,11),(4,62),
                          (5,i32::MIN),(6,6),(7,23),(8,-1),(9,6),(10,i32::MAX),(11,3)] {
            let mut bad = SHOP_ROW;
            bad[at] = val;
            assert!(read(&sff1(bytes.clone(), &[bad])).is_none(), "{bad:?}");
        }
        for bad in [SHOP_ROW, [0,77,61,70,67,150,1,1,1911,2,110,1],
                    [0,77,1,5,-1,150,0,0,1911,2,110,1], [1,78,0,20,-1,150,0,0,1911,2,110,1]] {
            assert!(read(&sff1(bytes.clone(), &[SHOP_ROW, bad])).is_none(), "{bad:?}");
        }
    }
    let mut coarse = pack();
    coarse[16..20].copy_from_slice(&20i32.to_le_bytes());
    assert!(read(&sff1(coarse, &[SHOP_ROW])).is_none());
}

#[test]
fn photographs_give_a_house_one_wall_colour_not_a_mosaic() {
    let (cream, sky, window) = (colour(4, 7), colour(16, 1), colour(16, 6));
    // Mostly cream, windows dark, a few cells of whatever stood before the wall: the house is cream throughout.
    let mut cells = [cream; 30];
    cells[..3].copy_from_slice(&[window; 3]);
    cells[3..6].copy_from_slice(&[sky, colour(8, 2), 0]);
    let p = read(&painted(&cells)).unwrap();
    assert_eq!(p.buildings[0].wall, kind(PLASTER, cream));
    // Cells that do not agree (under three in ten of the light ones on any colour) say nothing.
    let mosaic: [u8; 30] = std::array::from_fn(|i| colour(i as u8 % 24, [0, 1, 2, 3, 7][i / 6]));
    assert_eq!(read(&painted(&mosaic)).unwrap().buildings[0].wall, kind(PLASTER, WHITE));
    // White, or dark cells alone (windows, shade), say nothing either.
    let mut white = [WHITE; 30];
    white[..6].copy_from_slice(&[cream; 6]);
    assert_eq!(painted_colour([&white[..]].into_iter()), None);
    assert_eq!(painted_colour([&cells[..]].into_iter()), Some(cream));
    assert_eq!(read(&painted(&[window; 30])).unwrap().buildings[0].wall, kind(PLASTER, WHITE));
    let bytes = painted(&cells);
    assert!(read(&bytes[..bytes.len() - 1]).is_none());
}

#[test]
fn photographs_as_evidence_name_the_wall_and_the_glass_and_an_unmarked_row_reads_as_before() {
    let cream = colour(4, 7);
    let cells = [cream; 30];
    // The trim's kind is the row's fourth number; the 16 bits over it are the evidence.
    let trim_at = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 12;
    let with = |bits: u32| {
        let mut bytes = painted(&cells);
        let trim = kind(PLASTER, grey(3)) as u32 | bits << 16;
        bytes[trim_at..trim_at + 4].copy_from_slice(&trim.to_le_bytes());
        read(&bytes).unwrap()
    };
    // No evidence: the paint's majority stands, as it did, and the windows keep their rule.
    let plain = read(&painted(&cells)).unwrap();
    assert_eq!((plain.buildings[0].wall, plain.buildings[0].trim, plain.buildings[0].glass), (kind(PLASTER, cream), kind(PLASTER, grey(3)), None));
    assert_eq!(with(0).buildings[0].wall, plain.buildings[0].wall);
    // A measured wall is the row's own kind (the bake wrote the photographs' colour there), over the paint's.
    let measured = with(1);
    assert_eq!((measured.buildings[0].wall, measured.buildings[0].trim), (kind(PLASTER, WHITE), kind(PLASTER, grey(3))));
    // A measured glass share of 0.35 makes the upper windows that share of the bay's wall (the pack's house: a
    // storey of 32 cells and a bay of 30); none at all keeps the rule's, and the pier never goes under 0.3 m.
    let glassy = with(1 << 8 | 35 << 1);
    let b = &glassy.buildings[0];
    assert_eq!(b.glass, Some(0.35));
    assert!((measured_half(b, 8, b.storey - 5).unwrap() - 0.35 * 30.0 * 32.0 / 38.0).abs() < 1e-4);
    assert_eq!(measured_half(&plain.buildings[0], 8, 27), None);
    assert_eq!(measured_half(&with(1 << 8 | 100 << 1).buildings[0], 8, 27), Some(12.0));
}

#[test]
fn an_unsurveyed_eave_is_the_middle_of_five_readings_not_one_spike() {
    let mut p = read(&pack()).unwrap();
    // The house's roof is 260 throughout; one reading of it 0.4 m in from its north side stands at 300.
    assert_eq!(p.top(300, 204), Some(260));
    p.top[40 * 128 + 60] = 300;
    assert_eq!(p.top(300, 204), Some(300));
    assert_eq!(p.eave_near([300.0, 200.0], [0.0, 1.0]), Some(260));
}

#[test]
fn short_edges_between_corniced_bays_carry_the_cornice() {
    // A front of three bays, 1.2 m each, joined by 0.4 m edges the bake gave no detail; and a 0.4 m edge turning
    // the corner onto a side with no cornice keeps none.
    let corniced = |eave: i32| 3 | 2 << 24 | 128 | eave << 8;
    let mut ring = [[0, 0, corniced(300)], [12, 0, 0], [16, 0, corniced(320)], [28, 0, 0], [32, 0, corniced(300)],
        [44, 0, 0], [48, 0, 1], [48, 40, 1], [0, 40, 4 | 1]];
    join_cornices(&mut ring);
    for i in [1, 3] {
        assert_eq!(ring[i][2] & (3 | 2 << 24 | 128), 3 | 2 << 24 | 128, "edge {i}");
    }
    assert_eq!(ring[1][2] >> 8 & 0xffff, 310);
    assert_eq!(ring[5][2], 0);
    assert_eq!(ring[8][2], 4 | 1);
}

#[test]
fn a_street_fixture_spans_its_cells_and_rejects_a_truncated_record() {
    let mut bytes = pack();
    bytes.extend(b"SFST");
    bytes.extend(1u32.to_le_bytes());
    for n in [120, 180, 120, 120, 265, 120, 12, kind(STEEL, OWN) as i32] {
        bytes.extend(n.to_le_bytes());
    }
    let p = read(&bytes).unwrap();
    assert!(p.fixture_spans(120,120,1).iter().any(|s| s.low <= 180 && s.high >= 265 && s.rod[7] == kind(STEEL,OWN) as i32));
    assert!(p.fixture_spans(125,120,1).is_empty());
    assert!(p.highs.iter().copied().max().unwrap() >= 265);
    bytes.pop();
    assert!(read(&bytes).is_none());
}

#[test]
fn a_cable_occupies_only_the_subcells_its_radius_reaches() {
    let span = FixtureSpan { low: 31, high: 33, rod: [10,32,20, 30,32,20, 3, STEEL as i32] };
    let mut runs = Vec::new();
    span.cable_rows(15,20,0,&mut runs);
    let count: i32 = runs.iter().map(|r| r.x1-r.x0).sum();
    assert!(count > 0 && count < 64);
    assert!(runs.iter().all(|r| r.z == 80 && (127..=128).contains(&r.y)));
    runs.clear();
    span.cable_rows(15,22,0,&mut runs);
    assert!(runs.is_empty());
}

#[test]
fn the_ground_follows_the_samples_and_what_no_pack_holds_is_water() {
    with_pack(|| {
        assert!(on());
        assert_eq!(ground(0, 0), 100);
        assert_eq!(ground(100, 300), 120);
        assert_eq!(ground(105, 300), 121);
        assert_eq!(ground(-50, 0), BED);
        assert_eq!(ground(5000, 5000), BED);
    });
    assert!(!on());
}

#[test]
fn a_house_stands_where_its_outline_is_with_a_roof_and_windows() {
    with_pack(|| {
        // On its roof inside, on the ground outside; the pavement is a kerb over the road.
        assert_eq!(footing(300, 300).0, 261);
        assert_eq!(footing(100, 50).0, ground(100, 50) + 1);
        assert_eq!(footing(100, 120).0, ground(100, 120) + 2);
        let mut s = Scratch::new();
        let mut kinds = std::collections::HashMap::new();
        for sy in 1..5 {
            for (sx, sz) in [(3, 3), (4, 3), (3, 4), (4, 4), (5, 5), (6, 6), (3, 2), (2, 3)] {
                s.start(sx, sy, sz, 0);
                make(&mut s);
                for &c in &s.cells {
                    *kinds.entry(material(c)).or_insert(0) += 1;
                }
            }
        }
        for m in [PLASTER, GLASS, ROOFING, CONCRETE] {
            assert!(kinds.get(&m).copied().unwrap_or(0) > 50, "material {m}: {kinds:?}");
        }
        // Every sector with something in it is within the span, at every coarseness.
        for lod in 0..6 {
            let size = 64 << lod;
            for sx in -1..=640 / size {
                for sz in -1..=640 / size {
                    let (lo, hi) = span(sx, sz, lod);
                    for sy in [lo - 1, hi + 1] {
                        s.start(sx, sy, sz, lod);
                        make(&mut s);
                        let full = s.cells.iter().filter(|&&c| c != 0).count();
                        assert!(if sy < lo { full == s.cells.len() } else { full == 0 }, "lod {lod} sector {sx} {sy} {sz}: {full} cells, span {lo} to {hi}");
                    }
                }
            }
        }
    });
}

#[test]
fn road_trunks_floating_canopy_and_road_stop_signs_are_cleaned() {
    let mut bytes = Vec::new();
    let (gw, tw) = (5i32, 32i32);
    // Header: 64 bytes; gstep=80, gw=5 (320 cells), tstep=10, tw=32 (320 cells), 0 buildings, 0 verts, 1 trunk on road
    let head = [0x3159_4142i32, 1, 0, 0, 80, gw, 0, 0, 10, tw, 0, 0, 0, 0, 1, 0];
    for w in head { bytes.extend(w.to_le_bytes()); }
    for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
    let mut top = vec![100i16; (tw * tw) as usize];
    let mut cls = vec![ROAD; (tw * tw) as usize];
    // Right half (x >= 160) is pavement; left half (x < 160) is road.
    for j in 0..tw {
        for i in 16..tw { cls[(j * tw + i) as usize] = PAVEMENT; }
    }
    // Put floating canopy (tall=60, no trunk nearby) on pavement at (280, 280), and a trunk on road at (100, 100).
    cls[(28 * tw + 28) as usize] = PAVEMENT | CANOPY;
    top[(28 * tw + 28) as usize] = 160;
    cls[(10 * tw + 10) as usize] = ROAD | CANOPY;
    top[(10 * tw + 10) as usize] = 220;
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![0u8; (tw * tw) as usize]);
    // 1 trunk standing on road at (100, 100)
    for v in [100i32, 100, 220, 2] { bytes.extend(v.to_le_bytes()); }
    // SFST: 1 stop sign post + 1 octagon bar standing on road at (140, 140), 2 m from pavement at x=160
    bytes.extend(b"SFST");
    bytes.extend(2u32.to_le_bytes());
    for v in [140i32, 100, 140, 140, 127, 140, 5, kind(STEEL, grey(9)) as i32] { bytes.extend(v.to_le_bytes()); }
    for v in [136i32, 124, 140, 144, 124, 140, 5, kind(STEEL, colour(0, 4)) as i32] { bytes.extend(v.to_le_bytes()); }

    let pack = read(&bytes).expect("valid pack");
    // Road trunk was not added to stems.
    assert!(pack.stems.is_empty(), "road trunk should be skipped");
    // Stop sign moved off ROAD onto PAVEMENT (x >= 160).
    assert_eq!(pack.fixtures.len(), 2);
    assert!(pack.fixtures[0][0] >= 160 && pack.surface(pack.fixtures[0][0], pack.fixtures[0][2]).0 & 7 == PAVEMENT);
    assert_eq!((pack.fixtures[1][0] + pack.fixtures[1][3]) / 2, pack.fixtures[0][0]);
    // Trunkless tall floating canopy at (285, 285) becomes Open.
    let packs = [pack];
    let c = column(&packs, 285, 285, 1);
    assert!(matches!(c.what, What::Open), "trunkless tall canopy should not float");
}

#[test]
fn faceted_bays_get_windows_without_double_bays_or_floating_cornices() {
    // An 8-vertex house with a surveyed 3-sided bay front whose angled facets were left unmarked by erosion.
    let mut ring = [
        [0, 0, 3], [20, 0, 0], [32, -8, 0], [44, 0, 0], [64, 0, 3],
        [64, 80, 1], [0, 80, 1], [0, 40, 4 | 1],
    ];
    propagate_fronts(&mut ring);
    assert!(ring[1][2] & 3 == 3 && ring[2][2] & 3 == 3 && ring[3][2] & 3 == 3, "bay facets inherit street facing");
    assert!(ring_has_surveyed_bays(&ring), "surveyed bay geometry detected to prevent double bay extrusion");
    // An outer ring with zero open faces gets its longest edge opened so no house is a blind concrete box.
    let mut blind = [[0, 0, 0], [50, 0, 0], [50, 30, 0], [0, 30, 4]];
    propagate_fronts(&mut blind);
    assert!(blind[0][2] & 1 != 0 && blind[2][2] & 1 != 0, "blind building opens longest walls");
    // Narrow 1.4 m street-facing bay facet centers a real glass sash window (undivided sash glass at pane, meeting rail in trim).
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, grey(2)), glass: None,
        storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 1, base: 100,
        has_surveyed_bays: true, guessed_wall: false, eave_med: 180, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    let p_pane = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 5.0, round: 23.0, long: 14.0, looks: 3, side: 1, on: [5.0, 0.0] };
    assert_eq!(material(front(&b, &p_pane, 48, 96, 48, 1.5, 1, false)), GLASS);
    let p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 7.0, round: 25.0, long: 14.0, looks: 3, side: 1, on: [7.0, 0.0] };
    assert_eq!(material(front(&b, &p, 48, 96, 48, 1.5, 1, false)), GLASS);
    assert_eq!(front(&b, &p, 49, 96, 49, 1.5, 1, false), b.trim);
    // Stepped/pitched What::By suppresses protruding 40 cm white cornice slabs that would float mid-wall.
    let p_by = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 3.0, along: 10.0, round: 10.0, long: 20.0, looks: 3 | (2 << 24), side: 1, on: [10.0, 0.0] };
    let c_stepped = Column {
        g: 100, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 0,
        what: What::By(&b, p_by, 140, true, None), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
    };
    assert_eq!(kind_at(&c_stepped, 10, 141, -3, 1), 0, "stepped roof must not float cornice mid-wall");
    // Living green roofs and glass roofs render as GRASS / GLASS rather than grey ROOFING shingles.
    let c_green = Column {
        g: 100, road_top4: None, ground: kind(GRASS, OWN), kerb: 0,
        what: What::In(&b, p, RoofColumn { roof: 180, tint: colour(8, 5), pitched: false, wall_top: 180, step_below: i32::MAX, step_far: 1e9 }, false), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
    };
    assert_eq!(material(kind_at(&c_green, 10, 180, 10, 1)), GRASS);
    // 2-story Outer Sunset house (5.9 m tall, storey 34): floor 1 must get real GLASS windows below its cornice,
    // never an orphan white sill on a blank wall (#60).
    let sunset = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(6, 7)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 34, module: 30, home: true, special: 0, ground_floor: 0, seed: 2, base: 585,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 643, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    let p_sun = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 22.0, round: 22.0, long: 48.0, looks: 3, side: 1, on: [22.0, 0.0] };
    let glass_cells = (34..58).filter(|&up| material(front(&sunset, &p_sun, up, 58, up, 1.5, 1, false)) == GLASS).count();
    assert!(glass_cells >= 8, "2-story 5.8 m house floor 1 should have real windows, got {glass_cells}");
    // Stepped-back 2nd-floor wall behind a lower wing (probe.far = 18.0 >= 3.0) still gets windows on floor >= 1!
    let p_setback = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 18.0, along: 22.0, round: 22.0, long: 48.0, looks: 3, side: 1, on: [22.0, 0.0] };
    let c_setback = Column {
        g: 585, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 0,
        what: What::In(&sunset, p_setback, RoofColumn { roof: 643, tint: 0, pitched: false, wall_top: 643, step_below: 611, step_far: 1.6 }, false), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
    };
    let setback_glass = (619..643).filter(|&y| material(kind_at(&c_setback, 22, y, 18, 1)) == GLASS).count();
    assert!(setback_glass >= 8, "stepped-back 2nd floor behind wing should have windows, got {setback_glass}");
}

#[test]
fn collapsed_front_lidar_and_garage_overlap_are_repaired() {
    // Reproduces the exact Outer Sunset fault (owner feedback on IMG_6768.png, #60):
    // (1) Front 1.0 m of building footprint has ground-level lidar dropouts (base+6) while interior is base+56..68,
    // (2) Single-cell +3.0 m rooftop spike, (3) Sloped roof rising from eave+0 to eave+14, (4) Garage+entry front.
    let mut bytes = Vec::new();
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    for v in [0x31594142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    // Building spans x=60..180, z=60..140 (base=100, storey=32); west front at x=60 faces street.
    for j in 12..28 {
        for i in 12..36 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            if i < 14 {
                // Front 1.0 m lidar dropout: ground-level returns (base + 6) that collapsed the front wall to 2.2 m!
                top[k] = 106;
            } else {
                // Sloped hip roof rising cleanly from 154 at front to 168 at ridge.
                top[k] = (154 + ((i - 14) * 4).min(14)) as i16;
            }
        }
    }
    // Single-cell rooftop antenna/vent spike (+3.0 m above surrounding roof).
    top[(20 * tw + 24) as usize] = 198;
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![grey(9); (tw * tw) as usize]);
    // Building record: first=0, count=4, wall=cream plaster, trim=white, storey=32, mod=28, home=1, base=100
    let style = 32 | (28 << 8) | (1 << 16);
    for v in [0i32, 4, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, style, 100] {
        bytes.extend(v.to_le_bytes());
    }
    // 4 corners: west front (60,140)->(60,60) has street + garage + entry + cornice (0xf << 24), NO eave bit!
    let front_looks: i32 = 3 | (0xf << 24);
    for [x, z, l] in [[60i32, 140, front_looks], [60, 60, 1], [180, 60, 1], [180, 140, 4 | 1]] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }
    let pack = read(&bytes).expect("valid pack");
    let packs = [pack];
    // 1. Collapsed front 1.0 m wall is restored up to the real ~5.4 m eave, never left as a 2.2 m stub!
    let c_front = column(&packs, 62, 100, 1);
    match c_front.what {
        What::In(_, _, RoofColumn { roof, .. }, _) => assert!(roof >= 150, "front wall collapsed to {roof}"),
        _ => panic!("expected What::In at front wall"),
    }
    // 2. Single-cell +3.0 m rooftop spike at (122, 102) is denoised down to the roof plane (~168).
    assert!(packs[0].top(122, 102).unwrap() <= 172, "rooftop spike survived: {:?}", packs[0].top(122, 102));
    // 3. Interior sloped roof voxels above the eave render as ROOFING, never flashing bright stucco risers!
    let c_slope = column(&packs, 92, 100, 1);
    assert_eq!(material(kind_at(&c_slope, 92, 158, 100, 1)), ROOFING, "sloped roof step flashed wall stucco");
    // 4. Garage header (over_ground = 23..30) directly above the garage door must NEVER cut a Floor-0 glass window!
    let p_gar = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 52.0, round: 52.0, long: 80.0, looks: front_looks, side: 0, on: [60.0, 88.0] };
    let b0 = &packs[0].buildings[0];
    let clipped_glass = (23..31).filter(|&y| material(front(b0, &p_gar, y, 56, y, 1.5, 1, false)) == GLASS).count();
    assert_eq!(clipped_glass, 0, "window clipped straight into top of garage door ({clipped_glass} cells)");
}

#[test]
fn residential_roof_end_corner_fins_are_flattened() {
    // Reproduces the 36th Ave corner fin artifact (#60): a residential front corner beside a side lightwell has a
    // ground-level dropout next to a 5.2 m front eave while the rear roof is 6.6 m, plus a 1-sample corner spike.
    let mut bytes = Vec::new();
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    for v in [0x31594142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 6, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    // L-shaped front corner: x=60..160, z=60..120 plus a narrow front corner stub x=60..70, z=120..125 (alley behind x=70..160)
    for j in 12..25 {
        for i in 12..32 {
            if j == 24 && i >= 14 { continue; }
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            top[k] = if i < 16 { 152 } else { 166 };
        }
    }
    // Front-right corner dropout (104) + adjacent 1-sample perimeter fin (168) sticking +1.6 m above the 152 eave.
    top[(24 * tw + 12) as usize] = 104;
    top[(24 * tw + 13) as usize] = 168;
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![grey(9); (tw * tw) as usize]);
    let style = 32 | (28 << 8) | (1 << 16);
    for v in [0i32, 6, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, style, 100] {
        bytes.extend(v.to_le_bytes());
    }
    for [x, z, l] in [
        [60i32, 125, 3], [60, 60, 1], [160, 60, 1], [160, 120, 1], [70, 120, 1], [70, 125, 4 | 1],
    ] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }
    let pack = read(&bytes).expect("valid pack");
    let corner_drop = pack.top(62, 122).expect("repaired corner");
    let corner_fin = pack.top(67, 122).expect("flattened fin");
    assert!(corner_drop <= 156, "corner dropout jumped to rear roof height: {corner_drop}");
    assert!(corner_fin <= 156, "1-sample perimeter roof-end fin survived: {corner_fin}");

    // A valid baked two-storey eave (160) behind a shallow 0.6 m lower bay shelf (137, rising to 160 at 1.2 m in)
    // must keep its 160 eave and never collapse to the 137 shelf.
    let mut bytes2 = Vec::new();
    for v in [0x31594142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
        bytes2.extend(v.to_le_bytes());
    }
    bytes2.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    let mut top2 = vec![NONE; (tw * tw) as usize];
    let mut cls2 = vec![PAVEMENT; (tw * tw) as usize];
    for j in 12..24 {
        for i in 12..28 {
            let k = (j * tw + i) as usize;
            cls2[k] = BUILT | PAVEMENT;
            top2[k] = if i < 14 { 137 } else { 160 };
        }
    }
    for t in top2 { bytes2.extend(t.to_le_bytes()); }
    bytes2.extend(&cls2);
    bytes2.extend(vec![grey(9); (tw * tw) as usize]);
    for v in [0i32, 4, kind(PLASTER, colour(6, 7)) as i32, kind(PLASTER, WHITE) as i32, style, 100] {
        bytes2.extend(v.to_le_bytes());
    }
    let baked_160: i32 = 3 | 128 | (160 << 8) | (15 << 24);
    for [x, z, l] in [[60i32, 120, baked_160], [60, 60, 1], [140, 60, 1], [140, 120, 4 | 1]] {
        for v in [x, z, l] { bytes2.extend(v.to_le_bytes()); }
    }
    let pack2 = read(&bytes2).expect("valid pack2");
    let kept_eave = (pack2.verts[0][2] >> 8) as i16 as i32;
    assert_eq!(kept_eave, 160, "shallow 0.6 m bay shelf collapsed valid 2-storey eave to {kept_eave}");
}

#[test]
fn road_standing_lamps_hydrants_and_poles_are_snapped_or_dropped_cleanly() {
    let mut bytes = Vec::new();
    let (gw, tw) = (5i32, 32i32);
    // Header: gstep=80, gw=5 (320 cells), tstep=10, tw=32 (320 cells), 1 building, 4 verts, 0 trunks
    let head = [0x3159_4142i32, 1, 0, 0, 80, gw, 0, 0, 10, tw, 0, 0, 1, 4, 0, 0];
    for w in head { bytes.extend(w.to_le_bytes()); }
    for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
    let top = vec![100i16; (tw * tw) as usize];
    // x < 220 is ROAD; x >= 220 is PAVEMENT (except z < 80, x >= 220 is GRASS_HERE for park road test).
    let mut cls = vec![ROAD; (tw * tw) as usize];
    for j in 0..tw {
        for i in 22..tw {
            cls[(j * tw + i) as usize] = if j < 8 { GRASS_HERE } else { PAVEMENT };
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![0u8; (tw * tw) as usize]);
    // Building sitting on pavement at x in [220, 290], z in [250, 310]: fixtures must not snap inside it.
    for w in [0i32, 4, kind(BRICK, OWN) as i32, kind(CONCRETE, OWN) as i32, 30, 100] {
        bytes.extend(w.to_le_bytes());
    }
    for v in [[220i32, 250, 3], [290, 250, 3], [290, 310, 3], [220, 310, 7]] {
        for w in v { bytes.extend(w.to_le_bytes()); }
    }

    let steel = kind(STEEL, grey(9)) as i32;
    let dark = kind(STEEL, grey(14)) as i32;
    let wood = kind(WOOD, colour(3, 0)) as i32;
    let white = kind(CONCRETE, grey(1)) as i32;
    let lamp = kind(LAMP, colour(3, 0)) as i32;

    let fixtures: Vec<[i32; 8]> = vec![
        // 1. Road-standing lamp at (185, 100, 140), 3.5 m west of pavement -> snaps to x >= 220, arm aims west (-x).
        [185, 100, 140, 185, 183, 140, 12, steel],
        [185, 179, 140, 198, 185, 140, 5, steel],  // originally aimed east (into sidewalk!)
        [198, 185, 140, 203, 185, 140, 12, lamp],
        // 2. Mid-intersection lamp at (50, 100, 140), 17 m from pavement -> mast, arm, head all dropped.
        [50, 100, 140, 50, 183, 140, 12, steel],
        [50, 179, 140, 50, 185, 153, 5, steel],
        [50, 185, 153, 50, 185, 158, 12, lamp],
        // 3. Existing sidewalk lamp at (224, 100, 200) + duplicate road lamp at (195, 100, 200) -> road one dropped.
        [224, 100, 200, 224, 183, 200, 12, steel],
        [224, 179, 200, 211, 185, 200, 5, steel],
        [211, 185, 200, 206, 185, 200, 12, lamp],
        [195, 100, 200, 195, 183, 200, 12, steel],
        [195, 179, 200, 182, 185, 200, 5, steel],
        [182, 185, 200, 177, 185, 200, 12, lamp],
        // 4. Fire hydrant on road at (200, 100, 100) -> body, nozzles, cap all snap to pavement.
        [200, 100, 100, 200, 107, 100, 15, white],
        [198, 104, 100, 202, 104, 100, 10, white],
        [200, 107, 100, 200, 108, 100, 12, white],
        // 5. Utility pole on road at (205, 100, 170) -> mast + crossarm snap to pavement.
        [205, 100, 170, 205, 196, 170, 16, wood],
        [205, 188, 162, 205, 188, 178, 8, wood],
        // 6. Sensed pole on road at (205, 100, 225) + span wire -> pole snaps & wire endpoint follows it.
        [205, 100, 225, 205, 190, 225, 14, wood],
        [205, 186, 225, 260, 180, 225, 3, dark],
        // 7. Park-road lamp at (200, 100, 40), 2 m west of GRASS_HERE -> snaps onto GRASS_HERE.
        [200, 100, 40, 200, 183, 40, 12, steel],
        [200, 179, 40, 213, 185, 40, 5, steel],
        [213, 185, 40, 218, 185, 40, 12, lamp],
        // 8. Road lamp right beside the building wall at (205, 100, 280) -> must NOT snap inside building [220..290, 250..310].
        [205, 100, 280, 205, 183, 280, 12, steel],
        [205, 179, 280, 192, 185, 280, 5, steel],
        [192, 185, 280, 187, 185, 280, 12, lamp],
    ];
    bytes.extend(b"SFST");
    bytes.extend((fixtures.len() as u32).to_le_bytes());
    for f in &fixtures {
        for w in f { bytes.extend(w.to_le_bytes()); }
    }

    let pack = read(&bytes).expect("valid pack");
    // No standing vertical mast/body may remain on ROAD or inside the building.
    let masts: Vec<_> = pack.fixtures.iter()
        .filter(|r| r[0] == r[3] && r[2] == r[5] && (r[4] - r[1]) >= 6)
        .collect();
    for m in &masts {
        assert_ne!(pack.surface(m[0], m[2]).0 & 7, ROAD, "fixture mast stayed on ROAD: {m:?}");
        assert!(!pack.in_building(m[0], m[2], 0.0), "fixture mast snapped into building: {m:?}");
    }
    // Kept street lamps: #1 (snapped to pavement), #3a (already on pavement), #7 (snapped to grass).
    // Dropped: #2 (mid-road), #3b (duplicate), #8 (blocked by building within 4 m).
    // Wait: #8 at (205, 280) is 3.5 m north of z=246 pavement outside the building, so check count is 3 or 4 and none inside building.
    let lamp_masts: Vec<_> = masts.iter().filter(|r| r[6] == 12 && r[4] - r[1] == 83).copied().collect();
    assert!(lamp_masts.len() >= 3 && lamp_masts.len() <= 4, "unexpected lamp mast count: {lamp_masts:?}");
    // Every luminaire head must correspond to a kept lamp mast (zero orphaned floating lamp heads).
    let lamp_heads: Vec<_> = pack.fixtures.iter().filter(|r| r[6] == 12 && material(r[7] as Kind) == LAMP).collect();
    assert_eq!(lamp_heads.len(), lamp_masts.len(), "lamp head/mast mismatch: heads={lamp_heads:?} masts={lamp_masts:?}");
    // Lamp #1 snapped to pavement near z=140 and its arm now points west (-x) back over the road.
    let l1 = lamp_masts.iter().find(|r| (r[2] - 140).abs() <= 4).expect("lamp #1 snapped");
    assert!(l1[0] >= 220);
    let a1 = pack.fixtures.iter().find(|r| r[6] == 5 && r[0] == l1[0] && r[1] == l1[1] + 79 && r[2] == l1[2]).expect("lamp #1 arm");
    assert!(a1[3] < a1[0], "snapped lamp arm should reach west over carriageway: {a1:?}");
    // Hydrant #4: all 3 segments moved off ROAD onto pavement.
    let h4 = masts.iter().find(|r| r[6] == 15).expect("hydrant #4 snapped");
    assert!(h4[0] >= 220);
    assert!(pack.fixtures.iter().any(|r| r[6] == 10 && (r[0] + r[3]) / 2 == h4[0] && r[2] == h4[2]));
    assert!(pack.fixtures.iter().any(|r| r[6] == 12 && r[0] == h4[0] && r[2] == h4[2] && r[4] - r[1] == 1));
    // Utility pole #5: mast + crossarm moved off ROAD onto pavement.
    let p5 = masts.iter().find(|r| r[6] == 16).expect("pole #5 snapped");
    assert!(p5[0] >= 220);
    assert!(pack.fixtures.iter().any(|r| r[6] == 8 && ((r[0] + r[3]) / 2 - p5[0]).abs() <= 1 && ((r[2] + r[5]) / 2 - p5[2]).abs() <= 1));
    // Sensed pole #6: mast moved off ROAD and span wire endpoint followed it.
    let s6 = masts.iter().find(|r| r[6] == 14).expect("sensed pole #6 snapped");
    assert!(s6[0] >= 220);
    assert!(pack.fixtures.iter().any(|r| r[6] == 3 && r[0] == s6[0] && r[1] == s6[4] - 4 && r[2] == s6[2]));
}

#[test]
fn the_far_bay_is_sea_not_its_bed() {
    // Open water (no tile: the Bay's bed, 3 m down) at every coarseness: the cell just under the sea's top is
    // empty, so the page's sea plane is met first, and the bed is a cell under it. (From 6.4 m cells on, the cell
    // under zero was the bed's sand up to the sea's level: a flat beige band over the far Bay, #710.)
    clear();
    for k in 1..=8u32 {
        let mut s = Scratch::new();
        s.start(0, -1, 0, k);
        make(&mut s);
        for (cx, cz) in [(0usize, 0usize), (17, 40), (63, 63)] {
            assert_eq!(s.cells[at(cx, 63, cz)], 0, "the cell under the sea's top at lod {k} is the sea's");
            if k >= 5 { assert_ne!(s.cells[at(cx, 62, cz)], 0, "the bed is a cell under it at lod {k}"); }
        }
    }
    assert_eq!(under_the_sea(BED, 1), BED, "the finest cells keep the bed where it is");
    assert_eq!(under_the_sea(40, 64), 40, "land keeps its ground");
}

fn check_streamed_sector(s: &mut Scratch, sx: i32, sy: i32, sz: i32, lod: u32) {
    let size = 1 << lod;
    s.start(sx, sy, sz, lod);
    make_base(s);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        for dz in (0..64).step_by(5) {
            for dx in (0..64).step_by(5) {
                let x = (s.low[0] + dx) * size + size / 2;
                let z = (s.low[2] + dz) * size + size / 2;
                let mut c = column(packs, x, z, size);
                c.g = under_the_sea(c.g, size);
                for dy in 0..64 {
                    let y = (s.low[1] + dy) * size;
                    let v = s.cells[at(dx as usize, dy as usize, dz as usize)];
                    assert_eq!(v, kind_at(&c, x, y, z, size), "L{lod} at {x},{y},{z}");
                }
            }
        }
    }));
}

#[test]
fn streamed_ground_and_walls_match_individual_queries_across_levels() {
    with_pack(|| {
        let mut s = Scratch::new();
        for lod in 0..=3 {
            let sx = 4 >> lod;
            for sy in 0..=2 >> lod {
                check_streamed_sector(&mut s, sx, sy, sx, lod);
            }
        }
    });
}

#[test]
fn fast_column_queries_and_cached_make_match_reference() {
    with_pack(|| {
        let mut s = Scratch::new();
        // Build sectors across sy = 1..5 in one column (exercising SECTOR_COLS reuse) and compare
        // every cell against kind_single, solid_single, and under.
        let (sx, sz) = (4, 4);
        let mut cached = Vec::new();
        for sy in 1..5 {
            s.start(sx, sy, sz, 0);
            make(&mut s);
            cached.push(s.cells.clone());
        }
        // Invalidate SECTOR_COLS by bumping epoch and rebuild each sy fresh.
        bump_gen();
        for (idx, sy) in (1..5).enumerate() {
            bump_gen();
            s.start(sx, sy, sz, 0);
            make(&mut s);
            assert_eq!(s.cells, cached[idx], "cached make drifted at sy={sy}");
            // Spot-check kind_single / solid_single across the sector (building wall, windows, roof, open road).
            let x0 = sx * 64;
            let y0 = sy * 64;
            let z0 = sz * 64;
            for lz in (0..64).step_by(7) {
                for lx in (0..64).step_by(7) {
                    for ly in (0..64).step_by(5) {
                        let expected = s.cells[(lx + 64 * (lz + 64 * ly)) as usize];
                        let got = kind_single(x0 + lx, y0 + ly, z0 + lz);
                        assert_eq!(got, expected, "kind_single mismatch at ({},{},{})", x0 + lx, y0 + ly, z0 + lz);
                        assert_eq!(solid_single(x0 + lx, y0 + ly, z0 + lz), expected != 0);
                    }
                }
            }
        }
        // Verify under(x, y, z, 40) matches a downward scan of kind_single across road, pavement, and roof.
        for (x, z, y) in [(100, 50, 130), (100, 120, 130), (300, 300, 290), (300, 300, 200), (100, 50, 105)] {
            let mut expected = i32::MIN;
            for at in ((y - 39)..=y).rev() {
                if kind_single(x, at, z) != 0 {
                    expected = at + 1;
                    break;
                }
            }
            assert_eq!(under(x, y, z, 40), expected, "under mismatch at ({x},{y},{z})");
        }
    });
}

#[test]
fn rooftop_narrow_pillars_are_despiked_in_fine_and_coarse_packs() {
    // L0 (tstep=5, 0.5 m samples): a flat roof at 150 with a 2.0 m x 1.5 m (4x3) light-pole pillar at 220,
    // a 1.5 m parapet at 165, a 4 m x 4 m (8x8) real penthouse at 200, and a tree canopy spike at 240.
    let (gw, tw) = (5i32, 32i32);
    let mut b0 = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 160, 40, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0] { b0.extend(w.to_le_bytes()); }
    for _ in 0..(gw * gw) { b0.extend(20i16.to_le_bytes()); }
    let mut top0 = vec![150i16; (tw * tw) as usize];
    let mut cls0 = vec![YARD; (tw * tw) as usize];
    for j in 6..9 { for i in 6..10 { top0[(j * tw + i) as usize] = 220; } } // 2.0 m x 1.5 m pillar
    for i in 4..20 { top0[(12 * tw + i) as usize] = 165; } // 1.5 m parapet
    for j in 18..26 { for i in 18..26 { top0[(j * tw + i) as usize] = 200; } } // 4 m x 4 m penthouse
    top0[(3 * tw + 27) as usize] = 240;
    cls0[(3 * tw + 27) as usize] = YARD | CANOPY; // tree crown must stay untouched
    for t in &top0 { b0.extend(t.to_le_bytes()); }
    b0.extend(&cls0);
    b0.extend(vec![0u8; (tw * tw) as usize]);
    let p0 = read(&b0).expect("valid L0 pack");
    for j in 6..9 {
        for i in 6..10 {
            assert_eq!(p0.top[(j * tw + i) as usize], 150, "L0 pillar at ({i},{j}) should be removed");
        }
    }
    assert_eq!(p0.top[(12 * tw + 10) as usize], 165, "1.5 m parapet must stay");
    assert_eq!(p0.top[(21 * tw + 21) as usize], 200, "4 m x 4 m penthouse must stay");
    assert_eq!(p0.top[(3 * tw + 27) as usize], 240, "canopy spike must stay");

    // L1 (tstep=20, 2.0 m samples): flat BUILT roof at 150 with a 1-cell spike (220), a 2-cell straddling
    // spike (216), and a 2x5 (4 m x 10 m) taller rowhouse (220).
    let mut b1 = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 640, 160, gw, 0, 0, 20, tw, 0, 0, 0, 0, 0, 0] { b1.extend(w.to_le_bytes()); }
    for _ in 0..(gw * gw) { b1.extend(20i16.to_le_bytes()); }
    let mut top1 = vec![150i16; (tw * tw) as usize];
    let cls1 = vec![YARD | BUILT; (tw * tw) as usize];
    top1[(5 * tw + 5) as usize] = 220; // 1-cell spike
    top1[(10 * tw + 10) as usize] = 216;
    top1[(10 * tw + 11) as usize] = 216; // 2-cell straddling spike
    for j in 16..21 { for i in 16..18 { top1[(j * tw + i) as usize] = 220; } } // 4 m x 10 m rowhouse
    for t in &top1 { b1.extend(t.to_le_bytes()); }
    b1.extend(&cls1);
    b1.extend(vec![0u8; (tw * tw) as usize]);
    let p1 = read(&b1).expect("valid L1 pack");
    assert_eq!(p1.top[(5 * tw + 5) as usize], 150, "L1 1-cell spike should be removed");
    assert_eq!(p1.top[(10 * tw + 10) as usize], 150, "L1 2-cell spike should be removed");
    assert_eq!(p1.top[(10 * tw + 11) as usize], 150, "L1 2-cell spike should be removed");
    assert_eq!(p1.top[(18 * tw + 16) as usize], 220, "4 m x 10 m rowhouse must stay");
}

#[test]
fn aerial_cables_rasterize_slim_and_open_columns_below_them_hit_cache() {
    let mut b = pack();
    // Add a horizontal trolley wire (rad=3 cm in tile format, steel dark) at y=170 (5 m over the road's 120, over
    // `CABLE_CLEAR`) spanning x=60..140, z=50 (over road).
    let wire: [i32; 8] = [60, 170, 50, 140, 170, 50, 3, kind(STEEL, grey(14)) as i32];
    b.extend_from_slice(b"SFST");
    b.extend_from_slice(&1u32.to_le_bytes());
    for w in wire { b.extend_from_slice(&w.to_le_bytes()); }
    let at = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
    assert_eq!(load(), 1);
    // Check cable_rows emits slim 1-2 fine subcells per cross-section (never 3x3 bloated pipes) and zero gaps.
    let p = STATE.with(|st| state_with_ref(&st.packs, |ps| ps[0].fixture_spans(100, 50, 1)));
    assert_eq!(p.len(), 1);
    let mut rows = Vec::new();
    p[0].cable_rows(100, 50, 138, &mut rows);
    assert!(!rows.is_empty(), "cable must emit fine subcell runs");
    let min_y = rows.iter().map(|r| r.y).min().unwrap();
    let max_y = rows.iter().map(|r| r.y).max().unwrap();
    assert!(max_y - min_y <= 1, "aerial cable vertical thickness must be <= 2 fine subcells (got {})", max_y - min_y + 1);
    // Check kind_single & under return exact road ground below wire (hitting SolidEntry.ceil cache) AND wire at y=160.
    let g = ground(100, 50);
    assert_eq!(material(kind_single(100, g, 50)), ASPHALT);
    assert_eq!(kind_single(100, g + 10, 50), 0);
    assert_eq!(under(100, g + 20, 50, 40), g + 1);
    assert_eq!(material(kind_single(100, 170, 50)), STEEL, "wire remains visible at wire height");
    clear();
}

#[test]
fn aerial_cables_stay_overhead() {
    // #255: a wire that the data brings down near the street is left out under 4.5 m over the ground; over that
    // it is drawn as it was.
    let mut b = pack();
    // (The test pack's road is at 120: the wire comes down from 11 m over it to 1.8 m.)
    let wire: [i32; 8] = [60, 230, 50, 140, 138, 50, 3, kind(STEEL, grey(14)) as i32];
    b.extend_from_slice(b"SFST");
    b.extend_from_slice(&1u32.to_le_bytes());
    for w in wire { b.extend_from_slice(&w.to_le_bytes()); }
    let at = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
    assert_eq!(load(), 1);
    for x in [70, 100, 130, 138] {
        let g = ground(x, 50);
        let low = (g + 1..g + 200).find(|&y| material(kind_single(x, y, 50)) == STEEL);
        assert!(low.is_some_and(|y| y >= g + CABLE_CLEAR) || low.is_none(), "at x {x} the wire is {low:?}, ground {g}");
        if x == 70 { assert!(low.is_some(), "high up, the wire is still drawn"); }
    }
    let g = ground(138, 50);
    let spans = STATE.with(|st| state_with_ref(&st.packs, |ps| ps[0].fixture_spans(138, 50, 1)));
    let mut spans = spans;
    clear_cables(&mut spans, g);
    assert!(spans.iter().all(|f| f.low >= g + CABLE_CLEAR), "no span starts under the clearance");
    clear();
}

#[test]
fn aerial_cables_are_one_subcell_thick_and_whole() {
    // #255: a trolley wire was drawn two 2.5 cm subcells thick, a black rope across the view. Along a slanted,
    // rising wire every slice of subcells across its main axis holds exactly one of it: none missing (a gap),
    // none doubled (a rope).
    for rod in [[60, 160, 40, 180, 172, 100, 3, 0], [60, 160, 40, 75, 166, 180, 3, 0], [100, 150, 100, 101, 160, 100, 3, 0]] {
        let span = FixtureSpan { low: rod[1].min(rod[4]) - 1, high: rod[1].max(rod[4]) + 1, rod };
        let main = { let d = [(rod[3] - rod[0]).abs(), (rod[4] - rod[1]).abs(), (rod[5] - rod[2]).abs()]; if d[0] >= d[1] && d[0] >= d[2] { 0 } else if d[1] >= d[2] { 1 } else { 2 } };
        let mut count = std::collections::HashMap::<i32, u32>::new();
        for x in rod[0].min(rod[3]) - 1..=rod[0].max(rod[3]) + 1 {
            for z in rod[2].min(rod[5]) - 1..=rod[2].max(rod[5]) + 1 {
                let mut rows = Vec::new();
                span.cable_rows(x, z, rod[1].min(rod[4]) - 8, &mut rows);
                for r in rows {
                    for sx in r.x0..r.x1 {
                        *count.entry([sx, r.y, r.z][main]).or_default() += 1;
                    }
                }
            }
        }
        let (from, to) = (rod[main].min(rod[main + 3]) * 4, rod[main].max(rod[main + 3]) * 4);
        for slice in from..to {
            assert_eq!(count.get(&slice).copied().unwrap_or(0), 1, "wire {rod:?}: slice {slice} across its main axis must hold one subcell");
        }
    }
}

#[test]
fn aerial_cables_continue_seamlessly_across_l0_l1_l2() {
    use crate::kinds::FINE;
    let mut b = pack();
    // Diagonal trolley wire over open road at y=170 (5 m up) spanning (60, 170, 40) -> (180, 170, 100).
    let wire: [i32; 8] = [60, 170, 40, 180, 170, 100, 3, kind(STEEL, grey(14)) as i32];
    b.extend_from_slice(b"SFST");
    b.extend_from_slice(&1u32.to_le_bytes());
    for w in wire { b.extend_from_slice(&w.to_le_bytes()); }
    let at = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
    assert_eq!(load(), 1);

    let mut s = Scratch::new();
    s.finer = true;
    // L0 (k=0, 10 cm cells), L1 (k=1, 20 cm cells), L2 (k=2, 40 cm cells) must all carry FINE | STEEL wire blocks.
    for (lod, (sx, sy, sz)) in [(0u32, (1, 2, 0)), (1u32, (0, 1, 0)), (2u32, (0, 0, 0))] {
        s.start(sx, sy, sz, lod);
        make(&mut s);
        let wire_cells: Vec<usize> = s.cells.iter().enumerate()
            .filter(|&(_, &k)| k & FINE != 0 && material(k) == STEEL)
            .map(|(i, _)| i)
            .collect();
        assert!(!wire_cells.is_empty(), "L{lod} must emit fine aerial cable cells (#154)");
        for &i in &wire_cells {
            assert!(s.fine_of.contains_key(&(i as u32)), "L{lod} fine wire cell must have a fine block");
        }
        // Verify tree::encode_fine succeeds cleanly for every LOD carrying fine wire blocks.
        let mut tree = Vec::new();
        let whole = crate::tree::encode_fine(&s.cells, &s.fine_of, &s.fine, &mut tree);
        assert!(matches!(whole, crate::tree::Whole::Tree(_)), "L{lod} sector with fine wires must encode to a tree");
    }

    // L3 (k=3, 80 cm cells) omits aerial cables (r[6] <= 3) while keeping lamp masts/poles (r[6] > 3).
    s.start(0, 0, 0, 3);
    make(&mut s);
    assert!(s.fine_of.is_empty(), "L3 must not emit fine cable blocks");
    assert!(s.cells.iter().all(|&k| material(k) != STEEL), "L3 must not emit coarse solid cable beams");

    // With finer disabled, L1 and L2 must not bloat cables into coarse solid steel beams.
    s.finer = false;
    for (lod, (sx, sy, sz)) in [(1u32, (0, 1, 0)), (2u32, (0, 0, 0))] {
        s.start(sx, sy, sz, lod);
        make(&mut s);
        assert!(s.cells.iter().all(|&k| material(k) != STEEL), "L{lod} without finer must not emit coarse solid cable beams");
    }
    clear();
}

#[test]
fn lamp_masts_emit_at_l3_and_palm_coarse_crown_widens_past_old_radius() {
    let mut b = pack();
    let mast: [i32; 8] = [120, 160, 120, 120, 265, 120, 12, kind(STEEL, grey(12)) as i32];
    b.extend_from_slice(b"SFST");
    b.extend_from_slice(&1u32.to_le_bytes());
    for w in mast { b.extend_from_slice(&w.to_le_bytes()); }
    let at = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
    assert_eq!(load(), 1);
    let spans_l3 = STATE.with(|st| state_with_ref(&st.packs, |ps| ps[0].fixture_spans(120, 120, 8)));
    assert!(
        spans_l3.iter().any(|s| s.low <= 180 && s.high >= 265 && material(s.rod[7] as Kind) == STEEL),
        "fixture_spans at size=8 (L3) must emit lamp mast spans (count={})",
        spans_l3.len()
    );
    clear();

    // L3 palm crown at size=8 must cover ~0.92 * reach rather than popping down to 0.68 * reach.
    let trunk = [100, 100, 240, 1 | TRUNK_PALM];
    let reach = palm_reach(trunk, 100) as f32;
    let outer_dx = (reach * 0.82).round() as i32;
    let col = palm_column(trunk, 100, 100 + outer_dx, 100, 100, 8, false, colour(6, 5));
    assert!(col.is_some_and(|pc| pc.frond_n > 0), "L3 palm_column at 0.82*reach ({outer_dx}) must still emit coarse crown fronds");
}

#[test]
fn unsurveyed_corniced_facade_blends_perimeter_lidar_dropouts() {
    // Unsurveyed corniced building (detail=2, eave=0) with flat roof at y=260 and a perimeter lidar dropout to y=210
    // right along the street edge z=200 (x=280..320). Blending from eave_near must keep the facade unbroken up to 260.
    let mut b = pack();
    // Patch vertex 0 of the house at (200,200) to carry detail=2 (cornice, unsurveyed eave) and street front flag 0x3.
    // Header=64, ground=65*65*2=8450, top=128*128*2=32768, class=16384, tint=16384, bld=24 -> verts at 74074.
    let top_off = 64 + 65 * 65 * 2;
    let verts_off = top_off + 128 * 128 * 2 + 128 * 128 + 128 * 128 + 24;
    // Drop lidar top right on the front lip j=40 (z=200..204), i=56..64 (x=280..319) down to 210 while j>=41 stays 260.
    for i in 56..64 {
        let k = top_off + (40 * 128 + i) * 2;
        b[k..k + 2].copy_from_slice(&210i16.to_le_bytes());
    }
    // Set v0 looks = 0x3 | (2 << 24) (cornice, unsurveyed eave).
    let v0_looks = (3i32 | (2 << 24)).to_le_bytes();
    b[verts_off + 8..verts_off + 12].copy_from_slice(&v0_looks);
    let at = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
    assert_eq!(load(), 1);
    // At x=300, z=201 (far=1.5 inside front lip), y=208..212 must NOT be air, ROOFING, or floating mid-wall cornice trim.
    for y in 207..=214 {
        let k = kind_single(300, y, 201);
        assert_ne!(k, 0, "perimeter lidar dropout must not carve air notch at y={y}");
        assert_ne!(material(k), ROOFING, "perimeter lidar dropout must not emit mid-wall roofing at y={y}");
    }
    // Wall continues cleanly up near the eave (260).
    assert_ne!(kind_single(300, 250, 201), 0, "wall must continue unbroken up to eave");
    clear();
}

#[test]
fn sidewalk_canopy_stubs_and_phantom_roof_trunks_are_cleaned() {
    // Reproduces Market & Buchanan (1998 Market St):
    // - 2x2 (4-cell) 2.7..3.5 m sidewalk canopy stub on GRASS_HERE surrounded by PAVEMENT
    // - 5-cell 26.2 m building-wall lidar spillover sliver + phantom 26.2 m trunk
    // - Real 6.2 m (6x5 = 30-cell) street tree right next door whose trunk was stolen by the phantom spike
    // - Real 18 m (7x7 = 49-cell) park tree with its own trunk
    // - Low 1.2 m (2x2) yard bush surrounded by YARD (must stay intact)
    let (gw, tw) = (33i32, 64i32); // gstep=10 (1 m), tstep=5 (0.5 m) => 320 x 320 cells (32 m)
    let g = 100i16;
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 2, 0] { b.extend(w.to_le_bytes()); }
    for _ in 0..(gw * gw) { b.extend(g.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    let mut tint = vec![124u8; (tw * tw) as usize];

    // 1. Jagged 2x2 sidewalk canopy stub (2.7..3.5 m tall) at cells i=10..12, j=10..12 (x=50..60, z=50..60).
    for (di, dj, h) in [(0, 0, 27), (1, 0, 28), (0, 1, 29), (1, 1, 35)] {
        let k = ((10 + dj) * tw + (10 + di)) as usize;
        cls[k] = GRASS_HERE | CANOPY;
        top[k] = g + h;
        tint[k] = 84;
    }
    // 2. 5-cell 26.2 m building-wall spillover sliver at i=18..20, j=14..17 (x=90..100, z=70..85).
    for (i, j, h) in [(18, 14, 262), (19, 14, 261), (18, 15, 262), (19, 15, 261), (18, 16, 102)] {
        let k = (j * tw + i) as usize;
        cls[k] = PAVEMENT | CANOPY;
        top[k] = g + h;
    }
    // 3. Real 6.2 m street tree (6x5 = 30 cells) at i=22..28, j=14..19 (x=110..140, z=70..95), peak at (25, 16).
    for j in 14..19 {
        for i in 22..28 {
            let k = (j * tw + i) as usize;
            cls[k] = GRASS_HERE | CANOPY;
            top[k] = g + if i == 25 && j == 16 { 62 } else { 48 };
        }
    }
    // 4. Real 18 m broad park tree (7x7 = 49 cells) at i=42..49, j=42..49 (x=210..245, z=210..245).
    for j in 42..49 {
        for i in 42..49 {
            let k = (j * tw + i) as usize;
            cls[k] = GRASS_HERE | CANOPY;
            top[k] = g + if i == 45 && j == 45 { 180 } else { 165 };
        }
    }
    // 5. Low 1.2 m yard bush (2x2) at i=4..6, j=44..46 surrounded by YARD.
    for j in 42..48 { for i in 2..8 { cls[(j * tw + i) as usize] = YARD; } }
    for j in 44..46 {
        for i in 4..6 {
            let k = (j * tw + i) as usize;
            cls[k] = GRASS_HERE | CANOPY;
            top[k] = g + 12;
        }
    }
    for t in &top { b.extend(t.to_le_bytes()); }
    b.extend(&cls);
    b.extend(&tint);
    // Trunks: [0] phantom 26.2 m trunk at spillover (92, 72); [1] real 18 m park trunk at (227, 227).
    for tr in [[92i32, 72, g as i32 + 262, 2], [227, 227, g as i32 + 180, 2 | (35 << 8)]] {
        for w in tr { b.extend(w.to_le_bytes()); }
    }

    let at = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
    assert_eq!(load(), 1);

    // Sidewalk stub must be completely gone above ground.
    for y in (g as i32 + 2)..=(g as i32 + 40) {
        assert_eq!(kind_single(52, y, 52), 0, "sidewalk canopy stub must be cleared at y={y}");
        assert_eq!(kind_single(57, y, 57), 0, "sidewalk canopy stub must be cleared at y={y}");
    }
    // Phantom 26.2 m roof spillover must be completely gone.
    for y in (g as i32 + 2)..=(g as i32 + 265) {
        assert_eq!(kind_single(92, y, 72), 0, "phantom roof canopy spillover must be cleared at y={y}");
    }
    // Real 6.2 m street tree must have a grounded WOOD trunk at its peak (127, 82) and thick leafy crown (not a 30 cm wafer).
    assert_eq!(material(kind_single(127, g as i32 + 10, 82)), WOOD, "real street tree must receive a grounded trunk");
    let leaf_span = ((g as i32 + 20)..=(g as i32 + 60)).filter(|&y| material(kind_single(122, y, 82)) == LEAVES).count();
    assert!(leaf_span >= 12, "real street tree crown must be thick, not a thin floating crust (got {leaf_span} cells)");
    // Real 18 m park tree and low 1.2 m yard bush must remain intact.
    assert_eq!(material(kind_single(227, g as i32 + 30, 227)), WOOD, "real 18 m park tree trunk must stay");
    assert!(((g as i32 + 120)..=(g as i32 + 178)).any(|y| material(kind_single(220, y, 227)) == LEAVES), "real 18 m park tree crown must stay");
    // A mound since #425, so look for it round its middle and not at its corner.
    assert!((24..27).any(|x| (224..227).any(|z| ((g as i32 + 6)..=(g as i32 + 12)).any(|y| material(kind_single(x, y, z)) == LEAVES))), "low 1.2 m yard bush must stay");
    clear();
}

/// A bed's top at a column as drawn, in cells over the ground (100), 0 where nothing grows: the top of the crown both
/// callers build (`column_for_min_y` and `owned_column`, which must agree), checked against the solid leaves
/// `kind_single` draws for grounded bushes.
fn shape(x: i32, z: i32) -> i32 {
    let g = 100;
    let (a, b, tree) = STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let (a, tree) = match column(packs, x, z, 1).what {
            What::Crown { foot, top, trunk: None, .. } if foot == g + 1 => (top - g, false),
            What::Crown { .. } => (0, true), // a tree's crown, standing on its trunk or over air
            _ => (0, false),
        };
        let b = match owned_column(packs, &[0], &[], &[], &[], &[], &[], false, x, z, 1, 0).what {
            OwnedWhat::Crown { foot, top, trunk: None, .. } if foot == g + 1 => top - g,
            _ => 0,
        };
        (a.max(0), b.max(0), tree)
    }));
    assert_eq!(a, b, "the two callers build different bushes at ({x}, {z})");
    if tree {
        return 0; // a tree's crown, which is no bed
    }
    let leaf = ((g + 1)..=(g + 60)).rev().find(|&y| material(kind_single(x, y, z)) == LEAVES).map_or(0, |y| y - g);
    assert_eq!(leaf, a, "drawn leaves reach {leaf} where the column's top is {a} at ({x}, {z})");
    a
}

/// Loads a 3 m x 1 m bed of equal-height (1.2 m) trunkless canopy in a yard, the Greenwich Street steps' hedge
/// (#425): samples i=14..20, j=30..32, so x=70..100, z=150..160, inside one of `highs`' 6.4 m blocks, on ground 100.
fn hedge_bed() {
    bed_of(&|i, j| (j >= 30 && j < 32 && i >= 14 && i < 20).then_some(12));
}

/// Loads a pack on ground 100 whose samples (0.5 m) are canopy `tall` cells tall where `tall(i, j)` says so.
fn bed_of(tall: &dyn Fn(i32, i32) -> Option<i16>) {
    bed_at(5, tall);
}

/// `bed_of` with samples `step` cells wide over the same 32 m.
fn bed_at(step: i32, tall: &dyn Fn(i32, i32) -> Option<i16>) {
    let (gw, tw) = (33i32, 320 / step);
    let g = 100i16;
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, step, tw, 0, 0, 0, 0, 0, 0] { b.extend(w.to_le_bytes()); }
    for _ in 0..(gw * gw) { b.extend(g.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![YARD; (tw * tw) as usize];
    let tint = vec![84u8; (tw * tw) as usize];
    for j in 0..tw {
        for i in 0..tw {
            if let Some(h) = tall(i, j) {
                let k = (j * tw + i) as usize;
                cls[k] = GRASS_HERE | CANOPY;
                top[k] = g + h;
            }
        }
    }
    for t in &top { b.extend(t.to_le_bytes()); }
    b.extend(&cls);
    b.extend(&tint);
    let at = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
    assert_eq!(load(), 1);
}

#[test]
fn a_tall_hedge_with_a_low_plant_in_it_has_no_wall_and_no_pit() {
    // A 2.5 m bed 3 m square with one 1.2 m sample in it (#425): its sides fall off, and the low plant is a dip that
    // the tall ones lean down to, not a square pit with a step on the 0.5 m grid.
    bed_of(&|i, j| ((14..20).contains(&i) && (30..36).contains(&j)).then_some(if (i, j) == (16, 32) { 12 } else { 25 }));
    let g = 100i32;
    let crown = |x: i32, z: i32| ((g + 1)..=(g + 50)).rev().find(|&y| material(kind_single(x, y, z)) == LEAVES).map_or(0, |y| y - g);
    let h: Vec<Vec<i32>> = (148..182).map(|z| (68..102).map(|x| shape(x, z)).collect()).collect();
    let map: String = h.iter().map(|r| r.iter().map(|v| format!("{v:3}")).collect::<String>() + "\n").collect();
    eprintln!("{map}");
    let at = |x: i32, z: i32| h[(z - 148) as usize][(x - 68) as usize];
    for z in 148..181 {
        for x in 68..101 {
            for (a, b) in [(at(x, z), at(x + 1, z)), (at(x, z), at(x, z + 1))] {
                assert!((a - b).abs() <= 3, "a wall of {} cells at ({x}, {z})\n{map}", (a - b).abs());
            }
            assert!(at(x, z) <= 25 && crown(x, z) <= 25, "over the lidar at ({x}, {z})\n{map}");
        }
    }
    let most = (166..176).flat_map(|z| (86..96).map(move |x| (x, z))).map(|(x, z)| at(x, z)).max().unwrap();
    assert!(most >= 18, "the tall bed is all but gone: {most}\n{map}");
    // The low plant is a dip: under its tall neighbours, and nothing in it over its own 1.2 m.
    assert!((81..84).all(|x| (161..164).all(|z| at(x, z) <= 12 && at(x, z) + 4 <= most)), "no dip at the low plant\n{map}");
    clear();
}

/// Every wall between two columns of a map (rows z0.., columns x0..), with nothing growing beyond it.
fn walls(h: &[Vec<i32>], most: i32) -> Option<(usize, usize, i32)> {
    let at = |i: isize, j: isize| if i < 0 || j < 0 || j as usize >= h.len() || i as usize >= h[0].len() { 0 } else { h[j as usize][i as usize] };
    for j in -1..=h.len() as isize {
        for i in -1..=h[0].len() as isize {
            for (a, b) in [(at(i, j), at(i + 1, j)), (at(i, j), at(i, j + 1))] {
                if (a - b).abs() > most {
                    return Some((i.max(0) as usize, j.max(0) as usize, (a - b).abs()));
                }
            }
        }
    }
    None
}

#[test]
fn a_hedge_beside_a_tree_crown_falls_off_to_it() {
    // Greenwich Street steps (#425): round 2 took canopy 2.8 m and over (a tree's crown, or trunkless canopy the
    // callers do not draw) as more of the bed, so a 1.2 m hedge met the air under the crown in a sheer face.
    // Here a 3 m x 3 m bed has a 3.5 m crown along its front and over one corner.
    bed_of(&|i, j| {
        let crown = (j == 36 && (12..22).contains(&i)) || ((18..20).contains(&i) && (30..32).contains(&j));
        ((12..22).contains(&i) && (28..37).contains(&j)).then_some(if crown { 35 } else { 12 })
    });
    let h: Vec<Vec<i32>> = (136..190).map(|z| (56..114).map(|x| shape(x, z)).collect()).collect();
    let map: String = h.iter().map(|r| r.iter().map(|v| format!("{v:3}")).collect::<String>() + "\n").collect();
    if let Some((i, j, d)) = walls(&h, 3) {
        panic!("a wall of {d} cells at ({}, {})\n{map}", 56 + i, 136 + j);
    }
    let most = h.iter().flatten().copied().max().unwrap();
    assert!((7..=12).contains(&most), "the bed is gone or over the lidar: {most}\n{map}");
    // At the front, a row in from the crown, the bed is a low skirt and not its full height.
    for x in 66..104 {
        assert!(h[(179 - 136) as usize][(x - 56) as usize] * 10 <= most * 5, "a face at the crown at x={x}\n{map}");
    }
    clear();
}

#[test]
fn a_hedge_tapers_where_the_tree_cutoff_crosses_a_sample() {
    // Interpolation puts some columns over the crown cutoff before they leave the last short sample.
    bed_of(&|i, j| ((12..22).contains(&i) && (28..39).contains(&j)).then_some(if i < 18 { 27 } else { 34 }));
    let h: Vec<Vec<i32>> = (138..197).map(|z| (58..112).map(|x| shape(x, z)).collect()).collect();
    if let Some((i, j, d)) = walls(&h, 5) {
        panic!("a wall of {d} cells at ({}, {})", 58 + i, 138 + j);
    }
    assert!(h.iter().flatten().any(|&v| v >= 15), "the tall hedge should still have a full middle");
    clear();
}

#[test]
fn a_hedge_from_a_coarse_pack_has_no_holes() {
    // While the fine pack loads, a fine column may be drawn from a pack of 2 m samples (#425): round 2's 0.7 m blur
    // met none of them and the hedge was full of holes.
    bed_at(20, &|i, j| ((4..7).contains(&i) && j == 8).then_some(12));
    for z in 162..178 {
        for x in 82..138 {
            assert!(shape(x, z) > 0, "a hole in the hedge at ({x}, {z})");
        }
    }
    clear();
}

/// What a hedge costs: `cargo test --release --lib hedge_cost -- --ignored --nocapture`.
#[test]
#[ignore]
fn hedge_cost() {
    hedge_bed();
    let n = 400;
    let t0 = std::time::Instant::now();
    for i in 0..n {
        let mut sector = Scratch::new();
        sector.start(1, 1, 2 - (i & 1), 0);
        make(&mut sector);
    }
    let sector_ms = t0.elapsed().as_secs_f64() * 1e3 / n as f64;
    let (mut sum, t1) = (0i64, std::time::Instant::now());
    let reps = 2000;
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        for _ in 0..reps {
            for z in 150..160 {
                for x in 70..100 {
                    sum += packs[0].bush_top(x, z, 100, 112, 1) as i64;
                }
            }
        }
    }));
    let ns = t1.elapsed().as_secs_f64() * 1e9 / (reps * 300) as f64;
    println!("hedge_cost: a sector with the bed (alternating with its neighbour) {sector_ms:.3} ms; bush_top {ns:.0} ns a column ({sum})");
    clear();
}

#[test]
fn a_hedge_bed_is_rounded_plants_and_not_a_flat_topped_box() {
    // Greenwich Street steps (#425): a bed of equal-height trunkless canopy came out as a box of half-metre prisms,
    // every column's top the lidar's, and then (round 1) as sheer walls under spires.
    hedge_bed();
    let g = 100i32;
    // The highest leaf over a column (looked for well above the lidar's top), 0 where nothing grows.
    let crown = |x: i32, z: i32| ((g + 1)..=(g + 40)).rev().find(|&y| material(kind_single(x, y, z)) == LEAVES).map_or(0, |y| y - g);
    let h: Vec<Vec<i32>> = (150..160).map(|z| (70..100).map(|x| shape(x, z)).collect()).collect();
    let at = |x: i32, z: i32| if (70..100).contains(&x) && (150..160).contains(&z) { h[(z - 150) as usize][(x - 70) as usize] } else { 0 };
    let map: String = h.iter().map(|r| r.iter().map(|v| format!("{v:3}")).collect::<String>() + "\n").collect();
    let middle = (153..157).flat_map(|z| (73..97).map(move |x| (x, z))).map(|(x, z)| at(x, z)).max().unwrap();
    assert!(middle >= 6, "the bed is all but gone: middle {middle}\n{map}");
    for z in 150..160 {
        for x in 70..100 {
            let t = at(x, z);
            // Draw the whole skirt and keep its top within the lidar height.
            assert_eq!(crown(x, z), t, "the drawn skirt is clipped at ({x}, {z})\n{map}");
            assert!(t <= 12, "a bush grows no taller than the lidar: {t} at ({x}, {z})\n{map}");
            // Stands on the ground: leaves from just over the ground up, with no floating blob.
            assert!(t == 0 || ((g + 1)..=(g + 2)).any(|y| material(kind_single(x, y, z)) == LEAVES), "bush foot at ({x}, {z})");
            // No spire: a column stands no more than two cells over the highest of its four neighbours.
            let round = [at(x - 1, z), at(x + 1, z), at(x, z - 1), at(x, z + 1)].into_iter().max().unwrap();
            assert!(t <= round + 2, "a spike of {t} at ({x}, {z})\n{map}");
        }
    }
    // Not a flat-topped box: many heights, well apart.
    let mut heights: Vec<i32> = h.iter().flatten().copied().filter(|&t| t > 0).collect();
    heights.sort_unstable();
    heights.dedup();
    assert!(heights.len() >= 6 && heights[heights.len() - 1] - heights[0] >= 6, "a flat-topped bed: tops {heights:?}");
    // No sheer wall: along each long side the edge row is a low skirt on the ground, well under the middle, and
    // across the bed it rises a few cells a column, never in a curtain.
    for x in 74..96 {
        for z in [150, 159] {
            let rim = at(x, z);
            assert!(rim >= 1 && rim * 10 <= middle * 4, "the edge at ({x}, {z}) is {rim} against a middle of {middle}\n{map}");
        }
        for z in 149..160 {
            let (a, b) = (at(x, z), at(x, z + 1));
            assert!((a - b).abs() <= 3, "a wall of {} cells between z={z} and z={} at x={x}\n{map}", (a - b).abs(), z + 1);
        }
    }
    // The ends fall off too, and its corners are rounded: a corner is no higher than the side beside it.
    for z in 152..158 {
        for x in 69..100 {
            let (a, b) = (at(x, z), at(x + 1, z));
            assert!((a - b).abs() <= 3, "a wall of {} cells between x={x} and x={} at z={z}\n{map}", (a - b).abs(), x + 1);
        }
    }
    for (x, z, side) in [(70, 150, (85, 150)), (99, 150, (85, 150)), (70, 159, (85, 159)), (99, 159, (85, 159))] {
        assert!(at(x, z) < at(side.0, side.1), "a square corner at ({x}, {z})\n{map}");
    }
    // No vertical seam at the 0.5 m sample edges: along the middle of the bed, a neighbour is never 3+ cells off.
    for x in 72..97 {
        let (a, b) = (at(x, 155), at(x + 1, 155));
        assert!((a - b).abs() <= 2, "a step of {} cells between x={x} and x={}\n{map}", (a - b).abs(), x + 1);
    }
    eprintln!("{map}");
    clear();
}

fn take_kerbs(polys: &[(bool, Vec<[i32; 2]>)]) -> i32 {
    kerb_payload(polys, &[])
}

fn kerb_payload(polys: &[(bool, Vec<[i32; 2]>)], extra: &[u8]) -> i32 {
    let total_verts: i32 = polys.iter().map(|(_, pts)| pts.len() as i32).sum();
    let mut bytes = Vec::new();
    for w in [0x4252_454bi32, 1, polys.len() as i32, total_verts] {
        bytes.extend(w.to_le_bytes());
    }
    for (closed, pts) in polys {
        let head = (pts.len() as u32) | if *closed { KERB_POLY_CLOSED } else { 0 };
        bytes.extend(head.to_le_bytes());
        bytes.extend((pts[0][0] * 4).to_le_bytes());
        bytes.extend((pts[0][1] * 4).to_le_bytes());
        for w in pts.windows(2) {
            bytes.extend((((w[1][0] - w[0][0]) * 4) as i16).to_le_bytes());
            bytes.extend((((w[1][1] - w[0][1]) * 4) as i16).to_le_bytes());
        }
    }
    bytes.extend_from_slice(extra);
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
    kerbs()
}

#[test]
fn pavement_contact_does_not_snap_down_at_a_rounding_boundary() {
    reset();
    let mut raw = pack();
    for (i, y) in raw[64..64 + 65 * 65 * 2].chunks_mut(2).enumerate() {
        let height = if i == 12 * 65 + 10 { 97_i16 } else { 100 };
        y.copy_from_slice(&height.to_le_bytes());
    }
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert_eq!(load(), 1);
    let mut previous: Option<f32> = None;
    for x in 95..=105 {
        let y = footing(x, 120).0 - 1;
        let cell = [x, y, 120];
        assert_eq!(kind_single(x, y, 120), road::PAVING);
        assert!(road::profile_on(road::PAVING, [x, y - 1, 120], 0.5, 0.5).is_none(), "cut");
        for i in 0..=10 {
            let h = road::profile_on(road::PAVING, cell, i as f32 * 0.1, 0.5)
                .unwrap_or_else(|| panic!("lost intact course at {cell:?} + {i} cm")).0;
            if let Some(last) = previous {
                assert!((h - last).abs() < 0.04_f32, "{x}: {last} to {h}");
            }
            previous = Some(h);
        }
    }
    reset();
}

#[test]
fn pavement_contact_keeps_the_column_but_resamples_the_grade() {
    use crate::bodies::stats::column_builds;
    reset();
    STATE.with(|s| *s.room.borrow_mut() = pack());
    assert_eq!(load(), 1);
    let cell = [100, ground(100, 118) + 1, 118];
    let height = |f| road::profile_on(road::PAVING, cell, f, 0.5).unwrap().0;
    let start = height(0.1);
    let built = column_builds();
    assert!((height(0.9) - start - 0.16).abs() < 0.001);
    assert_eq!(height(0.1), start);
    assert_eq!(column_builds(), built, "a wheel on the same slab rebuilt the column");
    bump_public_gen();
    assert_eq!(height(0.1), start);
    assert_eq!(column_builds(), built.wrapping_add(1), "a new pack must renew the column");
    reset();
}

#[test]
fn phone_pavement_contact_uses_half_the_column_memory() {
    reset();
    STATE.with(|s| *s.room.borrow_mut() = pack());
    assert_eq!(load(), 1);
    let capacity = || STATE.with(|s| s.kept_columns.borrow().capacity());
    let cell = [100, ground(100, 118) + 1, 118];
    let height = || road::profile_on(road::PAVING, cell, 0.25, 0.5).unwrap().0;
    let expected = height();
    let full = capacity();
    reuse_packs(true);
    assert_eq!(height(), expected);
    assert!(capacity() > 0 && capacity() <= full / 2, "the phone kept all {full} columns");
    let work = crate::bodies::stats::column_builds();
    reuse_packs(true);
    assert_eq!(height(), expected);
    assert_eq!(crate::bodies::stats::column_builds(), work, "the same budget dropped a warm column");
    reuse_packs(false);
    assert_eq!(height(), expected);
    assert_eq!(capacity(), full);
    reset();
}

#[test]
fn pavement_contact_reproduces_a_grade_and_respects_live_cells_and_origins() {
    reset();
    STATE.with(|s| *s.room.borrow_mut() = pack());
    assert_eq!(load(), 1);
    for x in 50..160 {
        let z = 118;
        let y = ground(x, z) + 1;
        assert_eq!(kind_single(x, y, z), road::PAVING);
        let (h, _) = road::profile_on(road::PAVING, [x, y, z], 0.8, 0.3).unwrap();
        assert!((h - (102.0 + (x as f32 + 0.3) * 0.2)).abs() < 0.001, "{x}: {h}");
        for wrong in [road::PAVING | RUBBLE, kind(CONCRETE, grey(6)), kind(WOOD, OWN)] {
            assert!(road::profile_on(wrong, [x, y, z], 0.8, 0.3).is_none());
        }
        for off in [-1, 1] {
            assert!(road::profile_on(road::PAVING, [x, y + off, z], 0.8, 0.3).is_none());
        }
        crate::world_source::set_origin(64, 32, 128);
        let moved = road::profile_on(road::PAVING, [x - 64, y - 32, z - 128], 0.8, 0.3);
        crate::world_source::set_origin(0, 0, 0);
        assert_eq!(moved.unwrap().0 + 32., h);
    }
    reset();
}

#[test]
fn the_painted_crossing_drops_the_voxel_cap_and_shoe_together_even_after_a_late_load() {
    let edges = [(false, vec![[0, 100], [600, 100]])];
    let mut ends = b"CW01".to_vec();
    for n in [1_i32, 0, 110, 96, 110, 20] { ends.extend(n.to_le_bytes()); }
    let mut before = None;
    for cooked in [false, true] {
        for late in [false, true] {
            reset();
            if !late { assert_eq!(kerb_payload(&edges, &ends), 1); }
            STATE.with(|s| *s.room.borrow_mut() = pack());
            if cooked {
                assert!(cook(false) > 0);
                STATE.with(|s| *s.room.borrow_mut() = s.cooked.borrow().clone());
            }
            assert_eq!(load(), 1);
            if late { assert_eq!(kerb_payload(&edges, &ends), 1); }
            let mut profile = Vec::new();
            for z in 97..=129 {
                let x = 110;
                let top = footing(x, z).0;
                let laid = kind_single(x, top - 1, z);
                if z >= 100 { assert_eq!(laid, road::PAVING); }
                let (h, _) = road::profile_on(laid, [x, top - 1, z], 0.5, 0.5).unwrap();
                assert!((h - surface4(x, z) as f32 * 0.25).abs() < 0.23);
                assert!((h - top as f32).abs() <= 0.59);
                profile.push(h);
            }
            assert!((profile[4] - profile[1]).abs() < 0.08);
            assert!((profile[30] - profile[4]) > 1.);
            assert!(profile.windows(2).all(|p| (p[1] - p[0]).abs() < 0.09));
            if let Some(v) = &before { assert_eq!(&profile, v); }
            before = Some(profile);
            assert_eq!(kerb_payload(&edges, &ends[..ends.len()-1]), -1);
            assert_eq!(footing(110, 101).0, ground(110, 101) + 1);
            assert_eq!(take_kerbs(&edges), 1);
            assert_eq!(footing(110, 101).0, ground(110, 101) + 2);
            assert_eq!(take_kerbs(&[]), 0);
            assert_eq!(surface4(110, 101), 124 * 4);
        }
    }
    reset();
}

// A parallel curb is two metres downhill from a tile seam. Both tiles
// own the same high row of the bank. Only one tile can see the gutter.
#[test]
fn tree_wells_follow_the_walking_plane_and_leave_the_lane_clear() {
    use super::walk_wells::bay_tree_well;
    reset();
    assert_eq!(bay_tree_well(320, 114, 164, 64), 0);
    assert_eq!(take_kerbs(&[(false, vec![[10, 100], [630, 100]])]), 1);
    STATE.with(|s| *s.room.borrow_mut() = pack());
    assert_eq!(load(), 1);
    let bed = |z| bay_tree_well(320, z, ground(320, z), 64);
    for z in [78, 98, 101, 104, 148, 173] {
        assert_eq!(bed(z), 1 << 30, "a bare trunk at {z}");
    }
    // An 88 cm opening fits nearer the curb than the 124 cm standard.
    // Neither turns the trunk toward the street.
    assert_eq!(bed(107) >> 38, 1);
    let plane = bed(114);
    assert_eq!(plane >> 32, 2 << 6);
    assert_eq!((plane >> 29) & 3, 3);
    let sx = ((plane as i32) << 22) >> 22;
    let sz = ((plane as i32) << 12) >> 22;
    let lift = ((plane as i32) << 3) >> 23;
    assert!((sx - 205).abs() <= 5 && sz.abs() <= 20, "slope {sx} {sz}");
    for dx in -6..=6 {
        let gx = ground(320+dx, 114);
        let expected = road::surveyed([320+dx, gx+1, 114], 0.5, 0.5, road::PAVING).unwrap().0;
        let soil = ground(320, 114) as f32 + 2.22 + lift as f32 / 32. + (dx*sx) as f32 / 1024.;
        assert!((0.10..0.25).contains(&(soil - expected)), "soil {soil}, slab {expected}");
    }
    reset();
}

#[test]
fn a_stair_edge_keeps_its_own_height_above_a_cut_street() {
    reset();
    let mut raw = pack();
    let cover = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    // A flight flanked by a slope. The last 50 cm of the flight
    // are ramped, not full treads. The neighbouring street plane
    // continues *under* the bank for the sake of its spline support.
    for j in 22..=25 {
        raw[cover + 128 * j + 60..cover + 128 * j + 65].fill(PAVEMENT | STEPS);
        raw[cover + 128 * j + 65] = GRASS_HERE;
    }
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert_eq!(load(), 1);
    STATE.with(|s| {
        let mut packs = s.packs.borrow_mut();
        let p = &mut packs[0];
        p.walk_grade = vec![0; p.ground.len()];
        p.walk_grade[12 * 65 + 32] = -320;
    });
    let y = footing(320, 120).0 - 1;
    assert_eq!(kind_single(320, y, 120), road::PAVING);
    assert!(
        road::surveyed([320, y, 120], 0.5, 0.5, road::PAVING).is_none(),
        "do not pull a stair edge down to the lower street"
    );
    reset();
}

#[test]
fn a_measured_walk_cuts_through_short_asphalt_returns_on_an_open_bank() {
    reset();
    let mut raw = pack();
    let cover = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for (i, row) in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0.iter_mut().enumerate() {
        let y = 100
            + i % 65
            + match i / 65 {
                0..=9 => 0,
                10 => 3,
                11 => 8,
                12 => 14,
                13 => 22,
                _ => 28,
            };
        row.copy_from_slice(&(y as i16).to_le_bytes());
    }
    // The back 1 m of asphalt never reaches a full lane. On the
    // eastern end it widens into a real second street. Keep that lane.
    raw[cover + 128 * 20..cover + 128 * 38].fill(GRASS_HERE);
    for j in 20..23 {
        raw[cover + 128 * j..cover + 128 * (j + 1)].fill(PAVEMENT);
        raw[cover + 128 * j + 62..cover + 128 * j + 66].fill(GRASS_HERE);
    }
    for j in 28..30 {
        raw[cover + 128 * j..cover + 128 * (j + 1)].fill(ROAD);
    }
    for j in 30..36 {
        raw[cover + 128 * j + 105..cover + 128 * (j + 1)].fill(ROAD);
    }
    let edges = [
        (false, vec![[10, 99], [630, 101]]),
        (false, vec![[630, 140], [10, 140]]),
    ];
    assert_eq!(kerb_payload(&edges, b"SW01\x15\0\0\0"), 2);
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert!(cook(false) > 0);
    STATE.with(|s| *s.room.borrow_mut() = s.cooked.borrow().clone());
    assert_eq!(load(), 1);
    let class = |x, z| street_probe(x, z)[1] as u8 & 7;
    for x in 280..360 {
        for z in 102..117 {
            assert_eq!(class(x, z), PAVEMENT, "inside the walk at {x},{z}");
            assert!(
                (surface4(x, z) - surface4(x, 102)).abs() <= 2,
                "paving pulled up by the bank at {x},{z}"
            );
        }
        assert_eq!(class(x, 119), YARD);
        assert_eq!(class(x, 144), GRASS_HERE);
    }
    assert_eq!(class(560, 144), ROAD);
    STATE.with(|s| {
        state_with_ref(&s.packs, |packs| {
            let owned = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, 475, 118, 1, 0);
            let cut = owned.curb.expect("a fine retaining edge along the slab");
            let c = owned.as_column(packs);
            let mut rows = Vec::new();
            let result = curb_rows(&c, cut, &[], packs, 475, 118, 128, None, &mut rows);
            assert!(matches!(result, CurbOutcome::Carved));
            let band = rows
                .iter()
                .filter(|r| r.y == 151 * 8 && (r.kind == 0 || r.kind == road::COPING));
            assert_eq!(band.count(), 4);
            let mut cells = vec![0; SIDE * SIDE * SIDE];
            for y in 128..=c.g + c.kerb {
                cells[at(0, (y - 128) as usize, 0)] = kind_at(&c, 475, y, 118, 1);
            }
            cells[at(0, 23, 0)] = kind(crate::kinds::WOOD, OWN);
            rows.clear();
            let boundary = EditBoundary::new();
            let live = Some((&cells[..], 0, 0, &boundary));
            assert!(matches!(
                curb_rows(&c, cut, &[], packs, 475, 118, 128, live, &mut rows),
                CurbOutcome::Edited
            ));
            assert!(rows.is_empty());
        })
    });
    reset();
}

#[test]
fn a_cut_bank_retains_its_slope_behind_a_level_footway() {
    let mut raw = pack();
    for (i, row) in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0.iter_mut().enumerate() {
        let bank = ((i / 65).saturating_sub(8) * 6).min(28);
        row.copy_from_slice(&((100 + i % 65 + bank) as i16).to_le_bytes());
    }
    // The coarse survey puts turf over the outer metre of the lane,
    // concrete over half the walk and an intentional flight further on.
    let cover = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    raw[cover + 128 * 18..cover + 128 * 38].fill(GRASS_HERE);
    raw[cover + 128 * 20..cover + 128 * 22].fill(PAVEMENT);
    raw[cover + 128 * 20 + 91..cover + 128 * 20 + 97].fill(PAVEMENT | STEPS);
    let road = [(false, vec![[10, 100], [630, 100]])];
    for late in [false, true] {
        reset();
        let survey = || assert_eq!(kerb_payload(&road, b"SW01\x2e\0"), 1);
        if !late { survey(); }
        STATE.with(|s| *s.room.borrow_mut() = raw.clone());
        assert!(cook(false) > 0);
        STATE.with(|s| *s.room.borrow_mut() = s.cooked.borrow().clone());
        assert_eq!(load(), 1);
        if late { survey(); }
        let class = |x, z| street_probe(x, z)[1] as u8 & (7 | STEPS);
        for z in 90..118 {
            assert_eq!(class(320, z), if z < 100 { ROAD } else { PAVEMENT }, "column {z}, late {late}");
        }
        assert_eq!(class(320, 119), YARD);
        assert_eq!(class(320, 124), GRASS_HERE);
        assert_eq!(class(470, 102), PAVEMENT | STEPS);
        let line = [96, 101, 116, 119, 133].map(|z| surface4(320, z));
        assert!((line[0] - 532).abs() <= 2 && (line[1] - line[0] - 4).abs() <= 1, "{line:?}");
        assert!((line[2] - line[1]).abs() <= 2, "{line:?}");
        assert!(line[3] >= line[2] + 14 && line[4] >= 640, "{line:?}");
    }
    reset();
}

#[test]
fn opposite_roads_on_a_steep_planted_median_keep_their_own_kerbs() {
    reset();
    let mut raw = pack();
    let cover = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for (i, row) in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0.iter_mut().enumerate() {
        let y = 100 + i % 65 + match i / 65 { 0..=9 => 0, 10 => 5, 11 => 13, 12 => 25, _ => 39 };
        row.copy_from_slice(&(y as i16).to_le_bytes());
    }
    // Only the lower curb is present in the 50 cm raster. The two
    // outline surveys are 3.5 m apart, with 3.9 m of relief between.
    raw[cover + 128 * 20..cover + 128 * 21].fill(PAVEMENT);
    raw[cover + 128 * 21..cover + 128 * 27].fill(GRASS_HERE);
    raw[cover + 128 * 27..cover + 128 * 37].fill(ROAD);
    let edges = [(false, vec![[10, 100], [630, 100]]), (false, vec![[630, 135], [10, 135]])];
    assert_eq!(take_kerbs(&edges), 2);
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert!(cook(false) > 0);
    STATE.with(|s| *s.room.borrow_mut() = s.cooked.borrow().clone());
    assert_eq!(load(), 1);
    let class = |z| street_probe(320, z)[1] as u8 & 7;
    for z in 99..=135 {
        let c = match z {
            99 | 135 => ROAD,
            // A walk is surveyed behind the lower kerb. The upper one is a 20 cm stone with the planting right behind it.
            100..=102 | 133..=134 => PAVEMENT,
            109..=125 | 131..=132 => GRASS_HERE,
            _ => continue,
        };
        assert_eq!(class(z), c, "median at {z}");
    }
    for (a, b) in [(98, 101), (136, 133)] {
        let reveal = surface4(320, b) - surface4(320, a);
        assert!((reveal - 4).abs() <= 1, "curb at {b}, {reveal} quarter cells");
    }
    assert!((ground(320, 140) - ground(320, 90) - 39).abs() <= 1);
    reset();
}

#[test]
fn two_full_width_walks_on_a_concrete_median_do_not_ramp_between_lanes() {
    reset();
    let mut raw = pack();
    let cover = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for (i, row) in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0.iter_mut().enumerate() {
        // The bare-earth grid spans 2.4 m of relief in the middle
        // of a 3.4 m paved divider. Both streets climb at 10%.
        let y = 100 + i % 65 + match i / 65 { 0..=10 => 0, 11 => 3, 12 => 20, _ => 24 };
        row.copy_from_slice(&(y as i16).to_le_bytes());
    }
    raw[cover + 128 * 20..cover + 128 * 27].fill(PAVEMENT);
    raw[cover + 128 * 27..cover + 128 * 39].fill(ROAD);
    // A half-metre bed in the upper walk must not pull the lower
    // walk uphill, even on the approach just before the bed.
    raw[cover + 128 * 24 + 60..cover + 128 * 24 + 64].fill(GRASS_HERE);
    let edges = [(false, vec![[10, 100], [630, 100]]), (false, vec![[630, 134], [10, 134]])];
    assert_eq!(take_kerbs(&edges), 2);
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert!(cook(false) > 0);
    STATE.with(|s| *s.room.borrow_mut() = s.cooked.borrow().clone());
    assert_eq!(load(), 1);
    for x in 280..340 {
        for (road, edge, side) in [(98, 100, 1), (136, 133, -1)] {
            let lane = surface4(x, road);
            for d in 1..=14 {
                let z = edge + d * side;
                if (300..320).contains(&x) && (120..125).contains(&z) {
                    // Preserve all four land samples. Interpolation can
                    // round the corners, but the spine must stay soil.
                    let cell = street_probe(x, z);
                    assert_eq!(cell[0] as u8 & 7, GRASS_HERE, "bed at {x}, {z}");
                    if z == 122 {
                        assert_eq!(cell[1] as u8 & 7, GRASS_HERE, "soil at {x}, {z}");
                    }
                    continue;
                }
                let walk = surface4(x, z);
                assert_eq!(street_probe(x, z)[1] as u8 & 7, PAVEMENT);
                assert!((walk - lane - 4).abs() <= 2, "({x}, {z}) lane {lane}, walk {walk}");
            }
        }
        let caps = (114..121).filter(|&z| street_probe(x, z)[1] as u8 & 7 == YARD).count();
        assert_eq!(caps, 1, "one retaining face at x={x}");
    }
    reset();
}

#[test]
fn a_split_level_median_keeps_two_lanes_and_one_retaining_face() {
    reset();
    let mut raw = pack();
    let cover = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for (i, row) in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0.iter_mut().enumerate() {
        // The 1 m grid samples halfway down the real concrete divider.
        let y = 100 + i % 65 + match i / 65 { 0..=9 => 14, 10 => 11, 11 => 3, _ => 0 };
        row.copy_from_slice(&(y as i16).to_le_bytes());
    }
    raw[cover + 128 * 20..cover + 128 * 22].fill(PAVEMENT);
    raw[cover + 128 * 22..cover + 128 * 34].fill(ROAD);
    let edges = [(false, vec![[10, 100], [630, 100]]), (false, vec![[630, 111], [10, 111]])];
    assert_eq!(take_kerbs(&edges), 2);
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert!(cook(false) > 0);
    STATE.with(|s| *s.room.borrow_mut() = s.cooked.borrow().clone());
    assert_eq!(load(), 1);
    for x in 300..340 {
        for (a, b) in [(98, 101), (112, 108)] {
            let road = surface4(x, a);
            let walk = surface4(x, b);
            assert!((walk - road - 4).abs() <= 1, "x={x}, edge at {b}: {road} to {walk}");
        }
        assert!((ground(x, 97) - ground(x, 112) - 14).abs() <= 2);
        let cap = (102..108).filter(|&z| street_probe(x, z)[1] as u8 & 7 == YARD).collect::<Vec<_>>();
        assert_eq!(cap, vec![104]);
        assert!((surface4(x, cap[0]) - surface4(x, 102)).abs() <= 1);
        let y = ground(x, cap[0]);
        let contact = road::surveyed([x, y, cap[0]], 0.5, 0.5, road::COPING).unwrap().0;
        assert!((contact * 4. - surface4(x, cap[0]) as f32).abs() <= 1.);
        assert!(road::surveyed([x, y-1, cap[0]], 0.5, 0.5, road::COPING).is_none());
    }
    // The wall cuts the centre of the low column. Even a metre
    // under the high road its section must be four eighths wide.
    STATE.with(|state| state_with_ref(&state.packs, |packs| {
        let owned = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, 320, 105, 1, 0);
        let cut = owned.curb.expect("divider cut");
        let col = owned.as_column(packs);
        let mut rows = Vec::new();
        let outcome = curb_rows(&col, cut, &[], packs, 320, 105, 128, None, &mut rows);
        assert!(matches!(outcome, CurbOutcome::Carved));
        let band: Vec<_> = rows.iter().filter(|r| r.y == 140 * 8 && r.kind == road::COPING).collect();
        assert_eq!(band.len(), 4);
        assert!(band.iter().all(|r| r.x1 - r.x0 == 8));
        // A later dig through that column owns the cut.
        let mut cells = vec![0; SIDE * SIDE * SIDE];
        for y in 128..=col.g + col.kerb {
            cells[at(0, (y - 128) as usize, 0)] = kind_at(&col, 320, y, 105, 1);
        }
        cells[at(0, 12, 0)] = kind(crate::kinds::WOOD, OWN);
        rows.clear();
        let boundary = EditBoundary::new();
        let live = Some((&cells[..], 0, 0, &boundary));
        let outcome = curb_rows(&col, cut, &[], packs, 320, 105, 128, live, &mut rows);
        assert!(matches!(outcome, CurbOutcome::Edited));
        assert!(rows.is_empty());
    }));
    let field = road::field(320, 100);
    let grid = unsafe { std::slice::from_raw_parts(field, road::field_words()) };
    let offset = grid[2 + 2 * 128 * 128] as usize;
    assert!(offset > 2 * 128 * 128, "upper profile must reach the visibility pass");
    let i = 2 + 64 * 128 + 64;
    assert!(grid[offset + i] - grid[i] > 10.);
    assert!(grid[offset + i + 2 * 128 * 128] > 0.);
    assert!(grid[offset + i + 128 + 2 * 128 * 128] < 0.);
    reset();
}

#[test]
fn a_pavement_spanning_a_bank_reads_the_same_gutter_on_both_tiles() {
    reset();
    let edges = [(false, vec![[10, 620], [630, 620]])];
    assert_eq!(take_kerbs(&edges), 1);
    let mut raw = pack();
    let y = |x: usize, z: usize| (100 + x + if z >= 64 { 12 } else { 0 }) as i16;
    for (i, row) in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0.iter_mut().enumerate() {
        row.copy_from_slice(&y(i % 65, i / 65).to_le_bytes());
    }
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert!(walk_seams::bay_gutter_samples() > 0);
    let stations = STATE.with(|s| s.cooked.borrow().clone());
    STATE.with(|s| *s.room.borrow_mut() = stations.clone());
    assert!(walk_seams::bay_pack_gutters() > 0);
    let survey = STATE.with(|s| s.cooked.borrow().clone());
    let transect = |offset: usize| STATE.with(|s| {
        // A 4 m land-cover collar on either side of the grid.
        let mut p = Pack {
            gx0: 0, gz0: offset as i32 * 10, gw: 65, gstep: 10,
            tx0: -40, tz0: offset as i32 * 10 - 40, tw: 144, tstep: 5,
            class: (0..144 * 144).map(|i| match offset * 10 + i / 144 * 5 {
                0..660 => ROAD, 660..710 => PAVEMENT, _ => YARD,
            }).collect(),
            ground: (0..65 * 65).map(|i| y(i % 65, offset + i / 65)).collect(),
            ..Default::default()
        };
        walk_grade::fit(&mut p, &s.kerbs.borrow());
        [63, 64, 65].map(|row: usize| p.grade_sample((row.saturating_sub(offset).min(64)) * 65 + 32))
    });
    assert_eq!(transect(0)[1], 144., "with no stations the high edge survives");
    assert_eq!(kerb_payload(&edges, &survey), 1);
    let (left, right) = (transect(0), transect(64));
    assert_eq!(left[1], right[1]);
    assert!((left[1] - 132.28).abs() < 0.1, "{left:?}");
    assert!((right[2] - left[0] - 0.28).abs() < 0.05, "{left:?} {right:?}");
    for i in [4, 11, 15, survey.len() - 1] {
        assert_eq!(kerb_payload(&edges, &survey[..i]), -1);
    }
    for (pos, value) in [(4, u32::MAX), (8, 1), (12, 1023), (12, 2048), (16, 1)] {
        let mut bad = survey.clone();
        bad[pos..pos + 4].copy_from_slice(&value.to_le_bytes());
        assert_eq!(kerb_payload(&edges, &bad), -1, "bad record at {pos}");
    }
    assert_eq!(transect(64), right, "bad survey changed the fitted grade");
    STATE.with(|s| *s.room.borrow_mut() = stations.repeat(2));
    assert_eq!(walk_seams::bay_pack_gutters(), -1, "duplicate station");
    reset();
}

// The tile's survey extends into a collar. A landing centred one cell
// across the seam must see the same fillet while both tiles fit it.
#[test]
fn a_crossing_return_in_the_tile_collar_keeps_its_drop() {
    reset();
    with_pack(|| STATE.with(|s| {
        let ps = &mut *s.packs.borrow_mut();
        let p = &mut ps[0];
        let mut returns = walk_returns::Returns::default();
        let mut openings = landings::Landings::default();
        for (x, z) in [(177., -1.), (-2., 178.), (641., 337.), (342., 646.)] {
            let arc = walk_returns::Return { x, z: z + 15., u: 1., v: 0., len: 36., blend: 0., shift: 16. };
            returns.runs.push(arc);
            openings.add(landings::Landing { x, z, u: 1., v: 0., drive: 0. });
        }
        returns.index(p);
        openings.index(p);
        p.returns = returns;
        p.landings = openings;
        for c in &p.landings.cuts {
            assert_eq!(p.return_offset(c.x, c.z, -2.), 3., "collar lost return at {}, {}", c.x, c.z);
            assert_eq!(p.curb_rise(c.x as i32, c.z as i32, 0., 0.), 0.);
        }
    }));
}

#[test]
fn built_garage_spans_drop_the_near_curb_only_over_clear_paving() {
    let mut site = pack();
    for y in site[64..64 + 65 * 65 * 2].chunks_mut(2) {
        y.copy_from_slice(&100_i16.to_le_bytes());
    }
    let walk = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    site[walk..walk + 128 * 30].fill(ROAD);
    site[walk + 128 * 30..walk + 128 * 40].fill(PAVEMENT);
    let side = site.len() - 16 - 48 + 8;
    for (detail, garden, open) in [(4, false, true), (0, false, false), (4, true, false)] {
        let mut raw = site.clone();
        raw[side..side + 4].copy_from_slice(&(3_i32 | detail << 24).to_le_bytes());
        if garden { raw[walk + 128 * 35..walk + 128 * 37].fill(GRASS_HERE); }
        for late in [false, true] {
            reset();
            let road = [(false, vec![[0, 150], [600, 150]])];
            if !late { assert_eq!(take_kerbs(&road), 1); }
            STATE.with(|s| *s.room.borrow_mut() = raw.clone());
            assert!(cook(false) > 0);
            STATE.with(|s| *s.room.borrow_mut() = s.cooked.borrow().clone());
            assert_eq!(load(), 1);
            if late { assert_eq!(take_kerbs(&road), 1); }
            let lip = |x| surface4(x, 151) - surface4(x, 148);
            assert_eq!(lip(332), if open { 0 } else { 4 }, "detail {detail}, garden {garden}, late {late}");
            assert_eq!(lip(224), 4);
            assert_eq!(surface4(332, 125), 404);
            assert_eq!(surface4(332, 182), surface4(224, 182), "ordinary crossfall behind the opening");
        }
    }
    reset();
}

#[test]
fn garage_thresholds_meet_the_walk_and_only_cut_the_facing_curb() {
    use crate::houses::record::{HouseStyle, HouseTrade, Site};
    let mut site = Site::level([800, 1340], 0, 100);
    site.streets = 1;
    site.width = 400;
    site.style = HouseStyle::ModernFlat.as_u8();
    site.trade = HouseTrade::Garages.as_u8();
    let mut raw = pack();
    for y in raw[64..64 + 65 * 65 * 2].chunks_mut(2) {
        y.copy_from_slice(&100_i16.to_le_bytes());
    }
    let survey = [(false, vec![[0, 100], [600, 100]])];
    for late in [false, true] {
        reset();
        landmarks(true);
        let mut sills = Vec::new();
        for (id, [x, z], foot, turn) in landmarks::raise(&[site.clone()]) {
            assert_eq!(hero(id, x, z, foot, turn), 1);
            landmarks::garage_sills(id, |_, s| {
                assert_eq!(s.along, [1., 0.]);
                sills.push((x + (s.at[0] / 4.) as i32, foot * 4 + s.at[1] as i32));
            });
        }
        assert!(!sills.is_empty());
        if !late { assert_eq!(take_kerbs(&survey), 1); }
        STATE.with(|s| *s.room.borrow_mut() = raw.clone());
        assert!(cook(false) > 0);
        STATE.with(|s| *s.room.borrow_mut() = s.cooked.borrow().clone());
        assert_eq!(load(), 1);
        if late { assert_eq!(take_kerbs(&survey), 1); }
        for &(x, y) in &sills {
            let lip = surface4(x, 130) - y;
            assert!(lip.abs() <= 2, "garage lip {lip} quarter cells at x={x}");
            assert_eq!(top(x, 101), road::PAVING);
            assert!((surface4(x, 101) - surface4(x, 98)).abs() <= 1);
            assert_eq!(surface4(x, 80), 404);
        }
        assert_eq!(surface4(40, 101) - surface4(40, 98), 4, "ordinary reveal");
        landmarks(false);
        for &(x, _) in &sills {
            assert_eq!(surface4(x, 101) - surface4(x, 98), 4, "removed garage");
        }
        landmarks(true);
        reset();
    }
}

#[test]
fn a_cooked_walk_needs_no_second_fit_and_is_valid_only_for_its_survey() {
    let edges = [(false, vec![[0, 100], [600, 100]])];
    let mut cuts = b"CW01".to_vec();
    for n in [1_i32, 0, 110, 92, 110, 20] {
        cuts.extend(n.to_le_bytes());
    }
    let mut raw = pack();
    let classes = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    raw[classes + 25 * 128 + 22] = GRASS_HERE;
    reset();
    assert_eq!(kerb_payload(&edges, &cuts), 1);
    STATE.with(|s| *s.room.borrow_mut() = raw.clone());
    assert!(cook(false) > 0);
    let cached = STATE.with(|s| s.cooked.borrow().clone());
    let extent = u32::from_le_bytes(cached[124..128].try_into().unwrap()) as usize;
    assert!(extent > 0, "each page, mover and sector core would have to fit this walk again");
    let use_tile = |bytes: &[u8]| {
        STATE.with(|s| *s.room.borrow_mut() = bytes.to_vec());
        load()
    };
    assert_eq!(use_tile(&raw), 1);
    let capture = || STATE.with(|s| {
        let packs = s.packs.borrow();
        let p = &packs[0];
        (p.class.clone(), p.walk_grade.clone(), p.lows.clone(), p.highs.clone())
    });
    let reference = capture();
    assert!(reference.1.iter().any(|d| *d != 0));
    assert_eq!(use_tile(&cached), 1);
    assert_eq!(capture(), reference);
    assert_eq!(footing(110, 101).0, ground(110, 101) + 1);
    assert_eq!(top(112, 127), road::PAVING);
    for end in [cached.len() - 1, cached.len() - extent] {
        assert_eq!(use_tile(&cached[..end]), -1);
        assert_eq!(capture(), reference);
    }
    assert_eq!(take_kerbs(&edges), 1);
    assert_eq!(use_tile(&cached), 1);
    assert_eq!(footing(110, 101).0, ground(110, 101) + 2, "stale crossing");
    assert_eq!(take_kerbs(&[]), 0);
    assert_eq!(use_tile(&cached), 1);
    assert_ne!(top(112, 127), road::PAVING, "stale material change");
    assert!(capture().1.is_empty());
    assert_eq!(kerb_payload(&edges, &cuts), 1);
    assert_eq!(capture(), reference, "survey arrived after the tile");
    reset();
}

#[test]
fn a_raster_only_crossing_has_a_flush_mouth_but_a_drive_has_no_warning_pad() {
    let mut ends = b"CW01".to_vec();
    for n in [1_i32, 1, 110, 92, 110, 20, 920, 400, 1040, 400] {
        ends.extend(n.to_le_bytes());
    }
    reset();
    STATE.with(|s| *s.room.borrow_mut() = pack());
    assert_eq!(load(), 1);
    assert_eq!(footing(110, 101).0, ground(110, 101) + 2);
    assert_eq!(kerb_payload(&[], &ends), 0);
    let packet = sidewalks::bay_sidewalks(180, 100);
    let words = sidewalks::bay_sidewalk_words();
    assert!(words > 261);
    let records = unsafe { std::slice::from_raw_parts(packet, words) };
    let edges = records[261..records[4] as usize].as_chunks::<7>().0;
    for x in [110, 245] {
        assert_eq!(footing(x, 101).0, ground(x, 101) + 1);
        assert_eq!(footing(x + 34, 101).0, ground(x + 34, 101) + 2);
        let cut = edges.iter().find(|e| (e[0] + records[0] - x as f32).abs() < 1. && e[4] == 0.).unwrap();
        assert!((cut[1] + records[1] - 100.).abs() < 1.);
        assert_eq!(cut[6] == 0., x == 110);
    }
    assert_eq!(take_kerbs(&[]), 0);
    assert_eq!(footing(110, 101).0, ground(110, 101) + 2);
    reset();
}

#[test]
fn hard_setback_meets_the_wall_without_paving_a_garden() {
    let mut raw = pack();
    let classes = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for j in 20..40 {
        for i in 38..84 {
            raw[classes + j * 128 + i] = if j < 30 { ROAD } else if j < 34 { PAVEMENT }
                else if (44..53).contains(&i) { GRASS_HERE } else { YARD };
        }
    }
    reset();
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert_eq!(load(), 1);
    let curb = [(false, vec![[190, 150], [420, 150]])];
    assert_eq!(take_kerbs(&curb), 1);
    for x in 285..335 {
        for z in 165..199 {
            assert_eq!(top(x, z), road::PAVING, "setback at {x},{z}");
        }
        assert_eq!(material(kind_single(x, ground(x,205) + 4, 205)), PLASTER);
    }
    assert_eq!(material(top(243, 186)), GRASS);
    assert_ne!(top(414, 183), road::PAVING, "open yard continues beside the wall");
    assert_eq!(take_kerbs(&[]), 0);
    assert_ne!(top(300, 185), road::PAVING);
    reset();
}

#[test]
fn a_walk_cut_into_a_bank_stays_on_grade_to_its_last_cell() {
    let mut bytes = pack();
    let classes = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for j in 23..30 {
        for i in 12..38 {
            bytes[classes + j * 128 + i] = if j < 26 { YARD } else { GRASS_HERE };
        }
    }
    // A 20% street. Starting two metres back, a steep bank rises
    // through the support of the street spline. Only the soft ground
    // should climb the bank.
    for j in 12..=18 {
        for i in 6..=18 {
            let at = 64 + (j * 65 + i) * 2;
            let h = 100 + i * 2 + (j - 12) * 6;
            bytes[at..at + 2].copy_from_slice(&(h as i16).to_le_bytes());
        }
    }
    reset();
    STATE.with(|s| *s.room.borrow_mut() = bytes);
    assert_eq!(load(), 1);
    let edges = [(false, vec![[0, 100], [600, 100]])];
    assert_eq!(take_kerbs(&edges), 1);
    for x in 95..130 {
        assert_eq!(top(x, 117), road::PAVING);
        assert_eq!(material(top(x, 118)), GRASS);
        let sample = |z| road::profile_on(road::PAVING, [x, footing(x,z).0 - 1, z], 0.5, 0.5).unwrap().0;
        assert!((sample(117) - sample(107) - 0.14).abs() < 0.07);
        assert!(ground(x, 149) > ground(x, 117) + 10);
    }
    assert_eq!(take_kerbs(&[]), 0);
    assert_ne!(top(110, 117), road::PAVING);
    reset();
}

#[test]
fn an_isolated_hole_in_the_unmeasured_paving_closes_without_erasing_a_verge() {
    let mut bytes = pack();
    let classes = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for (x, z, len, cover) in [(22, 25, 1, GRASS_HERE), (22, 29, 1, YARD), (44, 25, 5, GRASS_HERE)] {
        bytes[classes + z * 128 + x..][..len].fill(cover);
    }
    reset();
    STATE.with(|s| *s.room.borrow_mut() = bytes);
    assert_eq!(load(), 1);
    let edges = [(false, vec![[0, 100], [600, 100]])];
    assert_eq!(take_kerbs(&edges), 1);
    assert_eq!(top(112, 127), road::PAVING);
    assert_ne!(top(112, 147), road::PAVING, "yard continues at the back");
    assert_ne!(top(232, 127), road::PAVING, "a planted strip is wider than one raster cell");
    assert_eq!(take_kerbs(&[]), 0);
    assert_ne!(top(112, 127), road::PAVING);
    reset();
}

#[test]
fn surveyed_kerbs_carve_straight_diagonal_edges_at_subcell_precision() {
    // Diagonal kerb from (70, 90) -> (120, 120): LEFT normal points (+z, -x) = PAVEMENT, RIGHT (-z, +x) = ROAD.
    // Pack has road at z < 100, pavement at 100 <= z < 150, and yard at z >= 150 (road tint 7: measured asphalt, `MEASURED_ASPHALT`).
    let mut bytes = pack();
    let tops = 64 + 65 * 65 * 2;
    let classes = tops + 128 * 128 * 2;
    let tints = classes + 128 * 128;
    for j in 0..20 {
        for i in 0..128 {
            let k = j * 128 + i;
            bytes[classes + k] = ROAD | 128;
            bytes[tints + k] = 7;
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
    assert_eq!(load(), 1);
    assert_eq!(take_kerbs(&[(false, vec![[70, 90], [120, 120]])]), 1);

    // Point (100, 102) was PAVEMENT in raster (z >= 100), but lies on the RIGHT (ROAD) side of (70,90)->(120,120).
    // Vector kerb reclassifies it to ROAD and borrows the measured asphalt's grey, never dark OWN.
    assert_eq!(material(top(100, 102)), ASPHALT);
    assert_eq!((top(100, 102) >> 8) as u8, MEASURED_ASPHALT);
    assert_eq!(footing(100, 102).0, ground(100, 102) + 1);

    // Point (80, 99) was ROAD in raster (z < 100), but lies on the LEFT (PAVEMENT) side of the diagonal kerb.
    assert_eq!(material(top(80, 99)), CONCRETE);
    assert_eq!(footing(80, 99).0, ground(80, 99) + 2);

    // Build sector (1, 1, 1) covering x=64..128, y=64..128, z=64..128 with finer cells enabled:
    // kerb-straddling columns along the diagonal must be carved into 1.25 cm (8x8x8) fine cells.
    let mut s = Scratch::new();
    s.finer = true;
    s.start(1, 1, 1, 0);
    make(&mut s);
    let fine_curb_cells = s.cells.iter().filter(|&&c| c & FINE != 0 && (material(c) == CONCRETE || material(c) == ASPHALT)).count();
    assert!(fine_curb_cells >= 20, "expected sub-cell carved diagonal kerb columns, got {fine_curb_cells}");
    // Single-cell queries match sector coarse cells on both sides of the kerb.
    for (x, z) in [(100, 102), (80, 99), (90, 115)] {
        let gy = ground(x, z);
        assert_eq!(kind_single(x, gy, z), s.cells[at((x - 64) as usize, (gy - 64) as usize, (z - 64) as usize)] & !FINE);
    }
    clear();
}

#[test]
fn unkerbed_diagonal_road_carves_smooth_subcells() {
    let mut bytes = pack();
    let tops = 64 + 65 * 65 * 2;
    let classes = tops + 128 * 128 * 2;
    let tints = classes + 128 * 128;
    for j in 0..128usize {
        for i in 0..128usize {
            let k = j * 128 + i;
            if i + j < 44 {
                bytes[classes + k] = ROAD | 128;
                bytes[tints + k] = 7;
            }
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
    assert_eq!(load(), 1);

    let mut s = Scratch::new();
    s.finer = true;
    s.start(1, 1, 1, 0);
    make(&mut s);
    let fine_curb_cells = s.cells.iter().filter(|&&c| c & FINE != 0 && (material(c) == CONCRETE || material(c) == ASPHALT)).count();
    assert!(fine_curb_cells >= 20, "expected sub-cell carved unkerbed diagonal kerb columns, got {fine_curb_cells}");
    for (x, z) in [(75, 75), (115, 115), (120, 120)] {
        let gy = ground(x, z);
        assert_eq!(kind_single(x, gy, z), s.cells[at((x - 64) as usize, (gy - 64) as usize, (z - 64) as usize)] & !FINE);
    }
    clear();
}

#[test]
fn surveyed_kerb_strips_raster_bleed_only_when_continuous() {
    // Kerb along x = 100 running south -> north: LEFT (+x) = PAVEMENT, RIGHT (-x) = ROAD.
    // Raster has continuous ROAD bleed to x < 140 (4.0 m past kerb), then PAVEMENT for x >= 140.
    let mut bytes = pack();
    let tops = 64 + 65 * 65 * 2;
    let classes = tops + 128 * 128 * 2;
    let tints = classes + 128 * 128;
    for j in 0..128usize {
        for i in 0..28usize {
            let k = j * 128 + i;
            bytes[classes + k] = ROAD | 128;
            bytes[tints + k] = 7;
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
    assert_eq!(load(), 1);
    assert_eq!(take_kerbs(&[(false, vec![[100, 200], [100, 60]])]), 1);

    // Continuous bleed at x = 125 (2.5 m past kerb, > 1.8 m KERB_REACH) must be stripped to CONCRETE.
    assert_eq!(material(top(125, 110)), CONCRETE);
    // If a PAVEMENT median exists at x = 105..120 before another ROAD at x = 125..150, keep the far ROAD.
    clear();
    for j in 0..128usize {
        for i in 0..128usize {
            let k = j * 128 + i;
            let x = i * 5;
            if x < 105 || (120..160).contains(&x) {
                bytes[classes + k] = ROAD | 128;
                bytes[tints + k] = 7;
            } else {
                bytes[classes + k] = PAVEMENT;
            }
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
    assert_eq!(load(), 1);
    assert_eq!(take_kerbs(&[(false, vec![[100, 200], [100, 60]])]), 1);
    assert_eq!(material(top(130, 110)), ASPHALT);
    clear();
}

/// With `fine_cells(1)` enabled, `world_kind` on an unedited sloped Bay cell must not flip from air (`kind_single`)
/// to a padded `FINE` surface cell once an unrelated edit enters the same 64³ sector (#431), while user `Edit::Fine`
/// runs in `Ground` and visual `make_sector` grade/kerb bevels both continue to work.
#[test]
fn ground_kind_matches_kind_single_with_finer_and_edits() {
    use crate::kinds::{FINE, WOOD};
    let mut bytes = pack();
    // Slope the pack's ground grid along x so `road_top4` produces fractional quarter-cell pads above `c.g`.
    for j in 0..65usize {
        for i in 0..65usize {
            let h = 100i16 + (i as i16) * 2;
            let off = 64 + (j * 65 + i) * 2;
            bytes[off..off + 2].copy_from_slice(&h.to_le_bytes());
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()); }
    crate::world_forget();
    assert_eq!(load(), 1);

    // Find a cell in sector (1, 1, 1) (64..128) where visual `make` pads `FINE` into an air cell above `kind_single`.
    let mut s = Scratch::new();
    s.finer = true;
    s.start(1, 1, 1, 0);
    make(&mut s);
    let mut probe = None;
    'find: for z in 70..95i32 {
        for x in 70..120i32 {
            let y = ground(x, z) + 1;
            if !(64..128).contains(&y) { continue; }
            let visual = s.cells[at((x - 64) as usize, (y - 64) as usize, (z - 64) as usize)];
            if visual & FINE != 0 && kind_single(x, y, z) == 0 {
                probe = Some((x, y, z));
                break 'find;
            }
        }
    }
    let (px, py, pz) = probe.expect("sloped Bay pack should have a visual FINE grade cell above kind_single");
    assert_eq!(crate::world_kind(px, py, pz), 0, "before any edit, world_kind matches kind_single");
    // Enable `fine_cells(1)` after `Ground` exists (matching `world.onFine()` when a grain-4 thing is made).
    crate::fine_cells(1);

    // Lay and remove an edit in the same 64³ sector (away from probe), then query the edited column so `Ground::keep`
    // materializes sector (1, 1, 1) into `Ground::kept`.
    let ex = 66;
    let ez = 66;
    let ey = ground(ex, ez) + 2;
    let lay_words = [1, 1, ex, ex + 2, ey, ez, kind(WOOD, OWN) as i32];
    unsafe { std::ptr::copy_nonoverlapping(lay_words.as_ptr(), crate::edits_room(lay_words.len()), lay_words.len()); }
    crate::world_edit(-1);
    let clear_words = [1, 1, ex, ex + 2, ey, ez, 0];
    unsafe { std::ptr::copy_nonoverlapping(clear_words.as_ptr(), crate::edits_room(clear_words.len()), clear_words.len()); }
    crate::world_edit(-1);
    assert_eq!(crate::world_kind(ex, ey, ez), 0, "querying the edited column materializes sector (1,1,1) in Ground::kept");

    assert_eq!(
        crate::world_kind(px, py, pz),
        0,
        "after Ground::keep runs on the sector with fine_cells(1), unedited cell ({px},{py},{pz}) must still match kind_single (0)"
    );

    // User `Edit::Fine` (tag 3, grain 4) still applies in `Ground` and is readable via `world_kind`, without perturbing probe.
    let fx = 68;
    let fz = 68;
    let fy = ground(fx, fz) + 2;
    let fine_words = [3, 1, fx * 4, fx * 4 + 4, fy * 4, fz * 4, kind(WOOD, OWN) as i32];
    unsafe { std::ptr::copy_nonoverlapping(fine_words.as_ptr(), crate::edits_room(fine_words.len()), fine_words.len()); }
    crate::world_edit(-1);
    assert_eq!(
        material(crate::world_kind(fx, fy, fz) as Kind),
        WOOD,
        "user Edit::Fine must still be visible in world_kind"
    );
    assert_eq!(
        crate::world_kind(px, py, pz),
        0,
        "after Edit::Fine in the same sector, unedited cell ({px},{py},{pz}) must remain air"
    );

    crate::fine_cells(0);
    crate::world_forget();
    clear();
}

// Same 20% survey in both edit decoders. The street crosses the y=128
// sector seam at both 10 and 20 cm resolution.
fn replay_road(lod: u32, pos: [i32; 3], words: &[i32]) -> Kind {
    replay_road_block(lod, pos, words).0
}

fn replay_road_block(lod: u32, pos: [i32; 3], words: &[i32]) -> (Kind, Option<[Kind; 512]>) {
    let [x, y, z] = pos.map(|v| v >> lod);
    let [sx, sy, sz] = [x, y, z].map(|v| v / 64);
    let i = at((x % 64) as usize, (y % 64) as usize, (z % 64) as usize);
    let mut s = Scratch::new();
    s.finer = true;
    crate::fill(&mut s, sx, sy, sz, lod, &crate::read_edits(words));
    let read = |s: &Scratch| (s.cells[i], s.fine_of.get(&(i as u32)).map(|&slot| s.fine[slot as usize]));
    let expected = read(&s);
    crate::fill_encoded(&mut s, sx, sy, sz, lod, words, &mut vec![], &mut vec![]);
    assert_eq!(read(&s), expected, "decoder disagreement at {pos:?} L{lod}");
    expected
}

fn sloped_road() {
    let bytes = pack();
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);
}

#[test]
fn road_replay_partial_boxes_agree_with_l1_cuts_across_the_floor() {
    sloped_road();
    let cap = [137, 128, 11];
    let support = [137, 127, 11];
    let intact = replay_road(1, cap, &[]);
    assert_ne!(intact & FINE, 0);
    for y in [127, 129] {
        let eighth = [5, 1, 136, 137, y, y + 1, 10, 11, 0];
        assert_ne!(replay_road(1, support, &eighth), 0);
        assert_eq!(replay_road(1, cap, &eighth), intact, "partial air box at {y}");
        let whole = [5, 1, 136, 138, y - 1, y + 1, 10, 12, 0];
        assert_eq!(replay_road(1, cap, &whole), 0, "explicit clear at {y}");
    }
    // Coverage accumulates inside an edit. Both sectors must agree at
    // every threshold, including the survey's ground-band adjustment.
    let mut boxes = vec![5, 0];
    for y in 126..128 {
        for z in 10..12 {
            boxes.extend([136, 138, y, y + 1, z, z + 1, 0]);
            boxes[1] += 1;
            assert_eq!(replay_road(1, cap, &boxes) != 0, replay_road(1, support, &boxes) != 0);
        }
    }
    clear();
}

#[test]
fn road_replay_direct_blast_on_cap_can_miss_its_support() {
    sloped_road();
    for (z, hit) in [(20, false), (26, true)] {
        let blast = [0, 137, 130, z, 2, 0];
        let cap = [137, 128, z];
        let intact = replay_road(0, cap, &[]);
        assert_ne!(intact & FINE, 0);
        assert_ne!(replay_road(0, [137, 127, z], &blast), 0);
        assert_eq!(replay_road(0, cap, &blast), if hit { 0 } else { intact });
    }
    clear();
}

#[test]
fn road_replay_a_prior_cut_two_sectors_away_changes_the_budget() {
    // Two roads one sector apart vertically, both crossing the same column.
    let mut bytes = pack();
    for z in 4..65 {
        for x in 0..65 {
            let at = 64 + 2 * (65 * z + x);
            bytes[at..at + 2].copy_from_slice(&(36 + 2 * x as i16).to_le_bytes());
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);
    let low = [137, 64, 55];
    let high = [137, 128, 10];
    assert_ne!(replay_road(0, low, &[]) & FINE, 0);
    assert_ne!(replay_road(0, high, &[]) & FINE, 0);
    let clear_cell = |words: &mut Vec<i32>, y: i32, z: i32| {
        for dy in 0..4 {
            for dz in 0..4 { words.extend([548, 552, 4 * y + dy, 4 * z + dz, 0]); }
        }
    };
    let mut earlier = vec![3, 16];
    clear_cell(&mut earlier, 63, low[2]);
    assert_eq!(replay_road(0, low, &earlier), 0);
    // 16,383 complete wooden cells and the high support fit. Counting
    // the lower road's now-absent cap would make this stroke too large.
    let mut stroke = vec![3, 0];
    let wood = kind(crate::kinds::WOOD, OWN) as i32;
    for y in 76 * 4..80 * 4 {
        for z in 0..64 * 4 {
            let skip = y / 4 == 79 && z / 4 == 63;
            stroke.extend([128 * 4, (192 - skip as i32) * 4, y, z, wood]);
        }
    }
    clear_cell(&mut stroke, 64, low[2]);
    clear_cell(&mut stroke, 127, high[2]);
    stroke[1] = (stroke.len() as i32 - 2) / 5;
    assert_ne!(replay_road(0, high, &stroke) & FINE, 0);
    earlier.extend(stroke);
    assert_eq!(replay_road(0, [137, 127, high[2]], &earlier), 0, "owner refused");
    assert_eq!(replay_road(0, high, &earlier), 0, "peer refused");
    clear();
}

#[test]
fn road_replay_only_committed_neighbour_strokes_change_a_seam() {
    sloped_road();
    let support = [137, 127, 20];
    let cap = [137, 128, 20];
    let asphalt = replay_road_block(0, support, &[]);
    let intact = replay_road_block(0, cap, &[]);
    assert_ne!(intact.0 & FINE, 0);
    let wood = kind(crate::kinds::WOOD, OWN) as i32;
    // The first stroke reaches 20,480 cells. The second reaches only
    // 2,048 but each mixed 8³ block costs 273 words. Either limit must
    // reject the whole stroke, including the last rows at the seam.
    for (shift, layers, width) in [(2, 5, 64), (3, 1, 32)] {
        let n = 1 << shift;
        let mut words = vec![shift + 1, layers * 64 + n * n];
        for y in 64..64 + layers {
            for z in 0..64 { words.extend([128 * n, (128 + width) * n, y * n, z * n, wood]); }
        }
        let cut = words.len();
        for y in 127 * n..128 * n {
            for z in 20 * n..21 * n { words.extend([137 * n, 138 * n, y, z, 0]); }
        }
        assert_eq!(replay_road_block(0, support, &words), asphalt, "owner accepted shift {shift}");
        assert_eq!(replay_road_block(0, cap, &words), intact, "refused stroke changed the cap at shift {shift}");
        if shift == 3 {
            // Each half fits alone. In order, the first half has already
            // spent the words needed by the stroke reaching the seam.
            let split = 2 + 32 * 5;
            let first = [vec![4, 32], words[2..split].to_vec()].concat();
            let last = [vec![4, 32 + n * n], words[split..].to_vec()].concat();
            assert_eq!(replay_road_block(0, cap, &last), (0, None));
            let both = [first, last].concat();
            assert_ne!(replay_road(0, [128, 64, 0], &both) & FINE, 0);
            assert_eq!(replay_road_block(0, support, &both), asphalt);
            assert_eq!(replay_road_block(0, cap, &both), intact);
        }
        let accepted = [vec![shift + 1, n * n], words[cut..].to_vec()].concat();
        words.extend(accepted);
        assert_eq!(replay_road_block(0, support, &words), (0, None));
        assert_eq!(replay_road_block(0, cap, &words), (0, None));
    }
    clear();
}

#[test]
fn road_replay_fine_support_across_the_floor() {
    sloped_road();
    let cap = [137, 128, 20];
    let support = [137, 127, 20];
    let intact = replay_road_block(0, cap, &[]);
    assert_ne!(intact.0 & FINE, 0);
    let asphalt = replay_road(0, support, &[]) as i32;
    for shift in [2, 3] {
        let n = 1 << shift;
        let mut words = Vec::new();
        for material in [0, asphalt] {
            for y in 127 * n..128 * n {
                words.extend([shift + 1, n]);
                for z in 20 * n..21 * n {
                    words.extend([137 * n, 138 * n, y, z, material]);
                }
            }
            assert_eq!(replay_road(0, support, &words), material as Kind);
            assert_eq!(replay_road_block(0, cap, &words), if material == 0 { (0, None) } else { intact });
        }
    }
    clear();
}

#[test]
fn road_replay_last_fine_stroke_can_remove_support() {
    sloped_road();
    let cap = [142, 129, 20];
    let support = [142, 128, 20];
    let intact = replay_road_block(0, cap, &[]);
    assert_ne!(intact.0 & FINE, 0);
    for shift in [2, 3] {
        let n = 1 << shift;
        for mut words in [vec![], vec![1, 1, 160, 161, 150, 20, 0]] {
            words.extend([shift + 1, n * n]);
            for y in 128 * n..129 * n {
                for z in 20 * n..21 * n {
                    words.extend([142 * n, 143 * n, y, z, 0]);
                }
            }
            assert_eq!(replay_road_block(0, support, &words), (0, None));
            assert_eq!(replay_road_block(0, cap, &words), (0, None), "floating cap at shift {shift}");
            // Another stroke must start from the cleared column. Only
            // the explicitly painted subcells should survive.
            let wood = kind(crate::kinds::WOOD, OWN);
            words.extend([shift + 1, 1, 142 * n, 142 * n + 1, 129 * n, 20 * n, wood as i32]);
            let block = replay_road_block(0, cap, &words).1.unwrap();
            assert_eq!(block[0], wood);
            assert_eq!(block.iter().filter(|&&k| k != 0).count(), (8 / n).pow(3) as usize);
        }
    }
    clear();
}

#[test]
fn road_replay_rebuilds_the_grade_before_the_next_stroke() {
    sloped_road();
    let wood = kind(crate::kinds::WOOD, OWN) as i32;
    let first = [3, 1, 160 * 4, 160 * 4 + 1, 120 * 4, 80, wood];
    let fill = [1, 1, 133, 134, 128, 20, wood];
    let cut = [3, 1, 133 * 4, 133 * 4 + 1, 127 * 4, 80, 0];
    let cell = [133, 127, 20];
    let mixed = [first, fill, cut].concat();
    let expected = replay_road_block(0, cell, &[fill, cut].concat()).1.unwrap();
    let got = replay_road_block(0, cell, &mixed).1.unwrap();
    assert_eq!(expected.iter().filter(|&&k| k == 0).count(), 8);
    assert!(got == expected, "a stale provisional carving survived under the fill");
    assert_eq!(replay_road_block(0, [160, 120, 20], &mixed).1.unwrap()[0], wood as Kind);
    clear();
}

#[test]
fn road_replay_seam_follows_last_write() {
    sloped_road();
    let cap = [137, 128, 20];
    let intact = replay_road(0, cap, &[]);
    assert_ne!(intact & FINE, 0);
    let asphalt = replay_road(0, [137, 127, 20], &[]) as i32;
    for tag in [1, 2, 5] {
        let write = |y, k| if tag == 5 { vec![5, 1, 137, 138, y, y + 1, 20, 21, k] }
            else { vec![tag, 1, 137, 138, y, 20, k] };
        let mut words = write(127, 0);
        assert_eq!(replay_road(0, cap, &words), 0);
        words.extend(write(127, kind(crate::kinds::WOOD, OWN) as i32));
        assert_eq!(replay_road(0, cap, &words), 0, "wood cannot support an asphalt cap");
        words.extend(write(127, asphalt));
        assert_eq!(replay_road(0, cap, &words), intact, "restored support, tag {tag}");
        words.extend(write(128, 0));
        assert_eq!(replay_road(0, cap, &words), 0, "explicit cap cut, tag {tag}");
    }
    // A fill above the ceiling blocks carving only while it is still there.
    let road_cell = [133, 127, 20];
    let carved = replay_road(0, road_cell, &[]);
    assert_ne!(carved & FINE, 0);
    let mut words = vec![1, 1, 133, 134, 128, 20, asphalt];
    assert_eq!(replay_road(0, road_cell, &words) & FINE, 0);
    words.extend([1, 1, 133, 134, 128, 20, 0]);
    assert_eq!(replay_road(0, road_cell, &words), carved);
    clear();
}

#[test]
fn road_replay_blast_agrees_with_support_material() {
    sloped_road();
    for distance in [18, 2] {
        let blast = [0, 137, 127, 20 + distance, 16, 0];
        let support = replay_road(0, [137, 127, 20], &blast);
        assert_eq!(support != 0, distance == 18);
        assert_eq!(replay_road(0, [137, 128, 20], &blast) != 0, support != 0);
    }
    clear();
}

#[test]
fn road_replay_l1_stroke_through_centre_across_floor() {
    sloped_road();
    let cap = [137, 128, 11];
    let intact = replay_road(1, cap, &[]);
    assert_ne!(intact & FINE, 0);
    for shift in [2, 3] {
        for offset in [0, 1] {
            let x = 137 << shift;
            let stroke = [shift + 1, 1, x, x + 1, (127 << shift) + offset, 11 << shift, 0];
            assert_eq!(replay_road(1, [137, 127, 11], &stroke) == 0, offset == 0);
            assert_eq!(replay_road(1, cap, &stroke), if offset == 0 { 0 } else { intact });
        }
    }
    clear();
}

#[test]
fn road_replay_mixed_strokes_preserve_owned_cells_and_recheck_carvings() {
    sloped_road();
    let wood = kind(crate::kinds::WOOD, OWN) as i32;
    let first = [3, 1, 160 * 4, 160 * 4 + 1, 140 * 4, 80, wood];
    let mut words = first.to_vec();
    words.extend([5, 1, 137, 138, 127, 129, 20, 21, 0]);
    words.extend([3, 1, 137 * 4, 137 * 4 + 1, 128 * 4, 80, wood]);
    assert_eq!(material(replay_road(0, [137, 128, 20], &words)), crate::kinds::WOOD);
    let road_cell = [143, 129, 20];
    assert_ne!(replay_road(0, road_cell, &[]) & FINE, 0);
    let fill = [1, 1, 143, 144, 130, 20, wood];
    assert_eq!(replay_road(0, road_cell, &[first, fill].concat()), replay_road(0, road_cell, &fill));
    clear();
}

/// Broad 10 cm road cuts (`Edit::Runs`, `Edit::Boxes`, and `Edit::Ball` blasts) at L0 and L1 must skip fine
/// asphalt grading on cut columns, leave zero floating sub-cell wafers above emptied 10 cm road cells (including
/// across a sector Y boundary `g == low_y - 1` and beneath settled rubble), skip fine kerb slivers on cut kerbs,
/// and preserve smooth grading on adjacent uncut roads, pavements, and user `Edit::Fine` (#1418).
#[test]
fn broad_road_cuts_skip_fine_caps_and_preserve_intact_grading() {
    use crate::kinds::{BRICK, FINE, RUBBLE, WOOD};
    use crate::scratch::{BoxRun, Run};
    use crate::tree::Whole;
    use crate::{Edit, fill};

    let mut bytes = pack();
    // Steep 20% slope along x (`100 + i * 2` per 10-cell grid step => +0.2 cell/cell) so road_top4 alternates
    // between carving `g` and padding `g + 1`, and crosses the sector Y boundary `y = 128` around x = 140.
    for j in 0..65usize {
        for i in 0..65usize {
            let h = 100i16 + (i as i16) * 2;
            let off = 64 + (j * 65 + i) * 2;
            bytes[off..off + 2].copy_from_slice(&h.to_le_bytes());
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);
    // Diagonal kerb across sector (1, 1, 1) (x=64..128, z=64..128) to test cut vs intact kerbs too.
    assert_eq!(take_kerbs(&[(false, vec![[70, 90], [120, 120]])]), 1);

    // 1. L0 exact 10 cm cut (`Edit::Runs` clearing y <= g) over road strip x in 72..108, z in 68..86.
    let mut runs = Vec::new();
    for z in 68..86i32 {
        for x in 72..108i32 {
            let g = ground(x, z);
            for y in g - 6..=g {
                runs.push(Run { x0: x, x1: x + 1, y, z, kind: 0 });
            }
        }
    }
    let mut intact = Scratch::new();
    intact.finer = true;
    fill(&mut intact, 1, 1, 1, 0, &[]);

    let mut cut = Scratch::new();
    cut.finer = true;
    fill(&mut cut, 1, 1, 1, 0, &[Edit::Runs(runs.clone())]);

    let mut checked_padded = 0usize;
    for z in 68..86i32 {
        for x in 72..108i32 {
            let g = ground(x, z);
            let (cx, cz) = ((x - 64) as usize, (z - 64) as usize);
            let lgy = (g - 64) as usize;
            let lcap = (g + 1 - 64) as usize;
            assert_eq!(cut.cells[at(cx, lgy, cz)], 0, "cut road cell ({x},{g},{z}) must be air");
            assert_eq!(cut.cells[at(cx, lcap, cz)], 0, "no floating fine cap above cut road ({x},{},{z})", g + 1);
            assert!(!cut.fine_of.contains_key(&(at(cx, lgy, cz) as u32)), "cut road cell must not hold a fine block");
            assert!(!cut.fine_of.contains_key(&(at(cx, lcap, cz) as u32)), "cell above cut road must not hold a fine block");
            if surface4(x, z) > (g + 1) * 4 {
                assert_ne!(intact.cells[at(cx, lcap, cz)] & FINE, 0, "intact sloped road keeps padded grade cap");
                checked_padded += 1;
            }
        }
    }
    assert!(checked_padded > 100, "expected sloped road columns with padded caps, got {checked_padded}");
    assert!(
        cut.fine_of.len() + checked_padded <= intact.fine_of.len(),
        "broad cut must avoid allocating fine blocks on cut road columns (cut={}, intact={})",
        cut.fine_of.len(),
        intact.fine_of.len()
    );

    // Adjacent uncut road columns & uncut pavement columns retain full fine grading.
    let mut intact_road_fine = 0usize;
    let mut intact_pave_fine = 0usize;
    for z in 64..128i32 {
        for x in 112..126i32 {
            let g = ground(x, z);
            let top_mat = material(top(x, z));
            let (cx, cz) = ((x - 64) as usize, (z - 64) as usize);
            let has_fine = (g..=g + 2)
                .filter(|&y| (64..128).contains(&y))
                .any(|y| cut.cells[at(cx, (y - 64) as usize, cz)] & FINE != 0);
            if has_fine {
                if top_mat == ASPHALT { intact_road_fine += 1; }
                if top_mat == CONCRETE { intact_pave_fine += 1; }
            }
        }
    }
    assert!(intact_road_fine > 20, "uncut road columns must keep smooth fine grading ({intact_road_fine})");
    assert!(intact_pave_fine > 20, "non-asphalt pavement columns must keep smooth fine grading ({intact_pave_fine})");

    // 2. L0 `Edit::Boxes` cut through the diagonal kerb (x in 80..92, z in 94..106) leaves zero floating kerb slivers.
    // Clear through the highest *actual* course. The fitted crossfall
    // can put a whole unedited concrete cell at the old exclusive y=120.
    let over = (94..106).flat_map(|z| (80..92).map(move |x| ground(x, z) + 2)).max().unwrap();
    let kerb_box = BoxRun { x0: 80, x1: 92, y0: 110, y1: over, z0: 94, z1: 106, kind: 0 };
    let mut kerb_cut = Scratch::new();
    kerb_cut.finer = true;
    fill(&mut kerb_cut, 1, 1, 1, 0, &[Edit::Boxes(vec![kerb_box])]);
    for z in 94..106i32 {
        for x in 80..92i32 {
            let g = ground(x, z);
            let (cx, cz) = ((x - 64) as usize, (z - 64) as usize);
            for y in g..=g + 2 {
                if (64..128).contains(&y) {
                    assert_eq!(kerb_cut.cells[at(cx, (y - 64) as usize, cz)], 0, "cut kerb ({x},{y},{z}) must leave no fine sliver");
                }
            }
        }
    }

    // 3. Sector Y-boundary cut (`g == 127`, padded cap would land at `y == 128` = `cy == 0` of sector `sy = 2`):
    // find a road column where `ground(x, z) == 127` and `surface4(x, z) > 128 * 4`.
    let mut seam_col = None;
    'seam: for z in 10..60i32 {
        for x in 128..190i32 {
            if ground(x, z) == 127 && surface4(x, z) > 128 * 4 {
                seam_col = Some((x, z));
                break 'seam;
            }
        }
    }
    let (sx_col, sz_col) = seam_col.expect("20% sloped pack must cross y=127->128 with a padded grade cap");
    let mut seam_intact = Scratch::new();
    seam_intact.finer = true;
    fill(&mut seam_intact, 2, 2, 0, 0, &[]);
    assert_ne!(
        seam_intact.cells[at((sx_col - 128) as usize, 0, sz_col as usize)] & FINE,
        0,
        "intact sector (2,2,0) must have padded grade cap at cy=0"
    );
    // Cut stops at y1 = 128 (clears y = 120..128, i.e., up to g = 127, not entering sy = 2's y >= 128).
    let seam_box = BoxRun { x0: sx_col - 2, x1: sx_col + 3, y0: 120, y1: 128, z0: sz_col - 2, z1: sz_col + 3, kind: 0 };
    let mut seam_cut = Scratch::new();
    seam_cut.finer = true;
    fill(&mut seam_cut, 2, 2, 0, 0, &[Edit::Boxes(vec![seam_box])]);
    assert_eq!(
        seam_cut.cells[at((sx_col - 128) as usize, 0, sz_col as usize)],
        0,
        "sector Y-boundary cut clearing y=127 must suppress floating cap at y=128 (cy=0)"
    );

    // 4. Rubble landed on a carved road cell (`y == g`, `surface4 < (g + 1) * 4`) suppresses under-rubble carving.
    let mut carved_col = None;
    'carved: for z in 68..86i32 {
        for x in 72..108i32 {
            let g = ground(x, z);
            if surface4(x, z) < (g + 1) * 4 {
                carved_col = Some((x, g, z));
                break 'carved;
            }
        }
    }
    let (rx, rg, rz) = carved_col.expect("sloped road must have carved top columns");
    let check_rubble = |encoded: bool| {
        let words = [3, 1, 0, 1, 0, 0, kind(WOOD, OWN) as i32,
            1, 1, rx, rx + 1, rg + 1, rz, (kind(BRICK, grey(4)) | RUBBLE) as i32];
        let mut s = Scratch::new();
        s.finer = true;
        if encoded {
            crate::fill_encoded(&mut s, 1, 1, 1, 0, &words, &mut vec![], &mut vec![]);
        } else {
            fill(&mut s, 1, 1, 1, 0, &crate::read_edits(&words));
        }
        s.cells[at((rx - 64) as usize, (rg - 64) as usize, (rz - 64) as usize)]
    };
    assert_eq!(check_rubble(false), check_rubble(true), "out-of-sector stroke prematurely graded the road");
    let rubble = Edit::Runs(vec![Run { x0: rx, x1: rx + 1, y: rg + 1, z: rz, kind: kind(BRICK, grey(4)) | RUBBLE }]);
    let mut with_rubble = Scratch::new();
    with_rubble.finer = true;
    fill(&mut with_rubble, 1, 1, 1, 0, &[rubble]);
    assert_eq!(
        with_rubble.cells[at((rx - 64) as usize, (rg - 64) as usize, (rz - 64) as usize)] & FINE,
        0,
        "carved road cell under settled rubble must stay solid 10 cm with no air gap"
    );

    // 5. Blast (`Edit::Ball`) + user `Edit::Fine` in the same sector: blast leaves no floating cap, user Fine survives.
    let (bx, bz) = (90i32, 76i32);
    let bg = ground(bx, bz);
    let ufx = 112i32;
    let ufy = ground(ufx, 76) + 3;
    let user_fine = Edit::Fine(
        vec![Run { x0: ufx * 4, x1: ufx * 4 + 2, y: ufy * 4, z: 76 * 4, kind: kind(WOOD, OWN) }],
        2,
    );
    let mut blast_and_fine = Scratch::new();
    blast_and_fine.finer = true;
    fill(&mut blast_and_fine, 1, 1, 1, 0, &[Edit::Ball { centre: [bx, bg, bz], radius: 14, kind: 0 }, user_fine]);
    for z in (bz - 18).max(64)..=(bz + 18).min(127) {
        for x in (bx - 18).max(64)..=(bx + 18).min(127) {
            let g = ground(x, z);
            if !(64..127).contains(&g) { continue; }
            let (cx, cz) = ((x - 64) as usize, (z - 64) as usize);
            if blast_and_fine.cells[at(cx, (g - 64) as usize, cz)] == 0 && surface4(x, z) > (g + 1) * 4 {
                assert_eq!(
                    blast_and_fine.cells[at(cx, (g + 1 - 64) as usize, cz)],
                    0,
                    "blast crater rim ({x},{g},{z}) must not leave floating fine cap"
                );
            }
        }
    }
    assert_eq!(
        material(blast_and_fine.cells[at((ufx - 64) as usize, (ufy - 64) as usize, 76 - 64)]),
        WOOD,
        "user Edit::Fine must still apply alongside road blast"
    );

    // 6. L1 (`lod == 1`, 20 cm cells) road cut must also skip coarse_grade_rows caps over emptied coarse road cells.
    let l1_box = BoxRun { x0: 280, x1: 340, y0: 130, y1: 185, z0: 20, z1: 80, kind: 0 };
    let mut l1_cut = Scratch::new();
    l1_cut.finer = true;
    fill(&mut l1_cut, 2, 1, 0, 1, &[Edit::Boxes(vec![l1_box])]);
    for cz in 12..38usize {
        for cx in 14..40usize {
            for cy in 1..60usize {
                let wy = (64 + cy as i32) * 2;
                if wy >= 134 && wy < 180 {
                    assert_eq!(l1_cut.cells[at(cx, cy, cz)], 0, "L1 cut ({cx},{cy},{cz}) must not leave floating grade cap");
                }
            }
        }
    }

    // Unrelated edits must leave *every* graded kerb, road and raised pavement unchanged.
    for (sx, sy, sz, lod) in [(1, 1, 1, 0), (0, 0, 0, 1), (0, 1, 0, 1)] {
        let mut before = Scratch::new();
        before.finer = true;
        fill(&mut before, sx, sy, sz, lod, &[]);
        let mut after = Scratch::new();
        after.finer = true;
        let far = Run { x0: 64, x1: 65, y: 300, z: 70, kind: 0 };
        fill(&mut after, sx, sy, sz, lod, &[Edit::Runs(vec![far])]);
        let changed = before.cells.iter().zip(&after.cells).filter(|(a, b)| a != b).count();
        assert_eq!(changed, 0, "unrelated edit altered {changed} cells at L{lod}, sy={sy}");
        for (i, slot) in &before.fine_of {
            assert_eq!(before.fine[*slot as usize], after.fine[after.fine_of[i] as usize]);
        }
        if lod == 1 && sy == 0 {
            // At L1 a fine stroke through the cell centre replaces the entire graded cell.
            let i = *before.fine_of.keys().min().unwrap() as usize;
            let [x, y, z] = [(i % SIDE) as i32, (i / SIDE / SIDE) as i32, (i / SIDE % SIDE) as i32].map(|a| a * 8 + 4);
            let wood = kind(WOOD, OWN);
            let stroke = Run { x0: x, x1: x + 1, y, z, kind: wood };
            fill(&mut after, sx, sy, sz, lod, &[Edit::Fine(vec![stroke], 2)]);
            assert_eq!(after.cells[i], wood, "L1 stroke replaced by grading");
            crate::fill_encoded(&mut after, sx, sy, sz, lod, &[3, 1, x, x + 1, y, z, wood as i32], &mut vec![], &mut vec![]);
            assert_eq!(after.cells[i], wood, "encoded L1 stroke replaced by grading");
            let mut base = Scratch::new();
            base.finer = true;
            base.start(sx, sy, sz, lod);
            make_base(&mut base);
            // The author's value can match the ungraded cell. A deliberate
            // empty cell must stay empty even where grading would raise it.
            for empty in [true, false] {
                let i = before.fine_of.keys().map(|&v| v as usize).filter(|&i| (base.cells[i] == 0) == empty).min().unwrap();
                let [x, y, z] = [(i % SIDE) as i32, (i / SIDE / SIDE) as i32, (i / SIDE % SIDE) as i32].map(|a| a * 8 + 4);
                let words = [3, 1, x, x + 1, y, z, base.cells[i] as i32];
                for encoded in [false, true] {
                    if encoded {
                        crate::fill_encoded(&mut after, sx, sy, sz, lod, &words, &mut vec![], &mut vec![]);
                    } else {
                        fill(&mut after, sx, sy, sz, lod, &crate::read_edits(&words));
                    }
                    assert_eq!(after.cells[i], base.cells[i], "same-kind L1 stroke replaced by grading, encoded={encoded}");
                }
            }
        }
    }

    // Reversing independent authored fine and coarse edits cannot resurrect a procedural cap.
    let paint = [ufx * 4, ufx * 4 + 2, ufy * 4, 76 * 4, kind(WOOD, OWN) as i32];
    let mut mixed = vec![3, 1];
    mixed.extend(paint);
    mixed.extend([1, runs.len() as i32]);
    for r in &runs { mixed.extend([r.x0, r.x1, r.y, r.z, r.kind as i32]); }
    for encoded in [false, true] {
        let mut result = Scratch::new();
        result.finer = true;
        if encoded {
            crate::fill_encoded(&mut result, 1, 1, 1, 0, &mixed, &mut vec![], &mut vec![]);
        } else {
            fill(&mut result, 1, 1, 1, 0, &crate::read_edits(&mixed));
        }
        assert_eq!(material(result.cells[at((ufx - 64) as usize, (ufy - 64) as usize, 12)]), WOOD);
        for z in 68..86 {
            for x in 72..108 {
                let i = at((x - 64) as usize, (ground(x, z) - 63) as usize, (z - 64) as usize);
                assert_eq!(result.cells[i], 0, "cap above later cut at {x},{z}, encoded={encoded}");
                assert!(!result.fine_of.contains_key(&(i as u32)));
            }
        }
    }
    let mut edge = EditBoundary::new();
    let mut coarse = Scratch::new();
    coarse.start(0, 0, 0, 1);
    let mut b = BoxRun { x0: 0, x1: 2, y0: -1, y1: -1, z0: 0, z1: 2, kind: 0 };
    edge.boxes(&mut coarse, &[b]);
    assert!(!edge.below_cut(0, 0));
    b.y1 = 0;
    b.kind = kind(WOOD, OWN);
    edge.boxes(&mut coarse, &[b]);
    assert!(!edge.below_cut(0, 0));
    b.kind = 0;
    // At the survey edge this half-box covers air above the ground
    // band. The guard must make the same decision as the owning sector.
    let mut owner = Scratch::new();
    owner.start(0, -1, 0, 1);
    owner.cells[at(0, 63, 0)] = kind(WOOD, OWN);
    owner.boxes(&[b]);
    edge.boxes(&mut coarse, &[b]);
    assert_eq!(edge.below_kind(0, 0), Some(owner.cells[at(0, 63, 0)]));
    b.y0 = -2;
    edge.boxes(&mut coarse, &[b]);
    assert!(edge.below_cut(0, 0));

    // 7. Wire-encoded `make_sector` (`fill_encoded`) must match `fill` bit-for-bit on broad cuts.
    let mut words = vec![1i32, runs.len() as i32];
    for r in &runs {
        words.extend([r.x0, r.x1, r.y, r.z, r.kind as i32]);
    }
    crate::fine_cells(1);
    unsafe { std::ptr::copy_nonoverlapping(words.as_ptr(), crate::edits_room(words.len()), words.len()) };
    let enc_words = crate::make_sector(1, 1, 1, 0);
    assert!(enc_words > 1);
    let enc_tree = unsafe { std::slice::from_raw_parts(crate::tree_words(), enc_words) }.to_vec();
    let mut dir_tree = Vec::new();
    let Whole::Tree(dir_words) = crate::tree::encode_fine(&cut.cells, &cut.fine_of, &cut.fine, &mut dir_tree) else {
        panic!("expected tree");
    };
    assert_eq!(enc_words, dir_words);
    assert_eq!(enc_tree, dir_tree, "fill_encoded and fill must produce identical trees on broad road cuts");
    crate::edits_room(0);
    crate::fine_cells(0);
    STATE.with(|st| state_with_mut(&st.kerbs, |k| *k = Kerbs::default()));
    clear();
}

#[test]
fn kerbs_reject_bad_bytes() {
    assert_eq!(take_kerbs(&[(false, vec![[0, 0], [50, 0]])]), 1);
    for bad in [
        vec![1, 2, 3, 4],
        [0x4252_454bi32, 2, 0, 0].into_iter().flat_map(i32::to_le_bytes).collect(),
        [0x4252_454bi32, 1, -1, 0].into_iter().flat_map(i32::to_le_bytes).collect(),
        [0x4252_454bi32, 1, 1, 2].into_iter().flat_map(i32::to_le_bytes).collect(),
    ] {
        STATE.with(|st| state_with_mut(&st.room, |r| *r = bad));
        assert_eq!(kerbs(), -1);
    }
    // Previous valid kerb stayed loaded after rejections.
    assert!(STATE.with(|st| state_with_ref(&st.kerbs, |k| k.signed_distance(25.0, 2.0).is_some_and(|d| d > 1.5))));
    clear();
}

#[test]
fn skybridges_over_roads_stay_open_underneath_and_keep_normal_houses_solid() {
    // Pack spanning 0..400 in x and z (40 m x 40 m), ground at y = 20, roof at y = 90 (7 m above ground).
    // Road runs east-west across z in 150..250 (tstep=5 -> row 30..50).
    // Building 0: Pier-39-like L-shaped narrow skybridge (3 m wide) crossing north-south across the road
    //   from (100..130, 40..280) and turning east along (130..250, 250..280) over pavement.
    // Building 1: Normal 5 m wide corner-lot house at (300..350, 40..145), ROAD only on its south side,
    //   YARD on its east and west sides -> must NOT be treated as a skybridge.
    let (gw, gstep, tw, tstep) = (41i32, 10i32, 80i32, 5i32);
    let mut bytes = Vec::new();
    let b0_verts: &[[i32; 3]] = &[
        [100, 40, (18 << 24) | 3],
        [130, 40, (18 << 24) | 3],
        [130, 250, (18 << 24) | 3],
        [250, 250, (18 << 24) | 3],
        [250, 280, (18 << 24) | 3],
        [100, 280, (18 << 24) | 3 | 4],
    ];
    let b1_verts: &[[i32; 3]] = &[
        [300, 40, 3],
        [350, 40, 3],
        [350, 145, 3],
        [300, 145, 3 | 4],
    ];
    let nb = 2i32;
    let nv = (b0_verts.len() + b1_verts.len()) as i32;
    for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, nb, nv, 0, 0] {
        bytes.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(20i16.to_le_bytes()); }
    for _ in 0..(tw * tw) { bytes.extend(90i16.to_le_bytes()); }
    for r in 0..tw {
        for c in 0..tw {
            let z = r * tstep;
            let x = c * tstep;
            let cls = if (150..250).contains(&z) {
                ROAD
            } else if x >= 270 {
                YARD
            } else {
                PAVEMENT
            };
            bytes.push(cls);
        }
    }
    bytes.extend(vec![1u8; (tw * tw) as usize]); // tint
    let wall = kind(PLASTER, grey(2)) as u32;
    let trim = kind(PLASTER, grey(1)) as u32;
    let style = 30u32 | (30u32 << 8);
    // Building 0
    for w in [0i32, b0_verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
    // Building 1
    for w in [b0_verts.len() as i32, b1_verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
    for v in b0_verts.iter().chain(b1_verts.iter()) {
        for c in v { bytes.extend(c.to_le_bytes()); }
    }
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    // 1. Over the road under the N-S skybridge leg (115, 200): open air up to g+47, bridge deck from g+48..90, footing at ground.
    assert_eq!(kind_single(115, 35, 200), 0, "roadway under skybridge must be open air at car height");
    assert_eq!(kind_single(115, 67, 200), 0, "roadway under skybridge must stay clear up to 4.7 m");
    assert_ne!(kind_single(115, 70, 200), 0, "elevated skybridge deck must exist at 5.0 m");
    assert_eq!(footing(115, 200).0, 21, "footing under skybridge must be the road surface, not the roof");
    // 2. Connected E-W skybridge leg over pavement (200, 265): also elevated and clear underneath.
    assert_eq!(kind_single(200, 35, 265), 0, "connected L-leg of skybridge must be open underneath");
    assert_ne!(kind_single(200, 70, 265), 0, "connected L-leg deck must exist overhead");
    // 3. Just outside the skybridge edge (135, 200): no storefront awning on skybridge side.
    assert_eq!(kind_single(135, 52, 200), 0, "no storefront awning on skybridge side");
    // 4. Normal 5 m wide house beside road (325, 90): solid down to ground, footing on roof.
    assert_ne!(kind_single(325, 35, 90), 0, "normal narrow house must remain solid at ground floor");
    assert_eq!(footing(325, 90).0, 91, "normal narrow house footing must stay on roof");
    clear();
}

#[test]
fn a_house_alone_between_two_roads_along_it_is_not_a_skybridge() {
    // The Presidio's houses on Sherman Road and Simonds Loop (#425): no parcels, so the ground under and round
    // them is PAVEMENT, and each stands alone (a ring of four corners) 22 m long and 8.8 m deep, 9 m tall, between
    // two roads that run along its long walls and on past both its ends. Detected as a skybridge, it hung on
    // pillars over asphalt.
    let (gw, gstep, tw, tstep) = (41i32, 10i32, 80i32, 5i32);
    let verts: &[[i32; 3]] = &[[90, 160, 3], [310, 160, 3], [310, 248, 3], [90, 248, 3 | 4]];
    let mut bytes = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, verts.len() as i32, 0, 0] {
        bytes.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(20i16.to_le_bytes()); }
    for _ in 0..(tw * tw) { bytes.extend(110i16.to_le_bytes()); }
    for r in 0..tw {
        let z = r * tstep;
        for _ in 0..tw {
            bytes.push(if !(140..270).contains(&z) { ROAD } else { PAVEMENT });
        }
    }
    bytes.extend(vec![1u8; (tw * tw) as usize]);
    let wall = kind(PLASTER, grey(2)) as u32;
    let trim = kind(PLASTER, grey(1)) as u32;
    let style = 30u32 | (30u32 << 8);
    for w in [0i32, verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
    for v in verts { for c in v { bytes.extend(c.to_le_bytes()); } }
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    assert!(STATE.with(|st| state_with_ref(&st.packs, |p| p[0].skybridges.is_empty())), "a house alone between two roads must not be a skybridge");
    for &(x, z) in &[(200, 204), (120, 180), (290, 230)] {
        assert_ne!(kind_single(x, 35, z), 0, "the house must stand solid on the ground at ({x}, {z}), not on pillars");
        assert_ne!(material(top(x, z)), ASPHALT, "no asphalt in the house at ({x}, {z})");
        assert_eq!(footing(x, z).0, 111, "footing on the house is its roof at ({x}, {z})");
    }
    clear();
}

fn wide_skybridge_tile(rise_per_metre: i16, gw: i32) -> Vec<u8> {
    // Reproduces Two Embarcadero Center's 9.5 m wide landscaped pedestrian skybridge over Davis St:
    // - Road runs N-S across x in 120..280 (16 m wide), ground at y = 25.
    // - Skybridge spans E-W across x in 60..355 (29.5 m long), z in 150..245 (9.5 m wide),
    //   with a collinear split + duplicate vertex on the north edge (60 -> 325 -> 325 -> 355).
    // - Middle walkway slab sits at y = 81 (5.6 m above ground) between 8.0 m (y = 105) planter edges.
    // `gw` is the ground grid's samples a side, 10 cells apart; 41 covers the whole class grid.
    let (gstep, tw, tstep) = (10i32, 80i32, 5i32);
    let verts: &[[i32; 3]] = &[
        [60, 150, 3],
        [325, 150, 3],
        [325, 150, 3],
        [355, 150, 3],
        [355, 245, 3],
        [60, 245, 3 | 4],
    ];
    let mut bytes = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, verts.len() as i32, 0, 0] {
        bytes.extend(w.to_le_bytes());
    }
    for r in 0..gw {
        for _ in 0..gw {
            bytes.extend((25 + r as i16 * rise_per_metre).to_le_bytes());
        }
    }
    for r in 0..tw {
        let z = r * tstep;
        let roof_y: i16 = if (185..215).contains(&z) { 81 } else { 105 };
        for _ in 0..tw { bytes.extend((roof_y + (z as i16 + 5) * rise_per_metre / 10).to_le_bytes()); }
    }
    for r in 0..tw {
        let z = r * tstep;
        for c in 0..tw {
            let x = c * tstep;
            let inside_bridge = (60..355).contains(&x) && (150..245).contains(&z);
            let cls = if (120..280).contains(&x) && !inside_bridge {
                ROAD
            } else if (80..320).contains(&x) {
                PAVEMENT
            } else {
                YARD
            };
            bytes.push(cls);
        }
    }
    bytes.extend(vec![4u8; (tw * tw) as usize]);
    let wall = kind(CONCRETE, grey(5)) as u32;
    let trim = kind(CONCRETE, grey(4)) as u32;
    let style = 34u32 | (34u32 << 8);
    for w in [0i32, verts.len() as i32, wall as i32, trim as i32, style as i32, 25] { bytes.extend(w.to_le_bytes()); }
    for v in verts { for c in v { bytes.extend(c.to_le_bytes()); } }

    bytes
}

#[test]
fn a_building_between_two_legs_of_a_steep_switchback_stays_solid() {
    // The opposing road samples differ by 8.7 m over 14.5 m. The high roof of the
    // building between them gives clearance, so the old detector accepted the road pair.
    let bytes = wide_skybridge_tile(6, 41);
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    assert_ne!(material(top(200, 195)), ASPHALT, "the slope between the roads keeps its own surface");
    assert_ne!(kind_single(200, 155, 195), 0, "the building stays solid at ground level");
    clear();
}

#[test]
fn a_flat_skybridge_whose_far_road_is_past_the_loaded_ground_still_opens() {
    // The ground stops at z = 260, short of the south road probes at z = 270, as at a tile seam
    // before the neighbour loads. The class grid still says road there.
    let bytes = wide_skybridge_tile(0, 27);
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    assert_eq!(kind_single(200, 40, 198), 0, "open air at car height under the bridge");
    clear();
}

#[test]
fn wide_skybridge_with_split_edge_stays_open_and_paints_asphalt_across_full_width() {
    let bytes = wide_skybridge_tile(0, 41);
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    // 1. Open air at car/truck height across the entire 9.5 m width, including near edges and the split 3 m tail.
    for &(x, z) in &[(200, 160), (200, 198), (200, 235), (340, 198)] {
        assert_eq!(kind_single(x, 40, z), 0, "must be open air at car height at ({x}, {z})");
        assert_eq!(kind_single(x, 70, z), 0, "must stay clear up to 4.5 m at ({x}, {z})");
        assert_eq!(footing(x, z).0, 26, "footing under wide skybridge must be road level at ({x}, {z})");
    }
    // 2. Both the 5.6 m middle pedestrian walkway deck and the 8.0 m planter edges remain solid overhead.
    assert_ne!(kind_single(200, 76, 198), 0, "5.6 m pedestrian walkway deck must stay solid (no center slot)");
    assert_ne!(kind_single(200, 95, 165), 0, "8.0 m raised planter side wall must exist overhead");
    // 3. Asphalt continues beneath the entire 9.5 m width (including near north/south edges, proving centerline projection).
    for &z in &[160, 198, 235] {
        assert_eq!(material(kind_single(200, 25, z)), ASPHALT, "ground under wide skybridge must stay asphalt at z={z}");
    }
    clear();
}

#[test]
fn skybridge_straddling_tile_seam_opens_in_both_load_orders() {
    // Two adjacent 20 m tiles split at z = 200 (tile A: z=0..200 with margin to 220; tile B: z=200..400 with margin to 180).
    // An 8.4 m wide skybridge spans x=30..250, z=185..269 (crossing a N-S road at x=60..220).
    // Tile A alone cannot see the road south of z=269 (its raster ends at z=220), so cross-pack refresh must open
    // tile A's northernmost 1.5 m regardless of whether A or B loads first.
    let make_tile = |gz0: i32, tz0: i32| -> Vec<u8> {
        let (gw, gstep, tw, tstep) = (21i32, 10i32, 48i32, 5i32); // 200 cells ground, 240 cells top (20 cell margin each side)
        let verts: &[[i32; 3]] = &[
            [30, 185, 3],
            [250, 185, 3],
            [250, 269, 3],
            [30, 269, 3 | 4],
        ];
        let mut bytes = Vec::new();
        for w in [0x3159_4142i32, 0, gz0, 200, gstep, gw, 0, gz0, tstep, tw, 0, tz0, 1, verts.len() as i32, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(25i16.to_le_bytes()); }
        for _ in 0..(tw * tw) { bytes.extend(105i16.to_le_bytes()); }
        for r in 0..tw {
            let z = tz0 + r * tstep;
            for c in 0..tw {
                let x = c * tstep;
                let inside = (30..250).contains(&x) && (185..269).contains(&z);
                let cls = if (60..220).contains(&x) && !inside { ROAD } else { PAVEMENT };
                bytes.push(cls);
            }
        }
        bytes.extend(vec![4u8; (tw * tw) as usize]);
        let wall = kind(CONCRETE, grey(5)) as u32;
        let trim = kind(CONCRETE, grey(4)) as u32;
        let style = 34u32 | (34u32 << 8);
        for w in [0i32, verts.len() as i32, wall as i32, trim as i32, style as i32, 25] { bytes.extend(w.to_le_bytes()); }
        for v in verts { for c in v { bytes.extend(c.to_le_bytes()); } }
        bytes
    };
    let tile_a = make_tile(0, -20);
    let tile_b = make_tile(200, 180);

    for order in [[&tile_a, &tile_b], [&tile_b, &tile_a]] {
        clear();
        for tile in order {
            let at = room(tile.len());
            unsafe { std::ptr::copy_nonoverlapping(tile.as_ptr(), at, tile.len()) };
            assert!(load() > 0);
        }
        // Both sides of the z = 200 tile seam (z = 192 inside tile A, z = 208 inside tile B) stay open and paved.
        for &z in &[192, 199, 201, 230] {
            assert_eq!(kind_single(140, 40, z), 0, "seam curtain wall at z={z}");
            assert_ne!(kind_single(140, 80, z), 0, "elevated deck missing at z={z}");
            assert_eq!(material(kind_single(140, 25, z)), ASPHALT, "road asphalt missing at z={z}");
        }
    }
    clear();
}

#[test]
fn wide_skybridge_detector_keeps_private_lot_and_short_buildings_solid() {
    // Building 0: 12 m wide private-lot building (YARD underneath) sitting between two parallel roads
    //   (roads on north & south, touching only at corners/edges) -> must stay solid.
    // Building 1: Short 4.5 m tall 1-story park clubhouse (10 m wide) flanked by two parallel roads
    //   -> roof < g + SKYBRIDGE_CLEAR + 8, must stay solid (never evaporate).
    let (gw, gstep, tw, tstep) = (41i32, 10i32, 80i32, 5i32);
    let b0_verts: &[[i32; 3]] = &[
        [40, 100, 3],
        [180, 100, 3],
        [180, 220, 3],
        [40, 220, 3 | 4],
    ];
    let b1_verts: &[[i32; 3]] = &[
        [240, 100, 3],
        [360, 100, 3],
        [360, 200, 3],
        [240, 200, 3 | 4],
    ];
    let nv = (b0_verts.len() + b1_verts.len()) as i32;
    let mut bytes = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 2, nv, 0, 0] {
        bytes.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(20i16.to_le_bytes()); }
    for _r in 0..tw {
        for c in 0..tw {
            let x = c * tstep;
            // Building 0 is 10 m tall (y=120); Building 1 is 4.5 m tall (y=65, below skybridge deck minimum).
            let roof_y: i16 = if x < 210 { 120 } else { 65 };
            bytes.extend(roof_y.to_le_bytes());
        }
    }
    for r in 0..tw {
        let z = r * tstep;
        for c in 0..tw {
            let x = c * tstep;
            let cls = if x < 210 {
                // Building 0 sits on a private YARD lot; narrow road touches only near x=40..55 on both sides.
                if (40..55).contains(&x) && !(100..220).contains(&z) {
                    ROAD
                } else if (100..220).contains(&z) {
                    YARD
                } else {
                    PAVEMENT
                }
            } else {
                // Building 1 is flanked by parallel roads on both z < 100 and z >= 200.
                if !(100..200).contains(&z) { ROAD } else { PAVEMENT }
            };
            bytes.push(cls);
        }
    }
    bytes.extend(vec![1u8; (tw * tw) as usize]);
    let wall = kind(PLASTER, grey(2)) as u32;
    let trim = kind(PLASTER, grey(1)) as u32;
    let style = 30u32 | (30u32 << 8);
    for w in [0i32, b0_verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
    for w in [b0_verts.len() as i32, b1_verts.len() as i32, wall as i32, trim as i32, style as i32, 20] { bytes.extend(w.to_le_bytes()); }
    for v in b0_verts.iter().chain(b1_verts.iter()) { for c in v { bytes.extend(c.to_le_bytes()); } }

    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    assert_ne!(kind_single(110, 40, 160), 0, "private-lot building must stay solid at ground floor");
    assert_ne!(kind_single(300, 40, 150), 0, "short 4.5 m park building must stay solid and never vanish");
    clear();
}

#[test]
fn elevated_bridge_supports_vehicles_above_and_underneath_and_reclassifies_steep_cliffs() {
    // Build a pack with flat ground at y=100 on left half and a sheer 120% embankment cliff on right half (x=400..500)
    let mut bytes = Vec::new();
    let (gw, tw, gstep, tstep) = (65i32, 128i32, 10i32, 5i32);
    for v in [0x3159_4142i32, 0, 0, 640, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    for _ in 0..gw {
        for i in 0..gw {
            // Flat y=100 for i<=40, then sheer 12 cells/m (120% slope) cliff rising to y=220 for i=40..50
            let h = if i <= 40 { 100 } else if i <= 50 { 100 + (i - 40) * 12 } else { 220 };
            bytes.extend((h as i16).to_le_bytes());
        }
    }
    bytes.extend(vec![NONE; (tw * tw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    bytes.extend(vec![ROAD; (tw * tw) as usize]);
    bytes.extend(vec![8u8; (tw * tw) as usize]);
    clear();
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);

    // 1. Without any motorway bridge nearby, even a steep city hill street stays smooth ASPHALT (never regressing Telegraph Hill!)
    assert_eq!(material(kind_single(450, 160, 200)), ASPHALT, "steep non-motorway city hill stays asphalt");
    assert_eq!(material(kind_single(200, 100, 200)), ASPHALT, "flat street stays asphalt");

    // 2. Load a 1-span elevated motorway viaduct along x=[80..360], z=200 at y=200 (10 m above ground y=100)
    let flags: u16 = bridges::FLAG_MOTORWAY | bridges::FLAG_BARRIER_L | bridges::FLAG_BARRIER_R | (3 << 6) | (3 << 9); // layer=1
    let mut br = Vec::new();
    for w in [0x4744_5242i32, 1, 1, 2, 1] { br.extend(w.to_le_bytes()); }
    br.extend(flags.to_le_bytes());
    br.push(14); br.push(0);
    br.extend(2u16.to_le_bytes()); br.extend(0u16.to_le_bytes());
    // v0: (80, 200, y4=800 -> y=200), hl=50, hr=50
    for w in [80i32, 200, 800] { br.extend(w.to_le_bytes()); }
    br.extend([50u8, 50, 0, 0]);
    // v1: dx=280, dz=0, dy4=0
    for w in [280i16, 0, 0] { br.extend(w.to_le_bytes()); }
    br.extend([50u8, 50, 0, 0]);
    // 1 pier at (260, 200), y_top=187, y_bot=90, rad=9
    for w in [260i32, 200] { br.extend(w.to_le_bytes()); }
    for w in [187i16, 90] { br.extend(w.to_le_bytes()); }
    br.extend([9u8, 0, 127, 0, 35, 35, 0, 0]);
    unsafe { std::ptr::copy_nonoverlapping(br.as_ptr(), room(br.len()), br.len()) };
    assert_eq!(bridges(), 1);

    // The pier intersects the ground fill. Check both the buried and exposed portions.
    let mut sector = Scratch::new();
    for sy in 1..=3 { check_streamed_sector(&mut sector, 4, sy, 3, 0); }

    // 3. Inside the motorway corridor, the sheer 120% embankment cliff at x=450 becomes CONCRETE retaining wall!
    assert_eq!(material(kind_single(450, 160, 200)), CONCRETE, "sheer highway cliff near motorway becomes concrete retaining wall");
    assert_eq!(material(kind_single(200, 100, 200)), ASPHALT, "flat road under motorway stays asphalt");

    // Sector span reaches up above the bridge barrier (y >= 209)
    let (_, hi_s) = span(3, 3, 0);
    assert!(hi_s >= 3, "sector span must include elevated bridge deck at y=200 (sector sy=3)");

    // Car driving ON TOP of bridge: `under` from y=215 hits deck top (201)
    assert_eq!(under(180, 215, 200, 40), 201, "wheel ray above bridge must land on bridge deck");
    // Car driving UNDERNEATH bridge: open air at y=140, `under` from y=140 hits ground street (101)
    assert!(!solid_single(180, 140, 200), "open air underneath bridge deck");
    assert_eq!(under(180, 140, 200, 60), 101, "wheel ray under bridge must land on lower road");
    // Sector make matches kind_single across deck, barrier, and open air
    let mut s = Scratch::new();
    s.start(2, 3, 3, 0); // x=[128..192), y=[192..256), z=[192..256)
    make(&mut s);
    for ly in [0usize, 8, 12, 20] {
        let expected = s.cells[at(52, ly, 8)]; // x=180, z=200
        assert_eq!(kind_single(180, 192 + ly as i32, 200), expected, "sector/single mismatch at ly={ly}");
    }
    assert_eq!(bridge_y(180, 200, 1), 201);
    assert_eq!(bridge_y(180, 200, 0), i32::MIN);
    clear();
}

#[test]
fn hero_bridge_y_matches_golden_gate_deck_and_viaduct_clears_raw_lidar_mass() {
    // 1. Hero bridge deck height supports elevated traffic on Golden Gate Bridge (layer >= 1) while leaving
    //    ground-level Marine Drive / Fort Point (layer == 0) untouched (#249).
    clear();
    let mut bytes = Vec::new();
    let (gw, tw, gstep, tstep) = (65i32, 128i32, 10i32, 5i32);
    for v in [0x3159_4142i32, 0, 0, 640, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    // Flat ground at y=100; unattributed raw LiDAR BUILT mass extruded to y=200 across the whole pack.
    bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    bytes.extend(vec![200i16; (tw * tw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    bytes.extend(vec![ROAD | BUILT; (tw * tw) as usize]);
    bytes.extend(vec![8u8; (tw * tw) as usize]);
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);

    // Before loading a bridge, raw BUILT mass makes y=140 solid.
    assert!(solid_single(180, 140, 200), "raw BUILT mass starts solid without an elevated bridge");

    // Load a viaduct at y=200 (soffit ~186): raw BUILT mass curtain beneath the deck must be cleared to open air!
    let flags: u16 = bridges::FLAG_MOTORWAY | bridges::FLAG_BARRIER_L | bridges::FLAG_BARRIER_R | (3 << 6) | (3 << 9);
    let mut br = Vec::new();
    for w in [0x4744_5242i32, 1, 1, 2, 0] { br.extend(w.to_le_bytes()); }
    br.extend(flags.to_le_bytes());
    br.push(14); br.push(0);
    br.extend(2u16.to_le_bytes()); br.extend(0u16.to_le_bytes());
    for w in [80i32, 200, 800] { br.extend(w.to_le_bytes()); }
    br.extend([50u8, 50, 0, 0]);
    for w in [280i16, 0, 0] { br.extend(w.to_le_bytes()); }
    br.extend([50u8, 50, 0, 0]);
    unsafe { std::ptr::copy_nonoverlapping(br.as_ptr(), room(br.len()), br.len()) };
    assert_eq!(bridges(), 1);
    assert!(!solid_single(180, 140, 200), "raw LiDAR Mass curtain beneath viaduct deck must be open air");
    assert!(solid_single(180, 200, 200), "elevated viaduct driving deck stays solid");

    // Place a streamed suspension-bridge landmark centered at (10000, 10000), foot=0, heading +x (turn=0):
    // at u = -1260 m (curved south approach, centerline w = +33.9 m, driving lane at w = +38.5 m off the median)
    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    let mut raw_bricks: std::collections::HashMap<[i32; 3], [Kind; 64]> = std::collections::HashMap::new();
    // Place solid deck at u = -1260 m (vu = -12600), top surface at y = 60.0 m (occupying vy = 598..599, top = 600)
    for vu in -12608i32..=-12592 {
        for vw in 376i32..=396 {
            for (vy, k) in [(598i32, kind(CONCRETE, grey(5))), (599i32, kind(ASPHALT, grey(4)))] {
                let bkey = [vu.div_euclid(4), vy.div_euclid(4), vw.div_euclid(4)];
                let lx = vu.rem_euclid(4) as usize;
                let ly = vy.rem_euclid(4) as usize;
                let lz = vw.rem_euclid(4) as usize;
                raw_bricks.entry(bkey).or_insert([0; 64])[lx + 4 * lz + 16 * ly] = k;
            }
        }
    }
    let vol = landmarks::LandmarkVolume::from_bricks(1, raw_bricks);
    // Uniform 20 m knots from u = -1320 m to u = -1240 m
    let knots = vec![
        landmarks::DeckKnot { center_w: 65.0, half_w: 14.0, y_m: 55.5, slope_w: 0.0 }, // u = -1320
        landmarks::DeckKnot { center_w: 56.3, half_w: 14.0, y_m: 56.0, slope_w: 0.0 }, // u = -1300
        landmarks::DeckKnot { center_w: 45.0, half_w: 14.0, y_m: 58.0, slope_w: 0.0 }, // u = -1280
        landmarks::DeckKnot { center_w: 33.9, half_w: 14.0, y_m: 60.0, slope_w: 0.0 }, // u = -1260
        landmarks::DeckKnot { center_w: 22.0, half_w: 14.0, y_m: 62.0, slope_w: 0.0 }, // u = -1240
    ];
    let bridge_pack = landmarks::LandmarkPack {
        id: 9002,
        flags: 0,
        reach: [-1500.0, 0.0, -100.0, 1500.0, 250.0, 100.0],
        night: [0.0; 12],
        volumes: vec![vol],
        owns_grid: None,
        surface_grid: None,
        tread_grid: None,
        mask_grid: None,
        decks: vec![landmarks::DeckStrip {
            layer: 1,
            layer0_u_max: -1290.0,
            u0: -1320.0,
            du: 20.0,
            knots,
        }],
        shapes: None, house: None,
    };
    assert_eq!(landmarks::load(&bridge_pack.encode_lnd1()), 1);
    assert_eq!(hero(9002, 10000, 10000, 0, 0), 1);
    let gx = 10000 - 12600; // u = -1260 m
    let gz = 10000 + 385;   // driving lane ~4 m east of curved centerline (clear of center median barrier)
    let by = bridge_y(gx, gz, 1);
    assert!(by > 550 && by < 650, "Curved south approach returns elevated deck cell, got {by}");
    assert_eq!(bridge_y(gx, gz, 0), i32::MIN, "ground layer 0 under bridge does not snap up to bridge");
    assert_eq!(under(gx, by + 15, gz, 30), by, "wheel ray onto bridge south approach lane matches bridge_y exactly");
    assert_eq!(bridge_y(gx, 10000, 1), i32::MIN, "old straight south axis w=0 has no deck");
    // At the abutment (u = -1300 m, centerline w = +56.3 m), layer 0 highway stubs join the south landing cleanly.
    let abut_by = bridge_y(10000 - 13000, 10000 + 563, 0);
    assert!(abut_by > 540 && abut_by < 580, "Abutment layer 0 snaps to south landing deck, got {abut_by}");
    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    landmarks::drop_pack(9002);
    clear();
}

/// A guide may be told with a height that is no roadway's. What comes of it is no slope, and never a leg's push.
#[test]
fn a_slope_that_is_no_number_is_level() {
    use crate::landmark_shapes::{Frame, Guide, GuideKnot, LandmarkShapes, OVER_GUIDE};
    clear();
    begin();
    landmarks(true);
    let mut pack = landmarks::a_bridge(9004);
    let shapes = pack.shapes.as_ref().unwrap().shapes().to_vec();
    let guide = Guide { u0: -1.0, du: 1.0, knots: [5.0, 5.0, 1e38].map(|y| GuideKnot { y, ..GuideKnot::default() }).to_vec() };
    pack.shapes = Some(LandmarkShapes::new(vec![guide], vec![Frame { height: OVER_GUIDE, follows: true, ..Frame::FOOT }], shapes).unwrap());
    assert_eq!(landmarks::load(&pack.encode_lnd1()), 1);
    assert_eq!(hero(9004, 5000, 5000, 40, 0), 1);
    let cell = [4999, 89, 5005];
    let (h, _, grade) = road::graded_on(kind_single(cell[0], cell[1], cell[2]), cell, 0.5, 0.5).expect("the deck");
    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    landmarks::drop_pack(9004);
    clear();
    assert!(h.is_finite() && grade == [0.0; 2], "{h} {grade:?}");
}

/// A bridge told by its shapes is cells a step high at a time (#2325). A wheel rolls on the roadway they stand for, here on a
/// bridge turned 30 degrees: over its painted lines and its joints too, and by the top cell of each column only. Where that
/// one is gone it falls into the hole, and nothing else is rounded off.
#[test]
fn a_wheel_rolls_on_the_smooth_deck_of_a_bridge_told_by_its_shapes() {
    clear();
    begin();
    landmarks(true);
    assert_eq!(landmarks::load(&landmarks::a_bridge(9004).encode_lnd1()), 1);
    assert_eq!(hero(9004, 5000, 5000, 40, 523_599), 1);
    let (s, c) = std::f32::consts::FRAC_PI_6.sin_cos();
    let truth = |x: f32, z: f32| {
        let (dx, dz) = (x - 5000.0, z - 5000.0);
        40.0 + 50.0 + (dx * c + dz * s) * 0.03 + (dz * c - dx * s) * 0.01
    };
    let mut met = [0; 3];
    for i in 0..4000 {
        let (x, z) = (5000.0 - 180.0 + i as f32 * 0.093, 5000.0 - 90.0 + i as f32 * 0.041);
        let (cx, cz) = (x.floor() as i32, z.floor() as i32);
        let Some(y) = (60..120).rev().find(|&y| kind_single(cx, y, cz) != 0) else { panic!("no deck at {x}, {z}") };
        let laid = kind_single(cx, y, cz);
        let (h, runoff) = road::profile_on(laid, [cx, y, cz], x - x.floor(), z - z.floor()).expect("the deck");
        assert!((h - truth(x, z)).abs() < 0.02, "at {x}, {z}: {h} is no {}", truth(x, z));
        assert!((-0.06..-0.03).contains(&runoff), "a grade of 3 in 100 sheds some water: {runoff}");
        let (_, _, [gx, gz]) = road::graded_on(laid, [cx, y, cz], x - x.floor(), z - z.floor()).unwrap();
        assert!((gx - (0.03 * c - 0.01 * s)).abs() < 1e-3 && (gz - (0.03 * s + 0.01 * c)).abs() < 1e-3, "it climbs {gx}, {gz} at {x}, {z}");
        met[match material(laid) { ASPHALT => 0, PLASTER => 1, CONCRETE => 2, other => panic!("a roadway of {other}") }] += 1;
        // (Within a millimetre of a tie the next one is as near.)
        if (truth(cx as f32 + 0.5, cz as f32 + 0.5) - (y + 1) as f32).abs() > 0.49 {
            continue;
        }
        for off in [-4, -3, -2, -1, 1, 2] {
            assert!(road::profile_on(laid, [cx, y + off, cz], x - x.floor(), z - z.floor()).is_none(), "the cell {off} from its top at {x}, {z}");
        }
        assert!(road::profile_on(kind(STEEL, OWN), [cx, y, cz], 0.5, 0.5).is_none(), "a rail is no roadway");
    }
    assert!(met[0] > 3000 && met[1] > 50 && met[2] > 50, "{met:?} places on the blacktop, on paint and on joints");
    assert!(road::profile_on(kind(ASPHALT, OWN), [5000, 89, 5120], 0.5, 0.5).is_none(), "beside the deck");
    // Its last half metre climbs as the rest does.
    let y = (60..120).rev().find(|&y| kind_single(5385, y, 5222) != 0).expect("its end");
    let (_, runoff, [gx, gz]) = road::graded_on(kind_single(5385, y, 5222), [5385, y, 5222], 0.5, 0.5).unwrap();
    assert!(runoff == 0.0 && (gx - (0.03 * c - 0.01 * s)).abs() < 1e-3 && (gz - (0.03 * s + 0.01 * c)).abs() < 1e-3, "{gx}, {gz} at its end");
    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    landmarks::drop_pack(9004);
    clear();
}

/// #2325: near by a hanger is a pair of ropes 40 cm apart, told in quarter cells, and one post in whole ones. Where the ropes
/// both stood in the columns beside it the post's own column had no quarter cell in it, and the post stayed: a third
/// strand, and the thickest.
#[test]
fn a_hanger_is_its_two_ropes_and_no_post_between_them() {
    use crate::landmark_shapes::{BOLD, BOX, Frame, LandmarkShapes, QUARTERED, Shape, THIN};
    clear();
    begin();
    landmarks(true);
    const HANGERS: u32 = 40;
    const EVERY: f32 = 3.07;
    let rope = |off: f32, half: f32, cells: [u16; 2]| Shape {
        kind: kind(STEEL, grey(4)), form: BOX, frame: 0, flags: THIN | BOLD | QUARTERED, cells, count: HANGERS, every: EVERY,
        at: [off, -20.0, 0.0], p: [half, half, half, half, 60.0, 0.0, 0.0, 0.0],
    };
    let made = landmarks::LandmarkPack {
        id: 9006, flags: 0, reach: [-5.0, -20.0, -5.0, 130.0, 40.0, 5.0], night: [0.0; 12], volumes: vec![], owns_grid: None, surface_grid: None,
        tread_grid: None, mask_grid: None, decks: vec![],
        shapes: LandmarkShapes::new(vec![], vec![Frame::FOOT], vec![rope(-0.2, 0.04, [1, 1]), rope(0.2, 0.04, [1, 1]), rope(0.0, 0.1, [2, 8])]),
        house: None,
    };
    assert_eq!(landmarks::load(&made.encode_lnd1()), 1);
    let mut s = Scratch::new();
    s.finer = true;
    for degrees in [0.0f32, 14.0, 45.0, 90.0] {
        let turn = degrees.to_radians();
        STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
        assert_eq!(hero(9006, 2000, 2000, 200, (turn * 1e6) as i32), 1);
        for (lod, strands) in [(1u32, 2), (2, 2), (3, 1), (4, 1)] {
            let (size, mut seen) = (1i32 << lod, 0);
            let side = 64 * size;
            // Which eighths of a cell are held in the layer 24 m up, by sector.
            let mut layers = std::collections::HashMap::new();
            for i in 0..HANGERS {
                let along = i as f32 * EVERY * 10.0;
                let (x, z) = (2000.0 + along * turn.cos(), 2000.0 + along * turn.sin());
                let (sx, sz) = ((x as i32).div_euclid(side), (z as i32).div_euclid(side));
                let (cx, cz) = ((x - (sx * side) as f32) / size as f32 * 8.0, (z - (sz * side) as f32) / size as f32 * 8.0);
                let round = (10.0 / size as f32 * 8.0) as i32;
                let inside = |c: f32| c as i32 >= round && (c as i32) < 512 - round;
                if !inside(cx) || !inside(cz) {
                    continue;
                }
                let sy = 440i32.div_euclid(side);
                let held = layers.entry((sx, sz)).or_insert_with(|| {
                    s.start(sx, sy, sz, lod);
                    make(&mut s);
                    let cy = ((440 - sy * side) / size) as usize;
                    let mut held = vec![false; 512 * 512];
                    for (cx, cz) in (0..64).flat_map(|z| (0..64).map(move |x| (x, z))) {
                        let n = at(cx, cy, cz);
                        let block = s.fine_of.get(&(n as u32)).filter(|_| s.cells[n] & crate::kinds::FINE != 0);
                        for (ex, ez) in (0..8).flat_map(|z| (0..8).map(move |x| (x, z))) {
                            held[cx * 8 + ex + 512 * (cz * 8 + ez)] = block.map_or(s.cells[n], |&b| s.fine[b as usize][ex + 8 * ez]) != 0;
                        }
                    }
                    held
                });
                // How many strands with no side in common stand round this hanger.
                let (cx, cz) = (cx as i32, cz as i32);
                let mut found = 0;
                for (x, z) in (cz - round..cz + round).flat_map(|z| (cx - round..cx + round).map(move |x| (x, z))) {
                    let mut edge = vec![(x, z)];
                    let mut new = false;
                    while let Some((x, z)) = edge.pop() {
                        if (cx - round..cx + round).contains(&x) && (cz - round..cz + round).contains(&z) && std::mem::take(&mut held[(x + 512 * z) as usize]) {
                            new = true;
                            edge.extend([(x - 1, z), (x + 1, z), (x, z - 1), (x, z + 1)]);
                        }
                    }
                    found += i32::from(new);
                }
                assert_eq!(found, strands, "hanger {i} turned {degrees} in cells of {} m", size as f32 * 0.1);
                seen += 1;
            }
            assert!(seen > 10, "{seen} hangers seen turned {degrees} in cells of {} m", size as f32 * 0.1);
        }
    }
    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    landmarks::drop_pack(9006);
    clear();
}

/// #2325: a survey from the air has a bridge over land as a block as high as its deck. Where no outline says otherwise it was
/// one: a wall under the deck, from the ground up. What is lower stands on, and so does what is as high beside it.
#[test]
fn a_landmarks_deck_is_no_block_down_to_the_ground_and_what_is_under_it_stays() {
    clear();
    begin();
    landmarks(true);
    assert_eq!(landmarks::load(&landmarks::a_bridge(9007).encode_lnd1()), 1);
    // Its deck is at 270, 25 m over the ground, from x 50 to 950 and z 400 to 600.
    assert_eq!(hero(9007, 500, 500, 220, 0), 1);
    let (gw, tw) = (101i32, 101i32);
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 1000, 10, gw, 0, 0, 10, tw, 0, 0, 0, 0, 0, 0] {
        b.extend(w.to_le_bytes());
    }
    b.extend((0..gw * gw).flat_map(|_| 20i16.to_le_bytes()));
    let surveyed = |x: i32, z: i32| match (x, z) {
        // The deck and a tower on it, a fort under it, a house as high as it a street away, and one far higher at its side.
        (300..=360, 380..=620) => 480,
        (500..=560, 380..=620) => 110,
        (_, 380..=620) => 268,
        (_, 740..=840) => 268,
        (300..=360, 660..=730) => 700,
        _ => 20,
    };
    let at_each = || (0..tw * tw).map(|i| surveyed(i % tw * 10, i / tw * 10));
    b.extend(at_each().flat_map(|top: i16| top.to_le_bytes()));
    b.extend(at_each().map(|top| if top > 20 { BUILT } else { GRASS_HERE }));
    b.resize(b.len() + (tw * tw) as usize, 0);
    let to = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), to, b.len()) };
    assert_eq!(load(), 1);
    let mut s = Scratch::new();
    for lod in [3u32, 5] {
        let size = 1i32 << lod;
        let side = 64 * size;
        for (x, z, solid, what) in [
            (200, 500, false, "under the deck"), (700, 410, false, "at its edge"), (330, 500, false, "under the tower on it"), (200, 610, false, "just past its edge"),
            (530, 500, true, "the fort under it"), (200, 790, true, "the house a street away"), (330, 700, true, "the tower beside it"), (200, 330, false, "open ground"),
        ] {
            s.start(x / side, 0, z / side, lod);
            make(&mut s);
            let (cx, cy, cz) = (x / size, 70 / size, z / size);
            assert_eq!(s.cells[at(cx as usize % 64, cy as usize, cz as usize % 64)] != 0, solid, "{what}, in cells of {} m", size as f32 * 0.1);
            let (x, y, z) = (cx * size + size / 2, cy * size, cz * size + size / 2);
            let alone = STATE.with(|st| state_with_ref(&st.packs, |packs| kind_past_heroes(&column(packs, x, z, size), x, y, z, size)));
            assert_eq!(alone != 0, solid, "{what}, asked for alone in cells of {} m", size as f32 * 0.1);
        }
    }
    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    landmarks::drop_pack(9007);
    clear();
}

#[test]
fn non_zero_place_origin_translates_once_across_all_bay_queries() {
    use crate::world_source::{StreamedPackSource, VoxelWorldSource};
    reset();
    crate::world_source::reset();
    // `pack()` covers [0..640, 0..640] with a building at [200..400, 200..400], roof at y=260, ground at (300,300) = 160.
    let bytes = pack();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()); }
    assert_eq!(load(), 1);

    // Anchor local (0, 0, 0) at pack (300, 37, 300) — non-zero X/Z and non-sector-aligned Y!
    crate::world_source::set_origin(300, 37, 300);
    let src = StreamedPackSource;

    // Building interior at local (0, *, 0) corresponds to pack (300, * + 37, 300):
    // local ground = 160 - 37 = 123, local roof = 260 - 37 = 223.
    assert_eq!(src.ground(0, 0), 123);
    assert!(solid_single(0, 180, 0), "solid_single must not double-translate on building fallthrough");
    assert!(!solid_single(0, 240, 0), "air above building roof at local y=240");
    assert_ne!(kind_single(0, 180, 0), 0);
    assert_eq!(kind_single(0, 240, 0), 0);
    assert_eq!(yields_single(0, 180, 0), 0.0);
    assert!(building_at(0, 0).is_some(), "building_at translates local→pack");
    assert!(building_at(-250, -250).is_none(), "outside building in local coords");
    let (cg, ctop, _) = column_built(0, 0);
    assert_eq!(cg, 123);
    assert!(ctop >= 220, "column_built returns local roof y (~223), got {ctop}");
    let u_hit = under(0, 240, 0, 40);
    assert!((220..=230).contains(&u_hit), "under() returns local y (~224), got {u_hit}");
    let sp = street_probe(0, 0);
    assert_eq!(sp[2], 123, "street_probe returns local ground y");
    assert!(sp[4] >= 220, "street_probe returns local roof high");
    // Sector span with non-64-aligned oy=37 must cover local roof y=223 (sector 3, cells 192..256).
    let (slo, shi) = src.span(0, 0, 0);
    assert!(slo <= 0 && shi >= 3, "span covers shifted building sectors: ({slo}, {shi})");

    crate::world_source::reset();
    reset();
}

#[test]
fn tall_tree_crowns_have_no_floating_lower_wafers_or_detached_fringe_islands() {
    // Reproduces Marini Plaza Tree #77 / #90 (24.6 m tall, crownR=32, measured_foliage tint):
    // upper crown at y=440..486 around trunk (160, 160), plus lower outer lidar returns at y=390 and y=318
    // that previously produced floating 3-voxel wafers 5..10 m below the crown and shredded detached 0.9 m cubes.
    let (gw, tw) = (33i32, 64i32); // 320x320 cells, tstep=5
    let g = 240i16;
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 1, 0] {
        b.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { b.extend(g.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![GRASS_HERE; (tw * tw) as usize];
    let tint = vec![colour(6, 5); (tw * tw) as usize]; // measured_foliage == true
    let (tx, tz) = (160i32, 160i32);
    for j in 0..tw {
        for i in 0..tw {
            let wx = i * 5 + 2;
            let wz = j * 5 + 2;
            let d2 = (wx - tx) * (wx - tx) + (wz - tz) * (wz - tz);
            let k = (j * tw + i) as usize;
            if d2 <= 22 * 22 {
                cls[k] = GRASS_HERE | CANOPY;
                top[k] = (486 - (d2 * 40 / (22 * 22))) as i16;
            } else if d2 <= 32 * 32 {
                // Outer lower lidar returns (e.g. 390 and 318) that must NOT form detached lower wafers!
                cls[k] = GRASS_HERE | CANOPY;
                top[k] = if wx < tx { 390 } else { 318 };
            }
        }
    }
    for t in &top { b.extend(t.to_le_bytes()); }
    b.extend(&cls);
    b.extend(&tint);
    // Trunk at (160, 160), top=486, stemR=2, crownR=32
    for w in [tx, tz, 486i32, 2 | (32 << 8)] { b.extend(w.to_le_bytes()); }

    clear();
    let at = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
    assert_eq!(load(), 1);

    // 1. Zero floating leaf voxels below y=395 in the outer ring (far >= 24).
    let mut low_outer_leaves = 0usize;
    for wz in (tz - 34)..=(tz + 34) {
        for wx in (tx - 34)..=(tx + 34) {
            let d2 = (wx - tx) * (wx - tx) + (wz - tz) * (wz - tz);
            if d2 < 24 * 24 || d2 > 34 * 34 { continue; }
            for y in 260..395 {
                if material(kind_single(wx, y, wz)) == LEAVES {
                    low_outer_leaves += 1;
                }
            }
        }
    }
    assert_eq!(low_outer_leaves, 0, "outer lower lidar returns created {low_outer_leaves} floating wafer voxels");

    // 2. 3D 6-connected component check: >= 97% of all leaves+wood voxels connect to the trunk.
    let (x0, y0, z0) = (tx - 36, 241, tz - 36);
    let (nx, ny, nz) = (73usize, 250usize, 73usize);
    let idx3 = |x: usize, y: usize, z: usize| (y * nz + z) * nx + x;
    let mut solid = vec![false; nx * ny * nz];
    let mut total = 0usize;
    for z in 0..nz {
        for x in 0..nx {
            for y in 0..ny {
                let m = material(kind_single(x0 + x as i32, y0 + y as i32, z0 + z as i32));
                if m == LEAVES || m == WOOD {
                    solid[idx3(x, y, z)] = true;
                    total += 1;
                }
            }
        }
    }
    assert!(total > 5000, "expected full tree crown + trunk, got {total} voxels");
    // Seed BFS from trunk base at (tx, y0+5, tz).
    let mut vis = vec![false; nx * ny * nz];
    let mut q = Vec::new();
    let seed = idx3((tx - x0) as usize, 5, (tz - z0) as usize);
    assert!(solid[seed], "trunk base must be solid");
    vis[seed] = true;
    q.push((tx - x0, 5i32, tz - z0));
    let mut head = 0usize;
    while head < q.len() {
        let (cx, cy, cz) = q[head];
        head += 1;
        for (dx, dy, dz) in [(1,0,0),(-1,0,0),(0,1,0),(0,-1,0),(0,0,1),(0,0,-1)] {
            let (ux, uy, uz) = (cx + dx, cy + dy, cz + dz);
            if ux < 0 || uy < 0 || uz < 0 || ux >= nx as i32 || uy >= ny as i32 || uz >= nz as i32 { continue; }
            let id = idx3(ux as usize, uy as usize, uz as usize);
            if solid[id] && !vis[id] {
                vis[id] = true;
                q.push((ux, uy, uz));
            }
        }
    }
    let connected_ratio = q.len() as f32 / total as f32;
    assert!(
        connected_ratio >= 0.97,
        "tree crown shattered into detached floating islands: only {:.1}% connected ({}/{})",
        connected_ratio * 100.0, q.len(), total
    );
    clear();
}

#[test]
fn diagonal_pavement_grass_border_is_smooth_at_cell_resolution() {
    // 45-degree diagonal boundary between PAVEMENT (i + j < 32) and GRASS_HERE (i + j >= 32) at tstep=5 (50 cm).
    let (gw, tw) = (33i32, 64i32);
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0] {
        b.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { b.extend(100i16.to_le_bytes()); }
    for _ in 0..(tw * tw) { b.extend(NONE.to_le_bytes()); }
    for j in 0..tw {
        for i in 0..tw {
            b.push(if i + j < 32 { PAVEMENT } else { GRASS_HERE });
        }
    }
    b.extend(vec![0u8; (tw * tw) as usize]);
    let p = read(&b).expect("valid pack");
    // Along each row z in 60..100, find the x transition from PAVEMENT to GRASS_HERE.
    // Without bilinear smoothing, transitions jump in 5-cell (50 cm) staircase steps; smoothed transitions step by <= 2 cells.
    let mut prev_x: Option<i32> = None;
    let mut max_step = 0i32;
    for z in 60..100 {
        let mut trans: Option<i32> = None;
        for x in 40..120 {
            if p.surface(x, z).0 & 7 == GRASS_HERE {
                trans = Some(x);
                break;
            }
        }
        let tx = trans.expect("diagonal transition");
        if let Some(px) = prev_x {
            max_step = max_step.max((tx - px).abs());
        }
        prev_x = Some(tx);
    }
    assert!(max_step <= 2, "diagonal pavement/grass border stepped by {max_step} cells (expected <= 2)");

    // Same check for 45-degree diagonal PAVEMENT <-> YARD border (Marini Plaza), including with kerb_sdf >= 1.0.
    let mut by = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0] {
        by.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { by.extend(100i16.to_le_bytes()); }
    for _ in 0..(tw * tw) { by.extend(NONE.to_le_bytes()); }
    for j in 0..tw {
        for i in 0..tw {
            by.push(if i + j < 32 { PAVEMENT } else { YARD });
        }
    }
    for j in 0..tw {
        for i in 0..tw {
            by.push(if i + j < 32 { 0xae } else { 0x09 });
        }
    }
    let py = read(&by).expect("valid yard pack");
    for sdf in [None, Some(2.5f32)] {
        let mut prev_x: Option<i32> = None;
        let mut max_step = 0i32;
        for z in 60..100 {
            let mut trans: Option<i32> = None;
            for x in 40..120 {
                let (cls, tint, _) = py.surface_with_kerbs(x, z, sdf);
                if cls & 7 == YARD {
                    assert_eq!(tint, 0x09, "smoothed YARD cell must inherit YARD tint");
                    trans = Some(x);
                    break;
                }
            }
            let tx = trans.expect("diagonal yard transition");
            if let Some(px) = prev_x {
                max_step = max_step.max((tx - px).abs());
            }
            prev_x = Some(tx);
        }
        assert!(max_step <= 2, "diagonal pavement/yard border (sdf={sdf:?}) stepped by {max_step} cells (expected <= 2)");
    }
    // Near the street kerb (`sdf = 0.25 < 1.0`), street kerb still strictly owns PAVEMENT.
    assert_eq!(py.surface_with_kerbs(80, 80, Some(0.25)).0 & 7, PAVEMENT);
}

#[test]
fn fast_kerbs_signed_distance_matches_eval_of_reference() {
    // Build one closed block kerb and one open L-shaped kerb segment, load via `kerbs()`, and check exact parity.
    let mut raw: Vec<u8> = Vec::new();
    let polys: &[(bool, &[(i32, i32)])] = &[
        (true, &[(40, 40), (200, 40), (220, 180), (60, 200)]),
        (false, &[(260, 60), (340, 120), (320, 220)]),
    ];
    let total_verts: i32 = polys.iter().map(|(_, v)| v.len() as i32).sum();
    for w in [0x4252_454bi32, 1, polys.len() as i32, total_verts] {
        raw.extend(w.to_le_bytes());
    }
    for &(closed, pts) in polys {
        let header = (pts.len() as u32) | if closed { KERB_POLY_CLOSED } else { 0 };
        raw.extend(header.to_le_bytes());
        raw.extend(pts[0].0.to_le_bytes());
        raw.extend(pts[0].1.to_le_bytes());
        for w in pts.windows(2) {
            raw.extend(((w[1].0 - w[0].0) as i16).to_le_bytes());
            raw.extend(((w[1].1 - w[0].1) as i16).to_le_bytes());
        }
    }
    STATE.with(|st| state_with_mut(&st.room, |r| *r = raw));
    assert_eq!(kerbs(), 2);
    STATE.with(|st| state_with_ref(&st.kerbs, |kb| {
        let all = kb.for_box(-40, -40, 120, 120);
        for z in (0..90).step_by(3) {
            for x in (0..95).step_by(3) {
                let px = x as f32 + 0.5;
                let pz = z as f32 + 0.5;
                let fast = kb.signed_distance(px, pz);
                let ref_val = signed_distance_in_slice(&all, px, pz);
                match (fast, ref_val) {
                    (None, None) => {}
                    (Some(a), Some(b)) => assert!((a - b).abs() < 1e-4, "mismatch at ({px},{pz}): fast={a} ref={b}"),
                    _ => panic!("mismatch at ({px},{pz}): fast={fast:?} ref={ref_val:?}"),
                }
            }
        }
    }));
    STATE.with(|st| state_with_mut(&st.kerbs, |kb| *kb = Kerbs::default()));
}

#[test]
fn nav_barrier_column_probes_every_cell_from_knee_to_head_like_the_heightfield() {
    // Flat pavement at 100 with one steel arm running along x at y 113: standing at 100 it is a bar at the chest,
    // between the old probe heights (+11, +15, the head), so the agent must not walk under it (#401).
    let mut bytes = Vec::new();
    let (gw, tw) = (5i32, 32i32);
    for w in [0x3159_4142i32, 1, 0, 0, 80, gw, 0, 0, 10, tw, 0, 0, 0, 0, 0, 0] { bytes.extend(w.to_le_bytes()); }
    for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
    for _ in 0..(tw * tw) { bytes.extend(100i16.to_le_bytes()); }
    bytes.extend(vec![PAVEMENT; (tw * tw) as usize]);
    bytes.extend(vec![0u8; (tw * tw) as usize]);
    bytes.extend(b"SFST");
    bytes.extend(1u32.to_le_bytes());
    for w in [40i32, 113, 160, 280, 113, 160, 5, kind(STEEL, grey(9)) as i32] { bytes.extend(w.to_le_bytes()); }
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    let solid = |y: i32| STATE.with(|st| state_with_ref(&st.packs, |packs| kind_at(&column(packs, 160, 160, 1), 160, y, 160, 1) != 0));
    let bar: Vec<i32> = (104..130).filter(|&y| solid(y)).collect();
    assert!(!bar.is_empty() && bar.iter().all(|y| (112..=114).contains(y)), "the arm stands at 113: {bar:?}");
    for y_hi in 90..130 {
        let expected = crate::nav::heightfield::probe_barrier_dense(solid, y_hi);
        assert_eq!(nav_barrier_column(160, 160, y_hi), expected, "barrier under the arm standing at {y_hi}");
    }
    assert_eq!(nav_barrier_column(160, 160, 100), 3, "a bar at the chest blocks walking under it");
    clear();
}

#[test]
fn fast_footing_matches_column_across_roads_pavements_buildings_and_skybridges() {
    with_pack(|| {
        STATE.with(|st| state_with_ref(&st.packs, |packs| {
            for z in (10..550).step_by(17) {
                for x in (10..550).step_by(17) {
                    let c = column(packs, x, z, 1);
                    let expected = match c.what {
                        What::In(b, ref probe, _, skybridge) if skybridge || tower_base(b, probe, 16, 1) == Some(0) =>
                            (c.g + 1 + c.kerb, material(c.ground) == CONCRETE || material(c.ground) == ASPHALT, 0),
                        What::In(_, _, RoofColumn { roof, .. }, false) => (roof + 1, false, 0),
                        _ => (c.g + 1 + c.kerb, material(c.ground) == CONCRETE || material(c.ground) == ASPHALT, 0),
                    };
                    let got = footing(x, z);
                    assert_eq!(got, expected, "footing mismatch at ({x}, {z})");
                    // Second call hits FOOTING_CACHE and must stay identical.
                    assert_eq!(footing(x, z), expected, "cached footing mismatch at ({x}, {z})");
                }
            }
        }));
    });
}

#[test]
fn procedural_window_panes_keep_coherent_night_lighting_across_every_cell_of_each_window() {
    let b = Building {
        first: 0,
        count: 4,
        wall: kind(PLASTER, grey(2)),
        trim: kind(PLASTER, grey(1)),
        glass: None,
        storey: 35,
        module: 42,
        home: false,
        special: 0,
        ground_floor: 0,
        seed: 210,
        base: 394,
        has_surveyed_bays: false, guessed_wall: false,
        eave_med: 590,
        low: [0, 0],
        high: [230, 230],
        traits: BuildingTraits::default(),
    };
    let top = 196;
    let long = 229.0;
    let mut lit_windows = 0;
    let mut unlit_windows = 0;
    for floor in 0..5 {
        for bay in 0..5 {
            let mut seen: Option<Kind> = None;
            let bay_start = (long - 5.0 * 42.0) * 0.5 + bay as f32 * 42.0;
            for dx in 1..41 {
                let along = bay_start + dx as f32;
                let p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, side: 7, along, long, round: along, looks: 3, on: [0.0, 0.0] };
                for dy in 0..35 {
                    let up = floor * 35 + dy;
                    let k = front(&b, &p, up, top, up, 1.5, 1, false);
                    if material(k) == GLASS {
                        let ci = (k >> 8) as u8;
                        assert!((WINDOW_UPPER_UNLIT..=255).contains(&ci), "procedural window glass must use coherent ci 242..=255, got {ci}");
                        if floor == 0 {
                            assert!(ci >= WINDOW_UNLIT, "ground-floor window must not use upper parallax palette: {ci}");
                        } else {
                            assert!(ci < WINDOW_UNLIT, "upper-story window must use sealed upper parallax palette: {ci}");
                        }
                        match seen {
                            None => seen = Some(k),
                            Some(prev) => assert_eq!(k, prev, "window ({floor},{bay}) split across cells: {prev} vs {k}"),
                        }
                    }
                }
            }
            let k = seen.expect("expected glass cells in window");
            let ci = (k >> 8) as u8;
            if ci == WINDOW_UNLIT || ci == WINDOW_UPPER_UNLIT { unlit_windows += 1; } else { lit_windows += 1; }
        }
    }
    assert!(lit_windows > 0 && unlit_windows > 0, "expected mix of lit ({lit_windows}) and unlit ({unlit_windows}) windows");
}

#[test]
fn streamed_twin_bore_tunnel_is_continuous_drivable_and_architecturally_detailed() {
    use crate::tunnels::{ProfileKnot, TunnelSpec};
    let mut spec = TunnelSpec {
        px_i: 50_000,
        pz_i: 50_000,
        px_f: 0.0,
        pz_f: 0.6,
        ux: -0.985_988_7,
        uz: 0.166_812_2,
        vx: 0.166_812_2,
        vz: 0.985_988_7,
        len: 5838.302,
        crown: 48,
        entry_portal_h: 69,
        exit_portal_h: 87,
        entry_bore_off: 48.0,
        exit_bore_off: 47.0,
        entry_bore_half: 40.0,
        exit_bore_half: 39.0,
        approach_entry: 205.0,
        approach_exit: 250.0,
        knots: vec![
            ProfileKnot { d: 0.0, y: 395.0, slope: 0.0 },
            ProfileKnot { d: 550.0, y: 393.0, slope: 0.0 },
            ProfileKnot { d: 1100.0, y: 405.0, slope: 0.0315 },
            ProfileKnot { d: 5250.0, y: 535.725, slope: 0.0315 },
            ProfileKnot { d: 5838.302, y: 545.0, slope: 0.0 },
        ],
        x0: 0,
        x1: 0,
        z0: 0,
        z1: 0,
    };
    spec.recompute_bounds();
    let tun_bytes = Tunnels { specs: vec![spec] }.encode_tun1();
    let tunnels = Tunnels::decode_tun1(&tun_bytes).expect("TUN1 round-trip");
    let t = &tunnels.specs[0];
    let to_xz = |d: f32, w: f32| {
        let x = t.px_i + (t.px_f + d * t.ux + w * t.vx).floor() as i32;
        let z = t.pz_i + (t.pz_f + d * t.uz + w * t.vz).floor() as i32;
        (x, z)
    };
    let at_world = |d: f32, w: f32, dy: i32| {
        let (x, z) = to_xz(d, w);
        let floor_g = (t.floor_y(d) + 0.5).floor() as i32;
        t.kind_at(x, floor_g + dy, z, 1, None)
    };
    // Smooth C1 Hermite grade: flush at both portals, <= 3.3% grade, and strictly below overburden at d = 450..800.
    assert!((t.floor_y(0.0) - 395.0).abs() < 1e-4);
    assert!((t.floor_y(t.len) - 545.0).abs() < 1e-4);
    let mut prev_y = t.floor_y(0.0);
    for d in (10..=5830).step_by(10) {
        let y = t.floor_y(d as f32);
        let grade = (y - prev_y).abs() / 10.0;
        assert!(grade <= 0.033, "grade {grade:.4} too steep at d={d}");
        if (450..=800).contains(&d) {
            assert!(y + (t.crown + 3) as f32 <= 451.5, "tunnel shell breaches overburden at d={d}: y={y}");
        }
        prev_y = y;
    }
    // Continuous end-to-end drivable cavity across all 583.8 m in both bores.
    for d in (15..=5820).step_by(60) {
        let df = d as f32;
        let (bore_off, _) = t.bore_dims(df);
        for &w_bore in &[-bore_off, bore_off] {
            assert_eq!(at_world(df, w_bore, 0).map(material), Some(CONCRETE), "roadbed must be dark concrete at d={d}");
            for dy in [8, 22, 42] {
                assert_eq!(at_world(df, w_bore, dy), Some(0), "bore must stay open at d={d} dy={dy}");
            }
        }
        assert_eq!(at_world(df, 0.0, 20).map(material), Some(CONCRETE), "central pier must be solid at d={d}");
    }
    // Interior details: ceramic tile dado, outer walkway, ceiling beam, overhead lamp, cross-passage.
    let mid_d = 2700.0f32;
    let (mid_off, mid_half) = t.bore_dims(mid_d);
    let dado = at_world(mid_d + 25.0, mid_off + mid_half + 1.0, 16).expect("tile dado");
    assert_eq!(material(dado), PLASTER);
    assert_eq!(dado & POLISHED, 0, "ceramic tile dado stays matte/satin without mirror sky-bleed");
    assert_eq!(at_world(mid_d + 25.0, mid_off + mid_half - 3.0, 5).map(material), Some(CONCRETE), "raised outer walkway");
    assert_eq!(at_world(mid_d + 1.0, mid_off, t.crown - 1).map(material), Some(CONCRETE), "6 m concrete ceiling beam");
    assert_eq!(at_world(mid_d + 28.0, mid_off, t.crown - 1), Some(kind(LAMP, 46)), "overhead linear luminaire");
    assert_eq!(at_world(2700.0, mid_off - mid_half - 0.5, 26), Some(kind(LAMP, colour(8, 3))), "green EXIT sign at 90 m cross-passage");
    assert_eq!(at_world(2710.0, mid_off - mid_half - 0.5, 14).map(material), Some(STEEL), "single red fire cabinet beside cross-passage");
    assert_eq!(at_world(2690.0, mid_off - mid_half - 0.5, 14).map(material), Some(PLASTER), "opposite side of cross-passage stays cream tile");

    // 2.5 cm fine grading/walls/curbs/arches and 1.25 cm tubular galvanized handrails emit fine runs.
    let mut fine = Vec::new();
    let mut rails = Vec::new();
    for dd in 0..24 {
        let d = 2500.0 + dd as f32;
        let (off, half) = t.bore_dims(d);
        let low_y = (t.floor_y(d).floor() as i32).div_euclid(SIDE as i32) * SIDE as i32;
        for w in [off, off + half, off + half - 6.45] {
            let (x, z) = to_xz(d, w);
            let g = t.floor_y(d);
            t.fine_rows(x, z, low_y, g, &mut fine);
            t.rail_rows(x, z, low_y, &mut rails);
        }
    }
    assert!(!fine.is_empty(), "expected 2.5 cm fine runs on tunnel slope/walls/curbs");
    assert!(!rails.is_empty(), "expected 1.25 cm galvanized handrail runs on outer walkway");

    // Portals & approach layout.
    assert_eq!(at_world(-60.0, 0.0, 2).map(material), Some(CONCRETE), "Entry portal raised central median island");
    assert_eq!(at_world(-50.0, 100.0, 8).map(material), Some(CONCRETE), "Entry portal stepped concrete wing-wall");
    assert_eq!(at_world(-60.0, 48.0, 0).map(material), Some(ASPHALT), "Entry portal clean asphalt approach lane");
    assert_eq!(at_world(t.len + 60.0, 0.0, 2).map(material), Some(CONCRETE), "Exit portal raised central median island");
    assert_eq!(at_world(t.len + 80.0, 46.0, 0).map(material), Some(ASPHALT), "Exit portal full-width asphalt approach");
    assert_eq!(at_world(t.len + 80.0, 95.0, 40).map(material), Some(CONCRETE), "Exit portal concrete cut retaining wall");
    assert_eq!(at_world(2.0, 0.0, t.entry_portal_h - 2).map(material), Some(CONCRETE));
    assert_eq!(at_world(-2.0, 0.0, t.entry_portal_h - 2).map(material), Some(CONCRETE));
    assert_eq!(at_world(-1.0, 0.0, 56).map(material), Some(STEEL), "centered green highway sign on entry portal");
    assert_eq!(at_world(-1.0, 54.0, 57).map(material), Some(CONCRETE), "Entry portal relief frieze band");
    assert_eq!(at_world(4.0, 0.0, t.entry_portal_h + 5), None, "overburden above entry portal stays untouched");
    assert_eq!(at_world(t.len - 2.0, 0.0, t.exit_portal_h - 2).map(material), Some(CONCRETE));
    assert_eq!(at_world(t.len + 1.0, 41.0, 20), Some(0), "Exit portal arch mouth clears protruding facade");
    assert_eq!(at_world(t.len - 1.5, 50.0, 66).map(material), Some(STEEL), "Exit portal ventilation louver slot");
    assert_eq!(at_world(t.len - 4.0, 0.0, t.exit_portal_h + 5), None, "overburden above exit portal stays untouched");

    // bay::tunnel_y reports exact bore road surface when streamed TUN1 is loaded and Bay mode is active.
    clear();
    let (mx, mz) = to_xz(mid_d, -mid_off);
    assert_eq!(tunnel_y(mx, mz), i32::MIN, "tunnel_y disabled when Bay mode is off");
    begin();
    unsafe { std::ptr::copy_nonoverlapping(tun_bytes.as_ptr(), room(tun_bytes.len()), tun_bytes.len()) };
    assert_eq!(load_tunnels(), 1);
    let (wx_p, wz_p) = to_xz(t.len + 100.0, 0.0);
    assert_eq!(material(top(wx_p, wz_p)), ASPHALT, "Exit portal approach top() must report asphalt");
    let expected_y = (t.floor_y(mid_d) + 0.5).floor() as i32 + 1;
    assert!((tunnel_y(mx, mz) - expected_y).abs() <= 1, "tunnel_y must match bore surface");
    assert_eq!(tunnel_y(mx, mz + 500), i32::MIN, "tunnel_y must return i32::MIN outside bores");
    assert!(!solid_single(mx, expected_y + 15, mz), "bore interior must be non-solid in solid_single");
    assert_eq!(kind_single(mx, expected_y + 15, mz), 0, "bore interior must be air in kind_single");
    assert!(solid_single(mx, expected_y - 1, mz), "bore roadbed must be solid in solid_single");
    let (sy_lo, sy_hi) = span(mx.div_euclid(SIDE as i32), mz.div_euclid(SIDE as i32), 0);
    let floor_sy = (expected_y - 1).div_euclid(SIDE as i32);
    let ceil_sy = (expected_y + t.crown).div_euclid(SIDE as i32);
    assert!(sy_lo <= floor_sy && sy_hi >= ceil_sy, "span ({sy_lo}..={sy_hi}) must cover tunnel ({floor_sy}..={ceil_sy})");
    let mut s = Scratch::new();
    s.finer = true;
    let mut coarse = Scratch::new();
    let (wx_cut, wz_cut) = to_xz(t.len + 90.0, 86.0);
    let (wx_port, wz_port) = to_xz(t.len, 0.0);
    for (sx, sy, sz) in [
        (mx.div_euclid(SIDE as i32), floor_sy, mz.div_euclid(SIDE as i32)),
        (t.px_i.div_euclid(SIDE as i32), 395i32.div_euclid(SIDE as i32), t.pz_i.div_euclid(SIDE as i32)),
        (wx_port.div_euclid(SIDE as i32), 545i32.div_euclid(SIDE as i32), wz_port.div_euclid(SIDE as i32)),
        (wx_cut.div_euclid(SIDE as i32), 545i32.div_euclid(SIDE as i32), wz_cut.div_euclid(SIDE as i32)),
        (wx_cut.div_euclid(SIDE as i32), 609i32.div_euclid(SIDE as i32), wz_cut.div_euclid(SIDE as i32)),
    ] {
        check_streamed_sector(&mut coarse, sx, sy, sz, 0);
        s.start(sx, sy, sz, 0);
        make(&mut s);
        assert_eq!(s.refused, 0, "tunnel sector ({sx},{sy},{sz}) must not exceed FINE_BLOCKS or TREE_WORDS");
    }
    clear();
}

#[test]
fn diagonal_awning_shelf_and_sheer_setback_never_smear_into_striped_ramp() {
    // Reproduces 480 Columbus Ave (tile 208_265.bay, bldg 48 edge 1102):
    // 1. A 42-degree diagonal street-facing edge with no surveyed eave bit (128), a shallow 0.8 m awning/canopy
    //    shelf (top=313) inside the footprint, a 3-storey roof (top=380) right behind it (d >= 0.9 m), and a
    //    longer 1-storey side apron so `eave_med` stays low (~313).
    // 2. A diagonal street edge with a deeper 1.3 m 1-storey podium (top=316, d < 13) stepping sheer to 386 at
    //    d = 13..14 (inside `far < 15.0`).
    // 3. A pitched roof (154 at d=6 -> 160 at d=12) whose eave must remain 154.
    let build_diag_pack = |shelf_depth: f32, shelf_h: i16, main_h: i16| -> Vec<u8> {
        let (gw, gstep, tw, tstep) = (41i32, 10i32, 80i32, 5i32);
        // Diagonal SW edge 0: (200, 200) -> (127, 135), length ~97.7, inward normal NE = (+0.665, -0.747).
        // West corner return edge 1: (127, 135) -> (127, 103), baked 1-storey eave 311.
        // Longer NW edge 2: (127, 103) -> (340, 68), length ~216, has low 1-storey apron so eave_med ~ shelf_h.
        let verts: &[[i32; 3]] = &[
            [200, 200, 3 | (16 << 24)],
            [127, 135, 3 | 128 | (311 << 8)],
            [127, 103, 3],
            [340, 68, 1],
            [340, 260, 1 | 4],
        ];
        let mut bytes = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, verts.len() as i32, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) {
            bytes.extend(265i16.to_le_bytes());
        }
        let (ax, az) = (200.0f32, 200.0f32);
        let (dx, dz) = (127.0f32 - ax, 135.0f32 - az);
        let len = dx.hypot(dz);
        let (inx, inz) = (-dz / len, dx / len);
        // NW edge (127,103)->(340,68) inward normal SE
        let (n2x, n2z) = (-(68.0f32 - 103.0), 340.0f32 - 127.0);
        let n2l = n2x.hypot(n2z);
        let (in2x, in2z) = (n2x / n2l, n2z / n2l);
        // SE edge (340,260)->(200,200) inward normal NE
        let (n4x, n4z) = (-(200.0f32 - 260.0), 200.0f32 - 340.0);
        let n4l = n4x.hypot(n4z);
        let (in4x, in4z) = (n4x / n4l, n4z / n4l);
        let mut cls_vec = Vec::with_capacity((tw * tw) as usize);
        for r in 0..tw {
            let z = (r * tstep + 2) as f32 + 0.5;
            for c in 0..tw {
                let x = (c * tstep + 2) as f32 + 0.5;
                let d0 = (x - ax) * inx + (z - az) * inz;
                let d2 = (x - 127.0) * in2x + (z - 103.0) * in2z;
                let d4 = (x - 340.0) * in4x + (z - 260.0) * in4z;
                let inside_poly = d0 >= 0.0 && x >= 127.0 && d2 >= 0.0 && x <= 340.0 && d4 >= 0.0;
                let h = if !inside_poly {
                    NONE
                } else if d0 < shelf_depth || d2 < 18.0 || x < 143.0 {
                    shelf_h
                } else {
                    main_h
                };
                bytes.extend(h.to_le_bytes());
                cls_vec.push(if inside_poly { BUILT | PAVEMENT } else { PAVEMENT });
            }
        }
        bytes.extend(&cls_vec);
        bytes.extend(vec![grey(9); (tw * tw) as usize]);
        let wall = kind(PLASTER, colour(3, 1)) as u32;
        let trim = kind(PLASTER, WHITE) as u32;
        let style = 35u32 | (42u32 << 8) | (1u32 << 16);
        for w in [0i32, verts.len() as i32, wall as i32, trim as i32, style as i32, 265] {
            bytes.extend(w.to_le_bytes());
        }
        for v in verts {
            for c in v {
                bytes.extend(c.to_le_bytes());
            }
        }
        bytes
    };

    // Part 1: Shallow 0.8 m awning shelf (313) in front of 3-storey roof (380).
    let bytes1 = build_diag_pack(8.5, 313, 380);
    clear();
    let dst1 = room(bytes1.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes1.as_ptr(), dst1, bytes1.len()) };
    assert_eq!(load(), 1);
    let eave0 = STATE.with(|st| state_with_ref(&st.packs, |p| (p[0].verts[0][2] >> 8) as i16 as i32));
    assert!(eave0 >= 376, "Pass C collapsed diagonal edge eave to shallow awning shelf: {eave0}");

    let (ax, az) = (200.0f32, 200.0f32);
    let (dx, dz) = (127.0f32 - ax, 135.0f32 - az);
    let len = dx.hypot(dz);
    let (tx, tz) = (dx / len, dz / len);
    let (inx, inz) = (-dz / len, dx / len);
    let mut roofing_on_facade = 0usize;
    let mut solid_upper = 0usize;
    for s in (25..=70).step_by(5) {
        for d in 1..=12 {
            let x = (ax + tx * s as f32 + inx * d as f32).floor() as i32;
            let z = (az + tz * s as f32 + inz * d as f32).floor() as i32;
            for y in 320..=374 {
                let k = kind_single(x, y, z);
                if material(k) == ROOFING {
                    roofing_on_facade += 1;
                }
                if d >= 5 && d <= 8 && y == 350 {
                    assert_ne!(k, 0, "phantom hollow or air cutout inside wall at s={s} d={d} y={y}");
                }
            }
            if d == 2 && kind_single(x, 368, z) != 0 {
                solid_upper += 1;
            }
        }
    }
    assert_eq!(roofing_on_facade, 0, "diagonal facade emitted {roofing_on_facade} ROOFING ramp voxels");
    assert!(solid_upper >= 8, "3rd-floor facade missing/collapsed at d=2 (only {solid_upper}/10 solid)");
    // Verify sector builder (`make`) agrees with `kind_single` along the repaired facade.
    let mut sc = Scratch::new();
    let px = (ax + tx * 50.0 + inx * 2.0).floor() as i32;
    let pz = (az + tz * 50.0 + inz * 2.0).floor() as i32;
    sc.start(px.div_euclid(SIDE as i32), 350i32.div_euclid(SIDE as i32), pz.div_euclid(SIDE as i32), 0);
    make(&mut sc);
    let lx = px.rem_euclid(SIDE as i32) as usize;
    let ly = 350i32.rem_euclid(SIDE as i32) as usize;
    let lz = pz.rem_euclid(SIDE as i32) as usize;
    let sec_k = sc.cells[at(lx, ly, lz)];
    assert_eq!(sec_k, kind_single(px, 350, pz), "sector build must match kind_single on repaired facade");
    assert_ne!(sec_k, 0, "sector build must keep repaired 3rd-floor facade solid");

    // Part 2: Deeper 1.3 m 1-storey podium (316) stepping sheer to 386 inside far < 15.0.
    let bytes2 = build_diag_pack(13.0, 316, 386);
    clear();
    let at2 = room(bytes2.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes2.as_ptr(), at2, bytes2.len()) };
    assert_eq!(load(), 1);
    let mut ramp_roofing = 0usize;
    let mut checked_upper_in_blend = 0usize;
    for s in (25..=65).step_by(5) {
        for d in 10..=14 {
            let x = (ax + tx * s as f32 + inx * d as f32).floor() as i32;
            let z = (az + tz * s as f32 + inz * d as f32).floor() as i32;
            let is_upper = STATE.with(|st| state_with_ref(&st.packs, |p| p[0].top(x, z) == Some(386)));
            if is_upper {
                checked_upper_in_blend += 1;
                assert!(
                    footing(x, z).0 >= 385,
                    "sheer setback at s={s} d={d} smeared down to {}",
                    footing(x, z).0
                );
            }
            for y in 325..=380 {
                if material(kind_single(x, y, z)) == ROOFING {
                    ramp_roofing += 1;
                }
            }
        }
    }
    assert!(checked_upper_in_blend >= 5, "expected upper-wall columns inside far < 15.0, got {checked_upper_in_blend}");
    assert_eq!(ramp_roofing, 0, "sheer 1.3 m setback smeared {ramp_roofing} ROOFING ramp voxels on upper wall");

    // Part 3: Normal pitched roof (154 at d=6 -> 160 at d=12, +6 < 20) keeps eave at 154.
    let mut bytes3 = Vec::new();
    let (gw, tw) = (33i32, 64i32);
    for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 1, 4, 0, 0] {
        bytes3.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes3.extend(100i16.to_le_bytes()); }
    for r in 0..tw {
        for c in 0..tw {
            let x = c * 5 + 2;
            let h = if (60..180).contains(&x) && (60..140).contains(&(r * 5 + 2)) {
                (154 + ((x - 60).max(0) / 2).min(24)) as i16
            } else {
                NONE
            };
            bytes3.extend(h.to_le_bytes());
        }
    }
    bytes3.extend(vec![BUILT | PAVEMENT; (tw * tw) as usize]);
    bytes3.extend(vec![grey(9); (tw * tw) as usize]);
    let style = 32u32 | (28u32 << 8) | (1u32 << 16);
    for w in [0i32, 4, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, style as i32, 100] {
        bytes3.extend(w.to_le_bytes());
    }
    for [x, z, l] in [[60i32, 140, 3], [60, 60, 1], [180, 60, 1], [180, 140, 4 | 1]] {
        for v in [x, z, l] { bytes3.extend(v.to_le_bytes()); }
    }
    clear();
    let at3 = room(bytes3.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes3.as_ptr(), at3, bytes3.len()) };
    assert_eq!(load(), 1);
    let pitched_eave = STATE.with(|st| state_with_ref(&st.packs, |p| (p[0].verts[0][2] >> 8) as i16 as i32));
    assert!(pitched_eave <= 158, "pitched roof eave was wrongly promoted to {pitched_eave}");
    clear();
}

pub(crate) fn palm_test_pack(trunks: &[[i32; 4]], road_x_below: i32) -> Vec<u8> {
    let (gw, tw) = (41i32, 80i32); // 400 x 400 cells (40 m x 40 m)
    let g = 100i16;
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 400, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, trunks.len() as i32, 0] {
        b.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) { b.extend(g.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    for j in 0..tw {
        for i in 0..tw {
            let x = i * 5 + 2;
            if x < road_x_below {
                cls[(j * tw + i) as usize] = ROAD;
            }
        }
    }
    for tr in trunks {
        let ci = (tr[0] / 5).clamp(2, tw - 3);
        let cj = (tr[1] / 5).clamp(2, tw - 3);
        for dj in -2..=2 {
            for di in -2..=2 {
                let k = ((cj + dj) * tw + (ci + di)) as usize;
                if cls[k] & 7 != ROAD {
                    cls[k] |= CANOPY;
                    top[k] = tr[2] as i16;
                }
            }
        }
    }
    for t in top { b.extend(t.to_le_bytes()); }
    b.extend(&cls);
    b.extend(vec![colour(6, 7); (tw * tw) as usize]);
    for tr in trunks {
        for w in tr { b.extend(w.to_le_bytes()); }
    }
    b
}

/// A core whose page draws the stems (`tree_trunks_drawn`, #2647) leaves a street tree's trunk and limbs and a palm's
/// stem out of its cells of 40 cm and finer, and nothing else: what is under a stem on the raised sidewalk is
/// sidewalk, and every leaf stays. Coarser cells keep the wood, and with the switch off every cell is as it was.
#[test]
fn drawn_trunks_leave_out_the_wood_of_fine_cells_and_nothing_else() {
    clear();
    assert!(!trees::trunks_drawn(), "a core keeps its trunks until it is told otherwise");
    let g = 100i32;
    let trees = [
        [162, 162, 190, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN],
        [280, 160, g + 140, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN],
        [160, 300, g + 160, 1 | (14 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN | TRUNK_PALM_FAN],
    ];
    let packs = [read(&palm_test_pack(&trees, 80)).unwrap()];
    // Each cell from under the ground to over the crowns round one tree, at its middle, with its column's kerb.
    let cells = |tree: [i32; 4], size: i32| {
        let from = |v: i32| (v - 44).div_euclid(size) * size;
        let mut out = Vec::new();
        for z in (from(tree[1])..tree[1] + 44).step_by(size as usize) {
            for x in (from(tree[0])..tree[0] + 44).step_by(size as usize) {
                let (cx, cz) = (x + size / 2, z + size / 2);
                let col = column(&packs, cx, cz, size);
                for y in ((g - 8)..g + 200).step_by(size as usize) {
                    out.push((kind_at(&col, cx, y, cz, size), (size == 1 && y <= col.g + col.kerb).then_some(col.ground)));
                }
            }
        }
        out
    };
    for tree in trees {
        for size in [1, 2, 4, 8] {
            let before = cells(tree, size);
            trees::set_trunks_drawn(true);
            let drawn = cells(tree, size);
            trees::set_trunks_drawn(false);
            assert!(cells(tree, size) == before, "{tree:?} at {size}: off again, every cell is as it was");
            let wood = before.iter().filter(|c| material(c.0) == WOOD).count();
            assert!(wood > 0 && before.iter().any(|c| material(c.0) == LEAVES), "{tree:?} at {size}: {wood} cells of wood");
            if size == 1 {
                assert!(before.iter().any(|c| material(c.0) == WOOD && c.1.is_some()), "{tree:?}: no stem comes up through its sidewalk");
            }
            for (&(was, under), &(is, _)) in before.iter().zip(&drawn) {
                let want = if size <= 4 && material(was) == WOOD { under.unwrap_or(0) } else { was };
                assert_eq!(is, want, "{tree:?} at {size}: was {was:#x}");
            }
        }
    }
    clear();
}

/// The sectors a core makes follow the switch, whatever it made and cached before it.
#[test]
fn drawn_trunks_reach_the_sectors_and_a_change_makes_them_again() {
    clear();
    let tree = [162, 162, 190, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN];
    STATE.with(|st| state_with_mut(&st.room, |b| *b = palm_test_pack(&[tree], 0)));
    assert_eq!(load(), 1);
    let wood = |lod: u32| {
        let mut s = Scratch::new();
        let mut n = 0;
        for sy in 0..=3 >> lod {
            check_streamed_sector(&mut s, 2 >> lod, sy, 2 >> lod, lod);
            n += s.cells.iter().filter(|&&k| material(k) == WOOD).count();
        }
        n
    };
    let before: Vec<usize> = (0..4).map(wood).collect();
    assert!(before.iter().all(|&n| n > 0), "{before:?}");
    let packs = pack_gen();
    trees::set_trunks_drawn(false);
    assert_eq!(pack_gen(), packs, "nothing changed");
    trees::set_trunks_drawn(true);
    assert_ne!(pack_gen(), packs);
    assert_eq!((0..4).map(wood).collect::<Vec<_>>(), [0, 0, 0, before[3]]);
    trees::set_trunks_drawn(false);
    assert_eq!((0..4).map(wood).collect::<Vec<_>>(), before);
    reset();
}

/// Whether a cell gives way (`yields_single`, #1447) is what the cell is, whether the column cache is warm or cold:
/// the cache answers the ground and the air over it, and a street tree's or a palm's leaves must not be taken for
/// either. Read over a broadleaf, a feather palm and a fan palm, every cell from the ground to over the crowns.
#[test]
fn what_gives_way_is_what_the_cell_is_in_tree_columns() {
    let g = 100i32;
    let broadleaf = [162, 162, 190, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN];
    let feather = [280, 160, g + 140, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
    let fan = [160, 300, g + 160, 1 | (14 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN | TRUNK_PALM_FAN];
    let bytes = palm_test_pack(&[broadleaf, feather, fan], 0);
    for warm in [false, true] {
        clear();
        STATE.with(|st| state_with_mut(&st.room, |b| *b = bytes.clone()));
        assert_eq!(load(), 1);
        let (mut leaves, mut cells) = (0, 0);
        for &(cx, cz) in &[(162, 162), (280, 160), (160, 300)] {
            for z in (cz - 40..=cz + 40).step_by(3) {
                for x in (cx - 40..=cx + 40).step_by(3) {
                    for y in g - 4..g + 200 {
                        if warm {
                            solid_single(x, y, z);
                        }
                        let want = crate::kinds::gives_way(crate::kinds::material(kind_single(x, y, z)));
                        assert_eq!(yields_single(x, y, z), want, "({x}, {y}, {z}), cache {}", if warm { "warm" } else { "cold" });
                        cells += 1;
                        leaves += (want > 0.0) as usize;
                    }
                }
            }
        }
        assert!(leaves > 1000, "the crowns were read: {leaves} leaf cells of {cells}");
    }
}

#[test]
fn street_tree_has_forks_and_a_broken_outline() {
    let tr = [162, 162, 190, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN];
    let mut bytes = palm_test_pack(&[tr], 0);
    let tops = 64 + 41 * 41 * 2;
    for j in 27..=37 {
        for i in 27..=37 {
            let k = j * 80 + i;
            bytes[tops + 2 * k..tops + 2 * k + 2].copy_from_slice(&190_i16.to_le_bytes());
            bytes[tops + 80 * 80 * 2 + k] |= CANOPY;
        }
    }
    clear();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = bytes));
    assert_eq!(load(), 1);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        for size in [1, 2] {
            let mut arms = [false; 4];
            let mut heights = std::collections::BTreeSet::new();
            let mut outline = 0;
            let mut profile = [None; 92];
            let first = -25 + size / 2;
            for dx in (first..=25).step_by(size as usize) {
                for dz in (first..=25).step_by(size as usize) {
                    let (x, z) = (162 + dx, 162 + dz);
                    let col = column(packs, x, z, size);
                    let mut tip = None;
                    for y in (100..=190).step_by(size as usize) {
                        match material(kind_at(&col, x, y, z, size)) {
                            WOOD if dx * dx + dz * dz >= 64 => {
                                assert!(y > 118, "limb at walking height");
                                arms[usize::from(dx > 0) * 2 + usize::from(dz > 0)] = true;
                            }
                            LEAVES => {
                                tip = Some(y);
                                let p = &mut profile[(y + size / 2 - 100) as usize];
                                *p = Some(p.map_or(dx, |right: i32| right.max(dx)));
                            }
                            _ => {}
                        }
                    }
                    if let Some(t) = tip {
                        heights.insert(t);
                        if dx * dx + dz * dz >= 20 * 20 {
                            outline += 1;
                        }
                    }
                }
            }
            let (mut last, mut run) = (None, 0);
            for &right in profile.iter().skip(1).step_by(size as usize) {
                run = if right.is_some() && last == right {
                    run + size
                } else {
                    0
                };
                assert!(run < 20, "two-metre vertical slab at {right:?}");
                last = right;
            }
            assert!(
                arms.iter().filter(|&&a| a).count() >= 3,
                "bare pole at {size}: {arms:?}"
            );
            assert!(heights.len() >= 8, "flat lid at {size}: {heights:?}");
            assert!(
                (25..650).contains(&(outline * size * size)),
                "closed or absent fringe: {outline} at {size}"
            );
        }
    }));
    clear();
}

#[test]
fn a_species_match_cannot_use_yard_spillover_to_support_a_measured_stem() {
    let tr = [162, 162, 190, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN | (1 << 19)];
    for fringe in [0, 4] {
        let mut bytes = palm_test_pack(&[tr], 0);
        let tops = 64 + 41 * 41 * 2;
        let classes = tops + 80 * 80 * 2;
        for cls in &mut bytes[classes..classes + 80 * 80] {
            *cls = (*cls & CANOPY) | YARD;
        }
        let root = 32 * 80 + 32;
        bytes[classes + root] = YARD;
        bytes[tops + 2*root..tops + 2*root + 2].copy_from_slice(&NONE.to_le_bytes());
        // A small grass fringe would also be discarded without the label.
        let start = 31 * 80 + 30;
        bytes[classes + start..classes + start + fringe].fill(GRASS_HERE | CANOPY);
        let p = read(&bytes).unwrap();
        assert!(p.trunks.is_empty(), "phantom stem with {fringe} grass returns");
        assert!(p.top[start..start + fringe].iter().all(|&t| t == NONE));
    }
}

/// The survey gave a palm in a car park the height of the crane over it (177 m), and it was drawn (#2580). What stands
/// alone over the street is measured again; a wood's tall trees are what they are, up to what a tree reaches.
#[test]
fn no_tree_stands_as_high_as_a_tower() {
    let tall = |bytes: &[u8]| read(bytes).unwrap().trunks.iter().map(|t| t[2] - 100).collect::<Vec<_>>();
    let palm = 5 | (20 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN;
    let lone = tall(&palm_test_pack(&[[102, 102, 100 + 1774, palm], [302, 302, 100 + 620, 2 | (25 << 8)]], 0));
    assert_eq!(lone.len(), 2, "both trees are still there");
    assert!((140..180).contains(&lone[0]) && (110..150).contains(&lone[1]), "a palm and a street tree of {lone:?}");
    let common = [[102, 102, 100 + 210, palm], [302, 302, 100 + 260, 2 | (25 << 8)]];
    assert_eq!(tall(&palm_test_pack(&common, 0)), [210, 260], "a height a tree can have is left");
    let wood = |high: i32| (0..49).map(|k| [52 + k % 7 * 50, 52 + k / 7 * 50, 100 + high, 2 | (25 << 8)]).collect::<Vec<_>>();
    assert!(tall(&palm_test_pack(&wood(480), 0)).iter().all(|&h| h == 480), "a wood of blue gums");
    assert!(tall(&palm_test_pack(&wood(1470), 0)).iter().all(|&h| (420..460).contains(&h)), "no wood is 147 m high");
}

#[test]
fn a_planted_yard_tree_survives_without_seeding_other_yard_returns() {
    let tr = [
        162,
        162,
        190,
        2 | (25 << 8) | TRUNK_PLANTED | TRUNK_SPECIES_KNOWN | (1 << 19),
    ];
    let mut bytes = palm_test_pack(&[tr], 0);
    let start = 64 + 41 * 41 * 2 + 80 * 80 * 2;
    for cls in &mut bytes[start..start + 80 * 80] {
        *cls = (*cls & CANOPY) | YARD;
    }
    let p = read(&bytes).unwrap();
    assert_eq!(p.trunks, vec![tr]);
    assert!(matches!(
        p.tree_what(&[None, None], 162, 162, 100, 1, YARD | CANOPY, 0),
        Some(TreeWhat::Crown { trunk: Some(_), .. })
    ));
}

#[test]
fn palm_trunk_crownshaft_and_radiating_fronds_silhouette() {
    let g = 100i32;
    let feather = [160, 160, g + 140, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
    let fan = [280, 160, g + 160, 1 | (14 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN | TRUNK_PALM_FAN];
    let bytes = palm_test_pack(&[feather, fan], 0);
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    // Verify slender trunk (2-3 cells wide per height slice), crownshaft, and radiating fronds at L0 & L1.
    for (px, pz, top_y, label) in [(160, 160, g + 140, "feather"), (280, 160, g + 160, "fan")] {
        let mut wood_rows = 0;
        let mut shaft_rows = 0;
        for y in (g + 10)..=(top_y - 10) {
            let mut w_count = 0;
            let mut l_count = 0;
            for dz in -6..=6 {
                for dx in -6..=6 {
                    let m = material(kind_single(px + dx, y, pz + dz));
                    if m == WOOD { w_count += 1; }
                    if m == LEAVES { l_count += 1; }
                }
            }
            if y <= top_y - 30 {
                assert!((2..=12).contains(&w_count), "{label} trunk cross-section at y={y} should be slender (2-3 cells wide), got {w_count} cells");
                wood_rows += 1;
            } else if l_count > 0 && w_count == 0 {
                shaft_rows += 1;
            }
        }
        assert!(wood_rows >= 80, "{label} trunk height too short: {wood_rows}");
        assert!(shaft_rows >= 4, "{label} crownshaft collar missing: {shaft_rows}");

        // Radial frond coverage: check 8 compass octants at radius 10..32 cells around crown.
        let mut octants_hit = [false; 8];
        let mut crown_leaf_cells = 0usize;
        let mut crown_total_cells = 0usize;
        for dz in -32..=32 {
            for dx in -32..=32 {
                let r2 = dx * dx + dz * dz;
                if !(100..=1024).contains(&r2) { continue; }
                let ang = (dz as f32).atan2(dx as f32).rem_euclid(std::f32::consts::TAU);
                let oct = ((ang / std::f32::consts::TAU) * 8.0).floor() as usize % 8;
                for y in (top_y - 30)..=(top_y + 4) {
                    crown_total_cells += 1;
                    if material(kind_single(px + dx, y, pz + dz)) == LEAVES {
                        octants_hit[oct] = true;
                        crown_leaf_cells += 1;
                    }
                }
            }
        }
        let covered = octants_hit.iter().filter(|&&v| v).count();
        assert!(covered >= 7, "{label} radiating fronds must cover >= 7/8 octants, got {covered}");
        // Must not collapse into a solid green cube (< 25% volumetric density in outer frond annulus).
        assert!(crown_leaf_cells * 4 < crown_total_cells, "{label} palm crown too dense/blocky: {crown_leaf_cells}/{crown_total_cells}");

        // Every frond cell at L0 must be 6-connected back to the palm trunk (zero floating specks in sky).
        let mut visited = std::collections::HashSet::new();
        let mut queue = std::collections::VecDeque::new();
        let seed = (px, g + 40, pz);
        assert!(matches!(material(kind_single(seed.0, seed.1, seed.2)), WOOD | LEAVES));
        visited.insert(seed);
        queue.push_back(seed);
        let mut all_palm = std::collections::HashSet::new();
        for y in (g + 20)..=(top_y + 20) {
            for dz in -52..=52 {
                for dx in -52..=52 {
                    let m = material(kind_single(px + dx, y, pz + dz));
                    if m == WOOD || m == LEAVES {
                        all_palm.insert((px + dx, y, pz + dz));
                    }
                }
            }
        }
        while let Some((cx, cy, cz)) = queue.pop_front() {
            for (ax, ay, az) in [(1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)] {
                let nb = (cx + ax, cy + ay, cz + az);
                if all_palm.contains(&nb) && visited.insert(nb) {
                    queue.push_back(nb);
                }
            }
        }
        let disconnected: Vec<_> = all_palm.difference(&visited).collect();
        assert!(disconnected.is_empty(), "{label} has {} disconnected frond/trunk voxels, sample: {:?}", disconnected.len(), &disconnected[..disconnected.len().min(6)]);

        // L1 (size = 2, 20 cm cells) must also preserve palm trunk & fronds cleanly via `owned_column`.
        STATE.with(|st| state_with_ref(&st.packs, |packs| {
            let mut l1_wood = 0;
            let mut l1_leaves = 0;
            for dz in (-28..=28).step_by(2) {
                for dx in (-28..=28).step_by(2) {
                    let oc = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, px + dx, pz + dz, 2, 0);
                    let c = oc.as_column(packs);
                    for y in ((g + 10)..=(top_y + 4)).step_by(2) {
                        let m = material(kind_at(&c, px + dx, y, pz + dz, 2));
                        if m == WOOD { l1_wood += 1; }
                        if m == LEAVES { l1_leaves += 1; }
                    }
                }
            }
            assert!(l1_wood >= 20, "{label} L1 trunk missing ({l1_wood})");
            assert!(l1_leaves >= 40, "{label} L1 fronds missing ({l1_leaves})");
        }));
    }
    clear();
}

#[test]
fn narrow_tree_missing_root_sample_is_solid_before_any_kind_query() {
    let tr = [162, 162, 190, 2 | (10 << 8) | TRUNK_SPECIES_KNOWN | TRUNK_PLANTED | (1 << 19)];
    let mut bytes = palm_test_pack(&[tr], 0);
    let tops = 64 + 41 * 41 * 2;
    let k = 32 * 80 + 32;
    bytes[tops + 2 * k..tops + 2 * k + 2].copy_from_slice(&NONE.to_le_bytes());
    bytes[tops + 80 * 80 * 2 + k] &= !CANOPY;
    clear();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = bytes));
    assert_eq!(load(), 1);
    let solid = solid_single(162, 110, 162);
    let generated = STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let oc = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, 162, 162, 1, 0);
        kind_at(&oc.as_column(packs), 162, 110, 162, 1)
    }));
    assert_eq!(material(generated), WOOD);
    assert_eq!(kind_single(162, 110, 162), generated);
    assert!(solid);
    clear();
}

#[test]
fn a_low_survey_return_does_not_shorten_a_grounded_stem() {
    let tr = [162, 162, 220, 2 | (36 << 8) | TRUNK_SPECIES_KNOWN | (1 << 19)];
    let mut bytes = palm_test_pack(&[tr], 0);
    let root = 64 + 41 * 41 * 2 + 2 * (32 * 80 + 32);
    bytes[root..root + 2].copy_from_slice(&130_i16.to_le_bytes());
    clear();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = bytes));
    assert_eq!(load(), 1);
    assert_eq!(under(162, 140, 162, 1), 141);
    assert_eq!(material(kind_single(162, 140, 162)), WOOD);
    assert!(solid_single(162, 140, 162));
    assert!(street_probe(162, 162)[4] > 140);
    clear();
}

#[test]
fn an_overlapping_taller_stem_keeps_its_grounded_edge() {
    let short = [162, 162, 140, 1 | (25 << 8) | TRUNK_SPECIES_KNOWN];
    let tall = [166, 162, 220, 3 | (58 << 8) | TRUNK_SPECIES_KNOWN | (4 << 19)];
    let packs = [read(&palm_test_pack(&[short, tall], 0)).unwrap()];
    for x in 162..=168 {
        let c = column(&packs, x, 162, 1);
        assert_eq!(material(kind_at(&c, x, 110, 162, 1)), WOOD, "stem at {x}");
    }
}

#[test]
fn a_planted_fringe_neither_preserves_survey_noise_nor_supports_a_measured_stem() {
    let placed = [162, 162, 190, 2 | (36 << 8) | TRUNK_PLANTED | TRUNK_SPECIES_KNOWN];
    let measured = [192, 162, 180, 2 | (25 << 8) | TRUNK_SPECIES_KNOWN];
    let mut bytes = palm_test_pack(&[placed, measured], 0);
    let tops = 64 + 41 * 41 * 2;
    let classes = tops + 80 * 80 * 2;
    for cls in &mut bytes[classes..classes + 80 * 80] {
        *cls = (*cls & CANOPY) | YARD;
    }
    let root = 32 * 80 + 38;
    bytes[classes + root] = YARD;
    bytes[tops + 2*root..tops + 2*root + 2].copy_from_slice(&NONE.to_le_bytes());
    // Four planted grass samples beside four lower, unplanted grass
    // samples within the same radius. Only the latter enter lidar cleanup.
    for j in 30..34 {
        bytes[classes + j*80 + 36] = GRASS_HERE | PLANTED_CROWN;
        bytes[classes + j*80 + 37] = GRASS_HERE | CANOPY;
    }
    let p = read(&bytes).unwrap();
    assert_eq!(p.trunks, vec![placed]);
    for j in 30..34 {
        assert_eq!(p.top[j*80 + 36], 180);
        assert_eq!(p.class[j*80 + 36], GRASS_HERE | CANOPY);
        assert_eq!(p.top[j*80 + 37], NONE);
    }
    assert_eq!(p.trunk(192, 162).unwrap().1, placed);
}

#[test]
fn planted_yard_crown_crosses_a_single_grass_return_but_lidar_noise_does_not() {
    let tr = [162, 162, 190, 2 | (36 << 8) | TRUNK_PLANTED | TRUNK_SPECIES_KNOWN | (1 << 19)];
    let mut bytes = palm_test_pack(&[tr], 0);
    let tops = 64 + 41 * 41 * 2;
    let classes = tops + 80 * 80 * 2;
    for cls in &mut bytes[classes..classes + 80 * 80] {
        *cls = (*cls & CANOPY) | YARD;
    }
    let edge = 32 * 80 + 33;
    let stray = 32 * 80 + 57;
    for k in [edge, stray] {
        bytes[classes + k] = GRASS_HERE | CANOPY;
        bytes[tops + 2*k..tops + 2*k + 2].copy_from_slice(&190_i16.to_le_bytes());
    }
    bytes[classes + edge] = GRASS_HERE | PLANTED_CROWN;
    let p = read(&bytes).unwrap();
    assert_eq!(p.top[stray], NONE);
    assert_eq!(p.top[edge], 190);
}

#[test]
fn a_missing_root_return_still_respects_the_surveyed_road_edge() {
    let tr = [162, 162, 190, 2 | (10 << 8) | TRUNK_SPECIES_KNOWN | TRUNK_PLANTED | (1 << 19)];
    let mut bytes = palm_test_pack(&[tr], 160);
    let tops = 64 + 41 * 41 * 2;
    let k = 32 * 80 + 32;
    bytes[tops + 2*k..tops + 2*k + 2].copy_from_slice(&NONE.to_le_bytes());
    bytes[tops + 80 * 80 * 2 + k] &= !CANOPY;
    clear();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = bytes));
    assert_eq!(load(), 1);
    assert_eq!(take_kerbs(&[(false, vec![[164, 210], [164, 110]])]), 1);
    let solid = solid_single(162, 110, 162);
    let cold = kind_single(162, 110, 162);
    assert_eq!(street_probe(162, 162)[1] & 7, ROAD as i32);
    assert_eq!(under(162, 110, 162, 1), i32::MIN);
    assert_eq!(cold, 0);
    assert!(!solid);
    assert_eq!(kind_single(162, 110, 162), cold);
    clear();
}

#[test]
fn overlapping_crowns_keep_the_short_tree_and_the_air_below_the_cypress() {
    for tag in [TRUNK_SPECIES_KNOWN, 0] {
        let short = [182, 162, 140, 1 | (25 << 8) | tag];
        let tall = [162, 162, 220, 3 | (58 << 8) | TRUNK_SPECIES_KNOWN | (4 << 19)];
        let mut bytes = palm_test_pack(&[short, tall], 0);
        let tops = 64 + 41 * 41 * 2;
        for j in 30..=34 {
            for i in 34..=38 {
                let k = j * 80 + i;
                bytes[tops + 2 * k..tops + 2 * k + 2].copy_from_slice(&217_i16.to_le_bytes());
            }
        }
        let packs = [read(&bytes).unwrap()];
        let col = column(&packs, 182, 162, 1);
        let at = |y| material(kind_at(&col, 182, y, 162, 1));
        assert_eq!(at(110), WOOD);
        assert!((130..=140).any(|y| at(y) == LEAVES));
        assert_eq!(at(160), 0);
        assert!((180..=217).any(|y| at(y) == LEAVES));
        assert_eq!(at(218), 0);
    }
}

#[test]
fn bridge_clips_grounded_wood_even_when_all_leaves_are_above_the_deck() {
    let mut bridges = ColumnBridges::EMPTY;
    bridges.deck_n = 1;
    bridges.decks[0] = Some(bridges::BridgeHit {
        top_g: 180, soffit: 170, thick: 10, top4: 724, edge_dist: 5.0, signed: 0.0,
        hl: 5.0, hr: 5.0, along: 0.0, on_barrier: false, on_sidewalk: false,
        ramp_in: false, flags: 0, y4: 724.0, weight: 1.0, walled: false, out_x: 0.0, out_z: 0.0, span: 0, yields: 0.0,
    });
    let tr = [162, 162, 220, 3 | (58 << 8) | TRUNK_SPECIES_KNOWN | (4 << 19)];
    let tree = vegetation::crown(tr, 100, 162, 162, 100, 220, false, 1, 0).unwrap();
    assert!(matches!(tree.clipped(&bridges, 100),
        Some(TreeWhat::Crown { top: 166, trunk: Some([100, 166]), foot, .. }) if foot > 166));

    // At the meeting point the short tree supplies the remaining leaves,
    // but the taller tree's stem reaches the bridge clearance.
    let short = [162, 162, 140, 1 | (25 << 8) | TRUNK_SPECIES_KNOWN];
    let tall = [166, 162, 220, 3 | (58 << 8) | TRUNK_SPECIES_KNOWN | (4 << 19)];
    let packs = [read(&palm_test_pack(&[short, tall], 0)).unwrap()];
    let p = &packs[0];
    let (class, tint) = p.surface(164, 162);
    let clipped = p.tree_what(&[None, None], 164, 162, 100, 1, class, tint)
        .and_then(|tree| tree.clipped(&bridges, 100)).unwrap();
    let col = column(&packs, 164, 162, 1);
    let at = |y| material(tree_cell(&clipped, &col, 164, 162, y, 1));
    assert!(matches!(clipped, TreeWhat::Crown { foot, top, .. } if foot <= top && top <= 140));
    assert_eq!(at(166), WOOD);
    assert_eq!(at(167), 0);
    assert_eq!(clipped.top(), 166);
}

#[test]
fn a_nearby_inventory_match_cannot_turn_a_lidar_pole_into_solid_wood() {
    // Both survey returns match the same plane within 3.5 m. The
    // narrow return has nearby canopy but no leaves over its base.
    let species = TRUNK_SPECIES_KNOWN | (1 << 19);
    let plane = [162, 162, 190, 2 | (25 << 8) | species];
    let pole = [192, 162, 190, 2 | (10 << 8) | species];
    let mut bytes = palm_test_pack(&[plane, pole], 0);
    let tops = 64 + 41 * 41 * 2;
    let k = 32 * 80 + 38;
    bytes[tops + 2*k..tops + 2*k + 2].copy_from_slice(&NONE.to_le_bytes());
    bytes[tops + 80 * 80 * 2 + k] &= !CANOPY;
    clear();
    STATE.with(|st| state_with_mut(&st.room, |b| *b = bytes));
    assert_eq!(load(), 1);
    assert_eq!(material(kind_single(162, 110, 162)), WOOD);
    assert!(!solid_single(192, 110, 162));
    assert_eq!(kind_single(192, 110, 162), 0);
    STATE.with(|st| state_with_ref(&st.packs, |packs| assert_eq!(packs[0].trunk(192, 162).unwrap().1, plane)));
    clear();
}

#[test]
fn narrow_plane_keeps_its_trunk_but_lidar_poles_and_road_roots_do_not() {
    // plant(..., "plane", radius_m=1.0) on flat ground, with a 9 m leader.
    let flags = 2 | (10 << 8) | TRUNK_SPECIES_KNOWN | TRUNK_PLANTED | (1 << 19);
    let plane = [162, 162, 190, flags];
    let pole = [282, 162, 180, 2 | (10 << 8)]; // below the legacy palm height threshold
    let road = [77, 162, 190, flags]; // canopy overlaps the kerb at x=80
    let packs = [read(&palm_test_pack(&[plane, pole, road], 80)).unwrap()];
    assert_eq!(packs[0].trunk(162, 162), Some((0.0, plane)));
    assert!(packs[0].trunk(282, 162).is_none());
    assert!(packs[0].trunk(77, 162).is_none());
    for size in [1, 2] {
        let trunk = column(&packs, 162, 162, size);
        assert_eq!(material(kind_at(&trunk, 162, 110, 162, size)), WOOD);
        assert!((170..=190).any(|y| material(kind_at(&trunk, 162, y, 162, size)) == LEAVES));
    }
}

#[test]
fn palm_legacy_fallback_and_broadleaf_preservation() {
    let g = 100i32;
    // [0] Legacy tall slender palm (no species bits: tall=140, mr=15 -> 9.3x ratio -> activates palm).
    let legacy_palm = [120, 160, g + 140, 2 | (15 << 8)];
    // [1] Confirmed broadleaf (TRUNK_SPECIES_KNOWN without TRUNK_PALM -> stays rounded Crown even if tall/narrow).
    let confirmed_broad = [220, 160, g + 140, 2 | (15 << 8) | TRUNK_SPECIES_KNOWN];
    // [2] Wide untagged broadleaf (tall=120, mr=35 -> stays rounded Crown).
    let wide_broad = [320, 160, g + 120, 2 | (35 << 8)];
    // [3] Untagged skinny lidar spire (>23 m tall with mr <= 1.2 m): must NOT turn into a tall rooftop palm.
    let tall_spire = [120, 280, g + 316, 2 | (10 << 8)];
    // [4] Embarcadero-scale untagged median palm (tall=134, mr=25 -> 5.36x ratio -> activates palm).
    let median_palm = [260, 280, g + 134, 2 | (25 << 8)];
    let bytes = palm_test_pack(&[legacy_palm, confirmed_broad, wide_broad, tall_spire, median_palm], 0);
    let pack = read(&bytes).expect("valid pack");
    let packs = [pack];

    assert!(matches!(column(&packs, 120, 160, 1).what, What::Palm(_)), "tall slender legacy tree should activate palm");
    assert!(matches!(column(&packs, 220, 160, 1).what, What::Crown { .. }), "confirmed broadleaf must stay broadleaf Crown");
    assert!(matches!(column(&packs, 320, 160, 1).what, What::Crown { .. }), "wide untagged tree must stay broadleaf Crown");
    assert!(!matches!(column(&packs, 120, 280, 1).what, What::Palm(_)), "untagged >23 m skinny lidar spire must stay filtered");
    assert!(matches!(column(&packs, 260, 280, 1).what, What::Palm(_)), "tall 2.5 m radius untagged palm should activate palm");
}

#[test]
fn palm_leaning_trunk_has_no_gaps_across_lods() {
    let g = 100i32;
    // Tall leaning palm (31.6 m) whose curved trunk crosses coarse LOD cell centers.
    let palm = [200, 200, g + 316, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
    let bytes = palm_test_pack(&[palm], 0);
    let pack = read(&bytes).expect("valid pack");
    let packs = [pack];
    for size in [1, 2, 4, 8] {
        let half = size / 2;
        let mut y = g + 2 + half;
        while y < g + 280 {
            let mut found = false;
            for z in (190i32..=210).step_by(size as usize) {
                let cz = z - (z.rem_euclid(size)) + half;
                for x in (190i32..=210).step_by(size as usize) {
                    let cx = x - (x.rem_euclid(size)) + half;
                    let col = column(&packs, cx, cz, size);
                    if matches!(col.what, What::Palm(_)) {
                        let m = material(kind_at(&col, cx, y, cz, size));
                        if m == WOOD || m == LEAVES {
                            found = true;
                            break;
                        }
                    }
                }
                if found {
                    break;
                }
            }
            assert!(found, "leaning palm trunk dropped out at size={size} y={y}");
            y += size;
        }
    }
}

#[test]
fn palm_never_plants_on_road_and_preserves_carriageway_clearance() {
    let g = 100i32;
    // Road is x < 180; palm [0] sits directly on ROAD (x=100), palm [1] sits on PAVEMENT near kerb (x=196).
    let road_palm = [100, 200, g + 140, 2 | (16 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
    let kerb_palm = [196, 200, g + 140, 2 | (18 << 8) | TRUNK_PALM | TRUNK_SPECIES_KNOWN];
    let bytes = palm_test_pack(&[road_palm, kerb_palm], 180);
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    // Road-planted palm trunk is rejected: zero WOOD/LEAVES above road at (100, 200).
    for y in (g + 1)..=(g + 150) {
        assert_eq!(kind_single(100, y, 200), 0, "road-planted palm should be suppressed at y={y}");
    }
    // Pavement palm near kerb never intrudes below 3.2 m (g + 32) over adjacent ROAD cells (x < 180).
    for x in 150..180 {
        for dz in -30..=30 {
            for y in (g + 1)..(g + 32) {
                let m = material(kind_single(x, y, 200 + dz));
                assert!(m != WOOD && m != LEAVES, "palm intruded into road clearance at ({x}, {y}, {})", 200 + dz);
            }
        }
    }
    clear();
}

#[test]
fn style_c_stone_base_leaves_unsurveyed_secondary_doors_clear() {
    // A level side street marked for windows but with no explicit stoop
    // or garage bit. The ordinary ground floor still chooses timber doors.
    let mut bytes = pack();
    for g in bytes[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0 {
        g.copy_from_slice(&140i16.to_le_bytes());
    }
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = bytes));
    assert_eq!(load(), 1);
    let ptr = street_faces::bay_street_faces_local(300, 160);
    // Copy before making any other call into the world.
    let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) }.to_vec();
    let stone: Vec<_> = faces.iter().filter(|f| f.form == 24.0 && f.z == 40.0).collect();
    assert!(!stone.is_empty());
    let mut openings = 0;
    for x in 210..390 {
        if material(kind_single(x, 145, 201)) == WOOD {
            openings += 1;
            assert!(stone.iter().all(|f| (f.x - ((x - 300) as f32 + 0.5)).abs() >= f.width * 0.5), "blocked door at {x}");
        }
    }
    assert!(openings > 0);
    clear();
}

#[test]
fn style_c_shops_step_with_the_street_without_losing_the_display_or_cutting_the_awning() {
    // The test street climbs 4 m along 20 m of frontage. Counting from the lowest corner
    // buried the first floor's windows and left the wall under the shop signs blank.
    let mut bytes = pack();
    let row = bytes.len() - (4 * 4 + 4 * 12 + 24);
    let flags = 32u32 | 30 << 8 | 1 << 16 | 1 << 20 | 7 << 24;
    bytes[row + 16..row + 20].copy_from_slice(&flags.to_le_bytes());
    bytes[row + 32..row + 36].copy_from_slice(&(3i32 | 16 << 24).to_le_bytes());
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = bytes));
    assert_eq!(load(), 1);
    for lo in [200, 250, 300, 350] {
        let mut glass = 0;
        let mut doors = 0;
        let mut canvas = Vec::new();
        let paint = STATE.with(|st| state_with_ref(&st.packs, |packs| packs[0].buildings[0].wall));
        for x in lo..lo + 50 {
            let g = ground(x, 200);
            let pane = |dy| (200..203).any(|z| material(kind_single(x, g + dy, z)) == GLASS);
            if pane(13) {
                glass += 1;
                // At a diagonal a ray can pass the stepped edge of a one-cell backing.
                for z in [202, 203] {
                    assert_ne!(kind_single(x, g + 13, z), paint, "exposed facade behind display at {x},{z}");
                }
                if (200..203).any(|z| material(kind_single(x, g + 4, z)) == WOOD) {
                    doors += 1;
                }
            }
            for y in g + 1..=g + 45 {
                if kind_single(x, y, 190) != 0 {
                    assert!(y >= ground(x, 190) + 23, "canopy obstructs the sidewalk at {x}");
                    canvas.push(y);
                }
            }
        }
        assert!(glass >= 28, "a majority of the shop at {lo} should be display glass, got {glass}/50");
        assert!(doors >= 5, "missing glazed door at {lo}");
        assert!(canvas.len() >= 80, "awning gone at {lo}");
        let shop = STATE.with(|st| state_with_ref(&st.packs, |packs| packs[0].facade_idx(lo + 25, 190, 1).unwrap().1.shop.unwrap()));
        let belt = 140 + shop.belt;
        for dx in 3..47 {
            let x = lo + dx;
            for z in 188..200 {
                let sample = (belt - 10..belt).any(|y| material(kind_single(x, y, z)) == PLASTER);
                assert!(sample, "gap in awning at {x},{z}");
            }
        }
        assert!(canvas.iter().max().unwrap() - canvas.iter().min().unwrap() <= 2, "tilted awning at {lo}");
    }
    clear();
}

#[test]
fn style_c_mixed_use_bays_have_level_supports_above_the_highest_shop() {
    // The first bay stands over one shop, the second straddles a metre step
    // between two canopies. Both sides must start above the uphill lintel.
    let mut bytes = pack();
    let row = bytes.len() - (4 * 4 + 4 * 12 + 24);
    let flags = 30u32 | 36 << 8 | 1 << 16 | 1 << 20 | 2 << 24;
    bytes[row + 16..row + 20].copy_from_slice(&flags.to_le_bytes());
    bytes[row + 32..row + 36].copy_from_slice(&(3i32 | 19 << 24).to_le_bytes());
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = bytes));
    assert_eq!(load(), 1);
    for (x, belt, sill) in [(228, 181, 184), (297, 201, 207), (302, 201, 207)] {
        let at = |y, depth| kind_single(x, y, 200 - depth);
        assert_eq!(at(belt + 1, 8), 0, "unsupported projection at {x}");
        assert_ne!(at(belt + 1, 3), 0, "missing bracket at {x}");
        assert_eq!(material(at(belt + 3, 10)), PLASTER, "missing belt at {x}");
        assert_eq!(material(at(sill, 11)), PLASTER, "missing sill at {x}");
        assert_eq!(material(at(sill + 1, 9)), GLASS, "lost sash at {x}");
    }
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let (i, p) = packs[0].facade_idx(228, 193, 1).unwrap();
        let b = &packs[0].buildings[i];
        assert_eq!(synthetic_bay_at(b, &p, 48, 56, 43, 1), None, "no blind projection below a low eave");
    }));
    clear();
}

#[test]
fn style_c_bay_has_three_glazed_faces_and_a_continuous_sill() {
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(12, 3)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 32, module: 36, home: true, special: 0, ground_floor: 0, seed: 2, base: 100,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [108, 100], traits: BuildingTraits::default(),
    };
    let at = |u: f32, d: f32, y| {
        let p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: d, along: 18.0 + u, round: 18.0 + u, long: 108.0, looks: 3 | (1 << 24), side: 1, on: [0.0, 0.0] };
        synthetic_bay_at(&b, &p, y, 96, y, 1).unwrap_or(0)
    };
    let low = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 5.5, along: 18.0,
        round: 18.0, long: 108.0, looks: 3 | 128 | (1 << 24), side: 1, on: [0.0, 0.0] };
    assert_eq!(synthetic_bay_at(&b, &low, 42, 50, 42, 1), None, "a low house keeps the flat sash");
    let face = |u: f32, y| (0..14).rev().find_map(|i| {
        let k = at(u, i as f32 + 0.5, y);
        (k != 0).then_some((i, material(k)))
    });
    let (centre, mat) = face(0.5, 45).expect("central sash");
    assert_eq!(mat, GLASS, "one tall, undivided sash");
    assert!(centre >= 6, "bay needs room to turn the corners");
    for offset in [-7.0, 7.0] {
        for y in [37, 45, 57, 74, 83] {
            assert_eq!(at(offset, 9.5, y), b.wall, "house paint must continue up the corner posts");
        }
    }
    for sign in [-1., 1.] {
        let (cheek, mat) = face(sign * 10.5, 45).expect("side light");
        assert!(cheek < centre && mat == GLASS, "angled cheek must have a glazed return");
        for j in 0..13 {
            assert_eq!(face(sign * (j as f32 + 0.5), 39).map(|(_, m)| m), Some(PLASTER), "sill gap");
        }
    }
    assert!(face(0.5, 39).unwrap().0 > centre, "sill casts a shadow");
    assert_eq!(face(0.5, 49).unwrap().1, PLASTER, "meeting rail");
    assert_eq!(face(0.5, 21), None, "clear ground floor");
}

#[test]
fn style_c_escape_has_an_open_rail_and_stairs_between_landings() {
    let mut bytes = pack();
    let row = bytes.len() - (4 * 4 + 4 * 12 + 24);
    bytes[row + 32..row + 36].copy_from_slice(&(3i32 | 32 << 24).to_le_bytes());
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = bytes));
    assert_eq!(load(), 1);
    let steel = |x, y, depth| material(kind_single(x, y, 200 - depth)) == STEEL;
    let width = |y| (284..316).filter(|&x| steel(x, y, 11)).count();
    assert!(width(202) >= 28 && width(212) >= 28, "missing landing or handrail");
    assert!((4..14).contains(&width(207)), "rail should have posts with air between");
    // Looking up from the pavement, daylight must pass through every
    // section of the grating. A solid slab also passes the front view.
    for start in (285..315).step_by(5) {
        let open = (start..start + 5).filter(|&x| (3..=8).all(|d| !steel(x, 202, d))).count();
        assert!((1..5).contains(&open), "expected bars and air at {start}, found {open} gaps");
    }
    for dy in [6, 16, 26] {
        let x = 300 + (dy - 16) * 2 / 3;
        assert!((x - 2..=x + 2).any(|u| steel(u, 202 + dy, 7)), "missing stair at {dy}");
    }
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let c = column(packs, 301, 190, 2);
        for y in [202, 212] {
            assert_eq!(material(kind_at(&c, 300, y, 190, 2)), STEEL, "lost ironwork at 20 cm, row {y}");
        }
    }));
    clear();
}

#[test]
fn style_c_unsurveyed_eave_uses_roof_samples_across_the_block_edge() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let p = &mut packs[0];
        p.roofs.clear();
        p.buildings[0].eave_med = 180;
        p.verts[0][2] = 3 | (2 << 24);
        p.top.fill(220);
        p.highs.fill(180);
        include_frontage_bounds(p);
        let k = ((191 - p.gz0) >> BLOCK) * p.bw + ((255 - p.gx0) >> BLOCK);
        assert!(p.highs[k as usize] >= 220);
    }));
    clear();
}

#[test]
fn style_c_high_street_eave_carries_over_the_block_edge() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let p = &mut packs[0];
        p.roofs.clear();
        p.buildings[0].eave_med = 180;
        p.verts[0][2] = 3 | 128 | (260 << 8) | (3 << 24);
        p.highs.fill(180);
        include_frontage_bounds(p);
    }));
    let (x,z) = (255,191);
    let mut cells = 0;
    let ceiling = span(x >> 6, z >> 6, 0).1;
    for y in 200..260 {
        let full = STATE.with(|st| state_with_ref(&st.packs, |packs| kind_at(&column(packs, x, z, 1), x, y, z, 1)));
        if full == 0 { continue; }
        cells += 1;
        assert_eq!(kind_single(x,y,z), full, "fast lookup culled a bay cell at {y}");
        assert!(y >> 6 <= ceiling, "span culled the sector at {y}");
    }
    assert!(cells > 0);
    clear();
}

#[test]
fn style_c_escape_clears_a_rise_away_from_the_wall() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let p = &mut packs[0];
        p.buildings[0].storey = 26;
        p.verts[0][2] = 3 | 128 | (260 << 8) | (32 << 24);
        p.ground.fill(140);
        for i in 0..p.gw { p.ground[(19 * p.gw + i) as usize] = 142; }
    }));
    for z in 189..200 {
        assert_ne!(material(kind_single(300,164,z)), STEEL, "truncated first landing at z={z}");
        assert_eq!(material(kind_single(300,190,z)), STEEL, "upper landing missing at z={z}");
    }
    clear();
}

#[test]
fn style_c_landing_clears_a_single_high_grid_knot() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let p = &mut packs[0];
        p.buildings[0].storey = 26;
        p.verts[0][2] = 3 | 128 | (260 << 8) | (32 << 24);
        p.ground.fill(140);
        p.ground[(19 * p.gw + 29) as usize] = 142;
    }));
    for x in 286..314 {
        assert_ne!(material(kind_single(x,164,190)), STEEL, "partial landing at {x}");
        assert_eq!(material(kind_single(x,190,190)), STEEL);
    }
    clear();
}

#[test]
fn style_c_tree_beside_a_projecting_house_keeps_its_trunk() {
    clear();
    let mut bytes = pack();
    let top = 64 + 65 * 65 * 2;
    for j in 32..38 {
        for i in 60..67 {
            let k = j * 128 + i;
            bytes[top + 2*k..top + 2*k + 2].copy_from_slice(&245i16.to_le_bytes());
            bytes[top + 128*128*2 + k] = PAVEMENT | CANOPY;
        }
    }
    let n = bytes.len();
    for (chunk, val) in bytes[n-16..].as_chunks_mut::<4>().0.iter_mut().zip([315i32, 185, 245, 1]) {
        chunk.copy_from_slice(&val.to_le_bytes());
    }
    STATE.with(|st| state_with_mut(&st.room, |r| *r = bytes));
    assert_eq!(load(), 1);
    let check_trunk = || {
        STATE.with(|st| state_with_ref(&st.packs, |packs| {
            assert!(!packs[0].trunks.is_empty(), "fixture lost its tree before projection");
            let owned = owned_column(packs, &[0], &[], &[], &[], &[], &[], false, 315, 185, 1, 0);
            assert_eq!(material(kind_at(&owned.as_column(packs), 315, 170, 185, 1)), WOOD);
        }));
        assert_eq!(material(kind_single(315, 170, 185)), WOOD);
    };
    check_trunk();
    // A hole in the roof survey must not clear the pavement either.
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let p = &mut packs[0];
        p.verts[0][2] = 3;
        let i = p.cell(315, 204).unwrap();
        p.top[i] = NONE;
        let (bi, probe) = p.facade_idx(315, 185, 1).unwrap();
        assert_eq!(probe.far, 14.5);
        assert!(p.projection_roof(bi, &probe, 315, 185).is_none());
    }));
    check_trunk();
    clear();
}

#[test]
fn style_c_surveyed_kerb_keeps_bays_out_of_the_road_in_single_queries() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let p = &mut packs[0];
        p.ground.fill(140);
        p.buildings[0].module = 36;
        p.buildings[0].seed = 7;
        p.verts[0][2] = 3 | 128 | (260 << 8);
        for j in 32..40 {
            p.class[j*128..(j+1)*128].fill(if j < 38 { ROAD } else { PAVEMENT });
        }
    }));
    let mut masonry = Vec::new();
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        for x in 220..380 {
            let c = column(packs, x, 191, 1);
            for y in 173..188 {
                if kind_at(&c,x,y,191,1) != 0 { masonry.push((x,y)); }
            }
        }
    }));
    assert!(!masonry.is_empty());
    assert_eq!(take_kerbs(&[(false, vec![[190,194],[410,194]])]),1);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let c = column(packs, 300, 191, 1);
        assert_eq!(material(c.ground), ASPHALT);
        assert!(column_for_min_y(packs, 100, 191, 1, Some(175)).1, "open air keeps the fast path");
    }));
    for (x,y) in masonry { assert_eq!(kind_single(x,y,191), 0, "road collision at {x},{y}"); }
    clear();
}

#[test]
fn style_c_shop_uses_the_eave_over_each_section() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    // The two 5 m edges form one stepped run. Only one roof clears its fascia.
    for (left, right, fallback, side) in [(240, 150, 150, -1), (150, 240, 240, 1), (0, 150, 240, -1)] {
        STATE.with(|st| state_with_mut(&st.packs, |packs| {
            let p = &mut packs[0];
            let b = &mut p.buildings[0];
            b.count = 5;
            b.ground_floor = 1;
            b.eave_med = fallback;
            let shop = |h| 3 | (16 << 24) | if h == 0 { 0 } else { 128 | (h << 8) };
            p.verts = vec![[200,200,shop(left)], [250,200,shop(right)], [300,200,1],
                           [300,400,1], [200,400,5]];
            p.edge_len = vec![50.0,50.0,200.0,100.0,200.0];
        }));
        let ptr = street_faces::bay_street_faces_local(250,160);
        let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
        let shops: Vec<_> = faces.iter().filter(|r| r.form == 0.0).collect();
        assert_eq!(shops.len(), 1);
        assert!(shops[0].x * side as f32 > 0.0);
    }
    clear();
}

#[test]
fn style_c_split_shop_is_independent_of_the_first_vertex() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    for rotation in 0..5 {
        STATE.with(|st| state_with_mut(&st.packs, |packs| {
            let p = &mut packs[0];
            p.buildings[0].count = 5;
            p.buildings[0].ground_floor = 1;
            let shop = 3 | 128 | (260 << 8) | (16 << 24);
            p.verts = vec![[200,200,shop], [215,200,shop], [230,200,1], [230,400,1], [200,400,1]];
            p.edge_len = vec![15.0, 15.0, 200.0, 30.0, 200.0];
            p.verts.rotate_left(rotation);
            p.edge_len.rotate_left(rotation);
            p.verts[4][2] |= 4;
        }));
        let ptr = street_faces::bay_street_faces_local(215,160);
        let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
        let shops: Vec<_> = faces.iter().filter(|r| r.form == 0.0).collect();
        assert_eq!(shops.len(), 1, "rotation {rotation}");
        let shop = shops[0];
        assert_eq!((shop.x, shop.z, shop.width, shop.canopy), (0.0, 40.0, 30.0, 1.0));
        let (lo, hi) = shop.edit_bounds(215, 160);
        assert!(lo[2] <= 186 && hi[2] >= 200, "the full valance must yield to edits");
    }
    clear();
}

#[test]
fn style_c_party_walls_only_skip_edges_already_painted() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    for (lengths, expected) in [([75, 110, 120], vec![220.0]), ([220, 190, 40], vec![210.0, 220.0])] {
        STATE.with(|st| state_with_mut(&st.packs, |packs| {
            let p = &mut packs[0];
            let b = &mut p.buildings[0];
            b.count = 6;
            b.home = true;
            b.ground_floor = 1;
            b.seed = 7;
            let mut x = 100;
            p.verts.clear();
            p.edge_len.clear();
            for len in lengths {
                p.verts.push([x, 200, 128 | (360 << 8)]);
                p.edge_len.push(len as f32);
                x += len;
            }
            p.verts.extend([[x,200,1], [x,400,1], [100,400,5]]);
            p.edge_len.extend([200.0, (x - 100) as f32, 200.0]);
        }));
        for rotation in 0..6 {
            let ptr = street_faces::bay_street_faces_local(260,160);
            let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
            let paint: Vec<_> = faces.iter().filter(|r| r.form == 20.0).map(|r| r.width).collect();
            assert_eq!(paint, expected, "ring offset {rotation}");
            STATE.with(|st| state_with_mut(&st.packs, |packs| {
                let p = &mut packs[0];
                p.verts[5][2] &= !4;
                p.verts.rotate_left(1);
                p.edge_len.rotate_left(1);
                p.verts[5][2] |= 4;
            }));
        }
    }
    clear();
}

/// A front too low for a stoop still gets a plain doorway. Measured windows are as slim as their survey says, and
/// the one over that doorway is never cut, so no fitted sash may hang there (#1440).
#[test]
fn style_c_sashes_never_cover_the_plain_doorway() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let p = &mut packs[0];
        p.ground.fill(140);
        p.top.fill(173);
        let b = &mut p.buildings[0];
        (b.base, b.storey, b.module, b.eave_med, b.home, b.ground_floor, b.glass) = (110, 30, 25, 173, true, 0, Some(0.1));
        p.verts = vec![[200,200,3 | 128 | (173 << 8) | (8 << 24)], [250,200,1], [250,400,1], [200,400,5]];
        p.edge_len = vec![50.0, 200.0, 50.0, 200.0];
    }));
    let ptr = street_faces::bay_street_faces_local(225, 160);
    let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) }.to_vec();
    let sashes: Vec<_> = faces.iter().filter(|r| r.form == 10.0 && r.nz < 0.0).collect();
    for s in &sashes {
        let (x, y) = (225 + s.x.floor() as i32, (s.ground + s.height * 0.25) as i32);
        assert!((198..206).any(|z| material(kind_single(x, y, z)) == GLASS), "a sash at {x},{y} over a wall or a door");
    }
    // The same front's other window, 38 cells along, is clear of the door and keeps its sash.
    assert_eq!(sashes.len(), 1);
    clear();
}

#[test]
fn style_c_page_cornice_respects_the_roof_behind_it() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    for (height, visible) in [(260, true), (275, false)] {
        STATE.with(|st| state_with_mut(&st.packs, |packs| {
            let p = &mut packs[0];
            p.verts[0][2] = 3 | 128 | (260 << 8) | (2 << 24);
            p.top.fill(height);
        }));
        let ptr = street_faces::bay_street_faces_local(300,160);
        let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
        assert_eq!(faces.iter().any(|r| r.form == 13.0), visible);
    }
    clear();
}

#[test]
fn style_c_escape_never_stops_mid_landing_on_a_hill() {
    // A 2.3 m clearance line or a shop lintel crosses the first landing.
    // Keep the entire flight off that level, even on the downhill side.
    for (storey, shop) in [(45u32, 0u32), (58, 1)] {
        let mut bytes = pack();
        let row = bytes.len() - (4 * 4 + 4 * 12 + 24);
        let flags = storey | 30 << 8 | 1 << 16 | shop << 20 | 7 << 24;
        bytes[row + 16..row + 20].copy_from_slice(&flags.to_le_bytes());
        bytes[row + 32..row + 36].copy_from_slice(&(3i32 | 32 << 24).to_le_bytes());
        clear();
        STATE.with(|st| state_with_mut(&st.room, |r| *r = bytes));
        assert_eq!(load(), 1);
        let y = 140 + storey as i32 - 2;
        for x in 286..314 {
            assert_ne!(material(kind_single(x, y, 190)), STEEL, "partial landing at {x} over shop={shop}");
        }
    }
    clear();
}

#[test]
fn style_c_escape_grating_stays_attached_on_diagonal_walls() {
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(12, 3)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 32, module: 36, home: true, special: 0, ground_floor: 0, seed: 1, base: 100,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [108, 100], traits: BuildingTraits::default(),
    };
    let probe = |along: f32, far| Probe {
        shop: None, escape_min: 0, house: Default::default(), inside: false, far, along, round: along, long: 108.0,
        looks: 3 | 128 | (196 << 8) | (35 << 24), side: 1, on: [0.0, 0.0],
    };
    for degrees in [20_f32, 35., 45., 60., 73.] {
        let (sin, cos) = degrees.to_radians().sin_cos();
        for offset in [0., 0.37, 0.75] {
            let mut deck = std::collections::HashSet::new();
            let mut wall = Vec::new();
            for x in -22..=22 {
                for z in -22..=22 {
                    let dx = x as f32 + offset;
                    let dz = z as f32 + 0.5;
                    let far = dz * cos - dx * sin;
                    let p = probe(54. + dx * cos + dz * sin, far);
                    if far >= 0. && frontage::fire_escape(&b, &p, 30, 96, 1).is_some() {
                        deck.insert((x, z));
                        if far < 1. { wall.push((x, z)); }
                    }
                }
            }
            assert!(!wall.is_empty());
            while let Some((x, z)) = wall.pop() {
                if deck.remove(&(x, z)) {
                    wall.extend([(x - 1, z), (x + 1, z), (x, z - 1), (x, z + 1)]);
                }
            }
            assert!(deck.is_empty(), "{} loose cells at {degrees} degrees, offset {offset}", deck.len());
        }
    }
}

#[test]
fn style_c_cornice_has_a_continuous_cap_and_room_for_the_fire_escape() {
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(12, 3)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 32, module: 36, home: true, special: 0, ground_floor: 0, seed: 1, base: 100,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [108, 100], traits: BuildingTraits::default(),
    };
    let probe = |along: f32, far| Probe {
        shop: None, escape_min: 0, house: Default::default(), inside: false, far, along, round: along, long: 108.0,
        looks: 3 | 128 | (196 << 8) | (35 << 24), side: 1, on: [0.0, 0.0],
    };
    let mut supports = 0;
    for i in 0..108 {
        let p = probe(i as f32 + 0.5, 3.0);
        assert_eq!(cornice_at(&b, &p, 96, 96, false, 1), Some(b.trim));
        assert_eq!(cornice_at(&b, &p, 96, 96, true, 1), None, "keep stepped eaves clear");
        supports += usize::from(cornice_at(&b, &p, 94, 96, false, 1).is_some());
        assert_eq!(synthetic_bay_at(&b, &p, 45, 96, 45, 1), None, "no sliced bay around a central fire escape");
    }
    assert!((18..=40).contains(&supports), "regular spaced brackets, got {supports}/108");
}

#[test]
fn victorian_bay_window_relief_has_corbel_sill_header_mullions_and_dark_backing() {
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(3, 2)), trim: kind(PLASTER, WHITE), glass: Some(0.35),
        storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 2, base: 100,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    let top = 96; // 3 storeys
    // Center of bay 0 (bay 0 active for even seed 2; bay 1 alternates flat) on a 60-cell (6 m) street front.
    let probe_at = |along: f32, far: f32, looks: i32| Probe {
        shop: None, escape_min: 0, house: Default::default(),
        inside: false, far, along, round: along, long: 60.0, looks, side: 1, on: [along, 0.0],
    };
    let looks_bay = 3 | (1 << 24);
    let bay0_center = 15.0f32;
    assert_eq!(synthetic_bay_at(&b, &probe_at(45.0, 2.0, looks_bay), 47, top, 47, 1), None, "alternating bay 1 stays flat");
    // Ground floor stays clear (no low sidewalk obstruction).
    assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 1.0, looks_bay), 18, top, 18, 1), None);
    // Floor 1 corbel base tapers inward: `up == storey` reaches 2.0 (absent at 3.2), `up == storey + 2` has full trim soffit.
    assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 3.2, looks_bay), 32, top, 32, 1), None);
    assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 1.5, looks_bay), 32, top, 32, 1), Some(b.wall));
    assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 3.8, looks_bay), 34, top, 34, 1), Some(b.trim));
    // Projecting sill (fy = 7 -> up = 39) & header hood (fy = 27 -> up = 59) extend past the 4.0-cell bay face.
    assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 4.3, looks_bay), 39, top, 39, 1), Some(b.trim));
    assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 4.4, looks_bay), 59, top, 59, 1), Some(b.trim));
    // Window opening on Floor 1 (fy = 15 -> up = 47): 1-cell air reveal -> glass/mullions -> dark room backing.
    let pane_along = bay0_center + 2.0;
    assert_eq!(synthetic_bay_at(&b, &probe_at(pane_along, 3.5, looks_bay), 47, top, 47, 1), Some(0), "outer bay cell should carve 1-cell recessed air reveal");
    let glass_k = synthetic_bay_at(&b, &probe_at(pane_along, 2.5, looks_bay), 47, top, 47, 1).expect("glass pane");
    assert_eq!(material(glass_k), GLASS);
    assert!((WINDOW_UNLIT..=255).contains(&((glass_k >> 8) as u8)), "projecting synthetic bay keeps coherent 248..=255 palette");
    let backing = synthetic_bay_at(&b, &probe_at(pane_along, 1.5, looks_bay), 47, top, 47, 1).expect("interior backing");
    assert_eq!(material(backing), PLASTER, "recessed bay glass must have interior backing, not air");
    assert_ne!(backing, b.wall, "recessed bay glass must have interior backing, not wall stucco");
    // Center vertical mullion and horizontal meeting rail render in trim.
    assert_eq!(synthetic_bay_at(&b, &probe_at(bay0_center, 2.5, looks_bay), 47, top, 47, 1), Some(b.trim));
    let rail_up = 32 + 8 + (27 - 8) / 2;
    assert_eq!(synthetic_bay_at(&b, &probe_at(pane_along, 2.5, looks_bay), rail_up, top, rail_up, 1), Some(b.trim));
    // L1 (`size == 2`) preserves the 40 cm bay silhouette with glazing.
    let l1_glass = synthetic_bay_at(&b, &probe_at(pane_along, 2.5, looks_bay), 47, top, 47, 2).expect("L1 bay glass");
    assert_eq!(material(l1_glass), GLASS);
    // Fire-escape zone (`detail & 32`) suppresses synthetic bay overlap.
    assert_eq!(synthetic_bay_at(&b, &probe_at(30.0, 2.0, 3 | (33 << 24)), 47, top, 47, 1), None);
}

#[test]
fn surveyed_bay_windows_get_3d_hood_sill_pilasters_without_double_bay_box() {
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(10, 8)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 3, base: 100,
        has_surveyed_bays: true, guessed_wall: false, eave_med: 196, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    let top = 96;
    // 1.6 m surveyed bay facet (`p.long = 16.0`), Floor 1 (`up = 32..64`).
    let mk_p = |along: f32, far: f32| Probe {
        shop: None, escape_min: 0, house: Default::default(),
        inside: false, far, along, round: along, long: 16.0, looks: 3 | (1 << 24), side: 2, on: [along, 0.0],
    };
    // Never extrudes a synthetic bay box on top of surveyed bays.
    assert_eq!(synthetic_bay_at(&b, &mk_p(8.0, 1.0), 48, top, 48, 1), None);
    // Window surround gives crisp projecting hood (< 1.25 cells), sill (< 1.25 cells), and Floor 0->1 belt (<= 2.4 cells).
    assert_eq!(window_surround_at(&b, &mk_p(8.0, 1.1), 32 + 27, top, 59, 1), Some(b.trim), "projecting header hood");
    assert_eq!(window_surround_at(&b, &mk_p(8.0, 1.1), 32 + 7, top, 39, 1), Some(b.trim), "projecting sill ledge");
    assert_eq!(window_surround_at(&b, &mk_p(8.0, 1.2), 32, top, 32, 1), Some(b.trim), "projecting Floor 0->1 belt");
    // No protrusion past 1.5 cells on surveyed bay window hoods (prevents bloated double bays).
    assert_eq!(window_surround_at(&b, &mk_p(8.0, 1.5), 32 + 27, top, 59, 1), None);
    // Tiny street-facing bay returns (< 1.0 m) emit no orphan sash or projecting hood; curved monument micro-chords
    // keep consistent ground-floor door choice across adjacent chord seams.
    let p_return = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 0.5, along: 2.0, round: 24.0, long: 5.0, looks: 3, side: 47, on: [2.0, 0.0] };
    assert!(bay_window_layout(&b, &p_return, 18, top, 18).is_none(), "short street return suppresses orphan sash");
    assert_eq!(window_surround_at(&b, &Probe { inside: false, far: 1.0, ..p_return }, 32 + 27, top, 59, 1), None, "short street return emits no projecting hood");
    let b_curved = Building { special: 1, ..b };
    let p_chord_a = p_return;
    let p_chord_b = Probe { side: 48, ..p_return };
    let wb_a = bay_window_layout(&b_curved, &p_chord_a, 18, top, 18).expect("chord a layout");
    let wb_b = bay_window_layout(&b_curved, &p_chord_b, 18, top, 18).expect("chord b layout");
    assert_eq!(wb_a.door, wb_b.door, "adjacent curved micro-chords must share consistent ground-floor door choice");
    // Window opening center stays open air outside (`What::By`), while `front()` holds recessed glass + jamb/header trim.
    assert_eq!(window_surround_at(&b, &mk_p(8.0, 1.0), 48, top, 48, 1), None);
    let p_in_hdr = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 0.5, along: 8.0, round: 8.0, long: 16.0, looks: 3, side: 2, on: [8.0, 0.0] };
    assert_eq!(front(&b, &p_in_hdr, 32 + 27, top, 59, 0.5, 1, false), b.trim, "interior flush header lintel");
}

#[test]
fn recessed_entry_stoop_carves_alcove_and_steps_without_sidewalk_or_road_intrusion() {
    let mut bytes = Vec::new();
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    // Road runs west of x = 40 (i < 8); sidewalk x = 40..80 (4.0 m wide); terraced Victorian house x = 80..200, z = 60..140.
    for j in 0..tw {
        for i in 0..8 {
            cls[(j * tw + i) as usize] = ROAD;
        }
    }
    for j in 12..28 {
        for i in 16..40 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            top[k] = 196; // 3 storeys above base 100
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![grey(9); (tw * tw) as usize]);
    let style = 32 | (28 << 8) | (1 << 16) | (2 << 24);
    for v in [0i32, 4, kind(PLASTER, colour(11, 2)) as i32, kind(PLASTER, WHITE) as i32, style, 100] {
        bytes.extend(v.to_le_bytes());
    }
    // West front (80,140)->(80,60): length = 80, street + cornice + stoop (`(2 | 8) << 24`), eave = 196.
    let front_looks: i32 = 3 | 128 | ((196 & 0xffff) << 8) | ((2 | 8) << 24);
    for [x, z, l] in [[80i32, 140, front_looks], [80, 60, 1], [200, 60, 1], [200, 140, 4 | 1]] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    // Stoop center is `along = 80 * 0.24 = 19.2` -> `z = 140 - 19 = 121`.
    let z_stoop = 121;
    // 1. Recessed alcove carves open air inside the footprint (x = 81..83) above the entry landing.
    assert_eq!(kind_single(82, 114, z_stoop), 0, "recessed entry alcove must be open air above stoop landing");
    assert_eq!(kind_single(83, 114, z_stoop), 0, "recessed entry alcove stays open up to recessed door");
    // 2. On a wide 4.0 m sidewalk, exterior stone steps climb monotonically inward from x=71 to x=79 up to the alcove landing at x=81..83.
    let step_h = |x: i32| (101..112).rev().find(|&y| material(kind_single(x, y, z_stoop)) == CONCRETE).unwrap_or(100);
    let h_foot = step_h(71);
    let h_top = step_h(79);
    assert!(h_foot >= 102 && h_top > h_foot && h_top <= 108,
        "exterior stoop steps should climb monotonically: foot={h_foot}, top={h_top}");
    assert_eq!(step_h(82), 108, "alcove vestibule holds raised landing at top of exterior steps");
    // 3. Recessed front door (WOOD) and transom (GLASS) sit at the back of the alcove (x = 84), not flush at x = 80.
    assert_eq!(material(kind_single(84, 112, z_stoop)), WOOD, "recessed front door wood at alcove back");
    assert_eq!(material(kind_single(84, 124, z_stoop + 1)), GLASS, "recessed transom glass at alcove back");
    // 4. Sidewalk clearance: ZERO stoop steps intrude past the 1.0 m stair run (`x <= 69`) below pedestrian headroom (`y < 124`).
    for x in 40..=69 {
        for y in 102..124 {
            assert_eq!(kind_single(x, y, z_stoop), 0, "stoop intruded onto outer sidewalk at x={x}, y={y}");
        }
    }
    // 5. Roof height reported by `footing()` stays unchanged at the building roof.
    assert_eq!(footing(84, z_stoop).0, 197);
    // 6. On a ROAD column (`material == ASPHALT`), exterior `What::By` stoop emits zero cells at any height.
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(11, 2)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 32, module: 28, home: true, special: 0, ground_floor: 0, seed: 2, base: 100,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [80, 60], high: [200, 140], traits: BuildingTraits::default(),
    };
    let p_road = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 1.0, along: 19.2, round: 19.2, long: 80.0, looks: front_looks, side: 0, on: [80.0, 120.8] };
    let c_road = Column {
        g: 100, road_top4: None, ground: kind(ASPHALT, OWN), kerb: 0,
        what: What::By(&b, p_road, 196, false, None), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
    };
    for y in 101..132 {
        assert_eq!(kind_at(&c_road, 79, y, 121, 1), 0, "stoop must never emit over ROAD at y={y}");
    }
    assert_eq!(material(kind_single(75, 130, z_stoop)), PLASTER, "projecting entrance hood");
    assert_eq!(kind_single(75, 120, z_stoop), 0, "headroom below entrance hood");
    assert_eq!(kind_at(&c_road, 79, 130, 121, 1), 0, "keep the road clear");
    // 7. On a narrow 1.5 m sidewalk bordered by a lawn strip (x = 40..65), exterior steps stand down and interior alcove treads climb monotonically without sidewalk intrusion (`x <= 77`).
    let cls_off = 64 + (gw * gw) as usize * 2 + (tw * tw) as usize * 2;
    for j in 0..tw {
        for i in 8..13 {
            bytes[cls_off + (j * tw + i) as usize] = GRASS;
        }
    }
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    let h_in_outer = step_h(80);
    let h_in_top = step_h(83);
    assert!(h_in_outer >= 102 && h_in_top > h_in_outer && h_in_top <= 106,
        "interior alcove stoop steps should climb monotonically when sidewalk is narrow: outer={h_in_outer}, top={h_in_top}");
    for x in 60..=77 {
        for y in 102..124 {
            assert_eq!(kind_single(x, y, z_stoop), 0, "narrow-sidewalk stoop intruded onto sidewalk at x={x}, y={y}");
        }
    }
    clear();
}

#[test]
fn stepped_roofline_cornice_moulding_preserves_pitched_and_stepped_guards() {
    let mut b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(3, 1)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 5, base: 100,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    let top = 96;
    let looks_flat_cornice = 3 | 128 | ((196 & 0xffff) << 8) | (2 << 24);
    let mk_p = |along: f32, far: f32, long: f32| Probe {
        shop: None, escape_min: 0, house: Default::default(),
        inside: false, far, along, round: along, long, looks: looks_flat_cornice, side: 1, on: [along, 0.0],
    };
    // Multi-step moulding widens monotonically from frieze/brackets (dy=-2, 1.7..6.0) -> bed (dy=-1, 6.5) -> crown cap (dy=0..+1, 7.5).
    assert!(cornice_at(&b, &mk_p(15.0, 1.6, 40.0), top - 2, top, false, 1).is_some(), "frieze between brackets");
    assert!(cornice_at(&b, &mk_p(15.0, 2.0, 40.0), top - 2, top, false, 1).is_none());
    assert!(cornice_at(&b, &mk_p(10.0, 5.8, 40.0), top - 2, top, false, 1).is_some(), "cornice bracket");
    assert!(cornice_at(&b, &mk_p(10.0, 6.4, 40.0), top - 1, top, false, 1).is_some(), "bed moulding");
    assert!(cornice_at(&b, &mk_p(10.0, 6.7, 40.0), top - 1, top, false, 1).is_none());
    assert!(cornice_at(&b, &mk_p(10.0, 7.4, 40.0), top + 1, top, false, 1).is_some(), "crown cap overhang");
    assert!(cornice_at(&b, &mk_p(10.0, 7.8, 40.0), top + 1, top, false, 1).is_none());
    // Stepped/pitched roofs (`stepped == true`) and short/low fronts (`top < 44`) emit ZERO protruding cornice cells (#60).
    for dy in -4..=2 {
        assert_eq!(cornice_at(&b, &mk_p(12.5, 1.0, 40.0), top + dy, top, true, 1), None, "stepped roof guard at dy={dy}");
        assert_eq!(cornice_at(&b, &mk_p(12.5, 3.0, 40.0), 36 + dy, 36, false, 1), None, "low roof guard at dy={dy}");
    }
    // Isolated short corner stub on non-bayed building stays guarded (`long < 18.0`), while level surveyed bay facet wraps cleanly.
    assert_eq!(cornice_at(&b, &mk_p(6.0, 3.0, 12.0), top + 1, top, false, 1), None, "short non-bayed stub guarded");
    b.has_surveyed_bays = true;
    assert!(cornice_at(&b, &mk_p(6.0, 3.0, 12.0), top + 1, top, false, 1).is_some(), "level surveyed bay facet wraps cornice");
    // Uneven stepped parapet jog (`|eave - b.eave_med| > 2`) on a short edge (< 1.8 m) must NOT emit a ragged protruding cornice.
    let looks_stepped_parapet = 3 | 128 | ((208 & 0xffff) << 8) | (2 << 24);
    let p_uneven = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 3.0, along: 6.0, round: 6.0, long: 12.0, looks: looks_stepped_parapet, side: 1, on: [6.0, 0.0] };
    assert_eq!(cornice_at(&b, &p_uneven, top + 1, top, false, 1), None, "uneven parapet step must not emit ragged cornice");
}

#[test]
fn critic_defect_regressions_dark_stoops_hillside_windows_and_clean_bays() {
    // 1. Every Victorian front door seed stays high-contrast dark wood (shade 9 or grey 10..=11, never bright yellow-tan).
    for seed in 0..24u32 {
        let dk = victorian_door_kind(seed);
        assert_eq!(material(dk), WOOD);
        let ci = (dk >> 8) as u8;
        let is_dark_grey = (10..=15).contains(&ci);
        let is_dark_shade = ci >= 16 && (ci - 16) % 10 == 9;
        assert!(is_dark_grey || is_dark_shade, "seed {seed} produced light door palette ci={ci}");
    }
    // 2. Narrow 2.77 m Alamo Sq front (`Bldg 26` reproduction) centers its stoop with a ~2:1 aspect ratio
    // (depth 4..=5 cells, opening width >= 10 cells), dark wood vestibule cheeks (never exterior `b.wall`),
    // >= 50% oblique 42° door visibility, and dark door visibility at ALL LODs (`size = 1, 2, 4, 8`).
    let b26 = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(3, 1)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 31, module: 35, home: true, special: 0, ground_floor: 0, seed: 178, base: 528,
        has_surveyed_bays: true, guessed_wall: false, eave_med: 684, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    let p_narrow = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 3.0, along: 13.85, round: 13.85, long: 27.7, looks: 3 | (10 << 24), side: 11, on: [13.85, 0.0] };
    let spec = stoop_spec(&b26, &p_narrow, 156).expect("narrow residential front gets stoop");
    assert!((4.0..=5.0).contains(&spec.depth), "narrow front stoop depth {} outside 4..=5 cell range", spec.depth);
    assert_eq!(stoop_alcove(&b26, &p_narrow, 156, 14, 3.0, 1), Some(0), "L0 alcove open air");
    assert_eq!(stoop_alcove(&b26, &p_narrow, 156, 14, 3.0, 2), Some(0), "L1 alcove stays recessed open air");
    // Inner cheek wall must be dark wood wainscoting, NEVER sunlit exterior `b.wall`.
    let p_cheek = Probe { along: spec.center + spec.half_w - 0.2, round: spec.center + spec.half_w - 0.2, ..p_narrow };
    let cheek_k = stoop_alcove(&b26, &p_cheek, 156, 14, 3.0, 1).expect("alcove cheek");
    assert_ne!(cheek_k, b26.wall, "inner alcove cheek must not use exterior wall colour");
    assert_eq!(material(cheek_k), WOOD, "inner alcove cheek uses dark vestibule wood");
    // Oblique 42° ray visibility across the doorway opening: majority of rays hit the recessed dark wood door,
    // and ZERO rays hit exterior `b.wall`.
    let mut door_hits = 0usize;
    let mut wall_hits = 0usize;
    let samples = 19;
    for i in 0..samples {
        let start_u = spec.center - (spec.half_w - 0.8) + (i as f32 / (samples - 1) as f32) * 2.0 * (spec.half_w - 0.8);
        for step in 1..=14 {
            let d = step as f32 * 0.5;
            let u = start_u + d * 0.90; // tan(42 deg) ~ 0.90
            let pr = Probe { far: d, along: u, round: u, ..p_narrow };
            if let Some(k) = stoop_alcove(&b26, &pr, 156, 14, d, 1) {
                if k != 0 {
                    if k == b26.wall { wall_hits += 1; }
                    if material(k) == WOOD && d >= spec.depth - 0.2 { door_hits += 1; }
                    break;
                }
            }
        }
    }
    assert_eq!(wall_hits, 0, "oblique 42° rays into stoop must never hit exterior wall colour");
    assert!(door_hits * 2 >= samples, "oblique 42° rays should see recessed door across >=50% of opening ({door_hits}/{samples})");
    // Coarser LODs (`size = 4, 8`) must render the dark door via `front()`, never falling through to `b.wall`.
    for lod_size in [4, 8] {
        let p_lod = Probe { far: 1.0, ..p_narrow };
        let k = front(&b26, &p_lod, 14, 156, 14, 1.0, lod_size, false);
        assert_eq!(material(k), WOOD, "LOD size={lod_size} doorway must render dark wood door, not b.wall");
    }
    // 3. Hillside window whose sill sits below `over_ground < 3` must NOT carve a clipped black horizontal slit in its upper rows.
    let b_hill = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(3, 2)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 31, module: 33, home: true, special: 0, ground_floor: 0, seed: 213, base: 540,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 665, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    let p_hill = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 16.5, round: 16.5, long: 69.9, looks: 3, side: 18, on: [16.5, 0.0] };
    // Floor 1 window spans fy = 8..26; when ground climbed to base + 42, at up = 50 (fy = 19, over_ground = 8),
    // the sill sits at over_ground = 8 - (19 - 8) = -3 (< 3) -> must stay solid `b.wall`, never a clipped black slit!
    assert_eq!(front(&b_hill, &p_hill, 50, 125, 8, 1.5, 1, false), b_hill.wall, "half-buried hillside window must not carve slit");
    // 4. Synthetic bay windows at L1 (`size == 2`) render clean dark glass without chunky 20 cm white meeting rails.
    // (`seed = 213` is odd, so bay 1 centered at `(69.9 - 66.0)/2 + 33.0 + 16.5 = 51.45` carries the synthetic bay.)
    let b_hill_bay = Building { glass: Some(0.35), ..b_hill };
    let p_bay = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 2.5, along: 51.45, round: 51.45, long: 69.9, looks: 3 | (1 << 24), side: 18, on: [51.45, 0.0] };
    let rail_up = 31 + 8 + (26 - 8) / 2;
    let l1_k = synthetic_bay_at(&b_hill_bay, &p_bay, rail_up, 125, rail_up, 2).expect("L1 bay pane");
    assert_eq!(material(l1_k), GLASS, "L1 bay must stay clean dark glass rather than a chunky white rail");
}

#[test]
fn bldg26_crater_jagged_eave_spillover_and_hillside_dropout_are_healed() {
    // Reproduces Alamo Square Bldg 24/26-class defects (#868) on a sloped SF hill (ground 540 downhill -> 565 uphill):
    // - Bldg 0 (x=40..140, z=40..140, roof 684): uphill perimeter ground dropout (570 >= base+24 but < local_g+22),
    //   2.0 m interior lidar crater (650), narrow 1.0 m perimeter wall-hit cliff (652) with collapsed baked eave (652),
    //   taller-neighbor 0.5 m upward spillover blade (760) on its east edge, and sawtooth teeth along its south edge.
    // - Bldg 1 (x=180..260, z=40..120): smooth pitched gable rising 3 cells per 0.5 m (must stay smooth!).
    // - Bldg 2 (x=180..260, z=160..240): L-shaped 2-storey house (680) with a 1-storey lower wing (620) in the L-corner
    //   (must NOT be bridged by 2nd-largest-axis closing!).
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 3, 12, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    // Ground climbs from 540 at z=0 to 566 at z=130 along z for Bldg 0, flat 540 elsewhere.
    let mut gnd = vec![540i16; (gw * gw) as usize];
    for j in 0..gw {
        for i in 0..gw {
            let gz = if i < 16 { (540 + (j * 2).min(26)) as i16 } else { 540 };
            gnd[(j * gw + i) as usize] = gz;
        }
    }
    for g in gnd { bytes.extend(g.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    // Bldg 0: i=8..28 (x=40..140), j=8..28 (z=40..140), true plateau = 684.
    for j in 8..28 {
        for i in 8..28 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | YARD;
            top[k] = 684;
        }
    }
    // 1. Uphill perimeter ground-level dropout (570: >= base+24=564, but < local_g+22=586) on front west edge (i=8..10, j=16..24).
    for j in 16..24 {
        for i in 8..10 {
            top[(j * tw + i) as usize] = 570;
        }
    }
    // 2. Razor-thin 1.0 m wall-hit eave cliff (652 vs 684) on front west edge (i=8..10, j=10..16).
    for j in 10..16 {
        for i in 8..10 {
            top[(j * tw + i) as usize] = 652;
        }
    }
    // 3. Interior 2.0 m x 2.0 m downward lidar crater (650 vs 684) at i=16..20, j=16..20.
    for j in 16..20 {
        for i in 16..20 {
            top[(j * tw + i) as usize] = 650;
        }
    }
    // 4. Taller-neighbor 0.5 m upward spillover blade (760 vs 684) along east edge i=27, j=10..26.
    for j in 10..26 {
        top[(j * tw + 27) as usize] = 760;
    }
    // 5. Sawtooth tooth along south edge j=27 (alternating 664 / 684).
    for i in 12..24 {
        if i % 2 == 0 {
            top[(27 * tw + i) as usize] = 664;
        }
    }
    // Bldg 1: smooth pitched gable i=36..52 (x=180..260), j=8..24 (z=40..120), rising 3 cells per 0.5 m from west eave 620.
    for j in 8..24 {
        for i in 36..52 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | YARD;
            let dist = (i - 36).min(51 - i);
            top[k] = (620 + dist * 3) as i16;
        }
    }
    // Bldg 2: L-shaped 2-storey house i=36..52 (x=180..260), j=32..48 (z=160..240) with 620 lower wing in NE corner (i>=44, j<40).
    for j in 32..48 {
        for i in 36..52 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | YARD;
            top[k] = if i >= 44 && j < 40 { 620 } else { 680 };
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![grey(9); (tw * tw) as usize]);
    let style = 31 | (33 << 8) | (1 << 16);
    for (first, base) in [(0i32, 540i32), (4, 540), (8, 540)] {
        for v in [first, 4, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, style, base] {
            bytes.extend(v.to_le_bytes());
        }
    }
    // Bldg 0 west front carries collapsed baked eave 652; east side carries spillover baked eave 760.
    let collapsed_front = 3 | 128 | ((652 & 0xffff) << 8);
    let spillover_east = 1 | 128 | ((760 & 0xffff) << 8);
    for [x, z, l] in [
        // Bldg 0
        [40i32, 140, collapsed_front], [40, 40, 1], [140, 40, spillover_east], [140, 140, 4 | 1],
        // Bldg 1 (pitched gable, street eave 620 on west)
        [180, 120, 3 | 128 | ((620 & 0xffff) << 8)], [180, 40, 1], [260, 40, 1], [260, 120, 4 | 1],
        // Bldg 2 (L-shaped 2-storey over 1-storey corner wing)
        [180, 240, 3], [180, 160, 1], [260, 160, 1], [260, 240, 4 | 1],
    ] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    // Bldg 0 checks: all 5 defect classes healed to ~684!
    assert!(footing(43, 102).0 > 680, "uphill perimeter ground dropout must heal to plateau, got {}", footing(43, 102).0 - 1);
    assert!(footing(43, 62).0 > 680, "collapsed perimeter wall-hit cliff & baked eave must heal to plateau, got {}", footing(43, 62).0 - 1);
    assert!(footing(92, 92).0 > 680, "2.0 m interior roof crater must heal via bounded closing, got {}", footing(92, 92).0 - 1);
    assert!(footing(137, 92).0 - 1 <= 688, "0.5 m taller-neighbor spillover blade must clamp to plateau, got {}", footing(137, 92).0 - 1);
    assert!(footing(82, 137).0 > 680, "south parapet sawtooth tooth must flatten to plateau, got {}", footing(82, 137).0 - 1);

    // Bldg 1 check: smooth pitched gable retains monotonic slope (leastRise >= 12, highestStep <= 4).
    let r0 = footing(183, 80).0 - 1;
    let r1 = footing(213, 80).0 - 1;
    assert!(r1 - r0 >= 12, "pitched gable lost rise: {r0} -> {r1}");
    let mut max_step = 0;
    for x in 183..213 {
        max_step = max_step.max((footing(x + 1, 80).0 - footing(x, 80).0).abs());
    }
    assert!(max_step <= 4, "pitched gable acquired vertical step {max_step}");

    // Bldg 2 check: L-shaped lower 1-storey wing in NE corner stays at 620 (not bridged to 680!).
    assert!(footing(232, 182).0 - 1 <= 626, "L-corner lower wing must stay at 620, got {}", footing(232, 182).0 - 1);
    assert!(footing(202, 212).0 > 676, "L-shaped main 2-storey roof stays at 680, got {}", footing(202, 212).0 - 1);
    clear();
}

#[test]
fn angled_wall_roof_raster_never_samples_outside_street_dropouts() {
    // 45-degree rotated tall FiDi tower (roof = 1800) surrounded by street ground (40):
    // 10 cm perimeter cells inside the 45-degree polygon whose 50 cm `tstep` center lies just outside
    // must never plunge to `g + 22 = 62`.
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    bytes.extend(vec![40i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    let mut top = vec![40i16; (tw * tw) as usize]; // outside street lidar return = 40
    let mut cls = vec![ROAD; (tw * tw) as usize];
    // Diamond polygon centered at (160, 160), half-diagonal 60: |x - 160| + |z - 160| <= 60.
    for j in 0..tw {
        for i in 0..tw {
            let cx = i * tstep + 2;
            let cz = j * tstep + 2;
            if (cx - 160).abs() + (cz - 160).abs() <= 60 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                top[k] = 1800;
            }
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![grey(9); (tw * tw) as usize]);
    let style = 35 | (32 << 8);
    for v in [0i32, 4, kind(CONCRETE, grey(6)) as i32, kind(PLASTER, WHITE) as i32, style, 40] {
        bytes.extend(v.to_le_bytes());
    }
    for [x, z, l] in [[160i32, 100, 1], [220, 160, 1], [160, 220, 1], [100, 160, 4 | 1]] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    // Sweep every 10 cm cell strictly inside the 45-degree NE edge (`x - z = 59 < 60`, including cells whose
    // 50 cm `tstep` grid center `(cx, cz)` falls outside the diamond at `cx - cz >= 60`).
    for step in 2..56 {
        let x = 159 + step;
        let z = 100 + step;
        let h = footing(x, z).0 - 1;
        assert!(h >= 1790, "45-deg edge cell ({x},{z}) plunged to {h} instead of ~1800");
    }
    clear();
}

#[test]
fn dipping_unsurveyed_roof_does_not_slice_partial_top_windows() {
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(3, 1)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 7, base: 100,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 196, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    // Unsurveyed dipping roof (`looks & 128 == 0`) dipping to `top = 82` (only 18 cells into Floor 2 = 64..96 -> max_fy = 14 < foot+8=16):
    // must NOT force-shift the sill down to carve a half-sliced partial window right under the dipping roof.
    let p_unsurveyed = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 15.0, round: 15.0, long: 60.0, looks: 3, side: 0, on: [15.0, 0.0] };
    let wb_dip = bay_window_layout(&b, &p_unsurveyed, 72, 82, 72).expect("bay layout");
    assert!(!wb_dip.has_opening, "unsurveyed dipping roof must not carve a squashed half-storey window");
    for up in 64..82 {
        let k = front(&b, &p_unsurveyed, up, 82, up, 1.5, 1, false);
        assert_ne!(material(k), GLASS, "no sliced glass under unsurveyed dipping roof at up={up}");
    }
    // Surveyed flat 2-storey eave slightly under `2 * storey` (`looks & 128 != 0`, `top = 60` -> max_fy = 24 >= foot+10) keeps full windows.
    let p_surveyed = Probe { looks: 3 | 128 | ((160 & 0xffff) << 8), ..p_unsurveyed };
    let wb_ok = bay_window_layout(&b, &p_surveyed, 44, 60, 44).expect("surveyed bay layout");
    assert!(wb_ok.has_opening, "surveyed flat 2-storey house keeps its 2nd-floor windows");
}

#[test]
fn steep_bare_yard_lots_render_as_vegetated_hillside_while_flat_yards_stay_concrete() {
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    // x < 100: flat (100); x = 100..200: 40% hillside (rises 4 cells per 10 cells); x >= 220: 140% cliff (rises 14 cells per 10 cells).
    let mut gnd = vec![100i16; (gw * gw) as usize];
    for j in 0..gw {
        for i in 0..gw {
            gnd[(j * gw + i) as usize] = if i < 10 {
                100
            } else if i <= 20 {
                (100 + (i - 10) * 4) as i16
            } else {
                (140 + (i - 20) * 14) as i16
            };
        }
    }
    for g in gnd { bytes.extend(g.to_le_bytes()); }
    bytes.extend(vec![NONE; (tw * tw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    let mut cls = vec![YARD; (tw * tw) as usize];
    // Make z >= 200 (j >= 40) PAVEMENT to prove steep sidewalks stay CONCRETE.
    for j in 40..tw {
        for i in 0..tw {
            cls[(j * tw + i) as usize] = PAVEMENT;
        }
    }
    bytes.extend(&cls);
    bytes.extend(vec![grey(6); (tw * tw) as usize]);
    clear();
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    // Flat YARD stays CONCRETE and paved.
    assert_eq!(material(top(50, 100)), CONCRETE, "flat yard stays concrete");
    assert!(footing(50, 100).1, "flat yard stays paved");
    // Steep 40% YARD hillside renders as vegetated GRASS and unpaved.
    assert_eq!(material(top(150, 100)), GRASS, "steep 40% bare yard lot must render as vegetated hillside grass");
    assert!(!footing(150, 100).1, "steep hillside grass is unpaved");
    // Sheer 140% YARD cliff renders as natural ROCK (not concrete rubble).
    assert_eq!(material(top(260, 100)), ROCK, "sheer >110% cliff renders as natural rock");
    // Steep 40% PAVEMENT sidewalk stays CONCRETE.
    assert_eq!(material(top(150, 240)), CONCRETE, "steep sidewalk must remain concrete");
    clear();
}

#[test]
fn rooftop_penthouse_on_rotated_roof_is_not_eroded_into_pyramid() {
    // Reproduces Pair 4 (206_274 1188 Mission St, #868):
    // - A flat commercial roof at y=800 with a 45-degree rotated 3m x 3m vertical rooftop penthouse at y=818
    //   must keep crisp vertical penthouse walls/corners (>= 816) instead of being shaved into a stepped pyramid.
    // - An isolated 1-cell lidar antenna spike at y=860 must still be stripped down to ~800.
    // - A 2.2 m low courtyard/garage deck at y=175 over ground y=155 (base=150) must stay ~175, not jump to 800.
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(155i16.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![YARD; (tw * tw) as usize];
    // Building x=20..300 (i=4..60), z=20..300 (j=4..60)
    for j in 4..60 {
        for i in 4..60 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | YARD;
            // Low 2.2 m plaza/deck in SW corner (i=4..20, j=40..60)
            if i < 20 && j >= 40 {
                top[k] = 175;
                continue;
            }
            // 45-degree rotated 3 m x 3 m penthouse centered at (i=32, j=28): |u|<=3 && |v|<=3 in rotated coords
            let (di, dj) = (i - 32, j - 28);
            let in_penthouse = (di + dj).abs() <= 4 && (di - dj).abs() <= 4;
            top[k] = if in_penthouse { 818 } else { 800 };
        }
    }
    // Isolated 1-cell lidar spike at (i=48, j=20)
    top[(20 * tw + 48) as usize] = 860;
    // Compact 2x2 (1m x 1m) +1.2 m HVAC box at (i=44..=45, j=40..=41) (reproduces 206_274 small HVAC units)
    for j in 40..=41 {
        for i in 44..=45 {
            top[(j * tw + i) as usize] = 812;
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![grey(9); (tw * tw) as usize]);
    let style = 35 | (33 << 8);
    for v in [0i32, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, WHITE) as i32, style, 150] {
        bytes.extend(v.to_le_bytes());
    }
    for [x, z, l] in [[20i32, 300, 3], [20, 20, 1], [300, 20, 1], [300, 300, 4 | 1]] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }
    let pack = read(&bytes).expect("valid pack");
    let roof_at = |i: i32, j: i32| pack.top[(j * tw + i) as usize];
    // Every cell of the 45-degree rotated penthouse (including diagonal walls and corners) must stay >= 816!
    for j in 24i32..=32 {
        for i in 28i32..=36 {
            let (di, dj) = (i - 32, j - 28);
            if (di + dj).abs() <= 4 && (di - dj).abs() <= 4 {
                assert!(
                    roof_at(i, j) >= 816,
                    "45-degree penthouse cell ({i},{j}) eroded to {} instead of staying ~818",
                    roof_at(i, j)
                );
            }
        }
    }
    // 1-cell lidar antenna spike must still be removed.
    assert!(roof_at(48, 20) <= 804, "1-cell antenna spike at (48,20) remained {}", roof_at(48, 20));
    // Compact 2x2 (1m x 1m) +1.2 m HVAC box must not erode down to the 800 roof.
    for j in 40..=41 {
        for i in 44..=45 {
            assert!(roof_at(i, j) >= 811, "2x2 HVAC box cell ({i},{j}) eroded to {}", roof_at(i, j));
        }
    }
    // Genuine 2.2 m low deck (175 over ground 155) must not be falsely promoted to 800.
    assert_eq!(roof_at(12, 50), 175, "2.2 m low deck must not be treated as a ground dropout");
}

#[test]
fn street_corner_party_wall_smear_bite_is_healed_while_lower_wing_stays_crisp() {
    // Reproduces Pair 3 right-side building (202_276 bldg=44, 174-180 Haight St, #868):
    // Merged two-wing footprint: west wing (x=40..140, i=8..28) at y=518, east wing (x=140..240, i=28..48) at y=486.
    // Right behind the south street edge (z=200, j=39) at the wing boundary (i=24..27, j=34..39), lidar smearing
    // chews a 2.0 m x 2.5 m triangular corner bite down to 502..513, plus a 10 cm non-open micro-jog with stale eave 487.
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 6, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(380i16.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    for j in 10..40 {
        for i in 8..48 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | YARD;
            if i < 28 {
                // West 4-storey wing at 518, with a 2.0 m x 2.5 m smeared corner bite at i=24..28, j=34..40
                if i >= 24 && j >= 34 {
                    top[k] = (515 - (j - 34) * 2 - (i - 24)).max(502) as i16;
                } else {
                    top[k] = 518;
                }
            } else {
                // East 3-storey wing cleanly at 486
                top[k] = 486;
            }
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![grey(9); (tw * tw) as usize]);
    let style = 31 | (33 << 8) | (1 << 16);
    for v in [0i32, 6, kind(PLASTER, WHITE) as i32, kind(PLASTER, WHITE) as i32, style, 380] {
        bytes.extend(v.to_le_bytes());
    }
    let e486 = 3 | 128 | ((486 & 0xffff) << 8);
    let e487_jog = 128 | ((487 & 0xffff) << 8); // non-open 10 cm step jog with stale 487 eave
    let e518_street = 3 | 128 | ((518 & 0xffff) << 8);
    // Outer ring CCW/CW with street south wall split into east wing (240->140), 10 cm jog (140,201 -> 140,200), west wing (140->40)
    for [x, z, l] in [
        [240i32, 201, e486],
        [140, 201, e487_jog],
        [140, 200, e518_street],
        [40, 200, 1],
        [40, 50, 1],
        [240, 50, 4 | 1],
    ] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }
    let pack = read(&bytes).expect("valid pack");
    // Corner bite cells behind the 518 street edge must be healed up to ~518!
    for j in 35..40 {
        for i in 24..28 {
            let h = pack.top[(j * tw + i) as usize];
            assert!(h >= 516, "street-corner bite at ({i},{j}) remained {h} instead of healing to 518");
        }
    }
    // Stale lower eave on the 10 cm non-open jog (v[1]) must be cleared.
    assert_eq!(pack.verts[1][2] & 128, 0, "stale 10 cm non-open micro-jog eave must be cleared");
    // East lower wing (486) must stay completely untouched!
    assert_eq!(pack.top[(37 * tw + 35) as usize], 486, "adjacent lower 486 wing must stay untouched");
}

#[test]
fn residential_cornices_have_dentils_and_windows_have_3d_interiors() {
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, colour(14, 1)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 34, module: 32, home: true, special: 0, ground_floor: 0, seed: 42, base: 500,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 600, low: [0, 0], high: [100, 100], traits: BuildingTraits::default(),
    };
    // Low residential corniced front (top in 44..50) produces alternating dentil teeth & contrasting frieze accent.
    let flat_eave = 128 | ((600i16 as u16 as i32) << 8);
    let p_tooth = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 1.8, along: 10.0, round: 10.0, long: 60.0, looks: 3 | flat_eave | (2 << 24), side: 1, on: [10.0, 0.0] };
    let p_gap = Probe { along: 11.0, round: 11.0, ..p_tooth };
    let p_frieze = Probe { far: 0.6, along: 10.0, round: 10.0, ..p_tooth };
    assert_eq!(cornice_at(&b, &p_tooth, 47, 48, false, 1), Some(b.trim), "cornice dentil tooth at dy=-1");
    assert_eq!(cornice_at(&b, &p_gap, 47, 48, false, 1), None, "cornice dentil gap at dy=-1");
    let frieze_k = cornice_at(&b, &p_frieze, 45, 48, false, 1).expect("cornice frieze at dy=-3");
    assert_ne!(frieze_k, b.wall);
    assert_ne!(frieze_k, b.trim);

    // Residential windows carry varied 3D interior curtains/shutters behind glass rather than uniform dead black.
    let dark = kind(PLASTER, grey(13));
    let mut non_dark = 0usize;
    for seed in 0..12u32 {
        let bs = Building { seed, ..b };
        let p_in = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 2.5, along: 25.0, round: 25.0, long: 60.0, looks: 3, side: 1, on: [25.0, 0.0] };
        let k = front(&bs, &p_in, 54, 100, 54, 2.5, 1, false);
        if k != dark && k != bs.wall {
            non_dark += 1;
        }
    }
    assert!(non_dark > 0, "residential windows must expose 3D interior curtains/shutters behind glass");
}

#[test]
fn broadleaf_trees_stay_grounded_at_l0_and_l1_and_never_float_at_landmark_edges() {
    // Synthetic pack: a sidewalk tree at (100, 100) whose exact trunk cell lacks CANOPY (offset crown at 105..120),
    // plus a second tree at (180, 100) whose trunk falls inside a landmark's owned volume while its crown spills out.
    let mut p = Pack {
        cooked: false,
        gstep: 10, gw: 32, gx0: 0, gz0: 0,
        ground: vec![100; 32 * 32],
        tstep: 5, tw: 64, tx0: 0, tz0: 0,
        top: vec![NONE; 64 * 64],
        class: vec![PAVEMENT; 64 * 64],
        tint: vec![colour(7, 5); 64 * 64],
        under_leaf_road: Vec::new(),
        walls: Vec::new(),
        generated: false,
        buildings: Vec::new(),
        verts: Vec::new(),
        edge_len: Vec::new(), segments: Vec::new(),
        trunks: vec![[100, 100, 155, 1 | (20 << 8)]],
        near: PatchIndex::default(),
        stems: PatchIndex::default(),
        fixtures: Vec::new(),
        fixtures_near: PatchIndex::default(),
        skybridges: Vec::new(),
        walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(), returns: Default::default(),
        restored_sidewalk: Vec::new(), walk_edits: Vec::new(), lot_edits: Default::default(),
        pw: 1, lows: vec![100], highs: vec![200], bw: 1,
        roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
    };
    // Crown sits slightly offset from trunk (105..120, 95..115), leaving (100, 100) without CANOPY.
    for j in 19..=23usize {
        for i in 21..=24usize {
            p.class[j * 64 + i] = PAVEMENT | CANOPY;
            p.top[j * 64 + i] = 155;
        }
    }
    p.stems = PatchIndex::build(1, |push| push(0, 0));
    // Clear thread-local heroes so tree #1 is unobstructed.
    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    // At both size=1 (10 cm) and size=2 (20 cm), the trunk at (100, 100) MUST emit a grounded WOOD stem!
    for size in [1, 2] {
        let tw = p.tree_what(&[None, None], 100, 100, 100, size, PAVEMENT, colour(7, 5));
        match tw {
            Some(TreeWhat::Crown { trunk: Some([_, top_y]), .. }) => {
                assert!(top_y >= 120, "size={size}: trunk stem must rise into crown (got {top_y})");
            }
            _ => panic!("size={size}: broadleaf trunk missing when canopy is offset"),
        }
    }
    // Now place a streamed landmark whose owned box covers (100, 100) (u=0, w=5..10), while the crown extends outside.
    let owns_all = landmarks::OwnsCell { mode: landmarks::OWNS_ALL, a_dm: 0, b_dm: 0 }.pack();
    let owned_pack = landmarks::LandmarkPack {
        id: 9003,
        flags: 0,
        reach: [-25.0, 25.0, 0.0, 25.0, -25.0, 25.0],
        night: [0.0; 12],
        volumes: Vec::new(),
        owns_grid: Some(landmarks::Grid2D {
            u0_dm: -100,
            w0_dm: -100,
            step_dm: 10,
            nu: 20,
            nw: 21, // w in [-10.0, +11.0)
            data: vec![owns_all; 20 * 21],
        }),
        surface_grid: None,
        tread_grid: None,
        mask_grid: None,
        decks: Vec::new(),
        shapes: None, house: None,
    };
    assert_eq!(landmarks::load(&owned_pack.encode_lnd1()), 1);
    let _ = hero(9003, 100, 50, 100, 0);
    // At (100, 50) with turn=0, u=(x-100)*0.1=0, w=(z-50)*0.1=+5.0 -> inside owns!
    // Crown at (100, 175) -> w = +12.5 (outside owns!) must be suppressed because trunk is inside owns.
    p.trunks = vec![[100, 150, 155, 1 | (25 << 8)]]; // w = +10.0 (owned!)
    for j in 32..=36usize {
        for i in 18..=22usize {
            p.class[j * 64 + i] = PAVEMENT | CANOPY;
            p.top[j * 64 + i] = 155;
        }
    }
    // Sample at (100, 175) -> w = +12.5 (outside landmark), linked to erased trunk at w = +10.0:
    let orphan = p.tree_what(&[None, None], 100, 175, 100, 1, PAVEMENT | CANOPY, colour(7, 5));
    assert!(orphan.is_none(), "crown from landmark-erased trunk must not float outside landmark edge");
    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    landmarks::drop_pack(9003);
}

#[test]
fn clean_ground_heals_road_and_plaza_sinkholes_but_keeps_hills_and_tunnels() {
    let gw = 40i32;
    let tw = 80i32;
    let mut p = Pack {
        cooked: false,
        gstep: 10, gw, gx0: 0, gz0: 0,
        ground: vec![100; (gw * gw) as usize],
        tstep: 5, tw, tx0: 0, tz0: 0,
        top: vec![NONE; (tw * tw) as usize],
        class: vec![PAVEMENT; (tw * tw) as usize],
        tint: vec![grey(5); (tw * tw) as usize],
        under_leaf_road: Vec::new(), walls: Vec::new(), generated: false, buildings: Vec::new(),
        verts: Vec::new(), edge_len: Vec::new(), segments: Vec::new(), trunks: Vec::new(),
        near: PatchIndex::default(), stems: PatchIndex::default(),
        fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
        walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(), returns: Default::default(),
        skybridges: Vec::new(), restored_sidewalk: Vec::new(), walk_edits: Vec::new(), lot_edits: Default::default(), pw: 1, lows: vec![10], highs: vec![200], bw: 1,
        roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
    };
    // 1. Enclosed 8x8 m road crater (like 5th St Powell BART sinkhole: 100 -> 14 -> 100) + narrow sidewalk trench.
    for j in 0..tw {
        for i in 0..tw {
            if (6..=16).contains(&(i / 2)) && (6..=16).contains(&(j / 2)) {
                p.class[(j * tw + i) as usize] = ROAD;
            }
        }
    }
    for gj in 9..=13 {
        for gi in 9..=13 {
            p.ground[(gj * gw + gi) as usize] = 14;
        }
    }
    // Narrow 1 m sidewalk trench (100 -> 90 -> 100) at gj=5, gi=18..22
    for gi in 18..=22 {
        p.ground[(5 * gw + gi) as usize] = 90;
    }
    // 2. Open linear underpass/tunnel trench along x (gi=0..40 at gj=28..31) — open along x, must NOT be filled!
    for gj in 28..=31 {
        for gi in 0..gw {
            p.ground[(gj * gw + gi) as usize] = 40;
            p.class[(gj * 2 * tw + gi * 2) as usize] = ROAD;
        }
    }
    clean_ground(&mut p);
    assert!(p.ground[(11 * gw + 11) as usize] >= 96, "road sinkhole must heal (got {})", p.ground[(11 * gw + 11) as usize]);
    assert!(p.ground[(5 * gw + 20) as usize] >= 98, "narrow sidewalk trench must heal (got {})", p.ground[(5 * gw + 20) as usize]);
    assert_eq!(p.ground[(30 * gw + 20) as usize], 40, "open linear road underpass must stay open");
}

#[test]
fn level_street_mounds_flattens_compact_lumps_without_potholes_and_preserves_sf_terrain() {
    let make_pack = |gw: i32, base: i16| -> Pack {
        let tw = gw * 2;
        Pack {
            cooked: false,
            gstep: 10, gw, gx0: 0, gz0: 0,
            ground: vec![base; (gw * gw) as usize],
            tstep: 5, tw, tx0: 0, tz0: 0,
            top: vec![NONE; (tw * tw) as usize],
            class: vec![ROAD; (tw * tw) as usize],
            tint: vec![grey(9); (tw * tw) as usize],
            under_leaf_road: Vec::new(), walls: Vec::new(), generated: false, buildings: Vec::new(),
            verts: Vec::new(), edge_len: Vec::new(), segments: Vec::new(), trunks: Vec::new(),
            near: PatchIndex::default(), stems: PatchIndex::default(),
            fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
            walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(), returns: Default::default(),
            skybridges: Vec::new(), restored_sidewalk: Vec::new(), walk_edits: Vec::new(), lot_edits: Default::default(), pw: 1, lows: vec![10], highs: vec![200], bw: 1,
            roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
        }
    };

    // 1. Modelled on 172_276 (48th Ave): 1.5 m isolated lump on a 3% sloped road -> smoothly flattened, zero potholes, zero rim step.
    let mut p1 = make_pack(40, 200);
    for gj in 0..40 {
        for gi in 0..40 {
            p1.ground[(gj * 40 + gi) as usize] = 200 + (gi / 3) as i16;
        }
    }
    let expected_peak = p1.ground[(20 * 40 + 20) as usize];
    for gj in 17..=23i32 {
        for gi in 17..=23i32 {
            let r2 = ((gi - 20) as f32 / 2.2).powi(2) + ((gj - 20) as f32 / 2.0).powi(2);
            p1.ground[(gj * 40 + gi) as usize] += (15.0 * (-r2).exp()).round() as i16;
        }
    }
    let before1 = p1.ground.clone();
    level_street_mounds(&mut p1);
    let peak_after = p1.ground[(20 * 40 + 20) as usize];
    assert!(peak_after <= expected_peak + 2, "172_276 road lump should flatten (got {peak_after}, expected ~{expected_peak})");
    assert!(peak_after >= expected_peak - 1, "harmonic solver must not dig a pothole (got {peak_after}, expected ~{expected_peak})");
    assert!(p1.ground.iter().zip(before1.iter()).all(|(&a, &b)| a <= b), "must never raise ground");
    // No rim crater: check every cell in the mound box has adjacent 1 m step <= 3 cells.
    for gj in 16..=24usize {
        for gi in 16..=24usize {
            let v = p1.ground[gj * 40 + gi] as i32;
            let vx = p1.ground[gj * 40 + gi + 1] as i32;
            let vz = p1.ground[(gj + 1) * 40 + gi] as i32;
            assert!((v - vx).abs() <= 3 && (v - vz).abs() <= 3, "no hard rim step at ({gi},{gj})");
        }
    }

    // 2. Modelled on 174_272 (sharp 6 m wedge next to sloped road): bounded by harmonic minimum principle (no 2 m pothole).
    let mut p2 = make_pack(40, 910);
    for gj in 18..=22i32 {
        for gi in 19..=21i32 {
            p2.ground[(gj * 40 + gi) as usize] = 970;
        }
    }
    level_street_mounds(&mut p2);
    assert!(p2.ground[(20 * 40 + 20) as usize] <= 914, "174_272 sharp road wedge should flatten (got {})", p2.ground[(20 * 40 + 20) as usize]);
    assert!(p2.ground.iter().all(|&v| v >= 910), "maximum principle: zero cells below surrounding 910 road");

    // 3. Modelled on 196_286 / 212_296 (split-level parallel hillside roads with 6 m retaining wall): 100% untouched.
    let mut p3 = make_pack(40, 300);
    for gj in 0..40 {
        for gi in 0..40 {
            p3.ground[(gj * 40 + gi) as usize] = if gi < 18 { 360 } else if gi < 21 { 360 - (gi - 17) as i16 * 15 } else { 300 };
        }
    }
    let before3 = p3.ground.clone();
    level_street_mounds(&mut p3);
    assert_eq!(p3.ground, before3, "split-level hillside roads and retaining wall must stay untouched");

    // 4. Modelled on 216_283 (smooth convex hill crest): 100% untouched.
    let mut p4 = make_pack(40, 200);
    for gj in 0..40 {
        for gi in 0..40 {
            let u = (gi as f32 - 20.0) / 10.0;
            p4.ground[(gj * 40 + gi) as usize] = 200 + (40.0 / (1.0 + u * u)).round() as i16;
        }
    }
    let before4 = p4.ground.clone();
    level_street_mounds(&mut p4);
    assert_eq!(p4.ground, before4, "convex hill crest must stay untouched");

    // 5. Surveyed STEPS and one-sided hillside banks: 100% untouched; leafy sidewalk tree lump flattened & restored to PAVEMENT.
    let mut p5 = make_pack(40, 200);
    p5.class.fill(PAVEMENT);
    // Surveyed STEPS spike at (10, 10)
    for gj in 8..=12usize {
        for gi in 8..=12usize {
            p5.ground[gj * 40 + gi] = 218;
            for dj in 0..2 { for di in 0..2 { p5.class[(gj * 2 + dj) * 80 + (gi * 2 + di)] = PAVEMENT | STEPS; } }
        }
    }
    // Leafy sidewalk lump at (26, 26)
    for gj in 25..=27usize {
        for gi in 25..=27usize {
            p5.ground[gj * 40 + gi] = 214;
            for dj in 0..2 { for di in 0..2 { p5.class[(gj * 2 + dj) * 80 + (gi * 2 + di)] = GRASS_HERE | CANOPY; } }
        }
    }
    level_street_mounds(&mut p5);
    assert_eq!(p5.ground[10 * 40 + 10], 218, "surveyed STEPS must stay untouched");
    assert!(p5.ground[26 * 40 + 26] <= 202, "leafy sidewalk mound must flatten (got {})", p5.ground[26 * 40 + 26]);
    assert_eq!(p5.class[52 * 80 + 52] & 7, PAVEMENT, "flattened leafy sidewalk mound restores PAVEMENT class");

    // 6. Modelled on 186_292: normal asphalt (810) between isolated 1-cell lidar potholes (805-806) must stay untouched.
    let mut p6 = make_pack(40, 811);
    p6.ground[20 * 40 + 20] = 810;
    p6.ground[19 * 40 + 21] = 805;
    p6.ground[20 * 40 + 19] = 806;
    p6.ground[20 * 40 + 21] = 806;
    p6.ground[21 * 40 + 20] = 806;
    let before6 = p6.ground.clone();
    level_street_mounds(&mut p6);
    assert_eq!(p6.ground, before6, "1-cell potholes must never anchor a cut on normal asphalt");

    // 7. Modelled on 187_265: one-sided convex hilltop corner (steep 35% climb on W, flat plateau on E/S) must stay untouched.
    let mut p7 = make_pack(40, 431);
    for gj in 0..40i32 {
        for gi in 0..40i32 {
            let d = (gi - 20) + (gj - 20) / 2;
            let h = if d < 0 { 433 + d * 3 } else if d == 0 { 434 } else { 431 };
            p7.ground[(gj * 40 + gi) as usize] = h as i16;
        }
    }
    let before7 = p7.ground.clone();
    level_street_mounds(&mut p7);
    assert_eq!(p7.ground, before7, "one-sided convex hilltop corner must stay untouched");

    // 8. Modelled on 216_283: elevated ramp embankment with >= 200%/m paved side slopes must stay untouched.
    let mut p8 = make_pack(40, 140);
    for gj in 0..40i32 {
        for gi in 0..40i32 {
            let dx = (gi - 20).abs();
            let h = if dx <= 3 { 225 - dx * 2 } else if dx <= 6 { 219 - (dx - 3) * 24 } else { 140 };
            p8.ground[(gj * 40 + gi) as usize] = h as i16;
        }
    }
    let before8 = p8.ground.clone();
    level_street_mounds(&mut p8);
    assert_eq!(p8.ground, before8, "elevated ramp embankment must stay untouched");

    // 9. Modelled on 172_275 (48th Ave): 1.4 m lump on a 30% SF hill street flush against a building wall 1 m east.
    let mut p9 = make_pack(40, 200);
    for gj in 0..40i32 {
        for gi in 0..40i32 {
            let base = 280 - gj * 3;
            p9.ground[(gj * 40 + gi) as usize] = base as i16;
            if gi >= 23 {
                for dj in 0..2 {
                    for di in 0..2 {
                        let tk = ((gj * 2 + dj) * 80 + (gi * 2 + di)) as usize;
                        p9.class[tk] = PAVEMENT;
                        p9.top[tk] = (base + 60) as i16; // house wall / roof
                    }
                }
            } else if gi == 22 {
                for dj in 0..2 {
                    for di in 0..2 {
                        p9.class[((gj * 2 + dj) * 80 + (gi * 2 + di)) as usize] = PAVEMENT;
                    }
                }
            }
        }
    }
    let expected9 = p9.ground[20 * 40 + 20];
    for gj in 17..=23i32 {
        for gi in 18..=22i32 {
            let r2 = ((gi - 20) as f32 / 1.8).powi(2) + ((gj - 20) as f32 / 2.2).powi(2);
            p9.ground[(gj * 40 + gi) as usize] += (14.0 * (-r2).exp()).round() as i16;
        }
    }
    level_street_mounds(&mut p9);
    assert!(
        p9.ground[20 * 40 + 20] <= expected9 + 4,
        "30% hill street lump against building wall must flatten (got {}, expected ~{expected9})",
        p9.ground[20 * 40 + 20],
    );
    assert!(
        p9.ground[20 * 40 + 20] >= expected9 - 1,
        "30% hill street lump repair must not dig a pothole (got {}, expected ~{expected9})",
        p9.ground[20 * 40 + 20],
    );

    // 10. Both diagonal chords see a high point. Its four edge
    // neighbours are planted, so there is no street boundary to fit.
    let mut p10 = make_pack(20, 200);
    p10.ground[10 * 20 + 10] = 214;
    p10.class[20 * 40 + 20] = PAVEMENT;
    for (x, z) in [(9, 10), (11, 10), (10, 9), (10, 11)] {
        p10.class[2 * z * 40 + 2 * x] = GRASS_HERE;
    }
    let before = p10.ground.clone();
    level_street_mounds(&mut p10);
    assert_eq!(p10.ground, before, "an isolated paving sample has no surrounding street grade");
}

#[test]
fn level_street_mounds_cook_and_raw_respect_bridge_guard() {
    let (gw, tw, gstep, tstep) = (65i32, 128i32, 10i32, 5i32);
    let mut ground = vec![200i16; (gw * gw) as usize];
    // Two identical compact 1.4 m Gaussian road mounds:
    // (20, 20) sits 5 m from a surveyed bridge deck end (x=80..150, z=200 -> guarded abutment);
    // (50, 50) sits > 30 m away (unguarded control mound).
    for &(cx, cz) in &[(20i32, 20i32), (50i32, 50i32)] {
        for gj in (cz - 3)..=(cz + 3) {
            for gi in (cx - 3)..=(cx + 3) {
                let r2 = ((gi - cx) as f32 / 2.0).powi(2) + ((gj - cz) as f32 / 2.0).powi(2);
                ground[(gj * gw + gi) as usize] += (14.0 * (-r2).exp()).round() as i16;
            }
        }
    }
    let mut raw = Vec::new();
    for w in [MAGIC_BAY1 as i32, 0, 0, 640, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
        raw.extend_from_slice(&w.to_le_bytes());
    }
    for g in &ground {
        raw.extend_from_slice(&g.to_le_bytes());
    }
    for _ in 0..(tw * tw) {
        raw.extend_from_slice(&NONE.to_le_bytes());
    }
    raw.extend(vec![ROAD; (tw * tw) as usize]);
    raw.extend(vec![8u8; (tw * tw) as usize]);

    // Install a 1-span bridge deck along x=[80..150], z=200 at y=280.
    let mut br = Vec::new();
    let flags: u16 = bridges::FLAG_MOTORWAY | (3 << 6) | (3 << 9);
    for w in [0x4744_5242i32, 1, 1, 2, 0] { br.extend_from_slice(&w.to_le_bytes()); }
    br.extend_from_slice(&flags.to_le_bytes());
    br.push(14);
    br.push(0);
    br.extend_from_slice(&2u16.to_le_bytes());
    br.extend_from_slice(&0u16.to_le_bytes());
    for w in [80i32, 200, 1120] { br.extend_from_slice(&w.to_le_bytes()); }
    br.extend_from_slice(&[40u8, 40, 0, 0]);
    for w in [70i16, 0, 0] { br.extend_from_slice(&w.to_le_bytes()); }
    br.extend_from_slice(&[40u8, 40, 0, 0]);

    clear();
    // 0. Missing or invalid bridge survey must disable load-time repair cleanly (both cooked and raw paths)
    // so fine tiles still load without risking unguarded bridge abutments (#1115).
    unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), room(raw.len()), raw.len()) };
    let cooked_no_br_len = cook(false);
    assert!(cooked_no_br_len > 0);
    let cooked_no_br = unsafe { std::slice::from_raw_parts(cooked_ptr(), cooked_no_br_len as usize).to_vec() };
    let p_cooked_no_br = read(&cooked_no_br).expect("cooked BAYC read without bridges");
    assert_eq!(p_cooked_no_br.ground[(20 * gw + 20) as usize], 214, "cooked path without bridges must skip repair");
    assert_eq!(p_cooked_no_br.ground[(50 * gw + 50) as usize], 214, "cooked path without bridges must skip repair");
    let p_raw_no_br = read_bay1(&raw, false).expect("raw BAY1 read without bridges");
    assert_eq!(p_raw_no_br.ground[(20 * gw + 20) as usize], 214, "raw path without bridges must skip repair");
    assert_eq!(p_raw_no_br.ground[(50 * gw + 50) as usize], 214, "raw path without bridges must skip repair");

    let truncated = &br[..8];
    unsafe { std::ptr::copy_nonoverlapping(truncated.as_ptr(), room(truncated.len()), truncated.len()) };
    assert_eq!(bridges(), -1, "truncated bridge survey must fail cleanly");
    let p_raw_bad_br = read_bay1(&raw, false).expect("raw BAY1 read after invalid bridges");
    assert_eq!(p_raw_bad_br.ground[(50 * gw + 50) as usize], 214, "invalid bridges must leave repair disabled");

    unsafe { std::ptr::copy_nonoverlapping(br.as_ptr(), room(br.len()), br.len()) };
    assert_eq!(bridges(), 1);

    // 1. Cooked BAYC path (mirrors bay-cook.ts once bridges.bin is installed).
    unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), room(raw.len()), raw.len()) };
    let cooked_len = cook(false);
    assert!(cooked_len > 0);
    let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), cooked_len as usize).to_vec() };
    let p_cooked = read(&cooked).expect("cooked BAYC read");
    assert_eq!(p_cooked.ground[(20 * gw + 20) as usize], 214, "cooked path must preserve bridge-approach mound");
    assert!(p_cooked.ground[(50 * gw + 50) as usize] <= 202, "cooked path must flatten unguarded control mound (got {})", p_cooked.ground[(50 * gw + 50) as usize]);

    // 2. Raw BAY1 fallback path (mirrors bay.ts once surveyReady completes).
    let p_raw = read_bay1(&raw, false).expect("raw BAY1 read");
    assert_eq!(p_raw.ground[(20 * gw + 20) as usize], 214, "raw fallback must preserve bridge-approach mound");
    assert!(p_raw.ground[(50 * gw + 50) as usize] <= 202, "raw fallback must flatten unguarded control mound (got {})", p_raw.ground[(50 * gw + 50) as usize]);

    clear();
}

#[test]
fn palm_fronds_and_trunks_stay_connected_with_no_floating_leaves() {
    let trunk = [100, 100, 240, 1 | TRUNK_PALM]; // feather palm, 14 m tall
    // Even over ROAD (`on_road = true`), the curving trunk itself must stay anchored at ground rather than severed above g + 32.
    let c_road = palm_column(trunk, 100, 100, 100, 100, 1, true, colour(6, 5)).expect("trunk col");
    assert!(c_road.trunk_lo <= 100 && c_road.trunk_hi >= c_road.trunk_lo, "palm trunk severed on road: {}..{}", c_road.trunk_lo, c_road.trunk_hi);
    // Verify 6-connectedness of all palm cells inside a 14x14x18 m box around the trunk for both off-road and over-road ground.
    let (rx, ry0, ry1) = (65i32, 100i32, 260i32);
    let w = (rx * 2 + 1) as usize;
    let h = (ry1 - ry0 + 1) as usize;
    for on_road in [false, true] {
        let mut solid = vec![false; w * w * h];
        for dz in -rx..=rx {
            for dx in -rx..=rx {
                let x = 100 + dx;
                let z = 100 + dz;
                if let Some(pc) = palm_column(trunk, 100, x, z, 100, 1, on_road, colour(6, 5)) {
                    let c = Column {
                        g: 100, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 0,
                        what: What::Palm(pc), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
                    };
                    for y in ry0..=ry1 {
                        let k = kind_at(&c, x, y, z, 1);
                        if k != 0 && y > 100 {
                            solid[((y - ry0) as usize * w + (dz + rx) as usize) * w + (dx + rx) as usize] = true;
                        }
                    }
                }
            }
        }
        let mut vis = vec![false; solid.len()];
        let mut q = Vec::new();
        // Seed from grounded base cells (y == 101)
        for j in 0..w {
            for i in 0..w {
                let idx = j * w + i; // y == 100 -> seed y == 101 (dy=1)
                let idx1 = w * w + idx;
                if solid[idx1] {
                    vis[idx1] = true;
                    q.push(idx1);
                }
            }
        }
        let mut qi = 0;
        while qi < q.len() {
            let cur = q[qi];
            qi += 1;
            let dy = cur / (w * w);
            let rem = cur % (w * w);
            let dz = rem / w;
            let dx = rem % w;
            for (ox, oy, oz) in [(1isize,0,0),(-1,0,0),(0,1,0),(0,-1,0),(0,0,1),(0,0,-1)] {
                let (nx, ny, nz) = (dx as isize + ox, dy as isize + oy, dz as isize + oz);
                if nx >= 0 && ny >= 0 && nz >= 0 && (nx as usize) < w && (ny as usize) < h && (nz as usize) < w {
                    let nb = (ny as usize * w + nz as usize) * w + nx as usize;
                    if solid[nb] && !vis[nb] {
                        vis[nb] = true;
                        q.push(nb);
                    }
                }
            }
        }
        let ungrounded = solid.iter().enumerate().filter(|&(i, &s)| s && !vis[i]).count();
        assert_eq!(ungrounded, 0, "palm tree produced {ungrounded} floating 6-disconnected cells (on_road={on_road})");
    }
}

#[test]
fn sloped_street_awnings_align_to_floor_belts_and_clear_windows() {
    let b = Building {
        first: 0, count: 4, wall: kind(PLASTER, grey(12)), trim: kind(PLASTER, WHITE), glass: None,
        storey: 30, module: 30, home: true, special: 0, ground_floor: 0, seed: 7, base: 287,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 373, low: [0, 0], high: [200, 100], traits: BuildingTraits::default(),
    };
    let p_by = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: 4.0, along: 25.0, round: 25.0, long: 160.0, looks: 3 | (16 << 24), side: 0, on: [25.0, 100.0] };
    let p_in = Probe { shop: None, escape_min: 0, house: Default::default(), inside: true, far: 1.5, along: 25.0, round: 25.0, long: 160.0, looks: 3 | (16 << 24), side: 0, on: [25.0, 100.0] };
    for g in [294i32, 304, 314, 322] {
        let c = Column {
            g, road_top4: None, ground: kind(CONCRETE, grey(5)), kerb: 0,
            what: What::By(&b, p_by, 373, false, None), fixtures: Vec::new(), heroes: [None, None], hero_n: 0, bridges: ColumnBridges::EMPTY,
        };
        for y in (g + 1)..373 {
            let aw = kind_at(&c, 25, y, 104, 1);
            if aw != 0 {
                // Any emitted awning cell must sit at >= g+23 headroom and never across a front() GLASS window!
                assert!(y >= g + 21, "awning at y={y} too low over sidewalk g={g}");
                let wall_k = front(&b, &p_in, y - b.base, 373 - b.base, y - g, 1.5, 1, false);
                assert_ne!(material(wall_k), GLASS, "awning at y={y} (g={g}) covered window glass");
            }
        }
    }
}

#[test]
fn clean_sidewalks_restores_unkerbed_wide_street_sidewalks_and_keeps_kerbs_and_alleys() {
    let gw = 40i32;
    let tw = 80i32; // 400 x 400 cells (40 m x 40 m)
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    // 1. Wide street on west (x = 120..300, 18.0 m) flooded up to building A (x = 40..120, z = 40..160).
    // 2. Narrow alley on south (x = 40..120, z = 220..270, 5.0 m) against building B (x = 40..120, z = 170..220).
    for j in 0..tw {
        let z = j * 5;
        for i in 0..tw {
            let x = i * 5;
            if ((120..300).contains(&x) && (40..160).contains(&z))
                || ((40..120).contains(&x) && (220..270).contains(&z))
            {
                cls[(j * tw + i) as usize] = ROAD;
            }
        }
    }
    let verts = vec![
        // Building A: front edge (120, 40) -> (120, 160) facing +x (wide street)
        [40, 40, 1],
        [120, 40, 3],
        [120, 160, 1],
        [40, 160, 5],
        // Building B: front edge (120, 220) -> (40, 220) facing +z (5 m narrow alley)
        [40, 170, 1],
        [120, 170, 1],
        [120, 220, 3],
        [40, 220, 5],
    ];
    let mut edge_len = vec![0.0f32; verts.len()];
    let mut start = 0usize;
    for i in 0..verts.len() {
        let a = verts[i];
        let last = a[2] & 4 != 0 || i + 1 == verts.len();
        let c = if last { verts[start] } else { verts[i + 1] };
        edge_len[i] = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
        if last { start = i + 1; }
    }
    let buildings = vec![
        Building {
            first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
            storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [40, 40], high: [120, 160], traits: BuildingTraits::default(),
        },
        Building {
            first: 4, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
            storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 2, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [40, 170], high: [120, 220], traits: BuildingTraits::default(),
        },
    ];
    let mut p = Pack {
        cooked: false,
        gstep: 10, gw, gx0: 0, gz0: 0,
        ground: vec![100; (gw * gw) as usize],
        tstep: 5, tw, tx0: 0, tz0: 0,
        top: vec![200; (tw * tw) as usize],
        class: cls,
        tint: vec![grey(5); (tw * tw) as usize],
        under_leaf_road: Vec::new(), walls: Vec::new(), generated: false, buildings, verts, edge_len, segments: Vec::new(), trunks: Vec::new(),
        near: PatchIndex::default(), stems: PatchIndex::default(),
        fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
        walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(), returns: Default::default(),
        skybridges: Vec::new(), restored_sidewalk: Vec::new(), walk_edits: Vec::new(), lot_edits: Default::default(), pw: 1, lows: vec![100], highs: vec![200], bw: 1,
        roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
    };
    clean_sidewalks(&mut p);

    // Wide street restores 2.5 m (x = 120..145) as PAVEMENT while leaving carriageway (x >= 150) as ROAD.
    for x in [122, 130, 140] {
        assert_eq!(p.surface_with_kerbs(x, 100, None).0 & 7, PAVEMENT, "expected restored PAVEMENT at x={x}");
    }
    assert_eq!(p.surface_with_kerbs(160, 100, None).0 & 7, ROAD, "carriageway beyond 2.5 m must remain ROAD");
    // Surveyed kerb still overrides restored sidewalk when present (`sdf < 0` => ROAD).
    assert_eq!(p.surface_with_kerbs(140, 100, Some(-0.4)).0 & 7, ROAD, "surveyed kerb must override restored sidewalk");
    // Narrow 5 m alley (z = 220..270) is preserved as ROAD.
    assert_eq!(p.surface_with_kerbs(80, 227, None).0 & 7, ROAD, "narrow alley must not be paved over");
    // At Clay and Powell the wall stands 0.9 m behind its surveyed kerb. The strip the repair paved in front of it hid the
    // road from the kerb, so the kerb was refused and 1.6 m of ragged paving stood out into the lane (#2591).
    p.near = PatchIndex::build(1, |push| push(0, 0));
    p.verts[1][2] |= 49 << 24; // the bays of that front, which are looked for further out than a plain wall
    let kerb = |x: i32| {
        let signed = 129.0 - x as f32 - 0.5;
        KerbHit { d2: signed * signed, signed, cx: 129.0, cz: 100.5, open_end: false }
    };
    assert!(p.outline_idx(129, 100, true).is_some_and(|(_, wall)| wall.far < 12.0), "the wall is close enough to matter");
    for x in [132, 138, 143] {
        let edge = p.street_edge(kerb(x));
        assert!(edge.is_some(), "a kerb 0.9 m from a wall, with baked road beyond it, must stand at x={x}");
        assert_eq!(p.surface_with_kerbs(x, 100, edge).0 & 7, ROAD, "road beyond the kerb must stay road at x={x}");
    }
    assert_eq!(p.surface_with_kerbs(124, 100, p.street_edge(kerb(124))).0 & 7, PAVEMENT, "the walk behind the kerb stays");
    // Paved further out than a kerb is looked for (1.8 m), the strip was left behind as an island in the lane.
    let near_wall = [KerbEval {
        ax: 122.0, az: 0.0, dx: 0.0, dz: 200.0, len2: 40000.0, nx: -1.0, nz: 0.0, anx: -1.0, anz: 0.0, bnx: -1.0, bnz: 0.0,
        open_a: true, open_b: true,
    }];
    let edge = p.resolve_kerb_slice(&near_wall, 143, 100);
    assert_eq!(p.surface_with_kerbs(143, 100, edge).0 & 7, ROAD, "2.1 m out from its kerb, baked road is still road");
    // The road past the strip has that kerb too: rounded into the strip's own steps, it kept a row of lumps in the lane.
    assert!(p.resolve_kerb_slice(&near_wall, 147, 100).is_some_and(|s| s < 0.0), "road beside the strip answers to its kerb");
    assert!(p.resolve_kerb_slice(&near_wall, 160, 100).is_none(), "road clear of the strip is left as it was baked");
}

#[test]
fn unmeasured_wide_street_returns_restore_pinched_sidewalks_without_breaking_alleys_or_good_kerbs() {
    // Models the 511 Castro St (#3237) pattern where DataSF leaves a wide street unmeasured
    // (`width == 0` in SW01) and the surveyed kerb hugs the storefront wall (0.3 m clearance,
    // plus a narrow projecting bay that crosses the kerb line), while verifying:
    //  1. Unmeasured wide street (>= 9 m) with pinched wall/bay gets curb returns (>= 1.5 m walk).
    //  2. Unmeasured narrow alley (< 9 m, here 7.5 m) is NOT widened.
    //  3. Explicitly measured narrow sidewalk (`1 <= width < 16`, here 12) is NOT widened.
    //  4. Unmeasured wide street with an adequate setback (2.5 m) or a street pole on a wide
    //     walk gets NO return (keeping surveyed good kerbs and crossings untouched).
    let gw = 61i32; // 600 x 600 cells (60 m x 60 m)
    let tw = 120i32;
    let make_pack = |road_end_x: i32, wall_x: i32, bay: bool, pole: bool| {
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        for j in 0..tw {
            for i in 0..tw {
                let x = i * 5;
                if x < road_end_x {
                    cls[(j * tw + i) as usize] = ROAD;
                }
            }
        }
        // Main building along z = 120..480 facing -x toward the road (`wall_x..540`).
        // Optional narrow 4 m bay at z = 280..320 jutting to `road_end_x - 2` (0.2 m roadward of kerb)
        // so d = 10 sits closer to the bay's side wall than to the front face.
        let verts = if bay {
            vec![
                [wall_x, 120, 3],
                [wall_x, 280, 3],
                [road_end_x - 2, 280, 3],
                [road_end_x - 2, 320, 3],
                [wall_x, 320, 3],
                [wall_x, 480, 1],
                [540, 480, 1],
                [540, 120, 5],
            ]
        } else {
            vec![
                [wall_x, 120, 3],
                [wall_x, 480, 1],
                [540, 480, 1],
                [540, 120, 5],
            ]
        };
        let mut edge_len = vec![0.0f32; verts.len()];
        for i in 0..verts.len() {
            let a = verts[i];
            let c = verts[(i + 1) % verts.len()];
            edge_len[i] = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
        }
        let low_x = verts.iter().map(|v| v[0]).min().unwrap();
        let buildings = vec![Building {
            first: 0, count: verts.len(), wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
            storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [low_x, 120], high: [540, 480],
            traits: BuildingTraits::default(),
        }];
        let pw = (gw * 10 + (1 << PATCH) - 1) >> PATCH;
        let near = PatchIndex::build((pw * pw) as usize, |push| {
            for z in 0..pw {
                for x in 0..pw {
                    push((z * pw + x) as usize, 0);
                }
            }
        });
        let (fixtures, fixtures_near) = if pole {
            let px = road_end_x + 10;
            let pz = 300;
            let f = vec![[px, 100, pz, px, 140, pz, 2, 0]];
            let p_idx = (((pz) >> PATCH).clamp(0, pw - 1) * pw + ((px) >> PATCH).clamp(0, pw - 1)) as usize;
            let fn_idx = PatchIndex::build((pw * pw) as usize, |push| push(p_idx, 0));
            (f, fn_idx)
        } else {
            (Vec::new(), PatchIndex::default())
        };
        let mut p = Pack {
            cooked: false, gstep: 10, gw, gx0: 0, gz0: 0, ground: vec![100; (gw * gw) as usize],
            tstep: 5, tw, tx0: 0, tz0: 0, top: vec![NONE; (tw * tw) as usize], class: cls,
            tint: vec![grey(5); (tw * tw) as usize], under_leaf_road: Vec::new(), walls: Vec::new(),
            generated: false, buildings, verts, edge_len, segments: Vec::new(), trunks: Vec::new(),
            near, stems: PatchIndex::default(), fixtures, fixtures_near,
            walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(),
            returns: Default::default(), skybridges: Vec::new(), restored_sidewalk: Vec::new(),
            walk_edits: Vec::new(), lot_edits: Default::default(), pw,
            lows: vec![100; 16], highs: vec![200; 16], bw: 4, roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
        };
        clean_sidewalks(&mut p);
        p
    };
    // Kerb oriented south -> north at x = kerb_x so LEFT normal is (+1, 0) = PAVEMENT (east) and RIGHT is ROAD (west).
    let make_kerb = |kerb_x: i32, width: u8| Kerbs {
        verts: vec![[kerb_x * 4, 560 * 4], [kerb_x * 4, 40 * 4]],
        polys: vec![(0, 2)],
        widths: vec![width, 0],
        bx0: 0,
        bz0: 0,
        bw: 2,
        bh: 2,
        bucket_offsets: vec![0, 1, 2, 3, 4],
        bucket_segs: vec![0, 0, 0, 0],
        ..Default::default()
    };

    // 1. Unmeasured wide street (18 m carriageway, kerb at x = 260, wall at x = 263 = 0.3 m, plus bay at x = 258).
    let mut wide = make_pack(260, 263, true, false);
    let kb_wide = make_kerb(260, 0);
    walk_widths::fit(&mut wide, &kb_wide);
    assert!(!wide.returns.runs.is_empty(), "unmeasured wide street with pinched frontage must emit curb returns");
    // Main storefront (z = 200): sidewalk must be restored across [248..262] (>= 1.5 m) while roadway at x = 230 stays ROAD.
    for x in [250, 255, 260, 262] {
        let sdf = wide.resolve_kerb_global(&kb_wide, x, 200);
        assert_eq!(wide.surface_with_kerbs(x, 200, sdf).0 & 7, PAVEMENT, "expected restored PAVEMENT at x={x}, z=200");
    }
    assert_eq!(wide.surface_with_kerbs(230, 200, wide.resolve_kerb_global(&kb_wide, 230, 200)).0 & 7, ROAD);
    // Narrow projecting bay crossing the kerb at z = 300 (wall at x = 258): must get full 1.6 m shift (PAVEMENT down to x = 245).
    for x in [246, 250, 256] {
        let sdf = wide.resolve_kerb_global(&kb_wide, x, 300);
        assert_eq!(wide.surface_with_kerbs(x, 300, sdf).0 & 7, PAVEMENT, "expected bay-cleared PAVEMENT at x={x}, z=300");
    }

    // 2a. Unmeasured narrow alley (7.5 m carriageway: x = 185..260 with opposing surveyed kerb at x = 185) must NOT be widened.
    let mut alley = make_pack(260, 263, false, false);
    for j in 0..tw {
        for i in 0..tw {
            if i * 5 < 185 {
                alley.class[(j * tw + i) as usize] = PAVEMENT;
            }
        }
    }
    let kb_alley = Kerbs {
        verts: vec![
            [260 * 4, 560 * 4], [260 * 4, 40 * 4],
            [185 * 4, 40 * 4], [185 * 4, 560 * 4],
        ],
        polys: vec![(0, 2), (2, 2)],
        widths: vec![0, 0, 0, 0],
        bx0: 0,
        bz0: 0,
        bw: 2,
        bh: 2,
        bucket_offsets: vec![0, 2, 4, 6, 8],
        bucket_segs: vec![0, 1 << 15, 0, 1 << 15, 0, 1 << 15, 0, 1 << 15],
        ..Default::default()
    };
    alley.restored_sidewalk.clear();
    clean_sidewalks(&mut alley);
    walk_widths::fit(&mut alley, &kb_alley);
    assert!(alley.returns.runs.is_empty(), "narrow 7.5 m alley with opposing kerb must not receive unmeasured curb returns");

    // 2b. Unkerbed narrow alley (5.5 m carriageway: x = 205..260, PAVEMENT for x < 205) must NOT be widened.
    let mut alley_unkerbed = make_pack(260, 263, false, false);
    for j in 0..tw {
        for i in 0..tw {
            if i * 5 < 205 {
                alley_unkerbed.class[(j * tw + i) as usize] = PAVEMENT;
            }
        }
    }
    alley_unkerbed.restored_sidewalk.clear();
    clean_sidewalks(&mut alley_unkerbed);
    walk_widths::fit(&mut alley_unkerbed, &kb_wide);
    assert!(alley_unkerbed.returns.runs.is_empty(), "narrow 5.5 m unkerbed alley must not receive unmeasured curb returns");

    // 3. Explicitly measured narrow sidewalk (`width = 12`, 1.2 m) on a wide street must NOT be widened.
    let mut narrow_measured = make_pack(260, 263, false, false);
    let kb_narrow = make_kerb(260, 12);
    walk_widths::fit(&mut narrow_measured, &kb_narrow);
    assert!(narrow_measured.returns.runs.is_empty(), "explicitly measured narrow (< 1.6 m) block must not be widened");

    // 4. Unmeasured wide street with an adequate setback (2.5 m) and a street pole must stay untouched.
    let mut good = make_pack(260, 285, false, true);
    walk_widths::fit(&mut good, &kb_wide);
    assert!(good.returns.runs.is_empty(), "surveyed good kerb / pole on unmeasured wide street must not shift");
}

#[test]
fn unmeasured_wide_street_returns_reject_road_labeled_opposing_buildings_and_narrow_islands() {
    // Regression for PR #3271 Round 1 blockers:
    // 1. An unmeasured 4 m narrow alley whose opposing building footprint has `class == ROAD`
    //    must NOT pass the >= 9 m carriageway guard.
    // 2. An unmeasured street interrupted by a narrow 1.0–1.2 m pavement strip / island
    //    between the old coarse probes (`d = 56` and `d = 67`) must NOT be stepped over.
    let gw = 61i32;
    let tw = 120i32;
    let pw = (gw * 10 + (1 << PATCH) - 1) >> PATCH;
    let make_kerb = |kerb_x: i32| Kerbs {
        verts: vec![[kerb_x * 4, 560 * 4], [kerb_x * 4, 40 * 4]],
        polys: vec![(0, 2)],
        widths: vec![0, 0],
        bx0: 0,
        bz0: 0,
        bw: 2,
        bh: 2,
        bucket_offsets: vec![0, 1, 2, 3, 4],
        bucket_segs: vec![0, 0, 0, 0],
        ..Default::default()
    };

    // Case 1: 4.0 m narrow alley (kerb at x = 260, east pinched building at x = 263..540,
    // opposing west building at x = 100..220 whose footprint cells are still labeled `ROAD`).
    {
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        for j in 0..tw {
            for i in 0..tw {
                if i * 5 < 260 {
                    cls[(j * tw + i) as usize] = ROAD;
                }
            }
        }
        let verts = vec![
            // Building 0: pinched east storefront
            [263, 120, 3], [263, 480, 1], [540, 480, 1], [540, 120, 5],
            // Building 1: opposing west building across a 4.0 m alley (x = 100..220)
            [100, 120, 1], [100, 480, 1], [220, 480, 3], [220, 120, 5],
        ];
        let mut edge_len = vec![0.0f32; verts.len()];
        for b in [0..4, 4..8] {
            for i in b.clone() {
                let a = verts[i];
                let c = verts[if i + 1 == b.end { b.start } else { i + 1 }];
                edge_len[i] = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
            }
        }
        let buildings = vec![
            Building {
                first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
                has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [263, 120], high: [540, 480],
                traits: BuildingTraits::default(),
            },
            Building {
                first: 4, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 2, base: 100,
                has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [100, 120], high: [220, 480],
                traits: BuildingTraits::default(),
            },
        ];
        let near = PatchIndex::build((pw * pw) as usize, |push| {
            for z in 0..pw {
                for x in 0..pw {
                    push((z * pw + x) as usize, 0);
                    push((z * pw + x) as usize, 1);
                }
            }
        });
        let mut p = Pack {
            cooked: false, gstep: 10, gw, gx0: 0, gz0: 0, ground: vec![100; (gw * gw) as usize],
            tstep: 5, tw, tx0: 0, tz0: 0, top: vec![NONE; (tw * tw) as usize], class: cls,
            tint: vec![grey(5); (tw * tw) as usize], under_leaf_road: Vec::new(), walls: Vec::new(),
            generated: false, buildings, verts, edge_len, segments: Vec::new(), trunks: Vec::new(),
            near, stems: PatchIndex::default(), fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
            walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(),
            returns: Default::default(), skybridges: Vec::new(), restored_sidewalk: Vec::new(),
            walk_edits: Vec::new(), lot_edits: Default::default(), pw,
            lows: vec![100; 16], highs: vec![200; 16], bw: 4, roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
        };
        clean_sidewalks(&mut p);
        let kb = make_kerb(260);
        walk_widths::fit(&mut p, &kb);
        assert!(
            p.returns.runs.is_empty(),
            "4 m narrow alley with ROAD-labeled opposing building must not receive unmeasured returns (got {})",
            p.returns.runs.len()
        );
    }

    // Case 2: Unmeasured street with a 1.0 m pavement island (x = 195..205, cells i = 39..=40)
    // placed right between the old coarse probes d = 56 (x = 205) and d = 67 (x = 194) for kerb at x = 261.
    {
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        for j in 0..tw {
            for i in 0..tw {
                let x = i * 5;
                if x < 261 && !(195..205).contains(&x) {
                    cls[(j * tw + i) as usize] = ROAD;
                }
            }
        }
        let verts = vec![[264, 120, 3], [264, 480, 1], [540, 480, 1], [540, 120, 5]];
        let mut edge_len = vec![0.0f32; verts.len()];
        for i in 0..verts.len() {
            let a = verts[i];
            let c = verts[(i + 1) % verts.len()];
            edge_len[i] = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
        }
        let buildings = vec![Building {
            first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
            storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [264, 120], high: [540, 480],
            traits: BuildingTraits::default(),
        }];
        let near = PatchIndex::build((pw * pw) as usize, |push| {
            for z in 0..pw {
                for x in 0..pw {
                    push((z * pw + x) as usize, 0);
                }
            }
        });
        let mut p = Pack {
            cooked: false, gstep: 10, gw, gx0: 0, gz0: 0, ground: vec![100; (gw * gw) as usize],
            tstep: 5, tw, tx0: 0, tz0: 0, top: vec![NONE; (tw * tw) as usize], class: cls,
            tint: vec![grey(5); (tw * tw) as usize], under_leaf_road: Vec::new(), walls: Vec::new(),
            generated: false, buildings, verts, edge_len, segments: Vec::new(), trunks: Vec::new(),
            near, stems: PatchIndex::default(), fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
            walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(),
            returns: Default::default(), skybridges: Vec::new(), restored_sidewalk: Vec::new(),
            walk_edits: Vec::new(), lot_edits: Default::default(), pw,
            lows: vec![100; 16], highs: vec![200; 16], bw: 4, roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
        };
        clean_sidewalks(&mut p);
        let kb = make_kerb(261);
        walk_widths::fit(&mut p, &kb);
        assert!(
            p.returns.runs.is_empty(),
            "narrow pavement island interrupting the 9 m carriageway must reject unmeasured returns (got {})",
            p.returns.runs.len()
        );
    }
}

#[test]
fn unmeasured_wide_street_returns_bridge_short_recesses_and_match_across_tile_seams() {
    // Regression for PR #3271 Round 1 Blocker 3 (scalloped kerb on 500 block Castro St):
    // 1. Along a pinched unmeasured wide street with a 4.5 m recess between two storefronts
    //    (e.g. a setback doorway/vestibule where raw depth dips 14 -> 4 -> 14), the return
    //    profile stays flat at 14 instead of scalloping down and back up.
    // 2. A genuine wide setback (12 m) is NOT bridged flat.
    // 3. Two adjacent tiles sharing the kerb across a tile seam agree on `return_offset`
    //    at the seam when a bridged recess sits near or across the boundary.
    let make_street = |gz0: i32, b_lo: i32, b_hi: i32, recess_lo: i32, recess_hi: i32| {
        let gw = 61i32; // 600 x 600 cells
        let tw = 152i32; // 600 + 2*80 collar = 760 cells (5-cell tstep)
        let tx0 = -80i32;
        let tz0 = gz0 - 80;
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        for j in 0..tw {
            for i in 0..tw {
                if tx0 + i * 5 < 260 {
                    cls[(j * tw + i) as usize] = ROAD;
                }
            }
        }
        // Two pinched storefronts at x = 263 (depth 14) flanking a recessed storefront at x = 272 (depth 4).
        let verts = vec![
            // Building 0: z = b_lo..recess_lo, wall at x = 263
            [263, b_lo, 3], [263, recess_lo, 1], [500, recess_lo, 1], [500, b_lo, 5],
            // Building 1: z = recess_lo..recess_hi, recessed wall at x = 272
            [272, recess_lo, 3], [272, recess_hi, 1], [500, recess_hi, 1], [500, recess_lo, 5],
            // Building 2: z = recess_hi..b_hi, wall at x = 263
            [263, recess_hi, 3], [263, b_hi, 1], [500, b_hi, 1], [500, recess_hi, 5],
        ];
        let mut edge_len = vec![0.0f32; verts.len()];
        for b in [0..4, 4..8, 8..12] {
            for i in b.clone() {
                let a = verts[i];
                let c = verts[if i + 1 == b.end { b.start } else { i + 1 }];
                edge_len[i] = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
            }
        }
        let buildings = vec![
            Building {
                first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
                has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [263, b_lo], high: [500, recess_lo],
                traits: BuildingTraits::default(),
            },
            Building {
                first: 4, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 2, base: 100,
                has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [272, recess_lo], high: [500, recess_hi],
                traits: BuildingTraits::default(),
            },
            Building {
                first: 8, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 3, base: 100,
                has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [263, recess_hi], high: [500, b_hi],
                traits: BuildingTraits::default(),
            },
        ];
        let pw = (gw * 10 + (1 << PATCH) - 1) >> PATCH;
        let near = PatchIndex::build((pw * pw) as usize, |push| {
            for z in 0..pw {
                for x in 0..pw {
                    for bi in 0..3u32 {
                        push((z * pw + x) as usize, bi);
                    }
                }
            }
        });
        let mut p = Pack {
            cooked: false, gstep: 10, gw, gx0: 0, gz0, ground: vec![100; (gw * gw) as usize],
            tstep: 5, tw, tx0, tz0, top: vec![NONE; (tw * tw) as usize], class: cls,
            tint: vec![grey(5); (tw * tw) as usize], under_leaf_road: Vec::new(), walls: Vec::new(),
            generated: false, buildings, verts, edge_len, segments: Vec::new(), trunks: Vec::new(),
            near, stems: PatchIndex::default(), fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
            walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(),
            returns: Default::default(), skybridges: Vec::new(), restored_sidewalk: Vec::new(),
            walk_edits: Vec::new(), lot_edits: Default::default(), pw,
            lows: vec![100; 16], highs: vec![200; 16], bw: 4, roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
        };
        clean_sidewalks(&mut p);
        p
    };
    let kb = Kerbs {
        verts: vec![[260 * 4, 1160 * 4], [260 * 4, 40 * 4]],
        polys: vec![(0, 2)],
        widths: vec![0, 0],
        bx0: 0,
        bz0: 0,
        bw: 2,
        bh: 4,
        bucket_offsets: vec![0, 1, 2, 3, 4, 5, 6, 7, 8],
        bucket_segs: vec![0; 8],
        ..Default::default()
    };

    // 1. Short 4.5 m recess (z = 275..320) between two 14-cell storefronts stays flat at 14.
    let mut short = make_street(0, 100, 500, 275, 320);
    walk_widths::fit(&mut short, &kb);
    for z in (150..=450).step_by(5) {
        let off = short.return_offset(260.0, z as f32, 0.0);
        assert!(
            off >= 13.5,
            "4.5 m recess must be bridged smoothly without scalloping (z={z}, offset={off})"
        );
    }

    // 2. Wide 12 m setback (z = 240..360) is NOT bridged flat to 14 in its middle.
    let mut wide_recess = make_street(0, 100, 500, 240, 360);
    walk_widths::fit(&mut wide_recess, &kb);
    let mid_off = wide_recess.return_offset(260.0, 300.0, 0.0);
    assert!(
        mid_off <= 6.5,
        "12 m setback must not be over-bridged (z=300, offset={mid_off})"
    );

    // 3. Tile seam agreement: two adjacent tiles meeting at z = 600 (south tile gz0 = 0..600,
    //    north tile gz0 = 600..1200) with a 4.5 m recess straddling the seam (z = 575..620).
    let mut tile_a = make_street(0, 400, 800, 575, 620);
    let mut tile_b = make_street(600, 400, 800, 575, 620);
    walk_widths::fit(&mut tile_a, &kb);
    walk_widths::fit(&mut tile_b, &kb);
    for z in (580..=620).step_by(2) {
        let oa = tile_a.return_offset(260.0, z as f32, 0.0);
        let ob = tile_b.return_offset(260.0, z as f32, 0.0);
        assert!(
            (oa - ob).abs() < 1e-4,
            "adjacent tiles must agree across the z=600 seam (z={z}: tile_a={oa}, tile_b={ob})"
        );
    }
}

#[test]
fn unmeasured_wide_street_returns_match_across_parallel_tile_seams() {
    // Regression for PR #3271 Round 2 blocker:
    // Adjacent tiles meeting at z = 600 (tile A: gz0 = 0..600 with 80-cell collar to z = 680;
    // tile B: gz0 = 600..1200 with 80-cell collar to z = 520) must agree identically when:
    // 1. An unmeasured kerb runs parallel to the seam 0.3 m inside tile B (z = 603) facing -z
    //    across an 8.5 m (85-cell) carriageway to an opposing surveyed kerb at z = 518 (beyond
    //    tile B's 80-cell collar at z = 520).
    // 2. The same parallel kerb faces an unkerbed grass strip at z = 515 (88 cells away, beyond
    //    tile B's 80-cell collar).
    // 3. An unmeasured wide street kerb runs parallel 1.5 m inside tile A (z = 585) facing -z
    //    away from tile B (within KERB_REACH = 18 of the seam).
    // 4. A perpendicular kerb crossing z = 600 has an obstruction 150 cells down the block in
    //    tile B and a prior pinched building + obstruction before tile B's collar.
    let make_parallel_tile = |gz0: i32, kerb_z: i32, opp_end_z: i32, opp_class: u8| {
        let gw = 61i32; // 600 x 600 cells
        let tw = 152i32; // 600 + 2*80 collar = 760 cells (tstep = 5)
        let tx0 = -80i32;
        let tz0 = gz0 - 80;
        let mut cls = vec![PAVEMENT; (tw * tw) as usize];
        for j in 0..tw {
            let z = tz0 + j * 5;
            let c = if z < opp_end_z {
                opp_class
            } else if z < kerb_z {
                ROAD
            } else {
                PAVEMENT
            };
            for i in 0..tw {
                cls[(j * tw + i) as usize] = c;
            }
        }
        // Pinched storefront 0.3 m behind the kerb (z = kerb_z + 3 .. kerb_z + 180)
        let wall_z = kerb_z + 3;
        let verts = vec![
            [120, wall_z, 3],
            [480, wall_z, 1],
            [480, wall_z + 180, 1],
            [120, wall_z + 180, 5],
        ];
        let mut edge_len = vec![0.0f32; 4];
        for i in 0..4 {
            let a = verts[i];
            let c = verts[(i + 1) % 4];
            edge_len[i] = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
        }
        let buildings = vec![Building {
            first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
            storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
            has_surveyed_bays: false, guessed_wall: false, eave_med: 200,
            low: [120, wall_z], high: [480, wall_z + 180], traits: BuildingTraits::default(),
        }];
        let pw = (gw * 10 + (1 << PATCH) - 1) >> PATCH;
        let near = PatchIndex::build((pw * pw) as usize, |push| {
            for z in 0..pw {
                for x in 0..pw {
                    push((z * pw + x) as usize, 0);
                }
            }
        });
        let mut p = Pack {
            cooked: false, gstep: 10, gw, gx0: 0, gz0, ground: vec![100; (gw * gw) as usize],
            tstep: 5, tw, tx0, tz0, top: vec![NONE; (tw * tw) as usize], class: cls,
            tint: vec![grey(5); (tw * tw) as usize], under_leaf_road: Vec::new(), walls: Vec::new(),
            generated: false, buildings, verts, edge_len, segments: Vec::new(), trunks: Vec::new(),
            near, stems: PatchIndex::default(), fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
            walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(),
            returns: Default::default(), skybridges: Vec::new(), restored_sidewalk: Vec::new(),
            walk_edits: Vec::new(), lot_edits: Default::default(), pw,
            lows: vec![100; 16], highs: vec![200; 16], bw: 4, roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
        };
        clean_sidewalks(&mut p);
        p
    };

    // Main kerb at z = 603 oriented west -> east so LEFT normal is (0, +1) = PAVEMENT (+z), RIGHT is ROAD (-z).
    // Optional opposing kerb at z = 518 oriented east -> west so LEFT normal is (0, -1) = PAVEMENT (-z).
    let make_parallel_kerbs = |kerb_z: i32, opp_z: Option<i32>| {
        let mut verts = vec![[40 * 4, kerb_z * 4], [560 * 4, kerb_z * 4]];
        let mut polys = vec![(0u32, 2u32)];
        let mut widths = vec![0u8, 0];
        let mut bucket_segs = Vec::new();
        if let Some(oz) = opp_z {
            verts.push([560 * 4, oz * 4]);
            verts.push([40 * 4, oz * 4]);
            polys.push((2u32, 2u32));
            widths.extend([0u8, 0]);
        }
        let mut bucket_offsets = vec![0u32];
        for _ in 0..8 {
            bucket_segs.push(0u32);
            if opp_z.is_some() {
                bucket_segs.push(1u32 << 15);
            }
            bucket_offsets.push(bucket_segs.len() as u32);
        }
        Kerbs {
            verts, polys, widths, bx0: 0, bz0: 0, bw: 2, bh: 4, bucket_offsets, bucket_segs,
            ..Default::default()
        }
    };

    // Case 1: 8.5 m carriageway (z = 518..603) with opposing surveyed kerb at z = 518 (beyond tile B's collar at z = 520).
    {
        let kb = make_parallel_kerbs(603, Some(518));
        let mut tile_a = make_parallel_tile(0, 603, 518, PAVEMENT);
        let mut tile_b = make_parallel_tile(600, 603, 518, PAVEMENT);
        walk_widths::fit(&mut tile_a, &kb);
        walk_widths::fit(&mut tile_b, &kb);
        for x in (160..=440).step_by(10) {
            let hit = kb.signed_distance_within(x as f32 + 0.5, 600.5, KERB_REACH).unwrap();
            let oa = tile_a.return_offset(x as f32 + 0.5, 600.5, hit.signed);
            let ob = tile_b.return_offset(x as f32 + 0.5, 600.5, hit.signed);
            assert!(
                (oa - ob).abs() < 1e-4,
                "parallel seam (opposing kerb at 8.5 m) mismatch at x={x}: tile_a={oa}, tile_b={ob}"
            );
            assert_eq!(oa, 0.0, "8.5 m street with opposing kerb must not emit returns at x={x}");
            let sa = tile_a.surface_with_kerbs(x, 600, tile_a.resolve_kerb_global(&kb, x, 600)).0 & 7;
            let sb = tile_b.surface_with_kerbs(x, 600, tile_b.resolve_kerb_global(&kb, x, 600)).0 & 7;
            assert_eq!(sa, sb, "road/sidewalk seam flip at x={x}: tile_a={sa}, tile_b={sb}");
        }
    }

    // Case 2: Unkerbed grass strip at z = 515 (88 cells from kerb at z = 603, beyond tile B's collar).
    {
        let kb = make_parallel_kerbs(603, None);
        let mut tile_a = make_parallel_tile(0, 603, 515, GRASS_HERE);
        let mut tile_b = make_parallel_tile(600, 603, 515, GRASS_HERE);
        walk_widths::fit(&mut tile_a, &kb);
        walk_widths::fit(&mut tile_b, &kb);
        for x in (160..=440).step_by(10) {
            let hit = kb.signed_distance_within(x as f32 + 0.5, 600.5, KERB_REACH).unwrap();
            let oa = tile_a.return_offset(x as f32 + 0.5, 600.5, hit.signed);
            let ob = tile_b.return_offset(x as f32 + 0.5, 600.5, hit.signed);
            assert!(
                (oa - ob).abs() < 1e-4,
                "parallel seam (grass beyond collar at 8.8 m) mismatch at x={x}: tile_a={oa}, tile_b={ob}"
            );
            let sa = tile_a.surface_with_kerbs(x, 600, tile_a.resolve_kerb_global(&kb, x, 600)).0 & 7;
            let sb = tile_b.surface_with_kerbs(x, 600, tile_b.resolve_kerb_global(&kb, x, 600)).0 & 7;
            assert_eq!(sa, sb, "road/sidewalk seam flip (grass beyond collar) at x={x}: tile_a={sa}, tile_b={sb}");
        }
    }

    // Case 3: Wide street kerb parallel 1.5 m inside tile A (z = 585) facing -z away from tile B (within KERB_REACH = 18).
    {
        let kb = make_parallel_kerbs(585, None);
        let mut tile_a = make_parallel_tile(0, 585, 300, PAVEMENT);
        let mut tile_b = make_parallel_tile(600, 585, 300, PAVEMENT);
        walk_widths::fit(&mut tile_a, &kb);
        walk_widths::fit(&mut tile_b, &kb);
        for x in (160..=440).step_by(10) {
            let hit = kb.signed_distance_within(x as f32 + 0.5, 600.5, KERB_REACH).unwrap();
            let oa = tile_a.return_offset(x as f32 + 0.5, 600.5, hit.signed);
            let ob = tile_b.return_offset(x as f32 + 0.5, 600.5, hit.signed);
            assert!(
                oa >= 13.5 && (oa - ob).abs() < 1e-4,
                "parallel seam (wide street 1.5 m inside tile A) mismatch at x={x}: tile_a={oa}, tile_b={ob}"
            );
        }
    }

    // Case 4: Perpendicular kerb crossing z = 600 with an obstruction 150 cells down the block (z = 750)
    // and an earlier pinched building (z = 480..515) + obstruction (z = 560) before/near tile B's collar.
    {
        let make_perp = |gz0: i32| {
            let gw = 61i32;
            let tw = 152i32;
            let tx0 = -80i32;
            let tz0 = gz0 - 80;
            let mut cls = vec![PAVEMENT; (tw * tw) as usize];
            for j in 0..tw {
                let z = tz0 + j * 5;
                for i in 0..tw {
                    let x = tx0 + i * 5;
                    // Road for x < 260, except narrow obstructions at z = 560..565 and z = 750..755.
                    let blocked = (560..565).contains(&z) || (750..755).contains(&z);
                    if x < 260 && !(blocked && (210..235).contains(&x)) {
                        cls[(j * tw + i) as usize] = ROAD;
                    }
                }
            }
            let verts = vec![
                // Earlier pinched building outside tile B's ±70 window (z = 480..515)
                [263, 480, 3], [263, 515, 1], [500, 515, 1], [500, 480, 5],
                // Main pinched frontage crossing z = 600 and running to the z = 750 obstruction
                [263, 580, 3], [263, 745, 1], [500, 745, 1], [500, 580, 5],
            ];
            let mut edge_len = vec![0.0f32; verts.len()];
            for b in [0..4, 4..8] {
                for i in b.clone() {
                    let a = verts[i];
                    let c = verts[if i + 1 == b.end { b.start } else { i + 1 }];
                    edge_len[i] = (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt();
                }
            }
            let buildings = vec![
                Building {
                    first: 0, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                    storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
                    has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [263, 480], high: [500, 515],
                    traits: BuildingTraits::default(),
                },
                Building {
                    first: 4, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
                    storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 2, base: 100,
                    has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [263, 580], high: [500, 745],
                    traits: BuildingTraits::default(),
                },
            ];
            let pw = (gw * 10 + (1 << PATCH) - 1) >> PATCH;
            let near = PatchIndex::build((pw * pw) as usize, |push| {
                for z in 0..pw {
                    for x in 0..pw {
                        push((z * pw + x) as usize, 0);
                        push((z * pw + x) as usize, 1);
                    }
                }
            });
            let mut p = Pack {
                cooked: false, gstep: 10, gw, gx0: 0, gz0, ground: vec![100; (gw * gw) as usize],
                tstep: 5, tw, tx0, tz0, top: vec![NONE; (tw * tw) as usize], class: cls,
                tint: vec![grey(5); (tw * tw) as usize], under_leaf_road: Vec::new(), walls: Vec::new(),
                generated: false, buildings, verts, edge_len, segments: Vec::new(), trunks: Vec::new(),
                near, stems: PatchIndex::default(), fixtures: Vec::new(), fixtures_near: PatchIndex::default(),
                walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(),
                returns: Default::default(), skybridges: Vec::new(), restored_sidewalk: Vec::new(),
                walk_edits: Vec::new(), lot_edits: Default::default(), pw,
                lows: vec![100; 16], highs: vec![200; 16], bw: 4, roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new(),
            };
            clean_sidewalks(&mut p);
            p
        };
        let kb = Kerbs {
            verts: vec![[260 * 4, 1160 * 4], [260 * 4, 40 * 4]],
            polys: vec![(0, 2)],
            widths: vec![0, 0],
            bx0: 0, bz0: 0, bw: 2, bh: 4,
            bucket_offsets: vec![0, 1, 2, 3, 4, 5, 6, 7, 8],
            bucket_segs: vec![0; 8],
            ..Default::default()
        };
        let mut tile_a = make_perp(0);
        let mut tile_b = make_perp(600);
        walk_widths::fit(&mut tile_a, &kb);
        walk_widths::fit(&mut tile_b, &kb);
        for z in (565..=620).step_by(2) {
            let oa = tile_a.return_offset(260.0, z as f32, 0.0);
            let ob = tile_b.return_offset(260.0, z as f32, 0.0);
            assert!(
                (oa - ob).abs() < 1e-4,
                "perpendicular seam (start-order + far-end blend) mismatch at z={z}: tile_a={oa}, tile_b={ob}"
            );
        }
    }
}

#[test]
fn place_local_origin_matches_pack_coordinates_cell_for_cell() {
    use crate::world_source::{self, StreamedPackSource, VoxelWorldSource};
    reset();
    world_source::reset();
    // Build a minimal BAY1 pack spanning x=[0..640], z=[0..640] with varying terrain slope and road.
    let (gw, tw) = (33i32, 64i32); // 320x320 cells at x=[128..448], z=[256..576]
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 128, 256, 320, 10, gw, 128, 256, 5, tw, 0, 0, 0, 0, 0, 0] {
        b.extend(w.to_le_bytes());
    }
    for j in 0..gw {
        for i in 0..gw {
            let h = 20i16 + (i / 4) as i16 + (j / 6) as i16;
            b.extend(h.to_le_bytes());
        }
    }
    for _ in 0..(tw * tw) { b.extend(NONE.to_le_bytes()); }
    for j in 0..tw {
        for i in 0..tw {
            let cls = if (20..40).contains(&i) { ROAD } else if j % 4 == 0 { PAVEMENT } else { GRASS_HERE };
            b.push(cls);
        }
    }
    b.extend(std::iter::repeat_n(grey(6), (tw * tw) as usize));
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), room(b.len()), b.len()) };
    assert_eq!(load(), 1);

    // Sample sector (2, 0, 4) at zero origin (covering pack cells [128..192, 0..64, 256..320]).
    let mut s_pack = Scratch::new();
    s_pack.finer = true;
    s_pack.start(2, 0, 4, 0);
    StreamedPackSource.make_sector(&mut s_pack);
    let expected_solid = solid_single(138, 10, 266);
    let expected_air = solid_single(138, 45, 266);

    // Anchor Place local (0, 0, 0) at pack cell (128, 0, 256) and build local sector (0, 0, 0).
    world_source::set_origin(128, 0, 256);
    let mut s_local = Scratch::new();
    s_local.finer = true;
    s_local.start(0, 0, 0, 0);
    StreamedPackSource.make_sector(&mut s_local);

    assert_eq!(s_local.cells, s_pack.cells, "Place-local (0,0,0) sector must match pack sector cell-for-cell");
    assert_eq!(StreamedPackSource.ground(10, 10), ground(138, 266));
    assert_eq!(StreamedPackSource.footing(10, 10), footing(138, 266));
    assert_eq!(StreamedPackSource.top(10, 10), top(138, 266));
    assert_eq!(StreamedPackSource.solid_single(10, 10, 10), expected_solid);
    assert_eq!(solid_single(10, 10, 10), expected_solid);
    assert_eq!(solid_single(10, 45, 10), expected_air);

    world_source::reset();
    reset();
}

#[test]
fn wrl1_wall_override_applies_streamed_facade_colour() {
    use crate::place_rules::{PlaceRules, WallOverride};
    reset();
    let mut rules = PlaceRules::default();
    rules.wall_overrides.push(WallOverride {
        min_x: 1000,
        max_x: 1100,
        min_z: 2000,
        max_z: 2100,
        min_y: 220,
        min_roof: 270,
        bldg_low: [950, 1950],
        bldg_high: [1150, 2150],
        colour: grey(4),
    });
    let bytes = rules.encode_wrl1();
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load_rules(), 1);
    let wall = STATE.with(|st| st.rules.borrow().apply_wall_override(kind(PLASTER, WHITE), 1050, 240, 2050, 290, [950, 1950], [1150, 2150]));
    assert_eq!(wall, kind(PLASTER, grey(4)));
    let untouched = STATE.with(|st| st.rules.borrow().apply_wall_override(kind(PLASTER, WHITE), 500, 240, 500, 290, [400, 400], [600, 600]));
    assert_eq!(untouched, kind(PLASTER, WHITE));
    reset();
}

#[test]
fn bridge_column_solid_cache_matches_column_across_all_heights() {
    let mut bytes = Vec::new();
    let (gw, tw, gstep, tstep) = (65i32, 128i32, 10i32, 5i32);
    for v in [0x3159_4142i32, 0, 0, 640, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    bytes.extend(vec![100i16; (gw * gw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    bytes.extend(vec![NONE; (tw * tw) as usize].into_iter().flat_map(|v| v.to_le_bytes()));
    bytes.extend(vec![ROAD; (tw * tw) as usize]);
    bytes.extend(vec![8u8; (tw * tw) as usize]);
    reset();
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), room(bytes.len()), bytes.len()) };
    assert_eq!(load(), 1);

    // 1-span elevated motorway viaduct along x=[80..360], z=200 at y=200 (10 m above ground y=100), with barrier + pier.
    let flags: u16 = bridges::FLAG_MOTORWAY | bridges::FLAG_BARRIER_L | bridges::FLAG_BARRIER_R | (3 << 6) | (3 << 9);
    let mut br = Vec::new();
    for w in [0x4744_5242i32, 1, 1, 2, 1] { br.extend(w.to_le_bytes()); }
    br.extend(flags.to_le_bytes());
    br.push(14); br.push(0);
    br.extend(2u16.to_le_bytes()); br.extend(0u16.to_le_bytes());
    for w in [80i32, 200, 800] { br.extend(w.to_le_bytes()); }
    br.extend([50u8, 50, 0, 0]);
    for w in [280i16, 0, 0] { br.extend(w.to_le_bytes()); }
    br.extend([50u8, 50, 0, 0]);
    for w in [260i32, 200] { br.extend(w.to_le_bytes()); }
    for w in [187i16, 90] { br.extend(w.to_le_bytes()); }
    br.extend([9u8, 0, 127, 0, 35, 35, 0, 0]);
    unsafe { std::ptr::copy_nonoverlapping(br.as_ptr(), room(br.len()), br.len()) };
    assert_eq!(bridges(), 1);

    // Test deck center (180, 200), barrier edge (180, 248), and pier column (260, 200) across cold & warm cache passes.
    for (x, z) in [(180, 200), (180, 248), (260, 200)] {
        let expected: Vec<(i32, Kind)> = STATE.with(|st| state_with_ref(&st.packs, |packs| {
            let c = column(packs, x, z, 1);
            (92..=225).map(|y| (y, kind_at(&c, x, y, z, 1))).collect()
        }));
        for pass in 0..2 {
            for &(y, want) in &expected {
                assert_eq!(kind_single(x, y, z), want, "kind_single mismatch at ({x},{y},{z}) pass {pass}");
                assert_eq!(solid_single(x, y, z), want != 0, "solid_single mismatch at ({x},{y},{z}) pass {pass}");
                assert_eq!(yields_single(x, y, z), crate::kinds::gives_way(material(want)), "yields_single mismatch at ({x},{y},{z}) pass {pass}");
            }
        }
        // Verify solid_cache populated this bridge column with air_above >= deck/barrier top and ceil == i32::MIN.
        let epoch = STATE.with(|st| st.pack_gen.get());
        let entry = STATE.with(|st| st.solid_get(x, z, epoch)).expect("bridge column must populate solid_cache");
        assert_eq!(entry.epoch, epoch, "bridge column ({x},{z}) must populate solid_cache");
        assert_eq!((entry.x, entry.z), (x, z));
        assert_eq!(entry.ceil, i32::MIN, "bridge column solid_cache must keep ceil=i32::MIN");
        assert!(entry.air_above >= 200 && entry.air_above <= 215, "bridge column air_above={} out of bounds", entry.air_above);
    }
    reset();
}

#[test]
fn lean_recycle_and_trim_lean_release_spare_packs_and_staging() {
    reset();
    reuse_packs(true);
    set_lean_recycle(true);
    let make_l0 = || Pack {
        cooked: true,
        gstep: 10,
        gw: 251,
        tw: 532,
        ground: vec![0i16; 251 * 251],
        top: vec![0i16; 532 * 532],
        class: vec![0u8; 532 * 532],
        tint: vec![0u8; 532 * 532],
        under_leaf_road: vec![0u8; 532 * 532],
        walls: vec![0u16; 532 * 532],
        generated: false,
        ..Pack::default()
    };
    recycle_pack(make_l0());
    recycle_pack(make_l0());
    let pooled = STATE.with(|st| state_with_ref(&st.spare_packs, |pool| pool.len()));
    assert_eq!(pooled, 1, "lean recycle mode must cap spare_packs to 1 pack (3 MiB)");
    let _ = room(256 * 1024);
    trim_lean();
    let (pooled_after, room_cap) = STATE.with(|st| (st.spare_packs.borrow().len(), st.room.borrow().capacity()));
    assert_eq!(pooled_after, 0, "trim_lean must clear spare_packs");
    assert_eq!(room_cap, 0, "trim_lean must shrink staging room buffer to 0");
    reset();
}

#[test]
fn furniture_lockstep_gates_pole_collision_until_tile_visually_uploaded() {
    reset();
    let lamp_post = [500, 100, 500, 500, 180, 500, 12, crate::kinds::kind(crate::kinds::STEEL, 0) as i32];
    // Without lockstep (default), furniture rod is solid (`!left_out`) and visually ready.
    assert!(!furniture::left_out(&lamp_post));
    assert!(furniture::is_visually_ready(500, 500));

    // Enable lockstep with tile size 1024: tile (0, 0) is NOT uploaded yet -> pole must be non-solid!
    furniture::set_lockstep(true, 1024);
    assert!(!furniture::is_visually_ready(500, 500));
    assert!(furniture::left_out(&lamp_post), "pole must stay non-solid before its visual tile uploads");

    // Mark a different tile (1, 0) ready -> tile (0, 0) still non-solid.
    let (changed_other, _, _, _) = furniture::set_tile_ready(1, 0, true);
    assert!(changed_other);
    assert!(!furniture::is_visually_ready(500, 500));
    assert!(furniture::left_out(&lamp_post));

    // Mark tile (0, 0) visually uploaded -> pole immediately becomes solid!
    let (changed_self, x0, z0, size) = furniture::set_tile_ready(0, 0, true);
    assert!(changed_self);
    assert_eq!((x0, z0, size), (0, 0, 1024));
    assert!(furniture::is_visually_ready(500, 500));
    assert!(!furniture::left_out(&lamp_post), "pole must become solid once its visual tile uploads");

    // Unloading tile (0, 0) re-gates collision.
    let (changed_drop, _, _, _) = furniture::set_tile_ready(0, 0, false);
    assert!(changed_drop);
    assert!(!furniture::is_visually_ready(500, 500));
    assert!(furniture::left_out(&lamp_post));
    reset();
}

#[test]
fn uniform_earth_fast_path_respects_dem_interpolation_halo_and_deep_interior() {
    reset();
    // 10-cell DEM spanning 320x320 cells (`gw = 33`, `gstep = 10`, `gx0 = -64, gz0 = -64` so sectors (0..3,*,0..3) are strictly interior).
    let (gw, tw) = (33i32, 32i32);
    let gstep = 10i32;
    let gx0 = -64i32;
    let gz0 = -64i32;
    let mut b = Vec::new();
    for w in [0x3159_4142i32, gx0, gz0, 320, gstep, gw, gx0, gz0, 10, tw, 0, 0, 0, 0, 0, 0] {
        b.extend(w.to_le_bytes());
    }
    // High plateau (y = 200) everywhere EXCEPT one neighbor sample just past sector (0,0,0)'s x=63 boundary (i = 13 -> x = 66, j = 9 -> z = 26) at y = 0.
    for j in 0..gw {
        for i in 0..gw {
            let h: i16 = if i == 13 && j == 9 { 0 } else { 200 };
            b.extend(h.to_le_bytes());
        }
    }
    for _ in 0..(tw * tw) { b.extend(NONE.to_le_bytes()); }
    b.extend(vec![GRASS_HERE; (tw * tw) as usize]);
    b.extend(vec![0u8; (tw * tw) as usize]);
    let ptr = crate::bay::room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), ptr, b.len()); }
    assert_eq!(crate::bay::load(), 1);
    // Sector (0, 0, 0, lod=0) spans x=0..64, y=0..64, z=0..64; neighbor sample at x=66 (y=0) lies in interpolation halo -> MUST NOT short-circuit!
    assert!(!crate::bay::is_uniform_earth_sector(0, 0, 0, 0), "neighbor DEM sample in interpolation halo must block uniform EARTH fast-path");
    // Sector (2, 0, 2, lod=0) spans x=128..192, z=128..192, y=0..64 where every sample + halo is y=200 -> MUST short-circuit to uniform EARTH!
    assert!(crate::bay::is_uniform_earth_sector(2, 0, 2, 0), "deep interior sector below flat y=200 plateau must use uniform EARTH fast-path");
    // Under offline-tools, make_sector on (2, 0, 2, 0) also refreshes scratch so sector_top8 returns 513 (EARTH at y=63), not stale 0.
    assert_eq!(crate::make_sector(2, 0, 2, 0), 1);
    assert_eq!(crate::sector_top8(0, 0, 0, 64), (513 << 16) | crate::kinds::kind(crate::kinds::EARTH, crate::kinds::OWN) as u32);
    reset();
}

/// Single reads keep the whole columns they work out (#2590): the drive camera's rays by a wall met the same columns at
/// other cells every frame, and worked each one out anew. They answer as a column worked out there and then does, whatever
/// was read before, and a column read again higher up is not worked out again.
#[test]
fn kept_columns_answer_as_fresh_ones() {
    clear();
    STATE.with(|st| state_with_mut(&st.room, |r| *r = pack()));
    assert_eq!(load(), 1);
    // By the wall of the pack's house, in it, over the kerb and out on the road.
    let places: Vec<[i32; 2]> = (180..204).step_by(3).flat_map(|z| (250..310).step_by(7).map(move |x| [x, z])).collect();
    let fresh = |x: i32, y: i32, z: i32| STATE.with(|st| state_with_ref(&st.packs, |packs| kind_at(&column(packs, x, z, 1), x, y, z, 1)));
    let heights: Vec<i32> = (120..240).collect();
    let mut stands = 0;
    // (High ones first, which may leave the kerb out, then low ones, then all in a mixed order.)
    for pass in 0..3 {
        for (n, y) in heights.iter().rev().enumerate() {
            let y = match pass { 0 => *y, 1 => heights[n], _ => heights[(n * 37) % heights.len()] };
            for &[x, z] in &places {
                let k = kind_single(x, y, z);
                assert_eq!(k, fresh(x, y, z), "pass {pass}: ({x}, {y}, {z})");
                assert_eq!(solid_column_range(x, z, y, y + 2), (y..=y + 2).any(|y| fresh(x, y, z) != 0), "pass {pass}: from ({x}, {y}, {z}) up");
                stands += i32::from(k != 0);
            }
        }
    }
    assert!(stands > 1000, "{stands} cells stood");
    // Another generation of the packs: nothing kept is right any more, and each column is worked out once for all its cells.
    bump_gen();
    let before = crate::bodies::stats::column_builds();
    for y in heights.iter().rev() {
        for &[x, z] in &places {
            kind_single(x, *y, z);
        }
    }
    let built = crate::bodies::stats::column_builds().wrapping_sub(before) as usize;
    assert!(built <= 2 * places.len(), "{built} columns worked out for {} places", places.len());
    clear();
}

#[test]
fn coated_landmark_glass_carries_coat_and_bearing_across_lods_and_uncoated_does_not() {
    use crate::landmarks::{
        self as l, FLAG_COATED_GLASS, FLAG_HAS_NIGHT, FLAG_OWNS_ALL, LandmarkBrick, LandmarkPack, LandmarkVolume,
    };
    let tint = colour(14, 2);
    let glass = kind(GLASS, tint);
    let clear_glass = kind(GLASS, 0);
    let steel = kind(STEEL, WHITE);
    let core_concrete = kind(CONCRETE, grey(8));
    let turn_rad = 0.855_f32; // ~49 deg, rotated off world axes
    let turn_urad = (turn_rad * 1e6).round() as i32;
    let (cos_t, sin_t) = (turn_rad.cos(), turn_rad.sin());

    // Build a 0.8 m-voxel rounded-square tower (half-width 12 m, corner radius 6.6 m, height 40 m, hollow crown >= 32 m).
    let step_dm = 8u16;
    let s_vol = 0.8f32;
    let mut bricks: std::collections::BTreeMap<[i32; 3], [Kind; 64]> = std::collections::BTreeMap::new();
    let half = 12.0f32;
    let rad = half * 0.55;
    for vy in 0..50i32 {
        let y = (vy as f32 + 0.5) * s_vol;
        for vw in -16..16i32 {
            let w = (vw as f32 + 0.5) * s_vol;
            for vu in -16..16i32 {
                let u = (vu as f32 + 0.5) * s_vol;
                let (qu, qw) = (u.abs() - (half - rad), w.abs() - (half - rad));
                let d = (qu.max(0.0).hypot(qw.max(0.0))) + qu.max(qw).min(0.0) - rad;
                if d > 0.0 {
                    continue;
                }
                let k = if y >= 32.0 {
                    // Hollow 1-voxel crown shell.
                    if d > -0.9 { glass } else { 0 }
                } else if vy == 2 {
                    if d > -2.0 { clear_glass } else { core_concrete }
                } else if vy % 5 == 0 {
                    if d > -2.0 { steel } else { core_concrete }
                } else if d > -2.0 {
                    glass
                } else {
                    core_concrete
                };
                if k != 0 {
                    let bk = [vu.div_euclid(4), vy.div_euclid(4), vw.div_euclid(4)];
                    let bi = LandmarkBrick::bit_index(
                        vu.rem_euclid(4) as usize,
                        vy.rem_euclid(4) as usize,
                        vw.rem_euclid(4) as usize,
                    );
                    bricks.entry(bk).or_insert([0; 64])[bi] = k;
                }
            }
        }
    }
    let vol = LandmarkVolume::from_bricks(step_dm, bricks);
    let make_pack = |id: u32, coated: bool| LandmarkPack {
        id,
        flags: FLAG_OWNS_ALL | FLAG_HAS_NIGHT | if coated { FLAG_COATED_GLASS } else { 0 },
        reach: [-14.0, 0.0, -14.0, 14.0, 42.0, 14.0],
        night: [32.0, 40.0, half, half, 0.62, 0.8, 1.0, 0.95, 2.2, 0.0, 4.42, 3.0],
        volumes: vec![vol.clone()],
        owns_grid: None,
        surface_grid: None,
        tread_grid: None,
        mask_grid: None,
        decks: vec![],
        shapes: None,
        house: None,
    };

    let bearing_angle = |coat: u16| -> f32 {
        let code = (coat >> 8) as i32;
        assert!(code >= 1 && code <= 127, "expected non-zero bearing code, got {code}");
        (code - 1) as f32 * (std::f32::consts::PI / 127.0)
    };
    let ang_diff = |a: f32, b: f32| -> f32 {
        let d = (a - b).rem_euclid(std::f32::consts::PI);
        d.min(std::f32::consts::PI - d)
    };

    let tower_at = [320i32, 120i32, 320i32]; // cells (32 m, 12 m, 32 m), above ground=100 in pack()

    for coated in [true, false] {
        reset();
        landmarks(true);
        let id = if coated { 91 } else { 92 };
        let wire = make_pack(id, coated).encode_lnd1();
        assert_eq!(l::load(&wire), 1);
        assert_eq!(l::is_coated(id), coated);
        assert_eq!(hero(id, tower_at[0], tower_at[2], tower_at[1], turn_urad), 1);
        STATE.with(|st| state_with_mut(&st.room, |b| *b = pack()));
        assert_eq!(load(), 1);

        // Test at 10 cm (lod 0), 40 cm (lod 2), and 1.6 m (lod 4).
        let lod_sectors: [(u32, &[(i32, i32, i32)]); 3] = [
            (0, &[(6, 3, 6), (4, 3, 6)]),
            (2, &[(1, 0, 1), (1, 1, 1)]),
            (4, &[(0, 0, 0)]),
        ];
        for (lod, sectors) in lod_sectors {
            let size = 1i32 << lod;
            let mut coated_cells = 0usize;
            let mut raw_coloured_glass = 0usize;
            let mut lit_shaft = 0usize;
            let mut dark_shaft = 0usize;
            let mut crown_cells = 0usize;
            let mut flat_checked = 0usize;
            let mut corner_checked = 0usize;

            for &(sx, sy, sz) in sectors {
                let mut s = Scratch::new();
                s.finer = true;
                s.fine_detail = true;
                s.start(sx, sy, sz, lod);
                make(&mut s);

                for cy in 0..SIDE {
                    let wy = ((s.low[1] + cy as i32) << lod) + size / 2;
                    let y_up = (wy - tower_at[1]) as f32 * 0.1;
                    for cz in 0..SIDE {
                        let wz = ((s.low[2] + cz as i32) << lod) + size / 2;
                        for cx in 0..SIDE {
                            let wx = ((s.low[0] + cx as i32) << lod) + size / 2;
                            let dx = (wx - tower_at[0]) as f32 * 0.1;
                            let dz = (wz - tower_at[2]) as f32 * 0.1;
                            let u = dx * cos_t + dz * sin_t;
                            let w = -dx * sin_t + dz * cos_t;
                            let i = at(cx, cy, cz);
                            let k = s.cells[i];
                            let c = s.coat(i);
                            if u.abs() > 14.0 || w.abs() > 14.0 || y_up < 0.0 || y_up > 42.0 {
                                continue;
                            }
                            if material(k) == STEEL || (material(k) == GLASS && (k >> 8) == 0) {
                                assert_eq!(c, 0, "steel and clear glass must never be coated (lod={lod})");
                                continue;
                            }
                            if material(k) != GLASS {
                                continue;
                            }
                            let ci = (k >> 8) as u8;
                            if coated {
                                assert!(
                                    ci >= 248,
                                    "coated landmark glass must use window room code >= 248 (got {ci} at lod={lod})"
                                );
                                assert_eq!(c & 255, u16::from(tint), "coat must preserve glass colour (lod={lod})");
                                assert_ne!(c >> 8, 0, "coat must carry face bearing (lod={lod})");
                                coated_cells += 1;
                                if y_up >= 32.0 {
                                    assert_eq!(ci, 248, "crown glass above night[0] must stay dark room 248");
                                    crown_cells += 1;
                                } else if ci == 248 {
                                    dark_shaft += 1;
                                } else {
                                    assert!((249..=253).contains(&ci));
                                    lit_shaft += 1;
                                }
                                // Check bearing on +u flat (u near +11.6 m, |w| <= 2 m) matches rotated [cos_t, sin_t].
                                if u > 11.0 && w.abs() < 2.0 && y_up > 5.0 && y_up < 30.0 {
                                    let want = cos_t.atan2(sin_t).rem_euclid(std::f32::consts::PI);
                                    let got = bearing_angle(c);
                                    assert!(
                                        ang_diff(got, want) < 0.08,
                                        "flat bearing off at lod={lod}: got={got:.3} want={want:.3}"
                                    );
                                    flat_checked += 1;
                                }
                                // Check bearing on (+u, +w) 45-deg rounded corner matches rotated [cos_t - sin_t, sin_t + cos_t].
                                if u > 6.5 && w > 6.5 && (u - w).abs() < 1.2 && y_up > 5.0 && y_up < 30.0 {
                                    let nx = cos_t - sin_t;
                                    let nz = sin_t + cos_t;
                                    let want = nx.atan2(nz).rem_euclid(std::f32::consts::PI);
                                    let got = bearing_angle(c);
                                    assert!(
                                        ang_diff(got, want) < 0.16,
                                        "corner bearing off at lod={lod}: got={got:.3} want={want:.3}"
                                    );
                                    corner_checked += 1;
                                }
                            } else {
                                assert_eq!(ci, tint, "uncoated landmark glass must keep original colour (lod={lod})");
                                assert_eq!(c, 0, "uncoated landmark glass must carry no coat (lod={lod})");
                                raw_coloured_glass += 1;
                            }
                        }
                    }
                }

                if coated {
                    // Verify BMD2 encoding & store validation pass cleanly with the coated landmark sector.
                    unsafe extern "C" {
                        fn paged_make_sector(x: i32, y: i32, z: i32, level: u32, fine: u32) -> i32;
                        fn paged_packet() -> *const u32;
                    }
                    crate::ffi::fine_cells(1);
                    let n = unsafe { paged_make_sector(sx, sy, sz, lod, 0) };
                    assert!(n > 1, "paged_make_sector must emit a BMD2 packet for coated landmark at lod={lod}, got {n}");
                    let mut pkt = unsafe { std::slice::from_raw_parts(paged_packet(), n as usize) }.to_vec();
                    let mut store = crate::paged::Store::new(4 << 20);
                    pkt[2] = 1;
                    pkt[3] = 0;
                    store.apply(&pkt).expect("Store::apply must accept coated landmark BMD2 packet");

                    // Verify make_columns matches make() on glass columns.
                    let mut cols_mask = [0u64; SIDE];
                    for cz in 0..SIDE {
                        for cx in 0..SIDE {
                            if (0..SIDE).any(|cy| s.coat(at(cx, cy, cz)) != 0) {
                                cols_mask[cz] |= 1u64 << cx;
                            }
                        }
                    }
                    let mut sc = Scratch::new();
                    sc.finer = true;
                    sc.fine_detail = true;
                    sc.start(sx, sy, sz, lod);
                    assert!(make_columns(&mut sc, &cols_mask).is_some());
                    for cz in 0..SIDE {
                        if cols_mask[cz] == 0 { continue; }
                        for cx in 0..SIDE {
                            if (cols_mask[cz] >> cx) & 1 == 0 { continue; }
                            for cy in 0..SIDE {
                                let i = at(cx, cy, cz);
                                assert_eq!(sc.cells[i], s.cells[i], "make_columns cell mismatch at lod={lod}");
                                assert_eq!(sc.coat(i), s.coat(i), "make_columns coat mismatch at lod={lod}");
                            }
                        }
                    }
                } else {
                    assert!(!s.has_glass_tints(), "uncoated landmark must allocate zero glass tints at lod={lod}");
                }
            }

            if coated {
                assert!(coated_cells > 50, "expected coated glass cells at lod={lod}, got {coated_cells}");
                assert!(flat_checked > 0, "expected flat bearing samples at lod={lod}");
                assert!(corner_checked > 0, "expected corner bearing samples at lod={lod}");
                if lod >= 2 {
                    assert!(crown_cells > 0, "expected coated hollow crown cells at lod={lod}");
                    assert!(lit_shaft > 0 && dark_shaft > 0, "expected mix of lit & dark shaft rooms at lod={lod}");
                }
            } else {
                assert!(raw_coloured_glass > 50, "expected uncoated glass cells at lod={lod}");
            }
        }
    }
    reset();
}

/// #2855: `ground_cache`, `under_cache`, and `solid_cache` (for both `skipped_kerbs` and hero columns with
/// carved basements) must match uncached `column()` across every queried height.
#[test]
fn ground_under_and_skipped_kerb_solid_cache_match_column() {
    clear();
    begin();
    landmarks(true);
    let (gw, tw) = (41i32, 41i32);
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 400, 10, gw, 0, 0, 10, tw, 0, 0, 0, 0, 0, 0] {
        b.extend(w.to_le_bytes());
    }
    b.extend((0..gw * gw).flat_map(|i| (30i16 + (i % gw) as i16).to_le_bytes()));
    b.extend((0..tw * tw).flat_map(|i| (30i16 + (i % tw) as i16).to_le_bytes()));
    b.extend((0..tw * tw).map(|i| if (i % tw) % 3 == 0 { PAVEMENT } else { ROAD }));
    b.resize(b.len() + (tw * tw) as usize, 0);
    let to = room(b.len());
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), to, b.len()) };
    assert_eq!(load(), 1);

    // Place a house with a carved basement (`dug`) so hero `solid_cache` must not report `y <= g` as solid.
    let mut site = crate::houses::record::Site::level([200, 200], 0, 50);
    site.key = 9091;
    site.eave_2dm = 36;
    let raised = landmarks::raise(&[site]);
    assert_eq!(raised.len(), 1);
    let (hid, [hx, hz], hfoot, hturn) = raised[0];
    assert_eq!(hero(hid, hx, hz, hfoot, hturn), 1);

    // Query high air first (triggers `skipped_kerbs = true` in `kind_single_miss`), then verify low/ground/basement heights.
    for &(x, z) in &[(100, 100), (120, 150), (200, 200), (210, 210)] {
        let g1 = ground(x, z);
        let g2 = ground(x, z);
        assert_eq!(g1, g2, "ground cache must be repeatable at ({x},{z})");

        let _ = kind_single(x, g1 + 400, z);
        let air_bound = cached_air_above(x, z);
        for y in (g1 - 20)..=(g1 + 120) {
            let ks = kind_single(x, y, z);
            let ss = solid_single(x, y, z);
            let col_k = STATE.with(|st| {
                state_with_ref(&st.packs, |packs| {
                    let c = column(packs, x, z, 1);
                    kind_at(&c, x, y, z, 1)
                })
            });
            assert_eq!(ks, col_k, "kind_single mismatch after skipped_kerbs/hero cache at ({x},{y},{z})");
            assert_eq!(ss, col_k != 0, "solid_single mismatch at ({x},{y},{z})");
            if let Some(ab) = air_bound {
                if y > ab {
                    assert_eq!(col_k, 0, "cached_air_above={ab} violated by solid cell at ({x},{y},{z})");
                }
            }
        }
        for top_y in [g1 + 15, g1 + 5, g1 - 5] {
            let u1 = under(x, top_y, z, 40);
            let u2 = under(x, top_y, z, 40);
            assert_eq!(u1, u2, "under_cache mismatch at ({x},{top_y},{z})");
            let expected = STATE.with(|st| {
                state_with_ref(&st.packs, |packs| {
                    let c = column(packs, x, z, 1);
                    ((top_y - 39)..=top_y).rev().find(|&yy| kind_at(&c, x, yy, z, 1) != 0).map_or(i32::MIN, |yy| yy + 1)
                })
            });
            assert_eq!(u1, expected, "under() must match full column at ({x},{top_y},{z})");
        }
    }

    STATE.with(|st| state_with_mut(&st.heroes, |h| h.clear()));
    landmarks::raise(&[]);
    reset();
}

#[test]
fn transit_platforms_tp01_emit_raised_slab_safety_edge_guardrail_and_reject_malformed() {
    reset();
    // Build a flat ROAD tile spanning x=[0..320], z=[0..320], g=100, with one legacy baked
    // Dogpatch concrete cylinder rod (r=18) and one orphan post (r=7) inside the platform footprint,
    // plus an ordinary street lamp pole well outside the platform.
    let (gw, tw) = (33i32, 64i32);
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 320, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0] {
        b.extend(w.to_le_bytes());
    }
    for _ in 0..(gw * gw) {
        b.extend(100i16.to_le_bytes());
    }
    for _ in 0..(tw * tw) {
        b.extend(NONE.to_le_bytes());
    }
    b.extend(std::iter::repeat_n(ROAD, (tw * tw) as usize));
    b.extend(std::iter::repeat_n(grey(9), (tw * tw) as usize));
    // SFST trailer: 1 legacy cylinder slab rod inside platform + 1 legacy orphan post + 1 regular lamp outside.
    b.extend(b"SFST");
    b.extend(3u32.to_le_bytes());
    for rod in [
        [150, 102, 100, 150, 102, 200, 18, (CONCRETE as i32) | (7 << 8)],
        [160, 103, 150, 160, 113, 150, 7, (STEEL as i32) | (10 << 8)],
        [40, 100, 40, 40, 180, 40, 12, (STEEL as i32) | (9 << 8)],
    ] {
        for v in rod {
            b.extend(v.to_le_bytes());
        }
    }
    unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), room(b.len()), b.len()) };
    assert_eq!(load(), 1);

    // Encode KERB (1 open kerb segment) + TP01 (1 standard boarding island at x=[140..162], z=[80..220],
    // rise=2, west board edge at x=140, east guard rail at x=161) + SW01 (2 width bytes at tail).
    let mut k = Vec::new();
    for w in [0x4252_454bi32, 1, 1, 2] {
        k.extend(w.to_le_bytes());
    }
    k.extend(2u32.to_le_bytes());
    k.extend((20 * 4i32).to_le_bytes());
    k.extend((20 * 4i32).to_le_bytes());
    k.extend(0i16.to_le_bytes());
    k.extend((200 * 4i16).to_le_bytes());
    k.extend(b"TP01");
    k.extend(1u32.to_le_bytes());
    k.extend([4u8, 2u8, 1u8, 1u8]);
    for [x, z] in [[140i32, 80], [162, 80], [162, 220], [140, 220]] {
        k.extend(x.to_le_bytes());
        k.extend(z.to_le_bytes());
    }
    for v in [140i32, 220, 140, 80] {
        k.extend(v.to_le_bytes());
    }
    for v in [161i32, 80, 161, 220] {
        k.extend(v.to_le_bytes());
    }
    k.extend(b"SW01");
    k.extend([24u8, 0u8]);
    unsafe { std::ptr::copy_nonoverlapping(k.as_ptr(), room(k.len()), k.len()) };
    assert_eq!(kerbs(), 1, "KERB + TP01 + SW01 must load cleanly");

    // Even when mesh street furniture hides drawn rods, platform deck and guardrails stay solid & visible.
    furniture::set_drawn(false);

    // 1. Interior deck at (150, 150): raised 20 cm concrete (g+1..=g+2), air above, footing on deck.
    assert_eq!(kind_single(150, 101, 150), kind(CONCRETE, grey(6)));
    assert_eq!(kind_single(150, 102, 150), kind(CONCRETE, grey(5)));
    assert_eq!(kind_single(150, 103, 150), 0);
    assert!(solid_single(150, 102, 150));
    assert!(!solid_single(150, 103, 150));
    assert_eq!(footing(150, 150), (103, true, 0));

    // 2. Trackside boarding edge at (141, 150): Muni safety-yellow tactile cap at g+2, open air above.
    assert_eq!(kind_single(141, 102, 150), kind(CONCRETE, colour(4, 3)));
    assert_eq!(kind_single(141, 107, 150), 0);
    assert_eq!(kind_single(141, 112, 150), 0);

    // 3. Traffic-side steel guardrail at x=161:
    //    - Post station z=100 (along=20 -> multiple of 20): solid steel from g+3 to g+12.
    assert_eq!(kind_single(161, 103, 100), kind(STEEL, grey(10)));
    assert_eq!(kind_single(161, 108, 100), kind(STEEL, grey(10)));
    assert_eq!(kind_single(161, 112, 100), kind(STEEL, grey(10)));
    assert_eq!(kind_single(161, 113, 100), 0);
    //    - Mid-span z=110 (between posts): mid rail at g+7, top rail at g+12, open air at g+4 and g+9.
    assert_eq!(kind_single(161, 104, 110), 0);
    assert_eq!(kind_single(161, 107, 110), kind(STEEL, grey(10)));
    assert_eq!(kind_single(161, 109, 110), 0);
    assert_eq!(kind_single(161, 112, 110), kind(STEEL, grey(10)));
    //    - Legacy orphan post at (160, 150) is suppressed (air at g+8, not legacy steel).
    assert_eq!(kind_single(160, 108, 150), 0);

    // 4. Car lane outside the island at (185, 150): completely clear asphalt road and AABB early-out skips it.
    assert_eq!(kind_single(185, 101, 150), 0);
    assert!(!solid_single(185, 101, 150));
    STATE.with(|st| state_with_ref(&st.kerbs, |k| {
        assert!(k.platforms.near_sized(150, 150, 1));
        assert!(k.platforms.near_sized(164, 150, 1));
        assert!(!k.platforms.near_sized(165, 150, 1));
        assert!(!k.platforms.near_sized(185, 150, 1));
        assert!(!k.platforms.near_sized(150, 150, 16));
    }));

    // 5. Malformed TP01 payloads return -1 without panicking and leave existing platforms intact.
    for bad_tp in [
        b"TP01\x01\x00".as_slice(),                                          // truncated count
        b"TP01\x01\x00\x00\x00\x02\x02\x00\x00".as_slice(),                  // nv < 3
        b"TP01\x01\x00\x00\x00\x03\x00\x00\x00".as_slice(),                  // rise == 0
        b"TP01\x01\x00\x00\x00\x03\x0d\x00\x00".as_slice(),                  // rise > 12
    ] {
        let mut bad = Vec::new();
        for w in [0x4252_454bi32, 1, 0, 0] {
            bad.extend(w.to_le_bytes());
        }
        bad.extend_from_slice(bad_tp);
        unsafe { std::ptr::copy_nonoverlapping(bad.as_ptr(), room(bad.len()), bad.len()) };
        assert_eq!(kerbs(), -1, "malformed TP01 must be rejected cleanly");
    }
    // Existing platform remains intact after rejected payloads.
    assert_eq!(kind_single(150, 102, 150), kind(CONCRETE, grey(5)));

    furniture::set_drawn(true);
    reset();
}
