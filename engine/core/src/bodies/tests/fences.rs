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

/// Where the walls below stand: their near face to a car that comes along x, and the line it comes on.
const FACE: i32 = 900;
const LINE: i32 = 4060;

fn slab(x: std::ops::Range<i32>, y: std::ops::Range<i32>, z: std::ops::Range<i32>, stuff: u8) -> Vec<Run> {
    y.flat_map(|y| { let (z, x) = (z.clone(), x.clone()); z.map(move |z| Run { x0: x.start, x1: x.end, y: 2400 + y, z, kind: kind(stuff, OWN) }) }).collect()
}

/// A car's speed and its turning as energy, from what it weighs.
fn energy(b: &Body) -> f32 {
    let spin = back(b.rot, b.spin);
    let m = &b.inv_inertia;
    // What turns it, from how it turns: the inverse undone by Cramer's rule.
    let det = dot(m[0], cross(m[1], m[2]));
    let columns = [[m[0][0], m[1][0], m[2][0]], [m[0][1], m[1][1], m[2][1]], [m[0][2], m[1][2], m[2][2]]];
    let push = [dot(spin, cross(columns[1], columns[2])), dot(spin, cross(columns[2], columns[0])), dot(spin, cross(columns[0], columns[1]))];
    0.5 * (dot(b.vel, b.vel) / b.inv_mass + dot(spin, push) / det)
}

/// What came of one blow.
struct Blow {
    bodies: Bodies,
    /// How the car moved and what there was of energy, before the step in which it struck and after it.
    vel: [V; 2],
    energy: [f32; 2],
    /// What it was told: the stuff, and what it lost by it.
    told: (u8, f32),
    /// What came of the wall.
    pieces: Vec<u32>,
}

/// A car a hair from a wall, turned by `yaw` degrees and going `vel` with a turn of `spin`, until it strikes. The wall's near
/// face to a car that goes up x is at `FACE`, and one that goes down x comes from its other side.
fn strike(walls: Vec<Run>, yaw: f32, vel: V, spin: f32) -> Blow {
    strikes(walls, yaw, vel, spin).expect("it meets its wall")
}

/// The same, or nothing where it went over what stands there.
fn strikes(walls: Vec<Run>, yaw: f32, vel: V, spin: f32) -> Option<Blow> {
    strikes_from(0.2, walls, yaw, vel, spin)
}

/// The same, from `away` cells off.
fn strikes_from(away: f32, walls: Vec<Run>, yaw: f32, vel: V, spin: f32) -> Option<Blow> {
    let mut bodies = Bodies::new();
    let (id, _) = stand(&mut bodies, "patrol", true);
    let far = walls.iter().map(|r| r.x1).max().unwrap() as f32;
    bodies.ground.push(Edit::Runs(walls), false, None);
    let (s, c) = (yaw.to_radians() / 2.0).sin_cos();
    let high = spot(&bodies, id)[1];
    assert!(bodies.set_pose(id, [700.0, high, LINE as f32], [0.0, s, 0.0, c], vel, [0.0, spin, 0.0]));
    let (b, at) = (the(&bodies, id).aabb(), the(&bodies, id).pos[0]);
    let x = if vel[0] >= 0.0 { FACE as f32 - away - (b.max[0] - at) } else { far + away + at - b.min[0] };
    assert!(bodies.set_pose(id, [x, high, LINE as f32], [0.0, s, 0.0, c], vel, [0.0, spin, 0.0]));
    for _ in 0..40 {
        let (was, had, next) = (the(&bodies, id).vel, energy(the(&bodies, id)), bodies.next);
        bodies.out.clear();
        bodies.advance(STEP);
        let told = records(&bodies.out, STRUCK).iter().find(|s| s[0] == id && s[1] == 0).map(|s| (material(s[8] as Kind), f32::from_bits(s[10])));
        if let Some(told) = told {
            let pieces: Vec<u32> = bodies.list.iter().filter(|b| b.id >= next).map(|b| b.id).collect();
            let has = energy(the(&bodies, id)) + pieces.iter().map(|&id| energy(the(&bodies, id))).sum::<f32>();
            return Some(Blow { vel: [was, the(&bodies, id).vel], energy: [had, has], told, pieces, bodies });
        }
    }
    None
}

