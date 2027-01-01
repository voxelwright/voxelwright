//! Who is held and who may sleep (#370, `sleep.rs`): one test for each case of a body asleep with nothing under it
//! that the #354 reviews found and `contacts.rs` did not already hold, and for what the rule itself says. Every
//! call of `steps` also asks that nothing sleeps with nothing under it (`Bodies::asleep_unsupported`).
//!
//!   cargo test --lib sleeping
use super::contacts::{ROAD, X, Z, any_solid, body, has, of, steps};
use super::living::tests::{car, level, person, spot, the};
use super::*;
use crate::kinds::{BRICK, CONCRETE, OWN, STEEL, WOOD, kind};

/// A floor two cells thick, so far over the road, wide enough for a car: of `kind`, or taken away again with 0.
fn deck(low: [i32; 3], up: i32, kind: Kind) -> Vec<Run> {
    (ROAD + up - 2..ROAD + up).flat_map(|y| (low[2] - 30..low[2] + 50).map(move |z| Run { x0: low[0] - 30, x1: low[0] + 80, y, z, kind })).collect()
}

/// A car parked on a deck four metres over the road, woken there by a plank let fall on its roof or (with no plank)
/// by a nudge, and how many steps after that it first sleeps (none if it never does in ten seconds). With
/// `gone_after`, the deck is taken away after so many of those steps. Returns the steps, the car and the plank.
fn a_car_and_a_plank_on_a_deck(with_plank: bool, gone_after: Option<usize>) -> (Bodies, Option<usize>, u32, u32) {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    bodies.ground.push(Edit::Runs(deck(low, 40, kind(CONCRETE, OWN))), false, None);
    let id = car(&mut bodies, [low[0], low[1] + 40, low[2]]);
    steps(&mut bodies, 300);
    assert!(the(&bodies, id).asleep, "the car is parked on the deck and asleep");
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let plank = if with_plank { body(&mut bodies, [10, 2, 6], WOOD, [low[0] + 16, roof + 6, low[2] + 6]) } else { 0 };
    if !with_plank {
        assert!(bodies.kick(id, [0.0, 0.0, 3.0]));
    }
    let mut slept = None;
    for step in 0..gone_after.unwrap_or(1200) {
        steps(&mut bodies, 1);
        if the(&bodies, id).asleep {
            slept = Some(step + 1);
            break;
        }
    }
    if gone_after.is_some() {
        assert!(slept.is_none(), "the car is awake yet when the deck goes");
        bodies.change(deck(low, 40, 0));
    }
    (bodies, slept, id, plank)
}

/// A car parked on a deck that is taken away one step before it would sleep, alone or with a plank on its roof:
/// it falls to the road, and the plank with it. The car had its second of quiet all but counted; in its first step
/// of falling it was slow yet, and slept where the deck had been, at y 2445.7 over a road at 2405.7 (#370's first
/// case).
#[test]
fn a_car_falls_when_its_deck_goes_a_step_before_it_sleeps_and_the_plank_on_its_roof_with_it() {
    for with_plank in [false, true] {
        let (_, slept, ..) = a_car_and_a_plank_on_a_deck(with_plank, None);
        let slept = slept.expect("left alone, the car sleeps again");
        let (mut bodies, _, id, plank) = a_car_and_a_plank_on_a_deck(with_plank, Some(slept - 1));
        let (stood, lay) = (spot(&bodies, id)[1], has(&bodies, plank).then(|| spot(&bodies, plank)[1]));
        steps(&mut bodies, 600);
        let now = spot(&bodies, id)[1];
        assert!(now < stood - 35.0, "its deck gone a step before it would sleep (a plank on its roof: {with_plank}), the car comes down to the road: it stood at {stood:.1} and is at {now:.1}, asleep: {}", the(&bodies, id).asleep);
        assert!(!with_plank || (lay.is_some() && (!has(&bodies, plank) || spot(&bodies, plank)[1] < lay.unwrap() - 30.0)), "and the plank with it");
        let low = [760, 2403, 4055];
        assert!(!any_solid(&mut bodies, [low[0] - 30, ROAD + 12, low[2] - 30], [low[0] + 80, ROAD + 60, low[2] + 50]), "nothing of the world is left where the deck was");
    }
}

/// What is under a crate that sleeps in place: a block of brick lying across two stands with nothing between them,
/// turned a little so that put down it is poured as rubble (`pours`), or a block that passes and leaves nothing.
/// Returns the crate, and how high it lay.
fn a_crate_on_a_block(bodies: &mut Bodies, passes: bool) -> (u32, u32, f32) {
    level(bodies);
    if !passes {
        for x0 in [X, X + 24] {
            let stand: Vec<Run> = (ROAD..ROAD + 12).flat_map(|y| (Z..Z + 12).map(move |z| Run { x0, x1: x0 + 6, y, z, kind: kind(CONCRETE, OWN) })).collect();
            bodies.ground.push(Edit::Runs(stand), false, None);
        }
    }
    let block = if passes { body(bodies, [10, 4, 10], BRICK, [X, ROAD, Z]) } else { body(bodies, [30, 4, 10], BRICK, [X, ROAD + 12, Z + 1]) };
    if passes {
        of(bodies, block).passing = true;
    } else {
        // An eighth of a turn about the way up: it lies flat on the stands, and not square to the world's cells.
        of(bodies, block).rot = [0.0, 0.05, 0.0, 0.99875];
    }
    let crate_ = body(bodies, [6, 6, 6], STEEL, if passes { [X + 2, ROAD + 4, Z + 2] } else { [X + 12, ROAD + 16, Z + 3] });
    of(bodies, crate_).persist_sleep = true;
    let lay = spot(bodies, crate_)[1];
    (block, crate_, lay)
}

/// A crate that lies on a block comes down onto what is left when the block is poured as rubble or passes, and is
/// not left a sleeping body where the block was. It had long been still when the block went, and in the step after
/// was slow yet and by itself: it slept there, over nothing.
#[test]
fn what_lies_on_a_body_that_is_poured_or_passes_comes_down_onto_what_is_left() {
    for passes in [false, true] {
        let mut bodies = Bodies::new();
        let (block, crate_, lay) = a_crate_on_a_block(&mut bodies, passes);
        let how = if passes { "passed" } else { "been poured" };
        let mut gone = None;
        for step in 0..1200 {
            steps(&mut bodies, 1);
            if gone.is_none() && !has(&bodies, block) {
                gone = Some(step);
            }
            let b = the(&bodies, crate_);
            assert!(gone.is_none() || !b.asleep || spot(&bodies, crate_)[1] < lay - 1.5, "the block has {how}, and the crate sleeps where it lay on it, at {:.2} (it lay at {lay:.2})", spot(&bodies, crate_)[1]);
        }
        assert!(gone.is_some(), "the block came to rest and has {how}");
        let now = spot(&bodies, crate_)[1];
        assert!(the(&bodies, crate_).asleep && now < lay - 1.5, "the block has {how}: the crate came down onto what is left and sleeps there (from {lay:.2} to {now:.2}, asleep: {})", the(&bodies, crate_).asleep);
    }
}

/// And a crate on a block that is put down square, cell for cell, stays where it is and sleeps on the cells the
/// block now is: what was under it is under it still.
#[test]
fn what_lies_on_a_block_that_is_put_down_as_it_lies_sleeps_on_its_cells() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let block = body(&mut bodies, [10, 4, 10], CONCRETE, [X, ROAD, Z]);
    let crate_ = body(&mut bodies, [6, 6, 6], STEEL, [X + 2, ROAD + 4, Z + 2]);
    of(&mut bodies, crate_).persist_sleep = true;
    let lay = spot(&bodies, crate_)[1];
    steps(&mut bodies, 600);
    assert!(!has(&bodies, block) && any_solid(&mut bodies, [X, ROAD, Z], [X + 10, ROAD + 4, Z + 10]), "the block is cells of the world again");
    let now = spot(&bodies, crate_)[1];
    assert!(the(&bodies, crate_).asleep && (now - lay).abs() < 0.5, "and the crate sleeps on them, where it lay (from {lay:.2} to {now:.2}, asleep: {})", the(&bodies, crate_).asleep);
}

/// Two crates asleep one on the other, and a slab let fall on the upper: woken, each has its turn against what is
/// under it in that same step, the lower against the road and the upper against the lower. With the road asked of
/// only for what was awake as the step began, and no pair of two sleepers tried, the upper went half a cell into
/// the lower at 45 to 60 cells a second, and the lower into the road.
#[test]
fn an_island_that_is_woken_meets_itself_and_the_road_in_the_step_it_wakes() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let lower = body(&mut bodies, [8, 6, 8], STEEL, [X, ROAD, Z]);
    let upper = body(&mut bodies, [6, 6, 6], STEEL, [X + 1, ROAD + 6, Z + 1]);
    for id in [lower, upper] {
        of(&mut bodies, id).persist_sleep = true;
    }
    steps(&mut bodies, 360);
    assert!(the(&bodies, lower).asleep && the(&bodies, upper).asleep, "the two sleep, one on the other");
    let (was, gap) = (spot(&bodies, lower)[1], spot(&bodies, upper)[1] - spot(&bodies, lower)[1]);
    let slab = body(&mut bodies, [10, 4, 10], STEEL, [X - 1, ROAD + 13, Z - 1]);
    of(&mut bodies, slab).vel = [0.0, -60.0, 0.0];
    let (mut sunk, mut closed, mut fastest, mut met) = (0.0f32, 0.0f32, 0.0f32, false);
    for _ in 0..12 {
        steps(&mut bodies, 1);
        let (l, u) = (the(&bodies, lower), the(&bodies, upper));
        met |= !u.asleep;
        sunk = sunk.max(was - spot(&bodies, lower)[1]);
        closed = closed.max(gap - (spot(&bodies, upper)[1] - spot(&bodies, lower)[1]));
        fastest = fastest.min(l.vel[1]).min(u.vel[1]);
    }
    assert!(met, "the slab came down on the upper crate and woke the two");
    assert!(sunk < 0.05 && closed < 0.1 && fastest > -6.0, "the lower was driven {sunk:.3} cells into the road and the upper {closed:.3} into the lower, at {fastest:.1} cells a second at most");
}

/// Someone standing on a block does not keep the block a body: it lies on the road and is put down, and they stand
/// on its cells. (Counted as something the block leant on, they kept it waiting for good: #354's `leans`, which is
/// not in. What holds a body is what is under it, `sleep.rs`.)
#[test]
fn someone_standing_on_a_block_does_not_keep_it_a_body() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    // A metre high: their legs do not reach the road through it, and stand on it (`living/decks.rs`).
    let block = body(&mut bodies, [12, 10, 12], CONCRETE, [X, ROAD, Z]);
    let walker = person(&mut bodies, [X + 4, ROAD + 10, Z + 4], 45.0);
    steps(&mut bodies, 3);
    assert!(has(&bodies, block) && the(&bodies, walker).hold.is_against(block), "they are on the block from the first, while it is a body yet");
    steps(&mut bodies, 600);
    assert!(!has(&bodies, block) && any_solid(&mut bodies, [X, ROAD, Z], [X + 12, ROAD + 10, Z + 12]), "the block is cells of the world again, with someone standing on it");
    let stood = spot(&bodies, walker)[1];
    assert!(stood > (ROAD + 10 + 7) as f32 && stood < (ROAD + 10 + 20) as f32 && the(&bodies, walker).asleep, "and they stand on it, at rest (at {stood:.1}, asleep: {})", the(&bodies, walker).asleep);
}

/// A parked car with a rope to it sleeps, and so does a crate that sleeps in place hung from a rope, once it hangs
/// still: a joint at rest holds. (A crate on a joint was never ready: it touches nothing, and its stillness was
/// counted only while it touched.)
#[test]
fn a_parked_car_on_a_rope_and_a_crate_hung_from_one_sleep() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 30);
    let at = spot(&bodies, id);
    assert_ne!(bodies.add_rope(0, id, [at[0], at[1] + 60.0, at[2]], [at[0], at[1] + 4.0, at[2]], 80.0, 0.0), 0);
    let crate_ = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 60, Z]);
    of(&mut bodies, crate_).persist_sleep = true;
    let hook = [(X + 2) as f32, (ROAD + 84) as f32, (Z + 2) as f32];
    assert_ne!(bodies.add_rope(0, crate_, hook, [(X + 2) as f32, (ROAD + 64) as f32, (Z + 2) as f32], 20.0, 0.0), 0);
    steps(&mut bodies, 10 * 120);
    assert!(the(&bodies, id).asleep, "the car on its rope sleeps");
    let hung = spot(&bodies, crate_)[1];
    assert!(the(&bodies, crate_).asleep && (hung - (ROAD + 62) as f32).abs() < 2.0, "and the crate hung from its rope (asleep: {}, {:.1} from where it was hung)", the(&bodies, crate_).asleep, hung - (ROAD + 62) as f32);
    assert_eq!(bodies.busy(), 0, "nothing is left awake");
}

/// A plank let swing ten degrees or three on a rope is not stopped at the end of a swing, where it is slow: it
/// sleeps only once it hangs within a degree of straight down. Slow is not at rest (`HUNG_SPEED`, `HUNG_FOR`).
#[test]
fn what_swings_a_little_on_a_rope_is_not_stopped_off_hanging_straight() {
    for degrees in [10.0f32, 3.0] {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let plank = body(&mut bodies, [6, 1, 2], WOOD, [X, ROAD + 60, Z]);
        let hook = [(X + 3) as f32, (ROAD + 80) as f32, Z as f32 + 1.0];
        assert_ne!(bodies.add_rope(0, plank, hook, [(X + 3) as f32, (ROAD + 60) as f32 + 0.5, Z as f32 + 1.0], 20.0, 0.0), 0);
        // The speed at the bottom that carries a weight on 20 cells of rope so far off.
        of(&mut bodies, plank).vel = [(2.0 * G * 19.5 * (1.0 - degrees.to_radians().cos())).sqrt(), 0.0, 0.0];
        let mut widest = 0.0f32;
        for step in 0..20 * 120 {
            steps(&mut bodies, 1);
            let from = sub(spot(&bodies, plank), hook);
            let off = (from[0] * from[0] + from[2] * from[2]).sqrt().atan2(-from[1]).to_degrees();
            widest = widest.max(off);
            assert!(!the(&bodies, plank).asleep || off < 1.0, "set swinging {degrees} degrees: after {:.1} seconds it sleeps {off:.1} degrees off hanging straight", step as f32 / 120.0);
        }
        assert!(widest > degrees * 0.7, "it swung ({widest:.1} degrees off at most)");
    }
}

/// Someone moved from elsewhere (a ghost) who shifts about against a parked car's side, inside the box round it
/// but in none of its cells (its wheels stand out a cell past its shell), leaves it asleep: every time they are put
/// somewhere the car is not woken, and nothing is left waiting for the solver.
#[test]
fn a_ghost_that_fidgets_by_a_parked_car_leaves_it_asleep() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    let ghost = bodies.ghost(super::living::tests::PERSON, [low[0], low[1], low[2] + 200]);
    steps(&mut bodies, 300);
    assert!(the(&bodies, id).asleep && bodies.busy() == 0, "the car is parked and asleep");
    let at = spot(&bodies, id);
    // Half a cell off its shell amidships, and from there a cell either way along it and up to a cell further off.
    let mut stepped = 0;
    for k in 0..240 {
        let shift = [(k % 7) as f32 * 0.3 - 0.9, 0.0, (k % 5) as f32 * 0.2];
        assert!(bodies.place(ghost, [at[0] + shift[0], at[1] + 2.0, at[2] + 9.9 + shift[2]], [0.0, 0.0, 0.0, 1.0]));
        let (g, c) = (the(&bodies, ghost).aabb(), the(&bodies, id).aabb());
        assert!(k % 5 > 3 || g.intersects(&c), "the ghost's box reaches into the car's");
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        stepped += bodies.steps;
        assert!(the(&bodies, id).asleep, "after {k} moves beside it the car is awake");
    }
    assert_eq!((stepped, bodies.busy()), (0, 0), "and the solver never stepped for them");
}

/// A plank that rides on a car's roof while the car creeps along is not made cells of the world over the road,
/// however old it is: not at eight seconds for being old and slow (`stuck`), nor at twenty-four wherever it is. It
/// stays a body, and in the end is gone as dust (#335 item 3).
#[test]
fn what_rides_on_a_car_that_moves_is_not_made_cells_over_the_road() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let plank = body(&mut bodies, [10, 2, 6], WOOD, [low[0] + 16, roof + 3, low[2] + 6]);
    let from = spot(&bodies, id)[0];
    let (mut rode, mut seconds) = (0.0f32, 0);
    for second in 0..30 {
        for step in 0..120 {
            // A touch of the throttle now and then: a walking pace.
            let _ = step;
            bodies.drive(id, if dot(the(&bodies, id).vel, the(&bodies, id).vel) < 16.0 { 0.25 } else { 0.0 }, 0.0, 0.0, false, false);
            steps(&mut bodies, 1);
        }
        let x = spot(&bodies, id)[0] as i32;
        assert!(!any_solid(&mut bodies, [low[0] - 20, ROAD + 5, low[2] - 10], [x + 80, ROAD + 40, low[2] + 30]), "after {} seconds there are cells of the world over the road the car went along (the plank is a body: {})", second + 1, has(&bodies, plank));
        if has(&bodies, plank) && spot(&bodies, plank)[1] > (ROAD + 8) as f32 {
            (rode, seconds) = (spot(&bodies, id)[0] - from, second + 1);
        }
    }
    assert!(seconds >= 10 && rode > 20.0, "the plank rode on the roof for {seconds} seconds and {rode:.0} cells");
    assert!(!has(&bodies, plank), "thirty seconds old and never on the road, the plank is gone");
}

/// A plank with one end on the road and the other on a parked car's bonnet is not put down as cells: it lies on
/// something that may drive off. It sleeps there with the car, a body, and comes down when the car goes.
#[test]
fn a_plank_from_the_road_to_a_cars_bonnet_is_not_put_down_there() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    // Its bonnet is 6 cells over the road at its front, x 42 from its low corner; the plank comes down across that edge.
    let plank = body(&mut bodies, [30, 1, 6], WOOD, [low[0] + 34, ROAD + 12, low[2] + 6]);
    steps(&mut bodies, 720);
    assert!(has(&bodies, plank), "the plank is a body still, not cells of the world against the car");
    let b = the(&bodies, plank);
    let ends: Vec<f32> = [0.0, 30.0].iter().map(|&x| b.pos[1] + turn(b.rot, sub([x, 0.5, 3.0], b.com))[1]).collect();
    let (lowest, highest) = (ends[0].min(ends[1]), ends[0].max(ends[1]));
    assert!(lowest < (ROAD + 2) as f32 && highest > (ROAD + 5) as f32, "one end is on the road and one on the bonnet (its ends are {:.1} and {:.1} over the road)", lowest - ROAD as f32, highest - ROAD as f32);
    assert!(b.asleep && the(&bodies, id).asleep && bodies.busy() == 0, "and it sleeps there with the car");
    for _ in 0..240 {
        bodies.drive(id, -1.0, 0.0, 0.0, false, false);
        steps(&mut bodies, 1);
    }
    steps(&mut bodies, 480);
    assert!(!any_solid(&mut bodies, [low[0] - 300, ROAD + 2, low[2] - 4], [low[0] + 80, ROAD + 30, low[2] + 24]), "the car gone, nothing of the plank is left over the road");
}

/// The check itself (`Bodies::asleep_unsupported`): a crate and a car asleep on the road, a plank asleep on the
/// car and a crate asleep on a rope are held; a crate put to sleep in the air, and a car asleep where its deck was,
/// are counted.
#[test]
fn what_sleeps_with_nothing_under_it_is_counted() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    let crate_ = body(&mut bodies, [6, 6, 6], STEEL, [X, ROAD, Z]);
    of(&mut bodies, crate_).persist_sleep = true;
    let hung = body(&mut bodies, [4, 4, 4], STEEL, [X + 60, ROAD + 60, Z]);
    of(&mut bodies, hung).persist_sleep = true;
    assert_ne!(bodies.add_rope(0, hung, [(X + 62) as f32, (ROAD + 84) as f32, (Z + 2) as f32], [(X + 62) as f32, (ROAD + 64) as f32, (Z + 2) as f32], 20.0, 0.0), 0);
    steps(&mut bodies, 300);
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let plank = body(&mut bodies, [10, 2, 6], WOOD, [low[0] + 16, roof + 3, low[2] + 6]);
    steps(&mut bodies, 900);
    assert!([id, crate_, hung, plank].iter().all(|&id| the(&bodies, id).asleep), "the car, the plank on it, the crate and the crate on a rope all sleep");
    assert_eq!(bodies.asleep_unsupported(), 0, "and each has something under it or holding it");
    // One put to sleep in the air, as a fault would leave it.
    let lost = body(&mut bodies, [4, 4, 4], STEEL, [X + 30, ROAD + 40, Z]);
    of(&mut bodies, lost).asleep = true;
    assert_eq!(bodies.asleep_unsupported(), 1, "a crate asleep four metres over the road is counted");
    // And the car, with the plank on it, as they would be had they slept where a deck was.
    for id in [id, plank] {
        of(&mut bodies, id).pos[1] += 40.0;
    }
    bodies.broadphase_stale = true;
    assert_eq!(bodies.asleep_unsupported(), 3, "and so are a car asleep four metres up and the plank on its roof");
}

