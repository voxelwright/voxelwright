//! A front of narrow bays has no wall of the usual length on the street, and a house behind a front garden has none at
//! all. Either may still get a real door, in a face of the bays or in a wall on open ground,
//! where somebody can walk from there to a kerb (#2580). Everything else about it stays closed.
use super::occupied::{rules, stage};
use super::*;
use admission::{Around, Candidate, Streets, SurveyTile};
use building_rules::{PlanRecord, encode_plans, outline};

const EAVE: i32 = 260;
/// The house of every lot here: its front is at z 250, behind five metres of garden and a pavement from 150 to 200.
const HOUSE: [i32; 4] = [220, 250, 380, 400];

const SIDE: i32 = 640;
/// The road of `street`, before every house here.
const FRONT: &str = "public -5000 75 5000 75 75 100";

struct Lot {
    /// Corners and flags of the first building, then the neighbours.
    house: Vec<[i32; 3]>,
    beside: Vec<[i32; 4]>,
    class: fn(i32, i32) -> u8,
    ground: fn(i32, i32) -> i32,
    streets: Vec<&'static str>,
    /// Where one corner of the nine tiles lies, and those that the release does not have.
    corner: [i32; 2],
    missing: Vec<[i32; 2]>,
    /// A surveyed kerb along x at this z, with the pavement on the far side.
    kerb: Option<i32>,
}

fn street(_: i32, z: i32) -> u8 {
    if z < 150 { ROAD } else if z < 200 { PAVEMENT } else { YARD }
}

fn ring([x0, z0, x1, z1]: [i32; 4], front: i32) -> Vec<[i32; 3]> {
    vec![[x0, z0, front], [x1, z0, 1], [x1, z1, 1], [x0, z1, 1 | 4]]
}

impl Lot {
    fn plain() -> Self {
        Self { house: ring(HOUSE, 1), beside: vec![], class: street, ground: |_, _| 140, streets: vec![FRONT], corner: [0, 0], missing: vec![], kerb: None }
    }

    /// The tile with the front of the house.
    fn tile(&self) -> Vec<u8> {
        self.tile_at([0, 0])
    }

    /// Whether a tile has a part of an outline.
    fn held(&self, at: [i32; 2], outline: &[[i32; 3]]) -> bool {
        (0..2).all(|i| {
            let from = self.corner[i] + at[i] * SIDE;
            outline.iter().any(|v| v[i] < from + SIDE) && outline.iter().any(|v| v[i] > from)
        })
    }

    /// Everything is written in world cells. A tile has the outlines that it holds a part of, the house first.
    fn tile_at(&self, at: [i32; 2]) -> Vec<u8> {
        let (gw, tw) = (65, 128);
        let [ox, oz] = [0, 1].map(|i| self.corner[i] + at[i] * SIDE);
        let mut rings = vec![self.house.clone()];
        rings.extend(self.beside.iter().map(|&b| ring(b, 3)));
        rings.retain(|r| self.held(at, r));
        let verts: usize = rings.iter().map(Vec::len).sum();
        let mut raw = Vec::new();
        let mut put = |v: &[i32]| v.iter().for_each(|n| raw.extend(n.to_le_bytes()));
        put(&[0x3159_4142, 0, 0, 640, 10, gw, ox, oz, 5, tw, ox, oz, rings.len() as i32, verts as i32, 0, 0]);
        for (z, x) in (0..gw).flat_map(|z| (0..gw).map(move |x| (z * 10, x * 10))) {
            raw.extend(((self.ground)(ox + x, oz + z) as i16).to_le_bytes());
        }
        let cells = || (0..tw * tw).map(|k| (ox + k % tw * 5 + 2, oz + k / tw * 5 + 2));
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
        self.search(true)
    }

