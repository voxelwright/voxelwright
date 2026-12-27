use super::*;
use crate::bay::building_rules::{Tier, Tower, encode_towers};

fn tower() -> Tower {
    Tower {
        key: crate::houses::record::key([200, 200], [400, 400]),
        base: 140,
        root: vec![[200, 200, 3], [400, 200, 1], [400, 400, 1], [200, 400, 5]],
        tiers: vec![
            Tier { parent: None, top: 228, ring: vec![] },
            Tier { parent: Some(0), top: 657, ring: vec![[245, 245], [355, 245], [355, 355], [245, 355]] },
            Tier { parent: Some(1), top: 687, ring: vec![[280, 280], [320, 280], [320, 320], [280, 320]] },
        ],
    }
}

fn rules(bytes: &[u8]) -> i32 {
    STATE.with(|st| *st.room.borrow_mut() = bytes.to_vec());
    load_rules()
}

fn load_survey(cooked: bool) {
    STATE.with(|st| *st.room.borrow_mut() = pack());
    if cooked {
        assert!(cook(true) > 0);
        STATE.with(|st| *st.room.borrow_mut() = st.cooked.borrow().clone());
    }
    assert_eq!(load(), 1);
}

fn samples() -> Vec<Kind> {
    let mut cells = Vec::new();
    for &(x, z) in &[(205, 225), (240, 225), (245, 265), (246, 284), (305, 300), (355, 322)] {
        for y in (150..700).step_by(3) {
            let k = kind_single(x, y, z);
            assert_eq!(kind_single_paged(x, y, z), k, "worker at {x},{y},{z}");
            assert_eq!(solid_single(x, y, z), k != 0, "collision at {x},{y},{z}");
            cells.push(k);
        }
    }
    cells
}

#[test]
fn tower_resolves_on_both_load_orders_and_releases_its_sectors_on_removal() {
    let off = PlaceRules::default().encode_wrl1();
    let section = encode_towers(&[tower()]).unwrap();
    let on = [off.as_slice(), section.as_slice()].concat();
    let mut reference = None;
    for cooked in [false, true] {
        reset();
        assert_eq!(rules(&off), 0);
        load_survey(cooked);
        let old = samples();
        let old_span = span(4, 4, 0);
        assert_eq!(rules(&on), 0);
        for (x, z, roof) in [(222, 280, 228), (246, 300, 657), (302, 300, 687), (320, 300, 657)] {
            assert_eq!(material(kind_single(x, roof, z)), ROOFING);
            assert_eq!(kind_single(x, roof + 1, z), 0);
            assert_eq!(footing(x, z).0, roof + 1);
            assert_eq!(column_built(x, z).1, roof);
        }
        assert!(span(4, 4, 0).1 >= 10);
        let new = samples();
        assert_ne!(old, new);
        assert_eq!(&new, reference.get_or_insert_with(|| new.clone()));
        for bad in [&on[..on.len() - 1], &[on.as_slice(), &section].concat()] {
            assert_eq!(rules(bad), -1);
            assert_eq!(samples(), new);
        }
        assert_eq!(rules(&off), 0);
        assert_eq!(samples(), old);
        assert_eq!(span(4, 4, 0), old_span);
        clear();
        assert_eq!(rules(&on), 0);
        load_survey(cooked);
        assert_eq!(samples(), new);
    }
    reset();
}