/// A car that was asleep when it was made (a world started again puts each thing back as it slept) stays asleep
/// while something else far off is stepped: it is not woken for never having been counted quiet.
#[test]
fn what_was_put_to_sleep_from_outside_stays_asleep() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    assert!(the(&bodies, id).asleep);
    // As a restore leaves it: asleep, and of no island.
    of(&mut bodies, id).island_id = 0;
    let far = body(&mut bodies, [4, 4, 4], STEEL, [X + 400, ROAD + 30, Z]);
    of(&mut bodies, far).persist_sleep = true;
    for _ in 0..240 {
        steps(&mut bodies, 1);
        assert!(the(&bodies, id).asleep, "the car sleeps on while a crate falls and comes to rest 40 m off");
    }
    assert_eq!(bodies.busy(), 0);
}

/// A minimal flat Bay pack covering `[gx0, gx0 + (gw - 1) * gstep]` with ground at `y`.
fn flat_bay_pack(gx0: i32, gz0: i32, gstep: i32, gw: i32, y: i16) -> Vec<u8> {
    let mut b = Vec::with_capacity(64 + (gw * gw) as usize * 2);
    for v in [0x3159_4142, 0, 0, (gw - 1) * gstep, gstep, gw, gx0, gz0, 0, 0, 0, 0, 0, 0, 0, 0] {
        b.extend(v.to_le_bytes());
    }
    for _ in 0..(gw * gw) {
        b.extend(y.to_le_bytes());
    }
    b
}

/// In a streaming Bay world, a car parked and asleep on a tile whose fine pack is later evicted (`bay_drop`, when
/// the player drives away) is not counted by `asleep_unsupported`: without the fine pack, `ground.solid` falls
/// back to a coarse pack or `BED = -30`, not the 10 cm road the car rests on. While the fine pack is loaded, an
/// actually unsupported sleeper on it is still counted.
#[test]
fn a_sleeper_whose_bay_tile_is_dropped_is_not_counted_unsupported() {
    struct ClearBay;
    impl Drop for ClearBay {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }
    let _guard = ClearBay;
    let load_pack = |bytes: &[u8]| {
        let ptr = crate::bay::room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
        assert!(crate::bay::load() > 0);
    };
    crate::bay::begin();
    load_pack(&flat_bay_pack(0, 0, 10, 65, 200));
    load_pack(&flat_bay_pack(0, 0, 20, 33, 180));

    let mut bodies = Bodies::new();
    let id = car(&mut bodies, [200, 203, 200]);
    steps(&mut bodies, 300);
    assert!(the(&bodies, id).asleep, "the car sleeps on the loaded fine Bay tile");
    assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 0), "supported on the loaded fine Bay tile");

    let lost = body(&mut bodies, [4, 4, 4], STEEL, [300, 240, 300]);
    of(&mut bodies, lost).asleep = true;
    assert_eq!(bodies.asleep_unsupported(), 1, "an unsupported sleeper on a loaded fine tile is still counted");
    let lost_idx = bodies.list.iter().position(|b| b.id == lost).unwrap();
    bodies.take_out(lost_idx, false);

    // Dropping the fine pack leaves only the 2 m-lower coarse pack: not counted as unsupported.
    assert_eq!(crate::bay::drop(0, 0, 10), 1);
    assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 1), "evicting the fine tile does not flag the parked car: it is counted apart, as one not judged");

    // Dropping the coarse pack too leaves no pack at all (`BED = -30`): still not counted as unsupported.
    assert_eq!(crate::bay::drop(0, 0, 20), 0);
    assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 1), "evicting all packs for the tile does not flag the parked car");
}

/// What asking after sleepers costs (#370 review, flag 5): 1,200 steel crates asleep on the road, 600 of them on
/// another's roof, and then 306 parked cars. Says how long a whole `asleep_unsupported` takes over each, and a look
/// at 48 of them (`asleep_unsupported_some`). Asked of every other body for each sleeper (18880400), the whole took
/// 6.2 ms over the crates and 0.66 ms over the cars. Run alone, in release:
///   cargo test --release --lib what_asking_after_sleepers_costs -- --ignored --nocapture
#[test]
#[ignore = "cost measurement: run alone, in release"]
fn what_asking_after_sleepers_costs() {
    let rest = |bodies: &mut Bodies| {
        for _ in 0..3000 {
            if bodies.busy() == 0 {
                break;
            }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert_eq!(bodies.busy(), 0, "everything sleeps");
    };
    let whole = |bodies: &mut Bodies| {
        let mut times: Vec<f64> = (0..21).map(|_| {
            let start = std::time::Instant::now();
            assert_eq!(bodies.asleep_unsupported(), 0);
            start.elapsed().as_secs_f64() * 1000.0
        }).collect();
        times.sort_by(f64::total_cmp);
        (times[0], times[10])
    };
    // A look at 48 sleepers, as the page asks while things move (sleep-watch.ts).
    let some = |bodies: &mut Bodies| {
        let mut times: Vec<f64> = (0..201).map(|_| {
            let start = std::time::Instant::now();
            assert_eq!(bodies.asleep_unsupported_some(48), 0);
            start.elapsed().as_secs_f64() * 1000.0
        }).collect();
        times.sort_by(f64::total_cmp);
        (times[0], times[100])
    };
    let mut crates = Bodies::new();
    level(&mut crates);
    for k in 0..600 {
        let at = [X + 8 * (k % 15), ROAD, 3910 + 8 * (k / 15)];
        for up in [0, 4] {
            let id = body(&mut crates, [4, 4, 4], STEEL, [at[0], at[1] + up, at[2]]);
            of(&mut crates, id).persist_sleep = true;
        }
    }
    rest(&mut crates);
    let (least, median) = whole(&mut crates);
    eprintln!("asleep_unsupported, whole, {} crates asleep (half on another): least {least:.4} ms, median {median:.4} ms", crates.list.len());
    let (least, median) = some(&mut crates);
    eprintln!("asleep_unsupported_some(48), {} crates asleep: least {least:.4} ms, median {median:.4} ms a call", crates.list.len());
    let mut cars = Bodies::new();
    let low = level(&mut cars);
    for k in 0..306 {
        car(&mut cars, [low[0] + 60 * (k % 39), low[1], 3910 + 40 * (k / 39)]);
    }
    rest(&mut cars);
    let (least, median) = whole(&mut cars);
    eprintln!("asleep_unsupported, whole, {} cars asleep: least {least:.4} ms, median {median:.4} ms", cars.list.len());
    let (least, median) = some(&mut cars);
    eprintln!("asleep_unsupported_some(48), {} cars asleep: least {least:.4} ms, median {median:.4} ms a call", cars.list.len());
    // And what telling whether anything moves costs (`busy_now`) with twenty ghosts each put a cell on, as the
    // world's process asks sixty times a second while people walk about a parked city.
    let ghosts: Vec<u32> = (0..20).map(|k| cars.ghost(super::living::tests::PERSON, [low[0] + 30 * k, ROAD, 4240])).collect();
    let mut times: Vec<f64> = (0..200).map(|step| {
        for (k, &g) in ghosts.iter().enumerate() {
            assert!(cars.place(g, [(low[0] + 30 * k as i32 + step) as f32, (ROAD + 7) as f32, 4241.0], [0.0, 0.0, 0.0, 1.0]));
        }
        let start = std::time::Instant::now();
        assert_eq!(cars.busy_now(), 0);
        start.elapsed().as_secs_f64() * 1000.0
    }).collect();
    times.sort_by(f64::total_cmp);
    eprintln!("busy_now, {} cars asleep and 20 ghosts each moved a cell: least {:.4} ms, median {:.4} ms", cars.list.len() - 20, times[0], times[100]);
}

/// Two crates asleep, one on the other, as they slept (one island) or as a world started again leaves them (of no
/// island): returns the lower and the upper.
fn two_crates_asleep(bodies: &mut Bodies, restored: bool) -> (u32, u32) {
    level(bodies);
    let lower = body(bodies, [10, 10, 10], STEEL, [X, ROAD, Z]);
    let upper = body(bodies, [6, 6, 6], STEEL, [X + 2, ROAD + 10, Z + 2]);
    for id in [lower, upper] {
        of(bodies, id).persist_sleep = true;
    }
    steps(bodies, 360);
    assert!(the(bodies, lower).asleep && the(bodies, upper).asleep, "the two sleep, one on the other");
    if restored {
        for id in [lower, upper] {
            of(bodies, id).island_id = 0;
        }
    }
    (lower, upper)
}

/// The Cleave cuts the lower of two sleeping crates and lifts what is over the cut off it (`hang_above`), out of
/// the solver while it hangs (`take_held`): the crate asleep on it wakes as it is lifted, and is not left asleep in
/// the air where it lay. Woken with `rouse` alone, the lower was out of the list before a step could wake the rest of
/// its island (`propagate_wakes`), and the upper slept on (#370 review, flag 8). The same for one an orbit takes.
#[test]
fn what_sleeps_on_a_body_that_the_cleave_lifts_or_an_orbit_takes_wakes() {
    for (restored, orbit) in [(false, false), (true, false), (true, true)] {
        let mut bodies = Bodies::new();
        let (lower, upper) = two_crates_asleep(&mut bodies, restored);
        let how = if orbit { "taken into orbit" } else { "lifted by the Cleave" };
        if orbit {
            // About a middle a metre off to one side, nearer the lower crate than the upper: it is carried round it,
            // out from under.
            let at = bodies.origin.told(add(the(&bodies, lower).pos, [10.0, -3.0, 0.0]));
            assert_eq!(bodies.capture_orbit(at, 30.0, 1), 1, "one crate is taken into orbit");
            assert_eq!(bodies.orbits[0].0, lower, "the lower one");
        } else {
            // A level sheet under the road, swept across from 40 cells off: it cuts nothing, the road's cells are
            // further from it than its kerf and the crate's further yet, but the lower crate is near enough to
            // it to be one it crossed (within its `radius`), and what it crossed and is over it, it lifts.
            let (n, along) = ([0.0, 1.0, 0.0], [1.0, 0.0, 0.0]);
            let across = cross(n, along);
            let (c, s) = (0.3f32.cos(), 0.3f32.sin());
            let (e1, e2) = (sub(scale(along, c), scale(across, s)), add(scale(along, s), scale(across, c)));
            let hung = bodies.cleave_wedge([(X - 40) as f32, ROAD as f32 - 3.5, (Z + 5) as f32], n, e1, e2, 0.6, 60.0, [1.0, 0.0, 0.0]);
            assert!(hung == 1 && bodies.hangs[0].0 == lower, "the lower crate is lifted off the sheet and hangs");
        }
        for frame in 0..180 {
            bodies.hang_tick(1.0 / 60.0);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let adrift = bodies.asleep_unsupported();
            assert_eq!(adrift, 0, "the lower crate {how} (restored: {restored}), frame {frame}: the upper sleeps with nothing under it (asleep: {}, at {:.2}; the lower at {:.2})", the(&bodies, upper).asleep, spot(&bodies, upper)[1], spot(&bodies, lower)[1]);
        }
    }
}

/// Places counted from somewhere else (`recentre_on`) between a ghost being put somewhere and the next step: the
/// plank that slept on it where it was comes down all the same, and a ghost put again where it stands has not
/// moved. Where it had been, and where it last woke anything, were kept as places counted from the old origin and
/// not moved with it: what slept on it was looked for in the wrong box and left asleep in the air (#370 review,
/// flag 9).
#[test]
fn what_sleeps_on_a_ghost_comes_down_when_places_are_counted_anew_before_it_is_looked_for() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let ghost = bodies.ghost([10, 8, 10], [X, ROAD, Z]);
    assert_ne!(ghost, 0);
    let plank = body(&mut bodies, [8, 1, 6], WOOD, [X + 1, ROAD + 12, Z + 2]);
    steps(&mut bodies, 480);
    let lay = spot(&bodies, plank)[1];
    assert!(has(&bodies, plank) && the(&bodies, plank).asleep && lay > (ROAD + 8) as f32, "the plank sleeps on the ghost, at {lay:.1}");
    let at = spot(&bodies, ghost);
    assert!(bodies.place(ghost, [at[0] + 200.0, at[1], at[2]], [0.0, 0.0, 0.0, 1.0]));
    let o = bodies.origin;
    bodies.recentre_on(Origin { x: o.x + 4000, z: o.z - 2500 });
    assert_ne!((bodies.origin.x, bodies.origin.z), (o.x, o.z), "places are counted from somewhere else");
    steps(&mut bodies, 240);
    assert!(!has(&bodies, plank) || spot(&bodies, plank)[1] < lay - 6.0, "the ghost gone from under it, the plank comes down (asleep: {}, at {:.2}, it lay at {lay:.2})", has(&bodies, plank) && the(&bodies, plank).asleep, if has(&bodies, plank) { spot(&bodies, plank)[1] } else { 0.0 });
    // And put where it stands, after places are counted anew once more, the ghost has not moved.
    let at = spot(&bodies, ghost);
    assert!(bodies.place(ghost, at, [0.0, 0.0, 0.0, 1.0]));
    bodies.advance(STEP);
    let o = bodies.origin;
    bodies.recentre_on(Origin { x: o.x - 4000, z: o.z + 2500 });
    assert!(bodies.place(ghost, at, [0.0, 0.0, 0.0, 1.0]));
    assert!(bodies.ghosts_moved.is_empty(), "a ghost put where it stands is not one that moved: {:?}", bodies.ghosts_moved.len());
}

/// A parked car with a plank asleep on its roof, as a world started again leaves them (asleep, and of no island),
/// is put somewhere else (`place`): the plank wakes there and then, before any step, and comes down. `place` lets
/// go of what slept on the car (`lets_go`); left to the next step's `propagate_wakes` it would sleep on, for that
/// wakes an island and these are of none, and is not run at all by a call that takes no step (`flush`,
/// `advance(0)`, a frame shorter than a step) (#370 review, flag 7).
#[test]
fn what_sleeps_on_a_car_that_is_put_somewhere_else_wakes_before_any_step() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let plank = body(&mut bodies, [10, 2, 6], WOOD, [low[0] + 16, roof + 3, low[2] + 6]);
    steps(&mut bodies, 900);
    assert!(the(&bodies, id).asleep && the(&bodies, plank).asleep, "the car and the plank on its roof sleep");
    for id in [id, plank] {
        of(&mut bodies, id).island_id = 0;
    }
    let (at, rot, lay) = (spot(&bodies, id), the(&bodies, id).rot, spot(&bodies, plank)[1]);
    assert!(bodies.place(id, [at[0] + 300.0, at[1], at[2]], rot));
    // No step yet: a call of no time, and one shorter than a step.
    bodies.flush();
    bodies.advance(0.0);
    assert!(!the(&bodies, plank).asleep, "the car put somewhere else, the plank that slept on its roof is awake before any step");
    assert_eq!(bodies.asleep_unsupported(), 0, "and nothing sleeps with nothing under it");
    steps(&mut bodies, 600);
    assert!(!has(&bodies, plank) || spot(&bodies, plank)[1] < lay - 6.0, "and it comes down to the road");
}

/// How far a body is, level, from a place (cells).
fn off(bodies: &Bodies, id: u32, from: V) -> f32 {
    let by = sub(spot(bodies, id), from);
    (by[0] * by[0] + by[2] * by[2]).sqrt()
}

/// A car hung clear of the road on fifteen metres of rope, set swinging at under a metre and a half a second, is
/// not stopped out at the end of its swing: it sleeps only where it hangs straight. Something alive counts as quiet
/// at up to 1.5 cells a second (`tally`), so the joint that holds it must itself be at rest (`Hold::calm`, the gate
/// on `hung` in `settle`): without that it slept a second after the push, a cell and more off plumb, and hung
/// there aslant (#370 review, flag 6).
#[test]
fn a_car_swinging_on_a_rope_is_not_stopped_off_hanging_straight() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, [low[0], low[1] + 60, low[2]]);
    let at = spot(&bodies, id);
    assert_ne!(bodies.add_rope(0, id, [at[0], at[1] + 153.0, at[2]], [at[0], at[1] + 3.0, at[2]], 150.0, 0.0), 0);
    steps(&mut bodies, 20 * 120);
    let hangs = spot(&bodies, id);
    assert!(the(&bodies, id).asleep && hangs[1] > (ROAD + 40) as f32 && the(&bodies, id).live.as_ref().unwrap().on == 0, "the car hangs clear of the road and sleeps there (asleep: {}, at {:.1})", the(&bodies, id).asleep, hangs[1]);
    // Under 1.5 cells a second, over `HUNG_SPEED`: on 150 cells of rope it swings 1.7 cells out.
    assert!(bodies.kick(id, [1.4, 0.0, 0.0]));
    let (mut widest, mut fastest) = (0.0f32, 0.0f32);
    for step in 0..8 * 120 {
        steps(&mut bodies, 1);
        let (b, out) = (the(&bodies, id), off(&bodies, id, hangs));
        (widest, fastest) = (widest.max(out), fastest.max(dot(b.vel, b.vel).sqrt()));
        assert!(!b.asleep || out < 0.75, "pushed at 1.4 cells a second, the car on its rope sleeps {out:.2} cells off hanging straight, {:.2} seconds after", step as f32 / 120.0);
    }
    assert!(widest > 1.2 && fastest < 1.5, "it swung, and never as fast as something alive must go to count as moving ({widest:.2} cells out, {fastest:.2} cells a second at most)");
}

/// A slab hung from a rope with a crate lying on it, the two set swinging together at three cells a second, are
/// not stopped in mid swing. The slab touches the crate, so it counts as still at up to `STILL_SPEED` (`tally`),
/// and the crate lies on the slab: with the slab held by its rope whether or not it is at rest (no `Hold::calm` on
/// `hung`), the two slept a third of a second after the push, most of a cell off plumb (#370 review, flag 6).
#[test]
fn a_stack_swinging_on_a_rope_is_not_stopped_in_mid_swing() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let slab = body(&mut bodies, [12, 2, 12], STEEL, [X, ROAD + 60, Z]);
    let crate_ = body(&mut bodies, [4, 4, 4], STEEL, [X + 4, ROAD + 62, Z + 4]);
    for id in [slab, crate_] {
        of(&mut bodies, id).persist_sleep = true;
    }
    let hook = [(X + 6) as f32, (ROAD + 102) as f32, (Z + 6) as f32];
    assert_ne!(bodies.add_rope(0, slab, hook, [hook[0], (ROAD + 62) as f32, hook[2]], 40.0, 0.0), 0);
    steps(&mut bodies, 20 * 120);
    let hangs = spot(&bodies, slab);
    assert!(the(&bodies, slab).asleep && the(&bodies, crate_).asleep && spot(&bodies, crate_)[1] > hangs[1], "the slab hangs on its rope with the crate on it, and both sleep");
    for id in [slab, crate_] {
        let b = of(&mut bodies, id);
        b.rouse();
        b.vel = [3.0, 0.0, 0.0];
    }
    let mut widest = 0.0f32;
    for step in 0..6 * 120 {
        steps(&mut bodies, 1);
        let out = off(&bodies, slab, hangs);
        widest = widest.max(out);
        assert!(!the(&bodies, slab).asleep || out < 0.5, "set swinging at 3 cells a second, the slab with a crate on it sleeps {out:.2} cells off hanging straight, {:.2} seconds after", step as f32 / 120.0);
    }
    assert!(widest > 1.2 && spot(&bodies, crate_)[1] > spot(&bodies, slab)[1], "they swung together ({widest:.2} cells out), the crate on the slab yet");
}

/// A plank with one end on the road, leaning up against a parked car's side, is not put down as cells there: it
/// lies on the road, and against something that may drive off. What a touch from the side pushes is not held up by
/// it (`UP`), so nothing said the plank was on the car, and it was made cells of the world a third of a second after
/// it came to rest: a slant of them left over the road when the car had gone (#370 review, flag 2).
#[test]
fn a_plank_leaning_on_a_cars_side_is_not_put_down_there() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    let (at, half) = (spot(&bodies, id), the(&bodies, id).aabb());
    let side = at[2] + (half.max[2] - half.min[2]) * 0.5;
    // Ten cells long, tipped fifty degrees: its high end against the car's side, under its roof, its low end on
    // the road.
    let plank = body(&mut bodies, [6, 1, 10], WOOD, [at[0] as i32 - 3, ROAD + 4, side as i32]);
    {
        let o = bodies.origin;
        let b = of(&mut bodies, plank);
        b.rot = [0.4226, 0.0, 0.0, 0.9063];
        b.pos = o.heard([at[0], ROAD as f32 + 4.3, side + 3.6]);
    }
    steps(&mut bodies, 720);
    assert!(has(&bodies, plank), "the plank is a body still, not cells of the world against the car's side");
    let b = the(&bodies, plank);
    let tip = (2.0 * (b.rot[3] * b.rot[0])).asin().to_degrees().abs();
    assert!(tip > 15.0 && b.asleep && the(&bodies, id).asleep && bodies.busy() == 0, "it leans there ({tip:.1} degrees) and sleeps with the car");
    for _ in 0..240 {
        bodies.drive(id, -1.0, 0.0, 0.0, false, false);
        steps(&mut bodies, 1);
    }
    steps(&mut bodies, 480);
    assert!(!any_solid(&mut bodies, [low[0] - 300, ROAD + 2, low[2] - 4], [low[0] + 80, ROAD + 30, low[2] + 60]), "the car gone, nothing of the plank is left over the road");
}

