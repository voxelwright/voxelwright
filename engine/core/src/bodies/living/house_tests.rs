//! A building made whole from rules (#2580) is of the same cells as the rest of the city: a car goes in at its shop window if
//! it has the energy and there is room, and not through its masonry; a blast takes out what it reaches; and what is gone stays
//! gone when the place is made again. Nothing here is told that it is a shop.
use super::road_tests::{Street, street};
use super::tests::{fleet, run, spot, the};
use super::super::*;
use crate::houses::Site;

const KMH: f32 = 1.0 / 0.36;
const STEP: f32 = 1.0 / 60.0;
const FOOT: i32 = 21;

/// How the house stands: with its front to the cars, or its wall to the neighbour. Both off the world's grid, as its real lot is.
#[derive(Clone, Copy)]
struct Stands {
    corner: [i32; 2],
    turn: f32,
}
const FRONT: Stands = Stands { corner: [600, 720], turn: -1.735_7 };
const SIDE_ON: Stands = Stands { corner: [780, 720], turn: 2.976_7 };

/// The house on a level street, painted as the one at Clay and Powell.
fn corner_shop(how: Stands) -> (Street, Site) {
    let street = street(0, &[]);
    crate::bay::landmarks(true);
    let mut site = Site::level(how.corner.map(|v| v * 10), (how.turn * 1e6) as i32, FOOT);
    site.scheme = 0;
    for (id, [x, z], foot, turn) in crate::landmarks::raise(std::slice::from_ref(&site)) {
        assert_eq!(crate::bay::hero(id, x, z, foot, turn), 1);
    }
    (street, site)
}

impl Stands {
    /// The world's cell at `a` along the front, `o` back from it and `y` up from the pavement, all in quarter cells.
    fn at(self, a: f32, o: f32, y: f32) -> [i32; 3] {
        let (s, c) = self.turn.sin_cos();
        [self.corner[0] as f32 + (a * c - o * s) / 4.0, FOOT as f32 + y / 4.0, self.corner[1] as f32 + (a * s + o * c) / 4.0].map(|v| v.floor() as i32)
    }
}

/// A car driven straight at the wall at the cell `line`, its nose `off` cells from it: how far that got past it (cells),
/// and what is left of its speed (km/h) when it has gone as far as it goes.
fn drive_at(bodies: &mut Bodies, car: &str, line: [i32; 3], off: f32, kmh: f32) -> (f32, f32) {
    let id = fleet(bodies, car, [line[0] - 100, FOOT + 3, line[2] - 9]);
    let half = the(bodies, id).size[0] as f32 * 0.5;
    assert!(bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(1500.0), ..Default::default() }));
    run(bodies, 1.0, id, [0.0; 3]);
    assert!(bodies.keep(id, true) && bodies.breaks(id, true));
    let nose = |bodies: &Bodies| spot(bodies, id)[0] + half - line[0] as f32;
    let ahead = -off - nose(bodies);
    let body = bodies.list.iter_mut().find(|b| b.id == id).expect("a car");
    body.pos[0] += ahead;
    body.vel = [kmh * KMH, 0.0, 0.0];
    let mut past = f32::MIN;
    for _ in 0..90 {
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(STEP);
        past = past.max(nose(bodies));
    }
    (past, the(bodies, id).vel[0] / KMH)
}

/// What stands in the car's way at the front, from the sill's foot up to its roof: the cells at the glass.
fn standing(bodies: &mut Bodies, a: f32) -> usize {
    (0..18).flat_map(|w| (3..14).map(move |y| (w, y))).filter(|&(w, y)| {
        let p = FRONT.at(a + (w - 9) as f32 * 4.0, 5.0, y as f32 * 4.0);
        bodies.ground.solid(p[0], p[1], p[2])
    }).count()
}

/// The world with nothing kept but the edits: what a player who comes back finds.
fn come_back(bodies: &Bodies) -> Bodies {
    let mut again = Bodies::new();
    for (i, edit) in bodies.ground.edits.iter().enumerate() {
        again.ground.insert_edit_record(i, edit.clone(), false, reach(edit));
    }
    again.ground.rebuild_edit_index();
    again
}

