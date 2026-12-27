//! A crown of sloped planes has to be the same roof to a player, the streaming worker, the walkers' map, a distant block
//! and the release check, and give way to the survey whenever the building is not the one it was made for.
use super::*;
use crate::bay::building_rules::{PlanRecord, Tier, Tower, encode_plans, encode_towers, outline};
use crate::bay::crowns::{Chain, Crown, Plane, encode_crowns};

const PODIUM: i32 = 228;
const PLANT: i32 = 240;
const WING: i32 = 400;
const RIDGE: i32 = 657;
/// The shaft and the plant room, and where the wing along the whole east side starts.
const SHAFT: [i32; 4] = [245, 245, 335, 355];
const ROOM: [i32; 4] = [210, 210, 230, 230];
const EAST: i32 = 370;
/// One down for two along.
const PITCH: i32 = 2048;

/// The 20 m block of `pack()`: a podium, a shaft with a ridge along x and two pitches, a flush wing and a low plant room.
fn crown(south: i32) -> Crown {
    let walls = |[x, z, u, v]: [i32; 4]| [[x, z], [u, z], [u, v], [x, v]].map(|p| p.map(|d| (d - 195) / 5));
    let [a, b, c, d] = walls(SHAFT);
    let ridge = [21, 21];
    let room = walls(ROOM);
    Crown {
        key: crate::houses::record::key([200, 200], [400, 400]),
        base: 140,
        root: vec![[200, 200, 3], [400, 200, 1], [400, 400, 1], [200, 400, 5]],
        origin: [39, 39],
        size: [42, 42],
        planes: [(PODIUM, 0), (RIDGE, PITCH), (RIDGE, -south), (WING, 0), (PLANT, 0)]
            .map(|(top, z)| Plane { top, slope: [0, z] })
            .to_vec(),
        side: vec![(0, 0)],
        chains: vec![
            // The first plane named is towards +x of a wall that runs towards +z.
            Chain { sides: [0, 1], points: vec![[a[0], ridge[1]], a, b, [b[0], ridge[1]]] },
            Chain { sides: [0, 2], points: vec![[c[0], ridge[1]], c, d, [d[0], ridge[1]]] },
            Chain { sides: [1, 2], points: vec![[a[0], ridge[1]], [b[0], ridge[1]]] },
            Chain { sides: [3, 0], points: vec![[35, 0], [35, 42]] },
            Chain { sides: [0, 4], points: vec![room[0], room[1], room[2], room[3], room[0]] },
        ],
    }
}

fn within([x, z, u, v]: [i32; 4], px: i32, pz: i32) -> bool {
    (x..u).contains(&px) && (z..v).contains(&pz)
}

/// The roof as the numbers above say it, without the crown's own reader.
fn roof(x: i32, z: i32) -> i32 {
    if within(SHAFT, x, z) {
        let off = f64::from(z) + 0.5 - 300.0;
        (f64::from(RIDGE) - off.abs() / 2.0 + 0.5).floor() as i32
    } else if x >= EAST {
        WING
    } else if within(ROOM, x, z) {
        PLANT
    } else {
        PODIUM
    }
}

fn plain() -> Vec<u8> {
    PlaceRules::default().encode_wrl1()
}

fn with(sections: &[&[u8]]) -> Vec<u8> {
    [&plain()[..], &sections.concat()].concat()
}

fn section(south: i32) -> Vec<u8> {
    encode_crowns([&crown(south)]).unwrap()
}

fn stage(bytes: &[u8]) {
    STATE.with(|st| *st.room.borrow_mut() = bytes.to_vec());
}

fn rules(bytes: &[u8]) -> i32 {
    stage(bytes);
    load_rules()
}

/// The block on level ground, as raw survey or cooked.
fn survey() -> Vec<u8> {
    let mut raw = pack();
    for height in raw[64..64 + 65 * 65 * 2].chunks_exact_mut(2) {
        height.copy_from_slice(&140i16.to_le_bytes());
    }
    raw
}

fn load_tile(cooked: bool) {
    stage(&survey());
    if cooked {
        assert!(cook(true) > 0);
        STATE.with(|st| *st.room.borrow_mut() = st.cooked.borrow().clone());
    }
    assert_eq!(load(), 1);
}

fn read(x: i32, y: i32, z: i32) -> Kind {
    let cell = kind_single(x, y, z);
    assert_eq!(kind_single_paged(x, y, z), cell, "worker disagrees at {x} {y} {z}");
    assert_eq!(solid_single(x, y, z), cell != 0, "collision disagrees at {x} {y} {z}");
    cell
}

fn samples() -> Vec<Kind> {
    let at = [(205, 225), (220, 220), (246, 284), (290, 300), (334, 322), (371, 390), (398, 205)];
    at.into_iter().flat_map(|(x, z)| (150..700).step_by(3).map(move |y| read(x, y, z))).collect()
}

#[test]
fn a_crown_is_exact_in_both_load_orders_and_leaves_nothing_behind() {
    let on = with(&[&section(PITCH)]);
    let mut reference = None;
    for cooked in [false, true] {
        reset();
        assert_eq!(rules(&plain()), 0);
        load_tile(cooked);
        let (old, old_span, old_bytes) = (samples(), span(4, 4, 0), packs_mem().1);
        assert_eq!(rules(&on), 0);
        let held = crown(PITCH).shape().unwrap().heap_bytes();
        assert!(packs_mem().1 >= old_bytes + held, "a crown's memory goes uncounted");
        for z in (200..400).step_by(3) {
            for x in 200..400 {
                let top = roof(x, z);
                assert_eq!(column_built(x, z).1, top, "{x} {z}");
                assert_eq!(footing(x, z).0, top + 1, "{x} {z}");
                assert_eq!(material(kind_single(x, top, z)), ROOFING, "{x} {z}");
                assert_eq!(kind_single(x, top + 1, z), 0, "something stands on the roof at {x} {z}");
            }
        }
        assert!(span(4, 4, 0).1 >= 10);
        let new = samples();
        assert_ne!(old, new);
        assert_eq!(&new, reference.get_or_insert_with(|| new.clone()));
        // A bad reload changes nothing.
        for bad in [&on[..on.len() - 1], &[&on[..], &section(PITCH)].concat()] {
            assert_eq!(rules(bad), -1);
            assert_eq!(samples(), new);
        }
        assert_eq!(rules(&plain()), 0);
        assert_eq!((samples(), span(4, 4, 0)), (old, old_span));
        clear();
        assert_eq!(rules(&on), 0);
        load_tile(cooked);
        assert_eq!(samples(), new);
    }
    reset();
}