/// How many numbers of records the world's own process would send while a ghost is put at each of `places`, asked
/// as it asks (world.ts): after each it steps, and tells everyone what the step said, only if `bodies_count` is not
/// nothing.
fn sent_while_a_ghost_goes(ghost: u32, places: impl Iterator<Item = V>) -> usize {
    let mut sent = 0;
    for at in places {
        assert_eq!(crate::living_place(ghost, at[0], at[1], at[2], 0.0, 0.0, 0.0, 1.0), 1);
        if crate::bodies_count() > 0 {
            sent += crate::bodies_advance(1.0 / 60.0);
        }
    }
    sent
}

/// Someone moved from elsewhere (a ghost) who walks along the road, twenty metres from a parked car that sleeps,
/// does not have the world stepped for them: nothing is woken, so the world's process is told nothing moves
/// (`bodies_count`), takes no step and sends nobody anything. Counted as busy for having been put somewhere else
/// (so that a step would look for what slept on them), every move of every player was a step and a telling of
/// where every sleeper lay, to everyone (#370 review, flag 10). And one who walks out from under a plank that
/// sleeps on them is counted for it at once, before any step: the plank is awake, and comes down.
#[test]
fn a_ghost_that_walks_past_nothing_does_not_have_the_world_stepped() {
    let (ghost, from) = crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        let low = level(bodies);
        let id = car(bodies, low);
        let ghost = bodies.ghost(super::living::tests::PERSON, [low[0], low[1], low[2] + 200]);
        steps(bodies, 300);
        assert!(the(bodies, id).asleep, "the car is parked and asleep");
        (ghost, bodies.origin.told(the(bodies, ghost).pos))
    });
    assert_eq!(crate::bodies_count(), 0, "nothing moves");
    // Three cells a telling, sixty times: a walk of eighteen metres.
    let sent = sent_while_a_ghost_goes(ghost, (1..=60).map(|k| [from[0] + 3.0 * k as f32, from[1], from[2]]));
    assert_eq!(sent, 0, "a ghost walked 18 m past nothing, and {sent} numbers of records were sent for it");
    // A plank let fall on the ghost where it now stands, asleep on it; then the ghost walks on.
    let (plank, lay, at) = crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        let at = bodies.origin.told(the(bodies, ghost).pos);
        let top = the(bodies, ghost).aabb().max[1] as i32;
        let plank = body(bodies, [8, 1, 6], WOOD, [at[0] as i32 - 4, top + 3, at[2] as i32 - 3]);
        steps(bodies, 480);
        let lay = spot(bodies, plank)[1];
        assert!(has(bodies, plank) && the(bodies, plank).asleep && lay > (ROAD + 8) as f32, "a plank sleeps on the ghost, at {lay:.1}");
        (plank, lay, at)
    });
    assert_eq!(crate::bodies_count(), 0, "nothing moves");
    assert_eq!(crate::living_place(ghost, at[0] + 60.0, at[1], at[2], 0.0, 0.0, 0.0, 1.0), 1);
    assert!(crate::bodies_count() > 0, "the ghost gone from under it, the plank is awake and counted before any step");
    for _ in 0..600 {
        if crate::bodies_count() > 0 {
            crate::bodies_advance(1.0 / 60.0);
        }
    }
    crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        assert!(!has(bodies, plank) || spot(bodies, plank)[1] < lay - 6.0, "and it comes down to the road");
        assert_eq!(bodies.asleep_unsupported(), 0);
    });
}

/// Gives the core a pack of the Bay as a page does: through its exports (`bay_room`, `bay_load`).
fn pack_comes(bytes: &[u8]) {
    let ptr = crate::bay_room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert!(crate::bay_load() > 0);
}

/// The world's process's own loop for so many sixtieths of a second: a step only while anything moves.
fn while_anything_moves(calls: usize) -> u32 {
    let mut stepped = 0;
    for _ in 0..calls {
        if crate::bodies_count() > 0 {
            crate::bodies_advance(1.0 / 60.0);
            stepped += 1;
        }
    }
    stepped
}

/// A crate asleep on the ground as a coarse pack of the Bay tells it, when the fine pack of its tile comes with the
/// ground a metre and a half lower, wakes and comes down onto it: with posts put up round it too (columns the
/// solver keeps cells of, made from the coarse pack, and kept) and without. `bay_load` woke nothing, and the solver reads
/// the packs as they are: the crate slept on at y 204 over ground at 185 (#370 review, flag 3). And when the fine
/// pack is let go again (`bay_drop`) the crate sleeps on where it lies: the ground is there, only not known here.
/// Its pack come again, it is woken and sleeps where it lay.
#[test]
fn a_sleeper_comes_down_onto_the_fine_ground_when_its_tile_comes() {
    struct ClearBay;
    impl Drop for ClearBay {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }
    for with_post in [false, true] {
        let _guard = ClearBay;
        crate::world_forget();
        crate::bay::clear();
        crate::bay_begin();
        pack_comes(&flat_bay_pack(0, 0, 20, 33, 200));
        let crate_ = crate::INSTANCE.with_borrow_mut(|i| {
            let bodies = crate::moving(i);
            if with_post {
                // Two, at corners across the crate from each other: the box of the edit covers the crate's columns.
                // One beside it only (x 310 to 312, the crate 300 to 306) was not over them.
                let post: Vec<Run> = (201..212).flat_map(|y| [Run { x0: 296, x1: 298, y, z: 296, kind: kind(CONCRETE, OWN) }, Run { x0: 310, x1: 312, y, z: 310, kind: kind(CONCRETE, OWN) }]).collect();
                bodies.ground.push(Edit::Runs(post), false, None);
            }
            let crate_ = body(bodies, [6, 6, 6], STEEL, [300, 202, 300]);
            of(bodies, crate_).persist_sleep = true;
            crate_
        });
        while_anything_moves(600);
        let lay = crate::INSTANCE.with_borrow_mut(|i| {
            let bodies = crate::moving(i);
            let lay = spot(bodies, crate_)[1];
            assert!(the(bodies, crate_).asleep && (lay - 204.0).abs() < 1.0, "the crate sleeps on the coarse ground, at {lay:.2}");
            lay
        });
        // The fine pack of its tile, the ground fifteen cells lower.
        pack_comes(&flat_bay_pack(0, 0, 10, 65, 185));
        while_anything_moves(600);
        let low = crate::INSTANCE.with_borrow_mut(|i| {
            let bodies = crate::moving(i);
            let now = spot(bodies, crate_)[1];
            assert!(the(bodies, crate_).asleep && (now - 189.0).abs() < 1.0, "its fine tile come with the ground a metre and a half lower (a post beside it: {with_post}), the crate comes down onto it and sleeps: it lay at {lay:.2} and is at {now:.2}, asleep: {}", the(bodies, crate_).asleep);
            assert_eq!(bodies.asleep_unsupported(), 0);
            now
        });
        // The fine pack let go: the crate sleeps on. Come again, it wakes and lies where it lay.
        assert_eq!(crate::bay_drop(0, 0, 10), 1);
        assert_eq!(while_anything_moves(60), 0, "a pack let go wakes nothing");
        crate::INSTANCE.with_borrow_mut(|i| {
            let bodies = crate::moving(i);
            assert!(the(bodies, crate_).asleep && spot(bodies, crate_)[1] == low, "the crate sleeps where it lay");
            assert_eq!(bodies.asleep_unsupported(), 0, "and is not counted as unsupported");
        });
        pack_comes(&flat_bay_pack(0, 0, 10, 65, 185));
        assert!(while_anything_moves(600) > 0, "its pack come again, the crate is woken");
        crate::INSTANCE.with_borrow_mut(|i| {
            let bodies = crate::moving(i);
            let now = spot(bodies, crate_)[1];
            assert!(the(bodies, crate_).asleep && (now - low).abs() < 0.1, "and sleeps again where it lay ({low:.2}, now {now:.2})");
            assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 0));
        });
    }
}

/// The check on what hangs (`asleep_unsupported`, `hung`): a crate that sleeps at rest on its rope is held. One
/// stopped out at the end of a swing, one on a slack rope, and two tied only to each other in the air, are counted:
/// all of them were passed over for having a joint at all (#370 review, flag 4). And one on a hinge, which may or
/// may not be at rest where it is, is told apart (`unjudged`), and is no fault.
#[test]
fn what_sleeps_on_a_joint_that_is_not_at_rest_is_counted() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let hung = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 60, Z]);
    of(&mut bodies, hung).persist_sleep = true;
    let hook = [(X + 2) as f32, (ROAD + 84) as f32, (Z + 2) as f32];
    assert_ne!(bodies.add_rope(0, hung, hook, [hook[0], (ROAD + 64) as f32, hook[2]], 20.0, 0.0), 0);
    steps(&mut bodies, 10 * 120);
    assert!(the(&bodies, hung).asleep, "the crate hangs on its rope and sleeps");
    assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 0), "hung at rest, it is held");
    // As a fault would leave it: asleep three cells off hanging straight on its 22 cells, its rope taut.
    let rests = the(&bodies, hung).pos;
    let long = rests[1] - bodies.origin.heard(hook)[1];
    of(&mut bodies, hung).pos = [rests[0] + 3.0, rests[1] + (long.abs() - (long * long - 9.0).sqrt()), rests[2]];
    bodies.broadphase_stale = true;
    assert_eq!(bodies.asleep_unsupported(), 1, "stopped out at the end of a swing, it is counted");
    // On a slack rope: a cell and a half up from where it hangs.
    of(&mut bodies, hung).pos = [rests[0], rests[1] + 1.5, rests[2]];
    bodies.broadphase_stale = true;
    assert_eq!(bodies.asleep_unsupported(), 1, "asleep in the air on a slack rope, it is counted");
    of(&mut bodies, hung).pos = rests;
    // Two crates in the air, tied to each other and to nothing else.
    let pair = [body(&mut bodies, [4, 4, 4], STEEL, [X + 40, ROAD + 60, Z]), body(&mut bodies, [4, 4, 4], STEEL, [X + 40, ROAD + 40, Z])];
    assert_ne!(bodies.add_rope(pair[0], pair[1], [(X + 42) as f32, (ROAD + 60) as f32, (Z + 2) as f32], [(X + 42) as f32, (ROAD + 44) as f32, (Z + 2) as f32], 16.0, 0.0), 0);
    for id in pair {
        of(&mut bodies, id).asleep = true;
    }
    of(&mut bodies, hung).asleep = true;
    assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (2, 0), "two crates tied only to each other hold neither");
    // One on a hinge to the world, in the air: it cannot be told from where it is whether it is at rest.
    let door = body(&mut bodies, [8, 8, 1], STEEL, [X + 80, ROAD + 40, Z]);
    assert_ne!(bodies.add_hinge(0, door, [(X + 80) as f32, (ROAD + 44) as f32, Z as f32], [0.0, 1.0, 0.0], [i32::MIN; 3]), 0);
    for id in [door, hung, pair[0], pair[1]] {
        of(&mut bodies, id).asleep = true;
    }
    assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (2, 1), "one on a hinge is told apart, and is not counted");
}

/// A look at a few sleepers at a time (`asleep_unsupported_some`, what the page asks while things move) goes round
/// all of them in as many calls as that takes, and one it found is not lost to the next call's none: sixty crates
/// asleep on the road and one put to sleep in the air are told as one adrift by every call from the one that comes
/// to it, pass after pass, until it is gone and a whole pass has found none.
#[test]
fn a_look_at_a_few_sleepers_at_a_time_finds_what_the_whole_does() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    for k in 0..60 {
        let id = body(&mut bodies, [4, 4, 4], STEEL, [X + 8 * (k % 15), ROAD, Z + 8 * (k / 15)]);
        of(&mut bodies, id).persist_sleep = true;
    }
    steps(&mut bodies, 360);
    assert_eq!(bodies.busy(), 0, "sixty crates sleep on the road");
    // The thirtieth of what is listed: one asleep in the air, as a fault would leave it.
    let lost = body(&mut bodies, [4, 4, 4], STEEL, [X + 200, ROAD + 40, Z]);
    of(&mut bodies, lost).asleep = true;
    let last = bodies.list.len() - 1;
    bodies.list.swap(29, last);
    bodies.broadphase_stale = true;
    assert_eq!(bodies.asleep_unsupported(), 1, "the whole look finds it");
    let found: Vec<usize> = (0..30).map(|_| bodies.asleep_unsupported_some(8)).collect();
    assert!(found.iter().all(|&n| n == 1), "a look at eight at a time tells of it in every call, a pass after the whole look and on: {found:?}");
    assert_eq!(bodies.unsupported_at.map(|(id, _)| id), Some(lost), "and of which it is");
    // Gone, it is told of until a whole pass has found none, and then no more.
    let at = bodies.list.iter().position(|b| b.id == lost).unwrap();
    bodies.take_out(at, false);
    let after: Vec<usize> = (0..24).map(|_| bodies.asleep_unsupported_some(8)).collect();
    let first_none = after.iter().position(|&n| n == 0).expect("a pass that finds none says none");
    assert!(first_none <= 16 && after[first_none..].iter().all(|&n| n == 0), "none, within two passes of eight calls, and from then on: {after:?}");
    assert_eq!(bodies.unsupported_at, None);
}

/// A parked car asleep on a fine tile that is let go behind whoever drove off sleeps on through every pack that
/// goes and comes there until its own fine pack is back: the coarse pack let go too, and the coarse pack come
/// again (on the way back it comes first), wake nothing, for neither tells where the road is that the car stands
/// on. Woken by the coarse pack's coming it fell two metres to that pack's ground, and was under the road when
/// the fine pack came. Its fine pack back, it is woken, and sleeps where it stood.
#[test]
fn a_sleeper_whose_tile_is_let_go_sleeps_on_until_its_fine_pack_is_back() {
    struct ClearBay;
    impl Drop for ClearBay {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }
    let _guard = ClearBay;
    crate::bay_begin();
    pack_comes(&flat_bay_pack(0, 0, 10, 65, 200));
    pack_comes(&flat_bay_pack(0, 0, 20, 33, 180));
    let id = crate::INSTANCE.with_borrow_mut(|i| car(crate::moving(i), [200, 203, 200]));
    while_anything_moves(600);
    let stood = crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        assert!(the(bodies, id).asleep, "the car sleeps on its fine tile");
        spot(bodies, id)[1]
    });
    let sleeps_on = |after: &str| {
        assert_eq!(while_anything_moves(120), 0, "{after}: nothing is woken");
        crate::INSTANCE.with_borrow_mut(|i| {
            let bodies = crate::moving(i);
            let now = spot(bodies, id)[1];
            assert!(the(bodies, id).asleep && now == stood, "{after}: the car sleeps where it stood ({stood:.2}, now {now:.2}, asleep: {})", the(bodies, id).asleep);
            assert_eq!(bodies.asleep_unsupported(), 0, "{after}: and is not counted as unsupported");
        });
    };
    assert_eq!(crate::bay_drop(0, 0, 10), 1);
    sleeps_on("its fine pack let go");
    assert_eq!(crate::bay_drop(0, 0, 20), 0);
    sleeps_on("and the coarse pack");
    pack_comes(&flat_bay_pack(0, 0, 20, 33, 180));
    sleeps_on("the coarse pack come again");
    pack_comes(&flat_bay_pack(0, 0, 10, 65, 200));
    assert!(while_anything_moves(600) > 0, "its fine pack back, the car is woken");
    crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        let now = spot(bodies, id)[1];
        assert!(the(bodies, id).asleep && (now - stood).abs() < 0.1, "and sleeps where it stood ({stood:.2}, now {now:.2})");
        assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 0));
    });
}

/// The world's own process has its solver make a box of columns again when a tile comes there (`world_regrow`):
/// what sleeps over them is woken too. A crate asleep on the coarse ground, its fine pack held (taken with no word
/// to the solver, as a pack that came while it was not asked) and the ground a metre and a half lower, comes down
/// when the columns are made again. And one over columns with no fine pack sleeps on.
#[test]
fn a_sleeper_comes_down_when_the_solver_makes_its_columns_again() {
    struct ClearBay;
    impl Drop for ClearBay {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }
    let _guard = ClearBay;
    let quietly = |bytes: &[u8]| {
        let ptr = crate::bay::room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
        assert!(crate::bay::load() > 0);
    };
    crate::bay_begin();
    quietly(&flat_bay_pack(0, 0, 20, 33, 200));
    let crate_ = crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        let crate_ = body(bodies, [6, 6, 6], STEEL, [300, 202, 300]);
        of(bodies, crate_).persist_sleep = true;
        crate_
    });
    while_anything_moves(600);
    crate::world_regrow(-96, -96, 736, 736);
    assert_eq!(while_anything_moves(60), 0, "made again with no fine pack there, the crate sleeps on");
    quietly(&flat_bay_pack(0, 0, 10, 65, 185));
    assert_eq!(while_anything_moves(60), 0, "a pack taken with no word to the solver wakes nothing");
    crate::world_regrow(-96, -96, 736, 736);
    assert!(while_anything_moves(600) > 0, "its columns made again, the crate is woken");
    crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        let now = spot(bodies, crate_)[1];
        assert!(the(bodies, crate_).asleep && (now - 189.0).abs() < 1.0, "and comes down onto the fine ground: it is at {now:.2}, asleep: {}", the(bodies, crate_).asleep);
        assert_eq!(bodies.asleep_unsupported(), 0);
    });
}

/// Two fine tiles side by side, T1 over x 0 to 640 and T2 over x 640 to 1280, the road on both at y 200, and a
/// coarse pack under both with its ground two metres lower.
fn two_fine_tiles() {
    crate::world_forget();
    crate::bay::clear();
    crate::bay_begin();
    pack_comes(&flat_bay_pack(0, 0, 10, 65, 200));
    pack_comes(&flat_bay_pack(640, 0, 10, 65, 200));
    pack_comes(&flat_bay_pack(0, 0, 20, 65, 180));
}

/// Where a body is (cells) and whether it sleeps, in the core's own solver.
fn now_of(id: u32) -> (V, bool) {
    crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        (spot(bodies, id), the(bodies, id).asleep)
    })
}

/// Both fine tiles let go behind whoever drove off, and then only T1's fine pack comes again: a car parked across
/// the seam, its middle over T1 and its back over T2, sleeps on, and so does a car wholly over T2 that sleeps in
/// one island with a car over T1 (welded to it). Only an island every one of whose boxes stands on columns of a
/// held fine pack is woken. Woken by the middle of one of them being over T1, the car across the seam came down
/// on the coarse ground at its back and slept tilted (206.74 to 202.73), and the car over T2 fell to the coarse
/// ground (186.70) and was buried once its own pack came. When T2's pack comes too, all of them are woken and sleep
/// where they stood (#424 review).
#[test]
fn a_sleeper_partly_over_a_tile_whose_fine_pack_is_not_held_sleeps_on_until_it_is() {
    struct ClearBay;
    impl Drop for ClearBay {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }
    for island in [false, true] {
        let _guard = ClearBay;
        two_fine_tiles();
        let ids: Vec<u32> = crate::INSTANCE.with_borrow_mut(|i| {
            let bodies = crate::moving(i);
            if !island {
                return vec![car(bodies, [610, 203, 200])];
            }
            let (a, b) = (car(bodies, [560, 203, 200]), car(bodies, [660, 203, 200]));
            let mid = scale(add(the(bodies, a).pos, the(bodies, b).pos), 0.5);
            let (here, there) = (bodies.world_point_to_body_local(a, mid).unwrap(), bodies.world_point_to_body_local(b, mid).unwrap());
            assert_ne!(bodies.add_fixed(a, b, here, there, 0.0, 0.0, 0.0, 0.0), 0);
            vec![a, b]
        });
        while_anything_moves(600);
        let stood: Vec<f32> = ids.iter().map(|&id| {
            let (at, asleep) = now_of(id);
            assert!(asleep, "the cars sleep on the fine road (island: {island})");
            at[1]
        }).collect();
        crate::INSTANCE.with_borrow_mut(|i| {
            let bodies = crate::moving(i);
            let reach: Vec<Aabb> = ids.iter().map(|&id| the(bodies, id).aabb()).collect();
            if island {
                let (a, b) = (the(bodies, ids[0]).island_id, the(bodies, ids[1]).island_id);
                assert!(a != 0 && a == b, "the two sleep in one island ({a}, {b})");
                assert!(bodies.origin.cell(reach[0].max)[0] < 640 && bodies.origin.cell(reach[1].min)[0] >= 640, "one wholly over T1, the other wholly over T2");
            } else {
                let c = bodies.origin.cell(the(bodies, ids[0]).pos)[0];
                assert!(c < 640 && bodies.origin.cell(reach[0].max)[0] >= 640, "the car's middle is over T1 ({c}), its back over T2");
            }
        });
        assert_eq!(crate::bay_drop(0, 0, 10), 2);
        assert_eq!(crate::bay_drop(640, 0, 10), 1);
        pack_comes(&flat_bay_pack(0, 0, 10, 65, 200));
        while_anything_moves(600);
        for (&id, &y) in ids.iter().zip(&stood) {
            let (at, asleep) = now_of(id);
            assert!(asleep && at[1] == y, "only T1's fine pack back, car {id} sleeps where it stood (island: {island}; {y:.2}, now {:.2}, asleep: {asleep})", at[1]);
        }
        pack_comes(&flat_bay_pack(640, 0, 10, 65, 200));
        assert!(while_anything_moves(600) > 0, "T2's pack back too, they are woken");
        for (&id, &y) in ids.iter().zip(&stood) {
            let (at, asleep) = now_of(id);
            assert!(asleep && (at[1] - y).abs() < 0.1, "and car {id} sleeps where it stood (island: {island}; {y:.2}, now {:.2})", at[1]);
        }
        crate::INSTANCE.with_borrow_mut(|i| assert_eq!((crate::moving(i).asleep_unsupported(), crate::moving(i).unjudged), (0, 0)));
    }
}

