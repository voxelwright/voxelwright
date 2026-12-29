use super::*;
use crate::fittings::{self, Sort};
use crate::houses::{GroundPattern, HouseStyle, HouseTuning, Site, record, tuning};

fn corner() -> Site {
    let mut site = Site::level([1000, 2000], 0, 160);
    site.style = HouseStyle::BrickCommercial as u8;
    site.width = 800;
    site.extras.ground_pattern = GroundPattern::ShopStair as u8;
    site
}

fn houses(sites: &[Site]) -> Vec<u8> {
    let mut bytes = record::encode(sites);
    bytes.extend(record::encode_extras(&sites.iter().map(|s| s.extras).collect::<Vec<_>>()));
    bytes
}

fn request(site: &Site) -> Vec<u8> {
    use crate::houses::ShopUse::{Boutique, Salon};
    let bytes = record::encode_shop_uses(&site.encode_record(), &site.extras, [Boutique, Salon, Salon]);
    assert_eq!(&bytes[..8], b"HSU1\x03\x02\x01\x01");
    bytes
}

fn load_sections(sections: &[&[u8]]) -> i32 {
    let mut bytes = PlaceRules::default().encode_wrl1();
    for section in sections { bytes.extend_from_slice(section); }
    STATE.with(|s| *s.room.borrow_mut() = bytes);
    load_rules()
}

#[test]
fn a_setback_can_lower_former_building_ground_that_copied_the_street() {
    let mut site = Site::level([2300, 2150], 0, 143);
    site.key = record::key([200, 200], [400, 400]);
    site.streets = 1;
    let replacement = houses(&[site]);
    for surface in [PAVEMENT, ROAD] {
        let mut raw = pack();
        let start = 64 + 65 * 65 * 2 + 128 * 128 * 2;
        raw[start + 36 * 128..start + 40 * 128].fill(surface);
        // A section of the public street already passes beneath the surveyed overhang.
        raw[start + 40 * 128 + 52..start + 40 * 128 + 56].fill(surface);
        let mut cooked = Vec::new();
        write_bayc(&read(&raw).unwrap(), &mut cooked);
        for tile in [&raw, &cooked] {
            for cold in [false, true] {
                reset();
                if cold { assert_eq!(load_sections(&[&replacement]), 0); }
                STATE.with(|s| s.room.borrow_mut().clone_from(tile));
                assert_eq!(load(), 1);
                if !cold { assert_eq!(load_sections(&[&replacement]), 0); }
                STATE.with(|s| state_with_ref(&s.packs, |packs| {
                    let p = &packs[0];
                    assert!(!p.buildings[0].stands());
                    for x in (238..295).step_by(4) {
                        let street = column(packs, x, 198, 1);
                        assert!(street.g > 145);
                        assert_eq!(material(street.ground), if surface == ROAD { ASPHALT } else { CONCRETE });
                        for z in [202, 207, 212] {
                            assert_eq!(p.class[p.cell(x, z).unwrap()] & 7, surface, "copied the neighbouring material");
                            let apron = column(packs, x, z, 1);
                            if z == 202 && (260..280).contains(&x) {
                                assert_eq!((apron.g, apron.kerb, material(apron.ground)), (street.g, street.kerb, material(street.ground)),
                                    "a street under an overhang was already paved");
                                continue;
                            }
                            assert_eq!(apron.g, 143, "old mound left in the setback at {x},{z}");
                            assert_eq!((material(apron.ground), apron.kerb), (CONCRETE, 1));
                        }
                    }
                }));
                assert_eq!(load_sections(&[]), 0);
                assert!(ground(260, 207) > 145);
                assert_eq!(load_sections(&[&replacement]), 0);
                assert_eq!(ground(260, 207), 143);
            }
        }
    }
    reset();
}