#[test]
fn a_car_goes_in_at_the_shop_window_if_it_is_fast_enough_and_the_hole_stays() {
    let (_street, site) = corner_shop(FRONT);
    let [mid, ..] = crate::houses::shop_windows(&site)[1];
    let whole = standing(&mut Bodies::new(), mid);
    assert!(whole > 50, "a window and the boards under it: {whole}");
    // 40 mph, then 25, then walking pace.
    let mut deep = Vec::new();
    for (car, kmh) in [("prius", 64.0), ("patrol", 64.0), ("prius", 40.0), ("prius", 9.0)] {
        let mut bodies = Bodies::new();
        let (past, left) = drive_at(&mut bodies, car, FRONT.at(mid, 0.0, 0.0), 12.0, kmh);
        let stands = standing(&mut bodies, mid);
        eprintln!("{car} at {kmh} km/h: its nose {past:.0} cells in, {left:.0} km/h left, {whole} -> {stands} cells of the window, {} edits", bodies.ground.edits.len());
        assert!(left.abs() < 8.0, "{car} at {kmh}: what it broke took its speed ({left})");
        assert_eq!(standing(&mut come_back(&bodies), mid), stands, "{car} at {kmh}: what is gone stays gone");
        if kmh > 20.0 {
            assert_eq!(stands, 0, "{car} at {kmh}: nothing is left hanging where it went in");
        } else {
            assert_eq!((stands, bodies.ground.edits.len()), (whole, 0), "{car} at {kmh}: it is stopped by the front");
        }
        deep.push(past);
    }
    assert!(deep[0] > 20.0 && deep[1] > 20.0, "at 40 mph it is in the shop: {deep:?}");
    assert!((2.0..deep[0]).contains(&deep[2]), "slower, less far: {deep:?}");
    assert!(deep[3] < 1.0, "{deep:?}");
}

#[test]
fn a_car_stays_out_where_the_wall_is_masonry() {
    let (_street, site) = corner_shop(SIDE_ON);
    let mut bodies = Bodies::new();
    let wide = f32::from(site.width);
    let masonry = |bodies: &mut Bodies, o: f32| (0..22).all(|w| (4..13).all(|y| (1..8).any(|deep| {
        let p = SIDE_ON.at(wide - deep as f32, o + (w - 11) as f32 * 4.0, y as f32 * 4.0);
        matches!(material(bodies.ground.kind(p[0], p[1], p[2])), BRICK | CONCRETE)
    })));
    let o = (60..i32::from(site.depth) - 60).step_by(4).map(|o| o as f32).find(|&o| masonry(&mut bodies, o)).expect("a stretch of it as wide as a car");
    let (past, left) = drive_at(&mut bodies, "patrol", SIDE_ON.at(wide, o, 0.0), 12.0, 64.0);
    eprintln!("masonry, {:.0} m back from the front: its nose {past:.0} cells in, {left:.0} km/h left, {} edits", o / 40.0, bodies.ground.edits.len());
    assert!(past < 4.0 && left < 8.0, "it is stopped by the wall: {past} {left}");
}

#[test]
fn a_blast_opens_a_wall_a_floor_and_a_shelf_and_they_stay_open() {
    let (_street, site) = corner_shop(FRONT);
    let [mid, _, sill] = crate::houses::shop_windows(&site)[1];
    for (what, a, o, y, radius) in [("the pane", mid, 5.0, sill + 40.0, 2), ("the fruit", mid, 30.0, sill + 20.0, 5), ("the wall over the shop", 128.0, 4.0, 260.0, 6)] {
        let mut bodies = Bodies::new();
        let centre = FRONT.at(a, o, y);
        let count = |bodies: &mut Bodies| (-radius..=radius).flat_map(|x| (-radius..=radius).flat_map(move |y| (-radius..=radius).map(move |z| [x, y, z])))
            .filter(|d| d.iter().map(|v| v * v).sum::<i32>() <= (radius - 1) * (radius - 1))
            .map(|d| [0, 1, 2].map(|i| centre[i] + d[i]))
            .filter(|&[x, y, z]| bodies.ground.solid(x, y, z) && material(bodies.ground.kind(x, y, z)) != CONCRETE).count();
        let before = count(&mut bodies);
        bodies.blast(centre, radius, None, false);
        let after = count(&mut bodies);
        eprintln!("{what}: {before} -> {after} cells within {radius}");
        // (A sheet of steel at the edge of it may hold.)
        assert!(before > 0 && after * 20 <= before, "{what}: {before} -> {after}");
        assert_eq!(count(&mut come_back(&bodies)), after, "{what} is as open for who comes back");
    }
}