#[test]
fn a_shafts_four_sides_have_windows_in_their_own_wall_planes() {
    reset();
    let mut enabled = PlaceRules::default().encode_wrl1();
    enabled.extend(encode_towers(&[tower()]).unwrap());
    assert_eq!(rules(&enabled), 0);
    load_survey(true);
    for (ox, oz, dx, dz) in [(245i32, 245i32, 1, 0), (245, 354, 1, 0), (245, 245, 0, 1), (354, 245, 0, 1)] {
        let mut glass = 0;
        for along in 5..105 {
            for y in 300..364 {
                let at = |d| {
                    kind_single(
                        ox + along * dx + (300 - ox).signum() * dz * d,
                        y,
                        oz + along * dz + (300 - oz).signum() * dx * d,
                    )
                };
                assert_eq!(at(-1), 0);
                assert_ne!(material(at(5)), GLASS);
                glass += usize::from((0..3).any(|d| material(at(d)) == GLASS));
            }
        }
        assert!(glass > 50, "blank shaft at {ox},{oz} along {dx},{dz}");
    }
    let mut s = Scratch::new();
    for lod in 0..=2 {
        for sy in [3, 5, 10] {
            check_streamed_sector(&mut s, 4 >> lod, sy >> lod, 3 >> lod, lod);
        }
    }
    reset();
}

#[test]
fn a_different_outline_with_the_same_bounds_does_not_take_the_tower() {
    reset();
    let mut other = tower();
    other.root[1][1] += 10;
    let mut rules_bytes = PlaceRules::default().encode_wrl1();
    rules_bytes.extend(encode_towers(&[other]).unwrap());
    load_survey(false);
    let old = samples();
    assert_eq!(rules(&rules_bytes), 0);
    assert_eq!(samples(), old);
    reset();
}