#[test]
fn a_building_has_one_measured_roof_and_only_the_one_made_for_it() {
    reset();
    let c = crown(PITCH);
    let on = with(&[&section(PITCH)]);
    load_tile(false);
    let old = samples();
    let tiers = vec![Tier { parent: None, top: 300, ring: vec![] }];
    let tower = encode_towers(&[Tower { key: c.key, base: c.base, root: c.root.clone(), tiers }]).unwrap();
    let mut site = crate::houses::Site::level([2000, 2000], 0, 140);
    site.key = c.key;
    let house = crate::houses::record::encode(&[site]);
    assert_eq!(rules(&with(&[&house])), 0, "the house alone has to load, or it proves nothing below");
    assert_eq!(rules(&on), 0);
    let new = samples();
    let crown_bytes = section(PITCH);
    for other in [&tower, &house] {
        for both in [[&other[..], &crown_bytes], [&crown_bytes, &other[..]]] {
            assert_eq!(rules(&with(&both)), -1, "two sections built the same lot");
            assert_eq!(samples(), new);
        }
    }
    // The same bounds with one other corner, and the same outline on another foundation.
    let mut corner = c.clone();
    corner.root[1][1] += 10;
    let base = Crown { base: 141, ..c };
    for wrong in [corner, base] {
        assert_eq!(rules(&with(&[&encode_crowns([&wrong]).unwrap()])), 0);
        assert_eq!(samples(), old);
    }
    reset();
}

#[test]
fn only_walls_that_hold_a_storey_have_windows() {
    reset();
    assert_eq!(rules(&with(&[&section(PITCH)])), 0);
    load_tile(true);
    let [x, z, u, v] = SHAFT;
    // A wall's outermost column, the way along it and the way in.
    let glass = |[x, z]: [i32; 2], [dx, dz]: [i32; 2], [ix, iz]: [i32; 2], long: i32, from: i32, to: i32| {
        let mut n = 0;
        for along in 5..long - 5 {
            for y in from..to {
                let at = |d: i32| kind_single(x + along * dx + d * ix, y, z + along * dz + d * iz);
                assert_eq!(at(-1), 0, "nothing hangs in front of a wall");
                assert_ne!(material(at(5)), GLASS, "a window inside the building");
                assert!((0..3).any(|d| at(d) != 0), "a hole through the wall at {along} {y}");
                n += usize::from((0..3).any(|d| material(at(d)) == GLASS));
            }
        }
        n
    };
    for (at, along, inward, long) in [
        ([x, z], [1, 0], [0, 1], u - x),
        ([x, v - 1], [1, 0], [0, -1], u - x),
        ([x, z], [0, 1], [1, 0], v - z),
        ([u - 1, z], [0, 1], [-1, 0], v - z),
    ] {
        assert!(glass(at, along, inward, long, 300, 364) > 50, "a blank shaft at {at:?} along {along:?}");
    }
    assert!(glass([EAST, 200], [0, 1], [1, 0], 200, 300, 364) > 50, "a blank wing");
    let [x, z, u, v] = ROOM;
    assert_eq!(glass([x, z], [1, 0], [0, 1], u - x, PODIUM + 1, PLANT), 0);
    assert_eq!(glass([u - 1, z], [0, 1], [-1, 0], v - z, PODIUM + 1, PLANT), 0);
    // The ridge is no wall, and neither is the riser from one row of roof to the next.
    for z in 260..345 {
        assert!((RIDGE - 30..=roof(290, z)).all(|y| material(kind_single(290, y, z)) != GLASS), "a window in the roof at {z}");
    }
    let mut s = Scratch::new();
    for lod in 0..=3 {
        for sx in [3, 4, 5, 6] {
            for sy in [3, 5, 9, 10] {
                check_streamed_sector(&mut s, sx >> lod, sy >> lod, 4 >> lod, lod);
            }
        }
    }
    reset();
}

#[test]
fn trim_ends_where_each_side_of_the_crown_does() {
    reset();
    assert_eq!(rules(&with(&[&section(PITCH)])), 0);
    load_tile(false);
    STATE.with(|st| {
        let packs = st.packs.borrow();
        let b = &packs[0].buildings[0];
        // Any survey eave, the wing's too, would leave a cornice across the podium's open air.
        assert_eq!([0, 1, 2, 3].map(|side| b.facade_top(b.first + side, 260)), [PODIUM, WING, PODIUM, PODIUM]);
        let beside = |x| match column(&packs, x, 198, 1).what {
            What::By(_, _, roof, stepped, _) => (roof, stepped),
            _ => panic!("no wall beside {x}"),
        };
        assert_eq!([beside(300), beside(385)], [(PODIUM, false), (WING, false)]);
    });
    let hit = |y| (260..320).step_by(2).any(|x| (0..3).any(|d| crate::bay::upper_rooms::upper_window_at(x, y, SHAFT[1] + d).is_some()));
    assert!((PODIUM + 4..600).step_by(9).all(|y| !hit(y)), "the street wall's room answers on the shaft");
    reset();
}

/// The walkers' map finds the same roof as everything else, and no floor above it.
#[test]
fn walkers_stand_on_the_crown_and_nowhere_above_it() {
    use crate::nav::heightfield::{TILE_CELLS, TILE_COLS, col_center};
    reset();
    assert_eq!(rules(&with(&[&section(PITCH)])), 0);
    load_tile(false);
    let (tx, tz) = (290 / TILE_CELLS, 290 / TILE_CELLS);
    let (spans, counts) = extract_nav_spans(tx, tz, 100, 720, 100);
    assert!(counts.iter().all(|&n| n == 1), "a roof with two floors, or none");
    for s in spans {
        let col = usize::from(s.col);
        let [x, z] = [col_center(tx, col % TILE_COLS), col_center(tz, col / TILE_COLS)];
        assert_eq!(s.y, roof(x, z) + 1, "{x} {z}");
        assert!(solid_single(x, s.y - 1, z) && !solid_single(x, s.y, z));
        assert!(!solid_column_range(x, z, s.y, s.y + 30));
    }
    reset();
}

