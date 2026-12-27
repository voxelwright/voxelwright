//! A player, the streaming worker and the release builder must all find
//! the same door and rooms, even when the tile predates the rules.
use super::*;
use building_rules::{PlanRecord, encode_plans, outline};

pub(super) fn survey() -> (Vec<u8>, PlanRecord) {
    let mut raw = pack();
    for height in raw[64..64 + 65 * 65 * 2].chunks_exact_mut(2) {
        height.copy_from_slice(&140i16.to_le_bytes());
    }
    let mut p = pack::read(&raw).unwrap();
    p.apply_placement(&[]);
    let b = &p.buildings[0];
    let row = PlanRecord {
        key: crate::houses::record::key(b.low, b.high),
        outline: outline(&p.verts[b.first..b.first + b.count]),
        floor: 140,
        roof: 260,
        core: None,
    };
    (raw, row)
}

pub(super) fn stage(bytes: &[u8]) {
    STATE.with(|st| *st.room.borrow_mut() = bytes.to_vec());
}

pub(super) fn rules(bytes: &[u8]) -> i32 {
    stage(bytes);
    load_rules()
}

fn read(x: i32, y: i32, z: i32) -> Kind {
    let cell = kind_single(x, y, z);
    assert_eq!(kind_single_paged(x, y, z), cell, "worker disagrees at {x} {y} {z}");
    assert_eq!(solid_single(x, y, z), cell != 0, "collision disagrees at {x} {y} {z}");
    cell
}

#[test]
fn doors_floors_and_clear_glass_survive_tile_order_and_rollback() {
    reset();
    let (raw, plan) = survey();
    let plain = PlaceRules::default().encode_wrl1();
    let plans = encode_plans(&[plan]).unwrap();
    let on = [plain.as_slice(), &plans].concat();
    let mut reference = None;
    for (first, cooked) in [(false, false), (true, false), (false, true), (true, true)] {
        reset();
        if first {
            assert_eq!(rules(&on), 0);
        }
        stage(&raw);
        if cooked {
            assert!(cook(true) > 0);
            STATE.with(|st| *st.room.borrow_mut() = st.cooked.borrow().clone());
        }
        assert_eq!(load(), 1);
        if !first {
            assert_ne!(read(300, 151, 220), 0);
            assert_eq!(rules(&on), 0);
        }
        let (route, floors) = STATE.with(|st| {
            let packs = st.packs.borrow();
            let rooms = packs[0].buildings[0].rooms().expect("design missing on the occupied tile");
            let p = &rooms.plan;
            (p.route(), (0..=p.top_floor()).map(|i| p.floor_y(i).unwrap()).collect::<Vec<_>>())
        });
        assert!(floors.len() >= 3);
        let [x, z] = route[0];
        for dz in -6..=20 {
            for dy in 1..=21 {
                assert_eq!(read(x, 140 + dy, z + dz), 0, "blocked entrance at {dy} {dz}");
            }
        }
        let [u, v] = route[2];
        for y in floors {
            assert_ne!(read(u, y, v), 0);
            for h in 1..=20 {
                assert_eq!(read(u, y + h, v), 0, "blocked landing at floor {y}");
            }
        }
        let mut wall = Vec::new();
        for (x, depth) in (208..392).flat_map(|x| (0..3).map(move |d| (x, d))) {
            for y in (174..246).step_by(2) {
                let k = read(x, y, 200 + depth);
                assert!(material(k) != GLASS || !(242..=247).contains(&(k >> 8)), "printed room on a real pane");
                wall.push(k);
            }
        }
        assert!(wall.iter().any(|&k| material(k) == GLASS));
        assert_eq!(&wall, reference.get_or_insert_with(|| wall.clone()));
        assert_eq!(rules(&[on.as_slice(), &plans].concat()), -1);
        assert_eq!(read(300, 151, 220), 0);
        assert_eq!(rules(&plain), 0);
        assert_ne!(read(300, 151, 220), 0);
        assert!(!STATE.with(|st| st.packs.borrow()[0].buildings[0].has_rooms()));
    }
    reset();
}

#[test]
#[cfg(feature = "offline-tools")]
fn a_copy_with_a_different_entrance_edge_fails_before_release() {
    reset();
    let (mut raw, plan) = survey();
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[plan]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(check_building_tile(), 0);
    let flags = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 24 + 8;
    raw[flags] ^= 2;
    stage(&raw);
    assert_eq!(check_building_tile(), -1);
    reset();
}

fn bank() -> (Vec<u8>, PlanRecord) {
    let (mut raw, row) = survey();
    for (k, height) in raw[64..64 + 65 * 65 * 2].chunks_exact_mut(2).enumerate() {
        // Level street, then a bank rising 2 m through the stair.
        let z = k as i16 / 65;
        let y = 140 + ((z - 23) * 3).clamp(0, 20);
        height.copy_from_slice(&y.to_le_bytes());
    }
    (raw, row)
}

