//! Faults are planted between the world and the check, so the check has to find them in a wall that is otherwise the
//! game's own. The same walls with nothing planted have to pass.
use super::occupied::{rules, survey as block};
use super::*;
use crate::bay::admission::SurveyTile;
use crate::bay::building_rules::{PlanRecord, Tier, Tower, encode_plans, encode_towers};
use crate::bay::wall_survey::{Fault, Site, Survey, Tally, View, survey_with};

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

fn reviews(s: &Survey) -> Vec<&'static str> {
    s.reviews.iter().map(|f| f.what).collect()
}

fn floor_y(site: &Site, floor: i32) -> i32 {
    site.0[0].buildings[0].rooms().unwrap().plan.floor_y(floor).unwrap()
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
    assert!(!s.yard);
    assert_eq!(s.findings, []);
    assert!(s.panes > 20 && s.clear > s.panes * 9 / 10, "{s:?}");
    assert_eq!((s.missing, s.landmarks, s.glass_walls), (0, 0, false));
    assert!(reviews(&s).iter().all(|what| ["planned", "partly"].contains(what)), "{:?}", s.reviews);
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

#[test]
fn one_clear_cell_does_not_open_a_closed_pane() {
    let (raw, row) = block();
    let (site, key) = site(&raw, row, &[]);
    let [x, y, z] = pane(&site);
    let near = |a: i32, b: i32| (a - x).abs() <= 14 && (b - y).abs() <= 20;
    let closed = |a, b, c, k| near(a, b) && c == z + 1 && material(k) != GLASS;
    let s = planted(&site, key, &|a, b, c, k| if closed(a, b, c, k) && [a, b] != [x + 2, y + 2] { wall() } else { k });
    let hit = |f: &&crate::bay::wall_survey::Finding| f.low[0] <= x + 2 && x + 2 <= f.high[0] && f.low[1] <= y + 2 && y + 2 <= f.high[1];
    assert!(s.findings.iter().filter(hit).any(|f| f.fault == Fault::Blind), "{s:?}");
    // The lowest rows clear: neither a good window nor plainly a wall.
    let s = planted(&site, key, &|a, b, c, k| if closed(a, b, c, k) && b > y + 3 { wall() } else { k });
    assert_eq!(s.findings, []);
    assert!(reviews(&s).contains(&"partly"), "{s:?}");
    assert!(s.partly > 0);
    reset();
}

#[test]
fn posts_planned_walls_blocked_glass_and_missing_cells_are_told_apart() {
    let pane = Tally { all: 100, ..Default::default() };
    assert_eq!(Tally { clear: 60, ..pane }.judge(), None);
    // The end of a partition or a slab, and a sliver of room beside it.
    assert_eq!(Tally { clear: 30, planned: 70, ..pane }.judge(), None);
    assert_eq!(Tally { clear: 5, planned: 95, ..pane }.judge(), Some(View::Planned));
    assert_eq!(Tally { clear: 30, unplanned: 70, ..pane }.judge(), Some(View::Partly));
    assert_eq!(Tally { clear: 1, ..pane }.judge(), Some(View::Blind));
    assert_eq!(Tally { clear: 1, planned: 40, ..pane }.judge(), Some(View::Blind));
    assert_eq!(Tally { clear: 1, unresolved: 90, ..pane }.judge(), Some(View::Unresolved));
}

/// A row of the back of the block as deep in the wall as a row of the front. The back has no bays of its own.
fn back(c: i32) -> i32 {
    599 - c
}

/// The back of the block as one framed sheet of glass, one cell thick, on every upper floor.
fn curtain(a: i32, b: i32, c: i32, k: Kind) -> Kind {
    if !(206..394).contains(&a) || !(172..250).contains(&b) || !(200..203).contains(&back(c)) {
        k
    } else if a == 206 || a == 393 || b == 172 || b == 249 {
        wall()
    } else if back(c) == 200 {
        kind(GLASS, colour(14, 7))
    } else {
        0
    }
}

#[test]
fn a_glass_front_is_judged_by_storey_and_by_width() {
    let (raw, row) = block();
    let (site, key) = site(&raw, row, &[]);
    let whole = planted(&site, key, &curtain);
    assert_eq!(whole.findings, []);
    let [low, high] = [floor_y(&site, 1) + 1, floor_y(&site, 2) - 2];
    // A whole storey, but for one cell.
    let storey = |a: i32, b: i32, c: i32| back(c) == 201 && (206..394).contains(&a) && (low..=high).contains(&b);
    let s = planted(&site, key, &|a, b, c, k| if storey(a, b, c) && [a, b] != [300, low + 9] { wall() } else { curtain(a, b, c, k) });
    let blind: Vec<_> = s.findings.iter().filter(|f| f.fault == Fault::Blind).collect();
    assert!(blind.iter().any(|f| f.floor == 1 && f.low[0] < 220 && f.high[0] > 380), "{blind:?}");
    assert_eq!(blind.len(), s.findings.len());
    assert!(blind.iter().all(|f| f.floor == 1 && f.what == "wall"), "{blind:?}");
    // 1.6 m of the same storey.
    let s = planted(&site, key, &|a, b, c, k| if storey(a, b, c) && (250..266).contains(&a) { wall() } else { curtain(a, b, c, k) });
    let [f] = &s.findings[..] else { panic!("{:?}", s.findings) };
    assert_eq!((f.fault, f.what, f.floor), (Fault::Blind, "wall", 1));
    assert!((244..=251).contains(&f.low[0]) && (264..=271).contains(&f.high[0]), "{f:?}");
    // One post every 3 m is no fault.
    let s = planted(&site, key, &|a, b, c, k| if storey(a, b, c) && a % 30 < 2 { wall() } else { curtain(a, b, c, k) });
    assert_eq!(s.findings, []);
    reset();
}

#[test]
fn every_upper_floor_of_a_glass_building_needs_a_view() {
    let (raw, row) = block();
    let (mut site, key) = site(&raw, row, &[]);
    site.0[0].buildings[0].wall = kind(GLASS, colour(14, 7));
    let whole = site.survey(key).unwrap();
    assert!(whole.glass_walls && whole.panes > 0);
    assert!(!reviews(&whole).contains(&"storey"), "{:?}", whole.reviews);
    let rows = floor_y(&site, 1)..floor_y(&site, 2);
    let s = planted(&site, key, &|_, b, _, k| if rows.contains(&b) && material(k) == GLASS { wall() } else { k });
    let blank: Vec<_> = s.reviews.iter().filter(|f| f.what == "storey").collect();
    assert_eq!(blank.iter().map(|f| (f.fault, f.floor)).collect::<Vec<_>>(), [(Fault::Review, 1)]);
    // No glass anywhere is not the same as nothing wrong.
    let s = planted(&site, key, &|_, _, _, k| if material(k) == GLASS { wall() } else { k });
    assert_eq!(s.panes, 0);
    assert!(reviews(&s).contains(&"windowless"), "{:?}", s.reviews);
    reset();
}

#[test]
fn a_door_nobody_fits_through_is_shut() {
    let (raw, row) = block();
    let (site, key) = site(&raw, row, &[]);
    let [x, z] = site.0[0].buildings[0].rooms().unwrap().plan.entrance().1;
    assert_eq!(z, 200);
    let leaf = |a: i32, b: i32, c: i32| (x - 10..=x + 10).contains(&a) && b <= 161 && (200..203).contains(&c);
    let shut = |open: &dyn Fn(i32, i32, i32, Kind) -> Kind| {
        let s = planted(&site, key, &|a, b, c, k| if leaf(a, b, c) && open(a, b, c, k) == 0 { k } else if leaf(a, b, c) { wall() } else { k });
        faults(&s).into_iter().filter(|f| f.0 == Fault::Shut).map(|f| f.1).collect::<Vec<_>>()
    };
    let block = |yes: bool| Kind::from(!yes);
    // Bricked up to 2 m of its 2.1 m, then a slit as tall as the door.
    assert_eq!(shut(&|_, b, _, _| block(b == 161)), ["narrow"]);
    assert_eq!(shut(&|a, _, _, _| block((x - 1..=x + 1).contains(&a))), ["narrow"]);
    // Half open at each face of the wall, but not the same half.
    assert_eq!(shut(&|a, _, c, _| block(c == 201 || (c == 200) == (a < x))), ["narrow"]);
    // Open at the street and closed at the back of the wall.
    assert_eq!(shut(&|_, _, c, _| block(c < 202)), ["narrow"]);
    assert_eq!(shut(&|_, _, _, _| block(false)), ["wall"]);
    // One leaf of a double door, and a low lintel, still let somebody in.
    assert_eq!(shut(&|a, b, _, _| block(a <= x + 1 && b < 160)), <[&str; 0]>::default());
    reset();
}

#[test]
fn a_bay_over_the_edge_of_the_last_tile_needs_the_next_one() {
    let (raw, row) = block();
    let (mut site, key) = site(&raw, row, &[]);
    // The last tile ends 50 cm before the front.
    let pack = &mut site.0[0];
    pack.gz0 = 195;
    let n = (pack.pw * pack.pw) as usize;
    pack.near = pack::PatchIndex::build(n, |put| (0..n).for_each(|i| put(i, 0)));
    // The front's own bays cross the edge. Between them nothing does, and the ground there is not missed.
    let s = site.survey(key).unwrap();
    assert!((20..120).contains(&s.missing), "{s:?}");
    assert_eq!(s.findings, []);
    // The same front without any bay or window over the door.
    let flat = |a: i32, b: i32, c: i32, k: Kind| match c {
        _ if !(200..400).contains(&a) || !(164..260).contains(&b) => k,
        195..200 => 0,
        200..203 => wall(),
        _ => k,
    };
    let s = planted(&site, key, &flat);
    assert_eq!((s.missing, s.findings.len()), (0, 0), "{s:?}");
    let foot = floor_y(&site, 2) + 4;
    let bay = |a: i32, b: i32, c: i32, k: Kind, front: Kind| {
        if !(330..=350).contains(&a) || !(foot..=foot + 16).contains(&b) || !(195..203).contains(&c) {
            return flat(a, b, c, k);
        }
        let edge = a == 330 || a == 350 || b == foot || b == foot + 16;
        if edge { wall() } else if c == 195 { front } else { 0 }
    };
    // Its front is on the next tile.
    let s = planted(&site, key, &|a, b, c, k| bay(a, b, c, k, 0));
    assert_eq!((s.missing, s.findings.len()), (21, 0), "{s:?}");
    // Its pane is held, but not what stands before it.
    let s = planted(&site, key, &|a, b, c, k| bay(a, b, c, k, kind(GLASS, colour(14, 7))));
    assert_eq!((s.missing, s.findings.len()), (21, 0), "{s:?}");
    assert!(reviews(&s).contains(&"unresolved"), "{:?}", s.reviews);
    // It ends in a solid wall.
    let s = planted(&site, key, &|a, b, c, k| bay(a, b, c, k, wall()));
    assert_eq!((s.missing, s.findings.len()), (21, 0), "{s:?}");
    reset();
}

#[test]
fn two_outlines_or_two_plans_for_one_building_are_refused() {
    let (raw, row) = block();
    let (mut twice, key) = site(&raw, row, &[]);
    let copy = pack::read(&raw).unwrap().buildings.remove(0);
    twice.0[0].buildings.push(copy);
    assert_eq!(twice.survey(key), Err("duplicate-key"));
    let (mut both, _) = site(&raw, row, &[]);
    let (other, _) = site(&raw, row, &[]);
    both.0.extend(other.0);
    assert!(both.survey(key).is_ok());
    for v in &mut both.0[1].verts {
        v[2] = (v[2] & !2) | 1;
    }
    assert_eq!(both.survey(key), Err("copy-door"));
    let (lower, _) = site(&raw, PlanRecord { roof: 230, ..row }, &[]);
    assert!(lower.0[0].buildings[0].has_rooms());
    both.0[1] = lower.0.into_iter().next().unwrap();
    assert_eq!(both.survey(key), Err("copy-layout"));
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