/// What the sectors round the house hold at one cell size: the most cells in quarters in one, all of them, and the bytes of
/// their trees.
fn weigh(site: &Site, lod: u32) -> (usize, usize, usize) {
    use crate::tree::{SIDE, Whole};
    let cell = (SIDE as i32) << lod;
    let reach = i32::from(site.width.max(site.depth)) / 4 + 20;
    let (mut s, mut tree) = (crate::scratch::Scratch::new(), Vec::new());
    let (mut most, mut all, mut words) = (0, 0, 0);
    let across = |v: i32| (v - reach).div_euclid(cell)..=(v + reach).div_euclid(cell);
    for sy in 0..=(FOOT + 330).div_euclid(cell) {
        for sz in across(FRONT.corner[1]) {
            for sx in across(FRONT.corner[0]) {
                s.start(sx, sy, sz, lod);
                s.finer = true;
                crate::bay::make(&mut s);
                assert_eq!(s.refused, 0, "level {lod}: sector {sx},{sy},{sz} asks for more quarter cells than it has room for");
                let n = s.fine_of.len();
                (most, all) = (most.max(n), all + n);
                if let Whole::Tree(n) = crate::tree::encode_fine(&s.cells, &s.fine_of, &s.fine, &mut tree) {
                    words += n;
                }
            }
        }
    }
    (most, all, words * 4)
}

/// What a building costs the page is what its sectors hold. Each has room for so many cells in quarters and no more (one
/// that asks for more is drawn without any), and all of them together lie in the page's memory while somebody is near.
#[test]
fn a_whole_building_keeps_within_what_a_sector_holds() {
    use crate::scratch::FINE_BLOCKS;
    let bare = street(0, &[]);
    let site = Site::level(FRONT.corner.map(|v| v * 10), (FRONT.turn * 1e6) as i32, FOOT);
    let without = [0, 1, 2].map(|lod| weigh(&site, lod));
    drop(bare);
    let (_street, site) = corner_shop(FRONT);
    // Bytes a level, in the page's memory: near to, from some 25 m, from some 50 m.
    for (lod, most_bytes) in [(0, 10_000_000), (1, 4_000_000), (2, 1_000_000)] {
        let (most, all, bytes) = weigh(&site, lod);
        let own = bytes - without[lod as usize].2.min(bytes);
        println!("level {lod}: {all} cells in quarters, at most {most} in one of {FINE_BLOCKS}; trees of {bytes} bytes, {own} of them the building's");
        // An eighth of a sector stays free: what a car and a gun do to it, and what the street has there, take of it too.
        assert!(most <= FINE_BLOCKS * 7 / 8, "level {lod}: {most} cells in quarters in one sector");
        assert!(own <= most_bytes, "level {lod}: the building is {own} bytes");
    }
}

