//! A car left against a building in the Bay (#1924): the cells its points are pressed into are asked again every
//! substep. An unedited building's column was worked out whole for each of those cells, every time.
use super::streaming::{BayClearGuard, make_test_bay_pack};
use super::*;

/// The Bay of `make_test_bay_pack`, with a concrete building over x and z 120..260, 18 m tall, on ground at y 20.
fn building() -> BayClearGuard {
    let guard = BayClearGuard;
    crate::bay::clear();
    crate::bay::begin();
    let bytes = make_test_bay_pack(10, 20, Some(([120, 120, 260, 260], 180)));
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();
    assert!(crate::bay::on());
    guard
}

#[test]
fn a_car_held_against_a_building_works_out_its_columns_once() {
    let _bay = building();
    let mut b = Bodies::new();
    b.set_budget(Tier::Desktop, 64, 320, 2_000);
    let g = city::ground(80, 180);
    // Its nose three cells into the wall, held there as a car wedged against it is.
    let id = living::tests::car(&mut b, [120 - 42 + 3, g + 1, 180]);
    let seat = {
        let car = living::tests::the(&b, id);
        (car.pos, car.rot)
    };
    // Something else awake, in the open: more points asked, and none of them of the building.
    let other = b.spawn(vec![kind(crate::kinds::BRICK, crate::kinds::OWN); 27], [3, 3, 3], [40, g + 120, 160], false);
    let (mut substeps, mut contacts, mut columns, mut first) = (0, 0, 0, 0);
    for frame in 0..30 {
        for (who, at) in [(id, Some(seat)), (other, None)] {
            let body = b.list.iter_mut().find(|c| c.id == who).expect("still a body");
            if let Some((pos, rot)) = at {
                (body.pos, body.rot) = (pos, rot);
            } else {
                body.pos[1] = (g + 120) as f32;
            }
            (body.vel, body.spin, body.asleep) = ([0.0; 3], [0.0; 3], false);
        }
        b.advance(1.0 / 30.0);
        let told = stats::told();
        assert_eq!((told.awake, told.sector_builds), (2, 0), "{told:?}");
        if frame == 0 {
            first = told.bay_columns;
            continue;
        }
        substeps += told.substeps;
        contacts += told.contacts;
        columns += told.bay_columns;
    }
    // The car's points in the wall: five or six touches a substep, all of them asked of cells of the building.
    assert!(contacts >= 5 * substeps, "{contacts} touches in {substeps} substeps");
    // Before, every substep worked out about 1,200 columns again (4,898 an advance of four). Now the first advance
    // works them out, and what is left is five an advance, asked once of the advance rather than of a substep.
    // (Some 700 of the first: whole columns are kept too since #2590, and that is 400.)
    assert!(first > 200, "the first advance has the building's columns to work out: {first}");
    assert!(columns <= 2 * substeps, "{columns} columns worked out over {substeps} substeps after the first advance's {first}");
}

#[test]
fn a_kept_cell_is_the_one_worked_out_and_is_renewed_with_the_bay() {
    let _bay = building();
    // Cells of the wall and round it at a car's height, and inside the building.
    let cells: Vec<[i32; 3]> = (110..130).flat_map(|x| (21..30).flat_map(move |y| (175..180).map(move |z| [x, y, z]))).collect();
    let worked = stats::column_builds();
    let first: Vec<Kind> = cells.iter().map(|&[x, y, z]| crate::bay::kind_single(x, y, z)).collect();
    assert!(first.iter().any(|&k| k != 0) && first.contains(&0), "the cells are of the wall and the air beside it");
    let asked = stats::column_builds().wrapping_sub(worked);
    assert!(asked > 0);
    // Asked again: the same answers. A few cells were answered the first time by the column cache, whose place for
    // their column another has taken since; they are worked out now, and kept. Then no column at all.
    let again: Vec<Kind> = cells.iter().map(|&[x, y, z]| crate::bay::kind_single(x, y, z)).collect();
    assert_eq!(again, first);
    let worked = stats::column_builds();
    let kept: Vec<Kind> = cells.iter().map(|&[x, y, z]| crate::bay::kind_single(x, y, z)).collect();
    assert_eq!(kept, first);
    let solid: Vec<bool> = cells.iter().map(|&[x, y, z]| crate::bay::solid_single(x, y, z)).collect();
    assert_eq!(solid, first.iter().map(|&k| k != 0).collect::<Vec<_>>());
    assert_eq!(stats::column_builds(), worked, "kept cells work out no column");
    // A new generation of the Bay asks again, and answers as before.
    crate::bay::bump_public_gen();
    let renewed: Vec<Kind> = cells.iter().map(|&[x, y, z]| crate::bay::kind_single(x, y, z)).collect();
    assert_eq!(renewed, first);
    assert!(stats::column_builds().wrapping_sub(worked) >= asked, "a new generation keeps nothing of the last");
}