#[test]
fn the_basement_on_the_uphill_side_has_a_level_floor_and_keeps_its_retaining_wall() {
    reset();
    let (raw, row) = bank();
    let plain = PlaceRules::default().encode_wrl1();
    let on = [plain.as_slice(), &encode_plans(&[row]).unwrap()].concat();
    stage(&raw);
    assert_eq!(load(), 1);
    let before = read(310, 148, 260);
    assert_ne!(before, 0);
    let boundary = [(401, 150, 310), (399, 150, 310), (199, 150, 310), (201, 150, 310), (295, 140, 161)];
    let original = boundary.map(|(x, y, z)| read(x, y, z));
    assert_eq!(rules(&on), 0);
    let [x, z] = STATE.with(|st| st.packs.borrow()[0].buildings[0].rooms().unwrap().plan.route()[2]);
    assert!(!solid_single(x, 147, z), "buried landing in cold collision cache");
    assert_eq!(crate::bay_room_floor(x, z), row.floor);
    assert!(crate::ground_at(x, z) > row.floor);
    assert_eq!(crate::bay_room_floor(198, z), i32::MIN);
    assert_eq!(crate::bay_room_floor(201, z), i32::MIN);
    assert_eq!(read(x, 147, z), 0);
    assert_eq!(material(read(x, row.floor, z)), CONCRETE);
    assert!(!solid_column_range(x, z, 141, 160));
    assert_eq!(boundary.map(|(x, y, z)| read(x, y, z)), original);
    check_streamed_sector(&mut Scratch::new(), x >> 6, 2, z >> 6, 0);
    assert_eq!(rules(&plain), 0);
    assert_eq!(read(310, 148, 260), before);
    assert_eq!(crate::bay_room_floor(x, z), i32::MIN);
    assert!(solid_single(x, 147, z));
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_stair_stops_at_the_actual_deck_instead_of_the_peak_or_a_rooftop_box() {
    reset();
    let (raw, row) = survey();
    let tile = admission::SurveyTile::read(&raw).unwrap();
    let fit = tile.fit(row.key, 0, 315).expect("the top survey return is above the main roof");
    assert_eq!(fit.row.roof, 260);
    assert!(fit.floors.len() >= 3);
    assert!(fit.floors.last().unwrap() + 24 <= 260);
    assert!(tile.fit(row.key, 0, i32::MAX).is_err());
    let (raw, row) = bank();
    let site = admission::SurveyTile::read(&raw).unwrap();
    assert!(site.fit(row.key, 0, 260).is_ok());
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn a_drive_at_the_middle_moves_the_door_and_core_together_without_cutting_the_road() {
    reset();
    let (mut raw, row) = survey();
    let at = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for z in 30..40 {
        for x in 55..65 {
            raw[at + z * 128 + x] = ROAD;
        }
    }
    let tile = admission::SurveyTile::read(&raw).unwrap();
    let plan = tile.fit(row.key, 0, 260).expect("both sides have room for a door");
    assert!(plan.row.core.is_some());
    assert!((plan.route[0][0] - 300).abs() > 30);
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[plan.row]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    assert_eq!(material(read(300, 140, 186)), ASPHALT);
    let [x, z] = plan.route[0];
    assert_eq!(read(x, 150, z), 0);
    assert_ne!(read(300, 150, z), 0);
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn a_narrow_home_keeps_its_garage_and_gets_a_door_beside_it() {
    reset();
    let (mut raw, _) = survey();
    // 6.4 m of street, with a garage from 2.7 m to 5.7 m. The stair is
    // too wide to stand straight behind any door that clears it.
    let at = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 24;
    for (i, x) in [264i32, 328, 328, 264].into_iter().enumerate() {
        raw[at + i * 12..at + i * 12 + 4].copy_from_slice(&x.to_le_bytes());
    }
    raw[at + 11] |= 4 | 8;
    let tile = admission::SurveyTile::read(&raw).unwrap();
    let b = &tile.0.buildings[0];
    let key = crate::houses::record::key(b.low, b.high);
    let plan = tile.fit(key, 0, 260).unwrap_or_else(|why| panic!("no way in: {why}"));
    assert!(plan.floors.len() >= 3);
    let [x, z] = plan.route[0];
    assert!((x - 264) < 19, "the door is in the pier beside the garage, not at {x}");
    assert_ne!(plan.route[2][0], plan.route[1][0], "a hall leads across to the stair");
    let garage = || (147..165).map(|y| read(264 + 42, y, 202)).collect::<Vec<_>>();
    let plain = PlaceRules::default().encode_wrl1();
    stage(&raw);
    assert_eq!(load(), 1);
    assert_eq!(rules(&plain), 0);
    let before = garage();
    assert!(before.iter().all(|&k| k != 0));
    let on = [plain.as_slice(), &encode_plans(&[plan.row]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    assert_eq!(garage(), before, "the garage door changed");
    assert!((1..=20).all(|h| read(x, plan.floors[0] + h, z) == 0));
    let [u, v] = plan.route[2];
    for y in plan.floors {
        assert_ne!(read(u, y, v), 0);
        assert!((1..=20).all(|h| read(u, y + h, v) == 0));
    }
    stage(&raw);
    assert_eq!(check_building_tile(), 0, "a tile must rebuild the same rooms");
    reset();
}

#[test]
fn deep_uphill_rooms_survive_the_uniform_earth_shortcut_in_both_sector_writers() {
    reset();
    let (mut raw, row) = survey();
    for h in raw[64..64 + 65 * 65 * 2].chunks_exact_mut(2) {
        h.copy_from_slice(&240i16.to_le_bytes());
    }
    stage(&raw);
    assert_eq!(load(), 1);
    let uniform = |x, z| is_uniform_earth_sector(x, 2, z, 0);
    assert!(uniform(4, 4));
    let plain = PlaceRules::default().encode_wrl1();
    let on = [plain.as_slice(), &encode_plans(&[row]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    assert!(uniform(1, 1), "a room in another block disabled the fast path");
    assert!(!uniform(4, 4), "the floor is below the DEM, not buried in it");
    assert!(!solid_single(300, 155, 270));
    crate::make_sector(4, 2, 4, 0);
    let made = crate::ffi::INSTANCE.with_borrow(|i| i.scratch.cells.clone());
    let cold = crate::paged::cold_test_sector(crate::paged::Key { x: 4, y: 2, z: 4, level: 0 });
    for z in 0..64 {
        for x in 0..64 {
            for y in 0..64 {
                let cell = at(x, y, z);
                let expected = kind_single(256 + x as i32, 128 + y as i32, 256 + z as i32);
                assert_eq!(made[cell], expected, "sector {x} {y} {z}");
                assert_eq!(cold.cells[cell], expected, "cold pages {x} {y} {z}");
            }
        }
    }
    assert_eq!(rules(&plain), 0);
    assert!(uniform(4, 4));
    reset();
}

#[cfg(all(feature = "offline-tools", not(target_arch = "wasm32")))]
#[test]
fn the_bore_under_a_hillside_is_reserved_during_selection_and_tile_verification() {
    use crate::tunnels::{ProfileKnot, TunnelSpec};
    reset();
    let (raw, row) = bank();
    let mut spec = TunnelSpec {
        px_i: 800,
        pz_i: 300,
        px_f: 0.,
        pz_f: 0.5,
        ux: -1.,
        uz: 0.,
        vx: 0.,
        vz: 1.,
        len: 1000.,
        crown: 48,
        entry_portal_h: 69,
        exit_portal_h: 87,
        entry_bore_off: 48.,
        exit_bore_off: 47.,
        entry_bore_half: 40.,
        exit_bore_half: 39.,
        approach_entry: 205.,
        approach_exit: 250.,
        knots: vec![ProfileKnot { d: 0., y: 70., slope: 0. }, ProfileKnot { d: 1000., y: 70., slope: 0. }],
        x0: 0,
        x1: 0,
        z0: 0,
        z1: 0,
    };
    spec.recompute_bounds();
    stage(&Tunnels { specs: vec![spec] }.encode_tun1());
    assert_eq!(load_tunnels(), 1);
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(check_building_tile(), -1, "a manual selection bypassed the tunnel");
    assert_eq!(rules(&PlaceRules::default().encode_wrl1()), 0);
    let site = admission::SurveyTile::read(&raw).unwrap();
    assert_eq!(site.fit(row.key, 0, 260).err(), Some("tunnel"));
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn a_low_span_between_the_door_and_the_landing_requires_a_different_hall() {
    reset();
    let (raw, row) = survey();
    let mut tile = admission::SurveyTile::read(&raw).unwrap();
    let plain = tile.fit(row.key, 0, 260).unwrap();
    assert!(plain.row.core.is_none());
    // Change the already repaired scan, as in the setback test. A low strip
    // here is well beyond the sill and short of the landing.
    tile.0.roofs.clear();
    for j in 44..48 {
        tile.0.top[j * 128 + 57..j * 128 + 63].fill(162);
    }
    let column = column(std::slice::from_ref(&tile.0), 300, 230, 1);
    let What::In(b, face, roof, false) = column.what else { panic!("missing hall") };
    assert_eq!(roof.ceiling(b, &face), row.floor + 22);
    let plan = tile.fit(row.key, 0, 260).expect("the two side halls remain clear");
    assert!(plan.row.core.is_some(), "the centre hall runs into a low roof");
    assert!((plan.route[0][0] - 300).abs() > 15);
    reset();
}

#[test]
fn hillside_grass_stays_in_the_yard_when_a_room_is_cut_into_the_bank() {
    reset();
    let (raw, row) = bank();
    let plain = PlaceRules::default().encode_wrl1();
    let on = [plain.as_slice(), &encode_plans(&[row]).unwrap()].concat();
    stage(&raw);
    assert_eq!(load(), 1);
    let under = top(300, 265);
    let yard = top(162, 265);
    assert_eq!(material(under), GRASS);
    assert_eq!(material(yard), GRASS);
    assert_eq!(rules(&on), 0);
    assert_eq!(material(top(300, 265)), CONCRETE, "a buried garden would sprout in the room");
    assert_eq!(top(162, 265), yard);
    assert_eq!(rules(&plain), 0);
    assert_eq!(top(300, 265), under);
    reset();
}

#[test]
fn the_old_uphill_porch_keeps_its_door_at_street_height_above_the_lower_hall() {
    reset();
    let (mut raw, mut row) = survey();
    // A short uphill bank under just the west end of the front, where
    // a garage and a paired stoop stand. The plan opens in the centre.
    for (k, height) in raw[64..64 + 65 * 65 * 2].chunks_exact_mut(2).enumerate() {
        let x = k as i16 % 65;
        let y = 140 + ((30 - x) * 5).clamp(0, 28);
        height.copy_from_slice(&y.to_le_bytes());
    }
    let flags = raw.len() - 16 - 48 + 8;
    raw[flags..flags + 4].copy_from_slice(&(3i32 | 128 | 260 << 8 | 12 << 24).to_le_bytes());
    stage(&raw);
    assert_eq!(load(), 1);
    row.outline = STATE.with(|st| outline(&st.packs.borrow()[0].verts[..4]));
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat();
    let head = STATE.with(|st| {
        let packs = st.packs.borrow();
        let (bi, p) = packs[0].facade_idx(218, 202, 1).unwrap();
        let b = &packs[0].buildings[bi];
        let spec = stoop_spec(b, &p, 260 - 168).unwrap();
        let centre = 200 + spec.center.floor() as i32;
        (centre, 168 + spec.portal_h)
    });
    let old: Vec<_> = (178..189).map(|y| (200..208).map(|z| read(218, y, z)).collect::<Vec<_>>()).collect();
    assert!(
        old.iter().any(|r| r[..3].iter().all(|&k| k == 0) && r[3..].iter().any(|&k| k != 0)),
        "fixture needs a recessed door"
    );
    assert_eq!(rules(&on), 0);
    assert_eq!(read(300, 150, 201), 0, "real door");
    assert_eq!(read(300, 150, 220), 0, "real hall");
    assert_ne!(read(head.0, head.1, 202), 0, "a light leak over the unused porch");
    for (dy, before) in old.iter().enumerate() {
        if before[..3].iter().all(|&k| k == 0) {
            let y = 178 + dy as i32;
            assert!((200..208).any(|z| read(218, y, z) != 0), "unplanned doorway at {y}");
        }
    }
    reset();
}

#[test]
#[cfg(feature = "offline-tools")]
fn two_seams_with_the_same_outline_cannot_put_the_stair_on_different_floors() {
    reset();
    let (raw, plan) = survey();
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[plan]).unwrap()].concat();
    let mut shifted = raw.clone();
    let style = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 16;
    assert_eq!(shifted[style], 32);
    shifted[style] = 36;
    // Each copy would pass by itself. Compare the actual fitted plan
    // whatever order the manifest lists the two tiles in.
    for (first, second) in [(&raw, &shifted), (&shifted, &raw)] {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let first = admission::SurveyTile::read(first).unwrap();
            let second = admission::SurveyTile::read(second).unwrap();
            let a = first.placement(0, &plan).unwrap();
            assert!(first.placement(0, &plan).unwrap() == a);
            assert!(second.placement(0, &plan).unwrap() != a);
            assert_eq!(second.placement(1, &plan).err(), Some("missing-row"));
        }
        assert_eq!(rules(&on), 0);
        stage(first);
        assert_eq!(check_building_tile(), 0);
        stage(first);
        assert_eq!(check_building_tile(), 0);
        stage(second);
        assert_eq!(check_building_tile(), -1, "the same stair changed pitch");
    }
    reset();
}

#[test]
fn projected_windows_are_the_only_pane_between_the_street_and_the_room() {
    reset();
    let (raw, plan) = survey();
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[plan]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    STATE.with(|st| {
        let mut packs = st.packs.borrow_mut();
        let b = &mut packs[0].buildings[0];
        assert!(b.has_rooms());
        b.seed = 2;
        b.home = true;
        b.module = 30;
        b.glass = Some(0.35);
        b.has_surveyed_bays = false;
        for form in [BayForm::Inherit, BayForm::Canted, BayForm::Square, BayForm::Round, BayForm::Turret] {
            b.traits.bay_form = form;
            let along = if form == BayForm::Turret { 3.0 } else { 17.0 };
            let mut p = Probe {
                along,
                round: along,
                long: 60.0,
                looks: 3 | (1 << 24),
                side: 1,
                on: [along, 0.0],
                ..Default::default()
            };
            p.house.projection = Some([32, 96]);
            let mut pane = false;
            for depth in (0..12).rev() {
                p.far = depth as f32 + 0.5;
                let k = synthetic_bay_at(b, &p, 47, 96, 47, 1).unwrap_or(0);
                if material(k) == GLASS {
                    pane = true;
                } else if pane {
                    assert_eq!(k, 0, "{form:?} backing at {}", p.far);
                }
            }
            assert!(pane, "missing {form:?} pane");
            p.inside = true;
            for depth in 0..3 {
                p.far = depth as f32 + 0.5;
                assert_eq!(front(b, &p, 47, 96, 47, p.far, 1, false), 0, "{form:?} wall at {}", p.far);
            }
        }
    });
    reset();
}

#[test]
fn a_projecting_bay_replaces_the_flat_pane_above_the_pavement() {
    reset();
    let (raw, plan) = survey();
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[plan]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    let mut clear = 0;
    for x in 364..386 {
        let y = 182;
        let pane = (189..200).any(|z| material(read(x, y, z)) == GLASS);
        let wall = (200..203).any(|z| read(x, y, z) != 0);
        assert!(wall || (189..200).any(|z| read(x, y, z) != 0), "gap at {x}");
        if pane && !wall {
            clear += 1;
        }
    }
    assert!(clear > 4, "the projecting bay still has a wall behind it");
    reset();
}

#[test]
fn a_bay_forbidden_over_the_road_leaves_the_flat_pane_in_place() {
    reset();
    let (mut raw, plan) = survey();
    let class = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for j in 36..40 {
        raw[class + j * 128 + 72..class + j * 128 + 78].fill(ROAD);
    }
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[plan]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    let y = 182;
    for x in 364..386 {
        assert!((190..203).any(|z| read(x, y, z) != 0), "no pane over road at {x}");
    }
    reset();
}

#[test]
fn a_lower_wing_needs_a_wall_between_its_roof_and_the_upper_rooms() {
    reset();
    let (raw, plan) = survey();
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[plan]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    for drop in [35, 12] {
        let low = 260 - drop;
        STATE.with(|st| {
            let mut packs = st.packs.borrow_mut();
            let p = &mut packs[0];
            p.roofs.clear();
            for j in 40..46 {
                p.top[j * 128 + 40..j * 128 + 80].fill(low as i16);
            }
        });
        bump_gen();
        for y in low + 1..260 {
            for x in 265..335 {
                assert_eq!(read(x, y, 229), 0, "above the lower roof");
                assert!((230..233).any(|z| read(x, y, z) != 0), "open setback at {x} {y}");
            }
        }
    }
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn a_low_court_must_not_cut_the_stair_off_from_a_full_height_wing() {
    reset();
    let (raw, row) = survey();
    let mut tile = admission::SurveyTile::read(&raw).unwrap();
    tile.0.roofs.clear();
    for j in 50..70 {
        tile.0.top[j * 128 + 50..j * 128 + 70].fill(200);
    }
    let candidate = tile.fit(row.key, 0, 260).expect("a stair fits at either end of this front");
    assert_eq!(candidate.row.roof, 260, "the centre only reaches the courtyard roof");
    assert_eq!(candidate.floors.len(), 4);
    assert!(candidate.row.core.is_some());
    reset();
}

#[test]
fn a_low_roof_or_raised_sill_cannot_put_glass_against_solid_fill() {
    reset();
    let (raw, mut row) = survey();
    // Simulate a plan ending at a rear wing while the front continues.
    // Its entrance is also a floor above the downhill end of the frontage.
    row.floor = 172;
    row.roof = 232;
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    assert!(STATE.with(|s| s.packs.borrow()[0].buildings[0].has_rooms()));
    let mut windows = 0;
    for y in [156, 186, 216, 249] {
        for x in 211..390 {
            for z in 190..203 {
                let k = read(x, y, z);
                if material(k) == GLASS {
                    assert!((173..232).contains(&y), "pane against the foundation or attic at {x} {y} {z}");
                    windows += 1;
                }
            }
        }
    }
    assert!(windows > 40, "windows of the occupied floors disappeared");
    reset();
}

#[test]
fn a_neighbours_lower_roof_cannot_take_the_side_off_a_room() {
    use crate::roofs::{FittedRoof, RoofKind};
    reset();
    let (raw, row) = survey();
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    STATE.with(|s| {
        let mut packs = s.packs.borrow_mut();
        let pack = &mut packs[0];
        // Survey overlaps west of x = 220. The low building wins those
        // columns because its row comes first in the tile index.
        let mut other = pack::read(&raw).unwrap().buildings.remove(0);
        other.first = pack.verts.len();
        other.low = [140, 250];
        other.high = [220, 350];
        pack.verts.extend([[140, 250, 3], [220, 250, 1], [220, 350, 1], [140, 350, 5]]);
        pack.edge_len.extend([80., 100., 80., 100.]);
        pack.buildings.insert(0, other);
        let flat = |height| FittedRoof { kind: RoofKind::Flat { height, parapet_h: 0 }, max_h: height, ..FittedRoof::SCAN };
        pack.roofs = vec![flat(180), flat(260)];
        let n = (pack.pw * pack.pw) as usize;
        pack.near = pack::PatchIndex::build(n, |put| {
            for i in 0..n {
                put(i, 0);
                put(i, 1);
            }
        });
    });
    bump_gen();
    for z in 270..330 {
        assert_eq!(read(219, 219, z), 0, "the lower neighbour owns the column");
        assert_ne!(read(220, 219, z), 0, "open onto the next roof at {z}");
    }
    reset();
}

#[test]
fn a_discarded_low_sample_does_not_make_an_interior_wall() {
    reset();
    let (raw, row) = survey();
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    let before = read(239, 218, 277);
    assert_eq!(before, 0, "expected an unoccupied part of the room");
    STATE.with(|s| {
        let mut packs = s.packs.borrow_mut();
        let p = &mut packs[0];
        p.roofs.clear();
        p.top[55 * 128 + 48] = 159;
        assert_eq!(p.roof_raster(&p.buildings[0], 240, 277), 260);
    });
    bump_gen();
    assert_eq!(read(239, 218, 277), before, "the riser must use the repaired roof too");
    reset();
}

/// The lights somebody is told of, as `[x, y, z, nx, nz, reach, share]`.
fn lamps([x, y, z]: [f64; 3]) -> Vec<[f32; 7]> {
    let n = crate::bay_hall_lamps(x, y, z) as usize;
    let words = unsafe { std::slice::from_raw_parts(crate::bay_hall_lamps_ptr(), 8 * 7) };
    words.chunks_exact(7).take(n).map(|row| row.try_into().unwrap()).collect()
}

#[test]
fn hall_lights_are_cells_that_can_be_broken_and_stay_out_of_other_places() {
    reset();
    crate::world_forget();
    let (raw, row) = survey();
    let plain = PlaceRules::default().encode_wrl1();
    let on = [plain.as_slice(), &encode_plans(&[row]).unwrap()].concat();
    stage(&raw);
    assert_eq!(load(), 1);
    let street = [300.5, 157., 180.5];
    assert!(lamps(street).is_empty(), "a building with no plan has none");
    assert_eq!(rules(&on), 0);
    let ([door, landing], floors) = STATE.with(|st| {
        let packs = st.packs.borrow();
        let p = &packs[0].buildings[0].rooms().unwrap().plan;
        ([p.route()[0], p.route()[2]], (0..=p.top_floor()).map(|i| p.floor_y(i).unwrap()).collect::<Vec<_>>())
    });
    let eye = |[x, z]: [i32; 2], floor: i32| [x as f64 + 0.5, floor as f64 + 17., z as f64 + 0.5];
    // Within the wall behind the point the light comes from.
    let lens = |l: &[f32; 7]| [l[0] - 2. * l[3], l[1], l[2] - 2. * l[4]].map(|v| v.floor() as i32);
    for &floor in &floors {
        let told = lamps(eye(landing, floor));
        assert!((1..=8).contains(&told.len()));
        for l in &told {
            let [x, y, z] = lens(l);
            assert_eq!(material(read(x, y, z)), LAMP);
            assert_eq!(l[6], 1.);
            assert!((l[1] - floor as f32 - 15.5).abs() <= 24., "a light of another floor");
        }
    }
    // In at the open door, but not through the front from further along it.
    assert!(!lamps(eye([door[0], door[1] - 12], floors[0])).is_empty());
    assert!(lamps(eye([door[0] + 45, door[1] - 12], floors[0])).is_empty());
    assert!(lamps(eye([door[0], door[1] - 90], floors[0])).is_empty());

    let before = lamps(eye(landing, floors[0]));
    let [x, y, z] = lens(&before[0]);
    let cut = |x0: i32, x1: i32| {
        let mut words = vec![1, 9 * 5];
        for (y, z) in (y - 4..=y + 4).flat_map(|y| (z - 2..=z + 2).map(move |z| (y, z))) {
            words.extend([x0, x1, y, z, 0]);
        }
        let room = crate::edits_room(words.len());
        unsafe { std::ptr::copy_nonoverlapping(words.as_ptr(), room, words.len()) };
        crate::world_edit(-1);
    };
    cut(x - 6, x);
    let half = lamps(eye(landing, floors[0]));
    assert_eq!(half.len(), before.len());
    assert!((0.01..0.99).contains(&half[0][6]), "half a fitting gives {}", half[0][6]);
    cut(x - 6, x + 7);
    assert_eq!(lamps(eye(landing, floors[0])), before[1..]);
    assert!(lamps(eye(landing, floors[1])).iter().all(|l| l[6] == 1.), "the floor above went out as well");
    crate::world_forget();
    assert_eq!(lamps(eye(landing, floors[0])), before);
    assert_eq!(rules(&plain), 0);
    assert!(lamps(eye(landing, floors[0])).is_empty());
    reset();
}

/// The upper room is tall enough to stand in. A surveyed street wall may
/// run higher than the ceiling over the flight at the back of this room.
#[test]
fn a_short_upper_storey_keeps_a_real_window_below_the_ceiling() {
    reset();
    let (raw, mut row) = survey();
    row.roof = row.floor + 32 + 24;
    let on = [PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    STATE.with(|s| {
        let mut packs = s.packs.borrow_mut();
        let b = &mut packs[0].buildings[0];
        assert_eq!(b.rooms().unwrap().plan.floor_y(1), Some(172));
        b.traits.bay_form = BayForm::None;
        b.traits.window_style = WindowStyle::Sash;
    });
    bump_gen();
    let mut light = 0;
    for x in 210..390 {
        for y in 175..202 {
            for z in 200..203 {
                if material(read(x, y, z)) == GLASS {
                    assert!(y < row.roof, "pane above the room at {x} {y} {z}");
                    if read(x, y, 205) == 0 { light += 1; }
                }
            }
        }
    }
    assert!(light > 100, "all the upper windows were bricked in ({light} cells of glass)");
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_finished_floor_includes_the_wing_across_the_tile_edge() {
    reset();
    let (raw, row) = survey();
    let key = row.key;
    let plain = PlaceRules::default().encode_wrl1();
    let plans = encode_plans(&[row]).unwrap();
    assert_eq!(rules(&[plain, plans].concat()), 0);
    let split = |start| {
        let mut p = admission::SurveyTile::read(&raw).unwrap().0;
        p.gz0 = start;
        let n = (p.pw * p.pw) as usize;
        p.near = pack::PatchIndex::build(n, |put| {
            for i in 0..n {
                put(i, 0);
            }
        });
        p
    };
    let mut tiles = [split(340 - 640), split(340)];
    assert_eq!(floor_access::inspect(&tiles[..1], key), Err("missing-coverage"));
    let whole = floor_access::inspect(&tiles, key).unwrap();
    assert!(whole.floors[2].share() >= 0.95, "{whole:?}");
    // Only the second tile has the low roof that cuts the top floor.
    tiles[1].roofs.clear();
    for j in 69..71 {
        tiles[1].top[j * 128 + 40..j * 128 + 80].fill(202);
    }
    let cut = floor_access::inspect(&tiles, key).unwrap();
    assert_eq!(cut.floors[1], whole.floors[1]);
    assert!(cut.floors[2].share() < 0.90, "{cut:?}");
    tiles.reverse();
    assert_eq!(floor_access::inspect(&tiles, key).unwrap(), cut);
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn upper_floor_reach_stops_at_a_low_wing_and_at_a_neighbours_wall() {
    reset();
    let (raw, row) = survey();
    let mut tile = admission::SurveyTile::read(&raw).unwrap();
    let pack = &mut tile.0;
    let p = plan::fit(&pack.buildings[0], &pack.verts[..4], row.floor, row.roof, None).unwrap();
    let reach = |tile: &admission::SurveyTile, bi, n| tile.floor_space(bi).reach(&p, n);
    assert!(reach(&tile, 0, 2) >= 0.95);
    tile.0.roofs.clear();
    // A low strip at the back leaves plenty of headroom one floor down.
    for j in 69..71 {
        tile.0.top[j * 128 + 40..j * 128 + 80].fill(202);
    }
    assert!(reach(&tile, 0, 1) >= 0.95);
    assert!(reach(&tile, 0, 2) < 0.90, "the way across the missing storey was counted as open");
    let pack = &mut tile.0;
    let mut other = pack::read(&raw).unwrap().buildings.remove(0);
    other.first = pack.verts.len();
    other.low = [190, 345];
    other.high = [410, 355];
    pack.verts.extend([[190, 345, 3], [410, 345, 1], [410, 355, 1], [190, 355, 5]]);
    pack.edge_len.extend([220., 10., 220., 10.]);
    pack.buildings.insert(0, other);
    let n = (pack.pw * pack.pw) as usize;
    pack.near = pack::PatchIndex::build(n, |put| {
        for i in 0..n {
            put(i, 0);
            put(i, 1);
        }
    });
    assert!(reach(&tile, 1, 1) < 0.90, "the way through a party wall was counted as open");
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn upper_floor_reach_can_be_restored_by_shifting_the_stair_within_the_same_wing() {
    reset();
    let (raw, row) = survey();
    let mut tile = admission::SurveyTile::read(&raw).unwrap();
    tile.0.roofs.clear();
    // A four-storey strip from x=265 to x=310. The centre of the lot
    // puts the last half metre of the flight under a two-storey roof.
    for j in 40..80 {
        tile.0.top[j * 128 + 40..j * 128 + 53].fill(200);
        tile.0.top[j * 128 + 62..j * 128 + 80].fill(200);
    }
    let c = tile.fit(row.key, 0, 260).expect("a stair fits between the two lower wings");
    assert_eq!(c.floors.len(), 4, "stair at {:?}", c.stair);
    assert!((280..=295).contains(&c.stair[0]));
    assert!(tile.placement(0, &c.row).is_ok());
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn a_detached_room_in_a_large_floor_is_not_rounded_away() {
    let width = 400;
    let mut open = vec![false; width * 300];
    for z in 0..300 {
        open[z * width..z * width + 350].fill(true);
    }
    for z in 120..141 {
        open[z * width + 370..z * width + 394].fill(true);
    }
    // Six cells are not wide enough, but the seventh joins the room.
    let low = [-40, 30];
    let mut gap = None;
    for z in 127..=133 {
        open[z * width + 350..z * width + 370].fill(true);
        let f = floor_access::connected(low, width, &open, Some([0, 100]), true);
        assert!(f.share() > admission::REACH);
        if z == 132 {
            assert!(f.detached.cells >= floor_access::ROOM);
            assert_eq!(f.detached.low, [333, 153]);
            assert_eq!(f.detached.high, [350, 167]);
            gap = Some(f.share());
        } else if z == 133 {
            assert!(f.share() > gap.unwrap());
            assert_eq!(f.detached.cells, 0);
            assert_eq!(f.clear, f.reached);
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_installed_landing_needs_nineteen_clear_cells_above_it() {
    reset();
    let (raw, row) = survey();
    let key = row.key;
    assert_eq!(rules(&[PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat()), 0);
    let packs = [admission::SurveyTile::read(&raw).unwrap().0];
    let plan = &packs[0].buildings[0].rooms().unwrap().plan;
    let [x, z] = plan.route()[2];
    let y = plan.floor_y(0).unwrap();
    let good = floor_access::inspect(&packs, key).unwrap();
    assert!(good.floors[0].share() > 0.);
    let blocked = |dy| floor_access::inspect_with(&packs, key, |c, i, j, k| {
        if (i, j, k) == (x, y + dy, z) { kind(CONCRETE, grey(1)) } else { kind_outside_tunnels(c, i, j, k, 1) }
    }).unwrap();
    assert_eq!(blocked(20), good);
    let bad = blocked(19);
    assert_eq!(bad.floors[0].share(), 0.);
    assert!(bad.floors[0].detached.cells > floor_access::ROOM);
    assert_eq!(bad.floors[1..], good.floors[1..]);
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn a_low_plan_under_a_high_roof_reports_the_usable_storey_and_ignores_a_vent() {
    reset();
    let (raw, mut row) = survey();
    row.roof = 202;
    let key = row.key;
    assert_eq!(rules(&[PlaceRules::default().encode_wrl1(), encode_plans(&[row]).unwrap()].concat()), 0);
    let mut tile = admission::SurveyTile::read(&raw).unwrap().0;
    tile.roofs.clear();
    let dropped = floor_access::inspect(std::slice::from_ref(&tile), key).unwrap();
    assert_eq!(dropped.roof, 202);
    assert!(dropped.above.cells >= floor_access::STOREY, "{dropped:?}");
    for j in 40..80 {
        tile.top[j * 128 + 40..j * 128 + 80].fill(202);
    }
    for j in 57..62 {
        tile.top[j * 128 + 57..j * 128 + 62].fill(260);
    }
    let cap = floor_access::inspect(&[tile], key).unwrap();
    assert!(cap.above.cells < floor_access::STOREY, "{cap:?}");
    reset();
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_tile_with_the_street_can_supply_one_plan_to_both_sides_of_a_seam() {
    use admission::SurveyTile;
    reset();
    let (raw, row) = survey();
    let tile = |z| {
        let mut t = SurveyTile::read(&raw).unwrap();
        t.0.gz0 = z;
        let n = (t.0.pw * t.0.pw) as usize;
        t.0.near = pack::PatchIndex::build(n, |put| {
            for i in 0..n {
                put(i, 0);
            }
        });
        t
    };
    // The building spans z=200..400. Only the front tile has the
    // pavement and all the landings, but both have the same outline.
    let mut rear = tile(390);
    let front = tile(390 - 640);
    assert!(rear.fit(row.key, 0, row.roof).is_err());
    let normal = front.fit(row.key, 0, row.roof).expect("a complete walk from the street");
    for pair in [[(&rear, 0), (&front, 0)], [(&front, 0), (&rear, 0)]] {
        let c = SurveyTile::fit_copies(row.key, row.roof, &pair, None).unwrap();
        assert_eq!(c.floors, normal.floors);
        assert_eq!(c.approach, normal.approach);
        assert_eq!(c.route, normal.route);
        assert_eq!(c.stair, normal.stair);
        assert_eq!(c.row, normal.row);
    }
    assert_eq!(SurveyTile::fit_copies(row.key, row.roof, &[(&front, 0), (&rear, 1)], None).err(), Some("missing-row"));
    rear.0.buildings[0].storey += 4;
    assert_eq!(SurveyTile::fit_copies(row.key, row.roof, &[(&front, 0), (&rear, 0)], None).err(), Some("copy-changed"));
    assert!(SurveyTile::fit_copies(row.key, row.roof, &[(&rear, 0), (&front, 0)], None).is_err());
    reset();
}