fn blocks() -> Vec<u8> {
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 640, 20, 33, 0, 0, 20, 32, 0, 0, 0, 0, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    bytes.extend(std::iter::repeat_n(110i16.to_le_bytes(), 33 * 33).flatten());
    bytes.extend(std::iter::repeat_n(260i16.to_le_bytes(), 32 * 32).flatten());
    let mut class = vec![BUILT | YARD; 32 * 32];
    class[13 * 32 + 15] = YARD;
    bytes.extend(class);
    bytes.extend(std::iter::repeat_n(3u8, 32 * 32));
    bytes
}

#[test]
fn distant_blocks_take_the_roof_at_their_own_middle() {
    let on = with(&[&section(PITCH)]);
    for cold in [false, true] {
        reset();
        if cold {
            assert_eq!(rules(&on), 0);
        }
        stage(&blocks());
        assert_eq!(load(), 1);
        if !cold {
            assert_eq!(rules(&on), 0);
        }
        for z in (210..400).step_by(20) {
            for x in (210..400).step_by(20) {
                let open = (x, z) == (310, 270);
                let top = roof(x, z);
                assert_eq!(column_built(x, z).1, if open { 110 } else { top }, "{x} {z}");
                assert_eq!(read(x, top, z) == 0, open);
                assert_eq!(read(x, top + 1, z), 0);
            }
        }
        assert_eq!(column_built(425, 300).1, 260);
        assert!(span(4, 4, 0).1 >= 10);
        assert_eq!(rules(&plain()), 0);
        assert_eq!(column_built(290, 300).1, 260);
    }
    // A landmark on the lot takes the crown away, and gives it back.
    landmarks(true);
    assert_eq!(rules(&on), 0);
    let mut landmark = landmarks::a_bridge(37);
    landmark.flags |= landmarks::FLAG_OWNS_ALL;
    stage(&landmark.encode_lnd1());
    assert_eq!(crate::world_landmark_load(), 1);
    assert_eq!(column_built(290, 310).1, roof(290, 310));
    assert_eq!(hero(37, 300, 300, 110, 0), 1);
    let top = || STATE.with(|st| st.packs.borrow()[0].mass(290, 310, 110, 3).unwrap().0);
    assert_eq!(top(), 260);
    #[cfg(feature = "offline-tools")]
    assert_eq!(check(&pack()), -1, "a covered crown passed the release check");
    assert_eq!(crate::world_landmark_drop(37), 1);
    assert_eq!(top(), roof(290, 310));
    reset();
}

#[cfg(feature = "offline-tools")]
fn check(tile: &[u8]) -> i32 {
    stage(tile);
    check_building_tile()
}

#[test]
#[cfg(feature = "offline-tools")]
fn the_release_check_counts_missing_crowns_and_refuses_any_wrong_copy() {
    reset();
    let away = Crown { key: crate::houses::record::key([1200, 200], [1400, 400]), origin: [239, 39], ..crown(PITCH) };
    let away = Crown { root: away.root.iter().map(|v| [v[0] + 1000, v[1], v[2]]).collect(), ..away };
    let mut two = [crown(PITCH), away];
    two.sort_by_key(|c| c.key);
    assert_eq!(rules(&with(&[&encode_crowns(&two).unwrap()])), 0);
    assert_eq!(check(&blocks()), 2);
    assert_eq!(check(&survey()), 1, "the building on no tile has to stay missing");
    assert_eq!(rules(&with(&[&section(PITCH)])), 0);
    assert_eq!([check(&survey()), check(&survey())], [0, 0]);
    let mut copy = survey();
    let base = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 20;
    copy[base..base + 4].copy_from_slice(&143i32.to_le_bytes());
    assert_eq!(check(&copy), -1, "a second copy with another base");
    assert!(STATE.with(|st| st.packs.borrow().is_empty()));
    reset();
}

fn plan(roof: i32) -> PlanRecord {
    let c = crown(PITCH);
    PlanRecord { key: c.key, outline: outline(&c.root), floor: 140, roof, core: Some([290, 300]) }
}

/// The same tile with four vertices of something else before the block's own.
fn moved(mut raw: Vec<u8>) -> Vec<u8> {
    let row = 64 + 65 * 65 * 2 + 128 * 128 * 4;
    raw[52..56].copy_from_slice(&8i32.to_le_bytes());
    raw[row..row + 4].copy_from_slice(&4i32.to_le_bytes());
    raw.splice(row + 24..row + 24, [0; 4 * 12]);
    raw
}

/// The same occupied shaft on two tiles. Four vertices precede its outline in just one tile.
#[test]
fn a_crowned_shaft_keeps_the_same_lit_windows_on_every_tile() {
    let on = with(&[&section(PITCH), &encode_plans(&[plan(620)]).unwrap()]);
    let panes = |offset: bool| {
        reset();
        assert_eq!(rules(&on), 0);
        stage(&if offset { moved(survey()) } else { survey() });
        assert_eq!(load(), 1);
        STATE.with(|st| {
            let b = &st.packs.borrow()[0].buildings[0];
            assert!(b.has_rooms() && b.crown().is_some());
            assert_eq!(b.first, if offset { 4 } else { 0 });
        });
        let [x, z, u, _] = SHAFT;
        let mut glass = Vec::new();
        for y in (300..600).step_by(7) {
            for px in (x + 5..u - 5).step_by(3) {
                for pz in z..z + 3 {
                    let k = kind_single(px, y, pz);
                    if material(k) == GLASS {
                        glass.push((px, y, pz, k));
                    }
                }
            }
        }
        assert!(!glass.is_empty());
        reset();
        glass
    };
    let same = panes(false);
    let other = panes(true);
    assert_eq!(same.len(), other.len());
    for (a, b) in same.iter().zip(other.iter()) {
        assert_eq!(a, b);
    }
}

