use super::*;

/// A body of `size` cells of `k`, its low corner at `low` in the world, asleep where it was made (#332, #334).
fn put_asleep(bodies: &mut Bodies, id: u32, size: [usize; 3], k: Kind, low: [i32; 3]) {
    let origin = bodies.origin;
    let mut b = Body::new(id, block(size, k), size, low).seat(origin);
    b.asleep = true;
    bodies.next = bodies.next.max(id + 1);
    bodies.list.push(b);
}

#[test]
fn fire_that_burns_through_a_body_splits_it_reweighs_it_and_tells_the_page() {
    // #332/#335: burnt-out cells were cleared in the core alone: no new mass or points, no wake, an empty body
    // never went, and the page drew it whole.
    let ground = city::ground(X, Z);
    let leaves = kind(crate::kinds::LEAVES, OWN);
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [9, 1, 1], leaves, [X, ground + 40, Z]);
    let inv_mass = bodies.list[0].inv_mass;
    bodies.fire.dynamic.push(crate::fire::BodyFire { body_id: 1, cells: vec![([4, 0, 0], 1)] });
    bodies.out.clear();
    bodies.step_dynamic_fire(crate::fire::TICK);
    assert_eq!(bodies.list.len(), 2, "burnt through, it is two");
    for b in &bodies.list {
        assert_eq!(b.count, 4);
        assert!(!b.asleep, "woken");
        assert!(b.inv_mass > inv_mass * 1.5, "weighed again: {} against {inv_mass}", b.inv_mass);
        assert!(has_record(&bodies.out, BORN, b.id), "told to the page");
    }

    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [1, 1, 1], leaves, [X, ground + 40, Z]);
    bodies.fire.dynamic.push(crate::fire::BodyFire { body_id: 1, cells: vec![([0, 0, 0], 1)] });
    bodies.out.clear();
    bodies.step_dynamic_fire(crate::fire::TICK);
    assert!(bodies.list.is_empty(), "burnt away, it is gone");
    assert!(has_record(&bodies.out, GONE, 1));
}

