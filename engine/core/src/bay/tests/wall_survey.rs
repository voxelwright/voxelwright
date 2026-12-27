//! Faults are planted between the world and the check, so the check has to find them in a wall that is otherwise the
//! game's own. The same walls with nothing planted have to pass.
use super::occupied::{rules, survey as block};
use super::*;
use crate::bay::admission::SurveyTile;
use crate::bay::building_rules::{PlanRecord, Tier, Tower, encode_plans, encode_towers};
use crate::bay::wall_survey::{Fault, Site, Survey, survey_with};

type Planted<'a> = &'a dyn Fn(i32, i32, i32, Kind) -> Kind;

fn site(raw: &[u8], row: PlanRecord, towers: &[Tower]) -> (Site, u64) {
    reset();
    let extra = if towers.is_empty() { Vec::new() } else { encode_towers(towers).unwrap() };
    assert_eq!(rules(&[PlaceRules::default().encode_wrl1(), extra, encode_plans(&[row]).unwrap()].concat()), 0);
    (Site::new([SurveyTile::read(raw).unwrap()]), row.key)
}

fn planted(site: &Site, key: u64, with: Planted) -> Survey {
    survey_with(&site.0, key, |c, x, y, z| with(x, y, z, kind_outside_tunnels(c, x, y, z, 1))).unwrap()
}

fn faults(s: &Survey) -> Vec<(Fault, &'static str)> {
    s.findings.iter().map(|f| (f.fault, f.what)).collect()
}

/// The glass of the flat front, `z` 200 to 202, with a room behind it.
fn pane(site: &Site) -> [i32; 3] {
    let cell = |x, y, z| kind_outside_tunnels(&column(&site.0, x, z, 1), x, y, z, 1);
    (205..300)
        .flat_map(|x| (175..200).map(move |y| (x, y)))
        .find_map(|(x, y)| (200..203).find(|&z| material(cell(x, y, z)) == GLASS && cell(x, y, 203) == 0).map(|z| [x, y, z]))
        .expect("no flat window on the front")
}

#[test]
fn an_ordinary_building_has_windows_on_rooms_and_no_other_way_in() {
    let (raw, row) = block();
    let (site, key) = site(&raw, row, &[]);
    let s = site.survey(key).unwrap();
    assert_eq!(s.findings, []);
    assert!(s.panes > 20 && s.clear > s.panes * 9 / 10, "{s:?}");
    assert_eq!((s.missing, s.landmarks, s.glass_walls), (0, 0, false));
    assert_eq!(site.survey(key).unwrap(), s, "the same walls gave another answer");
    assert_eq!(site.survey(key + 1), Err("missing"));
    reset();
}

#[test]
fn a_wall_right_behind_the_glass_is_found_but_a_sill_or_a_post_is_not() {
    let (raw, row) = block();
    let (site, key) = site(&raw, row, &[]);
    let [x, y, z] = pane(&site);
    let near = |a: i32, b: i32| (a - x).abs() <= 14 && (b - y).abs() <= 20;
    // In the wall itself, and as a partition that no plan has, up to 70 cm into the room.
    for (depth, what) in [(z + 1, "wall"), (203, "unplanned"), (208, "unplanned")] {
        let s = planted(&site, key, &|a, b, c, k| if near(a, b) && c == depth && material(k) != GLASS { wall() } else { k });
        assert!(faults(&s).contains(&(Fault::Blind, what)), "{depth}: {s:?}");
        assert!(faults(&s).iter().all(|f| f.0 == Fault::Blind));
        let f = &s.findings[0];
        assert_eq!(f.inward, [0.0, 1.0]);
        assert!(f.low[2] >= 200 && f.high[2] <= 202);
    }
    // One post and one rail behind the same glass leave most of it clear.
    let s = planted(&site, key, &|a, b, c, k| if near(a, b) && c == z + 1 && (a == x + 1 || b == y + 3) { wall() } else { k });
    assert_eq!(s.findings, []);
    reset();
}

fn wall() -> Kind {
    kind(PLASTER, grey(4))
}

#[test]
fn one_missing_cell_of_the_wall_is_a_hole_and_the_door_is_not() {
    let (raw, row) = block();
    let (site, key) = site(&raw, row, &[]);
    let [x, y, z] = pane(&site);
    // A broken pane.
    let s = planted(&site, key, &|a, b, c, k| if [a, b, c] == [x, y, z] { 0 } else { k });
    assert_eq!(faults(&s), [(Fault::Hole, "street")]);
    let f = &s.findings[0];
    assert!((0..3).all(|i| f.low[i] <= [x, y, z][i] && [x, y, z][i] <= f.high[i]), "{f:?}");
    assert_eq!(f.floor, 1);
    // A hole one cell wide through the side wall.
    let shaft = |a: i32, b: i32, c: i32| b == 250 && c == 330 && (396..400).contains(&a);
    let s = planted(&site, key, &|a, b, c, k| if shaft(a, b, c) { 0 } else { k });
    assert_eq!(faults(&s), [(Fault::Hole, "street")]);
    assert_eq!(s.findings[0].inward, [-1.0, 0.0]);
    // A door bricked up.
    let door = |a: i32, c: i32| (290..310).contains(&a) && (200..203).contains(&c);
    let s = planted(&site, key, &|a, b, c, k| if door(a, c) && b < 165 { wall() } else { k });
    assert!(faults(&s).contains(&(Fault::Shut, "wall")), "{s:?}");
    reset();
}