/// A car parked on its fine tile, the tile let go, and then an edit near it over the road (one of nothing, as a blast
/// told from elsewhere may be) and a look at the sleepers: the look had the solver make the sector the car stands in
/// from the coarse pack, two metres lower, and keep it. When the fine pack came again the car was woken onto that
/// kept sector and came down nine cells into the road. The columns are forgotten whatever pack comes, and the look
/// does not ask the ground under a sleeper over a column whose fine pack is not held (#424 review).
#[test]
fn a_sleeper_whose_fine_pack_comes_again_does_not_fall_onto_coarse_ground_kept_meanwhile() {
    struct ClearBay;
    impl Drop for ClearBay {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }
    let _guard = ClearBay;
    crate::world_forget();
    crate::bay::clear();
    crate::bay_begin();
    pack_comes(&flat_bay_pack(0, 0, 10, 65, 200));
    pack_comes(&flat_bay_pack(0, 0, 20, 33, 180));
    let id = crate::INSTANCE.with_borrow_mut(|i| car(crate::moving(i), [200, 203, 200]));
    while_anything_moves(600);
    let (at, asleep) = now_of(id);
    assert!(asleep, "the car sleeps on its fine tile");
    assert_eq!(crate::bay_drop(0, 0, 10), 1);
    crate::INSTANCE.with_borrow_mut(|i| {
        let bodies = crate::moving(i);
        let nothing = vec![Run { x0: 190, x1: 191, y: 201, z: 190, kind: 0 }, Run { x0: 250, x1: 251, y: 201, z: 225, kind: 0 }];
        bodies.ground.push(Edit::Runs(nothing), false, None);
        assert_eq!(bodies.asleep_unsupported_some(48), 0);
    });
    let (now, asleep) = now_of(id);
    assert!(asleep && now == at, "the car sleeps on where it stood");
    pack_comes(&flat_bay_pack(0, 0, 10, 65, 200));
    while_anything_moves(600);
    let (now, asleep) = now_of(id);
    assert!(asleep && (now[1] - at[1]).abs() < 0.1, "its fine pack back, the car sleeps where it stood ({:.2}, now {:.2}, asleep: {asleep})", at[1], now[1]);
    crate::INSTANCE.with_borrow_mut(|i| assert_eq!((crate::moving(i).asleep_unsupported(), crate::moving(i).unjudged), (0, 0)));
}

/// A plank asleep on a parked car's roof is retired cleanly to make room (#477, superseding #424's stopgap)
/// WITHOUT waking the parked car underneath — so even if the car's Bay tile was evicted, the car never falls to
/// coarse ground. Active mid-air debris (`flying`) is preserved while old sleeping debris is retired first, then
/// `flying` is retired on the next call, and the living car is never retired.
#[test]
fn what_sleeps_is_not_put_out_to_make_room() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = car(&mut bodies, low);
    steps(&mut bodies, 300);
    let roof = spot(&bodies, id)[1] as i32 + 4;
    let plank = body(&mut bodies, [10, 2, 6], WOOD, [low[0] + 16, roof + 3, low[2] + 6]);
    steps(&mut bodies, 900);
    assert!(the(&bodies, id).asleep && the(&bodies, plank).asleep, "the car and the plank on its roof sleep");
    let flying = body(&mut bodies, [2, 2, 2], BRICK, [X + 300, ROAD + 40, Z]);
    assert!(bodies.retire_oldest_debris(), "sleeping loose debris is retired first");
    assert!(!has(&bodies, plank) && has(&bodies, flying), "old sleeping plank goes before fresh flying debris");
    assert!(the(&bodies, id).asleep, "retiring the leaf plank on the roof does not wake the parked car");
    assert_eq!(bodies.asleep_unsupported(), 0);
    assert!(bodies.retire_oldest_debris(), "next call retires the awake loose piece");
    assert!(!has(&bodies, flying) && has(&bodies, id) && the(&bodies, id).asleep);
    assert!(!bodies.retire_oldest_debris(), "the living parked car is never retired");
}

/// The check on what hangs passes on what it cannot tell (`Unjudged`) of a body at a joint's other end: a crate
/// welded to a door that hangs on a hinge, and one on a taut rope under it, are no more told than the door is. Both
/// were counted as hanging with nothing under them (#424 review).
#[test]
fn what_hangs_from_a_body_on_a_hinge_is_told_apart_and_not_counted() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let door = body(&mut bodies, [8, 8, 1], STEEL, [X, ROAD + 60, Z]);
    assert_ne!(bodies.add_hinge(0, door, [X as f32, (ROAD + 64) as f32, Z as f32], [0.0, 1.0, 0.0], [i32::MIN; 3]), 0);
    let welded = body(&mut bodies, [4, 4, 4], STEEL, [X + 20, ROAD + 62, Z]);
    let mid = [(X + 14) as f32, (ROAD + 64) as f32, Z as f32 + 0.5];
    let (here, there) = (bodies.world_point_to_body_local(welded, mid).unwrap(), bodies.world_point_to_body_local(door, mid).unwrap());
    assert_ne!(bodies.add_fixed(welded, door, here, there, 0.0, 0.0, 0.0, 0.0), 0);
    let roped = body(&mut bodies, [4, 4, 4], STEEL, [X + 2, ROAD + 40, Z - 1]);
    let hook = add(the(&bodies, door).pos, [0.0, -3.5, 0.0]);
    let top = [hook[0], the(&bodies, roped).pos[1] + 2.0, hook[2]];
    let (hook, top) = (bodies.origin.told(hook), bodies.origin.told(top));
    assert_ne!(bodies.add_rope(door, roped, hook, top, 0.0, 0.0), 0);
    for id in [door, welded, roped] {
        of(&mut bodies, id).asleep = true;
    }
    assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 3), "the door on its hinge, and what is welded to it and hung under it, are told apart");
}

/// A parked car shoved along the road out of the way of one put where it stood (`hull::clear`) lets go of what sleeps
/// on it, as a world started again leaves them (asleep, and of no island): the plank on its roof wakes before any
/// step. It was left asleep in the air where the roof had been (#424 review).
#[test]
fn what_sleeps_on_a_car_shoved_out_of_the_way_wakes_before_any_step() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let striker = car(&mut bodies, low);
    let parked = car(&mut bodies, [low[0] + 50, low[1], low[2]]);
    steps(&mut bodies, 300);
    let roof = spot(&bodies, parked)[1] as i32 + 4;
    let plank = body(&mut bodies, [10, 2, 6], WOOD, [low[0] + 66, roof + 3, low[2] + 6]);
    steps(&mut bodies, 900);
    assert!(the(&bodies, parked).asleep && the(&bodies, plank).asleep, "the parked car and the plank on its roof sleep");
    for id in [parked, plank] {
        of(&mut bodies, id).island_id = 0;
    }
    let (at, was) = (spot(&bodies, striker), spot(&bodies, parked));
    let b = of(&mut bodies, striker);
    (b.vel, b.asleep) = ([300.0, 0.0, 0.0], false);
    let woken = car(&mut bodies, [low[0], low[1] + 60, low[2] + 200]);
    assert!(bodies.place(woken, [at[0] + 15.0, at[1] + 1.0, at[2]], [0.0, 0.0, 0.0, 1.0]));
    assert!(spot(&bodies, parked)[0] - was[0] > 10.0, "the parked car is shoved along the road ({:.1})", spot(&bodies, parked)[0] - was[0]);
    bodies.flush();
    bodies.advance(0.0);
    assert!(!the(&bodies, plank).asleep, "the plank that slept on its roof is awake before any step");
}

/// Someone asleep standing on a walkway a cell thick wakes when the walkway burns away under them: their box is four
/// cells over it, held up by their legs, and an edit wakes what is within two cells of it. They slept on in the air
/// (#424 review).
#[test]
fn someone_asleep_on_a_floor_that_goes_wakes() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let floor = |kind: Kind| -> Vec<Run> { (Z..Z + 5).map(|z| Run { x0: X, x1: X + 5, y: ROAD + 40, z, kind }).collect() };
    bodies.ground.push(Edit::Runs(floor(kind(CONCRETE, OWN))), false, None);
    let walker = person(&mut bodies, [X, ROAD + 41, Z + 1], 45.0);
    steps(&mut bodies, 600);
    let stood = spot(&bodies, walker)[1];
    assert!(the(&bodies, walker).asleep && stood > (ROAD + 41) as f32, "they sleep standing on the walkway, at {stood:.1}");
    bodies.change(floor(0));
    steps(&mut bodies, 240);
    assert!(spot(&bodies, walker)[1] < (ROAD + 30) as f32, "the walkway gone, they come down (at {:.1})", spot(&bodies, walker)[1]);
}

/// Item 1 (#477): taking the bottom out of a three-high sleeping stack wakes both middle and top in the same step
/// (even with `island_id == 0`, as after restore), and `lies()` walks past one hop so a loose plank propped on a
/// loose plank on a movable crate is not baked into static world cells.
#[test]
fn a_three_high_stack_wakes_all_the_way_up_and_two_hop_debris_is_not_baked() {
    // Part A: three-high restored stack, bottom removed (`take_out`) wakes middle and top immediately.
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let bottom = body(&mut bodies, [10, 6, 10], STEEL, [X, ROAD, Z]);
    let middle = body(&mut bodies, [8, 6, 8], STEEL, [X + 1, ROAD + 6, Z + 1]);
    let top = body(&mut bodies, [6, 6, 6], STEEL, [X + 2, ROAD + 12, Z + 2]);
    for id in [bottom, middle, top] {
        of(&mut bodies, id).persist_sleep = true;
    }
    steps(&mut bodies, 480);
    assert!([bottom, middle, top].iter().all(|&id| the(&bodies, id).asleep), "all three crates sleep in a stack");
    for id in [bottom, middle, top] {
        of(&mut bodies, id).island_id = 0;
    }
    let top_y = spot(&bodies, top)[1];
    let idx = bodies.list.iter().position(|b| b.id == bottom).unwrap();
    bodies.take_out(idx, false);
    assert!(!the(&bodies, middle).asleep && !the(&bodies, top).asleep, "taking out the bottom wakes both middle (asleep: {}) and top (asleep: {}) immediately", the(&bodies, middle).asleep, the(&bodies, top).asleep);
    steps(&mut bodies, 360);
    assert!(spot(&bodies, top)[1] < top_y - 4.5, "the top crate came down (from {top_y:.2} to {:.2})", spot(&bodies, top)[1]);

    // Part B: two-hop `lies()`: loose plank `lean` has one end on the road and the other on loose plank `mid`,
    // which lies on a `persist_sleep` crate (something that may move off). Neither `mid` nor `lean` may bake.
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let base = body(&mut bodies, [10, 6, 10], STEEL, [X, ROAD, Z]);
    of(&mut bodies, base).persist_sleep = true;
    steps(&mut bodies, 300);
    let mid = body(&mut bodies, [10, 2, 8], WOOD, [X, ROAD + 6, Z + 1]);
    steps(&mut bodies, 300);
    let lean = body(&mut bodies, [26, 1, 6], WOOD, [X + 6, ROAD + 10, Z + 2]);
    steps(&mut bodies, 720);
    assert!(has(&bodies, mid) && has(&bodies, lean), "two-hop loose plank stayed a body (mid: {}, lean: {}) rather than baking over a movable crate", has(&bodies, mid), has(&bodies, lean));
    assert!(the(&bodies, lean).asleep && the(&bodies, mid).asleep && the(&bodies, base).asleep, "the base, mid plank, and leaning plank sleep together");
    let base_idx = bodies.list.iter().position(|b| b.id == base).unwrap();
    bodies.take_out(base_idx, false);
    assert!(!the(&bodies, mid).asleep && !the(&bodies, lean).asleep, "removing base wakes both mid and lean");
    steps(&mut bodies, 480);
    assert!(!any_solid(&mut bodies, [X - 4, ROAD + 3, Z - 4], [X + 40, ROAD + 20, Z + 14]), "base gone, nothing of mid or lean was baked above the road");
}

/// Item 2 (#477): `Bodies::asleep_unsupported` catches mutual-support cycles in mid-air, unsupported sleepers that
/// previously hid in `unjudged` (multiple slack ropes, slack rope from an unjudged body, non-vertical free hinge
/// off-plumb, free vertical slider), and ceiling-only overlap, while treating a truly buried sleeper (solid world
/// underneath its underside and on top) as held.
#[test]
fn detector_catches_mutual_support_unjudged_gaps_and_ceiling_only_while_keeping_buried_held() {
    // 1. Two sleeping crates vouching for each other in mid-air with nothing under either.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let a = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 40, Z]);
        let b = body(&mut bodies, [4, 4, 4], STEEL, [X + 3, ROAD + 40, Z]);
        for id in [a, b] {
            of(&mut bodies, id).asleep = true;
        }
        assert_eq!(bodies.asleep_unsupported(), 2, "two crates mutually supporting each other in mid-air are both reported");
    }

    // 2a. Two slack ropes to the world (previously `mine.len() > 1` -> `Unjudged`, never reported).
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 40, Z]);
        assert_ne!(bodies.add_rope(0, c, [(X + 1) as f32, (ROAD + 64) as f32, (Z + 2) as f32], [(X + 1) as f32, (ROAD + 44) as f32, (Z + 2) as f32], 40.0, 0.0), 0);
        assert_ne!(bodies.add_rope(0, c, [(X + 3) as f32, (ROAD + 64) as f32, (Z + 2) as f32], [(X + 3) as f32, (ROAD + 44) as f32, (Z + 2) as f32], 40.0, 0.0), 0);
        of(&mut bodies, c).asleep = true;
        assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (1, 0), "a sleeper on two slack ropes is reported, not hidden as unjudged");
    }

    // 2b. A slack rope attached to an unjudged body (vertical hinged door) is reported.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let door = body(&mut bodies, [8, 8, 1], STEEL, [X, ROAD + 60, Z]);
        assert_ne!(bodies.add_hinge(0, door, [X as f32, (ROAD + 64) as f32, Z as f32], [0.0, 1.0, 0.0], [i32::MIN; 3]), 0);
        let roped = body(&mut bodies, [4, 4, 4], STEEL, [X + 2, ROAD + 40, Z - 1]);
        let hook = add(the(&bodies, door).pos, [0.0, -3.5, 0.0]);
        let top = [hook[0], the(&bodies, roped).pos[1] + 2.0, hook[2]];
        let (hook, top) = (bodies.origin.told(hook), bodies.origin.told(top));
        assert_ne!(bodies.add_rope(door, roped, hook, top, 40.0, 0.0), 0);
        for id in [door, roped] {
            of(&mut bodies, id).asleep = true;
        }
        assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (1, 1), "slack rope under an unjudged door is reported while the door stays unjudged");
    }

    // 2c. A free horizontal hinge sticking out sideways off-plumb, and a free vertical slider in mid-air.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let flap = body(&mut bodies, [10, 2, 4], STEEL, [X, ROAD + 40, Z]);
        assert_ne!(bodies.add_hinge(0, flap, [X as f32, (ROAD + 41) as f32, (Z + 2) as f32], [0.0, 0.0, 1.0], [i32::MIN; 3]), 0);
        let rail = body(&mut bodies, [4, 4, 4], STEEL, [X + 40, ROAD + 40, Z]);
        let p = the(&bodies, rail).pos;
        let local_a = bodies.world_point_to_body_local(0, p).unwrap();
        let local_b = bodies.world_point_to_body_local(rail, p).unwrap();
        let j = crate::joints::Joint::slider(0, rail, local_a, local_b, crate::joints::SliderJoint::new([0.0, 1.0, 0.0]));
        bodies.joints.add(j);
        for id in [flap, rail] {
            of(&mut bodies, id).asleep = true;
        }
        assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (2, 0), "horizontal free hinge off-plumb and free vertical slider are both reported");
    }

    // 3a. Ceiling-only contact (top grazes ceiling, air underneath) is a miss -> reported.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let ceiling: Vec<Run> = (ROAD + 44..ROAD + 46).flat_map(|y| (Z - 2..Z + 8).map(move |z| Run { x0: X - 2, x1: X + 8, y, z, kind: kind(CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(ceiling), false, None);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 40, Z]);
        of(&mut bodies, c).asleep = true;
        assert_eq!(bodies.asleep_unsupported(), 1, "a sleeper touching only a ceiling with air underneath is unsupported");
    }

    // 3b. Truly buried sleeper (solid world cells underneath its underside and on top) is a real hold -> 0.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let block: Vec<Run> = (ROAD..ROAD + 12).flat_map(|y| (Z - 4..Z + 8).map(move |z| Run { x0: X - 4, x1: X + 8, y, z, kind: kind(CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(block), false, None);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 4, Z]);
        of(&mut bodies, c).asleep = true;
        assert_eq!(bodies.asleep_unsupported(), 0, "a sleeper buried in solid world cells has solid ground beneath its underside and is held");
    }
}