/// A block of wood 8 cells each way, 30 cells over the street, set alight in the middle.
fn wood_alight(bodies: &mut Bodies) -> usize {
    let ground = city::ground(X, Z);
    let runs: Vec<Run> = (0..8).flat_map(|y| (0..8).map(move |z| Run { x0: X, x1: X + 8, y: ground + 30 + y, z: Z + z, kind: kind(crate::kinds::WOOD, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    bodies.ignite([X + 4, ground + 34, Z + 4], 6, false)
}

#[test]
fn rain_puts_fire_out_a_turn_at_a_time_not_a_call_at_a_time() {
    // #334: rain quenched once per `advance` call: a fire went out at 120 Hz in a second that burnt on at 30 Hz,
    // and calls of no time at all put it out.
    let lit = |calls: usize, dt: f32| {
        let mut bodies = Bodies::new();
        let caught = wood_alight(&mut bodies);
        bodies.set_env(None, 1.0);
        for _ in 0..calls {
            bodies.advance(dt);
        }
        (caught, bodies.fire.alight.len())
    };
    let (caught, still) = lit(20, 0.0);
    assert!(caught > 100, "the wood caught: {caught}");
    assert_eq!(still, caught, "with no time passing, the rain puts nothing out");
    let ((_, slow), (_, fast)) = (lit(30, 1.0 / 30.0), lit(120, 1.0 / 120.0));
    assert!(slow > 20 && (slow as f32 - fast as f32).abs() <= 0.25 * slow as f32, "a second of rain at 30 and 120 frames a second: {slow} and {fast} burn on");
}

#[test]
fn a_burning_body_asleep_burns_on_and_is_counted() {
    // #334: `bodies_burning` counted the world's fire alone (the page then threw the body's flames away), and
    // `busy` nothing alight, so a body asleep and burning was never stepped again.
    let ground = city::ground(X, Z);
    let wood = kind(crate::kinds::WOOD, OWN);
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [4, 4, 4], wood, [X, ground + 40, Z]);
    assert_eq!(bodies.busy(), 0);
    assert!(bodies.fire.ignite_body(1, [0, 0, 0], wood));
    assert!(bodies.busy() > 0, "a body alight keeps the solver called");
    assert!(bodies.fire.burning() > 0, "and its fire is counted as burning");
    let mut flames = 0;
    for _ in 0..300 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        flames = flames.max(bodies.fire.dynamic_cell_count());
    }
    assert!(flames > 1, "it burns on, asleep: {flames} cells alight at most");
}

/// What stood on a cell that burnt to nothing comes down, a speck and a block of it alike, and what still stands is left (#3198).
#[test]
fn what_stood_on_what_burnt_to_nothing_comes_down() {
    for tier in [Tier::Desktop, Tier::Phone] {
        let (ground, over) = (city::ground(X, Z), city::ground(X + 40, Z));
        let clay = kind(crate::kinds::ROOFING, OWN);
        let mut b = Bodies::new();
        b.set_budget(tier, 64, 128, 12_000);
        // A post with a block on it, and beside it a stub with three cells on that.
        let foot = ground + 60;
        let mut runs: Vec<Run> = (ground..foot + 8).map(|y| Run { x0: X, x1: X + 2, y, z: Z, kind: clay }).collect();
        runs.extend((0..100).map(|i| Run { x0: X - 4, x1: X + 6, y: foot + 8 + i / 10, z: Z - 4 + i % 10, kind: clay }));
        runs.extend((over..foot + 4).map(|y| Run { x0: X + 40, x1: X + 41, y, z: Z, kind: clay }));
        runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        b.ground.push(Edit::Runs(runs), false, None);
        let solid = |b: &mut Bodies, c: [i32; 3]| b.ground.kind_no_alloc(c[0], c[1], c[2]) != 0;
        let (block, speck) = ([X, foot + 12, Z], [X + 40, foot + 3, Z]);
        assert!(solid(&mut b, block) && solid(&mut b, speck));
        let gone = [[X, foot, Z], [X + 1, foot, Z], [X + 40, foot, Z]];
        b.change_burnout(gone.iter().map(|&[x, y, z]| Run { x0: x, x1: x + 1, y, z, kind: 0 }).collect());
        for c in gone { b.fire.undercut.burnt(c, tier); }
        assert!(b.busy() > 0, "there is something to ask about");
        let mut fell = 0;
        for _ in 0..60 * 20 {
            if b.busy() == 0 { break; }
            b.out.clear();
            b.advance(1.0 / 60.0);
            fell = fell.max(b.list.len());
        }
        assert_eq!(b.busy(), 0, "{tier:?}: it is done asking");
        assert!(fell > 0, "{tier:?}: the block falls as a body");
        assert!(!solid(&mut b, block) && !solid(&mut b, speck), "{tier:?}: neither hangs");
        let gaps: Vec<i32> = (over + 1..foot).filter(|&y| !solid(&mut b, [X + 40, y, Z])).collect();
        assert!(gaps.is_empty(), "{tier:?}: the stub from {over} to {foot} stands, but for {gaps:?}");
    }
}

#[test]
fn a_wall_a_beam_warmed_cools_while_nothing_else_moves() {
    // #334: `busy` left out what a beam heated, so once nothing moved it was never cooled, and a tap minutes later
    // melted a half-melted wall at once.
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    let runs: Vec<Run> = (0..6).flat_map(|y| (0..6).map(move |z| Run { x0: X + 20, x1: X + 22, y: ground + 30 + y, z: Z + z, kind: kind(BRICK, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    bodies.beams_fire([X as f32, (ground + 33) as f32, (Z + 3) as f32], [1.0, 0.0, 0.0], 150.0, 0.1);
    assert!(!bodies.beams.thermal.is_empty(), "the wall was warmed");
    assert!(bodies.busy() > 0, "and the solver is called while it cools");
    let mut t = 0.0;
    while bodies.busy() > 0 && t < 60.0 {
        bodies.advance(1.0 / 30.0);
        t += 1.0 / 30.0;
    }
    assert!(bodies.beams.thermal.is_empty(), "it cooled in {t:.0} s");
}

#[test]
fn a_beam_held_on_a_crate_bores_through_it_at_any_frame_rate() {
    // #334: a body was melted only by one frame's share of the beam, which never reached what melts a cell. And
    // once the first cell it met had gone, the beam still met the body's box there, heated the empty cell and cut
    // nothing more: a crate lost one cell and kept the rest.
    let ground = city::ground(X, Z);
    for hz in [30.0f32, 60.0, 120.0] {
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [4, 4, 4], kind(BRICK, OWN), [X, ground + 40, Z]);
        // Aimed at the middle of the row of cells y 1, z 1.
        let (y, z) = (ground + 41, Z + 1);
        let from = [(X - 20) as f32, y as f32 + 0.5, z as f32 + 0.5];
        let row = |b: &Bodies| (X..X + 4).filter(|&x| b.list.iter().any(|b| b.solid([x - b.born[0], y - b.born[1], z - b.born[2]]))).count();
        let mut t = 0.0;
        while row(&bodies) > 0 && t < 30.0 {
            bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, 1.0 / hz);
            bodies.beams.cool(1.0 / hz);
            t += 1.0 / hz;
        }
        assert_eq!(row(&bodies), 0, "at {hz} Hz, 30 s of the beam left {} of the row's 4 cells", row(&bodies));
        let left: usize = bodies.list.iter().map(|b| b.count).sum();
        assert!(left >= 64 - 4 - 8, "at {hz} Hz it bored a hole, not a trench: {left} cells left");
    }
}

#[test]
fn a_beam_passes_through_a_bored_crate_and_melts_the_wall_behind_it() {
    // #356: once a laser has bored a 1-cell tunnel through a body, the body's OBB still ended the ray at its
    // outer face with a glow in empty air, leaving a wall behind the tunnel untouched.
    let ground = city::ground(X, Z);
    let brick = kind(BRICK, OWN);
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [4, 4, 4], brick, [X, ground + 40, Z]);
    // Bore a 1-cell tunnel along row y = 1, z = 1 through the 4x4x4 crate without shrinking its box.
    {
        let b = &mut bodies.list[0];
        for cx in 0..4 {
            let idx = b.at(cx, 1, 1);
            b.cells[idx] = 0;
            b.count -= 1;
        }
    }
    // Brick wall 6 cells behind the crate (crate spans X..X+4, wall starts at X+10).
    let (y, z) = (ground + 41, Z + 1);
    let wall_runs: Vec<Run> = (-2..=2)
        .flat_map(|dy| (-2..=2).map(move |dz| Run { x0: X + 10, x1: X + 12, y: y + dy, z: z + dz, kind: brick }))
        .collect();
    bodies.ground.push(Edit::Runs(wall_runs), false, None);

    let from = [(X - 20) as f32, y as f32 + 0.5, z as f32 + 0.5];
    let dt = 1.0 / 60.0;
    bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, dt);
    let end_x = bodies.last_beam.segments.iter().map(|s| s.end[0]).fold(f32::MIN, f32::max);
    assert!(
        end_x >= (X + 10) as f32 - 0.1,
        "beam must pass through the crate's tunnel to the wall at x={}, stopped at x={end_x:.2}",
        X + 10
    );
    assert!(
        !bodies.last_beam.glows.iter().any(|g| (g.pos[0] - X as f32).abs() < 0.5),
        "must not emit a glow in empty air at the crate's tunnel mouth"
    );

    // Hold for 4 s total (240 steps at 60 Hz) as in #356's probe: the wall cell behind the tunnel must melt.
    for _ in 1..240 {
        bodies.beams.cool(dt);
        bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, dt);
    }
    assert_eq!(
        bodies.ground.kind(X + 10, y, z),
        0,
        "4 s of beam through the bored crate must melt the wall cell at x={} behind it",
        X + 10
    );
    assert_eq!(bodies.list[0].count, 60, "tunnel cells remain clear and the crate's remaining 60 cells stay intact");
}

#[test]
fn a_beam_through_a_cavity_stops_at_a_solid_cell_inside_the_box() {
    // #356: a beam entering a carved cavity must stop at the first solid cell inside the body (not at the
    // outer OBB face, and not passing through to a wall behind it) until it bores all the way through.
    let ground = city::ground(X, Z);
    let brick = kind(BRICK, OWN);
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [4, 4, 4], brick, [X, ground + 40, Z]);
    // Carve only the front two cells of row y = 1, z = 1; cells x = 2, 3 remain solid.
    {
        let b = &mut bodies.list[0];
        for cx in 0..2 {
            let idx = b.at(cx, 1, 1);
            b.cells[idx] = 0;
            b.count -= 1;
        }
    }
    let (y, z) = (ground + 41, Z + 1);
    let wall_runs: Vec<Run> = (-2..=2)
        .flat_map(|dy| (-2..=2).map(move |dz| Run { x0: X + 10, x1: X + 12, y: y + dy, z: z + dz, kind: brick }))
        .collect();
    bodies.ground.push(Edit::Runs(wall_runs), false, None);

    let from = [(X - 20) as f32, y as f32 + 0.5, z as f32 + 0.5];
    let dt = 1.0 / 60.0;
    bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, dt);

    let end_x = bodies.last_beam.segments.iter().map(|s| s.end[0]).fold(f32::MIN, f32::max);
    assert!(
        (end_x - (X + 2) as f32).abs() < 0.1,
        "beam must stop at solid cell x={} inside the cavity, got x={end_x:.2}",
        X + 2
    );
    assert!(
        bodies.last_beam.glows.iter().any(|g| (g.pos[0] - (X + 2) as f32).abs() < 0.5),
        "glow must sit on the solid cell inside the cavity, not at the empty box face"
    );
    assert!(bodies.beams.thermal.is_empty(), "wall behind the solid cell must stay cold");
    assert!(
        bodies.beams.targets.keys().any(|(id, c)| *id == 1 && *c == [X + 2, y, z]),
        "solid cell [2, 1, 1] inside the box must receive heat"
    );

    // Continue firing for 4 s: the remaining two solid cells bore through and then the wall behind melts.
    for _ in 1..240 {
        bodies.beams.cool(dt);
        bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, dt);
    }
    assert_eq!(
        bodies.ground.kind(X + 10, y, z),
        0,
        "once the last solid cells bore through, the beam must reach and melt the wall behind"
    );
}