/// Cells of some walls that are gone.
fn gone(bodies: &mut Bodies, walls: &[Run]) -> usize {
    walls.iter().flat_map(|r| (r.x0..r.x1).map(move |x| [x, r.y, r.z])).filter(|c| !bodies.ground.solid(c[0], c[1], c[2])).count()
}

/// A car that turns meets a fence with one corner, and is pushed at another place of it: what it has afterwards, its turning
/// and the pieces' flight and all, is less than it had.
#[test]
fn going_through_never_gives_a_car_energy() {
    let mut through = 0;
    for stuff in [WOOD, BRICK, GLASS, crate::kinds::PLASTER] {
        for (yaw, speed) in [(0.0, 60.0), (0.0, 250.0), (30.0, 150.0), (60.0, 150.0), (90.0, 25.0), (90.0, 120.0)] {
            for spin in [-7.0, -2.0, 0.0, 2.0, 7.0] {
                let walls = slab(FACE..FACE + 1, 0..12, LINE - 60..LINE + 60, stuff);
                let mut blow = strike(walls.clone(), yaw, [speed, 0.0, 0.0], spin);
                let [had, has] = blow.energy;
                // (The solver's own crashes give some of a spin back as speed, within this.)
                assert!(has <= had * 1.02, "stuff {stuff}, {yaw} degrees, {speed} cells/s, spin {spin}: {had:.0} before and {has:.0} after");
                through += (gone(&mut blow.bodies, &walls) > 150) as usize;
            }
        }
    }
    assert!(through > 40, "most of them go through ({through} of 120)");
}

/// The pieces that fly weigh what the car paid to move, and no more.
#[test]
fn the_pieces_weigh_what_was_paid_for() {
    for speed in [150.0, 250.0, 400.0] {
        let walls = slab(FACE..FACE + 1, 0..12, LINE - 60..LINE + 60, WOOD);
        let mut blow = strike(walls.clone(), 0.0, [speed, 0.0, 0.0], 0.0);
        assert!(blow.pieces.len() > 1, "{speed}: pieces fly");
        let cells: usize = blow.pieces.iter().map(|&id| the(&blow.bodies, id).count).sum();
        let weigh: f32 = blow.pieces.iter().map(|&id| 1.0 / the(&blow.bodies, id).inv_mass).sum();
        let paid = 0.3 * crate::kinds::weighs(WOOD) * cells as f32;
        assert!((weigh / paid - 1.0).abs() < 0.02, "{speed}: {cells} cells of board weigh {weigh:.0} and were paid for as {paid:.0}");
        let cut = gone(&mut blow.bodies, &walls);
        let [had, has] = blow.energy;
        assert!(had - has >= 60.0 * 100.0 * cut as f32, "{speed}: {cut} cells broke for {:.0} J", (had - has) / 100.0);
    }
}

/// A piece of two stuffs of unlike thickness would weigh as the more of them does: each is a piece of its own.
#[test]
fn a_piece_of_brick_and_plaster_weighs_what_was_paid_for() {
    // (As high and as wide as one piece is cut: more brick in it than plaster.)
    let z = LINE.div_euclid(7) * 7;
    let walls = [slab(FACE..FACE + 1, 0..6, z..z + 4, BRICK), slab(FACE..FACE + 1, 0..6, z + 4..z + 7, crate::kinds::PLASTER)].concat();
    let mut blow = strike(walls.clone(), 0.0, [250.0, 0.0, 0.0], 0.0);
    let cut: usize = gone(&mut blow.bodies, &walls);
    let (mut weigh, mut paid) = (0.0, 0.0);
    for &id in &blow.pieces {
        let b = the(&blow.bodies, id);
        let of = |stuff: u8| b.cells.iter().filter(|&&kind| kind != 0 && material(kind) == stuff).count() as f32 * crate::kinds::weighs(stuff);
        let (brick, plaster) = (of(BRICK), of(crate::kinds::PLASTER));
        assert!(brick == 0.0 || plaster == 0.0, "a piece is of one thickness");
        weigh += 1.0 / b.inv_mass;
        paid += brick + 0.3 * plaster;
    }
    assert!(cut == 42 && blow.pieces.len() >= 2, "all {cut} cells go, in {} pieces", blow.pieces.len());
    assert!((weigh / paid - 1.0).abs() < 0.02, "they weigh {weigh:.1} and were paid for as {paid:.1}");
}