    fn search(&self, only_here: bool) -> Result<Candidate, &'static str> {
        self.with_neighbours(only_here, |_| {})
    }

    fn with_neighbours(&self, only_here: bool, apply: fn(&mut SurveyTile)) -> Result<Candidate, &'static str> {
        reset();
        if let Some(z) = self.kerb {
            assert_eq!(take_kerbs(&[(false, vec![[-600, z], [1200, z]])]), 1);
        }
        let steps = (-1..=1).flat_map(|k| (-1..=1).map(move |i| [i, k]));
        let tiles: Vec<_> = steps
            .filter(|at| !self.missing.contains(at))
            .map(|at| {
                let mut tile = SurveyTile::read(&self.tile_at(at)).unwrap();
                apply(&mut tile);
                (at, tile)
            })
            .collect();
        let copies: Vec<_> = tiles.iter().filter(|(at, _)| self.held(*at, &self.house)).map(|(_, t)| (t, 0)).collect();
        let b = &copies[0].0.0.buildings[0];
        let key = crate::houses::record::key(b.low, b.high);
        if only_here {
            for (tile, row) in &copies {
                assert!(tile.fit(key, *row, EAVE).is_err(), "the street search opened a wall on open ground");
            }
        }
        let streets = Streets::read(&format!("STREETS 1 {}\n{}", self.streets.len(), self.streets.join("\n"))).unwrap();
        let around = Around { tiles: tiles.iter().map(|(_, t)| t).collect(), streets: &streets };
        let found = SurveyTile::fit_copies(key, EAVE, &copies, Some(&around));
        if let Ok(c) = &found {
            for (tile, row) in &copies {
                tile.placement(*row, &c.row).unwrap_or_else(|why| panic!("a tile loses the door: {why}"));
            }
            assert_eq!(c.way[0], c.approach);
            let class = |[x, z]: [i32; 2]| tiles.iter().find(|(_, t)| t.0.holds(x, z)).map(|(_, t)| t.drawn(None, x, z).0);
            for p in &c.way {
                assert!((-3..=3).all(|k| (-3..=3).all(|i| class([p[0] + i, p[1] + k]).is_some())), "{p:?} is off the survey");
            }
            let last = *c.way.last().unwrap();
            assert_eq!(class(last), Some(PAVEMENT), "the walk stops at {last:?}, short of the street");
            assert!((1..=7).any(|n| [[n, 0], [-n, 0], [0, n], [0, -n]].iter().any(|d| class([last[0] + d[0], last[1] + d[1]]) == Some(ROAD))));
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
    install(&lot.tile(), c.row, true);
    let site = crate::bay::wall_survey::Site::new([SurveyTile::read(&lot.tile()).unwrap()]);
    assert!(site.survey(c.row.key).unwrap().yard);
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
        ("a wall right in front", Lot { beside: vec![[100, 205, 500, 235]], ..Lot::plain() }),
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
    let lot = Lot { beside: vec![[400, 250, 600, 400]], class, ..Lot::plain() };
    assert_eq!(lot.fit().err(), Some("no-way-to-street"));
    reset();
}

#[test]
fn a_landmark_keeps_its_garden_when_it_replaces_the_survey() {
    let lot = Lot {
        beside: vec![[400, 250, 600, 400]],
        class: |x, z| if (210..225).contains(&z) && !(480..540).contains(&x) { WATER_HERE } else { street(x, z) },
        ..Lot::plain()
    };
    let cleared = lot.with_neighbours(true, |tile| {
        if let Some(other) = tile.0.buildings.get_mut(1) {
            other.eave_med = i32::from(NONE);
        }
    });
    assert!(cleared.is_ok(), "a cleared lot has no neighbour");
    let replaced = lot.with_neighbours(true, |tile| {
        if let Some(other) = tile.0.buildings.get_mut(1) {
            tile.0.lot_edits.hide(1, other);
        }
    });
    assert_eq!(replaced.err(), Some("no-way-to-street"), "the only gate belongs to the landmark");
    reset();
}