#[test]
fn a_beam_held_on_a_limb_cuts_it_off_at_any_frame_rate() {
    // #334: a limb was cut only by one frame's share of the beam, never enough.
    use crate::ragdoll::BoneId;
    let ground = city::ground(X, Z);
    for hz in [30.0f32, 60.0, 120.0] {
        let mut bodies = Bodies::new();
        let id = bodies.ragdoll_spawn([X as f32, (ground + 1) as f32, Z as f32], 0.0);
        let r = &bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll;
        let mid = |b: BoneId| {
            let (a, e) = r.bones[b.index()].capsule_endpoints();
            [(a[0] + e[0]) * 0.5, (a[1] + e[1]) * 0.5, (a[2] + e[2]) * 0.5]
        };
        let (arm, chest) = (mid(BoneId::ForearmL), mid(BoneId::Chest));
        let side = unit([arm[0] - chest[0], 0.0, arm[2] - chest[2]]);
        let from = bodies.origin.told(add(arm, scale(side, 20.0)));
        let dir = scale(side, -1.0);
        let mut t = 0.0;
        let cut = |b: &Bodies| b.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll.is_missing(BoneId::ForearmL);
        while !cut(&bodies) && t < 5.0 {
            bodies.beams_fire(from, dir, 150.0, 1.0 / hz);
            bodies.beams.cool(1.0 / hz);
            t += 1.0 / hz;
        }
        assert!(cut(&bodies), "at {hz} Hz, 5 s of the beam did not take the forearm off");
    }
}