#[test]
fn rooms_and_a_stair_fill_the_shaft_and_every_wall_stays_shut() {
    reset();
    let shell = with(&[&section(PITCH)]);
    let on = with(&[&encode_plans(&[plan(620)]).unwrap(), &section(PITCH)]);
    assert_eq!(rules(&on), 0);
    load_tile(true);
    #[cfg(feature = "offline-tools")]
    assert_eq!(check(&survey()), 0, "both sections must bind to this tile");
    let (route, floors) = STATE.with(|st| {
        let packs = st.packs.borrow();
        let p = &packs[0].buildings[0].rooms().expect("no rooms under the crown").plan;
        (p.route(), (0..=p.top_floor()).map(|n| p.floor_y(n).unwrap()).collect::<Vec<_>>())
    });
    assert!(floors.len() >= 12, "{floors:?}");
    let [x, z] = route[2];
    for &y in &floors {
        assert_ne!(read(x, y, z), 0);
        assert!((1..=20).all(|h| read(x, y + h, z) == 0), "blocked landing at {y}");
    }
    // Wherever the roof steps or falls, its higher side is closed within a wall's thickness.
    let mut glass = 0;
    for a in (203..397).step_by(2) {
        for b in 201..397 {
            for ([x, z], [dx, dz]) in [([b, a], [1, 0]), ([a, b], [0, 1])] {
                let [here, next] = [roof(x, z), roof(x + dx, z + dz)];
                let way = if next > here { 1 } else { -1 };
                let from = if next > here { 1 } else { 0 };
                for y in (here.min(next) + 1..=here.max(next)).step_by(3) {
                    let wall = (0..3).map(|d| kind_single(x + dx * (from + way * d), y, z + dz * (from + way * d)));
                    let wall: Vec<_> = wall.collect();
                    assert!(wall.iter().any(|&k| k != 0), "the open air shows through at {x} {y} {z}");
                    let panes = wall.iter().filter(|&&k| material(k) == GLASS);
                    glass += panes.inspect(|&&k| assert!(!(242..=247).contains(&(k >> 8)), "a printed room")).count();
                }
            }
        }
    }
    assert!(glass > 500, "the shaft lost its windows");
    let mut s = Scratch::new();
    for y in [PODIUM, 440, 640] {
        check_streamed_sector(&mut s, 4, y >> 6, 4, 0);
    }
    let air = floors.last().unwrap() + 12;
    assert_eq!(rules(&shell), 0);
    assert_ne!(read(x, air, z), 0, "rooms survived rollback");
    assert_eq!(column_built(x, z).1, roof(x, z));
    reset();
}

/// The south pitch falls four times as steeply over the same plan. Its stair would come up through the roof.
#[test]
fn a_stair_under_a_low_plane_stays_shut_and_a_new_choice_stops_below_it() {
    const STEEP: i32 = 4 * PITCH;
    reset();
    load_tile(false);
    let rooms = |south, roof| {
        assert_eq!(rules(&with(&[&section(south), &encode_plans(&[plan(roof)]).unwrap()])), 0);
        STATE.with(|st| st.packs.borrow()[0].buildings[0].has_rooms())
    };
    assert!(rooms(PITCH, 620));
    #[cfg(feature = "offline-tools")]
    assert_eq!(check(&survey()), 0);
    assert!(!rooms(STEEP, 620));
    assert!(kind_single(290, 400, 300) != 0, "a refused plan left its rooms");
    assert_eq!(column_built(290, 340).1, RIDGE - 81, "the crown itself stays");
    #[cfg(feature = "offline-tools")]
    assert_eq!(check(&survey()), -1, "a selected plan was dropped quietly");
    // The native baker reads the same roof, and takes the shaft over the low podium.
    #[cfg(not(target_arch = "wasm32"))]
    for south in [PITCH, STEEP] {
        assert_eq!(rules(&with(&[&section(south)])), 0);
        let tile = admission::SurveyTile::read(&survey()).unwrap();
        let fit = tile.fit(plan(0).key, 0, RIDGE).unwrap();
        assert!(fit.floors.len() >= 9, "{:?}", fit.floors);
        assert!(within(SHAFT, fit.stair[0], fit.stair[1]));
        assert_eq!(rules(&with(&[&section(south), &encode_plans(&[fit.row]).unwrap()])), 0);
        assert!(STATE.with(|st| st.packs.borrow()[0].buildings[0].has_rooms()), "the baker's own choice does not load");
        let [x, z] = fit.route[2];
        assert!((1..=20).all(|h| read(x, fit.floors.last().unwrap() + h, z) == 0));
    }
    reset();
}

/// The middle of the block straddles a tall wing's wall, so only a stair moved under the wing gets past the podium.
#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_baker_finds_the_tall_plane_beside_the_middle() {
    reset();
    let wing = Crown { chains: vec![Chain { sides: [3, 0], points: vec![[23, 0], [23, 42]] }], ..crown(PITCH) };
    let section = encode_crowns([&wing]).unwrap();
    assert_eq!(rules(&with(&[&section])), 0);
    let fit = admission::SurveyTile::read(&survey()).unwrap().fit(wing.key, 0, WING).unwrap();
    assert!(fit.stair[0] > 310 && *fit.floors.last().unwrap() > PODIUM + 100, "{:?} {:?}", fit.stair, fit.floors);
    load_tile(false);
    assert_eq!(rules(&with(&[&section, &encode_plans(&[fit.row]).unwrap()])), 0);
    assert!(STATE.with(|st| st.packs.borrow()[0].buildings[0].has_rooms()));
    reset();
}