/// A thing in the air beside a pane, in the step in which a car breaks that: what it is about to meet at a slant is the
/// concrete next to it, and it does not go through there.
#[test]
fn what_flies_past_a_broken_pane_still_meets_the_wall_beside_it() {
    for glass in [false, true] {
        let mut bodies = Bodies::new();
        let (id, _) = stand(&mut bodies, "patrol", true);
        let high = spot(&bodies, id)[1];
        let mut walls = slab(FACE..FACE + 1, 0..30, LINE + 12..LINE + 60, CONCRETE);
        if glass {
            walls.extend(slab(FACE..FACE + 1, 0..30, LINE - 60..LINE + 12, GLASS));
        }
        bodies.ground.push(Edit::Runs(walls), false, None);
        let front = the(&bodies, id).aabb().max[0] - the(&bodies, id).pos[0];
        bodies.set_pose(id, [FACE as f32 - 0.2 - front, high, LINE as f32], [0.0, 0.0, 0.0, 1.0], [350.0, 0.0, 0.0], [0.0; 3]);
        // (It goes 4 cells back and 6 aside in the step: from over what the car cuts, past the edge between the two.)
        let thrown = bodies.next;
        bodies.throw_ball([FACE as f32 + 3.0, 2406.5, LINE as f32 + 9.0], [-480.0, 0.0, 720.0], 0, kind(STEEL, OWN));
        bodies.advance(STEP);
        assert!(!bodies.ground.solid(FACE, 2406, LINE + 8), "the car has broken the pane");
        assert!(bodies.ground.solid(FACE, 2406, LINE + 14), "and not the wall");
        let x = spot(&bodies, thrown)[0];
        assert!(x > FACE as f32 + 1.0, "with the pane {glass}: it is at {x:.1}, and the wall's face at {}", FACE + 1);
    }
}

/// Two cars abreast break the same panel in the same step: neither meets what the other broke, whichever is asked first.
#[test]
fn cars_abreast_break_a_fence_together() {
    let high = {
        let mut bodies = Bodies::new();
        let (id, _) = stand(&mut bodies, "patrol", true);
        spot(&bodies, id)[1]
    };
    for swapped in [false, true] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let ids = [0, 1].map(|_| {
            let id = fleet(&mut bodies, "patrol", low);
            bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(1500.0), com: None, moments: None });
            bodies.breaks(id, true);
            bodies.set_pose(id, [400.0, high, 4150.0], [0.0, 0.0, 0.0, 1.0], [0.0; 3], [0.0; 3]);
            id
        });
        // A panel as thick as a post, where the two of them meet: each alone would take half of it.
        let walls = slab(FACE..FACE + 1, 0..14, LINE - 2..LINE + 2, BRICK);
        bodies.ground.push(Edit::Runs(walls), false, None);
        for (k, &id) in ids.iter().enumerate() {
            let side = if (k == 0) != swapped { -10.3 } else { 10.3 };
            let b = the(&bodies, id);
            let front = b.aabb().max[0] - b.pos[0];
            bodies.set_pose(id, [FACE as f32 - 0.2 - front, high, LINE as f32 + side], [0.0, 0.0, 0.0, 1.0], [250.0, 0.0, 0.0], [0.0; 3]);
        }
        let mut struck = 0;
        for _ in 0..12 {
            bodies.out.clear();
            bodies.advance(STEP);
            struck += records(&bodies.out, STRUCK).iter().filter(|s| s[1] == 0).count();
        }
        let [a, b] = ids.map(|id| the(&bodies, id).vel[0]);
        assert!(struck >= 2 && a > 200.0 && (a - b).abs() < 4.0, "swapped {swapped}: they leave it at {a:.0} and {b:.0} ({struck} blows)");
    }
}