#[test]
fn a_burning_crate_that_comes_to_rest_burns_on() {
    // #334: `rest` laid a body's cells in the world and dropped its fire.
    let low = living::tests::level(&mut Bodies::new());
    let mut bodies = Bodies::new();
    living::tests::level(&mut bodies);
    let wood = kind(crate::kinds::WOOD, OWN);
    let origin = bodies.origin;
    bodies.list.push(Body::new(1, block([6, 6, 6], wood), [6, 6, 6], [low[0], low[1] + 3, low[2]]).seat(origin));
    bodies.next = 2;
    for c in [[2, 2, 2], [3, 3, 3], [0, 0, 0]] {
        assert!(bodies.fire.ignite_body(1, c, wood));
    }
    let mut t = 0.0;
    while !bodies.list.is_empty() && t < 20.0 {
        bodies.advance(1.0 / 60.0);
        t += 1.0 / 60.0;
    }
    assert!(bodies.list.is_empty(), "the crate came to rest in {t:.1} s");
    assert!(bodies.fire.burning() > 0 && !bodies.fire.alight.is_empty(), "and burns on where it lies");
}

#[test]
fn a_beam_of_no_time_burns_nothing_and_wakes_nobody() {
    // #334: a beam fired for no time still told its burns, and a burn struck the limb it met: a ragdoll at rest
    // was woken into a hit reaction, and its clock since it was struck set back.
    use crate::ragdoll::{BoneId, RagdollMode};
    let (x, z) = (X + 20, Z + 40);
    let g = city::ground(x, z);
    let mut bodies = Bodies::new();
    let id = bodies.ragdoll_spawn([x as f32, (g + 1) as f32, z as f32], 0.0);
    for _ in 0..(8 * 60) {
        bodies.advance(1.0 / 60.0);
    }
    let r = bodies.ragdolls.iter().find(|r| r.id == id).unwrap();
    assert!(r.resting(), "it came to rest");
    let (since, mode) = (r.since_struck, r.ragdoll.mode);
    let (a, e) = r.ragdoll.bones[BoneId::Chest.index()].capsule_endpoints();
    let chest = bodies.origin.told([(a[0] + e[0]) * 0.5, (a[1] + e[1]) * 0.5, (a[2] + e[2]) * 0.5]);
    let from = [chest[0] - 20.0, chest[1], chest[2]];
    let segs = bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, 0.0);
    assert!(segs > 0, "the beam is still drawn");
    let r = bodies.ragdolls.iter().find(|r| r.id == id).unwrap();
    assert!(r.resting(), "it rests on");
    assert_eq!(r.since_struck, since, "it was not struck");
    assert_eq!(r.ragdoll.mode, mode);
    assert_ne!(r.ragdoll.mode, RagdollMode::HitReaction);
    assert!(bodies.beams.targets.is_empty(), "nothing was heated");
}

#[test]
fn a_beam_passes_through_a_person_unharmed() {
    // #332: a laser cut the player's own body box. (`carve_body` turns a person away too: what is asked here is
    // that the beam does not meet them at all.)
    let ground = city::ground(X, Z);
    let wood = kind(crate::kinds::WOOD, OWN);
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [2, 4, 2], wood, [X, ground + 40, Z]);
    let mut live = living::Live::new();
    live.figure = true;
    bodies.list[0].live = Some(Box::new(live));
    let from = [(X - 20) as f32, (ground + 41) as f32 + 0.5, Z as f32 + 0.5];
    for _ in 0..120 {
        bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, 1.0 / 60.0);
    }
    assert!(bodies.fire.body_fire(1).is_none(), "the person is not set alight");
    assert!(!bodies.beams.targets.keys().any(|(id, _)| *id == 1), "nor heated");
    let far = bodies.last_beam.segments.iter().map(|s| s.end[0]).fold(f32::MIN, f32::max);
    assert!(far > (X + 2) as f32 + 1.0, "the beam goes on past them: it ends at x {far}");
}