/// A second building whose row comes first in the tile, over the podium's west side.
#[cfg(not(target_arch = "wasm32"))]
fn put_neighbour(pack: &mut Pack) {
    let mut other = pack::read(&survey()).unwrap().buildings.remove(0);
    other.first = pack.verts.len();
    other.low = [140, 250];
    other.high = [220, 350];
    pack.verts.extend([[140, 250, 3], [220, 250, 1], [220, 350, 1], [140, 350, 5]]);
    pack.edge_len.extend([80., 100., 80., 100.]);
    pack.buildings.insert(0, other);
    if !pack.roofs.is_empty() {
        pack.roofs.insert(0, crate::roofs::FittedRoof::SCAN);
    }
    let n = (pack.pw * pack.pw) as usize;
    pack.near = pack::PatchIndex::build(n, |put| {
        for i in 0..n {
            put(i, 0);
            put(i, 1);
        }
    });
}

/// The baker measures rooms from the shell, before any plan is there. Every row it calls closed has to be solid in
/// play and every row it calls open has to be the plan's own, or a floor it counts is not one. The one other kind of
/// air is outdoors: the reveal before a pane, in the three cells of an upper wall.
#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_baker_and_play_close_the_same_rows_under_a_crown_and_beside_a_neighbour() {
    for neighbour in [false, true] {
        reset();
        let bi = usize::from(neighbour);
        assert_eq!(rules(&with(&[&section(PITCH)])), 0);
        let mut tile = admission::SurveyTile::read(&survey()).unwrap();
        if neighbour {
            put_neighbour(&mut tile.0);
        }
        let mut open = vec![];
        for z in (201..400).step_by(3) {
            for x in (202..400).step_by(2) {
                let c = column(std::slice::from_ref(&tile.0), x, z, 1);
                let What::In(b, p, roof, false) = c.what else { panic!("no building at {x} {z}") };
                if std::ptr::eq(b, &tile.0.buildings[bi]) && p.far >= 12.0 {
                    open.push((x, z, tile.0.room_ceiling(bi, &p, x, z, &roof), roof.roof));
                }
            }
        }
        assert_eq!(rules(&with(&[&section(PITCH), &encode_plans(&[plan(620)]).unwrap()])), 0);
        load_tile(false);
        if neighbour {
            STATE.with(|st| put_neighbour(&mut st.packs.borrow_mut()[0]));
            bump_gen();
        }
        let mut shut = 0;
        let mut air = 0;
        for (x, z, ceiling, roof) in open {
            shut += usize::from(ceiling < 140);
            let cell = |y| STATE.with(|st| st.packs.borrow()[0].buildings[bi].rooms().unwrap().plan.cell(x, y, z, 1, 12.0));
            let foot = STATE.with(|st| {
                let b = &st.packs.borrow()[0].buildings[bi];
                b.crown().unwrap().face(x, z, 1, b.storey).map_or(i32::MAX, |f| f.foot)
            });
            let party = ceiling < 140;
            for y in ceiling.max(141)..=roof {
                let reveal = !party && y > foot;
                assert!(read(x, y, z) != 0 || reveal, "the baker closed {x} {y} {z} and play left it open");
            }
            for y in (141..ceiling).step_by(9) {
                if cell(y) == Some(0) {
                    assert_eq!(read(x, y, z), 0, "the baker counts {x} {y} {z} as a room and play closed it");
                    air += 1;
                }
            }
        }
        assert!(air > 5_000, "{air}");
        assert_eq!(shut > 20, neighbour, "party wall columns: {shut}");
        reset();
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn every_copy_of_a_crowned_building_is_held_to_the_crown_and_to_the_first_copy() {
    reset();
    let tile = |south| {
        assert_eq!(rules(&with(&[&section(south)])), 0);
        admission::SurveyTile::read(&survey()).unwrap()
    };
    let row = plan(620);
    let first = tile(PITCH).placement(0, &row).expect("play opens this plan under this crown");
    assert!(tile(PITCH).placement(0, &row).unwrap() == first);
    // `a_stair_under_a_low_plane_stays_shut_and_a_new_choice_stops_below_it` shows play refusing the same row.
    assert_eq!(tile(4 * PITCH).placement(0, &row).err(), Some("copy-roof"));
    let mut taller = survey();
    let style = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 16;
    taller[style] += 4;
    assert_eq!(rules(&with(&[&section(PITCH)])), 0);
    assert!(admission::SurveyTile::read(&taller).unwrap().placement(0, &row).unwrap() != first);
    #[cfg(feature = "offline-tools")]
    {
        assert_eq!(rules(&with(&[&section(PITCH), &encode_plans(&[row]).unwrap()])), 0);
        assert_eq!([check(&survey()), check(&survey())], [0, 0]);
        assert_eq!(check(&taller), -1, "the crown matches, the stair is on other floors");
    }
    reset();
}

/// A light well stands at the middle of the tall wing, just where its own candidate puts the stair. The survey's roof
/// is lower than the podium's next storey, so only the crown says that there is a wing to look in.
#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_baker_looks_past_a_well_in_the_middle_of_the_tall_wing() {
    const LOW: i32 = 290;
    reset();
    let well = [[30, 18], [34, 18], [34, 24], [30, 24]];
    let ring = |r: [[i32; 2]; 4]| vec![r[0], r[1], r[2], r[3], r[0]];
    let wing = Crown {
        planes: [LOW, WING, PLANT].map(|top| Plane { top, slope: [0, 0] }).to_vec(),
        chains: vec![
            Chain { sides: [1, 0], points: vec![[23, 0], [23, 42]] },
            Chain { sides: [1, 2], points: ring(well) },
        ],
        ..crown(PITCH)
    };
    let section = encode_crowns([&wing]).unwrap();
    assert_eq!(rules(&with(&[&section])), 0);
    let tile = admission::SurveyTile::read(&survey()).unwrap();
    let fit = tile.fit(wing.key, 0, WING).unwrap();
    assert!(*fit.floors.last().unwrap() > LOW, "{:?} {:?}", fit.stair, fit.floors);
    assert!(tile.placement(0, &fit.row).is_ok());
    load_tile(false);
    assert_eq!(rules(&with(&[&section, &encode_plans(&[fit.row]).unwrap()])), 0);
    assert!(STATE.with(|st| st.packs.borrow()[0].buildings[0].has_rooms()));
    reset();
}