/// How a pane takes a car is not another thing at 46 degrees than at 45.
#[test]
fn a_pane_at_a_slant_is_as_thin_as_it_is() {
    for stuff in [GLASS, WOOD] {
        let left: Vec<f32> = [40.0f32, 44.0, 45.0, 46.0, 50.0].iter().map(|deg| {
            let (s, c) = deg.to_radians().sin_cos();
            let blow = strike(slab(FACE..FACE + 1, 0..16, LINE - 100..LINE + 100, stuff), -deg, [250.0 * c, 0.0, 250.0 * s], 0.0);
            let v = blow.vel[1];
            v[0].hypot(v[2])
        }).collect();
        for pair in left.windows(2) {
            assert!(pair[1] > 210.0 && (pair[0] - pair[1]).abs() < 8.0, "stuff {stuff}: {left:.0?} cells a second left of 250");
        }
    }
}

/// A wall of two stuffs is the same wall from either side, and is told by the side that was met.
#[test]
fn a_wall_is_the_same_from_either_side() {
    for near in [WOOD, BRICK, GLASS, STEEL] {
        for far in [WOOD, BRICK, GLASS, STEEL, CONCRETE] {
            let walls = || [slab(FACE..FACE + 1, 0..12, LINE - 60..LINE + 60, near), slab(FACE + 1..FACE + 2, 0..12, LINE - 60..LINE + 60, far)].concat();
            let [there, back] = [(0.0, 250.0), (180.0, -250.0)].map(|(yaw, v)| strike(walls(), yaw, [v, 0.0, 0.0], 0.0));
            assert_eq!((there.told.0, back.told.0), (near, far), "told by what was met");
            let [a, b] = [there.vel[1][0], -back.vel[1][0]];
            // Bricks behind boards are as thick as the two of them, and a brick wall goes at half a brick.
            let thick = [near, far].iter().any(|s| [BRICK, STEEL, CONCRETE].contains(s));
            assert!((a - b).abs() < 25.0 && (a > 150.0) == !thick && (b > 150.0) == !thick, "{near} and {far}: {a:.0} from the one side, {b:.0} from the other");
        }
    }
}

/// A second fence behind the first goes whole or stays whole: no half of it is left as a new wall.
#[test]
fn a_second_fence_is_not_cut_in_half() {
    let mut went = [false; 2];
    for behind in 8..26 {
        let second = slab(FACE + behind..FACE + behind + 2, 0..12, LINE - 60..LINE + 60, WOOD);
        let mut blow = strike([slab(FACE..FACE + 1, 0..12, LINE - 60..LINE + 60, GLASS), second.clone()].concat(), 0.0, [250.0, 0.0, 0.0], 0.0);
        for r in &second {
            let [a, b] = [r.x0, r.x0 + 1].map(|x| blow.bodies.ground.solid(x, r.y, r.z));
            assert_eq!(a, b, "{behind} cells behind, at {} {}: half of it is left", r.y, r.z);
            went[a as usize] = true;
        }
    }
    assert_eq!(went, [true; 2], "near ones went with it, far ones did not");
}