#[test]
fn a_surveyed_kerb_outside_the_setback_still_decides_footing_on_copied_road() {
    reset();
    let mut site = Site::level([2300, 2600], 0, 143);
    site.key = record::key([200, 200], [400, 400]);
    site.streets = 1;
    assert_eq!(load_sections(&[&houses(&[site])]), 0);
    let mut raw = pack();
    let start = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    raw[start + 36 * 128..start + 40 * 128].fill(ROAD);
    STATE.with(|s| *s.room.borrow_mut() = raw);
    assert_eq!(load(), 1);
    assert_eq!(take_kerbs(&[(false, vec![[0, 202], [600, 202]])]), 1);
    STATE.with(|s| state_with_ref(&s.packs, |packs| {
        let (x, z) = (260, 202);
        let p = &packs[0];
        assert_eq!(p.class[p.cell(x, z).unwrap()] & 7, ROAD);
        let c = column(packs, x, z, 1);
        assert_eq!((material(c.ground), c.kerb), (CONCRETE, 1));
        assert_eq!(footing(x, z), (c.g + 2, true, 0));
    }));
    reset();
}

#[test]
fn a_setback_clears_the_coarse_roof_above_a_paved_sample() {
    let mut raw = Vec::new();
    for word in [0x3159_4142i32, 0, 0, 640, 40, 17, 0, 0, 20, 32, 0, 0, 0, 0, 0, 0] {
        raw.extend(word.to_le_bytes());
    }
    raw.extend(std::iter::repeat_n(150i16.to_le_bytes(), 17 * 17).flatten());
    raw.extend(std::iter::repeat_n(260i16.to_le_bytes(), 32 * 32).flatten());
    raw.extend(std::iter::repeat_n(PAVEMENT | BUILT, 32 * 32));
    raw.extend(std::iter::repeat_n(3, 32 * 32));
    let mut cooked = Vec::new();
    write_bayc(&read(&raw).unwrap(), &mut cooked);
    let mut site = Site::level([800, 1140], 0, 150);
    site.streets = 1;
    let replacement = houses(&[site]);
    for tile in [&raw, &cooked] {
        reset();
        STATE.with(|s| s.room.borrow_mut().clone_from(tile));
        assert_eq!(load(), 1);
        for placed in [false, true, false] {
            let section = if placed { replacement.as_slice() } else { &[] };
            assert_eq!(load_sections(&[section]), 0);
            STATE.with(|s| state_with_ref(&s.packs, |packs| {
                let c = column(packs, 128, 96, 16);
                let heroes_snap = super::all_heroes_snapshot();
                let own = owned_column(packs, &[0], &heroes_snap, &[], &[], &[], &[], false, 128, 96, 16, 0);
                assert_eq!(matches!(c.what, What::Mass(..)), !placed, "coarse pavement in the setback");
                assert_eq!(matches!(own.what, OwnedWhat::Mass(..)), !placed, "owned coarse pavement in the setback");
                if placed {
                    assert!(matches!(c.what, What::Open) && matches!(own.what, OwnedWhat::Open));
                    assert_eq!((c.g, c.kerb, c.ground), (own.g, own.kerb, own.ground));
                }
            }));
        }
    }
    reset();
}

fn boards(site: &Site) -> Vec<String> {
    let x = site.corner[0] / 10;
    let z = site.corner[1] / 10;
    let _ = fittings::tell(x - 64, z - 64, 320);
    let mut boards = fittings::standing(None, |f| {
        f.sort == Sort::Fascia && (x..x + 200).contains(&(f.pos32[0] / 32))
    });
    boards.sort_by_key(|f| f.pos32[0]);
    boards.into_iter().map(|f| f.text.unwrap()).collect()
}