/// The two offline checks of a finished building, on the walls and floors that the crown draws.
#[cfg(not(target_arch = "wasm32"))]
mod checks {
    use super::*;
    use crate::bay::floor_access::{self, Area};
    use crate::bay::wall_survey::{Fault, Finding, Site, Survey, survey_with};
    use std::cell::RefCell;
    use std::collections::HashSet;

    const TOP: i32 = 620;

    /// Every upper wall that holds windows: its first outermost column, the way along it, the way in and its length.
    const WALLS: [([i32; 2], [i32; 2], [i32; 2], i32); 5] = [
        ([SHAFT[0], SHAFT[1]], [1, 0], [0, 1], 90),
        ([SHAFT[0], SHAFT[3] - 1], [1, 0], [0, -1], 90),
        ([SHAFT[0], SHAFT[1]], [0, 1], [1, 0], 110),
        ([SHAFT[2] - 1, SHAFT[1]], [0, 1], [-1, 0], 110),
        ([EAST, 200], [0, 1], [1, 0], 200),
    ];

    /// How far along a wall and how deep behind its face a column is.
    fn place(wall: usize, x: i32, z: i32) -> [i32; 2] {
        let ([a, b], along, inward, _) = WALLS[wall];
        [along, inward].map(|[i, j]| (x - a) * i + (z - b) * j)
    }

    fn site(sections: &[&[u8]], tiles: &[Vec<u8>]) -> Site {
        reset();
        assert_eq!(rules(&with(sections)), 0);
        Site::new(tiles.iter().map(|t| admission::SurveyTile::read(t).unwrap()))
    }

    fn cell(site: &Site, [x, y, z]: [i32; 3]) -> Kind {
        kind_outside_tunnels(&column(&site.0, x, z, 1), x, y, z, 1)
    }

    fn solid() -> Kind {
        kind(PLASTER, grey(4))
    }

    fn planted(site: &Site, with: impl Fn([i32; 3], Kind) -> Kind) -> Survey {
        survey_with(&site.0, plan(TOP).key, |c, x, y, z| with([x, y, z], kind_outside_tunnels(c, x, y, z, 1))).unwrap()
    }

    /// All the glass within four cells of the outline or of a step in a roof given by hand, and in what projects from it.
    fn glass(site: &Site, rows: std::ops::Range<i32>, top: impl Fn(i32, i32) -> i32) -> HashSet<[i32; 3]> {
        let mut all = HashSet::new();
        for (x, z) in (187..413).flat_map(|z| (187..413).map(move |x| (x, z))) {
            let own = |v: i32| (200..400).contains(&v);
            let [u, v] = [x, z].map(|v| v.clamp(200, 399));
            let step = |d: i32| {
                let near = [[d, 0], [-d, 0], [0, d], [0, -d], [d, d], [d, -d], [-d, d], [-d, -d]].map(|[i, j]| [u + i, v + j]);
                near.into_iter().any(|[a, c]| !own(a) || !own(c) || (top(a, c) - top(u, v)).abs() > 4)
            };
            if [u, v] == [x, z] && !(1..=4).any(step) {
                continue;
            }
            let c = column(&site.0, x, z, 1);
            for y in rows.start..rows.end.min(top(u, v) + 9) {
                if material(kind_outside_tunnels(&c, x, y, z, 1)) == GLASS {
                    all.insert([x, y, z]);
                }
            }
        }
        all
    }

    /// Pieces of glass, joined across a glazing bar as in the check.
    fn openings(mut glass: HashSet<[i32; 3]>) -> usize {
        let mut n = 0;
        while let Some(&first) = glass.iter().next() {
            n += 1;
            glass.remove(&first);
            let mut next = vec![first];
            while let Some([x, y, z]) = next.pop() {
                for d in 0..125 {
                    let to = [x + d % 5 - 2, y + d / 5 % 5 - 2, z + d / 25 - 2];
                    if glass.remove(&to) {
                        next.push(to);
                    }
                }
            }
        }
        n
    }

    /// The survey itself, and all glass in the cells it asked for.
    fn read_by_the_check(site: &Site) -> (Survey, HashSet<[i32; 3]>) {
        let seen = RefCell::new(HashSet::new());
        let s = planted(site, |at, k| {
            if material(k) == GLASS {
                seen.borrow_mut().insert(at);
            }
            k
        });
        (s, seen.into_inner())
    }

    #[test]
    fn the_wall_check_judges_every_window_of_an_occupied_crown() {
        let sections = [&section(PITCH)[..], &encode_plans(&[plan(TOP)]).unwrap()];
        let mut reference = None;
        for raw in [survey(), moved(survey())] {
            let site = site(&sections, std::slice::from_ref(&raw));
            let (s, seen) = read_by_the_check(&site);
            assert_eq!(s.findings, []);
            assert_eq!((s.missing, s.landmarks, s.glass_walls), (0, 0, false));
            let drawn = glass(&site, 141..TOP, roof);
            assert_eq!((seen.difference(&drawn).count(), drawn.difference(&seen).count()), (0, 0), "of {}", drawn.len());
            // What the player meets on the upper walls, asked cell by cell.
            stage(&raw);
            assert_eq!(load(), 1);
            for ([a, b], [i, j], [u, v], long) in WALLS {
                let mut panes = 0;
                for (along, deep) in (0..long).flat_map(|along| (0..3).map(move |deep| (along, deep))) {
                    let [x, z] = [a + along * i + deep * u, b + along * j + deep * v];
                    for y in (PODIUM + 1..TOP.min(roof(x, z))).step_by(13) {
                        let pane = material(kind_single(x, y, z)) == GLASS;
                        assert_eq!(pane, seen.contains(&[x, y, z]), "{x} {y} {z}");
                        panes += usize::from(pane);
                    }
                }
                assert!(panes > 50, "a wall without windows");
            }
            assert_eq!((s.panes, s.skipped), (openings(drawn), 0));
            assert_eq!(s.clear + s.planned, s.panes);
            assert_eq!(&s, reference.get_or_insert_with(|| s.clone()));
        }
        // Both copies at once, as at the edge of a tile.
        let both = site(&sections, &[moved(survey()), survey()]);
        assert_eq!(both.survey(plan(TOP).key).as_ref(), Ok(&reference.unwrap()));
        reset();
    }