#[test]
fn a_door_already_at_the_kerb_still_needs_room() {
    reset();
    let lot = Lot::plain();
    let tile = SurveyTile::read(&lot.tile()).unwrap();
    let streets = Streets::read(&format!("STREETS 1 1\n{FRONT}")).unwrap();
    let around = Around { tiles: vec![&tile], streets: &streets };
    let start = [300, 154];
    let search = approach::Approach::survey(&around, (&tile, 0), &[start]).unwrap();
    assert_eq!(search.way(start, |_, _| true), Some(vec![start]));
    assert_eq!(search.way(start, |_, _| false), None);
    reset();
}

#[test]
fn a_garden_beside_a_missing_tile_could_be_anybodys() {
    // The tiles meet at x 435, and next door begins 50 cm past that. The one gate in the strip is on our side of the seam
    // but nearer next door. The ditch before the seam keeps every walk off the other tile.
    let class = |x: i32, z: i32| {
        if (431..435).contains(&x) || (210..225).contains(&z) && !(412..430).contains(&x) { WATER_HERE } else { street(x, z) }
    };
    let next = [440, 250, 600, 400];
    let lot = |beside, missing| Lot { beside, class, corner: [435 - SIDE, 0], missing, ..Lot::plain() }.fit().map(|c| c.way);
    assert!(lot(vec![], vec![]).is_ok(), "with nobody next door this is one garden");
    assert_eq!(lot(vec![next], vec![]).err(), Some("no-way-to-street"));
    assert_eq!(lot(vec![next], vec![[1, 0]]).err(), Some("survey-edge"));
    reset();
}

/// A house 28 m behind the pavement of a lane, with open ground all the way.
fn far_back(_: i32, z: i32) -> u8 {
    if z < -30 { ROAD } else if z < 10 { PAVEMENT } else { YARD }
}

#[test]
fn a_building_past_the_end_of_the_walk_can_own_its_ground() {
    // It stands 36.6 m from the house, but 13 m from the ground at the far end of the walk.
    let across = [220, -300, 380, -116];
    let corner = [0, -115];
    // The asphalt ends at -30. With the road centre at -80 the last cell
    // (-30.5) lies outside the street. At -78 it belongs to this road.
    let outside = Lot { corner, class: far_back, streets: vec!["public -5000 -80 5000 -80 48 115"], ..Lot::plain() };
    assert_eq!(outside.fit().err(), Some("no-way-to-street"));
    let lot = |beside, missing| Lot { beside, corner, missing, class: far_back, streets: vec!["public -5000 -78 5000 -78 48 115"], ..Lot::plain() };
    assert!(lot(vec![], vec![]).fit().is_ok(), "open ground with nobody else");
    assert_eq!(lot(vec![across], vec![]).fit().err(), Some("no-way-to-street"));
    // It lies wholly in a tile that no walk enters. Without the tile nobody can say whose the ground is.
    assert_eq!(lot(vec![across], vec![[0, -1]]).fit().err(), Some("survey-edge"));
    reset();
}

#[test]
fn a_missing_tile_too_far_to_matter_changes_nothing() {
    // The corner of it is 30 m from the house. All ground on the walk is nearer the house than that.
    let corner = [0, 700 - SIDE];
    let whole = Lot { corner, ..Lot::plain() }.fit().unwrap();
    let c = Lot { corner, missing: vec![[-1, 1], [0, 1], [1, 1]], ..Lot::plain() }.fit().expect("the walk is on the other side");
    assert_eq!((c.row, c.way), (whole.row, whole.way));
    reset();
}