/// A wall seen from its room is flat where all its cells are whole: the page then draws it on the plane it was told for. One
/// told in quarters for the sake of something else (a cornice outside, a cove at the ceiling) is a band of steps along it.
#[test]
fn a_rooms_walls_are_whole_cells_but_for_what_stands_at_them() {
    use crate::tree::SIDE;
    let (_street, site) = corner_shop(FRONT);
    let (w, d) = (f32::from(site.width), f32::from(site.depth));
    let mut s = crate::scratch::Scratch::new();
    let mut made: std::collections::HashMap<[i32; 3], std::collections::HashSet<u32>> = Default::default();
    let mut quarters = |c: [i32; 3]| {
        let at = c.map(|v| v.div_euclid(SIDE as i32));
        let told = made.entry(at).or_insert_with(|| {
            s.start(at[0], at[1], at[2], 0);
            s.finer = true;
            crate::bay::make(&mut s);
            s.fine_of.keys().copied().collect()
        });
        let [x, y, z] = c.map(|v| v.rem_euclid(SIDE as i32) as usize);
        told.contains(&((x + SIDE * (z + SIDE * y)) as u32))
    };
    // A cell of wall behind the plaster: the wall to the neighbour, and the front, which has windows and mouldings.
    for (what, from, to) in [("the shop", 132, 296), ("a flat", 308, 416), ("the flat over it", 428, 536)] {
        let mut share = |side: &str, y: std::ops::Range<i32>, at: &dyn Fn(f32, f32) -> [i32; 3], long: f32| {
            let row = |y: i32| (40..long as i32 - 40).step_by(2).map(move |a| (a as f32, y as f32 + 2.0));
            let cells: Vec<_> = y.clone().step_by(4).flat_map(row).map(|(a, y)| at(a, y)).collect();
            let n = cells.iter().filter(|c| quarters(**c)).count();
            println!("{what}, {side}, {y:?}: {n} of {} in quarters", cells.len());
            n as f32 / cells.len() as f32
        };
        let party = |o: f32, y: f32| Stands::at(FRONT, w - 6.5, o, y);
        let front = |a: f32, y: f32| Stands::at(FRONT, a, 6.5, y);
        // (Shelves, pictures and the skirting stand at a wall. Nothing does right under the ceiling.)
        assert_eq!(share("the neighbour's wall under the ceiling", to - 32..to, &party, d), 0.0);
        assert!(share("the neighbour's wall", from + 4..to, &party, d) < 0.05);
        assert!(share("the front", from + 4..to, &front, w) < 0.15);
    }
}

/// The building as it stands at Clay and Powell, its pavement (level here) as high at `a` along its front as the real one is.
fn on_the_hill(how: Stands, a: f32) -> (Street, Site) {
    let street = street(0, &[]);
    crate::bay::landmarks(true);
    let mut site = crate::houses::tests::corner();
    site.corner = how.corner.map(|v| v * 10);
    site.turn = (how.turn * 1e6) as i32;
    site.foot = FOOT - (site.ground(0, a) / 4.0).round() as i32;
    for (id, [x, z], foot, turn) in crate::landmarks::raise(std::slice::from_ref(&site)) {
        assert_eq!(crate::bay::hero(id, x, z, foot, turn), 1);
    }
    (street, site)
}

/// The biggest pieces that come down within eight seconds, cells, the biggest first.
fn comes_down(bodies: &mut Bodies) -> Vec<usize> {
    let mut seen: std::collections::BTreeMap<u32, usize> = Default::default();
    for _ in 0..480 {
        bodies.advance(STEP);
        for b in bodies.list.iter().filter(|b| b.count > 60) {
            seen.entry(b.id).or_insert(b.count);
        }
    }
    let mut pieces: Vec<_> = seen.into_values().collect();
    pieces.sort_unstable_by(|a, b| b.cmp(a));
    pieces
}

/// Every floor of it hangs on walls with openings under them, so its first paths have to carry it: untouched, one cell in
/// five was loose, and a bullet in a shop's post let three storeys of bay window go.
#[test]
fn it_carries_itself() {
    use crate::support::{self, Region};
    let (_street, _) = on_the_hill(FRONT, 252.0);
    let (p, q) = (FRONT.at(-60.0, -60.0, 0.0), FRONT.at(780.0, 900.0, 0.0));
    let low = [p[0].min(q[0]), FOOT - 2, p[2].min(q[2])];
    let size = [(p[0] - q[0]).unsigned_abs() as usize, 210, (p[2] - q[2]).unsigned_abs() as usize];
    let r = Region::gather(low, size, &[], &mut crate::scratch::Scratch::new());
    let (loose, _, cost) = support::loose_how(&r, None);
    let torn = (0..loose.len()).filter(|&i| loose[i] && cost[i] != u8::MAX).count();
    assert_eq!(torn, 0, "cells on a join that carries too much");
    // (Lamps on their wires and chairs on their legs: what holds them is thinner than a cell.)
    let adrift = loose.iter().filter(|&&l| l).count();
    assert!(adrift < 4000, "{adrift} cells that nothing holds");
}