    #[test]
    fn a_wall_behind_a_crowns_glass_is_found_from_the_side_the_glass_is_on() {
        let mut site = site(&[&section(PITCH), &encode_plans(&[plan(TOP)]).unwrap()], &[moved(survey())]);
        // An old entry on the east side of the lot has no part in the walls that stand back from it.
        site.0[0].verts[5][2] |= 8 << 24;
        let s = planted(&site, |[x, y, z], k| {
            let behind = |n: usize| {
                let [along, deep] = place(n, x, z);
                (10..WALLS[n].3 - 10).contains(&along) && (1..6).contains(&deep)
            };
            if (300..380).contains(&y) && material(k) != GLASS && (0..WALLS.len()).any(behind) { solid() } else { k }
        });
        let mut found = HashSet::new();
        for f in &s.findings {
            assert_eq!((f.fault, f.what), (Fault::Blind, "wall"), "{f:?}");
            let on = (0..WALLS.len()).find(|&n| {
                let [along, deep] = place(n, f.at[0], f.at[2]);
                (0..WALLS[n].3).contains(&along) && (0..3).contains(&deep) && f.inward == WALLS[n].2.map(f64::from)
            });
            found.insert(on.unwrap_or_else(|| panic!("the way in is wrong: {f:?}")));
        }
        assert_eq!(found.len(), WALLS.len(), "{:?}", s.findings);
        reset();
    }

    #[test]
    fn a_leak_through_a_crown_is_found_in_walls_decks_and_low_steps_but_a_dent_is_not() {
        let site = site(&[&section(PITCH), &encode_plans(&[plan(TOP)]).unwrap()], &[survey()]);
        let air = |at| cell(&site, at) == 0;
        // One cell of a pane in each wall, with the room behind it.
        let mut out: Vec<([i32; 3], Option<[f64; 2]>)> = vec![];
        for ([a, b], [i, j], [u, v], long) in WALLS {
            let pane = (20..long - 20).flat_map(|along| (300..380).map(move |y| (along, y))).find_map(|(along, y)| {
                let at = |deep: i32| [a + along * i + deep * u, y, b + along * j + deep * v];
                let deep = (0..3).find(|&d| !air(at(d)))?;
                (material(cell(&site, at(deep))) == GLASS && (deep + 1..8).all(|d| air(at(d)))).then(|| at(deep))
            });
            out.push((pane.expect("no window with a room behind it"), Some([u, v].map(f64::from))));
        }
        // One cell of the podium's deck.
        let deck = (240..350).map(|x| [x, PODIUM, 225]).find(|&[x, y, z]| (1..8).all(|h| air([x, y - h, z]))).unwrap();
        out.push((deck, None));
        // The side of the plant room is too low for a front, and three cells thick.
        let y = PLANT - 8;
        let side = (214..226).find(|&z| (213..218).all(|x| air([x, y, z]))).unwrap();
        let tunnel = |[x, h, z]: [i32; 3]| (210..213).contains(&x) && [h, z] == [y, side];
        out.push(([211, y, side], Some([1.0, 0.0])));
        let dent = [229, y, 220];
        assert!(!air(dent) && !air([228, y, 220]));
        let s = planted(&site, |at, k| if at == dent || tunnel(at) || out.iter().any(|o| o.0 == at) { 0 } else { k });
        assert_eq!(s.findings.len(), out.len(), "{:?} for {out:?}", s.findings);
        for (at, inward) in out {
            let near = |f: &&Finding| (0..3).all(|k| f.low[k] - 3 <= at[k] && at[k] <= f.high[k] + 3);
            let f = s.findings.iter().find(near).unwrap_or_else(|| panic!("no leak at {at:?}: {:?}", s.findings));
            assert_eq!((f.fault, f.what), (Fault::Hole, "roof"));
            assert!(inward.is_none_or(|way| way == f.inward), "{f:?}");
        }
        reset();
    }

    /// A tall part cut off by one diagonal wall, which the survey gives in jogs of a metre.
    #[test]
    fn a_diagonal_front_in_jogs_is_read_whole_and_from_its_own_side() {
        const TALL: i32 = 480;
        let mut points = vec![[0, 30]];
        points.extend((0..15).flat_map(|i| [[2 * i + 2, 30 - 2 * i], [2 * i + 2, 28 - 2 * i]]));
        let crown = Crown {
            planes: [PODIUM, TALL].map(|top| Plane { top, slope: [0, 0] }).to_vec(),
            side: vec![(0, 0), (30, 1)],
            chains: vec![Chain { sides: [0, 1], points }],
            ..crown(PITCH)
        };
        let tall = |x: i32, z: i32| {
            let [u, v] = [x, z].map(|v| (v - 195) / 5);
            v >= 30 - u / 2 * 2
        };
        let section = encode_crowns([&crown]).unwrap();
        reset();
        assert_eq!(rules(&with(&[&section])), 0);
        let fit = admission::SurveyTile::read(&survey()).unwrap().fit(crown.key, 0, TALL).unwrap();
        assert!(*fit.floors.last().unwrap() > PODIUM + 100, "{:?}", fit.floors);
        let rows = 141..fit.row.roof;
        let site = site(&[&section, &encode_plans(&[fit.row]).unwrap()], &[survey()]);
        let (s, seen) = read_by_the_check(&site);
        // On each upper floor the corner cuts one window of the street wall down to two columns, right in front of the
        // diagonal wall. That is so in play as well, and the only thing wrong here.
        let floors: Vec<_> = s.findings.iter().map(|f| f.floor).collect();
        assert_eq!(floors, (3..fit.floors.len() as i32).collect::<Vec<_>>(), "{:?}", s.findings);
        for f in &s.findings {
            assert_eq!((f.fault, f.what, f.inward), (Fault::Blind, "wall", [1.0, 0.0]));
            assert_eq!(([f.low[0], f.low[2]], [f.high[0], f.high[2]]), ([201, 346], [201, 347]));
            for (y, z) in (f.low[1]..=f.high[1]).flat_map(|y| [(y, 346), (y, 347)]) {
                let behind = (202..206).map(|x| cell(&site, [x, y, z]));
                assert!(behind.into_iter().any(|k| k != 0 && material(k) != GLASS), "a clear way in at {y} {z}");
            }
        }
        let corner = s.findings;
        let drawn = glass(&site, rows, |x, z| if tall(x, z) { TALL } else { PODIUM });
        assert_eq!((seen.difference(&drawn).count(), drawn.difference(&seen).count()), (0, 0), "of {}", drawn.len());
        assert_eq!((s.panes, s.skipped), (openings(drawn), 0));
        // Fill what lies behind the glass, clear of both ends of the front.
        let s = planted(&site, |[x, y, z], k| {
            let deep = |d: i32| (0..(2 * d + 1).pow(2)).any(|n| !tall(x + n % (2 * d + 1) - d, z + n / (2 * d + 1) - d));
            let behind = || x > 225 && z > 225 && tall(x, z) && !deep(1) && deep(6);
            if (300..420).contains(&y) && material(k) != GLASS && behind() { solid() } else { k }
        });
        let filled: Vec<_> = s.findings.iter().filter(|f| !corner.contains(f)).collect();
        assert!(filled.len() > 3, "{s:?}");
        for f in filled {
            assert_eq!(f.fault, Fault::Blind, "{f:?}");
            assert!(f.inward.iter().all(|v| (v - 0.5f64.sqrt()).abs() < 1e-6), "{f:?}");
        }
        reset();
    }

