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
