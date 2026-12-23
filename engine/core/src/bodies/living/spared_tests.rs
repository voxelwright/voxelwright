//! What passes a living thing by (#2447, `Live::spared`): the car of somebody in passive mode.
use super::tests::{car, level, records, run, spot};
use super::*;

/// A car on the level and one coming at it from behind: how fast the struck one is thrown on, and what it broke of itself.
fn rammed(spared: bool) -> (f32, f32, usize) {
    let mut bodies = Bodies::new();
    let [x, y, z] = level(&mut bodies);
    let (still, coming) = (car(&mut bodies, [x + 90, y, z]), car(&mut bodies, [x, y, z]));
    run(&mut bodies, 1.0, still, [0.0; 3]);
    assert!(bodies.spare(still, if spared { Spared::Yes } else { Spared::No }));
    let at = spot(&bodies, still)[0];
    bodies.living(coming).unwrap().vel = [220.0, 0.0, 0.0];
    let out = run(&mut bodies, 0.7, coming, [0.0; 3]);
    let hits = records(&out, STRUCK).iter().filter(|r| r[0] == still || r[1] == still).count();
    (spot(&bodies, still)[0] - at, spot(&bodies, coming)[0], hits)
}

#[test]
fn a_spared_car_is_driven_through_and_any_other_is_run_into() {
    let (moved, _, hits) = rammed(false);
    assert!(moved > 5.0 && hits > 0, "a car run into is pushed on ({moved:.1} cells, {hits} blows)");
    let (moved, _, hits) = rammed(true);
    assert!(moved.abs() < 0.5 && hits == 0, "a spared one stands where it stood ({moved:.2} cells, {hits} blows)");
}

#[test]
fn a_blast_and_a_blade_pass_a_spared_car_by() {
    for spared in [false, true] {
        let mut bodies = Bodies::new();
        let [x, y, z] = level(&mut bodies);
        let id = car(&mut bodies, [x, y, z]);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        bodies.spare(id, if spared { Spared::Yes } else { Spared::No });
        let (at, cells) = (spot(&bodies, id), bodies.living(id).unwrap().count);
        bodies.shove([x + 20, y + 2, z - 12], 12);
        let hurt = bodies.living(id).unwrap().live.as_ref().unwrap().hurt;
        assert_eq!(hurt, !spared);
        assert_eq!(bodies.living(id).unwrap().vel.iter().any(|v| v.abs() > 3.0), !spared, "thrown by it");
        let cut = bodies.carve_capsule(id, [at[0] - 30.0, at[1], at[2]], [at[0] + 30.0, at[1], at[2]], 1.5);
        assert_eq!(cut > 0, !spared, "{cut} cells cut");
        if spared { assert_eq!(bodies.living(id).unwrap().count, cells) }
    }
}

#[test]
fn let_go_of_inside_another_car_it_comes_clear_before_it_meets_it() {
    let mut bodies = Bodies::new();
    let [x, y, z] = level(&mut bodies);
    let (one, two) = (car(&mut bodies, [x, y, z]), car(&mut bodies, [x + 20, y, z]));
    bodies.spare(one, Spared::Yes);
    run(&mut bodies, 0.5, one, [0.0; 3]);
    bodies.spare(one, Spared::Leaving);
    let at = spot(&bodies, two);
    run(&mut bodies, 0.5, one, [0.0; 3]);
    assert!((0..3).all(|k| (spot(&bodies, two)[k] - at[k]).abs() < 1.0), "nobody is thrown out of anybody");
    assert_eq!(bodies.living(one).unwrap().live.as_ref().unwrap().spared, Spared::Leaving);
    let away = spot(&bodies, one);
    bodies.place(one, [away[0] - 200.0, away[1], away[2]], [0.0, 0.0, 0.0, 1.0]);
    run(&mut bodies, 0.3, one, [0.0; 3]);
    assert_eq!(bodies.living(one).unwrap().live.as_ref().unwrap().spared, Spared::No, "clear of it, it is a car as any other");
}

/// Whoever is spared on foot is driven through; what falls and flies still meets them, and the rules say whose it was.
#[test]
fn a_spared_ghost_is_driven_through_and_still_struck_by_what_falls() {
    let mut bodies = Bodies::new();
    let [x, y, z] = level(&mut bodies);
    let ghost = bodies.ghost([4, 17, 3], [x + 70, y - 2, z + 8]);
    let id = car(&mut bodies, [x, y, z]);
    run(&mut bodies, 0.3, id, [0.0; 3]);
    bodies.spare(ghost, Spared::Yes);
    bodies.living(id).unwrap().vel = [220.0, 0.0, 0.0];
    let out = run(&mut bodies, 0.4, id, [0.0; 3]);
    assert!(records(&out, TOOK).is_empty() && !records(&out, STRUCK).iter().any(|r| r[0] == ghost || r[1] == ghost));
    let low = [x + 70, y + 30, z + 8];
    let cells = vec![crate::kinds::kind(crate::kinds::BRICK, crate::kinds::OWN); 4 * 4 * 4];
    let brick = Body::new(bodies.next, cells, [4, 4, 4], low).seat(bodies.origin);
    bodies.next += 1;
    bodies.list.push(brick);
    let out = run(&mut bodies, 1.0, id, [0.0; 3]);
    assert!(records(&out, STRUCK).iter().any(|r| r[0] == ghost || r[1] == ghost), "a falling block meets them");
}

/// Let go of, a ghost is met again: it lies as a sleeper always, and that is nothing to wait for.
#[test]
fn a_ghost_let_go_of_is_run_over_like_anyone() {
    let mut bodies = Bodies::new();
    let [x, y, z] = level(&mut bodies);
    let ghost = bodies.ghost([4, 17, 3], [x + 70, y - 2, z + 8]);
    let id = car(&mut bodies, [x, y, z]);
    bodies.spare(ghost, Spared::Yes);
    run(&mut bodies, 0.3, id, [0.0; 3]);
    bodies.spare(ghost, Spared::Leaving);
    run(&mut bodies, 0.1, id, [0.0; 3]);
    bodies.living(id).unwrap().vel = [220.0, 0.0, 0.0];
    let out = run(&mut bodies, 0.4, id, [0.0; 3]);
    assert!(!records(&out, TOOK).is_empty(), "the car pushes them");
}