#[test]
fn a_living_body_carved_away_is_told_as_broken() {
    // #332: a living body carved to nothing was told as `GONE` (cells again, where it lay), which neither the
    // page's living nor the world's record reads: its rider and its record stayed.
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    bodies.out.clear();
    let at = bodies.origin.told(bodies.list.iter().find(|b| b.id == id).unwrap().pos);
    assert!(bodies.carve_sphere(id, at, 200.0) > 0);
    assert!(!bodies.list.iter().any(|b| b.id == id), "nothing is left of it");
    assert!(has_record(&bodies.out, BROKE, id), "told as broken");
    assert!(!has_record(&bodies.out, GONE, id), "not as cells lying somewhere");
}
#[test]
fn charring_a_body_keeps_its_joints_where_they_were() {
    // #332: a char-only fire turn weighed the body again, which moved its middle, and left its joints' anchors
    // counted from the old middle: a rope's end crept along the body, and the pairs were not asked again.
    let ground = city::ground(X, Z);
    let wood = kind(crate::kinds::WOOD, OWN);
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [8, 2, 2], wood, [X, ground + 40, Z]);
    // A cell at the far end that chars (to rock, which is heavier) rather than burning away.
    let c = (0..2usize)
        .flat_map(|y| (0..2usize).map(move |z| [7usize, y, z]))
        .find(|c| hash3(c[0] as i32, c[1] as i32, c[2] as i32, 1u32.wrapping_mul(37).wrapping_add(33)) % 5 < 2)
        .expect("a cell that chars");
    let end = {
        let b = &bodies.list[0];
        add(b.pos, turn(b.rot, sub([0.5, 1.0, 1.0], b.com)))
    };
    let top = add(end, [0.0, 10.0, 0.0]);
    let (end_w, top_w) = (bodies.origin.told(end), bodies.origin.told(top));
    let rope = bodies.add_rope(1, 0, end_w, top_w, 10.0, 0.0);
    assert!(rope > 0);
    let anchor = |b: &Bodies| {
        let j = b.joints.get(rope).unwrap();
        let body = b.list.iter().find(|x| x.id == 1).unwrap();
        add(body.pos, turn(body.rot, j.local_a))
    };
    let before = anchor(&bodies);
    let com0 = bodies.list[0].com;
    bodies.fire.dynamic.push(crate::fire::BodyFire { body_id: 1, cells: vec![(c, 1)] });
    bodies.broadphase_stale = false;
    bodies.step_dynamic_fire(crate::fire::TICK);
    let b = &bodies.list[0];
    assert_eq!(b.count, 32, "charred, not burnt away");
    assert!(dot(sub(b.com, com0), sub(b.com, com0)) > 1e-4, "its middle moved: {:?} to {:?}", com0, b.com);
    let after = anchor(&bodies);
    let drift = dot(sub(after, before), sub(after, before)).sqrt();
    assert!(drift < 1e-3, "the rope's end stays on the same cell: it moved {drift} cells");
    assert!(bodies.broadphase_stale, "and the pairs are asked again");
}

#[test]
fn an_askew_burning_body_that_pours_keeps_its_fire_where_its_cells_land() {
    // #334: `keep_burning_at_rest` set alight the world's cells where the burning cells were, but a body of
    // masonry come to rest askew pours (`pour`, `heap`): its cells land elsewhere, and the fire lit air.
    let low = living::tests::level(&mut Bodies::new());
    let mut bodies = Bodies::new();
    living::tests::level(&mut bodies);
    let (brick, wood) = (kind(BRICK, OWN), kind(crate::kinds::WOOD, OWN));
    let size = [6usize, 6, 6];
    let mut cells = block(size, brick);
    // A patch of wood on its top.
    for (x, z) in [(2, 2), (3, 2), (2, 3), (3, 3)] {
        cells[x + size[0] * (z + size[2] * 5)] = wood;
    }
    let origin = bodies.origin;
    let mut body = Body::new(1, cells, size, [low[0], low[1] + 8, low[2]]).seat(origin);
    body.rot = [0.0, 0.0, (35f32.to_radians() * 0.5).sin(), (35f32.to_radians() * 0.5).cos()];
    for (x, z) in [(2, 2), (3, 2), (2, 3), (3, 3)] {
        assert!(bodies.fire.ignite_body(1, [x, 5, z], wood));
    }
    bodies.rest(body);
    bodies.burn(crate::fire::TICK);
    let lit = bodies.fire.alight.len();
    assert!(lit >= 3, "of 4 burning cells, {lit} burn on where they lie");
    let lit: Vec<[i32; 3]> = bodies.fire.alight.keys().copied().collect();
    for c in lit {
        assert!(bodies.ground.fuel(c[0], c[1], c[2]), "the fire at {c:?} is on a cell that burns");
    }
}

/// Every record of a tag in the words told, each its words after the tag and length.
fn told_records(out: &[u32], tag: u32) -> Vec<Vec<u32>> {
    let (mut all, mut i) = (Vec::new(), 0);
    while i + 1 < out.len() {
        let n = out[i + 1] as usize;
        if out[i] == tag { all.push(out[i + 2..i + 2 + n].to_vec()); }
        i += 2 + n;
    }
    all
}

#[test]
fn a_person_set_alight_is_no_fuel_and_the_fire_ends() {
    // #332 review: a figure is a box of wood cells that nobody draws. Alight, its cells burnt out but were never
    // carved away (a person is not cut as cells are), so its burning cells lit each other again for ever, and lit
    // the ground beside it every turn.
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let wood = kind(crate::kinds::WOOD, OWN);
    let id = bodies.figure(living::tests::PERSON, low);
    let crate_id = bodies.next;
    put_asleep(&mut bodies, crate_id, [2, 2, 2], wood, [low[0] + 4, low[1], low[2]]);
    bodies.list.iter_mut().for_each(|b| b.asleep = true);
    for c in [[1, 1, 1], [1, 5, 1], [2, 10, 1]] {
        bodies.fire.ignite_body(id, c, wood);
    }
    for c in [[0, 0, 0], [1, 1, 1]] {
        assert!(bodies.fire.ignite_body(crate_id, c, wood));
    }
    for _ in 0..1200 {
        bodies.step_dynamic_fire(crate::fire::TICK);
    }
    assert!(bodies.fire.body_fire(id).is_none(), "the person does not burn: {:?}", bodies.fire.body_fire(id).map(|f| f.cells.len()));
    assert_eq!(bodies.fire.dynamic_cell_count(), 0, "and the crate's fire has burnt out");
    let fig = bodies.list.iter().find(|b| b.id == id).expect("the person is still there");
    assert_eq!(fig.count, 4 * 14 * 3, "whole");
}

