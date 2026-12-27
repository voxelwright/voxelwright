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

fn boards(site: &Site) -> Vec<String> {
    let x = site.corner[0] / 10;
    let mut boards = fittings::standing(None, |f| {
        f.sort == Sort::Fascia && (x..x + 200).contains(&(f.pos32[0] / 32))
    });
    boards.sort_by_key(|f| f.pos32[0]);
    boards.into_iter().map(|f| f.text.unwrap()).collect()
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