/// Item 3 (#477): a flood arriving under a sleeping wood crate wakes it so it floats, while a dry sleeper outside
/// the flood stays asleep.
#[test]
fn a_flood_wakes_a_sleeping_wood_crate_and_floats_it() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    // Concrete basin around [X - 20 .. X + 24, Z - 10 .. Z + 10], walls 10 cells tall so water pools deeply.
    let mut walls = Vec::new();
    for y in ROAD..ROAD + 10 {
        for z in Z - 10..Z + 10 {
            walls.push(Run { x0: X - 22, x1: X - 20, y, z, kind: kind(CONCRETE, OWN) });
            walls.push(Run { x0: X + 24, x1: X + 26, y, z, kind: kind(CONCRETE, OWN) });
        }
        for z in [Z - 12, Z - 11, Z + 10, Z + 11] {
            walls.push(Run { x0: X - 22, x1: X + 26, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(walls), false, None);

    let flooded = body(&mut bodies, [4, 4, 4], WOOD, [X + 8, ROAD, Z - 2]);
    let dry = body(&mut bodies, [4, 4, 4], WOOD, [X + 60, ROAD, Z - 2]);
    for id in [flooded, dry] {
        of(&mut bodies, id).persist_sleep = true;
    }
    steps(&mut bodies, 360);
    assert!(the(&bodies, flooded).asleep && the(&bodies, dry).asleep, "both wood crates sleep on the road");
    let was_y = spot(&bodies, flooded)[1];

    // Pour water at the far end of the basin so it flows over the floor and floods the sleeping wood crate.
    assert!(bodies.water.pour_at(&mut bodies.ground, X - 12, ROAD + 1, Z, 6000.0, crate::water::FRESH));
    for _ in 0..300 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let now_y = spot(&bodies, flooded)[1];
    let depth = bodies.water.depth_at((X + 10) as f32, Z as f32);
    assert!(depth > 3.0, "the flood reached the crate (depth {depth:.2})");
    assert!(!the(&bodies, flooded).asleep && now_y > was_y + 0.8, "the flood woke the wood crate and floated it (asleep: {}, y {was_y:.2} -> {now_y:.2}, depth {depth:.2})", the(&bodies, flooded).asleep);
    assert!(the(&bodies, dry).asleep, "the dry crate outside the basin stayed asleep");
    assert_eq!(bodies.asleep_unsupported(), 0);
}

/// Item 4 (#477): a body on a slack rope (or an off-plumb taut mooring rope) does not sleep unless supported by
/// ground/bodies; a body on a slack rope resting on the road sleeps where it rests; and a body dropped on a slack
/// rope sleeps only once the rope is taut, plumb, and still.
#[test]
fn a_body_on_a_slack_rope_does_not_sleep_unless_supported_and_taut_rope_does_not_sleep_off_plumb() {
    // 1. Afloat on a slack rope -> must NOT sleep.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        bodies.set_env(Some((ROAD + 30) as f32), 0.0);
        let wood = body(&mut bodies, [4, 4, 4], WOOD, [X, ROAD + 28, Z]);
        of(&mut bodies, wood).persist_sleep = true;
        assert_ne!(bodies.add_rope(0, wood, [(X + 2) as f32, (ROAD + 50) as f32, (Z + 2) as f32], [(X + 2) as f32, (ROAD + 32) as f32, (Z + 2) as f32], 50.0, 0.0), 0);
        steps(&mut bodies, 480);
        assert!(!the(&bodies, wood).asleep, "wood afloat on a slack rope must not sleep");
    }

    // 2. Afloat on a taut horizontal (off-plumb) rope -> must NOT sleep.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        bodies.set_env(Some((ROAD + 30) as f32), 0.0);
        let wood = body(&mut bodies, [4, 4, 4], WOOD, [X + 40, ROAD + 28, Z]);
        of(&mut bodies, wood).persist_sleep = true;
        assert_ne!(bodies.add_rope(0, wood, [(X + 20) as f32, (ROAD + 30) as f32, (Z + 2) as f32], [(X + 40) as f32, (ROAD + 30) as f32, (Z + 2) as f32], 20.0, 0.0), 0);
        steps(&mut bodies, 480);
        assert!(!the(&bodies, wood).asleep, "wood afloat on a horizontal taut rope must not sleep");
    }

    // 3. Resting on the road with a slack rope -> sleeps where it rests.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let crate_ = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD, Z]);
        of(&mut bodies, crate_).persist_sleep = true;
        assert_ne!(bodies.add_rope(0, crate_, [(X + 2) as f32, (ROAD + 40) as f32, (Z + 2) as f32], [(X + 2) as f32, (ROAD + 4) as f32, (Z + 2) as f32], 80.0, 0.0), 0);
        steps(&mut bodies, 360);
        assert!(the(&bodies, crate_).asleep, "a crate resting on the road with a slack rope sleeps there");
    }

    // 4. Dropped on a slack rope in air -> does not sleep until taut, plumb, and still.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let crate_ = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 60, Z]);
        of(&mut bodies, crate_).persist_sleep = true;
        let hook = [(X + 2) as f32, (ROAD + 80) as f32, (Z + 2) as f32];
        assert_ne!(bodies.add_rope(0, crate_, hook, [hook[0], (ROAD + 64) as f32, hook[2]], 30.0, 0.0), 0);
        for _ in 0..2400 {
            steps(&mut bodies, 1);
            if the(&bodies, crate_).asleep {
                break;
            }
        }
        assert!(the(&bodies, crate_).asleep, "after catching on the rope and damping out, it hangs taut and sleeps");
        assert!(spot(&bodies, crate_)[1] < (ROAD + 52) as f32, "it fell to the taut length before sleeping (at {:.2})", spot(&bodies, crate_)[1]);
    }
}

/// Step-cost benchmark (#477): 200 sleeping bodies plus a flood, run alone in release:
///   cargo test --release --lib what_200_sleepers_and_a_flood_cost -- --ignored --nocapture
#[test]
#[ignore = "cost measurement: run alone, in release"]
fn what_200_sleepers_and_a_flood_cost() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    // A basin holding 20 of the 200 crates, while 180 sleep dry outside.
    let mut walls = Vec::new();
    for y in ROAD..ROAD + 10 {
        for z in Z - 20..Z + 20 {
            walls.push(Run { x0: X - 22, x1: X - 20, y, z, kind: kind(CONCRETE, OWN) });
            walls.push(Run { x0: X + 40, x1: X + 42, y, z, kind: kind(CONCRETE, OWN) });
        }
        for z in [Z - 22, Z - 21, Z + 20, Z + 21] {
            walls.push(Run { x0: X - 22, x1: X + 42, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(walls), false, None);
    for k in 0..20 {
        let id = body(&mut bodies, [4, 4, 4], STEEL, [X + 8 * (k % 5), ROAD, Z - 16 + 8 * (k / 5)]);
        of(&mut bodies, id).persist_sleep = true;
    }
    for k in 0..180 {
        let id = body(&mut bodies, [4, 4, 4], STEEL, [X + 60 + 8 * (k % 15), ROAD, Z - 40 + 8 * (k / 15)]);
        of(&mut bodies, id).persist_sleep = true;
    }
    for _ in 0..1200 {
        if bodies.busy() == 0 {
            break;
        }
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    assert_eq!(bodies.busy(), 0, "all 200 bodies sleep before the flood");
    assert!(bodies.water.pour_at(&mut bodies.ground, X - 12, ROAD + 1, Z, 12000.0, crate::water::FRESH));
    let mut times: Vec<f64> = (0..180).map(|_| {
        bodies.out.clear();
        let t0 = std::time::Instant::now();
        bodies.advance(1.0 / 60.0);
        t0.elapsed().as_secs_f64() * 1000.0
    }).collect();
    let mean = times.iter().sum::<f64>() / times.len() as f64;
    times.sort_by(f64::total_cmp);
    eprintln!(
        "200 sleepers + flood (180 calls): mean {mean:.4} ms, median {:.4} ms, p95 {:.4} ms, max {:.4} ms (wet {}, awake {})",
        times[times.len() / 2],
        times[times.len() * 95 / 100],
        times[times.len() - 1],
        bodies.water.wet(),
        bodies.list.iter().filter(|b| !b.asleep).count(),
    );
}

/// Flag 1 (#477 review): `asleep_unsupported` runs in O(V + E) without exponential DFS blowup on overlapping
/// mid-air clusters (18 crates `3x3x2`) and valid stacks on unjudged joints (12 crates on a hinged door).
#[test]
fn detector_scales_linearly_on_midair_clusters_and_hinged_door_piles() {
    // 1. 18 mid-air crates (3x3x2): all 18 hang, completes in < 2 ms in release.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        for i in 0..3 {
            for j in 0..3 {
                for k in 0..2 {
                    let id = body(&mut bodies, [4, 4, 4], STEEL, [X + 3 * i, ROAD + 40 + 3 * j, Z + 3 * k]);
                    of(&mut bodies, id).asleep = true;
                }
            }
        }
        bodies.broadphase_stale = true;
        let t0 = std::time::Instant::now();
        let hanging = bodies.asleep_unsupported();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(hanging, 18, "all 18 mid-air crates must be reported as unsupported");
        #[cfg(not(debug_assertions))]
        assert!(ms < 2.0, "18 mid-air crates took {ms:.3} ms (expected < 2 ms)");
        eprintln!("18 mid-air crates (3x3x2): hanging={hanging}, {ms:.4} ms");
    }

    // 2. 12 crates (2x3x2) stacked on a vertical hinged door: 0 hanging, 13 unjudged, completes in < 2 ms in release.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let door = body(&mut bodies, [12, 2, 12], STEEL, [X, ROAD + 40, Z]);
        assert_ne!(bodies.add_hinge(0, door, [X as f32, (ROAD + 41) as f32, Z as f32], [0.0, 1.0, 0.0], [i32::MIN; 3]), 0);
        of(&mut bodies, door).asleep = true;
        for i in 0..2 {
            for j in 0..3 {
                for k in 0..2 {
                    let id = body(&mut bodies, [4, 4, 4], STEEL, [X + 3 * i, ROAD + 42 + 3 * j, Z + 3 * k]);
                    of(&mut bodies, id).asleep = true;
                }
            }
        }
        bodies.broadphase_stale = true;
        let t0 = std::time::Instant::now();
        let hanging = bodies.asleep_unsupported();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!((hanging, bodies.unjudged), (0, 13), "door + 12 crates on hinged door must be 0 hanging, 13 unjudged");
        #[cfg(not(debug_assertions))]
        assert!(ms < 2.0, "12 crates on hinged door took {ms:.3} ms (expected < 2 ms)");
        eprintln!("12 crates on hinged door: hanging={hanging}, unjudged={}, {ms:.4} ms", bodies.unjudged);
    }
}

