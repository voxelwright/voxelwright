//! A front of narrow bays has no wall of the usual length on the street, and a house behind a front garden has none at
//! all. Either may still get a real door, in a face of the bays or in a wall on open ground,
//! where somebody can walk from there to a kerb (#2580). Everything else about it stays closed.
use super::occupied::{rules, stage};
use super::*;
use admission::{Candidate, SurveyTile};
use building_rules::{PlanRecord, encode_plans, outline};

const EAVE: i32 = 260;
/// The house of every lot here: its front is at z 250, behind five metres of garden and a pavement from 150 to 200.
const HOUSE: [i32; 4] = [220, 250, 380, 400];

struct Lot {
    /// Corners and flags of the first building, then of a neighbour.
    house: Vec<[i32; 3]>,
    beside: Option<[i32; 4]>,
    class: fn(i32, i32) -> u8,
    ground: fn(i32, i32) -> i32,
}

fn street(_: i32, z: i32) -> u8 {
    if z < 150 { ROAD } else if z < 200 { PAVEMENT } else { YARD }
}

fn ring([x0, z0, x1, z1]: [i32; 4], front: i32) -> Vec<[i32; 3]> {
    vec![[x0, z0, front], [x1, z0, 1], [x1, z1, 1], [x0, z1, 1 | 4]]
}

impl Lot {
    fn plain() -> Self {
        Self { house: ring(HOUSE, 1), beside: None, class: street, ground: |_, _| 140 }
    }

    fn tile(&self) -> Vec<u8> {
        let (gw, tw) = (65, 128);
        let mut rings = vec![self.house.clone()];
        rings.extend(self.beside.map(|b| ring(b, 3)));
        let verts: usize = rings.iter().map(Vec::len).sum();
        let mut raw = Vec::new();
        let mut put = |v: &[i32]| v.iter().for_each(|n| raw.extend(n.to_le_bytes()));
        put(&[0x3159_4142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, rings.len() as i32, verts as i32, 0, 0]);
        for (z, x) in (0..gw).flat_map(|z| (0..gw).map(move |x| (z * 10, x * 10))) {
            raw.extend(((self.ground)(x, z) as i16).to_le_bytes());
        }
        let cells = || (0..tw * tw).map(|k| (k % tw * 5 + 2, k / tw * 5 + 2));
        let within = |x: i32, z: i32, r: &[[i32; 3]]| {
            let [xs, zs] = [0, 1].map(|i| r.iter().map(move |v| v[i]));
            (xs.clone().min() <= Some(x) && Some(x) < xs.max()) && (zs.clone().min() <= Some(z) && Some(z) < zs.max())
        };
        for (x, z) in cells() {
            raw.extend((if rings.iter().any(|r| within(x, z, r)) { EAVE as i16 } else { NONE }).to_le_bytes());
        }
        raw.extend(cells().map(|(x, z)| (self.class)(x, z)));
        raw.extend(cells().map(|_| 3u8));
        let mut first = 0;
        for r in &rings {
            let style = 32 | 30 << 8 | 1 << 16 | 7 << 24;
            for v in [first, r.len() as i32, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, style, 140] {
                raw.extend(v.to_le_bytes());
            }
            first += r.len() as i32;
        }
        for v in rings.iter().flatten().flatten() {
            raw.extend(v.to_le_bytes());
        }
        raw
    }

    fn fit(&self) -> Result<Candidate, &'static str> {
        reset();
        let tile = SurveyTile::read(&self.tile()).unwrap();
        let b = &tile.0.buildings[0];
        let key = crate::houses::record::key(b.low, b.high);
        assert_eq!(tile.fit(key, 0, EAVE).err(), Some("footprint"), "the street search opened a wall on open ground");
        let found = tile.fit_doorless(key, 0, EAVE);
        if let Ok(c) = &found {
            tile.placement(0, &c.row).unwrap_or_else(|why| panic!("a tile loses the door: {why}"));
            let last = *c.way.last().unwrap();
            assert_eq!(c.way[0], c.approach);
            assert_eq!(tile.0.surface(last[0], last[1]).0 & 7, PAVEMENT, "the walk stops at {last:?}, short of the street");
        }
        found
    }
}

/// One cell, from the single read, the worker's read and the collision alike.
fn read(x: i32, y: i32, z: i32) -> Kind {
    let cell = kind_single(x, y, z);
    assert_eq!(kind_single_paged(x, y, z), cell, "worker disagrees at {x} {y} {z}");
    assert_eq!(solid_single(x, y, z), cell != 0, "collision disagrees at {x} {y} {z}");
    cell
}