#[test]
fn a_door_takes_the_side_that_is_nearest_a_street() {
    // The longest wall looks on a yard with a much longer way round.
    let lot = Lot {
        house: vec![[220, 250, 1], [320, 250, 1], [320, 420, 1], [220, 420, 1 | 4]],
        class: |x, z| if x > 560 { ROAD } else if x > 520 { PAVEMENT } else { street(x, z) },
        streets: vec![FRONT, "public 640 160 640 5000 80 100"],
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
    let front = Lot { house: ring(HOUSE, 3), ..Lot::plain() };
    assert_eq!(front.search(false).err(), Some("no-wall"));
    let tile = SurveyTile::read(&front.tile()).unwrap();
    let b = &tile.0.buildings[0];
    let own = &tile.0.verts[b.first..b.first + b.count];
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

#[test]
fn the_same_house_can_have_different_eave_words_across_the_seam() {
    reset();
    let lot = Lot { corner: [240 - SIDE, 0], ..Lot::plain() };
    let left = SurveyTile::read(&lot.tile_at([0, 0])).unwrap();
    let mut right = SurveyTile::read(&lot.tile_at([1, 0])).unwrap();
    let streets = Streets::read(&format!("STREETS 1 1\n{FRONT}")).unwrap();
    let start = [300, 244];
    let path = |tile: &SurveyTile| {
        let around = Around { tiles: vec![&left, tile], streets: &streets };
        approach::Approach::survey(&around, (&left, 0), &[start]).unwrap().way(start, |_, _| true)
    };
    let quiet = path(&right).expect("the entrance is in the second tile");
    // Clipped roof measurements can change the eave of the opposite wall
    // without moving a single corner or changing which walls face a street.
    right.0.verts[2][2] |= EAVE << 7;
    assert_eq!(path(&right), Some(quiet));
    // A different outline can have the very same bounds and corner count.
    // It remains a separate owner of the ground before its walls.
    right.0.verts[2][0] -= 10;
    assert_eq!(path(&right), None);
    reset();
}

#[test]
fn a_seam_between_the_house_and_the_street_changes_nothing() {
    let whole = Lot::plain().fit().unwrap();
    // The tiles meet at z 220, in the garden. One has the house and the other the street.
    let corner = [0, 220 - SIDE];
    let split = Lot { corner, ..Lot::plain() };
    let c = split.fit().expect("the same garden in two tiles");
    assert_eq!((c.row, &c.floors, c.approach, c.route), (whole.row, &whole.floors, whole.approach, whole.route));
    assert_eq!(c.way, whole.way);
    // Without the tile of the street nobody knows what lies past the seam.
    let cut = Lot { corner, missing: vec![[0, 0]], ..Lot::plain() };
    assert_eq!(cut.fit().err(), Some("survey-edge"));
    reset();
}

/// A second public street behind the house, 1 m further from it than the one in front.
fn both_sides(x: i32, z: i32) -> u8 {
    if z >= 530 { ROAD } else if z >= 480 { PAVEMENT } else { street(x, z) }
}

#[test]
fn a_street_behind_does_not_hide_a_nearer_one_past_the_seam() {
    let streets = vec![FRONT, "public -5000 600 5000 600 70 100"];
    let corner = [0, 220 - SIDE];
    let lot = |missing| Lot { class: both_sides, streets: streets.clone(), corner, missing, ..Lot::plain() };
    let c = lot(vec![]).fit().unwrap();
    assert!((250..253).contains(&c.route[0][1]), "the door is at {:?}", c.route[0]);
    assert_eq!(lot(vec![[0, 0]]).fit().err(), Some("survey-edge"), "the way round the back was taken for the shortest");
    reset();
}

#[test]
fn the_gap_between_two_houses_of_the_next_street_is_theirs() {
    // Only the back wall looks on open ground, straight at a gap of six metres that leads to the next street.
    let mut house = ring(HOUSE, 0);
    house[1][2] = 0;
    house[3][2] = 4;
    let class: fn(i32, i32) -> u8 = |_, z| if z >= 650 { ROAD } else if z >= 600 { PAVEMENT } else { YARD };
    let lot = |beside| Lot { house: house.clone(), beside, class, streets: vec!["public -5000 725 5000 725 75 100"], ..Lot::plain() };
    let c = lot(vec![]).fit().expect("one open yard down to the street");
    assert!((397..401).contains(&c.route[0][1]), "the door is at {:?}", c.route[0]);
    assert_eq!(lot(vec![[100, 450, 270, 600], [330, 450, 500, 600]]).fit().err(), Some("no-way-to-street"));
    reset();
}

#[test]
fn an_aisle_behind_the_house_is_no_street() {
    // It is nearer than the street, and the bake gives it a paved rim as well.
    let class: fn(i32, i32) -> u8 = |x, z| if z >= 470 { ROAD } else if z >= 440 { PAVEMENT } else { street(x, z) };
    let lot = |aisle, class: fn(i32, i32) -> u8| Lot { class, streets: vec![FRONT, aisle], ..Lot::plain() };
    let c = lot("private -5000 490 5000 490 20 115", class).fit().unwrap();
    assert!((250..253).contains(&c.route[0][1]), "the door is at {:?}", c.route[0]);
    let c = lot("public -5000 490 5000 490 20 115", class).fit().unwrap();
    assert!((397..401).contains(&c.route[0][1]), "a public street there is nearer, not {:?}", c.route[0]);
    // With the aisle alone there is no way out, and a road that the graph does not know is not public either.
    let only: fn(i32, i32) -> u8 = |_, z| if z >= 470 { ROAD } else if z >= 440 { PAVEMENT } else { YARD };
    assert_eq!(lot("private -5000 490 5000 490 20 115", only).fit().err(), Some("no-way-to-street"));
    // The road begins at z = 470.5. Its asphalt must be inside the street's actual half-width.
    for (z, open) in [(518, true), (519, false), (585, false), (587, false), (900, false)] {
        let road: &'static str = format!("public -5000 {z} 5000 {z} 48 115").leak();
        assert_eq!(lot(road, only).fit().is_ok(), open, "a street at {z}");
    }
    reset();
}

#[test]
fn ground_as_near_an_aisle_as_a_street_is_not_public() {
    let [street, aisle] = ["public -5000 75 5000 75 75 100", "private -5000 75 5000 75 75 100"];
    for streets in [vec![street, aisle], vec![aisle, street]] {
        assert_eq!(Lot { streets, ..Lot::plain() }.fit().err(), Some("no-way-to-street"));
    }
    reset();
}

#[test]
fn a_walk_above_the_road_is_no_kerb() {
    // The pavement ends at a retaining wall, three metres over the road.
    let lot = Lot { ground: |_, z| if z < 150 { 110 } else { 140 }, ..Lot::plain() };
    assert_eq!(lot.fit().err(), Some("no-way-to-street"));
    reset();
}

#[test]
fn the_walk_ends_at_the_surveyed_kerb() {
    // The bake has the road up to z 150. The survey puts the kerb a metre nearer, and the game draws that.
    // A public road with room for that correction follows it. The painted
    // pavement of the narrower street cannot vouch for the extra metre.
    let street = |kerb| Lot { kerb, streets: vec!["public -5000 75 5000 75 85 100"], ..Lot::plain() };
    let raw = street(None).fit().unwrap();
    let c = street(Some(160)).fit().unwrap();
    assert_eq!(Lot { kerb: Some(160), ..Lot::plain() }.fit().err(), Some("no-way-to-street"));
    let [was, now] = [&raw, &c].map(|c| c.way.last().unwrap()[1]);
    assert!((153..=157).contains(&was) && (163..=167).contains(&now), "{was} {now}");
    reset();
}

#[test]
fn a_street_list_is_whole_or_nothing() {
    let read = |text: &str| Streets::read(text).is_some();
    assert!(read("STREETS 1 1\npublic 0 0 9 0 48 115\n") && read("STREETS 1 0\n"));
    for bad in [
        "", "STREETS 2 0\n", "STREETS 1 2\npublic 0 0 9 0 48 115\n", "STREETS 1 1\nservice 0 0 9 0 48 115\n",
        "STREETS 1 1\npublic 0 0 9 0 48\n", "STREETS 1 1\npublic 0 0 9 0 48 115 7\n", "STREETS 1 1\npublic 0 0 9 0 48 20\n",
        "STREETS 1 1\npublic 0 0 9 x 48 115\n",
    ] {
        assert!(!read(bad), "{bad:?}");
    }
}