#[test]
fn a_low_terrace_meets_uphill_ground_without_lifting_its_downhill_end() {
    reset();
    let mut row = tower();
    row.tiers.truncate(1);
    row.tiers[0].top = 164;
    let mut bytes = PlaceRules::default().encode_wrl1();
    bytes.extend(encode_towers(&[row]).unwrap());
    assert_eq!(rules(&bytes), 0);
    load_survey(false);
    assert!(ground(380, 300) > 164 && ground(225, 300) < 164);
    for x in [225, 380] {
        let g = ground(x, 300);
        assert_eq!(footing(x, 300).0, g.max(164) + 1);
        assert_eq!(column_built(x, 300).1, g.max(164));
        assert_eq!(kind_single(x, g.max(164) + 1, 300), 0);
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
fn a_tile_without_outlines_shares_the_shaft_but_keeps_its_gaps_and_neighbours() {
    let off = PlaceRules::default().encode_wrl1();
    let mut on = off.clone();
    on.extend(encode_towers(&[tower()]).unwrap());
    for cold in [false, true] {
        reset();
        if cold {
            assert_eq!(rules(&on), 0);
        }
        STATE.with(|st| *st.room.borrow_mut() = blocks());
        assert_eq!(load(), 1);
        if !cold {
            assert_eq!(rules(&on), 0);
        }
        assert_eq!(column_built(300, 300).1, 687);
        assert_ne!(kind_single(300, 600, 300), 0);
        assert_eq!(kind_single(300, 600, 300), kind_single_paged(300, 600, 300));
        assert!(solid_single(300, 600, 300));
        assert!(span(4, 4, 0).1 >= 10);
        assert_eq!(column_built(205, 300).1, 228);
        assert_eq!(column_built(425, 300).1, 260);
        assert_eq!(kind_single(300, 210, 270), 0);
        assert_eq!(rules(&off), 0);
        assert_eq!(column_built(300, 300).1, 260);
        assert_eq!(kind_single(300, 600, 300), 0);
    }
    reset();
}

#[test]
#[cfg(feature = "offline-tools")]
fn release_checks_each_copy_even_after_a_successful_match() {
    reset();
    let mut on = PlaceRules::default().encode_wrl1();
    on.extend(encode_towers(&[tower()]).unwrap());
    assert_eq!(rules(&on), 0);
    let check = |bytes| {
        STATE.with(|st| *st.room.borrow_mut() = bytes);
        check_building_tile()
    };
    assert_eq!(check(blocks()), 1);
    assert_eq!(check(pack()), 0);
    assert_eq!(check(pack()), 0);
    let mut conflict = pack();
    // Identical footprint, but a different foundation on the next tile.
    let base = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 20;
    conflict[base..base + 4].copy_from_slice(&143i32.to_le_bytes());
    assert_eq!(check(conflict), -1);
    assert!(STATE.with(|st| st.packs.borrow().is_empty()));
    reset();
}

#[test]
fn a_resident_coarse_tile_follows_streamed_landmark_ownership() {
    reset();
    landmarks(true);
    let mut on = PlaceRules::default().encode_wrl1();
    on.extend(encode_towers(&[tower()]).unwrap());
    assert_eq!(rules(&on), 0);
    STATE.with(|st| *st.room.borrow_mut() = blocks());
    assert_eq!(load(), 1);
    let mut landmark = landmarks::a_bridge(37);
    landmark.flags |= landmarks::FLAG_OWNS_ALL;
    let install = || {
        STATE.with(|st| *st.room.borrow_mut() = landmark.encode_lnd1());
        assert_eq!(crate::world_landmark_load(), 1);
    };
    let top = || STATE.with(|st| st.packs.borrow()[0].mass(300, 300, 110, 3).unwrap().0);
    assert_eq!(top(), 687);
    install();
    assert_eq!(hero(37, 300, 300, 110, 0), 1);
    assert_eq!(top(), 260);
    #[cfg(feature = "offline-tools")]
    {
        STATE.with(|st| *st.room.borrow_mut() = pack());
        assert_eq!(check_building_tile(), -1, "covered tower passed release preflight");
    }
    assert_eq!(crate::world_landmark_drop(37), 1);
    assert_eq!(top(), 687);
    install();
    assert_eq!(top(), 260);
    reset();
}

#[test]
fn one_floor_plan_crosses_the_podium_into_the_shaft_below_the_crown() {
    use crate::bay::building_rules::{PlanRecord, encode_plans, outline};
    reset();
    let t = tower();
    let row = PlanRecord { key: t.key, outline: outline(&t.root), floor: 160, roof: 657, core: Some([300, 300]) };
    let mut shell = PlaceRules::default().encode_wrl1();
    shell.extend(encode_towers(&[t]).unwrap());
    let with_rooms = [shell.as_slice(), &encode_plans(&[row]).unwrap()].concat();
    assert_eq!(rules(&with_rooms), 0);
    #[cfg(feature = "offline-tools")]
    {
        STATE.with(|st| *st.room.borrow_mut() = pack());
        assert_eq!(check_building_tile(), 0, "both sections must bind to this tile");
    }
    load_survey(true);
    let ([x, z], floors) = STATE.with(|st| {
        let packs = st.packs.borrow();
        let p = &packs[0].buildings[0].rooms().unwrap().plan;
        (p.route()[2], (0..=p.top_floor()).map(|n| p.floor_y(n).unwrap()).collect::<Vec<_>>())
    });
    assert!(floors.len() >= 14);
    let air = floors.last().unwrap() + 12;
    for y in floors {
        assert_ne!(kind_single(x, y, z), 0);
        assert!(!solid_column_range(x, z, y + 1, y + 21), "blocked landing at {y}");
        assert_eq!(kind_single_paged(x, y + 12, z), 0);
    }
    // The outermost cell can be a window recess. Require a real backing
    // or pane within the thickness of the wall at every storey.
    for z in 248..352 {
        for y in 229..657 {
            assert!((245..248).any(|u| kind_single(u, y, z) != 0), "lost the shaft wall at {y}, {z}");
        }
    }
    assert_eq!(material(kind_single(260, 657, z)), ROOFING);
    assert_eq!(material(kind_single(300, 687, 300)), ROOFING);
    let mut scratch = Scratch::new();
    for y in [228, 440, 657] {
        check_streamed_sector(&mut scratch, 4, y >> 6, 4, 0);
    }
    assert_eq!(rules(&shell), 0);
    assert_ne!(kind_single(x, air, z), 0, "rooms survived rollback");
    assert_eq!(material(kind_single(300, 687, 300)), ROOFING);
    reset();
}