/// What a pane held up comes down with it, as wide as the pane is.
#[test]
fn nothing_is_left_hanging_over_the_hole() {
    for wide in [14, 20, 22, 24, 30, 40, 80] {
        let walls = slab(FACE..FACE + 1, 0..30, LINE - wide / 2..LINE + wide / 2, GLASS);
        let mut blow = strike(walls.clone(), 0.0, [250.0, 0.0, 0.0], 0.0);
        for _ in 0..60 {
            blow.bodies.advance(STEP);
        }
        assert!(gone(&mut blow.bodies, &walls) > 12 * 14, "{wide} wide: it was broken");
        // From the ground up and aside through the pane itself.
        let index = |y: i32, z: i32| (y * wide + z - (LINE - wide / 2)) as usize;
        let stands: Vec<bool> = walls.iter().map(|r| blow.bodies.ground.solid(r.x0, r.y, r.z)).collect();
        let mut held = vec![false; stands.len()];
        let mut go: Vec<(i32, i32)> = (LINE - wide / 2..LINE + wide / 2).map(|z| (0, z)).collect();
        while let Some((y, z)) = go.pop() {
            if (0..30).contains(&y) && (LINE - wide / 2..LINE + wide / 2).contains(&z) && stands[index(y, z)] && !std::mem::replace(&mut held[index(y, z)], true) {
                go.extend([(y + 1, z), (y - 1, z), (y, z + 1), (y, z - 1)]);
            }
        }
        let hangs = stands.iter().zip(&held).filter(|(s, h)| **s && !**h).count();
        assert_eq!(hangs, 0, "{wide} wide: {hangs} cells of it hang in the air");
    }
}

/// A fence whose face is a stair pushes back, and not up.
#[test]
fn a_car_is_not_thrown_up_by_what_it_breaks() {
    let mut through = 0;
    for speed in (140..400).step_by(20).map(|v| v as f32) {
        for high in 2..12 {
            for step in [1, 2, 3] {
                let walls: Vec<Run> = (0..3).flat_map(|k| slab(FACE + k..FACE + k + 1, 0..high + step * k, LINE - 40..LINE + 40, WOOD)).collect();
                let Some(blow) = strikes(walls, 0.0, [speed, 0.0, 0.0], 0.0) else { continue };
                let [was, is] = blow.vel;
                // (What it goes through leaves it most of its speed. What stops it may have it climb.)
                if is[0] > 0.6 * was[0] {
                    through += 1;
                    assert!(is[1] - was[1] < 8.0, "{speed} cells/s, {high} high in steps of {step}: thrown up at {:.0}", is[1] - was[1]);
                }
            }
        }
    }
    assert!(through > 50, "it goes through them ({through} of 390)");
}

/// On a phone few bodies may be about, and the oldest goes when a piece is made: in a step in which one car breaks a fence and
/// another meets steel, each still gets its own.
#[test]
fn pieces_over_the_budget_do_not_mix_up_the_step() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    for n in 0..46 {
        bodies.throw_ball([2000.0 + 12.0 * n as f32, 2480.0, 3950.0], [0.0; 3], 2, kind(WOOD, OWN));
    }
    let cars = [4100, 4020].map(|z| {
        let id = fleet(&mut bodies, "patrol", [FACE - 60, low[1], z - 10]);
        bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(1500.0), com: None, moments: None });
        bodies.breaks(id, true);
        id
    });
    // (What it leaves over the car comes down whole: a smaller piece is dust where there is debris about.)
    (bodies.tier, bodies.max_bodies) = (Tier::Phone, bodies.list.len());
    let oldest = bodies.list[0].id;
    bodies.ground.push(Edit::Runs([slab(FACE..FACE + 10, 0..30, 4080..4120, STEEL), slab(FACE..FACE + 3, 0..30, 4014..4026, WOOD)].concat()), false, None);
    for id in cars {
        let b = the(&bodies, id);
        let (front, high, z) = (b.aabb().max[0] - b.pos[0], spot(&bodies, id)[1], spot(&bodies, id)[2]);
        bodies.set_pose(id, [FACE as f32 - 0.2 - front, high, z], [0.0, 0.0, 0.0, 1.0], [250.0, 0.0, 0.0], [0.0; 3]);
    }
    let mut told: Vec<(u32, u8)> = Vec::new();
    let mut fast = [0.0; 2];
    for _ in 0..4 {
        bodies.out.clear();
        bodies.advance(STEP);
        told.extend(records(&bodies.out, STRUCK).iter().filter(|s| s[1] == 0 && s[0] >= cars[0]).map(|s| (s[0], material(s[8] as Kind))));
        fast = cars.map(|id| the(&bodies, id).vel[0]);
    }
    // (What was over the car is let go a little later.)
    for _ in 0..30 {
        bodies.advance(STEP);
    }
    told.sort_unstable();
    told.dedup();
    assert_eq!(told, [(cars[0], STEEL), (cars[1], WOOD)], "each is told of its own");
    assert!(bodies.list.iter().all(|b| b.id != oldest), "a piece took the place of the oldest");
    assert!(fast[0] < 30.0 && fast[1] > 150.0, "one is stopped at {:.0} and the other goes on at {:.0}", fast[0], fast[1]);
}