#[test]
fn single_home_rejects_split_or_infeasible_plans_before_replacing_the_city() {
    reset();
    fittings::clear();
    let shop = corner();
    let order = request(&shop);
    let home = crate::houses::tests::single_home_site(HouseStyle::StuccoApartment);
    let second = crate::houses::tests::single_home_site(HouseStyle::Edwardian);
    let mut gable = crate::houses::tests::measured_gable_site(18);
    gable.corner[0] += 4000;
    for site in [&home, &second] {
        assert_eq!(load_sections(&[&houses(&[site.clone(), shop.clone(), gable.clone()]), &order]), 0);
        assert_eq!(boards(&shop), ["BOUTIQUE", "SALON", "SALON"]);
    }
    let generation = pack_gen();
    let mut other = home.clone();
    other.extras = record::HouseExtras::DEFAULT;
    assert_eq!(load_sections(&[&houses(&[home.clone(), gable, other])]), -1);
    for mutation in 0..10 {
        let mut bad = home.clone();
        match mutation {
            0 => bad.width = 308,
            1 => bad.floors = 2,
            2 => bad.streets = 3,
            3 => bad.style = HouseStyle::ModernFlat.as_u8(),
            4 => bad.extras.ornament |= record::ORN_SECONDARY_WING,
            5 => bad.extras.wing_seams = 2,
            6 => bad.eave_2dm = 0,
            7 => bad.eave_2dm = 255,
            8 => bad.trade = record::HouseTrade::Grocery.as_u8(),
            _ => bad.depth = 600,
        }
        assert_eq!(load_sections(&[&houses(&[bad])]), -1, "mutation {mutation}");
        assert_eq!(pack_gen(), generation);
        assert_eq!(boards(&shop), ["BOUTIQUE", "SALON", "SALON"]);
    }
    assert_eq!(load_sections(&[]), 0);
}

#[test]
fn measured_gable_and_ordered_shops_load_together_or_leave_the_previous_city_intact() {
    reset();
    fittings::clear();
    let shop = corner();
    let mut home = crate::houses::tests::measured_gable_site(18);
    let order = request(&shop);
    for pair in [[shop.clone(), home.clone()], [home.clone(), shop.clone()]] {
        assert_eq!(load_sections(&[&houses(&pair), &order]), 0);
        assert_eq!(boards(&shop), ["BOUTIQUE", "SALON", "SALON"]);
    }
    home.style = HouseStyle::VictorianFlat.as_u8();
    assert_eq!(load_sections(&[&houses(&[home, shop.clone()])]), -1);
    assert_eq!(boards(&shop), ["BOUTIQUE", "SALON", "SALON"]);
    assert_eq!(load_sections(&[]), 0);
}

#[test]
fn load_rules_matches_the_wing_after_reordering_and_forgets_the_request() {
    reset();
    fittings::clear();
    let site = corner();
    let mut other = site.clone();
    other.corner[0] += 4000;
    let order = request(&site);
    let pack = houses(&[site.clone(), other.clone()]);
    assert_eq!(load_sections(&[&pack]), 0);
    let original = boards(&site);
    assert_eq!(original.len(), 3);
    assert_eq!(boards(&other), original);
    let swapped = houses(&[other.clone(), site.clone()]);
    for sections in [[&order, &pack], [&swapped, &order]] {
        assert_eq!(load_sections(&[sections[0], sections[1]]), 0);
        assert_eq!(boards(&site), ["BOUTIQUE", "SALON", "SALON"]);
        assert_eq!(boards(&other), original);
    }
    assert_eq!(load_sections(&[&pack]), 0);
    assert_eq!(boards(&site), original);
    assert_eq!(boards(&other), original);
    assert_eq!(load_sections(&[]), 0);
    assert!(boards(&site).is_empty());
    let right = site.mirrored();
    assert_eq!(load_sections(&[&request(&right), &houses(std::slice::from_ref(&right))]), 0);
    assert_eq!(boards(&right), ["BOUTIQUE", "SALON", "SALON"]);
    assert_eq!(load_sections(&[]), 0);
    reset();
}

