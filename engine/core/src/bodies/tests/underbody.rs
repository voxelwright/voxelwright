//! A whole car's weight where its maker says it is (ballast.rs, #1149).
use super::*;
use ballast::{KG_M2, MassSpec};
use living::tests::{flat_out, level, the};

/// The engine's fast car (`living::tests::fast_car`) with a floor pan: its bottom `floor` cells up, and solid there, as a
/// car's floor is (the fast car's own shell is open below its floor).
fn fast_car(bodies: &mut Bodies, low: [i32; 3], floor: usize) -> u32 {
    let size = [48usize, 16, 22];
    let mut cells = vec![0; size[0] * size[1] * size[2]];
    for y in floor..size[1] {
        for z in 0..size[2] {
            for x in 0..size[0] {
                if x == 0 || y == floor || z == 0 || x == size[0] - 1 || y == size[1] - 1 || z == size[2] - 1 {
                    cells[x + size[0] * (z + size[2] * y)] = kind(crate::kinds::STEEL, OWN);
                }
            }
        }
    }
    let id = bodies.spawn(cells, size, low, false);
    let mut numbers = vec![0.0, 0.88, 56.0, 666.7, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
    for (x, z, reach, front) in [(38.56, 2.7, 5.94, true), (38.56, 19.3, 5.94, true), (9.62, 2.7, 7.09, false), (9.62, 19.3, 7.09, false)] {
        numbers.extend([x, 3.88, z, reach, front as u32 as f32, 1.0]);
    }
    numbers.extend([1.0, 0.0]);
    assert!(bodies.motor(id, &numbers));
    id
}

/// A sedan's numbers for the engine's fast car (48 by 16 by 22 cells, its floor a cell up, its axles at x 9.6 and
/// 38.6): 1.5 t, 57% of it on the front axle, its middle of mass 0.5 m up, and moments of a car that size.
const SPEC: MassSpec = MassSpec { mass: Some(1500.0), com: Some([26.0, 5.0, 11.0]), moments: Some([550.0, 2600.0, 2400.0]), front: None };

/// Where a body's middle of mass is in the world, in cells.
fn com_at(bodies: &Bodies, id: u32) -> V {
    bodies.origin.world(the(bodies, id).pos).map(|v| v as f32)
}

#[test]
fn a_whole_car_weighs_what_its_maker_told_it_and_its_cells_stay_put() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fast_car(&mut bodies, low, 1);
    let plain = the(&bodies, id);
    let (plain_mass, plain_com) = (1.0 / plain.inv_mass, plain.com);
    let corner = sub(plain.pos, turn(plain.rot, plain.com));
    assert!(plain_com[1] > 7.0, "a shell weighed cell by cell carries its middle high: {plain_com:?}");
    bodies.out.clear();
    assert!(bodies.set_mass_spec(id, SPEC));
    // The page is told it was born again with its new middle (review of #1149: told nothing, it drew the car 0.25 m
    // into the road).
    let born: Vec<Vec<u32>> = living::tests::records(&bodies.out, BORN).into_iter().filter(|w| w[0] == id).collect();
    let told = born.last().expect("told as born again");
    let middle = [f32::from_bits(told[5]), f32::from_bits(told[6]), f32::from_bits(told[7])];
    assert!((0..3).all(|a| (middle[a] - SPEC.com.unwrap()[a]).abs() < 0.05), "told {middle:?}");
    let b = the(&bodies, id);
    assert!((1.0 / b.inv_mass - 1500.0).abs() < 1.0, "mass {} (its cells alone weigh {plain_mass})", 1.0 / b.inv_mass);
    for a in 0..3 {
        assert!((b.com[a] - SPEC.com.unwrap()[a]).abs() < 0.05, "middle {:?}", b.com);
    }
    // (`invert` takes a determinant under 1e-9 for none: a car's inverse inertia is scaled up first, and back after.)
    let inertia = invert(&b.inv_inertia.map(|r| r.map(|v| v * 1e4))).map(|r| r.map(|v| v * 1e4));
    for a in 0..3 {
        let want = SPEC.moments.unwrap()[a] * KG_M2;
        assert!((inertia[a][a] - want).abs() < want * 0.01, "moment {a}: {} against {want}", inertia[a][a]);
    }
    // Its cells are where they were: only its middle moved within them.
    let now = sub(b.pos, turn(b.rot, b.com));
    assert!((0..3).all(|a| (now[a] - corner[a]).abs() < 1e-3), "its cells moved: {corner:?} to {now:?}");
    // And it drives as one weighed by its cells does.
    let d = flat_out(&mut bodies, id, 3.0, false);
    let mut others = Bodies::new();
    let low = level(&mut others);
    let other = fast_car(&mut others, low, 1);
    let plain = flat_out(&mut others, other, 3.0, false);
    eprintln!("told its weight it went {:.1} m in 3 s, its lowest point {:.2} over the road; weighed by its cells {:.1} m, {:.2}", d.went / 10.0, d.lowest, plain.went / 10.0, plain.lowest);
    assert!(!d.broke && (d.went - plain.went).abs() < plain.went * 0.1, "it drives as it did: {:.1} m against {:.1} m", d.went / 10.0, plain.went / 10.0);
    // A cut car is not whole: it is not told again.
    assert!(bodies.set_mass_spec(id, SPEC));
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().carved = true;
    assert!(!bodies.set_mass_spec(id, SPEC));
}

