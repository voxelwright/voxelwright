//! Where the curb of a measured block face goes round what stands on its walk.

use super::*;

/// The tile's side, and how far its survey looks past its own edge, in cells.
const SIDE_OF: i32 = 600;
const COLLAR: i32 = 80;
/// The surveyed curb, the road north of it and the walk south.
const CURB: i32 = 300;

/// The tile from `gx0` of a 12 ft walk. A shop of `walls` is its ends along the street and how far back it stands from the
/// curb. A `trees` entry is a stem along the street and from the curb. What is `solid` of the lane (x and z) is no road.
fn street(gx0: i32, walls: &[[i32; 3]], trees: &[[i32; 2]], solid: Option<[i32; 4]>) -> Pack {
    let tw = (SIDE_OF + 2 * COLLAR) / 5;
    let (tx0, tz0) = (gx0 - COLLAR, -COLLAR);
    let class = (0..tw * tw).map(|i| {
        let (x, z) = (tx0 + i % tw * 5, tz0 + i / tw * 5);
        let shut = solid.is_some_and(|[a, b, c, d]| (a..b).contains(&x) && (c..d).contains(&z));
        if z < CURB && !shut { ROAD } else { PAVEMENT }
    }).collect();
    let corners = |&[a, b, back]: &[i32; 3]| [[a, CURB + back, 3], [b, CURB + back, 1], [b, CURB + 200, 1], [a, CURB + 200, 5]];
    let verts: Vec<_> = walls.iter().flat_map(corners).collect();
    let edge_len = walls.iter().flat_map(|w| [(w[1] - w[0]) as f32, (200 - w[2]) as f32, (w[1] - w[0]) as f32, (200 - w[2]) as f32]).collect();
    let buildings = walls.iter().enumerate().map(|(i, &[a, b, back])| Building {
        first: i * 4, count: 4, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None,
        storey: 30, module: 30, home: false, special: 0, ground_floor: 0, seed: 1, base: 100,
        has_surveyed_bays: false, guessed_wall: false, eave_med: 200, low: [a, CURB + back], high: [b, CURB + 200],
        traits: BuildingTraits::default(),
    }).collect();
    let pw = (SIDE_OF + 10 + (1 << PATCH) - 1) >> PATCH;
    let everywhere = |n: usize| PatchIndex::build((pw * pw) as usize, |push| {
        for patch in 0..pw * pw {
            for i in 0..n { push(patch as usize, i as u32); }
        }
    });
    let gw = SIDE_OF / 10 + 1;
    let mut p = Pack {
        gstep: 10, gw, gx0, gz0: 0, ground: vec![100; (gw * gw) as usize],
        tstep: 5, tw, tx0, tz0, top: vec![NONE; (tw * tw) as usize], class, tint: vec![grey(5); (tw * tw) as usize],
        buildings, verts, edge_len, near: everywhere(walls.len()),
        trunks: trees.iter().map(|&[x, back]| [x, CURB + back, 160, 1]).collect(), stems: everywhere(trees.len()),
        pw, lows: vec![100; 16], highs: vec![200; 16], bw: 4,
        ..Default::default()
    };
    let survey = Kerbs {
        verts: vec![[-2000 * 4, CURB * 4], [3000 * 4, CURB * 4]], polys: vec![(0, 2)], widths: vec![37, 0],
        bx0: -4, bz0: 0, bw: 10, bh: 1, bucket_offsets: (0..=10).collect(), bucket_segs: vec![0; 10],
        ..Default::default()
    };
    p.returns = walk_returns::Returns::new(&p, &survey);
    p
}

fn curb(p: &Pack, x: i32) -> f32 {
    p.return_offset(x as f32, CURB as f32, 0.)
}

