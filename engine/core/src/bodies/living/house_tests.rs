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