#[test]
fn a_chip_brings_down_no_more_than_it_hit() {
    let (_street, site) = on_the_hill(FRONT, 252.0);
    let up = (site.foot - FOOT) as f32 * 4.0;
    for (what, a, o, y) in [("the corner's bay", 10.0, -20.0, 292.0), ("the corner's column", 40.0, 40.0, 297.0), ("over a shop window", 251.0, 0.0, 262.0),
        ("a shop's post", 192.0, 3.0, 200.0), ("a bay's foot", 251.0, -8.0, 280.0), ("a bay's wall", 251.0, -34.0, 330.0), ("the side street's front", 0.0, 251.0, 262.0)] {
        for r in [1, 3, 5] {
            let mut bodies = Bodies::new();
            bodies.blast(FRONT.at(a, o, y + up), r, None, false);
            let fell = comes_down(&mut bodies);
            assert!(fell.first().is_none_or(|&n| n < 300), "{what}, a blast of {r}: {fell:?}");
        }
    }
}

#[test]
fn a_charge_at_its_foot_brings_down_what_stood_over_it() {
    let (_street, site) = on_the_hill(FRONT, 252.0);
    let up = (site.foot - FOOT) as f32 * 4.0;
    let mut bodies = Bodies::new();
    bodies.blast(FRONT.at(251.0, -8.0, 280.0 + up), 16, None, false);
    let fell = comes_down(&mut bodies);
    assert!(fell.first().is_some_and(|&n| n > 4000), "{fell:?}");
    // And no more than that: the rest of it stands, the party wall and the flats behind the corner.
    for (a, o) in [(700.0, 60.0), (700.0, 700.0), (3.0, 700.0)] {
        let at = FRONT.at(a, o, 600.0 + up);
        assert!((-2..3).any(|d| bodies.ground.solid(at[0] + d, at[1], at[2])), "the wall at {a}, {o} went too");
    }
}

#[test]
fn a_shop_that_lost_its_windows_and_a_post_stands() {
    for (what, a0, a1) in [("a window", 194, 308), ("a post", 186, 198), ("two windows and the post between", 194, 426)] {
        let (_street, site) = on_the_hill(FRONT, 252.0);
        let (up, head) = ((site.foot - FOOT) * 4, 132 + 106 + 16);
        let mut gone = std::collections::BTreeSet::new();
        for (a, o, y) in (a0..a1).flat_map(|a| (-8..14).flat_map(move |o| (0..head / 4).map(move |y| (a, o, y * 4 + 2)))) {
            let [x, y, z] = FRONT.at(a as f32, o as f32, (y + up) as f32);
            if y > FOOT { gone.insert((y, z, x)); }
        }
        let mut bodies = Bodies::new();
        bodies.ground.push(crate::Edit::Runs(gone.iter().map(|&(y, z, x)| crate::scratch::Run { x0: x, x1: x + 1, y, z, kind: 0 }).collect()), false, None);
        bodies.blast(FRONT.at((a0 + a1) as f32 * 0.5, 6.0, (head - 6 + up) as f32), 3, None, false);
        let fell = comes_down(&mut bodies);
        assert!(fell.first().is_none_or(|&n| n < 300), "{what}: {fell:?}");
    }
}

/// The corner stands on one post by the cut-off door, and that is what a car that misses the turn meets.
#[test]
fn a_car_at_the_corner_does_not_fetch_the_turret_down() {
    for a in [100.0, 112.0, 124.0] {
        for car in ["turbo", "patrol"] {
            let (_street, _) = on_the_hill(FRONT, a);
            let mut bodies = Bodies::new();
            drive_at(&mut bodies, car, FRONT.at(a, 0.0, 0.0), 12.0, 55.0);
            let own = bodies.list.first().map(|b| b.count);
            let fell = comes_down(&mut bodies);
            assert!(fell.iter().all(|&n| n < 600 || Some(n) == own), "{car} at {a}: {fell:?}");
        }
    }
}