#[test]
fn load_rules_rejects_bad_shop_sections_without_touching_the_installed_world() {
    reset();
    fittings::clear();
    let active = corner();
    let tuning = HouseTuning { ground_scale: 1.125, ..HouseTuning::DEFAULT };
    let pack = houses(std::slice::from_ref(&active));
    let arc = crate::place_rules::encode_arc1(&[crate::place_rules::BuildingTrait { key: 13, ..Default::default() }]);
    assert_eq!(load_sections(&[&pack, &arc, &request(&active), &tuning.encode()]), 0);
    let generation = pack_gen();
    let registered = fittings::standing(None, |_| true);
    let location = stand(landmarks::HOUSES);
    let mut target = corner();
    target.key = 2;
    target.corner[0] += 4000;
    let other = houses(std::slice::from_ref(&target));
    let order = request(&target);
    let reject = |sections: &[&[u8]]| {
        assert_eq!(load_sections(sections), -1);
        assert_eq!(pack_gen(), generation);
        assert_eq!(tuning::active(), tuning);
        assert_eq!(stand(landmarks::HOUSES), location);
        assert!(landmarks::built_over(active.key));
        assert!(!landmarks::built_over(target.key));
        assert_eq!(fittings::standing(None, |_| true), registered);
        assert_eq!(STATE.with(|s| s.rules.borrow().building_traits.len()), 1);
    };
    reject(&[&order]);
    reject(&[&pack, &order]);
    reject(&[&other, &order, &order]);
    reject(&[&other, &order, &[0]]);
    for end in 1..order.len() {
        reject(&[&other, &order[..end]]);
    }
    for (at, byte) in [(3, b'2'), (4, 2), (4, 4), (5, 0), (6, 3), (7, 255)] {
        let mut bad = order.clone();
        bad[at] = byte;
        reject(&[&other, &bad]);
    }
    // Stale key, corner, rotation, elevation, centimetre width (same q), seed, slope and extras.
    for at in [8, 16, 24, 28, 32, 44, 48, 128 + 1] {
        let mut stale = other.clone();
        stale[at] ^= 1;
        reject(&[&stale, &order]);
    }
    let mut duplicate = target.clone();
    reject(&[&houses(&[target.clone(), duplicate.clone()]), &order]);
    duplicate.key += 1;
    reject(&[&houses(&[target.clone(), duplicate.clone()]), &order]);
    duplicate.key = target.key;
    duplicate.seed += 1;
    reject(&[&houses(&[target.clone(), duplicate]), &order]);
    let low = HouseTuning { ground_scale: 0.75, ..HouseTuning::DEFAULT };
    reject(&[&low.encode(), &other, &order]);
    for change in [
        (|s: &mut Site| s.width = 720) as fn(&mut Site),
        |s| s.key = 0,
        |s| s.corner[0] = i32::MAX,
        |s| s.style = HouseStyle::Edwardian as u8,
        |s| s.extras.wing_seams = 2,
        |s| s.extras.roof_extra = 255,
        |s| s.extras.cladding = 255,
        |s| s.extras.win_extra = 255,
        |s| s.extras.bay_extra = 255,
        |s| s.extras.side_ground = 255,
        |s| s.extras.entry_style = 255,
        |s| s.extras.ground_pattern = 0,
    ] {
        let mut invalid = target.clone();
        change(&mut invalid);
        reject(&[&houses(&[active.clone(), invalid.clone()]), &request(&invalid)]);
    }
    // An old pack can install tuning incompatible with the incoming plan.
    assert_eq!(load_sections(&[&low.encode()]), 0);
    assert_eq!(load_sections(&[&other, &order]), 0);
    assert_eq!(tuning::active(), HouseTuning::DEFAULT);
    assert_eq!(boards(&target), ["BOUTIQUE", "SALON", "SALON"]);
    assert_eq!(load_sections(&[]), 0);
    reset();
}