/// Walks the core's own cells on straight legs, a player 50 cm wide and 1.9 m tall. Steps are 20 cm at most.
fn walk(points: &[[i32; 2]], mut foot: i32) -> i32 {
    for leg in points.windows(2) {
        let [[x, z], [u, v]] = [leg[0], leg[1]];
        let n = 2 * (u - x).abs().max((v - z).abs()).max(1);
        for t in 0..=n {
            let on = |a: i32, b: i32| a + (f64::from((b - a) * t) / f64::from(n)).round() as i32;
            let [x, z] = [on(x, u), on(z, v)];
            foot = (foot - 2..=foot + 2).rev().find(|&y| read(x, y, z) != 0).unwrap_or_else(|| panic!("no footing at {x} {foot} {z}"));
            for (i, k) in (-2..=2).flat_map(|i| (-2..=2).map(move |k| (x + i, z + k))) {
                assert!((foot + 3..=foot + 19).all(|y| read(i, y, k) == 0), "blocked at {i} {k} over {foot}");
            }
        }
    }
    foot
}

fn install(raw: &[u8], row: PlanRecord, rules_first: bool) {
    reset();
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat();
    if rules_first {
        assert_eq!(rules(&on), 0);
    }
    stage(raw);
    assert_eq!(load(), 1);
    if !rules_first {
        assert_eq!(rules(&on), 0);
    }
}

#[test]
fn a_house_behind_a_garden_opens_to_the_street_and_to_every_floor() {
    let lot = Lot::plain();
    let c = lot.fit().expect("a level garden leads to the pavement");
    assert!(c.floors.len() >= 3);
    assert!((250..253).contains(&c.route[0][1]), "the door is in the front, not at {:?}", c.route[0]);
    let mut to_top = c.way.iter().rev().copied().chain(c.route[..3].iter().copied()).collect::<Vec<_>>();
    for _ in 1..c.floors.len() {
        to_top.extend_from_slice(&c.route[3..]);
        to_top.push(c.route[2]);
    }
    for first in [false, true] {
        install(&lot.tile(), c.row, first);
        assert_eq!(walk(&to_top, 141), *c.floors.last().unwrap());
        to_top.reverse();
        assert_eq!(walk(&to_top, *c.floors.last().unwrap()), 141);
        to_top.reverse();
        let mut scratch = Scratch::new();
        for (sx, sz) in [(4, 3), (3, 3), (4, 4), (5, 3)] {
            check_streamed_sector(&mut scratch, sx, 2, sz, 0);
        }
    }
    #[cfg(feature = "offline-tools")]
    {
        stage(&lot.tile());
        assert_eq!(check_building_tile(), 0, "the release check loses the door");
    }
    // Taking the plan out again leaves the garden and the wall as they were.
    let [x, z] = c.route[0];
    reset();
    stage(&lot.tile());
    assert_eq!(load(), 1);
    let plain: Vec<_> = (120..200).map(|y| [read(x, y, z), read(x, y, z - 3)]).collect();
    install(&lot.tile(), c.row, false);
    assert_ne!((120..200).map(|y| [read(x, y, z), read(x, y, z - 3)]).collect::<Vec<_>>(), plain);
    assert_eq!(rules(&PlaceRules::default().encode_wrl1()), 0);
    assert_eq!((120..200).map(|y| [read(x, y, z), read(x, y, z - 3)]).collect::<Vec<_>>(), plain);
    reset();
}

#[test]
fn a_door_over_the_garden_has_its_step_and_its_frame_and_nothing_else_stands_out() {
    // The garden rises 20 cm in its last metre, so the sill stands over all of it but a strip beside the wall.
    let lot = Lot { ground: |_, z| if z < 250 { 140 } else { 142 }, ..Lot::plain() };
    let c = lot.fit().expect("one step reaches this sill");
    assert_eq!(c.floors[0], 142);
    let inside = [c.route[0], c.route[1]];
    let points: Vec<_> = c.way.iter().rev().copied().chain(inside).collect();
    let before = |x: i32, y: i32, z: i32| {
        reset();
        stage(&lot.tile());
        assert_eq!(load(), 1);
        kind_single(x, y, z)
    };
    let x = c.route[0][0];
    assert_eq!(before(x, 142, 247), 0);
    install(&lot.tile(), c.row, false);
    assert_ne!(read(x, 142, 247), 0, "the landing is missing");
    assert_ne!(read(x + 7, 150, 249), 0, "the casing is missing");
    assert_eq!(walk(&points, 141), 142);
    for sx in 3..=5 {
        check_streamed_sector(&mut Scratch::new(), sx, 2, 3, 0);
    }
    // Outside the porch the wall has no projection, as before.
    for x in (HOUSE[0]..HOUSE[2]).filter(|u| (u - x).abs() > 10) {
        assert!((143..EAVE).all(|y| read(x, y, 246) == 0), "something stands out at {x}");
    }
    reset();
}

