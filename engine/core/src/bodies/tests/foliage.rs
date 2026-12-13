//! Leaves give way (#1447): a car pushes through a hedge, a person walks through a bush and a brick falls through a
//! crown, each slowed by it, where the same shape in concrete, wood or brick stops them. Every leaf cell used to be a
//! wall and a floor as hard as concrete: a car stopped dead against a shrub and a person could stand on a canopy.
use super::*;
use crate::kinds::{CONCRETE, LEAVES, WOOD};

/// A block of one stuff across the level road (`living::tests::level`), from `x` for `thick` cells, 2 m high and 8 m
/// wide about the road's middle.
fn block_across(bodies: &mut Bodies, x: i32, thick: i32, stuff: u8) {
    let runs: Vec<Run> = (2400..2420).flat_map(|y| (4030..4110).map(move |z| Run { x0: x, x1: x + thick, y, z, kind: kind(stuff, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
}

fn speed(b: &Body) -> f32 {
    dot(b.vel, b.vel).sqrt()
}

#[test]
fn a_car_pushes_through_a_hedge_that_would_stop_it_as_concrete() {
    let mut open_road = 0.0;
    for stuff in [0, LEAVES, CONCRETE] {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        living::tests::run(&mut bodies, 1.0, id, [0.0; 3]);
        // A hedge 1.2 m thick, 6 m ahead of the car's nose, met at 36 km/h with the throttle off.
        let hedge = low[0] + 42 + 60;
        if stuff != 0 {
            block_across(&mut bodies, hedge, 12, stuff);
        }
        bodies.kick(id, [100.0, 0.0, 0.0]);
        // Its speed as its tail clears where the hedge's far side is (its middle 2.1 m past it), told nothing.
        let (clear, mut cleared, mut out) = ((hedge + 12 + 21) as f32, None, Vec::new());
        for _ in 0..150 {
            out.extend(living::tests::run(&mut bodies, 1.0 / 60.0, id, [0.0; 3]));
            if cleared.is_none() && living::tests::spot(&bodies, id)[0] > clear {
                cleared = Some(speed(living::tests::the(&bodies, id)));
            }
        }
        let b = living::tests::the(&bodies, id);
        let x = living::tests::spot(&bodies, id)[0];
        eprintln!("{stuff}: 100 cells/s, {cleared:?} as it cleared the hedge's far side, at x {x:.0} (hedge {hedge}..{}), wear {:.2}, struck {}", hedge + 12, b.wear, has_record(&out, STRUCK, id));
        if stuff == 0 {
            open_road = cleared.expect("on the open road it goes past");
        } else if stuff == LEAVES {
            let cleared = cleared.expect("the car is through the hedge");
            assert!(cleared > open_road * 0.6 && cleared < open_road * 0.97, "slowed by the hedge, not stopped: {cleared} against {open_road} on the open road");
            assert!(b.wear == 0.0 && !has_record(&out, BROKE, id) && !has_record(&out, STRUCK, id), "and not hurt by it: wear {}", b.wear);
            // Over 14 km/h it breaks through (`TEARS`): where its front went the hedge is gone, and beside it, it stands.
            let left = |bodies: &mut Bodies, z0: i32, z1: i32| (2403..2412).flat_map(|y| (hedge..hedge + 12).flat_map(move |x| (z0..z1).map(move |z| (x, y, z)))).filter(|&(x, y, z)| bodies.ground.solid(x, y, z)).count();
            let (gap, beside) = (left(&mut bodies, 4058, 4070), left(&mut bodies, 4090, 4102));
            eprintln!("  leaves left where it went {gap}, beside {beside}");
            assert!(gap * 2 < beside, "the car tore a gap: {gap} cells of leaves left where it went, {beside} beside it");
        } else {
            assert!(x < hedge as f32, "concrete stops it: its middle at {x}, the wall at {hedge}");
        }
    }
}

#[test]
fn a_person_walks_through_a_bush_and_is_stopped_by_wood() {
    let mut open_ground = 0.0;
    for stuff in [0, LEAVES, WOOD] {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::person(&mut bodies, low, 45.0);
        let walk = |bodies: &mut Bodies, seconds: f32| {
            for _ in 0..(seconds * 60.0) as usize {
                bodies.walk(id, 0.0, 1.0, 0.0, 0.0, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
        };
        living::tests::run(&mut bodies, 1.0, id, [0.0; 3]);
        let bush = living::tests::spot(&bodies, id)[0] as i32 + 30;
        if stuff != 0 {
            block_across(&mut bodies, bush, 8, stuff);
        }
        // Through a bush 0.8 m deep, walking: a second and a half of the walk is in it.
        walk(&mut bodies, 4.0);
        let x = living::tests::spot(&bodies, id)[0];
        let b = living::tests::the(&bodies, id);
        eprintln!("{stuff}: at x {x:.0} (bush {bush}..{}), tipped {:.1}", bush + 8, living::tests::tipped(b));
        if stuff == 0 {
            open_ground = x;
        } else if stuff == LEAVES {
            assert!(x > (bush + 8 + 10) as f32, "the person is through the bush: at {x}");
            assert!(x < open_ground - 3.0, "and it held them back: at {x}, {open_ground} with no bush");
            assert!(living::tests::tipped(b) < 10.0, "on their feet");
        } else {
            assert!(x < bush as f32, "wood stops them: at {x}, the wall at {bush}");
        }
    }
}

#[test]
fn a_brick_falls_through_a_crown_slowed_and_a_person_cannot_stand_on_one() {
    let mut bodies = Bodies::new();
    let _low = living::tests::level(&mut bodies);
    // A crown 3 m deep whose underside is 2 m over the road.
    let crown: Vec<Run> = (2420..2450).flat_map(|y| (4030..4090).map(move |z| Run { x0: 730, x1: 800, y, z, kind: kind(LEAVES, OWN) })).collect();
    bodies.ground.push(Edit::Runs(crown), false, None);
    // A loose brick lump, as a blast or a crush throws one: no motor, put back as cells where it comes to rest.
    let lump = Body::new(bodies.next, vec![kind(BRICK, OWN); 64], [4, 4, 4], [760, 2500, 4058]).seat(bodies.origin);
    let brick = lump.id;
    bodies.next += 1;
    bodies.list.push(lump);
    let person = living::tests::person(&mut bodies, [770, 2460, 4070], 45.0);
    let (mut lowest, mut out_at, mut person_lowest) = (f32::MAX, None, f32::MAX);
    for _ in 0..480 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if let Some(b) = bodies.list.iter().find(|b| b.id == brick) {
            let y = bodies.place_of(b)[1] as f32;
            lowest = lowest.min(y);
            if y < 2418.0 && out_at.is_none() {
                out_at = Some(speed(b));
            }
        }
        person_lowest = person_lowest.min(living::tests::spot(&bodies, person)[1]);
    }
    let landed = (2400..2410).any(|y| (754..770).any(|x| (4052..4066).any(|z| crate::kinds::material(bodies.ground.kind(x, y, z)) == BRICK)));
    eprintln!("brick lowest {lowest:.1}, out of the crown at {out_at:?} cells/s, laid on the road {landed}; person lowest {person_lowest:.1}");
    assert!(lowest < 2410.0, "the brick fell through the crown to the road: lowest {lowest}");
    assert!(landed && !bodies.list.iter().any(|b| b.id == brick), "and lies there as cells again, under the leaves");
    // Falling free it would leave the crown, 30 cells deep under 50 of air, at 127 cells/s.
    let out_at = out_at.expect("the brick came out under the crown");
    assert!(out_at < 100.0, "and the leaves slowed it: out at {out_at} cells/s");
    assert!(person_lowest < 2415.0, "no one stands on a crown: their middle came down to {person_lowest}");
}

/// A loose block that comes to rest inside a hedge is laid where it lies, in place of the leaves: it was put back only
/// where the world was air, so a block inside the leaves went from the world altogether.
#[test]
fn a_block_that_comes_to_rest_in_a_hedge_stays_there() {
    let mut bodies = Bodies::new();
    living::tests::level(&mut bodies);
    block_across(&mut bodies, 750, 24, LEAVES);
    let lump = Body::new(bodies.next, vec![kind(WOOD, OWN); 64], [4, 4, 4], [760, 2430, 4058]).seat(bodies.origin);
    let id = lump.id;
    bodies.next += 1;
    bodies.list.push(lump);
    for _ in 0..600 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if !bodies.list.iter().any(|b| b.id == id) {
            break;
        }
    }
    let wood = (2400..2420).flat_map(|y| (750..774).flat_map(move |x| (4050..4070).map(move |z| (x, y, z)))).filter(|&(x, y, z)| crate::kinds::material(bodies.ground.kind(x, y, z)) == WOOD).count();
    eprintln!("wood cells laid in the hedge: {wood}");
    assert!(!bodies.list.iter().any(|b| b.id == id), "the block came to rest");
    assert_eq!(wood, 64, "and every cell of it lies in the hedge, on the road");
}