/// What it costs is the cells that are looked at, and they are bounded however fast the car goes and however it stands.
#[test]
fn looking_for_a_way_through_is_bounded() {
    for (yaw, speed) in [(0.0f32, 150.0f32), (0.0, 600.0), (-45.0, 150.0), (-45.0, 600.0), (90.0, 300.0)] {
        breach::LOOKED.with(|n| n.set(0));
        let (s, c) = if yaw < 0.0 { (-yaw).to_radians().sin_cos() } else { (0.0, 1.0) };
        let blow = strike(slab(FACE..FACE + 1, 0..16, LINE - 100..LINE + 100, GLASS), yaw, [speed * c, 0.0, speed * s], 0.0);
        let looked = breach::LOOKED.with(std::cell::Cell::get);
        eprintln!("{yaw} degrees, {speed} cells/s: {looked} cells");
        assert!(blow.told.0 == GLASS && looked > 0 && looked < 45_000, "{yaw} degrees at {speed}: {looked} cells looked at");
    }
}

/// Told by the face it met however fast it comes and from wherever in its step: at 120 km/h the next cells are looked at
/// before the car is in them (`sweep_world_point`).
#[test]
fn boards_before_bricks_are_told_as_boards() {
    let walls = || [slab(FACE..FACE + 1, 0..12, LINE - 60..LINE + 60, WOOD), slab(FACE + 1..FACE + 4, 0..12, LINE - 60..LINE + 60, BRICK)].concat();
    for fast in [60.0, 150.0, 250.0, 335.0, 420.0] {
        for tenths in 0..35 {
            let away = 0.1 + tenths as f32 / 10.0;
            let blow = strikes_from(away, walls(), 0.0, [fast, 0.0, 0.0], 0.0).expect("it meets its wall");
            assert_eq!(blow.told.0, WOOD, "at {fast} cells a second, from {away:.1} cells off");
        }
    }
}

/// A car that meets a wall square, with all its nose, breaks as much of it as one that meets it with a corner.
#[test]
fn a_square_hit_breaks_as_much_as_a_corner() {
    for stuff in [BRICK, CONCRETE] {
        for fast in [60.0f32, 100.0, 140.0, 250.0] {
            let [square, corner] = [0.0f32, 6.0].map(|yaw| {
                let walls = slab(FACE..FACE + 6, 0..24, LINE - 60..LINE + 60, stuff);
                let (s, c) = yaw.to_radians().sin_cos();
                let mut blow = strike(walls.clone(), -yaw, [fast * c, 0.0, fast * s], 0.0);
                (0..60).for_each(|_| { blow.bodies.advance(STEP); });
                gone(&mut blow.bodies, &walls)
            });
            eprintln!("stuff {stuff} at {fast}: {square} cells square on, {corner} with a corner");
            assert!(square * 3 >= corner * 2 && square > 30, "stuff {stuff} at {fast}: {square} cells square on, {corner} with a corner");
        }
    }
}