/// Mouldings, sashes and signs are thinner than a cell, so bodies know nothing of them and no hole in a wall has them: they
/// stayed in the air where the wall had been.
#[test]
fn trim_goes_with_the_wall_it_was_on() {
    use crate::tree::SIDE;
    let (_street, site) = on_the_hill(FRONT, 252.0);
    let up = (site.foot - FOOT) as f32 * 4.0;
    let mut ground = Bodies::new();
    // The wall over the shop's first window from its glass to the flats, with its boards, cornice, name and awning.
    let hole = |a: std::ops::Range<i32>, o: std::ops::Range<i32>, y: std::ops::Range<i32>| -> std::collections::BTreeSet<[i32; 3]> {
        a.flat_map(|a| { let y = y.clone(); o.clone().flat_map(move |o| y.clone().step_by(4).map(move |y| FRONT.at(a as f32, o as f32, y as f32 + 2.0 + up))) }).collect()
    };
    let gone: Vec<_> = hole(80..190, -40..12, 200..304).into_iter().filter(|&[x, y, z]| ground.ground.solid(x, y, z)).collect();
    let cut = crate::Edit::Runs(gone.iter().map(|&[x, y, z]| crate::scratch::Run { x0: x, x1: x + 1, y, z, kind: 0 }).collect());
    // (From 25 m on a cell stands for eight, and a pane that was in one of them keeps it: `Scratch::rows`.)
    for (lod, least, stays) in [(0, 800, 0.0), (1, 60, 0.02)] {
        let cell = (SIDE as i32) << lod;
        let mut s = crate::scratch::Scratch::new();
        s.finer = true;
        let mut left = |edits: &[crate::Edit]| {
            let mut seen = std::collections::BTreeSet::new();
            let mut drawn = 0;
            let mut sectors: Vec<_> = hole(95..175, -30..8, 208..296).into_iter().map(|c| c.map(|v| v.div_euclid(cell))).collect();
            sectors.sort_unstable();
            sectors.dedup();
            for at in sectors {
                crate::fill(&mut s, at[0], at[1], at[2], lod, edits);
                for c in hole(95..175, -30..8, 208..296).into_iter().filter(|c| c.map(|v| v.div_euclid(cell)) == at) {
                    let [x, y, z] = c.map(|v| (v.rem_euclid(cell) >> lod) as usize);
                    let i = x + SIDE * (z + SIDE * y);
                    if seen.insert((at, i)) && s.cells[i] != 0 { drawn += 1 }
                }
            }
            drawn
        };
        let (before, after) = (left(&[]), left(std::slice::from_ref(&cut)));
        println!("level {lod}: {before} cells drawn there, {after} after the wall went ({} held ones)", gone.len());
        assert!(before > least, "level {lod}: only {before} cells to begin with");
        assert!(after as f32 <= before as f32 * stays, "level {lod}: {after} of {before} cells hang in the air");
    }
}

/// An awning hangs on the rail over the glass (`crate::fittings`), and its soffit is its own: it stays when the pane behind
/// it is shot out, and goes with the awning when the rail does, every cell of it.
#[test]
fn a_soffit_stays_and_goes_with_its_awning() {
    let (_street, site) = on_the_hill(FRONT, 252.0);
    let up = (site.foot - FOOT) as f32 * 4.0;
    let made = crate::houses::make(&site);
    let hung: Vec<_> = made.hung(&site).zip(&made.fittings).filter(|(p, _)| p.sort == crate::fittings::Sort::Awning).collect();
    let (awning, told) = hung.iter().find(|(_, f)| f.at[0] == 251.0).expect("an awning over the second window");
    let boxed = |a: [f32; 2], y: [f32; 2], o: [f32; 2]| {
        let mut cells = std::collections::BTreeSet::new();
        let steps = |r: [f32; 2]| (0..((r[1] - r[0]) * 0.5) as i32).map(move |i| r[0] + i as f32 * 2.0 + 1.0);
        for a in steps(a) { for y in steps(y) { for o in steps(o) { cells.insert(FRONT.at(a, o, y + up)); } } }
        cells
    };
    let ([a, top, _], half) = (told.at, f32::from(told.size[0]) * 0.5);
    let soffit = |bodies: &mut Bodies| {
        let cells = boxed([a - half, a + half], [top - 28.0, top], [-44.0, 0.0]);
        cells.iter().filter(|c| told.kinds.contains(&bodies.ground.kind(c[0], c[1], c[2]))).count()
    };
    let cut = |bodies: &mut Bodies, cells: std::collections::BTreeSet<[i32; 3]>| {
        bodies.change(cells.into_iter().map(|[x, y, z]| crate::scratch::Run { x0: x, x1: x + 1, y, z, kind: 0 }).collect());
    };
    let stands = |bodies: &mut Bodies| {
        // Something for the solver to look at close by, as a shot does.
        bodies.blast(FRONT.at(a, 4.0, top - 34.0 + up), 2, None, false);
        comes_down(bodies);
        crate::fittings::standing(None, |f| f.id == awning.id).len()
    };
    let mut bodies = Bodies::new();
    let whole = soffit(&mut bodies);
    assert!(whole > 200, "{whole} cells of soffit");
    // The cells its fitting says it has are the ones the building made.
    let own = awning.proxy_cells();
    assert_eq!(own.iter().filter(|c| told.kinds.contains(&bodies.ground.kind(c[0], c[1], c[2]))).count(), whole);
    assert_eq!(own.len(), whole);
    // All there is behind it, from the sill to under the rail: the glass, its beads and the posts.
    cut(&mut bodies, boxed([a - 66.0, a + 66.0], [top - 60.0, top - 4.0], [-6.0, 10.0]));
    let left = soffit(&mut bodies);
    println!("{whole} cells, {left} not cut with the glass");
    assert_eq!(stands(&mut bodies), 1);
    assert_eq!(soffit(&mut bodies), left, "with the glass gone");
    cut(&mut bodies, boxed([a - half, a + half], [top - 8.0, top + 4.0], [0.0, 16.0]));
    assert_eq!(stands(&mut bodies), 0);
    assert_eq!(soffit(&mut bodies), 0, "with the rail gone");
}