#[test]
fn fire_resting_in_one_call_stays_with_its_own_body() {
    // #334 review: the fire waiting to be lit where bodies came to rest was one list for every body. A lump of
    // masonry poured after a burning crate of wood in the same call moved the crate's fire with its own rubble,
    // which does not burn: the wood lay there whole and unlit.
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let (brick, wood) = (kind(BRICK, OWN), kind(crate::kinds::WOOD, OWN));
    let at = [low[0], 2400, low[2]];
    let origin = bodies.origin;
    let w = Body::new(1, block([2, 2, 2], wood), [2, 2, 2], at).seat(origin);
    for y in 0..2 { for z in 0..2 { for x in 0..2 { assert!(bodies.fire.ignite_body(1, [x, y, z], wood)); } } }
    // The lump's middle on the crate's, askew.
    let mut m = Body::new(2, block([4, 4, 4], brick), [4, 4, 4], [at[0] - 1, at[1] - 1, at[2] - 1]).seat(origin);
    m.rot = [0.0, 0.0, (35f32.to_radians() * 0.5).sin(), (35f32.to_radians() * 0.5).cos()];
    bodies.next = 3;
    bodies.rest(w);
    bodies.rest(m);
    bodies.burn(crate::fire::TICK);
    let lit: Vec<[i32; 3]> = bodies.fire.alight.keys().copied().collect();
    assert!(lit.len() >= 6, "of the crate's 8 burning cells, {} burn on where it lies", lit.len());
    for c in lit {
        assert!(bodies.ground.fuel(c[0], c[1], c[2]), "the fire at {c:?} is on a cell that burns");
    }
}

#[test]
fn a_passing_body_leaves_no_fire_where_it_stops() {
    // #334 review: `rest` took a passing body's fire before it let the body go as dust, and lit where it was.
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let wood = kind(crate::kinds::WOOD, OWN);
    let mut b = Body::new(1, block([2, 2, 1], wood), [2, 2, 1], [low[0], 2400, low[2]]).seat(bodies.origin);
    b.passing = true;
    bodies.next = 2;
    for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
        assert!(bodies.fire.ignite_body(1, [x, y, 0], wood));
    }
    bodies.rest(b);
    assert!(bodies.fire.settled.is_empty(), "no fire waits where it stopped: {:?}", bodies.fire.settled);
    assert_eq!(bodies.fire.burning(), 0);
}

#[test]
fn a_cleave_never_retires_what_it_has_just_cut() {
    // #332 review: the Cleave cut each body it crossed on its own, and each cut spared only its own pieces: past
    // the budget, the second body's cut retired the first body, cut and told as born a moment before.
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    bodies.max_bodies = 3;
    let size = [8, 12, 8];
    let wood = kind(WOOD, OWN);
    bodies.list.push(Body::new(1, block(size, wood), size, [X, ground + 300, Z]).seat(bodies.origin));
    bodies.list.push(Body::new(2, block(size, wood), size, [X + 10, ground + 300, Z]).seat(bodies.origin));
    bodies.next = 3;
    let eye = [(X - 30) as f32, (ground + 306) as f32, (Z + 4) as f32];
    let (c, s) = (0.2f32.cos(), 0.2f32.sin());
    bodies.out.clear();
    bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [c, 0.0, s], [s, 0.0, -c], 0.4, 60.0, [0.0; 3]);
    let born: Vec<u32> = told_records(&bodies.out, BORN).iter().map(|r| r[0]).collect();
    let gone: Vec<u32> = told_records(&bodies.out, GONE).iter().map(|r| r[0]).collect();
    assert!(born.contains(&1) && born.contains(&2), "both are cut: born {born:?}");
    assert!(gone.iter().all(|g| !born.contains(g)), "nothing it cut is retired: born {born:?}, gone {gone:?}");
    assert!(born.iter().all(|b| bodies.list.iter().any(|x| x.id == *b)), "everything told as born is there");
}

#[test]
fn a_phone_never_retires_a_piece_made_in_the_same_call() {
    // #332 third review: `take` sorted pieces largest first and, past the phone's cap, each later one retired the
    // oldest debris: the largest piece it had just made and told as born. It is spared; the smallest goes as dust.
    let ground = city::ground(X, Z);
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Phone, 16, 2, 1_200);
    let brick = kind(BRICK, OWN);
    let y = ground + 200;
    let mut runs = Vec::new();
    for (x0, side) in [(X, 10), (X + 20, 8), (X + 40, 6)] {
        for dy in 0..side { for z in Z..Z + side { runs.push(Run { x0, x1: x0 + side, y: y + dy, z, kind: brick }); } }
    }
    bodies.change(runs);
    bodies.out.clear();
    let made = bodies.cleave_box([X - 4, y - 4, Z - 4], [64, 20, 20], f32::NAN);
    let born: Vec<u32> = told_records(&bodies.out, BORN).iter().map(|r| r[0]).collect();
    let gone: Vec<u32> = told_records(&bodies.out, GONE).iter().map(|r| r[0]).collect();
    assert_eq!(made, 2, "two bodies, the phone's cap: born {born:?}, gone {gone:?}");
    assert!(gone.iter().all(|g| !born.contains(g)), "nothing made in the call is retired: born {born:?}, gone {gone:?}");
    assert!(born.iter().all(|b| bodies.list.iter().any(|x| x.id == *b)), "everything told as born is there: born {born:?}");
    let counts: Vec<usize> = bodies.list.iter().map(|b| b.count).collect();
    assert!(counts.contains(&1000) && counts.contains(&512), "the two largest are kept: {counts:?}");
    assert!(told_records(&bodies.out, DUST).iter().any(|r| r[4] == 216), "the smallest comes down as dust");
}