/// A wing 30 cells lower in the middle of the front half.
fn stepped() -> (Site, u64) {
    let (raw, row) = block();
    let (mut site, key) = site(&raw, row, &[]);
    site.0[0].roofs.clear();
    for j in 44..60 {
        site.0[0].top[j * 128 + 40..j * 128 + 60].fill(230);
    }
    (site, key)
}

#[test]
fn the_wall_over_a_lower_wing_is_read_on_every_row_and_nowhere_else() {
    let (site, key) = stepped();
    let whole = site.survey(key).unwrap();
    assert_eq!(whole.findings, []);
    // The cell above the lower roof, on the riser at x = 300.
    let riser = [300, 245, 260];
    let s = planted(&site, key, &|a, b, c, k| if [a, b, c] == riser { 0 } else { k });
    assert_eq!(faults(&s), [(Fault::Hole, "roof")]);
    assert_eq!((s.findings[0].at, s.findings[0].inward), (riser, [1.0, 0.0]));
    assert!(s.cells < 200 * 200 * 119 / 2, "{} cells is most of the building", s.cells);
    reset();
}

#[test]
fn the_far_side_of_a_thin_part_is_not_taken_for_a_wall_in_a_room() {
    let (raw, row) = block();
    let (mut site, key) = site(&raw, row, &[]);
    site.0[0].roofs.clear();
    // Only the first 50 cm behind the front rise above the lower roof.
    for j in 41..80 {
        site.0[0].top[j * 128 + 40..j * 128 + 80].fill(230);
    }
    let s = site.survey(key).unwrap();
    let blind: Vec<_> = s.findings.iter().filter(|f| f.fault == Fault::Blind).collect();
    assert!(!blind.is_empty(), "{s:?}");
    assert!(blind.iter().all(|f| f.what == "outside" && f.low[1] > 230), "{blind:?}");
    reset();
}

#[test]
fn a_gap_where_the_next_buildings_outline_takes_the_wall_is_found() {
    use crate::roofs::{FittedRoof, RoofKind};
    let (raw, row) = block();
    let (mut site, key) = site(&raw, row, &[]);
    let pack = &mut site.0[0];
    let mut other = pack::read(&raw).unwrap().buildings.remove(0);
    other.first = pack.verts.len();
    (other.low, other.high) = ([140, 250], [220, 350]);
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
    // The wall this side of the cut is whole. At the two corners of the cut the check is free to find more.
    let cut = |s: &Survey| s.findings.iter().filter(|f| f.low[0] == 220).cloned().collect::<Vec<_>>();
    assert_eq!(cut(&site.survey(key).unwrap()), []);
    let s = planted(&site, key, &|a, b, c, k| if a == 220 && (200..204).contains(&b) && (300..306).contains(&c) { 0 } else { k });
    let [f] = cut(&s).try_into().unwrap();
    assert_eq!((f.fault, f.what), (Fault::Hole, "neighbour"));
    assert_eq!((f.low, f.high), ([220, 200, 300], [220, 203, 305]));
    reset();
}

#[test]
fn a_setback_is_judged_by_its_own_walls() {
    let (raw, mut row) = block();
    row.roof = 480;
    let tower = Tower {
        key: row.key,
        base: 140,
        root: vec![[200, 200, 3], [400, 200, 1], [400, 400, 1], [200, 400, 5]],
        tiers: vec![
            Tier { parent: None, top: 228, ring: vec![] },
            // Turned by the slope 3 in 4, so no wall runs along the grid.
            Tier { parent: Some(0), top: 480, ring: vec![[300, 215], [380, 275], [320, 355], [240, 295]] },
        ],
    };
    let (site, key) = site(&raw, row, &[tower]);
    let s = site.survey(key).unwrap();
    assert_eq!(s.findings, []);
    assert!(s.clear > 40, "{s:?}");
    // Fill the second and third cell of the north-east wall behind its glass.
    let ring = [[300, 215, 3], [380, 275, 3], [320, 355, 3], [240, 295, 3]];
    let lengths: Vec<f32> = wall_lengths(&ring).collect();
    let s = planted(&site, key, &|a, b, c, k| {
        let p = Pack::ring_probe(&ring, &lengths, 0, a, c);
        if b > 300 && p.inside && p.side == 0 && (1.0..5.0).contains(&p.far) && material(k) != GLASS { wall() } else { k }
    });
    assert!(!s.findings.is_empty());
    for f in &s.findings {
        assert_eq!(f.fault, Fault::Blind);
        assert!((f.inward[0] + 0.6).abs() < 1e-6 && (f.inward[1] - 0.8).abs() < 1e-6, "{f:?}");
        assert!(f.low[1] > 228);
    }
    reset();
}