/// As the lot really lies, on its two hills: a car that comes in from Clay by the middle window, or from Powell by the first.
#[test]
fn zz_hill() {
    for (name, how, side, a) in [("clay", Stands { corner: [600, 720], turn: -1.735_7 }, 0usize, 6.28f32), ("powell", Stands { corner: [600, 400], turn: 0.09 }, 1, 3.33)] {
        let mut site = crate::houses::tests::corner();
        site.corner = how.corner.map(|v| v * 10);
        site.turn = (how.turn * 1e6) as i32;
        site.foot = 0;
        let high = {
            let site = site.clone();
            move |x: f32, z: f32| {
                let (s, c) = how.turn.sin_cos();
                let (dx, dz) = (x - how.corner[0] as f32 * 0.1, z - how.corner[1] as f32 * 0.1);
                let (a, o) = (dx * c + dz * s, dz * c - dx * s);
                let q = if side == 0 { site.ground(0, a * 40.0) } else { site.ground(1, o * 40.0) };
                (q / 4.0).round() as i16 - 1
            }
        };
        let _street = super::road_tests::ground(high, &[]);
        crate::bay::landmarks(true);
        for (id, [x, z], foot, turn) in crate::landmarks::raise(std::slice::from_ref(&site)) {
            assert_eq!(crate::bay::hero(id, x, z, foot, turn), 1);
        }
        let ground = site.ground(side, a * 40.0) / 4.0;
        let (s, c) = how.turn.sin_cos();
        let at = |a: f32, o: f32| [how.corner[0] as f32 + a * 10.0 * c - o * 10.0 * s, how.corner[1] as f32 + a * 10.0 * s + o * 10.0 * c];
        let line = if side == 0 { at(a, 0.0) } else { at(0.0, a) };
        for (car, kmh) in [("prius", 64.0), ("turbo", 64.0), ("patrol", 64.0), ("prius", 40.0)] {
            let mut bodies = Bodies::new();
            let id = fleet(&mut bodies, car, [line[0] as i32 - 100, ground as i32 + 3, line[1] as i32 - 9]);
            assert!(bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(1500.0), ..Default::default() }));
            run(&mut bodies, 1.0, id, [0.0; 3]);
            assert!(bodies.keep(id, true) && bodies.breaks(id, true));
            let half = the(&bodies, id).size[0] as f32 * 0.5;
            let start = spot(&bodies, id);
            let ahead = -12.0 - (start[0] + half - line[0]);
            let body = bodies.list.iter_mut().find(|b| b.id == id).expect("a car");
            body.pos[0] += ahead;
            body.vel = [kmh * KMH, 0.0, 0.0];
            let mut said = Vec::new();
            for i in 0..90 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                if i % 6 == 0 { let p = spot(&bodies, id); said.push(format!("{:.0}/{:.0}", p[0] + half - line[0], the(&bodies, id).vel[0] / KMH)); }
            }
            eprintln!("{name} {car} {kmh}: rests at y {:.1} over ground {ground:.1}; nose/kmh {} edits {}", start[1], said.join(" "), bodies.ground.edits.len());
        }
    }
}