#[test]
fn flames_go_when_the_last_burning_cells_of_bodies_go() {
    // #332 third review: once no body cell burnt and none of the world's, `step_dynamic_fire` returned before
    // clearing the flames, and `burn` told the last ones every call, which `world.ts` kept to light on a swap.
    let ground = city::ground(X, Z);
    let wood = kind(crate::kinds::WOOD, OWN);
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [4, 2, 2], wood, [X, ground + 40, Z]);
    put_asleep(&mut bodies, 2, [2, 2, 2], wood, [X + 20, ground + 40, Z]);
    assert!(bodies.fire.ignite_body(1, [3, 0, 0], wood));
    bodies.step_dynamic_fire(crate::fire::TICK);
    bodies.burn(crate::fire::TICK);
    assert!(!bodies.fire.dynamic_flames.is_empty(), "it burns");
    assert!(told_records(&bodies.out, FIRE).iter().any(|r| r[0] > 0), "and where is told");
    // The burning cells go (carved off), and the other body is still there.
    bodies.fire.dynamic.clear();
    let (mut fires, mut told) = (Vec::new(), 0);
    for _ in 0..10 {
        bodies.out.clear();
        bodies.step_dynamic_fire(crate::fire::TICK);
        bodies.burn(crate::fire::TICK);
        let all = told_records(&bodies.out, FIRE);
        told += all.iter().filter(|r| r == &&vec![0]).count();
        fires.extend(all.into_iter().filter(|r| r[0] > 0));
    }
    assert!(bodies.fire.dynamic_flames.is_empty(), "no flames are left: {:?}", bodies.fire.dynamic_flames);
    assert!(fires.is_empty(), "no fire is told where nothing burns: {} records", fires.len());
    assert_eq!(told, 1, "that none burns is told once, for whoever kept the last flames told");

    // A fire that burns out by itself, another body beside it: its end is told once too.
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [1, 1, 1], wood, [X, ground + 40, Z]);
    put_asleep(&mut bodies, 2, [2, 2, 2], wood, [X + 20, ground + 40, Z]);
    assert!(bodies.fire.ignite_body(1, [0, 0, 0], wood));
    let (mut last, mut empties) = (None, 0);
    for _ in 0..2400 {
        bodies.out.clear();
        bodies.step_dynamic_fire(crate::fire::TICK);
        bodies.burn(crate::fire::TICK);
        for r in told_records(&bodies.out, FIRE) { if r[0] == 0 { empties += 1 } last = Some(r[0]); }
        if bodies.fire.burning() == 0 && last == Some(0) { break; }
    }
    assert_eq!(bodies.fire.burning(), 0, "it burnt out");
    assert_eq!(last, Some(0), "and the last fire told is none");
    assert_eq!(empties, 1, "told once");
}

#[test]
fn rubble_with_nothing_laid_lights_no_fire() {
    // #332 third review: an askew masonry body that `sitting` let go of whole (every chunk of it falls on) heaped
    // nothing, and `rest` laid its fire where it stopped all the same: on whatever burns there.
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let (brick, wood) = (kind(BRICK, OWN), kind(crate::kinds::WOOD, OWN));
    let mut cells = block([9, 9, 9], brick);
    for x in 0..9 { cells[x] = wood; cells[x + 9] = wood; }
    let mut b = Body::new(1, cells, [9, 9, 9], [low[0], 2600, low[2]]).seat(bodies.origin);
    b.rot = [0.0, 0.0, (35f32.to_radians() * 0.5).sin(), (35f32.to_radians() * 0.5).cos()];
    bodies.next = 2;
    for x in 0..9 { assert!(bodies.fire.ignite_body(1, [x, 0, 0], wood)); }
    bodies.rest(b);
    let laid: Vec<[i32; 3]> = bodies.fire.settled.clone();
    assert!(laid.iter().all(|c| bodies.ground.fuel(c[0], c[1], c[2])), "fire waits only on what was laid and burns: {laid:?}");
    assert!(laid.iter().all(|c| bodies.ground.solid(c[0], c[1], c[2])), "and only where something was laid: {laid:?}");
    bodies.burn(crate::fire::TICK);
    for c in bodies.fire.alight.keys() {
        assert!(bodies.ground.solid(c[0], c[1], c[2]), "the fire at {c:?} is on a cell");
    }
}

