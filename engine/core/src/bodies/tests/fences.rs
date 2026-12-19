//! A car goes through a fence, a pane or a thin wall that it has the energy for, and pays for it (#2017). What is
//! thick, or of concrete or steel, is the crash it was: to the bit, as with `breaks` off.
use super::*;
use crate::kinds::STEEL;
use living::tests::{fleet, level, records, run, spot, the};

const KMH: f32 = 1.0 / 0.36;
/// How far in front of the car's nose the wall stands (cells): a slow car coasts no further than some of it.
const GAP: i32 = 30;
fn gap(kmh: f32) -> i32 {
    ((kmh * 0.6) as i32).clamp(3, GAP)
}

/// A car of `fleet` on the road of `level`, of a real car's weight (its box of steel comes to 18 t), standing.
fn stand(bodies: &mut Bodies, car: &str, breaks: bool) -> (u32, [i32; 3]) {
    let low = level(bodies);
    let id = fleet(bodies, car, low);
    assert!(bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(1500.0), com: None, moments: None }));
    run(bodies, 1.0, id, [0.0; 3]);
    assert!(bodies.keep(id, true) && bodies.breaks(id, breaks));
    (id, low)
}

/// A wall across the road of `level`, `thick` cells through and `high` over the road.
fn wall(x: i32, thick: i32, high: i32, stuff: u8) -> Vec<Run> {
    (2400..2400 + high).flat_map(|y| (4020..4110).map(move |z| Run { x0: x, x1: x + thick, y, z, kind: kind(stuff, OWN) })).collect()
}

/// One run at a wall.
struct Met {
    /// Its speed along the road as it came to it and a second after (cells a second).
    before: f32,
    after: f32,
    /// How far its nose got past the wall's near face (cells).
    past: f32,
    /// What it was told it struck of the world: the stuff, and what it lost by it (cells a second).
    struck: Vec<(u8, f32)>,
    /// Cells of the wall left where the car has been, from the road to its roof.
    stands: usize,
    /// Where it was and how it moved in every step, to the bit.
    way: Vec<[u32; 6]>,
}

fn meet(car: &str, stuff: u8, thick: i32, high: i32, kmh: f32, breaks: bool) -> Met {
    let mut bodies = Bodies::new();
    let (id, low) = stand(&mut bodies, car, breaks);
    let size = the(&bodies, id).size;
    let x = low[0] + size[0] as i32 + gap(kmh);
    bodies.ground.push(Edit::Runs(wall(x, thick, high, stuff)), false, None);
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [kmh * KMH, 0.0, 0.0];
    let mut met = Met { before: 0.0, after: 0.0, past: f32::MIN, struck: Vec::new(), stands: 0, way: Vec::new() };
    for _ in 0..(gap(kmh) as f32 / (kmh * KMH) * 120.0) as usize + 120 {
        // Told, with no throttle and no brake, so that what it loses is the wall's.
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        if met.struck.is_empty() {
            met.before = the(&bodies, id).vel[0];
        }
        bodies.out.clear();
        bodies.advance(STEP);
        met.struck.extend(records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).map(|s| (material(s[8] as Kind), f32::from_bits(s[10]))));
        let b = the(&bodies, id);
        met.past = met.past.max(bodies.origin.told(b.aabb().max)[0] - x as f32);
        met.way.push([b.pos[0], b.pos[1], b.pos[2], b.vel[0], b.vel[1], b.vel[2]].map(f32::to_bits));
    }
    met.after = the(&bodies, id).vel[0];
    for y in 2400..2400 + (size[1] as i32 + 1).min(high) {
        for z in low[2]..low[2] + size[2] as i32 {
            met.stands += (x..x + thick).filter(|&x| bodies.ground.solid(x, y, z)).count();
        }
    }
    met
}

#[test]
fn a_car_goes_through_a_thin_fence_and_pays_for_it() {
    for (label, stuff, high, kmh, loses) in [
        ("a board fence at 50", WOOD, 12, 50.0, 2.0..18.0),
        ("a board fence at 90", WOOD, 12, 90.0, 1.0..12.0),
        ("a shop's pane at 50", GLASS, 25, 50.0, 0.2..10.0),
        ("a garden wall half a brick thick at 70", BRICK, 10, 70.0, 8.0..50.0),
    ] {
        for car in ["prius", "patrol"] {
            let on = meet(car, stuff, 1, high, kmh, true);
            // (It coasts all the while: against the same road with nothing on it.)
            let lost = (meet(car, stuff, 1, 0, kmh, true).after - on.after) / KMH;
            let told = on.struck.iter().map(|s| s.1).fold(0.0, f32::max) / KMH;
            eprintln!("{car}, {label}: {:.0} -> {:.0} km/h, told {told:.1}, {:.0} cells past, {} told", on.before / KMH, on.after / KMH, on.past, on.struck.len());
            assert!(on.past > 60.0, "{car}, {label}: it goes through ({:.0} cells past)", on.past);
            assert!(loses.contains(&lost), "{car}, {label}: it lost {lost:.1} km/h");
            assert_eq!(on.stands, 0, "{car}, {label}: nothing is left standing where it went");
            assert_eq!(on.struck.first().map(|s| s.0), Some(stuff), "{car}, {label}: it is told what it broke");
            // Nothing else costs it much: the pieces are not a second wall.
            assert!((lost - told).abs() < 5.0, "{car}, {label}: told that it cost {told:.1} km/h, and it lost {lost:.1}");
            // With the switch off it is the crash it was.
            let off = meet(car, stuff, 1, high, kmh, false);
            assert!(off.past < 20.0 && off.after < 0.3 * off.before, "{car}, {label}: without it the car is stopped ({:.0} -> {:.0} km/h)", off.before / KMH, off.after / KMH);
        }
    }
}