#[test]
fn resident_lots_match_cold_tiles_after_add_move_reject_and_remove() {
    let mut replaced = corner();
    replaced.key = record::key([200, 200], [400, 400]);
    replaced.corner = [2300, 2000];
    let mut beside = corner();
    beside.corner = [3900, 2000];
    beside.streets = 1;
    let mut moved = beside.clone();
    moved.corner[0] -= 80;
    // Two wings of one source can move the same wall. Only siblings follow file order.
    let mut independent = moved.clone();
    independent.key = 2;
    let sections = [
        Vec::new(), houses(&[replaced]), houses(std::slice::from_ref(&beside)), houses(std::slice::from_ref(&moved)),
        houses(&[beside.clone(), moved.clone()]), houses(&[moved, beside.clone()]),
        houses(&[beside.clone(), independent.clone()]), houses(&[independent, beside]),
    ];
    let raw = pack();
    let mut cooked = Vec::new();
    write_bayc(&read(&raw).unwrap(), &mut cooked);

    let snapshot = || {
        let mut tile = Vec::new();
        STATE.with(|s| write_bayc(&s.packs.borrow()[0], &mut tile));
        let cells: Vec<_> = (190..420).step_by(3).flat_map(|x| {
            (140..280).step_by(7).map(move |y| kind_single(x, y, 300))
        }).collect();
        (tile, cells)
    };
    for bytes in [&raw, &cooked] {
        let boot = |index: usize| {
            reset();
            assert_eq!(load_sections(&[&sections[index]]), 0);
            STATE.with(|s| s.room.borrow_mut().clone_from(bytes));
            assert_eq!(load(), 1);
            snapshot()
        };
        let fresh = [0, 1, 2, 3, 4, 5, 6, 7].map(boot);
        assert!(fresh[0].0 != fresh[1].0 && fresh[0].0 != fresh[2].0 && fresh[2].0 != fresh[3].0);
        assert!(fresh[0].1 != fresh[1].1 && fresh[2].1 != fresh[3].1);
        assert!(fresh[4].0 != fresh[5].0, "the second line must change the shared wall");
        assert!(fresh[6].0 == fresh[4].0 && fresh[7] == fresh[6], "independent lots must fit the wall in key order");
        for start in [0, 1] {
            boot(start);
            for index in [1, 0, 2, 3, 4, 5, 7, 6, 2, 7, 1, 2, 0] {
                assert_eq!(load_sections(&[&sections[index]]), 0);
                let (tile, cells) = snapshot();
                assert!(tile == fresh[index].0, "resident tile differs from cold load at {index} from {start}");
                assert!(cells == fresh[index].1, "stale cells at {index} from {start}");
                let generation = pack_gen();
                assert_eq!(load_sections(&[&sections[1], b"HSU1"]), -1);
                assert_eq!(pack_gen(), generation);
                assert!(snapshot() == fresh[index]);
            }
        }
    }
    reset();
}

#[test]
fn resident_lots_restore_sidewalks_overridden_by_a_cross_tile_bridge() {
    reset();
    let mut bridge = read(&wide_skybridge_tile(0, 41)).unwrap();
    // A pavement repair on the approach gets reversed when the adjacent tile arrives.
    let k = 27 * 80 + 40;
    bridge.class[k] = PAVEMENT;
    bridge.restored_sidewalk.resize(80 * 80 / 64 + 1, 0);
    bridge.restored_sidewalk[k >> 6] |= 1 << (k & 63);
    let mut cooked = Vec::new();
    write_bayc(&bridge, &mut cooked);
    let mut adjacent = wide_skybridge_tile(0, 41);
    adjacent[24..28].copy_from_slice(&400i32.to_le_bytes());
    adjacent[40..44].copy_from_slice(&400i32.to_le_bytes());
    adjacent[48..56].fill(0);
    adjacent.truncate(64 + 41 * 41 * 2 + 80 * 80 * 4);
    let mut site = corner();
    site.key = record::key(bridge.buildings[0].low, bridge.buildings[0].high);
    let placed = houses(&[site]);
    let pavement = || STATE.with(|s| {
        let p = &s.packs.borrow()[0];
        (p.class[k], p.is_restored_sidewalk(k))
    });
    let boot = |rules: &[u8]| {
        reset();
        assert_eq!(load_sections(&[rules]), 0);
        for (i, bytes) in [&cooked, &adjacent].into_iter().enumerate() {
            STATE.with(|s| s.room.borrow_mut().clone_from(bytes));
            assert_eq!(load(), i as i32 + 1);
        }
        pavement()
    };
    let replaced = boot(&placed);
    let original = boot(&[]);
    assert_ne!(replaced, original);
    assert_eq!(load_sections(&[&placed]), 0);
    assert_eq!(pavement(), replaced);
    assert_eq!(load_sections(&[]), 0);
    assert_eq!(pavement(), original);

    // The neighbouring tile can leave between switches. The surviving tile
    // then has only the bridge survey it arrived with.
    assert_eq!(drop(400, 0, 10), 1);
    assert_eq!(load_sections(&[&placed]), 0);
    assert_eq!(pavement(), replaced);
    STATE.with(|s| assert!(s.packs.borrow()[0].skybridges.is_empty(), "hidden bridge survived eviction"));
    reset();
}