#[test]
fn a_burning_body_is_told_born_at_most_once_a_second() {
    // #332 review: every fire turn that burnt a cell out of a body, or charred one, told it as born again with all
    // its faces, up to ten times a second; a shared world keeps every one of those in its file.
    let ground = city::ground(X, Z);
    let wood = kind(crate::kinds::WOOD, OWN);
    let mut bodies = Bodies::new();
    put_asleep(&mut bodies, 1, [12, 2, 2], wood, [X, ground + 40, Z]);
    for y in 0..2 { for z in 0..2 { for x in 0..12 { assert!(bodies.fire.ignite_body(1, [x, y, z], wood)); } } }
    let mut turns = Vec::new();
    for turn in 0..300 {
        bodies.out.clear();
        bodies.step_dynamic_fire(crate::fire::TICK);
        if told_records(&bodies.out, BORN).iter().any(|r| r[0] == 1) { turns.push(turn); }
    }
    assert!(turns.len() >= 2, "it burns down in more than one turn: {turns:?}");
    assert!(turns.windows(2).all(|w| w[1] - w[0] >= 10), "told as born at most once a second: on turns {turns:?}");
}

#[test]
fn a_carved_car_keeps_its_wheels_off_the_road() {
    // #332 review: a car's points under its wheels are taken away when it is given its motor (the wheels ride on
    // its feet); a cut weighed it again from all its cells and gave them back, and the cut car caught on a kerb.
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let under = |bodies: &Bodies| {
        let b = bodies.list.iter().find(|b| b.id == id).unwrap();
        let feet: Vec<(V, f32)> = b.live.as_ref().unwrap().feet.iter().map(|f| (f.at, f.reach)).collect();
        b.points.iter().filter(|p| { let q = add(**p, b.com); feet.iter().any(|(at, r)| q[1] < at[1] && (q[0] - at[0]).abs() <= *r && (q[2] - at[2]).abs() <= *r) }).count()
    };
    assert_eq!(under(&bodies), 0);
    let roof = { let b = bodies.list.iter().find(|b| b.id == id).unwrap(); add(b.pos, turn(b.rot, sub([20.5, 9.5, 8.5], b.com))) };
    assert!(bodies.carve_sphere(id, bodies.origin.told(roof), 1.0) > 0, "the roof is cut");
    assert_eq!(under(&bodies), 0, "no point under a wheel came back");
}

#[test]
fn a_living_body_cut_is_told_as_carved_on_every_birth() {
    // #332 review: whether a car was cut was guessed by each page from a birth with fewer cells, which a page
    // that joins later never sees with its car: it wore the uncut look. The core says it on each birth of it.
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::car(&mut bodies, low);
    let carved = |out: &[u32]| told_records(out, BORN).iter().filter(|r| r[0] == id).map(|r| r[1] >> 31 == 1).collect::<Vec<bool>>();
    let reborn = |bodies: &mut Bodies| {
        let b = bodies.list.iter().find(|b| b.id == id).unwrap();
        let (count, size, com, born, faces) = (b.count, b.size, b.com, b.born, support::faces_of(&b.cells, b.size));
        bodies.emit_born(id, count, size, com, born, faces);
    };
    bodies.out.clear();
    reborn(&mut bodies);
    assert_eq!(carved(&bodies.out), vec![false], "a car not cut is not told as carved");
    bodies.out.clear();
    let roof = { let b = bodies.list.iter().find(|b| b.id == id).unwrap(); add(b.pos, turn(b.rot, sub([20.5, 9.5, 8.5], b.com))) };
    assert!(bodies.carve_sphere(id, bodies.origin.told(roof), 1.0) > 0);
    assert_eq!(carved(&bodies.out), vec![true], "cut, it is told as carved");
    let r = told_records(&bodies.out, BORN).into_iter().find(|r| r[0] == id).unwrap();
    assert_eq!((r[1] & 0x7fff_ffff) as usize, bodies.list.iter().find(|b| b.id == id).unwrap().count, "with its count of cells under the flag");
    // Born again for any other reason (charred), it is still carved.
    bodies.out.clear();
    reborn(&mut bodies);
    assert_eq!(carved(&bodies.out), vec![true], "and stays so");
}

#[test]
fn poured_rubble_keeps_the_colour_of_the_building_it_came_from() {
    // #2268: a body of masonry come to rest askew pours as rubble cells (`pour`). 72 % of them were laid as one
    // mid grey whatever the building's colour, so a street of rubble from a teal, an orange and a cream building
    // was one flat colour (navy under the night sky). Most of what lands keeps its own colour now; a few cells
    // stay the grey of dust.
    let low = living::tests::level(&mut Bodies::new());
    let mut bodies = Bodies::new();
    living::tests::level(&mut bodies);
    let teal = kind(BRICK, crate::kinds::colour(12, 3));
    let size = [6usize, 6, 6];
    let origin = bodies.origin;
    let mut body = Body::new(1, block(size, teal), size, [low[0], low[1] + 8, low[2]]).seat(origin);
    body.rot = [0.0, 0.0, (35f32.to_radians() * 0.5).sin(), (35f32.to_radians() * 0.5).cos()];
    bodies.rest(body);
    let (mut laid, mut own) = (0usize, 0usize);
    for y in low[1] - 2..low[1] + 16 {
        for z in low[2] - 12..low[2] + 18 {
            for x in low[0] - 12..low[0] + 18 {
                let k = bodies.ground.kind(x, y, z);
                if k & crate::kinds::RUBBLE == 0 { continue; }
                laid += 1;
                if k >> 8 == teal >> 8 { own += 1; }
            }
        }
    }
    assert!(laid >= 100, "the askew block poured as rubble ({laid} cells)");
    assert!(own * 100 >= laid * 60, "of {laid} rubble cells only {own} kept the building's colour");
}