#[test]
fn a_yard_with_no_way_to_a_street_gets_no_door() {
    let closed: [(&str, Lot); 5] = [
        ("a strip of water", Lot { class: |x, z| if (210..225).contains(&z) { WATER_HERE } else { street(x, z) }, ..Lot::plain() }),
        ("a gap of half a metre", Lot {
            class: |x, z| if (210..225).contains(&z) && !(300..305).contains(&x) { WATER_HERE } else { street(x, z) },
            ..Lot::plain()
        }),
        ("a paved court without a road", Lot { class: |_, z| if (150..200).contains(&z) { PAVEMENT } else { YARD }, ..Lot::plain() }),
        ("a bank", Lot { ground: |_, z| if z < 220 { 110 } else { 140 }, ..Lot::plain() }),
        ("a wall right in front", Lot { beside: Some([100, 205, 500, 235]), ..Lot::plain() }),
    ];
    for (what, lot) in closed {
        let got = lot.fit();
        assert_eq!(got.as_ref().err(), Some(&"no-way-to-street"), "{what} was opened, by {:?}", got.as_ref().ok().map(|c| &c.way));
    }
    // The same strip with a gate that somebody fits through. The walk has to use it.
    let gate = Lot { class: |x, z| if (210..225).contains(&z) && !(340..360).contains(&x) { WATER_HERE } else { street(x, z) }, ..Lot::plain() };
    let c = gate.fit().expect("two metres of gate");
    install(&gate.tile(), c.row, false);
    walk(&c.way, 141);
    let crossing = c.way.windows(2).find(|w| w[0][1] >= 217 && w[1][1] <= 217).expect("it crosses the strip");
    assert!(crossing.iter().any(|p| (335..365).contains(&p[0])), "{:?}", c.way);
    reset();
}

#[test]
fn a_neighbours_garden_is_no_way_out() {
    // Only before the house next door does the strip leave a gate.
    let class = |x: i32, z: i32| if (210..225).contains(&z) && !(480..540).contains(&x) { WATER_HERE } else { street(x, z) };
    let alone = Lot { class, ..Lot::plain() };
    assert!(alone.fit().is_ok(), "with nobody next door this is one garden");
    let lot = Lot { beside: Some([400, 250, 600, 400]), class, ..Lot::plain() };
    assert_eq!(lot.fit().err(), Some("no-way-to-street"));
    reset();
}

#[test]
fn a_door_takes_the_side_that_is_nearest_a_street() {
    // The longest wall looks on a yard with a much longer way round.
    let lot = Lot {
        house: vec![[220, 250, 1], [320, 250, 1], [320, 420, 1], [220, 420, 1 | 4]],
        class: |x, z| if x > 560 { ROAD } else if x > 520 { PAVEMENT } else { street(x, z) },
        ..Lot::plain()
    };
    let c = lot.fit().expect("the front takes a door");
    assert!((250..253).contains(&c.route[0][1]), "the door is at {:?}", c.route[0]);
    reset();
}

#[test]
fn a_street_wall_keeps_every_other_wall_shut() {
    let lot = Lot::plain();
    let yard = lot.fit().unwrap();
    // The same house with its front on the street. A door marked in the side would be a yard door.
    let raw = Lot { house: ring(HOUSE, 3), ..Lot::plain() }.tile();
    let tile = SurveyTile::read(&raw).unwrap();
    let b = &tile.0.buildings[0];
    let own = &tile.0.verts[b.first..b.first + b.count];
    assert_eq!(tile.fit_doorless(yard.row.key, 0, EAVE).err(), Some("no-wall"));
    let row = PlanRecord { outline: outline(own), core: Some([222, 320]), ..yard.row };
    assert_ne!(plan::fit(b, own, 140, EAVE, row.core).map(|p| p.entrance().0), Some(3));
    // And an old kind of record cannot open a yard: a stair centre, or none at all.
    let tile = SurveyTile::read(&lot.tile()).unwrap();
    for core in [None, Some([300, 325])] {
        assert_eq!(tile.placement(0, &PlanRecord { core, ..yard.row }).err(), Some("copy-layout"));
    }
    reset();
}