#[test]
fn resident_lots_skip_new_shop_uses_and_forget_recycled_tiles() {
    reset();
    reuse_packs(true);
    let mut site = corner();
    site.key = record::key([200, 200], [400, 400]);
    site.corner = [2300, 2000];
    let sites = [site];
    let section = houses(&sites);
    assert_eq!(load_sections(&[&section]), 0);
    let mut survey = read(&pack()).unwrap();
    let ingest = |p: &Pack| {
        STATE.with(|s| write_bayc(p, &mut s.room.borrow_mut()));
        assert_eq!(load(), 1);
    };
    ingest(&survey);
    assert!(lot_lines::changes(sites.iter()).is_empty());
    let mut distant = corner();
    distant.corner[0] += 50000;
    assert_eq!(lot_lines::changes([&distant, &sites[0]].into_iter()).len(), 1, "unchanged suffix was replayed");
    assert_eq!(load_sections(&[&section, &request(&sites[0])]), 0);
    assert_eq!(boards(&sites[0]), ["BOUTIQUE", "SALON", "SALON"]);
    assert_eq!(drop(0, 0, 10), 0);
    assert_eq!(STATE.with(|s| s.spare_packs.borrow().len()), 1);
    assert_eq!(load_sections(&[]), 0);

    // A different survey reuses the allocation, including the same row indices.
    survey.buildings[0].eave_med += 31;
    survey.tint.fill(7);
    ingest(&survey);
    assert_eq!(load_sections(&[&section]), 0);
    assert_eq!(load_sections(&[]), 0);
    STATE.with(|s| {
        let held = &s.packs.borrow()[0];
        assert_eq!(held.buildings[0].eave_med, survey.buildings[0].eave_med);
        assert!(held.tint == survey.tint);
    });
    reset();
}

#[test]
fn resident_lots_preserve_canopy_when_kerbs_change_after_bridge_repairs() {
    reset();
    let k = 27 * 80 + 40;
    let mut bridge = read(&wide_skybridge_tile(0, 41)).unwrap();
    bridge.class[k] = PAVEMENT | CANOPY;
    bridge.class[k - 80] = PAVEMENT;
    bridge.class[k + 80] = PAVEMENT;
    bridge.top[k] = 38;
    bridge.restored_sidewalk.resize(80 * 80 / 64 + 1, 0);
    bridge.restored_sidewalk[k >> 6] |= 1 << (k & 63);
    let mut site = corner();
    site.key = record::key(bridge.buildings[0].low, bridge.buildings[0].high);
    let widths = Kerbs {
        widths: vec![14, 0], verts: vec![[800, 520], [840, 520]], polys: vec![(0, 2)],
        bw: 1, bh: 1, bucket_offsets: vec![0, 1], bucket_segs: vec![0], ..Kerbs::default()
    };
    walk_widths::apply(&mut bridge, &widths);
    assert_eq!(bridge.class[k], PAVEMENT);
    STATE.with(|s| {
        let mut packs = s.packs.borrow_mut();
        packs.push(bridge);
        refresh_skybridges(&mut packs, vec![0]);
        assert_eq!(packs[0].class[k], ROAD);
    });
    install_kerbs(Kerbs::default());
    STATE.with(|s| assert_eq!(s.packs.borrow()[0].class[k], ROAD | CANOPY));
    install_kerbs(widths);
    STATE.with(|s| assert_eq!(s.packs.borrow()[0].class[k], ROAD));
    install_kerbs(Kerbs::default());
    assert_eq!(load_sections(&[&houses(&[site])]), 0);
    STATE.with(|s| assert_eq!(s.packs.borrow()[0].class[k], PAVEMENT | CANOPY));
    reset();
}