/// Flag 2 (#477 review): (a) sunken steel crates in continuous hose/river flow settle and stay asleep with 0 thrash
/// resets while buoyant wood crates in the same rising flood still wake and float; (b) 9 small pours outside a
/// settled walled pool do not falsely wake sleepers inside the still pool when `DirtyBox`es merge past `DIRTY_CAP`.
#[test]
fn continuous_water_flow_does_not_thrash_sunken_sleepers_and_merged_dirty_boxes_do_not_false_wake() {
    let build_basin = |bodies: &mut Bodies, open_end: bool| {
        let mut walls = Vec::new();
        for y in ROAD..ROAD + 10 {
            for z in Z - 20..Z + 20 {
                walls.push(Run { x0: X - 22, x1: X - 20, y, z, kind: kind(CONCRETE, OWN) });
                if !open_end {
                    walls.push(Run { x0: X + 40, x1: X + 42, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            for z in [Z - 22, Z - 21, Z + 20, Z + 21] {
                walls.push(Run { x0: X - 22, x1: X + if open_end { 140 } else { 42 }, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(walls), false, None);
    };

    // Part A1: continuous river flow (open channel) over a sunken steel crate over 30 s -> 0 thrash resets after settling.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        build_basin(&mut bodies, true);
        let s1 = body(&mut bodies, [4, 4, 4], STEEL, [X + 24, ROAD, Z]);
        of(&mut bodies, s1).persist_sleep = true;
        for _ in 0..300 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!(the(&bodies, s1).asleep, "steel crate sleeps before river starts");
        let mut resets = 0u32;
        let mut wakes = 0u32;
        let mut prev_asleep = true;
        let mut prev_still = 0.0f32;
        for s in 0..1800 {
            if s % 2 == 0 {
                bodies.water.pour_at(&mut bodies.ground, X - 12, ROAD + 1, Z, 30.0, crate::water::FRESH);
            }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let now_asleep = the(&bodies, s1).asleep;
            let st = the(&bodies, s1).still;
            if s >= 600 {
                if prev_asleep && !now_asleep {
                    wakes += 1;
                }
                if prev_still >= 0.25 && st == 0.0 && !now_asleep {
                    resets += 1;
                }
            }
            prev_asleep = now_asleep;
            prev_still = st;
        }
        assert!(bodies.water.depth_at((X + 26) as f32, (Z + 2) as f32) > 0.2, "river reached steel crate");
        assert!(the(&bodies, s1).asleep, "sunken steel crate stays asleep in steady river");
        assert_eq!((wakes, resets), (0, 0), "sunken steel crate must not sleep/wake thrash in river (wakes={wakes}, resets={resets})");
    }

    // Part A2: continuous hose into closed basin with sunken steel crates + buoyant wood crates -> steel stays asleep
    // with 0 thrash resets while rising flood wakes and floats wood crates!
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        build_basin(&mut bodies, false);
        let steel = body(&mut bodies, [4, 4, 4], STEEL, [X + 12, ROAD, Z - 4]);
        let wood = body(&mut bodies, [4, 4, 4], WOOD, [X + 12, ROAD, Z + 8]);
        for id in [steel, wood] {
            of(&mut bodies, id).persist_sleep = true;
        }
        for _ in 0..300 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if bodies.busy() == 0 {
                break;
            }
        }
        assert!(the(&bodies, steel).asleep && the(&bodies, wood).asleep);
        let wood_y0 = spot(&bodies, wood)[1];
        assert!(bodies.water.pour_at(&mut bodies.ground, X - 12, ROAD + 1, Z, 300.0, crate::water::FRESH));
        let mut steel_thrash = 0u32;
        let mut prev_still = 0.0f32;
        for s in 0..1800 {
            if s % 2 == 0 {
                bodies.water.pour_at(&mut bodies.ground, X - 12, ROAD + 1, Z, 30.0, crate::water::FRESH);
            }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let st = the(&bodies, steel).still;
            if s >= 600 && prev_still >= 0.25 && st == 0.0 && !the(&bodies, steel).asleep {
                steel_thrash += 1;
            }
            prev_still = st;
        }
        assert!(the(&bodies, steel).asleep && steel_thrash == 0, "steel stays asleep in rising hose basin (asleep={}, thrash={steel_thrash})", the(&bodies, steel).asleep);
        assert!(!the(&bodies, wood).asleep && spot(&bodies, wood)[1] > wood_y0 + 1.0, "rising hose basin wakes and floats wood (asleep={}, y {:.2}->{:.2})", the(&bodies, wood).asleep, wood_y0, spot(&bodies, wood)[1]);
    }

    // Part B: 9 small pours outside a settled walled pool force DIRTY_CAP=8 merge across the pool; all 5 sleepers in
    // the untouched still pool stay asleep.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let mut walls = Vec::new();
        for y in ROAD..ROAD + 6 {
            for z in Z - 10..Z + 10 {
                walls.push(Run { x0: X - 12, x1: X - 10, y, z, kind: kind(CONCRETE, OWN) });
                walls.push(Run { x0: X + 30, x1: X + 32, y, z, kind: kind(CONCRETE, OWN) });
            }
            for z in [Z - 12, Z - 11, Z + 10, Z + 11] {
                walls.push(Run { x0: X - 12, x1: X + 32, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(walls), false, None);
        let mut steels = Vec::new();
        for k in 0..5 {
            let id = body(&mut bodies, [4, 4, 4], STEEL, [X - 4 + 6 * k, ROAD, Z - 2]);
            of(&mut bodies, id).persist_sleep = true;
            steels.push(id);
        }
        assert!(bodies.water.pour_at(&mut bodies.ground, X + 10, ROAD + 1, Z, 3000.0, crate::water::FRESH));
        for _ in 0..1800 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if bodies.busy() == 0 && !bodies.water.flowing() {
                break;
            }
        }
        assert!(steels.iter().all(|&id| the(&bodies, id).asleep), "all 5 steel crates sleep in the settled pool");
        let spots = [
            (X - 18, Z), (X + 38, Z),
            (X - 120, Z - 120), (X + 140, Z - 120), (X - 120, Z + 120),
            (X + 140, Z + 120), (X, Z - 140), (X, Z + 140), (X + 160, Z),
        ];
        for (px, pz) in spots {
            bodies.water.pour_at(&mut bodies.ground, px, ROAD + 1, pz, 8.0, crate::water::FRESH);
        }
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let asleep_after = steels.iter().filter(|&&id| the(&bodies, id).asleep).count();
        assert_eq!(asleep_after, 5, "9 pours outside a walled pool must not wake sleepers in the untouched still pool ({asleep_after}/5 asleep)");
    }
}

/// Flag 3 (#477 review): multi-floor water lookup checks layers intersecting `[lo[1], hi[1]]`, so an overhead roof
/// puddle neither hides a ground-floor flood nor wakes a dry sleeper underneath a roof-only pour.
#[test]
fn multi_floor_water_wakes_ground_flood_under_roof_puddle_and_ignores_roof_only_pour() {
    // Part A: watertight roof deck at ROAD+5 (puddle floor ROAD+6 == crate hi[1]+2.0) holds a settled puddle;
    // ground-floor flood arrives under it and wakes + floats the ground-floor wood crate.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let mut walls = Vec::new();
        for y in ROAD..ROAD + 9 {
            for z in Z - 10..Z + 10 {
                walls.push(Run { x0: X - 22, x1: X - 20, y, z, kind: kind(CONCRETE, OWN) });
                walls.push(Run { x0: X + 24, x1: X + 26, y, z, kind: kind(CONCRETE, OWN) });
            }
            for z in [Z - 12, Z - 11, Z + 10, Z + 11] {
                walls.push(Run { x0: X - 22, x1: X + 26, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        for z in Z - 8..Z + 8 {
            walls.push(Run { x0: X + 2, x1: X + 18, y: ROAD + 5, z, kind: kind(CONCRETE, OWN) });
        }
        for y in ROAD + 6..ROAD + 9 {
            for z in Z - 8..Z + 8 {
                walls.push(Run { x0: X + 2, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
                walls.push(Run { x0: X + 16, x1: X + 18, y, z, kind: kind(CONCRETE, OWN) });
            }
            for z in [Z - 8, Z - 7, Z + 6, Z + 7] {
                walls.push(Run { x0: X + 2, x1: X + 18, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(walls), false, None);

        let crate_ = body(&mut bodies, [4, 4, 4], WOOD, [X + 8, ROAD, Z - 2]);
        of(&mut bodies, crate_).persist_sleep = true;
        assert!(bodies.water.pour_at(&mut bodies.ground, X + 10, ROAD + 7, Z, 300.0, crate::water::FRESH));
        for _ in 0..600 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!(the(&bodies, crate_).asleep, "ground-floor wood crate sleeps under roof puddle");
        let y_before = spot(&bodies, crate_)[1];
        assert!(bodies.water.pour_at(&mut bodies.ground, X - 12, ROAD + 1, Z, 6000.0, crate::water::FRESH));
        for _ in 0..300 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let y_after = spot(&bodies, crate_)[1];
        assert!(!the(&bodies, crate_).asleep && y_after > y_before + 0.5, "ground-floor flood under roof puddle must wake and float ground crate (asleep={}, y {y_before:.2}->{y_after:.2})", the(&bodies, crate_).asleep);
    }

    // Part B: dry sleeper under a roof slab at ROAD+4 (roof floor ROAD+5 == crate hi[1]+1.0); water poured ONLY on
    // the roof must NOT wake the dry sleeper underneath.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let roof: Vec<Run> = (Z - 6..Z + 6).map(|z| Run { x0: X + 4, x1: X + 16, y: ROAD + 4, z, kind: kind(CONCRETE, OWN) }).collect();
        bodies.ground.push(Edit::Runs(roof), false, None);
        let crate_ = body(&mut bodies, [4, 4, 4], WOOD, [X + 8, ROAD, Z - 2]);
        of(&mut bodies, crate_).persist_sleep = true;
        for _ in 0..300 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!(the(&bodies, crate_).asleep);
        assert!(bodies.water.pour_at(&mut bodies.ground, X + 10, ROAD + 6, Z, 200.0, crate::water::FRESH));
        for _ in 0..60 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!(the(&bodies, crate_).asleep, "roof-only water pour must not wake dry crate underneath");
    }
}

/// Flag 4 (#477 review): `propagate_wakes` wakes all partner bodies across >32 waking islands in the same step
/// without dropping islands past 32.
#[test]
fn propagate_wakes_wakes_all_partners_past_32_islands() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let mut pairs = Vec::new();
    for k in 0..40 {
        let z = Z - 150 + 8 * k;
        let a = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD, z]);
        let b = body(&mut bodies, [4, 4, 4], STEEL, [X + 5, ROAD, z]);
        of(&mut bodies, b).pos[0] -= 0.4;
        for id in [a, b] {
            of(&mut bodies, id).persist_sleep = true;
        }
        let key = if a < b { (a, b) } else { (b, a) };
        bodies.recent_contacts.insert(key, Meeting { left: 200, end_on: false, struck: false });
        pairs.push((a, b));
    }
    for _ in 0..120 {
        bodies.out.clear();
        bodies.advance(STEP);
        if bodies.busy() == 0 {
            break;
        }
    }
    assert_eq!(pairs.iter().filter(|&&(a, b)| the(&bodies, a).island_id != 0 && the(&bodies, a).island_id == the(&bodies, b).island_id).count(), 40);
    // Stir ONLY the `a` crates (missing `b` at X+4.6..X+8.6).
    bodies.stir([X - 5, ROAD, Z - 160], [X - 3, ROAD + 4, Z + 200]);
    assert_eq!(pairs.iter().filter(|&&(_, b)| !the(&bodies, b).asleep).count(), 0, "stir itself only touched `a`");
    bodies.out.clear();
    bodies.advance(STEP);
    let left_asleep_b = pairs.iter().filter(|&&(_, b)| the(&bodies, b).asleep).count();
    assert_eq!(left_asleep_b, 0, "all 40 partner crates must wake in the same step ({left_asleep_b}/40 stranded asleep)");
}

/// Flag 5 (#477 review): a T-shaped body resting by its top flange on two ledges (contacts above COM) reads as held
/// (`asleep_unsupported == 0`). That a body touching only a ceiling is still reported is held by
/// `detector_catches_mutual_support_unjudged_gaps_and_ceiling_only_while_keeping_buried_held` (3a).
#[test]
fn top_flange_ledge_sleeper_is_held() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let mut ledges = Vec::new();
    for y in ROAD + 18..ROAD + 20 {
        for z in Z - 4..Z + 12 {
            ledges.push(Run { x0: X - 4, x1: X + 3, y, z, kind: kind(CONCRETE, OWN) });
            ledges.push(Run { x0: X + 9, x1: X + 16, y, z, kind: kind(CONCRETE, OWN) });
        }
    }
    bodies.ground.push(Edit::Runs(ledges), false, None);
    let size = [12, 10, 4];
    let mut cells = vec![0u16; size[0] * size[1] * size[2]];
    for y in 0..size[1] {
        for z in 0..size[2] {
            for x in 0..size[0] {
                let k = if y >= 8 {
                    kind(CONCRETE, OWN)
                } else if x >= 4 && x < 8 {
                    kind(STEEL, OWN)
                } else {
                    0
                };
                cells[x + size[0] * (y + size[1] * z)] = k;
            }
        }
    }
    let id = bodies.next;
    bodies.next += 1;
    let mut b = Body::new(id, cells, size, [X, ROAD + 12, Z]).seat(bodies.origin);
    b.persist_sleep = true;
    bodies.list.push(b);
    for _ in 0..600 {
        bodies.out.clear();
        bodies.advance(STEP);
        if bodies.busy() == 0 {
            break;
        }
    }
    assert!(the(&bodies, id).asleep, "T-shaped ledge body sleeps");
    assert!(spot(&bodies, id)[1] < (ROAD + 19) as f32, "COM sits below the ledges ({:.2})", spot(&bodies, id)[1]);
    assert_eq!(bodies.asleep_unsupported(), 0, "top-flange ledge support must not false-positive");
}

/// Flag 6 (#477 review): (a) a body hanging on a taut rope from a wall hook resting still against the wall sleeps
/// cleanly with `asleep_unsupported == 0`; (b) two diagonal taut ropes reject a body frozen far perpendicular to
/// their XZ segment even inside their AABB.
#[test]
fn wall_hook_rope_sleeps_against_wall_and_diagonal_ropes_reject_off_plumb_aabb() {
    // Part A: wall-hook rope resting against vertical concrete wall sleeps and reads as held.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let wall: Vec<Run> = (ROAD..ROAD + 70).flat_map(|y| (Z - 10..Z + 14).map(move |z| Run { x0: X + 4, x1: X + 6, y, z, kind: kind(CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X - 1, ROAD + 20, Z]);
        of(&mut bodies, c).persist_sleep = true;
        let hook = [(X + 4) as f32, (ROAD + 40) as f32, (Z + 2) as f32];
        assert_ne!(bodies.add_rope(0, c, hook, [(X + 1) as f32, (ROAD + 24) as f32, (Z + 2) as f32], 16.5, 0.0), 0);
        for _ in 0..3600 {
            bodies.out.clear();
            bodies.advance(STEP);
            if the(&bodies, c).asleep {
                break;
            }
        }
        assert!(the(&bodies, c).asleep, "crate on wall-hook rope resting still against wall must sleep");
        assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 0), "wall-hook rope sleeper reads as held");
    }

    // Part B: two diagonal upward ropes with body frozen inside their XZ AABB but far perpendicular to their plane.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X - 10, ROAD + 40, Z + 6]);
        let p = spot(&bodies, c);
        let a1 = [(X - 10) as f32, (ROAD + 56) as f32, (Z - 10) as f32];
        let a2 = [(X + 10) as f32, (ROAD + 56) as f32, (Z + 10) as f32];
        let top = [p[0], p[1] + 2.0, p[2]];
        assert_ne!(bodies.add_rope(0, c, a1, top, 0.0, 0.0), 0);
        assert_ne!(bodies.add_rope(0, c, a2, top, 0.0, 0.0), 0);
        of(&mut bodies, c).asleep = true;
        assert_eq!(bodies.asleep_unsupported(), 1, "two diagonal ropes must reject a body frozen far perpendicular to their XZ segment");
    }
}

/// Flag 7 (#477 review): `DistanceJoint::rod` (`min_dist > 0`) holding a body from below agrees between `settle` and
/// `asleep_unsupported` (sleeps with `asleep_unsupported == 0`).
#[test]
fn rod_struts_from_below_sleep_without_false_unsupported() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let c = body(&mut bodies, [6, 4, 6], STEEL, [X, ROAD + 30, Z]);
    of(&mut bodies, c).persist_sleep = true;
    let p = the(&bodies, c).pos;
    let a1 = bodies.origin.heard([(X - 4) as f32, (ROAD + 10) as f32, (Z + 3) as f32]);
    let a2 = bodies.origin.heard([(X + 10) as f32, (ROAD + 10) as f32, (Z + 3) as f32]);
    let b1 = [p[0] - 2.0, p[1] - 2.0, p[2]];
    let b2 = [p[0] + 2.0, p[1] - 2.0, p[2]];
    let d1 = dot(sub(b1, a1), sub(b1, a1)).sqrt();
    let d2 = dot(sub(b2, a2), sub(b2, a2)).sqrt();
    let l1 = bodies.world_point_to_body_local(c, b1).unwrap();
    let l2 = bodies.world_point_to_body_local(c, b2).unwrap();
    bodies.joints.add(crate::joints::Joint::distance(0, c, a1, l1, crate::joints::DistanceJoint::rod(d1)));
    bodies.joints.add(crate::joints::Joint::distance(0, c, a2, l2, crate::joints::DistanceJoint::rod(d2)));
    for _ in 0..600 {
        bodies.out.clear();
        bodies.advance(STEP);
        if bodies.busy() == 0 {
            break;
        }
    }
    assert!(the(&bodies, c).asleep, "crate held from below by rigid rod struts sleeps");
    assert_eq!(bodies.asleep_unsupported(), 0, "rod struts from below must not report as unsupported");
}

/// Fix 1 (#477 round-2): mid-air sleeper flush against a `+X` wall, or `0.02`-slop against a `-X` wall, or on a
/// wrong-side wall-hook rope (pulling away from the wall) all report `asleep_unsupported == 1`, while a wall-hook
/// rope pulling into the opposing wall passes via `eval_joints` / `wall_opposes_pull`.
#[test]
fn midair_sleeper_against_vertical_wall_and_wrong_side_wall_rope_are_unsupported() {
    // 1a. Mid-air 4x4x4 crate flush against +X wall -> unsupported.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let wall: Vec<Run> = (ROAD..ROAD + 70).flat_map(|y| (Z - 10..Z + 14).map(move |z| Run { x0: X + 4, x1: X + 6, y, z, kind: kind(CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 20, Z]);
        of(&mut bodies, c).asleep = true;
        assert_eq!(bodies.asleep_unsupported(), 1, "mid-air crate flush against +X wall must report unsupported");
    }

    // 1b. Mid-air 4x4x4 crate with 0.02 slop into -X wall -> unsupported.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let wall: Vec<Run> = (ROAD..ROAD + 70).flat_map(|y| (Z - 10..Z + 14).map(move |z| Run { x0: X - 2, x1: X, y, z, kind: kind(CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 20, Z]);
        of(&mut bodies, c).pos[0] -= 0.02;
        of(&mut bodies, c).asleep = true;
        assert_eq!(bodies.asleep_unsupported(), 1, "mid-air crate with 0.02 slop into -X wall must report unsupported");
    }

    // 1c. Wrong-side wall-hook rope (crate flush against +X wall, taut rope pulling -X away from wall) -> unsupported,
    // while flipping the rope to pull +X into the opposing wall -> held (0).
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let wall: Vec<Run> = (ROAD..ROAD + 70).flat_map(|y| (Z - 10..Z + 14).map(move |z| Run { x0: X + 4, x1: X + 6, y, z, kind: kind(CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 20, Z]);
        let top = [(X + 2) as f32, (ROAD + 24) as f32, (Z + 2) as f32];
        let wrong_hook = [(X - 10) as f32, (ROAD + 40) as f32, (Z + 2) as f32];
        let dist = ((wrong_hook[0] - top[0]).powi(2) + (wrong_hook[1] - top[1]).powi(2)).sqrt();
        let j_wrong = bodies.add_rope(0, c, wrong_hook, top, dist, 0.0);
        assert_ne!(j_wrong, 0);
        of(&mut bodies, c).asleep = true;
        assert_eq!(bodies.asleep_unsupported(), 1, "wrong-side wall-hook rope must report unsupported");

        assert!(bodies.joints.remove(j_wrong));
        let right_hook = [(X + 14) as f32, (ROAD + 40) as f32, (Z + 2) as f32];
        let dist_r = ((right_hook[0] - top[0]).powi(2) + (right_hook[1] - top[1]).powi(2)).sqrt();
        assert_ne!(bodies.add_rope(0, c, right_hook, top, dist_r, 0.0), 0);
        assert_eq!((bodies.asleep_unsupported(), bodies.unjudged), (0, 0), "opposing wall-hook rope passes via eval_joints / wall_opposes_pull");
    }
}

/// Fix 2 (#477 round-2): a `2x2x2` block tilted 48 degrees resting its `-X/+Y` corner on a horizontal ledge reads as
/// held (`asleep_unsupported == 0`), while ceiling-only contact (unrotated and tilted) still reports `1`.
#[test]
fn tilted_48_deg_ledge_sleeper_is_held_while_ceiling_only_stays_unsupported() {
    // 2a. 2x2x2 block tilted +48 deg around Z so ONLY its (+1, -1) corner rests on the horizontal ledge [X..X+8, ROAD+18..ROAD+20].
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let ledge: Vec<Run> = (ROAD + 18..ROAD + 20).flat_map(|y| (Z - 4..Z + 8).map(move |z| Run { x0: X, x1: X + 8, y, z, kind: kind(CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(ledge), false, None);
        let c = body(&mut bodies, [2, 2, 2], STEEL, [X, ROAD + 20, Z]);
        let half = 24.0_f32.to_radians();
        let rot = [0.0, 0.0, half.sin(), half.cos()]; // +48 deg around Z
        let r_corner = turn(rot, [1.0, -1.0, 0.0]); // (+1.412, +0.074, 0)
        let target_corner = [X as f32 + 0.6, (ROAD + 20) as f32, Z as f32 + 1.0];
        let pos = bodies.origin.heard([target_corner[0] - r_corner[0], target_corner[1] - r_corner[1], target_corner[2]]);
        let b = of(&mut bodies, c);
        b.rot = rot;
        b.pos = pos;
        b.asleep = true;
        assert_eq!(bodies.asleep_unsupported(), 0, "48-deg tilted 2x2x2 block resting on a horizontal ledge must be held");
    }

    // 2b. Ceiling-only contact (both flat and tilted 5 deg under ceiling, air below) still reports 1.
    for deg in [0.0_f32, 5.0_f32] {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let ceiling: Vec<Run> = (ROAD + 44..ROAD + 46).flat_map(|y| (Z - 4..Z + 10).map(move |z| Run { x0: X - 4, x1: X + 10, y, z, kind: kind(CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(ceiling), false, None);
        let c = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 40, Z]);
        let half = (deg * 0.5).to_radians();
        let rot = [0.0, 0.0, half.sin(), half.cos()];
        // Shift down so the highest corner grazes y = ROAD + 44.0.
        let top_y = (deg.to_radians().sin() * 2.0) + (deg.to_radians().cos() * 2.0);
        let b = of(&mut bodies, c);
        b.rot = rot;
        b.pos[1] = (ROAD + 44) as f32 - top_y;
        b.asleep = true;
        assert_eq!(bodies.asleep_unsupported(), 1, "ceiling-only contact at {deg} deg must report unsupported");
    }
}

/// Fix 3 (#477 round-2): a `4x4x4` crate under a concrete ceiling with a taut diagonal rope (`+12` cells in `+X`,
/// no walls) reports `asleep_unsupported == 1` rather than letting the ceiling fool `wall_opposes_pull`.
#[test]
fn ceiling_only_contact_does_not_fool_wall_opposes_pull() {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let ceiling: Vec<Run> = (ROAD + 44..ROAD + 46).flat_map(|y| (Z - 4..Z + 10).map(move |z| Run { x0: X - 4, x1: X + 20, y, z, kind: kind(CONCRETE, OWN) })).collect();
    bodies.ground.push(Edit::Runs(ceiling), false, None);
    let c = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 40, Z]);
    let top = [(X + 2) as f32, (ROAD + 44) as f32, (Z + 2) as f32];
    let hook = [(X + 14) as f32, (ROAD + 56) as f32, (Z + 2) as f32];
    let dist = ((hook[0] - top[0]).powi(2) + (hook[1] - top[1]).powi(2)).sqrt();
    assert_ne!(bodies.add_rope(0, c, hook, top, dist, 0.0), 0);
    of(&mut bodies, c).asleep = true;
    assert_eq!(bodies.asleep_unsupported(), 1, "ceiling-only contact with taut diagonal rope (no walls) must report unsupported");
}

/// Box 1 (#477): on phone budget (`max_bodies = 48`), filling the cap with sleeping leaning/resting debris on a parked
/// car and persistent crate must not turn a nearby blast's new pieces into dust; oldest eligible sleeping debris is
/// retired cleanly while keeping `list.len() <= max_bodies`, protecting living/persistent bodies, keeping the car
/// asleep, and preserving `asleep_unsupported == 0`.
#[test]
fn phone_cap_retires_oldest_sleeping_debris_for_new_blast() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    bodies.set_budget(Tier::Phone, 16, 48, 1_200);

    let car_id = car(&mut bodies, low);
    let pad = body(&mut bodies, [32, 4, 32], STEEL, [low[0] + 64, ROAD, low[2]]);
    of(&mut bodies, pad).persist_sleep = true;
    // Build a tall brick wall nearby (blast target) with an upper span so blast produces both lumps and loose slabs.
    let wx = low[0] + 150;
    let wz = low[2];
    let wall: Vec<Run> = (ROAD..ROAD + 28)
        .flat_map(|y| (wz - 4..wz + 14).map(move |z| Run { x0: wx, x1: wx + 18, y, z, kind: kind(BRICK, OWN) }))
        .collect();
    bodies.ground.push(Edit::Runs(wall), false, None);
    steps(&mut bodies, 300);
    assert!(the(&bodies, car_id).asleep && the(&bodies, pad).asleep, "car and persistent pad sleep");

    let mut debris_ids: Vec<u32> = Vec::new();
    // 6 loose debris pieces on the parked car's roof & bonnet.
    let roof = spot(&bodies, car_id)[1] as i32 + 5;
    for k in 0..6 {
        let id = body(&mut bodies, [3, 2, 3], WOOD, [low[0] + 6 + k * 5, roof + 2, low[2] + 6]);
        debris_ids.push(id);
    }
    // 40 loose debris blocks neatly tiled on the persistent crate (total = 1 car + 1 pad + 46 debris = 48 = cap).
    for gz in 0..5 {
        for gx in 0..8 {
            let id = body(&mut bodies, [3, 2, 3], WOOD, [low[0] + 65 + gx * 4, ROAD + 5, low[2] + 1 + gz * 6]);
            debris_ids.push(id);
        }
    }
    assert_eq!(bodies.list.len(), 48, "filled exactly to phone max_bodies = 48");
    steps(&mut bodies, 900);
    assert_eq!(bodies.list.len(), 48, "all 46 debris pieces sleep on car/crate instead of baking");
    assert!(bodies.list.iter().all(|b| b.asleep), "all 48 bodies are asleep before blast");
    assert_eq!(bodies.busy(), 0);
    assert_eq!(bodies.asleep_unsupported(), 0);

    let max_old_id = bodies.list.iter().map(|b| b.id).max().unwrap();
    bodies.out.clear();
    let made = bodies.blast([wx + 9, ROAD + 8, wz + 5], 12, None, false);
    let spawned_now: Vec<u32> = bodies.list.iter().filter(|b| b.id > max_old_id).map(|b| b.id).collect();
    assert!(
        made > 0 && !spawned_now.is_empty(),
        "blast at phone cap must spawn real bodies by retiring oldest sleeping debris (made={made}, spawned_now={})",
        spawned_now.len()
    );
    assert!(bodies.list.len() <= 48, "body count must stay within phone cap (got {})", bodies.list.len());
    assert!(has(&bodies, car_id) && has(&bodies, pad), "parked car and persistent crate must survive retirement");
    assert!(the(&bodies, car_id).asleep, "retiring debris on the parked car must not wake the car");
    let surviving_old = debris_ids.iter().filter(|&&id| has(&bodies, id)).count();
    assert!(surviving_old < debris_ids.len(), "oldest sleeping debris must have been retired");
    assert_eq!(bodies.asleep_unsupported(), 0, "no sleeper left unsupported right after retirement");

    steps(&mut bodies, 120);
    assert!(bodies.list.len() <= 48, "body count stays within phone cap after stepping");
    assert_eq!(bodies.asleep_unsupported(), 0, "no sleeper left unsupported after stepping");
}

/// Box 2 (#477): moving a ghost in one call across a 40-cell path wakes a sleeping body halfway along the path even
/// when neither old nor new ghost box touches it, and wakes sleepers propped on it, while a sleeper far off to the
/// side of a diagonal move (inside the full diagonal AABB) stays asleep.
#[test]
fn swept_ghost_move_wakes_sleeper_along_path_and_ignores_off_path_diagonal() {
    // Part A: 40-cell horizontal path with sleeper halfway along it.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let mid = body(&mut bodies, [6, 6, 6], STEEL, [X + 20, ROAD, Z]);
        of(&mut bodies, mid).persist_sleep = true;
        let ghost = bodies.ghost(super::living::tests::PERSON, [X - 4, ROAD, Z + 1]);
        steps(&mut bodies, 360);
        assert!(the(&bodies, mid).asleep, "midpoint sleeper is asleep");
        let start = spot(&bodies, ghost);
        // Move 48 cells horizontally so start (X-4..X) and end (X+44..X+48) are both far from mid (X+20..X+26).
        assert!(bodies.place(ghost, [start[0] + 48.0, start[1], start[2]], [0.0, 0.0, 0.0, 1.0]));
        assert!(!the(&bodies, ghost).aabb().intersects(&the(&bodies, mid).aabb()), "new ghost box does not touch mid");
        let busy = bodies.busy_now();
        assert!(
            !the(&bodies, mid).asleep && busy > 0,
            "ghost sweeping 48 cells through midpoint sleeper must wake it (asleep={}, busy={busy})",
            the(&bodies, mid).asleep
        );
        assert_eq!(bodies.asleep_unsupported(), 0);
    }

    // Part B: 44-cell diagonal move wakes a sleeper on the diagonal (and a crate stacked on it) while leaving a
    // sleeper far off to the side inside the full diagonal AABB untouched.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let on_diag = body(&mut bodies, [6, 6, 6], STEEL, [X + 20, ROAD, Z + 20]);
        let top = body(&mut bodies, [4, 4, 4], STEEL, [X + 21, ROAD + 6, Z + 21]);
        let off_diag = body(&mut bodies, [6, 6, 6], STEEL, [X, ROAD, Z + 40]);
        for id in [on_diag, top, off_diag] {
            of(&mut bodies, id).persist_sleep = true;
        }
        let ghost = bodies.ghost(super::living::tests::PERSON, [X - 4, ROAD, Z - 4]);
        steps(&mut bodies, 480);
        assert!(
            the(&bodies, on_diag).asleep && the(&bodies, top).asleep && the(&bodies, off_diag).asleep,
            "all three sleepers are asleep before diagonal ghost move"
        );
        // Clear island_id as after restore to ensure transitive support wake also runs.
        for id in [on_diag, top] {
            of(&mut bodies, id).island_id = 0;
        }
        let start = spot(&bodies, ghost);
        assert!(bodies.place(ghost, [start[0] + 48.0, start[1], start[2] + 48.0], [0.0, 0.0, 0.0, 1.0]));
        let _ = bodies.busy_now();
        assert!(!the(&bodies, on_diag).asleep, "sleeper on diagonal path must wake");
        assert!(!the(&bodies, top).asleep, "sleeper stacked on woken diagonal sleeper must wake");
        assert!(the(&bodies, off_diag).asleep, "sleeper far off to the side of diagonal move must NOT wake");
        assert_eq!(bodies.asleep_unsupported(), 0);
    }
}