    /// The tall part stands back half a metre from a street wall with an old entry in it. The entry can be cut 1.2 m deep
    /// at the pavement, but not into the rooms over the deck.
    #[test]
    fn a_leak_close_behind_a_street_wall_with_an_old_entry_is_not_lost_in_it() {
        const TALL: i32 = 480;
        let crown = Crown {
            planes: [PODIUM, TALL].map(|top| Plane { top, slope: [0, 0] }).to_vec(),
            side: vec![(0, 0), (2, 1)],
            chains: vec![Chain { sides: [0, 1], points: vec![[0, 2], [42, 2]] }],
            ..crown(PITCH)
        };
        let section = encode_crowns([&crown]).unwrap();
        reset();
        assert_eq!(rules(&with(&[&section])), 0);
        let fit = admission::SurveyTile::read(&survey()).unwrap().fit(crown.key, 0, TALL).unwrap();
        let mut site = site(&[&section, &encode_plans(&[fit.row]).unwrap()], &[survey()]);
        site.0[0].verts[0][2] |= 8 << 24;
        let air = |at| cell(&site, at) == 0;
        let pane = (220..380).flat_map(|x| (300..380).map(move |y| (x, y))).find_map(|(x, y)| {
            let z = (205..208).find(|&z| !air([x, y, z]))?;
            (material(cell(&site, [x, y, z])) == GLASS && (z + 1..214).all(|z| air([x, y, z]))).then_some([x, y, z])
        });
        let pane = pane.expect("no window over the deck");
        let s = planted(&site, |at, k| if at == pane { 0 } else { k });
        let holes: Vec<_> = s.findings.iter().filter(|f| f.fault == Fault::Hole && f.low[1] > PODIUM).collect();
        assert!(matches!(holes[..], [f] if f.what == "roof" && f.inward == [0.0, 1.0]), "{pane:?}: {:?}", s.findings);
        reset();
    }

    #[test]
    fn the_floor_check_stops_at_a_crowns_own_walls() {
        const LOW: i32 = 480;
        let row = plan(LOW);
        let site = site(&[&section(PITCH), &encode_plans(&[row]).unwrap()], &[moved(survey())]);
        let got = site.access(plan(LOW).key).unwrap();
        // The shaft inside its three cells of wall, less half a body on each side. Nothing else rises this high.
        let [x, z, u, v] = [SHAFT[0] + 6, SHAFT[1] + 6, SHAFT[2] - 7, SHAFT[3] - 7];
        assert_eq!((got.roof, got.obscured), (LOW, 0));
        assert_eq!(got.above, Area { cells: ((u - x + 1) * (v - z + 1)) as usize, low: [x, z], high: [u, v] });

        let b = &site.0[0].buildings[0];
        let plan = &b.rooms().unwrap().plan;
        assert_eq!(got.floors.len() as i32, plan.top_floor() + 1);
        let mut counted = [0; 3];
        for (n, floor) in got.floors.iter().enumerate() {
            let y = plan.floor_y(n as i32).unwrap();
            if y + 19 < PODIUM {
                counted[0] += 1;
                assert!(floor.share() >= admission::REACH, "{y}: {floor:?}");
            } else if y > PODIUM && y + 19 < WING {
                // The wing is a tower of its own from the podium up, and no stair goes there.
                counted[1] += 1;
                assert!(floor.detached.cells >= floor_access::ROOM && floor.detached.low[0] >= EAST + 6, "{y}: {floor:?}");
            } else if y > WING {
                // Only the shaft is left. Its cells give the same floor.
                counted[2] += 1;
                let open: Vec<_> = (200..400)
                    .flat_map(|z| (200..400).map(move |x| (x, z)))
                    .map(|(x, z)| {
                        let c = column(&site.0, x, z, 1);
                        let at = |y| kind_outside_tunnels(&c, x, y, z, 1);
                        within([SHAFT[0] + 3, SHAFT[1] + 3, SHAFT[2] - 3, SHAFT[3] - 3], x, z) && at(y) != 0 && (1..=19).all(|h| at(y + h) == 0)
                    })
                    .collect();
                assert_eq!(*floor, floor_access::connected([200, 200], 200, &open, Some(plan.route()[2]), true), "{y}");
                assert!(floor.reached > 3_000, "{y}: {floor:?}");
            }
        }
        assert!(counted.iter().all(|&n| n > 0), "{counted:?}");
        reset();
    }
}