#[test]
fn a_short_street_wall_does_not_block_the_door_beside_it() {
    // A porch of 1.5 m reaches the street line. It is too short for a door, and the front beside it is on open ground.
    let house = vec![[220, 250, 1], [300, 250, 1], [300, 235, 3], [315, 235, 1], [315, 250, 1], [380, 250, 1], [380, 400, 1], [220, 400, 1 | 4]];
    let lot = Lot { house, ..Lot::plain() };
    let c = lot.fit().expect("the front has eight metres beside the porch");
    assert!((250..253).contains(&c.route[0][1]), "the door is at {:?}", c.route[0]);
    install(&lot.tile(), c.row, true);
    walk(&c.way.iter().rev().copied().chain(c.route[..3].iter().copied()).collect::<Vec<_>>(), 141);
    check_streamed_sector(&mut Scratch::new(), 4, 2, 3, 0);
    reset();
}

/// A front of two bays with a face of `face` between slanted sides, straight on the pavement.
fn bays(face: i32, slant: i32) -> Vec<[i32; 3]> {
    let mut out = vec![[220, 206, 3]];
    let mut x = 228;
    for _ in 0..2 {
        out.extend([[x, 206, 3], [x + slant, 200, 3], [x + slant + face, 200, 3], [x + 2 * slant + face, 206, 3]]);
        x += 2 * slant + face + 12;
    }
    out.extend([[x, 206, 1], [x, 400, 1], [220, 400, 1 | 4]]);
    out
}

#[test]
fn a_front_of_narrow_bays_opens_in_one_face() {
    for (face, slant) in [(19, 6), (20, 10), (21, 3)] {
        let lot = Lot { house: bays(face, slant), ..Lot::plain() };
        let c = lot.fit().unwrap_or_else(|why| panic!("a face of {face} with sides of {slant}: {why}"));
        assert!((200..203).contains(&c.route[0][1]), "the door is at {:?}", c.route[0]);
        assert!(c.floors.len() >= 3);
        let mut to_top = c.way.iter().rev().copied().chain(c.route[..3].iter().copied()).collect::<Vec<_>>();
        for _ in 1..c.floors.len() {
            to_top.extend_from_slice(&c.route[3..]);
            to_top.push(c.route[2]);
        }
        for first in [false, true] {
            install(&lot.tile(), c.row, first);
            assert_eq!(walk(&to_top, 141), *c.floors.last().unwrap());
            let mut scratch = Scratch::new();
            for (sx, sz) in [(3, 2), (4, 2), (3, 3), (4, 3)] {
                check_streamed_sector(&mut scratch, sx, 2, sz, 0);
            }
        }
        #[cfg(feature = "offline-tools")]
        {
            stage(&lot.tile());
            assert_eq!(check_building_tile(), 0, "the release check loses the door");
        }
    }
    reset();
}

#[test]
fn a_face_too_narrow_for_the_casing_stays_shut() {
    // Shut every open wall too, so that only the faces are left.
    for (face, slant) in [(17, 6), (12, 8)] {
        let mut house = bays(face, slant);
        let n = house.len();
        house[n - 3..].iter_mut().for_each(|v| v[2] &= 4);
        assert_eq!(Lot { house, ..Lot::plain() }.fit().err(), Some("no-wall"), "{face}");
    }
    // Two square sides leave less than the hall between their walls.
    let mut house = bays(18, 0);
    let n = house.len();
    house[n - 3..].iter_mut().for_each(|v| v[2] &= 4);
    assert_eq!(Lot { house, ..Lot::plain() }.fit().err(), Some("footprint"));
    reset();
}

#[test]
fn a_lawn_is_a_way_to_the_street() {
    let strip: fn(i32, i32) -> u8 = |x, z| if (210..225).contains(&z) { GRASS_HERE } else { street(x, z) };
    let to_the_wall: fn(i32, i32) -> u8 = |x, z| if z >= 200 { GRASS_HERE } else { street(x, z) };
    for class in [strip, to_the_wall] {
        let lot = Lot { class, ..Lot::plain() };
        let c = lot.fit().expect("a lawn before the house");
        install(&lot.tile(), c.row, false);
        walk(&c.way.iter().rev().copied().chain(c.route[..3].iter().copied()).collect::<Vec<_>>(), 141);
    }
    reset();
}