/// Box 1 edge cases (#477): sleeping debris retirement protects burning, jointed, persistent, living, and
/// support-chain bodies, prefers furthest-from-focus then oldest leaves, wakes partners of mutually-leaning debris
/// so `asleep_unsupported == 0`, and retires leaf debris over an evicted Bay tile without waking the car below.
#[test]
fn sleeping_debris_retirement_respects_protections_distance_and_bay_eviction() {
    // Part A: protections (burning, jointed, supporting persistent crate transitively), leaf-first & focus distance.
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let pad_near = body(&mut bodies, [24, 4, 24], STEEL, [low[0], ROAD, low[2]]);
        let pad_far = body(&mut bodies, [24, 4, 24], STEEL, [low[0] + 160, ROAD, low[2]]);
        for id in [pad_near, pad_far] {
            of(&mut bodies, id).persist_sleep = true;
        }
        steps(&mut bodies, 240);

        // Near cluster (at low[0]):
        // 1. Plain loose leaf `near_old`
        let near_old = body(&mut bodies, [3, 2, 3], WOOD, [low[0] + 2, ROAD + 5, low[2] + 2]);
        // 2. Burning loose debris
        let burning = body(&mut bodies, [3, 2, 3], WOOD, [low[0] + 8, ROAD + 5, low[2] + 2]);
        // 3. Jointed loose debris
        let jointed = body(&mut bodies, [3, 2, 3], WOOD, [low[0] + 14, ROAD + 5, low[2] + 2]);
        let anchor = [(low[0] + 15) as f32 + 0.5, (ROAD + 15) as f32, (low[2] + 3) as f32 + 0.5];
        assert_ne!(bodies.add_rope(0, jointed, anchor, [anchor[0], (ROAD + 7) as f32, anchor[2]], 10.0, 0.0), 0);
        // 4. Support chain: pad_near -> supp_bot -> supp_mid -> prop_top (persist_sleep)
        let supp_bot = body(&mut bodies, [8, 3, 8], WOOD, [low[0] + 1, ROAD + 4, low[2] + 12]);
        let supp_mid = body(&mut bodies, [6, 3, 6], WOOD, [low[0] + 2, ROAD + 7, low[2] + 13]);
        let prop_top = body(&mut bodies, [4, 3, 4], WOOD, [low[0] + 3, ROAD + 10, low[2] + 14]);
        of(&mut bodies, prop_top).persist_sleep = true;
        // 5. Stacked loose-only pair: pad_near -> stack_bot -> stack_top (leaf must retire before bottom)
        let stack_bot = body(&mut bodies, [8, 3, 8], WOOD, [low[0] + 12, ROAD + 4, low[2] + 12]);
        let stack_top = body(&mut bodies, [4, 2, 4], WOOD, [low[0] + 14, ROAD + 7, low[2] + 14]);

        // Far cluster (160 cells away from focus): two plain leaves `far_old` and `far_new`.
        let far_old = body(&mut bodies, [3, 2, 3], WOOD, [low[0] + 162, ROAD + 5, low[2] + 4]);
        let far_new = body(&mut bodies, [3, 2, 3], WOOD, [low[0] + 170, ROAD + 5, low[2] + 4]);

        steps(&mut bodies, 900);
        assert!(bodies.list.iter().all(|b| b.asleep), "all setup bodies sleep");
        assert!(spot(&bodies, prop_top)[1] > (ROAD + 10) as f32, "prop_top remains stacked on supp_mid");
        assert!(spot(&bodies, stack_top)[1] > (ROAD + 7) as f32, "stack_top remains stacked on stack_bot");
        // Ignite `burning` while asleep so fire protection is exercised.
        assert!(bodies.fire.ignite_body(burning, [0, 0, 0], kind(WOOD, OWN)));
        assert_eq!(bodies.asleep_unsupported(), 0);

        let focus = Some([low[0], ROAD, low[2]]);
        // 1st & 2nd retirements pick furthest bucket (`far_old` then `far_new`, oldest first).
        assert_eq!(bodies.retire_oldest_debris_for(&[], focus), super::sleep::RetireOutcome::Asleep);
        assert!(!has(&bodies, far_old) && has(&bodies, far_new) && has(&bodies, near_old), "furthest oldest leaf retired first");
        assert_eq!(bodies.retire_oldest_debris_for(&[], focus), super::sleep::RetireOutcome::Asleep);
        assert!(!has(&bodies, far_new) && has(&bodies, near_old), "second furthest leaf retired next");

        // 3rd & 4th retirements pick near leaves (`near_old` then `stack_top`), leaving `stack_bot` asleep.
        assert_eq!(bodies.retire_oldest_debris_for(&[], focus), super::sleep::RetireOutcome::Asleep);
        assert!(!has(&bodies, near_old) && has(&bodies, stack_top), "near_old retired 3rd");
        assert_eq!(bodies.retire_oldest_debris_for(&[], focus), super::sleep::RetireOutcome::Asleep);
        assert!(
            !has(&bodies, stack_top) && has(&bodies, stack_bot) && the(&bodies, stack_bot).asleep,
            "leaf top retires without waking bottom (has_top={}, has_bot={}, ids={:?})",
            has(&bodies, stack_top),
            has(&bodies, stack_bot),
            bodies.list.iter().map(|b| (b.id, b.asleep)).collect::<Vec<_>>()
        );

        // 5th retirement now retires `stack_bot` (which became a leaf).
        assert_eq!(bodies.retire_oldest_debris_for(&[], focus), super::sleep::RetireOutcome::Asleep);
        assert!(!has(&bodies, stack_bot));

        // 6th retirement must refuse: only protected bodies (`pad_near`, `pad_far`, `burning`, `jointed`,
        // `prop_top`, and its support chain `supp_bot`/`supp_mid`) remain.
        assert_eq!(bodies.retire_oldest_debris_for(&[], focus), super::sleep::RetireOutcome::None);
        for id in [pad_near, pad_far, burning, jointed, supp_bot, supp_mid, prop_top] {
            assert!(has(&bodies, id), "protected body {id} must survive retirement");
        }
        assert_eq!(bodies.asleep_unsupported(), 0);
    }

    // Part B: mutually-leaning loose debris (neither is a leaf) can still be retired cleanly and wakes its partner.
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let pad = body(&mut bodies, [20, 4, 20], STEEL, [low[0], ROAD, low[2]]);
        of(&mut bodies, pad).persist_sleep = true;
        let a = body(&mut bodies, [4, 3, 4], WOOD, [low[0] + 4, ROAD + 5, low[2] + 4]);
        let b = body(&mut bodies, [4, 3, 4], WOOD, [low[0] + 10, ROAD + 5, low[2] + 4]);
        steps(&mut bodies, 600);
        assert!(the(&bodies, pad).asleep && the(&bodies, a).asleep && the(&bodies, b).asleep);
        // Simulate mutual `beside` leaning between `a` and `b` while both sleep on `pad`.
        of(&mut bodies, a).hold.lean_on(b);
        of(&mut bodies, b).hold.lean_on(a);
        assert_eq!(bodies.retire_oldest_debris_for(&[], None), super::sleep::RetireOutcome::Asleep);
        assert!(!has(&bodies, a) && has(&bodies, b), "older of mutually-leaning pair retired");
        assert!(!the(&bodies, b).asleep, "leaning partner wakes immediately");
        assert!(the(&bodies, pad).asleep, "supporting persistent pad below stays asleep");
        assert_eq!(bodies.asleep_unsupported(), 0);
    }

    // Part C: evicted Bay tile (#424 regression guard) — retiring a sleeping plank on a parked car's roof over a
    // dropped fine Bay tile keeps the car asleep at its exact height instead of dropping it to coarse ground.
    {
        struct ClearBay;
        impl Drop for ClearBay {
            fn drop(&mut self) {
                crate::bay::clear();
            }
        }
        let _guard = ClearBay;
        let load_pack = |bytes: &[u8]| {
            let ptr = crate::bay::room(bytes.len());
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
            assert!(crate::bay::load() > 0);
        };
        crate::bay::begin();
        load_pack(&flat_bay_pack(0, 0, 10, 65, 200));
        load_pack(&flat_bay_pack(0, 0, 20, 33, 180));

        let mut bodies = Bodies::new();
        let car_id = car(&mut bodies, [200, 203, 200]);
        steps(&mut bodies, 300);
        let roof = spot(&bodies, car_id)[1] as i32 + 4;
        let plank = body(&mut bodies, [10, 2, 6], WOOD, [216, roof + 3, 206]);
        steps(&mut bodies, 900);
        assert!(the(&bodies, car_id).asleep && the(&bodies, plank).asleep);
        let car_y = spot(&bodies, car_id)[1];

        // Evict fine Bay pack so only 2 m-lower coarse ground remains.
        assert_eq!(crate::bay::drop(0, 0, 10), 1);
        assert!(bodies.retire_oldest_debris(), "leaf plank on evicted Bay tile retires cleanly");
        assert!(!has(&bodies, plank));
        assert!(the(&bodies, car_id).asleep, "parked car on evicted Bay tile must stay asleep");
        steps(&mut bodies, 120);
        assert!(the(&bodies, car_id).asleep && (spot(&bodies, car_id)[1] - car_y).abs() < 0.05, "car stays at exact fine-road height");
        assert_eq!(bodies.asleep_unsupported(), 0);
    }
}

/// Box 2 edge cases (#477): swept ghost wakes survive `recentre_on` + multi-hop `place()` within one frame, sweep
/// through 1-cell-thin sleepers without tunnelling, and wake sleepers in the swing arc of a pure in-place rotation.
#[test]
fn swept_ghost_move_handles_recentre_multi_hop_thin_sleeper_and_rotation() {
    // Part A: multi-hop A -> B -> A with `recentre_on` before `busy_now()` wakes a 1-cell-thin sleeper at B.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let thin = body(&mut bodies, [1, 8, 6], STEEL, [X + 20, ROAD, Z]);
        of(&mut bodies, thin).persist_sleep = true;
        let ghost = bodies.ghost(super::living::tests::PERSON, [X - 4, ROAD, Z + 1]);
        steps(&mut bodies, 360);
        assert!(the(&bodies, thin).asleep, "1-cell-thin sleeper is asleep");
        let start = spot(&bodies, ghost);
        // Hop out past `thin` and immediately back to `start` before any step or `busy_now()`.
        assert!(bodies.place(ghost, [start[0] + 48.0, start[1], start[2]], [0.0, 0.0, 0.0, 1.0]));
        assert!(bodies.place(ghost, start, [0.0, 0.0, 0.0, 1.0]));
        let o = bodies.origin;
        bodies.recentre_on(Origin { x: o.x + 2000, z: o.z - 1500 });
        let busy = bodies.busy_now();
        assert!(!the(&bodies, thin).asleep && busy > 0, "multi-hop sweep across 1-cell sleeper must wake it even after recentre_on");
        assert_eq!(bodies.asleep_unsupported(), 0);
    }

    // Part B: pure 90-degree in-place rotation of a long ghost wakes a sleeper in its swing arc and ignores one outside.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let ghost = bodies.ghost([18, 4, 2], [X, ROAD + 1, Z]);
        // Center of ghost is at (X + 9, ROAD + 3, Z + 1), half-length 9 cells along X.
        // Rotating 90 deg around Y sweeps through (X + 9 + 5, Z + 1 + 5) = (X + 14, Z + 6) at radius ~7.1 < 9.
        let in_arc = body(&mut bodies, [3, 4, 3], STEEL, [X + 13, ROAD, Z + 5]);
        let outside = body(&mut bodies, [3, 4, 3], STEEL, [X + 22, ROAD, Z + 14]);
        for id in [in_arc, outside] {
            of(&mut bodies, id).persist_sleep = true;
        }
        steps(&mut bodies, 360);
        assert!(the(&bodies, in_arc).asleep && the(&bodies, outside).asleep);
        // Prime ghost's `hold.at` at its starting pose.
        let gpos = spot(&bodies, ghost);
        assert!(bodies.place(ghost, gpos, [0.0, 0.0, 0.0, 1.0]));
        let _ = bodies.busy_now();
        assert!(the(&bodies, in_arc).asleep && the(&bodies, outside).asleep);
        // Rotate 90 degrees around Y in place: neither start nor end box overlaps `in_arc`, only the swept arc does.
        let s = std::f32::consts::FRAC_1_SQRT_2;
        assert!(bodies.place(ghost, gpos, [0.0, -s, 0.0, s]));
        let _ = bodies.busy_now();
        assert!(!the(&bodies, in_arc).asleep, "sleeper inside 90-deg ghost swing arc must wake");
        assert!(the(&bodies, outside).asleep, "sleeper outside ghost swing radius must stay asleep");
        assert_eq!(bodies.asleep_unsupported(), 0);
    }
}

/// PR #554 review fix 1 (#477): deferring `shatter()` past `Bodies::step()`'s breaking loop prevents phone-cap
/// retirement (`self.list.remove(idx)`) from shifting unvisited bodies at `i..` left past `i` and skipping their
/// breaking, `crumple()`, and `live.jolt` evaluation on that step.
#[test]
fn phone_cap_shatter_does_not_skip_breaking_or_car_jolt() {
    // Part A: 46 sleeping bodies at indices 0..46 (persistent pad + 45 loose debris) plus two fast-falling
    // 6x4x6 brick blocks at indices 46 and 47 hitting the road together: BOTH must shatter on the impact step.
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        bodies.set_budget(Tier::Phone, 16, 48, 1_200);
        let pad = body(&mut bodies, [46, 4, 28], STEEL, [low[0] - 20, ROAD, low[2] - 10]);
        of(&mut bodies, pad).persist_sleep = true;
        for row in 0..5 {
            for col in 0..9 {
                let _ = body(
                    &mut bodies,
                    [2, 2, 2],
                    BRICK,
                    [low[0] - 18 + col * 4, ROAD + 4, low[2] - 8 + row * 4],
                );
            }
        }
        steps(&mut bodies, 600);
        assert_eq!(bodies.list.len(), 46);
        assert!(bodies.list.iter().all(|b| b.asleep), "all 46 setup bodies sleep");

        let b1 = body(&mut bodies, [6, 4, 6], BRICK, [low[0] + 60, ROAD + 1, low[2]]);
        let b2 = body(&mut bodies, [6, 4, 6], BRICK, [low[0] + 80, ROAD + 1, low[2]]);
        assert_eq!(bodies.list.len(), 48);
        assert_eq!(bodies.list[46].id, b1);
        assert_eq!(bodies.list[47].id, b2);
        of(&mut bodies, b1).vel = [0.0, -350.0, 0.0];
        of(&mut bodies, b2).vel = [0.0, -350.0, 0.0];

        let mut b1_shattered = false;
        for _ in 0..4 {
            steps(&mut bodies, 1);
            if !has(&bodies, b1) {
                b1_shattered = true;
                assert!(
                    !has(&bodies, b2),
                    "second fast-falling brick block at index 47 must shatter on the same step as index 46"
                );
                break;
            }
        }
        assert!(b1_shattered, "first fast-falling brick block shattered on impact");
        assert!(bodies.list.len() <= 48, "phone body cap honored");
    }

    // Part B: 46 sleeping bodies at indices 0..46 + fast-falling 6x4x6 brick block at index 46 + fast-falling
    // living car at index 47 hitting the road on the same step: car must receive real jolt/damage, not be skipped.
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        bodies.set_budget(Tier::Phone, 16, 48, 1_200);
        let pad = body(&mut bodies, [46, 4, 28], STEEL, [low[0] - 20, ROAD, low[2] - 10]);
        of(&mut bodies, pad).persist_sleep = true;
        for row in 0..5 {
            for col in 0..9 {
                let _ = body(
                    &mut bodies,
                    [2, 2, 2],
                    BRICK,
                    [low[0] - 18 + col * 4, ROAD + 4, low[2] - 8 + row * 4],
                );
            }
        }
        steps(&mut bodies, 600);
        assert_eq!(bodies.list.len(), 46);
        assert!(bodies.list.iter().all(|b| b.asleep));

        let b1 = body(&mut bodies, [6, 4, 6], BRICK, [low[0] + 60, ROAD + 1, low[2]]);
        let car_id = car(&mut bodies, [low[0] + 100, ROAD + 1, low[2]]);
        assert_eq!(bodies.list.len(), 48);
        assert_eq!(bodies.list[46].id, b1);
        assert_eq!(bodies.list[47].id, car_id);
        of(&mut bodies, b1).vel = [0.0, -350.0, 0.0];
        of(&mut bodies, car_id).vel = [0.0, -500.0, 0.0];

        let mut b1_shattered = false;
        for _ in 0..4 {
            steps(&mut bodies, 1);
            if !has(&bodies, b1) {
                b1_shattered = true;
                if has(&bodies, car_id) {
                    let c = the(&bodies, car_id);
                    let jolt = c.live.as_ref().unwrap().jolt;
                    assert!(
                        jolt > 100.0 && c.wear > 0.0,
                        "car at index 47 must receive real jolt/wear on impact step, got jolt={jolt}, wear={}",
                        c.wear
                    );
                }
                break;
            }
        }
        assert!(b1_shattered, "first fast-falling brick block shattered on impact");
    }
}

/// PR #554 review fix 2 (#477): a tilted plank resting on a persistent pad and leaning laterally against a loose
/// sleeping brick pillar (where `holds()` omits `Hold::beside` because the pillar is loose) must never be left
/// asleep leaning on thin air when retirement runs, while the flat pad strictly beneath them stays asleep.
#[test]
fn phone_cap_retirement_handles_lateral_leaner_on_loose_pillar() {
    let build_scene = |plank_persistent: bool| {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let pad = body(&mut bodies, [30, 4, 20], STEEL, [low[0], ROAD, low[2]]);
        of(&mut bodies, pad).persist_sleep = true;
        let pillar = body(&mut bodies, [6, 12, 6], BRICK, [low[0] + 6, ROAD + 4, low[2] + 7]);
        let plank = body(&mut bodies, [2, 12, 4], WOOD, [low[0] + 15, ROAD + 4, low[2] + 8]);
        // Tilt ~28.65 deg (0.5 rad) around +Z so the plank's top leans -X against the pillar's +X face while its
        // bottom edge sits on `pad`.
        let half = 0.25f32;
        let rot = [0.0, 0.0, half.sin(), half.cos()];
        let pos = bodies.origin.heard([(low[0] + 15) as f32 + 0.85, (ROAD + 4) as f32 + 5.75, (low[2] + 10) as f32]);
        {
            let p = of(&mut bodies, plank);
            p.rot = rot;
            p.pos = pos;
            p.persist_sleep = plank_persistent;
        }
        steps(&mut bodies, 600);
        assert!(
            the(&bodies, pad).asleep && the(&bodies, pillar).asleep && the(&bodies, plank).asleep,
            "pad, pillar, and tilted plank all sleep"
        );
        let plank_up = turn(the(&bodies, plank).rot, [0.0, 1.0, 0.0])[1];
        assert!(plank_up < 0.94, "plank remains genuinely tilted leaning against pillar (up.y={plank_up:.3})");
        assert!(
            !the(&bodies, plank).hold.is_against(pillar),
            "reproduces lateral-against-loose case where Hold::beside is empty"
        );
        (bodies, pad, pillar, plank)
    };

    // Part A: loose tilted plank leaning against loose pillar -> retiring the older pillar wakes the tilted plank
    // so it topples onto the pad, while the flat pad underneath stays asleep.
    {
        let (mut bodies, pad, pillar, plank) = build_scene(false);
        assert_eq!(bodies.retire_oldest_debris_for(&[], None), super::sleep::RetireOutcome::Asleep);
        assert!(!has(&bodies, pillar), "older loose pillar is retired");
        assert!(has(&bodies, plank), "tilted plank remains in world");
        assert!(!the(&bodies, plank).asleep, "tilted plank leaning against retired pillar must wake immediately");
        assert!(the(&bodies, pad).asleep, "flat persistent pad underneath stays asleep");
        steps(&mut bodies, 480);
        assert!(
            !has(&bodies, plank) || turn(the(&bodies, plank).rot, [0.0, 1.0, 0.0])[1].abs() < 0.25,
            "woken plank topples flat onto the pad instead of freezing in mid-air"
        );
        assert_eq!(bodies.asleep_unsupported(), 0);
    }

    // Part B: `persist_sleep = true` tilted plank leaning against loose pillar -> pillar laterally supports a
    // protected persistent sleeper, so retirement must refuse to drop it (and prefer unrelated debris instead).
    {
        let (mut bodies, pad, pillar, plank) = build_scene(true);
        assert_eq!(
            bodies.retire_oldest_debris_for(&[], None),
            super::sleep::RetireOutcome::None,
            "pillar supporting a persistent lateral leaner must not be retired"
        );
        assert!(has(&bodies, pillar) && has(&bodies, plank) && has(&bodies, pad));
        assert!(the(&bodies, pillar).asleep && the(&bodies, plank).asleep && the(&bodies, pad).asleep);
        assert_eq!(bodies.asleep_unsupported(), 0);
    }

    // Part C: loose plank leaning against the side of a parked car retires cleanly while the parked car stays asleep.
    {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let car_id = car(&mut bodies, low);
        steps(&mut bodies, 300);
        assert!(the(&bodies, car_id).asleep);
        let car_box = the(&bodies, car_id).aabb();
        let side_z = bodies.origin.cell([0.0, 0.0, car_box.max[2]])[2];
        let plank = body(&mut bodies, [4, 10, 2], WOOD, [low[0] + 18, ROAD, side_z + 2]);
        let half = 0.22f32;
        let plank_pos = [
            (car_box.min[0] + car_box.max[0]) * 0.5,
            bodies.origin.heard([0.0, ROAD as f32 + 4.8, 0.0])[1],
            car_box.max[2] + 2.8,
        ];
        {
            let p = of(&mut bodies, plank);
            p.rot = [-half.sin(), 0.0, 0.0, half.cos()];
            p.pos = plank_pos;
        }
        steps(&mut bodies, 600);
        assert!(the(&bodies, car_id).asleep && the(&bodies, plank).asleep, "car and side-leaning plank both sleep");
        assert_eq!(bodies.retire_oldest_debris_for(&[], None), super::sleep::RetireOutcome::Asleep);
        assert!(!has(&bodies, plank), "loose plank leaning against car side retires cleanly");
        assert!(the(&bodies, car_id).asleep, "upright parked car stays asleep when side-leaning debris retires");
        assert_eq!(bodies.asleep_unsupported(), 0);
    }
}