#[test]
fn adjoining_houses_share_a_column_in_source_order() {
    // Two lots overlap by two cells. The west exterior meets the east interior finish.
    let mut west = Site::level([1000, 4200], 0, 160);
    west.streets = 1;
    west.key = 1 << 63;
    let mut east = west.clone();
    east.corner[0] = 2780;
    east.foot = 164;
    east.key = 7;
    let first = houses(std::slice::from_ref(&east));
    let second = houses(std::slice::from_ref(&west));
    let ordered = houses(&[east.clone(), west.clone()]);
    let reversed = houses(&[west, east]);
    let (x, z) = (279, 480);
    let sample = || (ground(x, z), footing(x, z), kind_single(x, 178, z));
    let raw = pack();
    let mut cooked = Vec::new();
    write_bayc(&read(&raw).unwrap(), &mut cooked);
    let mut geometry = None;
    for tile in [&raw, &cooked] {
        let boot = |rules: &[u8]| {
            reset();
            fittings::clear();
            assert_eq!(load_sections(&[rules]), 0);
            STATE.with(|s| s.room.borrow_mut().clone_from(tile));
            assert_eq!(load(), 1);
            sample()
        };
        let a = boot(&first);
        let b = boot(&second);
        assert_ne!(a.0, b.0);
        assert_ne!(a.1, b.1);
        assert!(a.2 != 0 && b.2 != 0 && a.2 != b.2, "{a:?} {b:?}");
        for both in [&ordered, &reversed] {
            assert_eq!(boot(both), a);
            for (rules, expected) in [(&second, b), (&reversed, a), (&ordered, a), (&first, a), (both, a)] {
                assert_eq!(load_sections(&[rules]), 0);
                assert_eq!(sample(), expected);
            }
            let mut sector = Scratch::new();
            sector.start(x / 64, 2, z / 64, 0);
            make_base(&mut sector);
            for y in 128..192 {
                assert_eq!(sector.cells[at(x as usize % 64, y as usize % 64, z as usize % 64)], kind_single(x, y, z));
            }
            // Compare the entire wall sector and the fine trim at the front of the same join.
            let mut front = Scratch::new();
            front.finer = true;
            front.start(x / 64, 2, 420 / 64, 0);
            make_base(&mut front);
            assert!(!front.fine.is_empty());
            let built = (sector.cells, front.cells, front.fine_of, front.fine);
            if let Some(expected) = &geometry {
                assert!(&built == expected, "changing the file order or tile encoding changed the geometry");
            } else {
                geometry = Some(built);
            }
        }

        // An authored deck cuts through that same wall cell.
        boot(&[]);
        assert_eq!(landmarks::load(&landmarks::a_bridge(37).encode_lnd1()), 1);
        assert_eq!(hero(37, x, z, 129, 0), 1);
        let deck = kind_single(x, 178, z);
        assert!(deck != 0 && deck != a.2 && deck != b.2);
        assert_eq!(load_sections(&[&reversed]), 0);
        assert_eq!(kind_single(x, 178, z), deck);
    }
    reset();
    fittings::clear();
}

#[test]
fn adjoining_houses_keep_shop_and_wing_indices_in_file_order() {
    reset();
    fittings::clear();
    let mut shop = corner();
    shop.key = 9;
    let mut wing = shop.clone();
    wing.corner[0] += 4000;
    let mut other = corner();
    other.corner[0] += 8000;
    let sites = [wing, other, shop];
    assert_eq!(load_sections(&[&houses(&sites), &request(&sites[2])]), 0);
    assert_eq!(boards(&sites[2]), ["BOUTIQUE", "SALON", "SALON"]);
    assert_eq!(boards(&sites[0]).len(), 3);
    assert_eq!(boards(&sites[0]), boards(&sites[1]));
    assert_ne!(boards(&sites[0]), boards(&sites[2]));
    for (i, site) in sites.iter().enumerate() {
        assert_eq!(crate::whole_house(i, 0), f64::from(landmarks::HOUSES) + i as f64);
        assert_eq!(crate::whole_house(i, 1), f64::from(site.corner[0] / 10));
        // (The one the request fitted out keeps its own shops; the others let theirs to the street's directory.)
        assert_eq!(crate::whole_house(i, 7), f64::from(u8::from(i != 2)), "who the shops of {i} are let to");
    }
    assert!(crate::whole_house(3, 0).is_nan());
    let indices: Vec<_> = super::all_heroes_snapshot()
        .iter()
        .map(|h| h.sort - landmarks::HOUSES)
        .collect();
    assert_eq!(indices, [1, 0, 2]);
    reset();
    fittings::clear();
}