// 24th Street east of Castro (#3233): the curb is straight in the survey and the city gives the whole face 12 ft, but
// each shop that stands forward had a bump of its own, and a tree a bulge of 1.4 m. The curb swung in and out four times.
#[test]
fn shops_along_a_measured_face_share_one_curb_line() {
    let shops = [[60, 105, 12], [105, 150, 22], [150, 180, 12], [180, 320, 35], [320, 480, 14]];
    let p = street(0, &shops, &[[417, 0]], None);
    let line: Vec<_> = (60..=450).map(|x| curb(&p, x)).collect();
    assert!(line.iter().all(|&by| (4. ..=8.).contains(&by)), "the curb comes back in, or bulges: {line:?}");
    let turns = line.windows(2).map(|w| w[1] - w[0]).filter(|d| d.abs() > 1e-4).collect::<Vec<_>>();
    let swings = turns.windows(2).filter(|w| w[0] * w[1] < 0.).count();
    assert!(swings <= 1, "the curb changes its mind {swings} times: {line:?}");
    assert_eq!(curb(&p, 0), 0., "the survey's own curb before the first shop");
    assert_eq!(curb(&p, 560), 0., "and after the last");
}

#[test]
fn a_shared_line_stops_at_an_island_and_at_a_long_open_front() {
    let shops = [[100, 200, 12], [290, 400, 12]];
    assert!(curb(&street(0, &shops, &[], None), 245) >= 4.);
    // A refuge that leaves the corner of the lane open would be joined to the walk.
    let island = Some([235, 255, CURB - 45, CURB - 30]);
    assert_eq!(curb(&street(0, &shops, &[], island), 245), 0.);
    assert_eq!(curb(&street(0, &[[60, 150, 12], [320, 400, 12]], &[], None), 235), 0.);
}

#[test]
fn a_curb_goes_round_a_tree_only_where_nobody_gets_behind_it() {
    let shop = |back: i32, tree: i32| street(0, &[[200, 400, back]], &[[300, tree]], None);
    // 1.3 m of walk behind the stem, then 90 cm.
    assert_eq!(curb(&shop(15, 1), 300), 0.);
    assert_eq!(curb(&shop(15, 5), 300), 14.);
    // The wall of the next shop takes the turn.
    let turn = street(0, &[[200, 306, 15], [306, 400, 11]], &[[300, 1]], None);
    assert_eq!(curb(&turn, 300), 14.);
}

// A tile holds the buildings that reach it and few of those beyond. A line that only one of the two tiles could see both
// ends of would be a step in the curb at their seam.
#[test]
fn both_tiles_beside_a_seam_have_the_same_line() {
    for (from, to) in [(590, 640), (560, 615), (585, 610), (555, 645), (590, 720)] {
        let held = |gx0: i32| {
            let shops = [[300, from, 12], [to, 900, 12]];
            shops.into_iter().filter(|s| s[1] > gx0 - 20 && s[0] < gx0 + SIDE_OF + 20).collect::<Vec<_>>()
        };
        let (west, east) = (street(0, &held(0), &[], None), street(SIDE_OF, &held(SIDE_OF), &[], None));
        for x in SIDE_OF - 4..=SIDE_OF + 4 {
            let (a, b) = (curb(&west, x), curb(&east, x));
            assert!((a - b).abs() < 1e-3, "a gap of {from}..{to}: {a} and {b} at {x}");
        }
    }
}

// The far end of a long line can be short of room, as at a corner. The near end still comes in over its own 3 m.
#[test]
fn each_end_of_a_line_comes_back_over_its_own_room() {
    let corner = Some([405, 440, CURB - 90, CURB]);
    let (open, cut) = (street(0, &[[200, 400, 12]], &[], None), street(0, &[[200, 400, 12]], &[], corner));
    assert!(curb(&open, 420) > 0. && curb(&cut, 420) == 0.);
    for x in 150..330 {
        assert!((curb(&open, x) - curb(&cut, x)).abs() < 1e-3, "{} and {} at {x}", curb(&open, x), curb(&cut, x));
    }
}