/// What is between two places where a car touches says whether it touches one thing at both.
#[test]
fn two_posts_are_not_one_wall() {
    let meets = |walls: Vec<Run>, from: V, to: V, deep: f32| {
        let mut bodies = Bodies::new();
        bodies.ground.push(Edit::Runs(walls), false, None);
        super::super::vehicle::one_wall(from, to, [-1.0, 0.0, 0.0], deep, Origin::default(), &mut bodies.ground)
    };
    let of = |z: std::ops::Range<i32>| slab(FACE..FACE + 4, 0..12, LINE + z.start..LINE + z.end, BRICK);
    // At its face, short of it by less than a step, and in its second layer (its first is `deep` back).
    for (x, deep) in [(0.0, 0.0), (-0.2, -0.2), (0.4, 0.4), (1.6, 1.6)] {
        let at = |y: f32, z: f32| [FACE as f32 + x, 2400.0 + y, LINE as f32 + z];
        let (left, right) = (at(4.0, -8.0), at(7.0, 8.0));
        assert!(meets(of(-30..30), left, right, deep), "{x}: a wall");
        assert!(meets(of(-30..30), left, left, deep), "{x}: the same place twice");
        assert!(!meets([of(-9..-5), of(5..9)].concat(), left, right, deep), "{x}: two posts");
        assert!(!meets([of(-30..-1), of(0..30)].concat(), left, right, deep), "{x}: a gap of a cell");
        assert!(meets([of(-9..-5), of(5..9)].concat(), left, at(9.0, -6.0), deep), "{x}: two places on one post");
    }
}

/// Two piers struck at once by a car so light that neither takes enough to break stay whole. The same two with wall between
/// them are one thing, take both blows and break.
#[test]
fn a_pier_is_not_broken_by_what_another_took() {
    for speed in [38.0f32, 40.0, 42.0] {
        let [apart, joined] = [false, true].map(|between| {
            let walls = if between { slab(FACE..FACE + 4, 0..12, LINE - 9..LINE + 9, BRICK) } else { [slab(FACE..FACE + 4, 0..12, LINE - 9..LINE - 5, BRICK), slab(FACE..FACE + 4, 0..12, LINE + 5..LINE + 9, BRICK)].concat() };
            let mut bodies = Bodies::new();
            let (id, _) = stand(&mut bodies, "patrol", true);
            assert!(bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(LIGHT), com: None, moments: None }));
            bodies.ground.push(Edit::Runs(walls.clone()), false, None);
            let high = spot(&bodies, id)[1];
            let nose = { let b = the(&bodies, id); b.aabb().max[0] - b.pos[0] };
            assert!(bodies.set_pose(id, [FACE as f32 - 0.2 - nose, high, LINE as f32], [0.0, 0.0, 0.0, 1.0], [speed, 0.0, 0.0], [0.0; 3]));
            let (mut all, mut one) = (0.0f32, 0.0f32);
            for _ in 0..60 {
                bodies.out.clear();
                bodies.advance(STEP);
                // (It stands straight, with its middle between them.)
                let on = |side: f32| bodies.touches.iter().filter(|t| bodies.list.get(t.a).is_some_and(|b| b.id == id) && t.b == NONE && t.n[0] < -0.8 && t.ra[2] * side > 0.0).map(|t| t.pushed).sum::<f32>();
                let (a, b) = (on(1.0), on(-1.0));
                (all, one) = (all.max(a + b), one.max(a.max(b)));
            }
            (gone(&mut bodies, &walls), all, one)
        });
        eprintln!("at {speed}: piers {apart:?}, a wall {joined:?} (cells gone, the most pushed in a step, and on one side)");
        assert!(apart.2 < HARD && apart.1 > HARD, "at {speed}: neither pier takes enough by itself and both do, {apart:?}");
        assert_eq!(apart.0, 0, "at {speed}: a pier broke by what the other took, {apart:?}");
        assert!(joined.0 > 0, "at {speed}: one wall takes it all, {joined:?}");
    }
}
/// What such a car weighs (kg).
const LIGHT: f32 = 280.0;