#[test]
fn what_is_thick_or_hard_is_the_crash_it_was() {
    for (label, stuff, thick, high, kmh) in [
        ("concrete", CONCRETE, 1, 12, 90.0),
        ("steel", STEEL, 1, 12, 90.0),
        ("a wall of whole bricks", BRICK, 2, 20, 90.0),
        ("a stack of timber", WOOD, 4, 12, 90.0),
        ("a garden wall, too slow for it", BRICK, 1, 10, 15.0),
        ("a board fence at a walk", WOOD, 1, 12, 6.0),
    ] {
        let [on, off] = [true, false].map(|breaks| meet("patrol", stuff, thick, high, kmh, breaks));
        assert!(!off.struck.is_empty() || kmh < 10.0, "{label}: it was met");
        assert_eq!(on.way, off.way, "{label}: the car goes otherwise than it did");
        assert!(on.past < 20.0, "{label}: and does not go through ({:.0} cells past)", on.past);
    }
}

/// The boxes of the intro's roadblock (`roadblockBoxes`): 9 cells of concrete and 2 of painted plaster on them, 0.8 m
/// through, and another row 3 m behind. Plaster is thin where it stands alone, and here it is not.
#[test]
fn the_roadblock_still_stops_a_car() {
    let mut ends = Vec::new();
    for breaks in [true, false] {
        let mut bodies = Bodies::new();
        let (id, low) = stand(&mut bodies, "patrol", breaks);
        let x = low[0] + the(&bodies, id).size[0] as i32 + 60;
        let mut runs = Vec::new();
        for back in [0, 30] {
            for (y, stuff) in (2400..2409).map(|y| (y, CONCRETE)).chain((2409..2411).map(|y| (y, crate::kinds::PLASTER))) {
                runs.extend((4000..4130).map(|z| Run { x0: x + back, x1: x + back + 8, y, z, kind: kind(stuff, OWN) }));
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [110.0 * KMH, 0.0, 0.0];
        run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
        let nose = bodies.origin.told(the(&bodies, id).aabb().max)[0] - x as f32;
        assert!(nose < 30.0, "switch {breaks}: the car is stopped at the first row, its nose {nose:.0} cells past its face");
        ends.push(spot(&bodies, id).map(f32::to_bits));
    }
    assert_eq!(ends[0], ends[1], "and as it was");
}

/// A fence met at a slant is broken a length at a time. A shared world is told of every cut, so there is a bound on
/// how many a second there are and how many pieces are about.
#[test]
fn a_slanted_fence_is_cut_in_few_goes() {
    for (deg, kmh) in [(90.0f32, 120.0f32), (50.0, 90.0), (35.0, 90.0)] {
        let mut bodies = Bodies::new();
        let (id, low) = stand(&mut bodies, "patrol", true);
        // A fence a cell thick along a line that the car's way crosses at `deg`, 4 m in front of its nose.
        let (x0, z0) = (low[0] as f32 + 48.0 + 40.0, low[2] as f32 + 10.0);
        let (s, c) = deg.to_radians().sin_cos();
        let mut cells: Vec<[i32; 2]> = (-600..600).map(|k| [(x0 + c * k as f32 * 0.25).floor() as i32, (z0 + s * k as f32 * 0.25).floor() as i32]).collect();
        cells.dedup();
        let runs = (2400..2412).flat_map(|y| cells.iter().map(move |c| Run { x0: c[0], x1: c[0] + 1, y, z: c[1], kind: kind(WOOD, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [kmh * KMH, 0.0, 0.0];
        let (from, had) = (spot(&bodies, id), bodies.list.len());
        let (mut edits, mut most) = (0, 0);
        for _ in 0..120 {
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            edits += records(&bodies.out, EDIT).len();
            most = most.max(bodies.list.len() - had);
        }
        let (at, v) = (spot(&bodies, id), the(&bodies, id).vel[0] / KMH);
        eprintln!("{deg} degrees at {kmh}: {edits} edits and {most} pieces in a second, {v:.0} km/h after, {:.0} cells on", at[0] - from[0]);
        assert!(at[0] - from[0] > 120.0 && v > 0.7 * kmh, "{deg} degrees: it goes through and on ({:.0} cells, {v:.0} km/h)", at[0] - from[0]);
        assert!(edits <= 12, "{deg} degrees: {edits} cuts in one second");
        assert!(most <= 12, "{deg} degrees: {most} pieces at once");
    }
}

/// What it cannot see the end of it does not go into: a building of boards has rooms behind its wall, a solid one none.
#[test]
fn a_car_does_not_go_into_a_solid_thing_behind_a_thin_skin() {
    let [on, off] = [true, false].map(|breaks| {
        let mut bodies = Bodies::new();
        let (id, low) = stand(&mut bodies, "patrol", breaks);
        let x = low[0] + 48 + GAP;
        let mut runs = wall(x, 1, 30, WOOD);
        runs.extend(wall(x + 1, 40, 30, CONCRETE));
        bodies.ground.push(Edit::Runs(runs), false, None);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [90.0 * KMH, 0.0, 0.0];
        run(&mut bodies, 1.0, id, [0.0; 3]);
        spot(&bodies, id).map(f32::to_bits)
    });
    assert_eq!(on, off, "a skin of boards on concrete is concrete");
}