/// PR #554 review fix 3 (#477): `persist_sleep` props are protected from cap retirement both asleep and awake
/// (matching `Body::loose`, `retire_oldest_debris_for`, and `state.md`).
#[test]
fn phone_cap_retirement_never_retires_awake_persist_sleep_props() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    bodies.set_budget(Tier::Phone, 16, 48, 1_200);
    let prop = body(&mut bodies, [4, 4, 4], WOOD, [low[0], ROAD + 20, low[2]]);
    of(&mut bodies, prop).persist_sleep = true;
    let loose = body(&mut bodies, [4, 4, 4], BRICK, [low[0] + 12, ROAD + 20, low[2]]);
    assert!(!the(&bodies, prop).asleep && !the(&bodies, loose).asleep);

    assert_eq!(bodies.retire_oldest_debris_for(&[], None), super::sleep::RetireOutcome::Awake);
    assert!(!has(&bodies, loose) && has(&bodies, prop), "awake loose debris retires while awake persist_sleep prop survives");
    assert_eq!(
        bodies.retire_oldest_debris_for(&[], None),
        super::sleep::RetireOutcome::None,
        "awake persist_sleep prop must never be retired"
    );
    assert!(has(&bodies, prop));
}

/// Incremental `DynamicBvh` broadphase (#1496): sleeping islands incur zero BVH proxy moves, leaf reinsertions, or
/// pair queries, and one awake body moving elsewhere only pays O(awake) broadphase work instead of scanning sleepers.
#[test]
fn sleeping_islands_incur_zero_broadphase_cost() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    bodies.set_budget(Tier::Desktop, 512, 1024, 100_000);

    // Spawn 100 separate 2-block stacks (200 persistent bodies across 100 independent islands).
    let mut sleepers = Vec::with_capacity(200);
    for gx in 0..10 {
        for gz in 0..10 {
            let x = low[0] + gx * 12;
            let z = low[2] + gz * 12;
            let b0 = body(&mut bodies, [4, 4, 4], STEEL, [x, ROAD, z]);
            let b1 = body(&mut bodies, [4, 4, 4], STEEL, [x, ROAD + 4, z]);
            of(&mut bodies, b0).persist_sleep = true;
            of(&mut bodies, b1).persist_sleep = true;
            sleepers.push(b0);
            sleepers.push(b1);
        }
    }
    steps(&mut bodies, 240);
    assert_eq!(bodies.busy(), 0, "all 200 stacked blocks should be asleep");
    assert_eq!(bodies.asleep_unsupported(), 0);

    // Phase 1: all 200 bodies asleep -> strictly 0 BVH updates, reinsertions, or queries.
    bodies.reset_bvh_stats();
    steps(&mut bodies, 60);
    let quiet = bodies.bvh_stats();
    assert_eq!(quiet.proxy_moves, 0, "sleeping bodies must not move BVH proxies: {quiet:?}");
    assert_eq!(quiet.leaf_reinsertions, 0, "sleeping bodies must not reinsert BVH leaves: {quiet:?}");
    assert_eq!(quiet.active_queries, 0, "all-asleep world must run 0 BVH queries: {quiet:?}");

    // Phase 2: 1 awake moving body sliding far away from the 200 sleepers -> O(1) BVH work, 0 sleepers woken.
    let mover = body(&mut bodies, [4, 4, 4], STEEL, [low[0] + 180, ROAD, low[2] + 180]);
    {
        let m = of(&mut bodies, mover);
        m.persist_sleep = true;
        m.vel = [25.0, 0.0, 0.0];
    }
    // Sync the newly spawned proxy once, then measure 30 frames (60 physics steps).
    steps(&mut bodies, 1);
    bodies.reset_bvh_stats();
    steps(&mut bodies, 30);
    let active = bodies.bvh_stats();
    assert!(
        sleepers.iter().all(|&id| the(&bodies, id).asleep),
        "distant awake mover must not wake any of the 200 sleeping bodies"
    );
    assert!(
        active.proxy_moves <= 60 && active.active_queries <= 60,
        "BVH work must scale with the 1 awake body (<= 60 over 60 steps), not the 200 sleepers: {active:?}"
    );
    assert!(
        active.leaf_reinsertions <= 8 && active.tree_rotations <= 16,
        "fat-AABB incremental BVH should keep leaf reinsertions and rotations O(1) for 1 mover: {active:?}"
    );
}

/// Helper to build a synthetic sleeping body list for wake-propagation benchmarks (#1687).
fn synthetic_bodies(n: usize) -> Bodies {
    let mut bodies = Bodies::new();
    bodies.set_budget(Tier::Desktop, 64, n.max(1024), 1000);
    for k in 0..n {
        let cells = vec![STEEL as Kind; 8];
        let mut b = Body::new((k + 1) as u32, cells, [2, 2, 2], [k as i32 * 4, 10, 0]);
        b.persist_sleep = true;
        b.asleep = true;
        bodies.list.push(b);
    }
    bodies
}

/// Benchmarks reversed stacks, wide islands, and normal traffic for #1687 (visit counts + native release timings).
#[test]
#[ignore]
fn wake_propagation_bench() {
    use std::time::Instant;

    let median_us = |mut xs: Vec<f64>| -> f64 {
        xs.sort_by(|a, b| a.total_cmp(b));
        xs[xs.len() / 2]
    };

    println!("=== Native Rust Wake Propagation Benchmark (#1687) ===");

    // 1. Reversed restored stack (island_id = 0): list[0] rests on list[1] ... rests on list[N-1] (woken)
    for &n in &[128usize, 256, 512] {
        let setup_rev = |bodies: &mut Bodies| {
            for k in 0..n {
                bodies.list[k].asleep = true;
                bodies.list[k].island_id = 0;
                bodies.list[k].hold = Default::default();
                if k + 1 < n {
                    let below = bodies.list[k + 1].id;
                    bodies.list[k].hold.rest_on_for_test(below);
                }
            }
        };
        let mut bodies = synthetic_bodies(n);
        // 1a. propagate_wakes
        let mut times = Vec::new();
        let mut stats = super::sleep::WakeStats::default();
        for r in 0..25 {
            setup_rev(&mut bodies);
            bodies.list[n - 1].rouse();
            bodies.reset_wake_stats();
            let t0 = Instant::now();
            bodies.propagate_wakes();
            let us = t0.elapsed().as_secs_f64() * 1e6;
            assert!(bodies.list.iter().all(|b| !b.asleep), "all {n} must wake");
            if r >= 5 {
                times.push(us);
                stats = bodies.wake_stats();
            }
        }
        println!(
            "  reversed-stack propagate_wakes     N={n:3}: median={:8.2} us | visits={} edges={} idx={}",
            median_us(times),
            stats.body_visits,
            stats.edge_visits,
            stats.index_builds
        );

        // 1b. wake_body_and_island(n - 1)
        let mut times = Vec::new();
        for r in 0..25 {
            setup_rev(&mut bodies);
            bodies.reset_wake_stats();
            let t0 = Instant::now();
            bodies.wake_body_and_island(n - 1);
            let us = t0.elapsed().as_secs_f64() * 1e6;
            assert!(bodies.list.iter().all(|b| !b.asleep), "all {n} must wake");
            if r >= 5 {
                times.push(us);
                stats = bodies.wake_stats();
            }
        }
        println!(
            "  reversed-stack wake_body_and_isl   N={n:3}: median={:8.2} us | visits={} edges={} idx={}",
            median_us(times),
            stats.body_visits,
            stats.edge_visits,
            stats.index_builds
        );
    }

    // 2. Wide island (N bodies in island_id = 1): wake_body_and_island(0) & propagate_wakes
    for &n in &[256usize, 512] {
        let mut bodies = synthetic_bodies(n);
        let setup_wide = |bodies: &mut Bodies| {
            for k in 0..n {
                bodies.list[k].asleep = true;
                bodies.list[k].island_id = 1;
                bodies.list[k].hold = Default::default();
            }
        };
        let mut times = Vec::new();
        let mut stats = super::sleep::WakeStats::default();
        for r in 0..25 {
            setup_wide(&mut bodies);
            bodies.reset_wake_stats();
            let t0 = Instant::now();
            bodies.wake_body_and_island(0);
            let us = t0.elapsed().as_secs_f64() * 1e6;
            assert!(bodies.list.iter().all(|b| !b.asleep));
            if r >= 5 {
                times.push(us);
                stats = bodies.wake_stats();
            }
        }
        println!(
            "  wide-island wake_body_and_island   N={n:3}: median={:8.2} us | visits={} edges={} idx={}",
            median_us(times),
            stats.body_visits,
            stats.edge_visits,
            stats.index_builds
        );
    }

    // 3. Reversed multi-island chain (64 islands of 4 bodies each = 256 bodies, island k rests on island k+1)
    {
        let n = 256usize;
        let mut bodies = synthetic_bodies(n);
        let setup_chain = |bodies: &mut Bodies| {
            for k in 0..n {
                bodies.list[k].asleep = true;
                bodies.list[k].island_id = (k / 4 + 1) as u32;
                bodies.list[k].hold = Default::default();
                if k % 4 == 0 && k + 4 < n {
                    let below = bodies.list[k + 4].id;
                    bodies.list[k].hold.rest_on_for_test(below);
                }
            }
        };
        let mut times = Vec::new();
        let mut stats = super::sleep::WakeStats::default();
        for r in 0..25 {
            setup_chain(&mut bodies);
            bodies.list[n - 1].rouse();
            bodies.reset_wake_stats();
            let t0 = Instant::now();
            bodies.propagate_wakes();
            let us = t0.elapsed().as_secs_f64() * 1e6;
            assert!(bodies.list.iter().all(|b| !b.asleep));
            if r >= 5 {
                times.push(us);
                stats = bodies.wake_stats();
            }
        }
        println!(
            "  64-island reversed propagate_wakes N={n:3}: median={:8.2} us | visits={} edges={} idx={}",
            median_us(times),
            stats.body_visits,
            stats.edge_visits,
            stats.index_builds
        );
    }

    // 4. Normal traffic: 160 bodies (120 sleeping parked + 40 awake, variant A: 0 propped; variant B: 20 propped)
    for (label, propped) in [("normal-traffic-0propped", 0usize), ("normal-traffic-20propped", 20usize)] {
        let n = 160usize;
        let mut bodies = synthetic_bodies(n);
        for k in 0..120 {
            bodies.list[k].asleep = true;
            bodies.list[k].island_id = (k / 3 + 1) as u32;
            bodies.list[k].hold = Default::default();
        }
        for k in 0..propped {
            let below = bodies.list[k + 40].id;
            bodies.list[k].hold.rest_on_for_test(below);
        }
        for k in 120..n {
            bodies.list[k].asleep = false;
            bodies.list[k].island_id = 0;
            bodies.list[k].hold = Default::default();
        }
        let mut times = Vec::new();
        let mut stats = super::sleep::WakeStats::default();
        for r in 0..500 {
            bodies.reset_wake_stats();
            let t0 = Instant::now();
            bodies.propagate_wakes();
            let us = t0.elapsed().as_secs_f64() * 1e6;
            if r >= 100 {
                times.push(us);
                stats = bodies.wake_stats();
            }
        }
        println!(
            "  {label:24} N={n:3}: median={:8.2} us | visits={} edges={} idx={}",
            median_us(times),
            stats.body_visits,
            stats.edge_visits,
            stats.index_builds
        );
    }
}

/// Regression test (#1687): reversed stacks, wide islands, >32 chained islands, ghost behavior, restored supports
/// (including sparse `beside` slots), and zero scratch-capacity growth stay strictly linear in visit counts.
#[test]
fn wake_propagation_stays_linear_and_preserves_invariants() {
    // 1. Reversed restored stack (N = 256 & 512, island_id = 0): both `propagate_wakes` and `wake_body_and_island`
    //    must wake every body in strictly O(N) visits with zero scratch reallocation after warmup.
    for &n in &[256usize, 512] {
        let mut bodies = synthetic_bodies(n);
        let setup = |bodies: &mut Bodies| {
            for k in 0..n {
                bodies.list[k].asleep = true;
                bodies.list[k].island_id = 0;
                bodies.list[k].hold = Default::default();
                if k + 1 < n {
                    let below = bodies.list[k + 1].id;
                    bodies.list[k].hold.rest_on_for_test(below);
                }
            }
        };
        setup(&mut bodies);
        bodies.list[n - 1].rouse();
        bodies.propagate_wakes();
        assert!(bodies.list.iter().all(|b| !b.asleep), "all {n} reversed stack bodies must wake via propagate_wakes");
        let caps_after_warmup = bodies.wake_scratch_caps();

        setup(&mut bodies);
        bodies.list[n - 1].rouse();
        bodies.reset_wake_stats();
        bodies.propagate_wakes();
        let st = bodies.wake_stats();
        assert!(bodies.list.iter().all(|b| !b.asleep));
        assert!(
            st.body_visits + st.edge_visits <= 6 * n,
            "reversed stack propagate_wakes N={n} must stay linear, got {st:?}"
        );
        assert_eq!(bodies.wake_scratch_caps(), caps_after_warmup, "reusable scratch must not reallocate on repeat runs");

        setup(&mut bodies);
        bodies.reset_wake_stats();
        bodies.wake_body_and_island(n - 1);
        let st2 = bodies.wake_stats();
        assert!(bodies.list.iter().all(|b| !b.asleep));
        assert!(
            st2.body_visits + st2.edge_visits <= 6 * n,
            "reversed stack wake_body_and_island N={n} must stay linear, got {st2:?}"
        );
    }

    // 2. Wide island (N = 512 in one island): waking 1 body wakes all 512 in a single linear pass (no quadratic scan).
    {
        let n = 512usize;
        let mut bodies = synthetic_bodies(n);
        for b in &mut bodies.list {
            b.asleep = true;
            b.island_id = 1;
            b.hold = Default::default();
        }
        bodies.reset_wake_stats();
        bodies.wake_body_and_island(0);
        let st = bodies.wake_stats();
        assert!(bodies.list.iter().all(|b| !b.asleep && b.island_id == 0));
        assert!(st.body_visits + st.edge_visits <= 2 * n, "wide island wake must stay O(N), got {st:?}");
    }

    // 3. >32 reversed chained islands (64 islands x 4 bodies = 256): all 256 wake deterministically in one pass.
    {
        let n = 256usize;
        let mut bodies = synthetic_bodies(n);
        for k in 0..n {
            bodies.list[k].asleep = true;
            bodies.list[k].island_id = (k / 4 + 1) as u32;
            bodies.list[k].hold = Default::default();
            if k % 4 == 0 && k + 4 < n {
                let below = bodies.list[k + 4].id;
                bodies.list[k].hold.rest_on_for_test(below);
            }
        }
        bodies.list[n - 1].rouse();
        bodies.reset_wake_stats();
        bodies.propagate_wakes();
        let st = bodies.wake_stats();
        assert!(bodies.list.iter().all(|b| !b.asleep && b.island_id == 0));
        assert!(st.body_visits + st.edge_visits <= 6 * n, "64-island reversed chain must stay linear, got {st:?}");
    }

    // 4. Sparse `Hold::beside` slot (slot 0 cleared to 0 while slot 1 holds awake supporter id) still propagates.
    {
        let mut bodies = synthetic_bodies(3);
        let bottom_id = bodies.list[2].id;
        let mid_id = bodies.list[1].id;
        bodies.list[1].hold.set_beside_slot_for_test(1, bottom_id);
        bodies.list[0].hold.rest_on_for_test(mid_id);
        bodies.list[2].rouse();
        bodies.propagate_wakes();
        assert!(bodies.list.iter().all(|b| !b.asleep), "sparse beside[1] link must still wake dependent chain");
    }

    // 5. Ghost invariants: `lets_go` keeps ghost asleep while waking reversed stack on it; `propagate_wakes` does not
    //    wake sleepers resting on a ghost; `wake_body_and_island` on a struck ghost wakes both ghost and its stack.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let ghost_id = bodies.ghost([6, 4, 6], [X, ROAD, Z]);
        assert_ne!(ghost_id, 0);
        let top_a = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 4, Z]);
        let top_b = body(&mut bodies, [4, 4, 4], STEEL, [X, ROAD + 8, Z]);
        for id in [top_a, top_b] {
            let b = of(&mut bodies, id);
            b.persist_sleep = true;
            b.asleep = true;
            b.island_id = 0;
        }
        of(&mut bodies, top_a).hold.rest_on_for_test(ghost_id);
        of(&mut bodies, top_b).hold.rest_on_for_test(top_a);
        // Ghost stays asleep; propagate_wakes must NOT wake top_a/top_b.
        bodies.propagate_wakes();
        assert!(the(&bodies, ghost_id).asleep && the(&bodies, top_a).asleep && the(&bodies, top_b).asleep);
        // `lets_go` on the ghost keeps the ghost asleep while waking the entire stack above it.
        let g_idx = bodies.list.iter().position(|b| b.id == ghost_id).unwrap();
        bodies.lets_go(g_idx);
        assert!(the(&bodies, ghost_id).asleep, "lets_go must keep ghost asleep");
        assert!(!the(&bodies, top_a).asleep && !the(&bodies, top_b).asleep, "lets_go on ghost must wake reversed stack");
        // Re-sleep stack and call `wake_body_and_island` on struck ghost: rouses ghost AND stack.
        for id in [top_a, top_b] {
            of(&mut bodies, id).asleep = true;
        }
        of(&mut bodies, top_a).hold.rest_on_for_test(ghost_id);
        of(&mut bodies, top_b).hold.rest_on_for_test(top_a);
        bodies.wake_body_and_island(g_idx);
        assert!(!the(&bodies, ghost_id).asleep && !the(&bodies, top_a).asleep && !the(&bodies, top_b).asleep);
    }

    // 6. Normal traffic single-body island wake with unrelated propped sleepers avoids `self.index()`.
    {
        let mut bodies = synthetic_bodies(160);
        for k in 0..120 {
            bodies.list[k].asleep = true;
            bodies.list[k].island_id = (k + 1) as u32;
            bodies.list[k].hold = Default::default();
        }
        for k in 0..20 {
            let below = bodies.list[k + 40].id;
            bodies.list[k].hold.rest_on_for_test(below);
        }
        for k in 120..160 {
            bodies.list[k].asleep = false;
            bodies.list[k].island_id = 0;
        }
        bodies.reset_wake_stats();
        bodies.wake_body_and_island(80);
        let st = bodies.wake_stats();
        assert!(!bodies.list[80].asleep);
        assert_eq!(st.index_builds, 0, "unrelated propped sleepers must not trigger index build on single parked wake: {st:?}");
        assert!(st.body_visits <= 200, "single parked wake must stay <= 200 visits, got {st:?}");
    }
}

/// Regression (#2855):
/// 1) A speculative `predict_blast` crater beneath a sleeping body must not trigger `asleep_unsupported`
///    (confirmed geometry still holds the sleeper until the authoritative edit lands).
/// 2) `settle()` must verify every newly-sleeping member against exact geometric support (`under != Hangs`)
///    so a stale `hold.on` pointer to a distant/non-supporting body can never put an unsupported body to sleep.
#[test]
fn predicted_blast_and_unverified_island_hold_never_leave_asleep_unsupported() {
    // Part 1: speculative `predict_blast` directly under a sleeping crate on the road.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let crate_ = body(&mut bodies, [6, 6, 6], STEEL, [X, ROAD, Z]);
        of(&mut bodies, crate_).persist_sleep = true;
        steps(&mut bodies, 300);
        assert!(the(&bodies, crate_).asleep, "crate must sleep on confirmed road");
        assert_eq!(bodies.asleep_unsupported(), 0);

        // Speculative prediction carves the cells beneath the crate without committing confirmed edits.
        assert!(bodies.predict_blast(1, [X + 3, ROAD - 1, Z + 3], 12));
        assert_eq!(
            bodies.asleep_unsupported(),
            0,
            "speculative predict_blast must not flag a sleeper standing on confirmed ground"
        );
    }

    // Part 2: quiet body hovering 10 cells above another sleeper with a stale `hold.on` link must not sleep.
    {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let lower = body(&mut bodies, [6, 6, 6], STEEL, [X, ROAD, Z]);
        of(&mut bodies, lower).persist_sleep = true;
        steps(&mut bodies, 300);
        assert!(the(&bodies, lower).asleep, "lower crate sleeps on the road");

        let upper = body(&mut bodies, [6, 6, 6], STEEL, [X, ROAD + 18, Z]);
        {
            let b = of(&mut bodies, upper);
            b.persist_sleep = true;
            b.vel = [0.0; 3];
            b.spin = [0.0; 3];
            b.still = STILL_FOR + 1.0;
            b.hold.rest_on_for_test(lower);
        }
        bodies.broadphase_stale = true;
        let mut budget = 8;
        bodies.settle(&mut budget);
        assert!(
            !the(&bodies, upper).asleep,
            "settle() must reject putting an unsupported quiet body to sleep even with a stale hold.on"
        );
        assert_eq!(bodies.asleep_unsupported(), 0);
    }
}