/// The kept cells are as good as the Bay's generation: whatever changes what a cell is must bump it. Lockstep's tile
/// size moves which posts stand (`bay/furniture.rs`), and a landmark's pack puts a building where none was.
#[test]
fn what_changes_a_cell_renews_the_bay() {
    let _bay = building();
    let bumps = |change: &dyn Fn()| {
        let before = crate::bay::pack_gen();
        change();
        crate::bay::pack_gen() != before
    };
    assert!(bumps(&|| { crate::bay::furniture::set_lockstep(true, 1024); }));
    assert!(bumps(&|| { crate::bay::furniture::set_lockstep(true, 256); }), "another tile size while on");
    assert!(!bumps(&|| { crate::bay::furniture::set_lockstep(true, 256); }), "the same again changes nothing");
    assert!(bumps(&|| { crate::bay::furniture::set_lockstep(false, 0); }));
    assert!(!bumps(&|| { crate::bay::furniture::set_lockstep(false, 512); }), "a tile size while off moves no post");
    assert!(!bumps(&|| { crate::landmarks::drop_pack(9_999); }), "dropping what was never loaded");
}

/// What one Bay column costs on the city's own tiles, worked out for single cells round the streets of the Action
/// Slice's captured blasts, and what the kept cells save. Run by hand:
///
///     SF_TILES=<engine/dist-sf/sf/releases/…/tiles/0> cargo test --release city_column_cost -- --ignored --nocapture
#[test]
#[ignore = "reads a city build's tiles (SF_TILES) and prints times"]
fn city_column_cost() {
    let _bay = BayClearGuard;
    let tiles = std::path::PathBuf::from(std::env::var_os("SF_TILES").expect("SF_TILES: a release's tiles/0"));
    crate::bay::clear();
    crate::bay::begin();
    let spots: [[i32; 2]; 3] = [[499217, 678875], [501526, 678430], [500702, 678497]];
    let mut held = std::collections::BTreeSet::new();
    for [x, z] in spots {
        for tx in (x - 1196).div_euclid(2500)..=(x + 1196).div_euclid(2500) {
            for tz in (z - 1196).div_euclid(2500)..=(z + 1196).div_euclid(2500) {
                if !held.insert((tx, tz)) {
                    continue;
                }
                let tile = std::fs::read(tiles.join(format!("{tx}_{tz}.bay"))).expect("a tile of the captured street");
                let room = crate::bay::room(tile.len());
                // SAFETY: `room` gives room for that many bytes, and nothing else is told between.
                unsafe { std::ptr::copy_nonoverlapping(tile.as_ptr(), room, tile.len()) };
                assert_ne!(crate::bay::load(), 0);
            }
        }
    }
    for [x0, z0] in spots {
        let g = crate::bay::ground(x0, z0);
        // A body's height over the street, in a square 12 m on a side: kerbs, walls, trees and the air between.
        let cells: Vec<[i32; 3]> = (x0 - 60..x0 + 60).step_by(3).flat_map(|x| (z0 - 60..z0 + 60).step_by(3).flat_map(move |z| (g..g + 24).step_by(2).map(move |y| [x, y, z]))).collect();
        crate::bay::bump_public_gen();
        let (built, t) = (stats::column_builds(), std::time::Instant::now());
        let solid = cells.iter().filter(|&&[x, y, z]| crate::bay::solid_single(x, y, z)).count();
        let (cold, built) = (t.elapsed().as_secs_f64() * 1e3, stats::column_builds().wrapping_sub(built));
        let t = std::time::Instant::now();
        let again = cells.iter().filter(|&&[x, y, z]| crate::bay::solid_single(x, y, z)).count();
        let warm = t.elapsed().as_secs_f64() * 1e3;
        assert_eq!(solid, again);
        eprintln!(
            "({x0}, {z0}) ground {g}: {} cells, {solid} solid; first {cold:.2} ms with {built} columns ({:.2} µs a column), again {warm:.2} ms",
            cells.len(), cold * 1e3 / built.max(1) as f64
        );
    }
}