/// Every car is told its weight as it is spawned (#2017). Nothing that is drawn changes by it, so its faces are not made
/// and sent to the page a second time.
#[test]
fn a_car_told_a_weight_alone_is_not_sent_to_the_page_again() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = fast_car(&mut bodies, low, 1);
    let com = the(&bodies, id).com;
    bodies.out.clear();
    assert!(bodies.set_mass_spec(id, MassSpec { mass: Some(1500.0), ..Default::default() }));
    let b = the(&bodies, id);
    assert!((1.0 / b.inv_mass - 1500.0).abs() < 1.0, "mass {}", 1.0 / b.inv_mass);
    assert!((0..3).all(|a| (b.com[a] - com[a]).abs() < 1e-3), "its middle stayed: {com:?} to {:?}", b.com);
    assert!(!living::tests::records(&bodies.out, BORN).iter().any(|w| w[0] == id), "told as born again for its weight alone");
}

/// What comes off a car told its weight is told it too (#2017): a bumper off a 1.7 t car weighed 4.8 t, and threw the cars
/// it landed on.
#[test]
fn what_a_wreck_leaves_weighs_what_the_car_did() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    assert!(bodies.set_mass_spec(id, MassSpec { mass: Some(1680.0), ..Default::default() }));
    let at = bodies.list.iter().position(|b| b.id == id).unwrap();
    let whole = bodies.list.remove(at);
    bodies.shatter(whole);
    let parts: Vec<f32> = bodies.list.iter().map(|b| 1.0 / b.inv_mass).collect();
    assert!(parts.len() >= 3, "a hulk and its panels: {parts:?}");
    let sum: f32 = parts.iter().sum();
    // Its glass is gone to dust and a panel's cells are copies of the hulk's, so the sum is near the car's and not it.
    assert!(sum > 800.0 && sum < 2200.0, "a 1,680 kg car left {sum:.0} kg: {parts:?}");
}

#[test]
fn a_cut_takes_the_weight_of_what_it_cut_and_the_middle_moves_with_it() {
    // The nose cut off a car whose weight is low and forward: the car loses more of its mass than of its cells, the
    // nose keeps that weight, and what is left of the car has its middle back and still low.
    let cut = |told: bool| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fast_car(&mut bodies, low, 1);
        if told {
            assert!(bodies.set_mass_spec(id, SPEC));
        }
        let b = the(&bodies, id);
        let (mass, count) = (1.0 / b.inv_mass, b.count);
        let at = bodies.origin.told(carve::local_to_world(b, [37.0, 8.0, 11.0]));
        let normal = turn(b.rot, [1.0, 0.0, 0.0]);
        let before = com_at(&bodies, id);
        assert!(bodies.carve_plane(id, at, normal, 2.0) > 0);
        let b = the(&bodies, id);
        assert!(b.live.as_ref().is_some_and(|l| l.carved), "the car lives on, cut");
        let nose = bodies.list.iter().filter(|o| o.id != id).max_by_key(|o| o.count).expect("the nose came off");
        let kept = (1.0 / b.inv_mass / mass, b.count as f32 / count as f32);
        let nose_share = 1.0 / nose.inv_mass / mass;
        let moved = sub(com_at(&bodies, id), before);
        (kept, nose_share, moved)
    };
    let (kept, nose, moved) = cut(true);
    let (plain_kept, plain_nose, plain_moved) = cut(false);
    eprintln!("told: kept {kept:?} of mass/cells, nose {nose:.3}, middle moved {moved:?}; plain: kept {plain_kept:?}, nose {plain_nose:.3}, moved {plain_moved:?}");
    assert!(kept.0 < kept.1 - 0.02, "a heavy nose cut off takes more of the mass than of the cells: {kept:?}");
    assert!((plain_kept.0 - plain_kept.1).abs() < 0.03, "a car weighed by its cells loses mass as it loses cells: {plain_kept:?}");
    assert!(nose > plain_nose + 0.02, "the nose keeps its weight: {nose:.3} against {plain_nose:.3}");
    assert!(moved[0] < -0.5, "the middle moves back, away from the cut: {moved:?}");
    assert!(moved[0] < plain_moved[0], "further than a car weighed by its cells: {moved:?} against {plain_moved:?}");
}
