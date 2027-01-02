//! Someone who runs with the strength of a given mass goes through light walls and keeps running (#2969). What is thick,
//! or of concrete or steel, stops them as it stops anyone, and so does everything when they were given none.
use super::*;
use crate::kinds::{PLASTER, STEEL};
use living::tests::{level, person, records, run, spot, the};

/// The road of `level` is under this height, and the runner's line along it.
const FLOOR: i32 = 2400;
const LINE: i32 = 4060;
const SPRINT: f32 = 70.0;
/// Where the first wall stands, and the second.
const FIRST: i32 = 800;
const SECOND: i32 = 850;
/// What carries a sprinter through plaster and glass with two thirds of their speed (kg).
const STRONG: f32 = 3000.0;

fn block(x: std::ops::Range<i32>, high: i32, z: std::ops::Range<i32>, stuff: u8) -> Vec<Run> {
    (FLOOR..FLOOR + high).flat_map(|y| z.clone().map(move |z| (y, z))).map(|(y, z)| Run { x0: x.start, x1: x.end, y, z, kind: kind(stuff, OWN) }).collect()
}

/// A wall across the whole way, higher than a room.
fn wall(x: i32, thick: i32, stuff: u8) -> Vec<Run> {
    block(x..x + thick, 30, LINE - 40..LINE + 40, stuff)
}

/// As `Ground::push` wants them: by height, then line.
fn sorted(parts: &[&[Run]]) -> Edit {
    let mut runs = parts.concat();
    runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
    Edit::Runs(runs)
}

fn two_walls() -> Vec<Run> {
    [wall(FIRST, 2, PLASTER), wall(SECOND, 3, GLASS)].concat()
}

/// How a run went.
struct Ran {
    bodies: Bodies,
    id: u32,
    /// Where they started, and where they and how fast they were after every step.
    from: V,
    way: Vec<(V, V)>,
    /// The most steps on end with no foot on anything.
    air: u32,
    /// The hardest blow they felt (cells a second).
    jolt: f32,
}

impl Ran {
    fn slowest(&self, until: f32) -> f32 {
        self.way.iter().take_while(|(at, _)| at[0] < until).map(|(_, vel)| vel[0]).fold(f32::MAX, f32::min)
    }
    fn strays(&self, axis: usize) -> f32 {
        self.way.iter().map(|(at, _)| (at[axis] - self.from[axis]).abs()).fold(0.0, f32::max)
    }
    fn end(&self) -> V {
        self.way[self.way.len() - 1].0
    }
    /// How many cells of these still stand.
    fn stand(&mut self, runs: &[Run]) -> usize {
        runs.iter().flat_map(|r| (r.x0..r.x1).map(move |x| [x, r.y, r.z])).filter(|c| self.bodies.ground.solid(c[0], c[1], c[2])).count()
    }
    /// Told to stand, for so many steps.
    fn rest(&mut self, steps: usize) {
        for _ in 0..steps {
            self.bodies.walk(self.id, 0.0, 0.0, 0.0, 0.0, false);
            self.bodies.out.clear();
            self.bodies.advance(STEP);
        }
    }
    fn on(&mut self, heading: f32, steps: usize) {
        for _ in 0..steps {
            self.bodies.walk(self.id, heading, 1.0, 0.0, 0.0, false);
            self.bodies.out.clear();
            self.bodies.advance(STEP);
            let b = the(&self.bodies, self.id);
            let live = b.live.as_ref().unwrap();
            self.air = if live.on > 0 { self.air } else { self.air + 1 };
            self.jolt = self.jolt.max(live.jolt);
            let vel = b.vel;
            self.way.push((spot(&self.bodies, self.id), vel));
        }
    }
}

/// Someone at a sprint along the road, 30 cells before the first wall, told to go on for this many steps.
fn sprint(walls: &[Run], mass: f32, heading: f32, pace: f32, steps: usize) -> Ran {
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let id = person(&mut bodies, [FIRST - 34, FLOOR + 3, LINE - 1], pace);
    bodies.ground.push(sorted(&[walls]), false, None);
    bodies.ground.worlds_own = bodies.ground.edits.len();
    assert!(bodies.smash(id, mass));
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let from = spot(&bodies, id);
    let body = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
    body.rouse();
    body.vel = [heading.cos() * pace, 0.0, heading.sin() * pace];
    let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
    ran.on(heading, steps);
    ran
}

#[test]
fn a_strong_runner_goes_through_two_light_walls_without_stopping() {
    let walls = two_walls();
    let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 240);
    let (slowest, end) = (ran.slowest(SECOND as f32 + 20.0), ran.end());
    eprintln!("slowest {slowest:.1}, ends at {end:?} from {:?}, {} steps in the air, strays {:.2} aside and {:.2} up, jolt {:.1}", ran.from, ran.air, ran.strays(2), ran.strays(1), ran.jolt);
    assert!(end[0] > SECOND as f32 + 20.0, "through both walls: {end:?}");
    assert!(slowest > SPRINT * 0.6, "and never near to stopping: {slowest}");
    assert!(slowest < SPRINT * 0.95, "it cost something: {slowest}");
    assert!(ran.air <= 2, "with the feet on the floor: {} steps off it", ran.air);
    assert!(ran.strays(2) < 1.0 && ran.strays(1) < 1.5, "in a straight line: {} aside, {} up", ran.strays(2), ran.strays(1));
    assert!(ran.jolt < 15.0, "and is not hurt by it: {}", ran.jolt);
    // From the floor to over the head, and a cell to spare on either side.
    let hole = |x: i32, thick| block(x..x + thick, 19, LINE - 2..LINE + 3, 0);
    assert_eq!(ran.stand(&[hole(FIRST, 2), hole(SECOND, 3)].concat()), 0, "nothing is left in the way");
    assert!(ran.stand(&walls) > walls.len(), "and most of the walls stands");
}

#[test]
fn who_was_given_no_strength_is_stopped_by_the_first_wall() {
    let walls = two_walls();
    let whole: usize = walls.iter().map(|r| (r.x1 - r.x0) as usize).sum();
    let mut ran = sprint(&walls, 0.0, 0.0, SPRINT, 240);
    assert!(ran.end()[0] < FIRST as f32, "stopped: {:?}", ran.end());
    assert_eq!(ran.stand(&walls), whole, "and nothing of it is broken");
}

#[test]
fn what_is_thick_or_hard_stops_a_strong_runner() {
    for (label, walls) in [
        ("a steel column", block(FIRST..FIRST + 24, 40, LINE - 12..LINE + 12, STEEL)),
        ("a concrete column", block(FIRST..FIRST + 24, 40, LINE - 12..LINE + 12, CONCRETE)),
        ("a thin steel plate", wall(FIRST, 1, STEEL)),
        ("plaster 40 cm thick", wall(FIRST, 4, PLASTER)),
        ("a tall wooden post", block(FIRST..FIRST + 3, 60, LINE - 2..LINE + 2, WOOD)),
        ("plaster on concrete", [wall(FIRST, 2, PLASTER), wall(FIRST + 2, 2, CONCRETE)].concat()),
    ] {
        let whole: usize = walls.iter().map(|r| (r.x1 - r.x0) as usize).sum();
        let mut ran = sprint(&walls, 6000.0, 0.0, SPRINT, 180);
        let plain = sprint(&walls, 0.0, 0.0, SPRINT, 180);
        // (Round a post they come, as anyone does.)
        assert!(ran.end()[0] < FIRST as f32 || label == "a tall wooden post", "{label}: {:?}", ran.end());
        assert_eq!(ran.stand(&walls), whole, "{label} is whole");
        let bits = |r: &Ran| r.way.iter().map(|(at, vel)| [*at, *vel].map(|v| v.map(f32::to_bits))).collect::<Vec<_>>();
        assert!(bits(&ran) == bits(&plain), "{label} stops them as it does anyone, to the bit");
    }
}

#[test]
fn a_runner_without_the_energy_is_stopped_and_breaks_nothing() {
    for (label, mass, pace) in [("too light", 300.0, SPRINT), ("at a walk", STRONG, 20.0)] {
        let walls = two_walls();
        let whole: usize = walls.iter().map(|r| (r.x1 - r.x0) as usize).sum();
        let mut ran = sprint(&walls, mass, 0.0, pace, 300);
        assert!(ran.end()[0] < FIRST as f32, "{label}: {:?}", ran.end());
        assert_eq!(ran.stand(&walls), whole, "{label}");
    }
}

#[test]
fn the_way_back_through_both_holes_is_open_to_anyone() {
    let mut ran = sprint(&two_walls(), STRONG, 0.0, SPRINT, 240);
    assert!(ran.end()[0] > SECOND as f32 + 20.0, "through both first: {:?}", ran.end());
    // (A moment for the pieces to come to rest.)
    assert!(ran.bodies.smash(ran.id, 0.0));
    let id = ran.id;
    run(&mut ran.bodies, 3.0, id, [0.0; 3]);
    let hole = [block(FIRST..FIRST + 2, 19, LINE - 2..LINE + 3, 0), block(SECOND..SECOND + 3, 19, LINE - 2..LINE + 3, 0)].concat();
    let litter = ran.stand(&hole);
    (ran.way, ran.air) = (Vec::new(), 0);
    ran.on(std::f32::consts::PI, 420);
    eprintln!("{litter} cells of litter in the holes; going back they stray {:.2} up, {:.2} aside, {} steps in the air", ran.strays(1), ran.strays(2), ran.air);
    assert!(ran.end()[0] < FIRST as f32 - 10.0, "back before the first wall: {:?}", ran.end());
}

/// A floor of boards over a cellar, a ceiling, and a partition between them: only the partition goes.
#[test]
fn a_partition_goes_and_the_floor_and_ceiling_stay() {
    let slab = |y: std::ops::Range<i32>, stuff| y.flat_map(|y| (LINE - 11..LINE + 12).map(move |z| Run { x0: FIRST - 60, x1: FIRST + 100, y, z, kind: kind(stuff, OWN) })).collect::<Vec<_>>();
    let (storey, room) = (FLOOR + 30, 24);
    let bearing: Vec<Run> = [LINE - 14, LINE - 13, LINE - 12, LINE + 12, LINE + 13, LINE + 14].into_iter().flat_map(|z| (FLOOR..storey + room).map(move |y| Run { x0: FIRST - 60, x1: FIRST + 100, y, z, kind: kind(CONCRETE, OWN) })).collect();
    let keeps = [slab(storey - 2..storey, WOOD), slab(storey + room..storey + room + 2, WOOD), bearing].concat();
    let partition: Vec<Run> = (storey..storey + room).flat_map(|y| (LINE - 11..LINE + 12).map(move |z| Run { x0: FIRST, x1: FIRST + 2, y, z, kind: kind(PLASTER, OWN) })).collect();
    let mut bodies = Bodies::new();
    level(&mut bodies);
    bodies.ground.push(sorted(&[&keeps, &partition]), false, None);
    let id = person(&mut bodies, [FIRST - 34, storey + 3, LINE - 1], SPRINT);
    assert!(bodies.smash(id, STRONG));
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let from = spot(&bodies, id);
    let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
    // (From a stand: a sprint is reached within three metres.)
    ran.on(0.0, 130);
    let whole: usize = keeps.iter().map(|r| (r.x1 - r.x0) as usize).sum();
    assert!(ran.end()[0] > FIRST as f32 + 20.0, "{:?}", ran.end());
    assert!(ran.air <= 2 && ran.strays(1) < 1.5, "{} steps in the air, {} up or down", ran.air, ran.strays(1));
    assert_eq!(ran.stand(&keeps), whole, "floor and ceiling are whole");
}

#[test]
fn a_strong_runner_at_a_slant_goes_through_and_on_the_same_way() {
    for degrees in [-25.0f32, 15.0, 30.0] {
        let heading = degrees.to_radians();
        let ran = sprint(&wall(FIRST, 2, PLASTER), STRONG, heading, SPRINT, 180);
        let (end, off) = (ran.end(), ran.end()[2] - ran.from[2] - (ran.end()[0] - ran.from[0]) * heading.tan());
        eprintln!("{degrees} degrees: {off:.2} off the line, slowest {:.1}, {} steps in the air", ran.way.iter().map(|w| w.1[0].hypot(w.1[2])).fold(f32::MAX, f32::min), ran.air);
        assert!(end[0] > FIRST as f32 + 20.0, "{degrees} degrees: {end:?}");
        assert!(off.abs() < 4.0 && ran.air <= 2, "{degrees} degrees: {off} off the line, {} steps in the air", ran.air);
    }
}

#[test]
fn two_runs_are_the_same_to_the_bit() {
    let bits = || sprint(&two_walls(), STRONG, 0.0, SPRINT, 240).way.iter().map(|(at, vel)| [*at, *vel].map(|v| v.map(f32::to_bits))).collect::<Vec<_>>();
    assert!(bits() == bits());
}

#[test]
fn only_a_walking_figure_is_given_strength_and_only_a_sane_one() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let id = person(&mut bodies, low, SPRINT);
    let (crate_id, ghost) = (bodies.spawn(vec![kind(WOOD, OWN); 8], [2; 3], add_cells(low, 40), false), bodies.ghost([4, 14, 3], add_cells(low, 80)));
    for mass in [f32::NAN, f32::INFINITY, -1.0, 1e9] {
        assert!(!bodies.smash(id, mass), "{mass}");
    }
    assert!(!bodies.smash(ghost, STRONG) && !bodies.smash(crate_id, STRONG) && !bodies.smash(9999, STRONG), "no ghost or thing, and no one that is not there");
    let was = the(&bodies, id).inv_mass;
    assert!(bodies.smash(id, STRONG) && the(&bodies, id).inv_mass == was, "it weighs what it did");
    assert!(bodies.smash(id, 0.0) && bodies.smashed(id) == 0);
}

fn add_cells(at: [i32; 3], by: i32) -> [i32; 3] {
    [at[0] + by, at[1], at[2]]
}

/// What strength keeps of their speed: printed, to choose the mass by.
#[test]
fn more_strength_keeps_more_speed() {
    let mut last = 0.0;
    for mass in [500.0, 1000.0, 1250.0, 1500.0, 2000.0, 2500.0, 3000.0, 4000.0, 6000.0] {
        let ran = sprint(&two_walls(), mass, 0.0, SPRINT, 300);
        let at = |x: i32| ran.way.iter().skip_while(|w| w.0[0] < x as f32 - 4.0).take(10).map(|w| w.1[0]).fold(f32::MAX, f32::min);
        let through = ran.end()[0] > SECOND as f32 + 10.0;
        let slowest = if through { ran.slowest(SECOND as f32 + 20.0) } else { 0.0 };
        eprintln!("{mass} kg: through {through}, slowest {slowest:.1} = {:.0}%, at the plaster {:.1}, at the glass {:.1}, {} in the air", slowest / SPRINT * 100.0, at(FIRST), at(SECOND), ran.air);
        assert!(slowest >= last, "{mass} kg keeps no less than less does");
        last = slowest;
    }
    assert!(last > SPRINT * 0.75, "{last}");
}

/// What a town's partitions are made of: as thin as `thin` says of all that is in the row, or it holds.
#[test]
fn mixed_walls_go_by_the_least_of_what_is_in_them() {
    for (label, goes, walls) in [
        ("plaster 1", true, wall(FIRST, 1, PLASTER)),
        ("plaster 3", false, wall(FIRST, 3, PLASTER)),
        ("wood 3", true, wall(FIRST, 3, WOOD)),
        ("wood 1, plaster 1", true, [wall(FIRST, 1, WOOD), wall(FIRST + 1, 1, PLASTER)].concat()),
        ("wood 2, plaster 1", false, [wall(FIRST, 2, WOOD), wall(FIRST + 2, 1, PLASTER)].concat()),
        ("plaster 1, 20 cm of air, plaster 1", true, [wall(FIRST, 1, PLASTER), wall(FIRST + 3, 1, PLASTER)].concat()),
        ("brick 1", true, wall(FIRST, 1, BRICK)),
        ("brick 2", false, wall(FIRST, 2, BRICK)),
        ("a house's front of boards, 5 m high", true, block(FIRST..FIRST + 2, 50, LINE - 40..LINE + 40, WOOD)),
    ] {
        let ran = sprint(&walls, STRONG, 0.0, SPRINT, 180);
        let through = ran.end()[0] > FIRST as f32 + 20.0;
        eprintln!("{label}: through {through}, slowest {:.1}", if through { ran.slowest(FIRST as f32 + 20.0) } else { 0.0 });
        assert_eq!(through, goes, "{label}");
    }
}

/// On a hill the ground ahead is not taken for something thick, up to one in ten.
#[test]
fn a_fence_on_a_gentle_hill_goes_too() {
    for percent in [-10, 5, 10] {
        let top = |x: i32| FLOOR + 20 + (x - FIRST) * percent / 100;
        let across = |x: i32, low: i32, high: i32, stuff| (low..high).flat_map(move |y| (LINE - 40..LINE + 40).map(move |z| Run { x0: x, x1: x + 1, y, z, kind: kind(stuff, OWN) }));
        let hill: Vec<Run> = (FIRST - 100..FIRST + 100).flat_map(|x| across(x, FLOOR, top(x), CONCRETE)).collect();
        let fence: Vec<Run> = (FIRST..FIRST + 2).flat_map(|x| across(x, top(x), top(x) + 25, PLASTER)).collect();
        let mut bodies = Bodies::new();
        level(&mut bodies);
        bodies.ground.push(sorted(&[&hill, &fence]), false, None);
        let id = person(&mut bodies, [FIRST - 34, top(FIRST - 34) + 4, LINE - 1], SPRINT);
        assert!(bodies.smash(id, STRONG));
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let from = spot(&bodies, id);
        let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
        ran.on(0.0, 180);
        assert!(ran.end()[0] > FIRST as f32 + 20.0 && ran.air <= 2, "{percent}%: {:?}, {} steps in the air", ran.end(), ran.air);
    }
}

/// Cells of these that are gone.
fn lost(ran: &mut Ran, runs: &[Run]) -> usize {
    runs.iter().map(|r| (r.x1 - r.x0) as usize).sum::<usize>() - ran.stand(runs)
}

/// The same from `up` over the road.
fn above(runs: Vec<Run>, up: i32) -> Vec<Run> {
    runs.into_iter().filter(|r| r.y >= FLOOR + up).collect()
}

/// How often the runner and another body touched in the last step.
fn meets(ran: &Ran) -> usize {
    ran.bodies.touches.iter().filter(|t| t.b != NONE).count()
}

/// A slab of steel that stood on the pane comes down on who broke the pane: it is none of what they broke.
#[test]
fn what_came_loose_over_the_hole_falls_on_the_runner() {
    let slab = above(block(FIRST + 4..FIRST + 8, 30, LINE - 2..LINE + 3, STEEL), 20);
    let pane = block(FIRST..FIRST + 2, 20, LINE - 40..LINE + 40, GLASS);
    let mut ran = sprint(&[pane, slab].concat(), STRONG, 0.0, SPRINT, 53);
    assert_eq!(ran.bodies.list.len(), 2, "it came loose");
    let met: usize = (0..75).map(|_| { ran.rest(1); meets(&ran) }).sum();
    assert!(met > 0, "200 cells of steel went through the runner");
}

/// Their own pieces they run among, and not for good: one that comes down on them seconds later hits them.
#[test]
fn a_piece_meets_who_broke_it_out_once_it_has_had_its_time() {
    let mut ran = sprint(&wall(FIRST, 3, WOOD), STRONG, 0.0, SPRINT, 1);
    let mut own = 0;
    while ran.bodies.list.len() == 1 && ran.way.len() < 120 {
        ran.on(0.0, 1);
    }
    let piece = ran.bodies.list.iter().find(|b| b.id != ran.id).expect("a piece of the boards").id;
    for _ in 0..60 {
        ran.on(0.0, 1);
        own += meets(&ran);
    }
    assert_eq!(own, 0, "nothing of it is in their way");
    // Held up in the air for three seconds, or it would lie down and be gone; then let fall on them.
    let id = ran.id;
    for step in 0..480 {
        let over = the(&ran.bodies, id).pos;
        if step <= 360 {
            let b = ran.bodies.list.iter_mut().find(|b| b.id == piece).expect("it is still there");
            (b.pos, b.vel, b.spin, b.still) = (add(over, [0.0, if step < 360 { 60.0 } else { 20.0 }, 0.0]), [0.0; 3], [0.0; 3], 0.0);
            b.rouse();
        }
        ran.rest(1);
        own += meets(&ran);
    }
    assert!(own > 0, "it went through them still");
}

/// A strip of boards no wider than the partition on it, with a gap on either side or none, is floor. (Where the gap is so wide
/// that they have no foot on anything as they come to the partition, they have no strength there, and it stops them.)
#[test]
fn the_floor_under_a_partition_is_never_cut() {
    let storey = FLOOR + 30;
    let row = |x: std::ops::Range<i32>, y: std::ops::Range<i32>, z: std::ops::Range<i32>, stuff| y.flat_map(|y| z.clone().map(move |z| (y, z))).map(|(y, z)| Run { x0: x.start, x1: x.end, y, z, kind: kind(stuff, OWN) }).collect::<Vec<_>>();
    for (seam, tears) in [(0, false), (1, false), (2, false), (3, false), (0, true), (1, true)] {
        let slab = |x| row(x, storey - 2..storey, LINE - 11..LINE + 12, WOOD);
        let plank = slab(FIRST..FIRST + 2);
        let walls = [LINE - 14, LINE + 12].map(|z| row(FIRST - 60..FIRST + 100, FLOOR..storey + 24, z..z + 3, CONCRETE)).concat();
        let scene = [slab(FIRST - 60..FIRST - seam), plank.clone(), slab(FIRST + 2 + seam..FIRST + 100), walls].concat();
        let partition = row(FIRST..FIRST + 2, storey..storey + 24, LINE - 11..LINE + 12, PLASTER);
        let mut bodies = Bodies::new();
        level(&mut bodies);
        bodies.ground.push(sorted(&[&scene, &partition]), false, None);
        let id = person(&mut bodies, [FIRST - 34, storey + 3, LINE - 1], SPRINT);
        assert!(bodies.smash(id, STRONG));
        if tears {
            bodies.ground.worlds_own = bodies.ground.edits.len();
            assert!(bodies.rupture(id, true));
        }
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let from = spot(&bodies, id);
        let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
        ran.on(0.0, 130);
        assert_eq!(ran.end()[0] > FIRST as f32 + 20.0, seam < 2, "{seam} cells of gap: {:?}", ran.end());
        assert_eq!(lost(&mut ran, &plank), 0, "{seam} cells of gap: cells of the floor lost");
        if seam >= 2 {
            assert_eq!(lost(&mut ran, &partition), 0, "{seam} cells of gap: cells of the partition lost");
            continue;
        }
        let stub = row(FIRST..FIRST + 2, storey..storey + 19, LINE - 2..LINE + 3, 0);
        assert_eq!(ran.stand(&stub), 0, "{seam} cells of gap: and no stub of the partition is left on it");
        if tears {
            assert!(lost(&mut ran, &partition) > 250, "{seam} cells of gap: it is torn");
            assert_eq!(lost(&mut ran, &scene), 0, "{seam} cells of gap: and the floor under it is whole");
        }
    }
}

/// Who does not run on their own legs has no strength, and nobody keeps it who was put somewhere else.
#[test]
fn strength_is_for_who_runs_on_their_own_legs() {
    let mut broke = Vec::new();
    for state in ["runs", "swims", "limp", "placed", "clings", "flies", "respawned"] {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let swims = state == "swims";
        if swims {
            bodies.sea_level = Some(2430.0);
        }
        let pane = block(FIRST..FIRST + 1, 50, LINE - 40..LINE + 40, GLASS);
        bodies.ground.push(sorted(&[&pane]), false, None);
        let at = [FIRST - 34, FLOOR + if swims { 20 } else { 3 }, LINE - 1];
        let mut id = person(&mut bodies, at, SPRINT);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        // (Who swims is given none at all.)
        assert_eq!(bodies.smash(id, STRONG), !swims, "{state}");
        let motor = |lift: f32, feet: bool| [vec![0.0, 1.5, 300.0, SPRINT, 0.0, 0.0, lift, 30.0, 8.0, 38.0, 2000.0], if feet { vec![2.0, 0.5, 1.5, 6.0, 0.0, 1.0] } else { vec![] }].concat();
        match state {
            "limp" => assert!(bodies.motor(id, &motor(0.0, false))),
            "flies" => {
                assert!(bodies.motor(id, &motor(60.0, true)));
                bodies.walk(id, 0.0, 1.0, 0.0, 1.0, false);
                bodies.advance(STEP);
            }
            "placed" => assert!(bodies.place(id, [FIRST as f32 - 32.0, FLOOR as f32 + 10.1, LINE as f32 + 0.5], [0.0, 0.0, 0.0, 1.0])),
            "clings" => assert!(bodies.down(id, [0.0; 3], true)),
            "respawned" => {
                assert!(bodies.vanish(id));
                id = person(&mut bodies, at, SPRINT);
            }
            _ => {}
        }
        if !swims {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
            b.vel = [SPRINT, 0.0, 0.0];
        }
        let mut ran = Ran { bodies, id, from: [0.0; 3], way: Vec::new(), air: 0, jolt: 0.0 };
        ran.on(0.0, if swims { 230 } else { 90 });
        let gone = lost(&mut ran, &pane);
        eprintln!("{state}: {gone} cells lost, {:?}", ran.end());
        if gone > 0 {
            broke.push(state);
        }
    }
    assert_eq!(broke, ["runs"]);
}

/// A tree stands, whatever is built against it: a fence of any height, or boards as high as the crown.
#[test]
fn a_tree_stands_with_a_fence_or_boards_against_it() {
    let mut fell = Vec::new();
    for high in [0, 6, 15, 18, 19, 20, 21, 22, 30, 45, 58] {
        let stem = block(FIRST..FIRST + 3, 60, LINE - 1..LINE + 2, WOOD);
        let crown = above(block(FIRST - 8..FIRST + 10, 75, LINE - 9..LINE + 10, LEAVES), 60);
        let boards = [LINE - 30..LINE - 1, LINE + 2..LINE + 30].map(|z| block(FIRST..FIRST + 3, high, z, WOOD)).concat();
        let mut ran = sprint(&[stem.clone(), boards, crown].concat(), STRONG, 0.0, SPRINT, 160);
        let gone = lost(&mut ran, &stem);
        if gone > 0 {
            fell.push((high, gone));
        }
    }
    assert_eq!(fell, [], "the fence's height and what the stem lost");
    // And a bare post with a fence to it, as one without.
    let post = block(FIRST..FIRST + 3, 60, LINE - 1..LINE + 2, WOOD);
    let boards = [LINE - 30..LINE - 1, LINE + 2..LINE + 30].map(|z| block(FIRST..FIRST + 3, 20, z, WOOD)).concat();
    let mut ran = sprint(&[post.clone(), boards].concat(), STRONG, 0.0, SPRINT, 160);
    assert_eq!(lost(&mut ran, &post), 0, "the post");
}

/// A house's front of boards with a window over the door is no row of posts.
#[test]
fn a_front_of_boards_with_windows_opens() {
    let front = block(FIRST..FIRST + 2, 60, LINE - 40..LINE + 40, WOOD);
    let pane = |r: &Run| (FLOOR + 28..FLOOR + 42).contains(&r.y) && [LINE - 16..LINE - 4, LINE + 3..LINE + 15].iter().any(|z| z.contains(&r.z));
    let front: Vec<Run> = front.into_iter().map(|r| if pane(&r) { Run { kind: kind(GLASS, OWN), ..r } } else { r }).collect();
    let ran = sprint(&front, STRONG, 0.0, SPRINT, 180);
    assert!(ran.end()[0] > FIRST as f32 + 20.0, "{:?}", ran.end());
}

/// Counted are their own breaks, and only those: no cell that somebody else took, and no wall that held.
#[test]
fn a_figure_is_told_how_often_it_broke_through() {
    let mut ran = sprint(&two_walls(), STRONG, 0.0, SPRINT, 1);
    let id = ran.id;
    let other = person(&mut ran.bodies, [FIRST - 60, FLOOR + 3, LINE + 20], SPRINT);
    assert!(ran.bodies.smash(other, STRONG));
    let hole = block(FIRST..FIRST + 2, 3, LINE + 30..LINE + 32, 0).into_iter().map(|r| Run { kind: 0, ..r }).collect::<Vec<_>>();
    ran.bodies.ground.push(sorted(&[&hole]), false, None);
    assert_eq!(ran.bodies.smashed(id), 0, "somebody else's hole");
    let mut told = vec![0];
    for _ in 0..240 {
        ran.on(0.0, 1);
        let now = ran.bodies.smashed(id);
        if told.last() != Some(&now) {
            told.push(now);
        }
    }
    assert_eq!(told, [0, 1, 2], "one for each wall");
    assert_eq!(ran.bodies.smashed(other), 0, "and none for who stood by");
    for mass in [0.0, 500.0, STRONG] {
        assert!(ran.bodies.smash(id, mass));
        assert_eq!(ran.bodies.smashed(id), 2, "{mass} kg");
    }
    assert!(ran.bodies.place(id, [FIRST as f32 - 32.0, FLOOR as f32 + 10.1, LINE as f32 + 0.5], [0.0, 0.0, 0.0, 1.0]));
    assert_eq!(ran.bodies.smashed(id), 2, "put elsewhere");
    assert!(ran.bodies.vanish(id));
    assert_eq!(ran.bodies.smashed(id), 0, "gone");
    let next = person(&mut ran.bodies, [FIRST - 34, FLOOR + 3, LINE - 1], SPRINT);
    assert!(ran.bodies.smash(next, STRONG));
    assert_eq!((ran.bodies.smashed(next), ran.bodies.smashed(9999)), (0, 0), "someone new, and no one");
    for (label, walls) in [("steel", wall(FIRST, 1, STEEL)), ("thick plaster", wall(FIRST, 4, PLASTER))] {
        let held = sprint(&walls, STRONG, 0.0, SPRINT, 120);
        assert_eq!(held.bodies.smashed(held.id), 0, "{label} held");
    }
}

/// On the roof of something that drives they are carried, however they run: a pane over its roof holds.
#[test]
fn who_rides_has_no_strength() {
    let pane = above(block(FIRST..FIRST + 1, 40, LINE - 40..LINE + 40, GLASS), 6);
    let mut bodies = Bodies::new();
    level(&mut bodies);
    bodies.ground.push(sorted(&[&pane]), false, None);
    let size = [40usize, 4, 16];
    let cart = bodies.spawn(vec![kind(STEEL, OWN); size[0] * size[1] * size[2]], size, [FIRST - 70, FLOOR, LINE - 8], false);
    let id = person(&mut bodies, [FIRST - 50, FLOOR + 7, LINE - 1], 20.0);
    assert!(cart != 0 && bodies.smash(id, STRONG));
    run(&mut bodies, 0.5, id, [0.0; 3]);
    let from = spot(&bodies, id);
    let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
    let mut fast = 0.0f32;
    for _ in 0..90 {
        let b = ran.bodies.list.iter_mut().find(|b| b.id == cart).unwrap();
        b.rouse();
        b.vel = [60.0, 0.0, 0.0];
        ran.on(0.0, 1);
        fast = fast.max(the(&ran.bodies, id).vel[0]);
    }
    eprintln!("riding: {fast} at the most, {:?}", ran.end());
    assert!(fast > 50.0 && ran.end()[0] > FIRST as f32 - 6.0, "they came to the pane with the cart: {fast}, {:?}", ran.end());
    assert_eq!(lost(&mut ran, &pane), 0);
    assert_eq!(ran.bodies.smashed(id), 0);
}

/// Half a second from when they broke the wall.
fn opened(walls: &[Run], mut more: impl FnMut(&mut Ran, usize)) -> Ran {
    let mut ran = sprint(walls, STRONG, 0.0, SPRINT, 1);
    while ran.bodies.smashed(ran.id) == 0 && ran.way.len() < 120 {
        ran.on(0.0, 1);
    }
    for step in 0..60 {
        ran.on(0.0, 1);
        more(&mut ran, step);
    }
    ran
}

/// A camera 3.5 m behind and 0.6 m over them sees them: for half a second nothing longer than 3 cells is by them or before
/// it, and after a fifth of a second nothing at all of what they broke.
#[test]
fn the_pieces_do_not_fly_along_with_the_runner() {
    for (label, thick, stuff) in [("plaster", 2, PLASTER), ("wood", 3, WOOD), ("brick", 1, BRICK)] {
        let (mut longest, mut near, mut before) = (0, Vec::new(), Vec::new());
        let mut ran = opened(&wall(FIRST, thick, stuff), |ran, step| {
            let me = the(&ran.bodies, ran.id);
            for b in ran.bodies.list.iter().filter(|b| b.id != ran.id) {
                let off = sub(b.pos, me.pos);
                let far = dot(off, off).sqrt();
                // How far it is from the line from the camera to their head.
                let eye = [-35.0, 6.0, 0.0];
                let along = (dot(off, eye) / dot(eye, eye)).clamp(0.0, 1.0);
                let gap = sub(off, scale(eye, along));
                let (by, hides) = (far < 8.0, dot(gap, gap).sqrt() < 4.0);
                if by || hides {
                    longest = longest.max(b.size.into_iter().max().unwrap());
                }
                if by && step >= 24 {
                    near.push((step, b.id));
                }
                if hides && step >= 24 {
                    before.push((step, b.id));
                }
            }
        });
        let pieces = ran.bodies.list.len() - 1;
        ran.on(0.0, 120);
        let left = ran.stand(&block(FIRST..FIRST + thick, 19, LINE - 2..LINE + 3, 0));
        let lying = ran.bodies.list.iter().filter(|b| b.id != ran.id && (ran.bodies.origin.told(b.pos)[0] - FIRST as f32).abs() < 4.0).count();
        eprintln!("{label}: {pieces} pieces, the longest by them {longest}, {} steps with one near, {} with one before the camera, {left} cells and {lying} pieces left in the hole", near.len(), before.len());
        assert!(pieces > 0, "{label}: something flies");
        assert!(longest <= 3, "{label}: a piece {longest} cells long");
        assert!(near.is_empty() && before.is_empty(), "{label}: near them {near:?}, before the camera {before:?}");
        assert_eq!((left, lying), (0, 0), "{label}: in the hole");
    }
}

/// A wall that a runner never comes to never breaks: they stop, turn away or go back at any moment before it, at any frame rate.
#[test]
fn a_wall_nobody_reaches_never_breaks() {
    for tears in [false, true] {
        nobody_reaches(tears);
    }
}

fn nobody_reaches(tears: bool) {
    let walls = wall(FIRST, 2, PLASTER);
    let mut broke = Vec::new();
    let (mut tried, mut spared) = (0, 0);
    for fps in [30, 60, 120] {
        for (label, heading, go) in [("stops", 0.0, 0.0), ("turns left", -std::f32::consts::FRAC_PI_2, 1.0), ("turns right", std::f32::consts::FRAC_PI_2, 1.0), ("goes back", std::f32::consts::PI, 1.0)] {
            for quarter in 1..40 {
                let away = quarter as f32 * 0.25;
                let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
                assert!(ran.bodies.rupture(ran.id, tears));
                let nose = |ran: &Ran| FIRST as f32 - ran.bodies.origin.told(the(&ran.bodies, ran.id).aabb().max)[0];
                // To `away` in whole steps, and from there in frames: one more as they went, then what they changed their mind to.
                while nose(&ran) > away {
                    ran.on(0.0, 1);
                }
                let mut nearest = nose(&ran);
                for frame in 0..fps {
                    let (heading, go) = if frame == 0 { (0.0, 1.0) } else { (heading, go) };
                    ran.bodies.walk(ran.id, heading, go, 0.0, 0.0, false);
                    ran.bodies.out.clear();
                    ran.bodies.advance(1.0 / fps as f32);
                    nearest = nearest.min(nose(&ran));
                }
                let gone = lost(&mut ran, &walls);
                tried += 1;
                spared += usize::from(gone == 0);
                // (A step's travel: that near they have met it.)
                if gone > 0 && nearest > 0.7 {
                    broke.push(format!("{fps} Hz, {label} {away} before it: {gone} cells, came to {nearest:.1}"));
                }
            }
        }
    }
    eprintln!("tears {tears}: {tried} runs, {spared} left it whole, {} broke a wall they never came to", broke.len());
    assert!(spared > 0 && spared < tried);
    assert!(broke.is_empty(), "{broke:#?}");
}

/// Strength is in the legs: off a ledge, with no foot on anything, they break nothing until they stand again. The page looks
/// at their feet once a frame, and at 30 Hz they came through a pane in the air within one (the second review).
#[test]
fn nobody_breaks_anything_in_the_air() {
    for drop in [3, 6] {
        for far in 2..30 {
            let mut bodies = Bodies::new();
            level(&mut bodies);
            let edge = FIRST + 4;
            let floor: Vec<Run> = (FLOOR..FLOOR + drop).flat_map(|y| (LINE - 40..LINE + 40).map(move |z| Run { x0: FIRST - 60, x1: edge, y, z, kind: kind(CONCRETE, OWN) })).collect();
            let pane = wall(edge + far, 1, GLASS);
            bodies.ground.push(sorted(&[&floor, &pane]), false, None);
            let id = person(&mut bodies, [FIRST - 34, FLOOR + drop + 3, LINE - 1], SPRINT);
            assert!(bodies.smash(id, STRONG));
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let from = spot(&bodies, id);
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [SPRINT, 0.0, 0.0];
            let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
            for step in 0..140 {
                let before = ran.bodies.smashed(id);
                ran.on(0.0, 1);
                let on = the(&ran.bodies, id).live.as_ref().unwrap().on;
                assert!(ran.bodies.smashed(id) == before || on > 0, "{drop} down and {far} on, step {step}: broke with no foot on anything");
            }
        }
    }
}

/// What takes the strength away ends it. Off the wall again, or out of a limp, they have none until they are given it anew.
#[test]
fn strength_that_was_taken_is_not_had_again() {
    for state in ["cling", "cling, and told while there", "limp"] {
        let walls = wall(FIRST, 1, GLASS);
        let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
        let (id, bodies) = (ran.id, &mut ran.bodies);
        if state == "limp" {
            let legs = [0.0, 1.5, 300.0, SPRINT, 0.0, 0.0, 0.0, 30.0, 8.0, 38.0, 2000.0];
            assert!(bodies.motor(id, &legs));
            bodies.advance(STEP);
            assert!(bodies.motor(id, &[&legs[..], &[2.0, 0.5, 1.5, 6.0, 0.0, 1.0]].concat()));
        } else {
            assert!(bodies.down(id, [1.0, 0.0, 0.0], true));
            if state != "cling" {
                assert!(!bodies.smash(id, STRONG), "none is given there");
            }
            assert!(bodies.down(id, [0.0, -1.0, 0.0], false));
        }
        let i = ran.bodies.list.iter().position(|b| b.id == id).unwrap();
        ran.on(0.0, 1);
        assert_eq!(ran.bodies.strength_of(i), None, "{state}");
        assert!(ran.bodies.smash(id, STRONG));
        ran.on(0.0, 1);
        assert!(ran.bodies.strength_of(i).is_some() || state == "limp", "{state}: and given anew it is there");
    }
}

/// A run through a wall that stands from before, with its tear or without, and some steps after the break.
fn ruptured(walls: &[Run], tears: bool, more: usize) -> Ran {
    let mut ran = sprint(walls, STRONG, 0.0, SPRINT, 1);
    assert!(!tears || ran.bodies.rupture(ran.id, true));
    while ran.bodies.smashed(ran.id) == 0 && ran.way.len() < 400 {
        ran.on(0.0, 1);
    }
    ran.on(0.0, more);
    ran
}

/// The cells of these that are gone, and the slabs: what flies or lies and is no crumb.
fn gone(ran: &mut Ran, runs: &[Run]) -> Vec<[i32; 3]> {
    runs.iter().flat_map(|r| (r.x0..r.x1).map(move |x| [x, r.y, r.z])).filter(|c| !ran.bodies.ground.solid(c[0], c[1], c[2])).collect()
}
fn slabs(ran: &Ran) -> Vec<&Body> {
    ran.bodies.list.iter().filter(|b| b.id != ran.id && b.count > 27).collect()
}

/// The wall comes down round them, in no straight line, and big pieces of it fly. It costs them nothing, and the opening is in it.
#[test]
fn a_wall_tears_open_round_who_breaks_it() {
    for (label, thick, stuff) in [("plaster", 2, PLASTER), ("wood", 3, WOOD), ("brick", 1, BRICK)] {
        let walls = wall(FIRST, thick, stuff);
        let (mut plain, mut torn) = (ruptured(&walls, false, 0), ruptured(&walls, true, 0));
        let (cut, all) = (gone(&mut plain, &walls), gone(&mut torn, &walls));
        assert!(cut.iter().all(|c| all.contains(c)), "{label}: the opening is as it was");
        let wide = |y: i32| { let row = || all.iter().filter(move |c| c[1] == y).map(|c| c[2]); (row().min(), row().max()) };
        let edges: std::collections::BTreeSet<_> = (FLOOR..FLOOR + 20).map(wide).collect();
        let (lo, hi) = breach::bounds(all.iter().copied());
        let (was_lo, was_hi) = breach::bounds(cut.iter().copied());
        eprintln!("{label}: {} cells cut, {} gone; {}..{} wide was {}..{}, {} high was {}; {} outlines, slabs {:?}", cut.len(), all.len(), lo[2], hi[2], was_lo[2], was_hi[2], hi[1] - FLOOR + 1, was_hi[1] - FLOOR + 1, edges.len(), slabs(&torn).iter().map(|b| b.count).collect::<Vec<_>>());
        assert!(lo[2] <= was_lo[2] - 2 && hi[2] >= was_hi[2] + 2 && hi[1] >= was_hi[1] + 2, "{label}: wider and higher");
        assert!(lo[2] >= was_lo[2] - 8 && hi[2] <= was_hi[2] + 8 && hi[1] <= was_hi[1] + 9, "{label}: and no farther than that");
        assert!(edges.len() > 5, "{label}: no straight edge: {edges:?}");
        assert!(slabs(&plain).is_empty() && slabs(&torn).len() >= 3, "{label}: slabs fly");
        plain.on(0.0, 60);
        torn.on(0.0, 60);
        let bits = |r: &Ran| r.way.iter().map(|(at, vel)| [*at, *vel].map(|v| v.map(f32::to_bits))).collect::<Vec<_>>();
        assert!(bits(&plain) == bits(&torn), "{label}: they run as they would have, to the bit");
    }
}

/// The cracks are others every 32 cells, and nowhere do more than six slabs fly, or does any of it change how they run: no
/// piece falls on them, and no slab breaks what it touches.
#[test]
fn wherever_a_wall_tears_they_run_as_they_would_have() {
    let bits = |r: &Ran| r.way.iter().map(|(at, vel)| [*at, *vel].map(|v| v.map(f32::to_bits))).collect::<Vec<_>>();
    let mut most = 0;
    for (thick, stuff) in [(2, PLASTER), (3, WOOD), (1, BRICK)] {
        for x in (0..7).map(|k| FIRST + 32 * k) {
            let walls = wall(x, thick, stuff);
            let (mut plain, mut torn) = (ruptured(&walls, false, 0), ruptured(&walls, true, 0));
            let at_once = gone(&mut torn, &walls).len();
            most = most.max(torn.bodies.slabs_about());
            assert!(torn.bodies.slabs_about() <= 6, "{stuff} at {x}: {} slabs", torn.bodies.slabs_about());
            plain.on(0.0, 90);
            torn.on(0.0, 90);
            assert!(bits(&plain) == bits(&torn), "{stuff} at {x}: they run as they would have, to the bit");
            assert_eq!(gone(&mut torn, &walls).len(), at_once, "{stuff} at {x}: no more of the wall goes");
        }
    }
    assert_eq!(most, 6);
}

/// What does not let them through by itself does not come down with what does.
#[test]
fn the_tear_ends_at_what_holds() {
    let between = |r: &Run| !(LINE - 9..LINE + 9).contains(&r.z) || (LINE - 6..LINE + 6).contains(&r.z);
    let beside = |stuff, thick: i32, wide: i32| [LINE - 6 - wide, LINE + 6].into_iter().flat_map(|z| block(FIRST..FIRST + thick, 30, z..z + wide, stuff)).collect::<Vec<_>>();
    let charged: Vec<Run> = beside(PLASTER, 2, 2).into_iter().map(|r| Run { kind: r.kind | crate::kinds::CHARGED, ..r }).collect();
    for (label, holds) in [("steel", beside(STEEL, 2, 1)), ("concrete", beside(CONCRETE, 2, 2)), ("a brick pier", beside(BRICK, 3, 3)), ("a stud", beside(WOOD, 2, 2)), ("charged", charged)] {
        let plaster: Vec<Run> = wall(FIRST, 2, PLASTER).into_iter().filter(|r| between(r) || !holds.iter().any(|h| (h.y, h.z) == (r.y, r.z))).collect();
        let whole: usize = holds.iter().map(|r| (r.x1 - r.x0) as usize).sum();
        let mut ran = ruptured(&[&plaster[..], &holds].concat(), true, 120);
        assert!(!gone(&mut ran, &plaster).is_empty(), "{label}: they came through");
        assert_eq!(ran.stand(&holds), whole, "{label} stands whole");
        let past = gone(&mut ran, &plaster).iter().filter(|c| (c[2] - LINE).abs() > 9).count();
        assert_eq!(past, 0, "{label}: and so does what is behind it");
    }
}

/// A tree by the opening stands, and what is nailed to it.
#[test]
fn the_tear_spares_a_tree() {
    let stem = block(FIRST..FIRST + 3, 60, LINE + 6..LINE + 9, WOOD);
    let crown = above(block(FIRST - 8..FIRST + 10, 75, LINE - 2..LINE + 17, LEAVES), 60);
    let boards = [LINE - 30..LINE + 6, LINE + 9..LINE + 30].map(|z| block(FIRST..FIRST + 3, 19, z, WOOD)).concat();
    let mut ran = ruptured(&[stem.clone(), boards.clone(), crown].concat(), true, 120);
    assert!(lost(&mut ran, &boards) > 0, "they came through the boards");
    assert_eq!(lost(&mut ran, &stem), 0);
}

/// What a player put into a wall stays, even of the wall's own stuff.
#[test]
fn the_tear_spares_what_somebody_built() {
    let (plaster, theirs) = (wall(FIRST, 2, PLASTER), block(FIRST..FIRST + 2, 30, LINE + 5..LINE + 20, PLASTER));
    let mut ran = sprint(&plaster, STRONG, 0.0, SPRINT, 1);
    ran.bodies.ground.push(sorted(&[&theirs]), false, None);
    assert!(ran.bodies.rupture(ran.id, true));
    ran.on(0.0, 120);
    assert!(gone(&mut ran, &plaster).iter().any(|c| c[2] < LINE - 5), "the world's own side is torn");
    assert_eq!(lost(&mut ran, &theirs), 0);
}

/// The cells of these that stand and hang together with none of them on the floor.
fn adrift(ran: &mut Ran, walls: &[Run]) -> std::collections::HashSet<[i32; 3]> {
    let mut left: std::collections::HashSet<[i32; 3]> = walls.iter().flat_map(|r| (r.x0..r.x1).map(move |x| [x, r.y, r.z])).filter(|c| ran.bodies.ground.solid(c[0], c[1], c[2])).collect();
    let mut next: Vec<[i32; 3]> = left.iter().copied().filter(|c| c[1] == FLOOR).collect();
    next.iter().for_each(|c| { left.remove(c); });
    while let Some(c) = next.pop() {
        for k in 0..6 {
            let mut to = c;
            to[k / 2] += if k % 2 == 0 { 1 } else { -1 };
            if left.remove(&to) {
                next.push(to);
            }
        }
    }
    left
}

/// Nothing hangs in the air over the tear, and what lies there is not in the way back.
#[test]
fn after_the_tear_nothing_floats_and_the_way_back_is_open() {
    let walls = [wall(FIRST, 2, PLASTER), wall(SECOND, 1, BRICK)].concat();
    let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
    for _ in 0..240 {
        ran.bodies.smash(ran.id, STRONG);
        ran.bodies.rupture(ran.id, true);
        ran.on(0.0, 1);
    }
    assert!(ran.end()[0] > SECOND as f32 + 20.0, "{:?}", ran.end());
    assert!(ran.bodies.smash(ran.id, 0.0));
    ran.rest(600);
    let left = adrift(&mut ran, &walls);
    assert!(left.is_empty(), "{} cells in the air: {:?}", left.len(), left.iter().take(5).collect::<Vec<_>>());
    (ran.way, ran.air) = (Vec::new(), 0);
    ran.on(std::f32::consts::PI, 420);
    eprintln!("going back they stray {:.2} up, {:.2} aside, slowest {:.1}", ran.strays(1), ran.strays(2), ran.way.iter().skip(60).map(|w| -w.1[0]).fold(f32::MAX, f32::min));
    assert!(ran.end()[0] < FIRST as f32 - 10.0 && ran.strays(1) < 1.5, "back before the first wall: {:?}", ran.end());
}

/// The ways of a run: how many quarter turns the whole scene is turned, and how far off square they come to the wall (degrees).
const WAYS: [(i32, f32); 5] = [(0, 0.0), (1, 0.0), (2, 0.0), (3, 0.0), (0, 20.0)];

/// The same scene, turned about the place where they come to the wall.
fn turned(runs: &[Run], [x, z]: [i32; 2], quarters: i32) -> Vec<Run> {
    runs.iter().flat_map(|r| (r.x0..r.x1).map(move |x| ([x, r.z], r))).map(|([cx, cz], r)| {
        let (dx, dz) = (0..quarters).fold((cx - x, cz - z), |(dx, dz), _| (-dz - 1, dx));
        Run { x0: x + dx, x1: x + dx + 1, z: z + dz, ..*r }
    }).collect()
}

/// A run one of those ways to a scene made for the first, which breaks the wall at `x` and tears it. `there`: what else is put there.
fn torn_along(scene: &[Run], x: i32, (quarters, slant): (i32, f32), mut there: impl FnMut(&mut Ran)) -> Ran {
    let heading = (quarters as f32 * 90.0 + slant).to_radians();
    let back = [-34, -1 - (32.0 * slant.to_radians().tan()).round() as i32];
    let low = turned(&block(x + back[0]..x + back[0] + 4, 1, LINE + back[1]..LINE + back[1] + 3, PLASTER), [x, LINE], quarters);
    let low = [low.iter().map(|r| r.x0).min().unwrap(), FLOOR + 3, low.iter().map(|r| r.z).min().unwrap()];
    let mut bodies = Bodies::new();
    level(&mut bodies);
    let id = person(&mut bodies, low, SPRINT);
    bodies.ground.push(sorted(&[&turned(scene, [x, LINE], quarters)]), false, None);
    bodies.ground.worlds_own = bodies.ground.edits.len();
    run(&mut bodies, 1.0, id, [0.0; 3]);
    let from = spot(&bodies, id);
    let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
    there(&mut ran);
    assert!(ran.bodies.smash(id, STRONG) && ran.bodies.rupture(id, true));
    let body = ran.bodies.list.iter_mut().find(|b| b.id == id).unwrap();
    body.rouse();
    body.vel = [heading.cos() * SPRINT, 0.0, heading.sin() * SPRINT];
    while ran.bodies.smashed(id) == 0 && ran.way.len() < 400 {
        ran.on(heading, 1);
        if ran.bodies.smashed(id) == 0 {
            there(&mut ran);
        }
    }
    assert_eq!(ran.bodies.smashed(id), 1, "{quarters} {slant}: they came to the wall, {:?}", ran.end());
    ran
}

/// A fifth of a second after the break nothing of the tear is by them or between them and the camera (3.5 m behind, 0.6 m over),
/// whichever way they run. (At a slant the last of it is by them for up to 0.05 s more.)
#[test]
fn the_slabs_are_out_of_sight_in_a_fifth_of_a_second() {
    let places = (0..7).flat_map(|k| [("plaster", 2, PLASTER, k), ("wood", 3, WOOD, k), ("brick", 1, BRICK, k)]);
    for ((label, thick, stuff, k), way) in places.flat_map(|p| WAYS.map(|w| (p, w))) {
        let x = FIRST + 32 * k;
        let mut ran = torn_along(&wall(x, thick, stuff), x, way, |_| {});
        let heading = (way.0 as f32 * 90.0 + way.1).to_radians();
        assert!(k > 0 || !slabs(&ran).is_empty(), "{label} {way:?}");
        for step in 1..90 {
            ran.on(heading, 1);
            let me = the(&ran.bodies, ran.id).pos;
            for b in slabs(&ran) {
                let (off, eye) = (sub(b.pos, me), [-35.0 * heading.cos(), 6.0, -35.0 * heading.sin()]);
                let gap = sub(off, scale(eye, (dot(off, eye) / dot(eye, eye)).clamp(0.0, 1.0)));
                let near = dot(gap, gap).sqrt() - b.radius;
                assert!(step < if way.1 == 0.0 { 24 } else { 30 } || near > 0.0, "{label} {way:?} at {x}, step {step}: a slab of {} cells comes {near:.1} near the line of sight", b.count);
            }
        }
    }
}

/// Whichever way they run, a slab starts on the far side of its wall, clear of it.
#[test]
fn a_slab_starts_behind_the_wall() {
    for (k, way) in (0..7).flat_map(|k| WAYS.map(|w| (k, w))) {
        let x = FIRST + 32 * k;
        let ran = torn_along(&wall(x, 2, PLASTER), x, way, |_| {});
        let out = [[1.0f32, 0.0], [0.0, 1.0], [-1.0, 0.0], [0.0, -1.0]][way.0 as usize];
        assert!(!slabs(&ran).is_empty(), "{way:?} at {x}");
        for b in slabs(&ran) {
            let (lo, hi) = (ran.bodies.origin.told(b.aabb().min), ran.bodies.origin.told(b.aabb().max));
            let nearest = [lo, hi].map(|at| (at[0] - x as f32) * out[0] + (at[2] - LINE as f32) * out[1]);
            let nearest = nearest[0].min(nearest[1]);
            assert!(nearest > 1.5, "{way:?} at {x}: {} cells start {nearest:.1} from the wall's near face, which is 2 thick", b.count);
        }
    }
}

/// However many walls they run through, no more slabs are about than a phone's world bears.
#[test]
fn there_are_never_more_slabs_than_the_most() {
    let walls: Vec<Run> = (0..8).flat_map(|k| wall(FIRST + 12 * k, 1, PLASTER)).collect();
    let mut ran = sprint(&walls, 20_000.0, 0.0, SPRINT, 1);
    let mut most = 0;
    while ran.end()[0] < (FIRST + 100) as f32 && ran.way.len() < 400 {
        assert!(ran.bodies.rupture(ran.id, true));
        let before = ran.bodies.slabs_about();
        ran.on(0.0, 1);
        let now = ran.bodies.slabs_about();
        assert!(now <= before + 6, "{} out of one wall", now - before);
        most = most.max(now);
    }
    eprintln!("{most} slabs at the most");
    assert!(most > 6 && most <= breach::SLABS_IN_ALL, "{most}");
}

/// It goes with the strength it was told with, and only who has some is asked.
#[test]
fn a_tear_is_asked_for_with_every_strength() {
    let walls = wall(FIRST, 2, PLASTER);
    let mut plain = ruptured(&walls, false, 1);
    let cut = gone(&mut plain, &walls).len();
    let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
    assert!(ran.bodies.rupture(ran.id, true) && ran.bodies.smash(ran.id, STRONG), "given anew, it is without");
    ran.on(0.0, 120);
    assert_eq!(gone(&mut ran, &walls).len(), cut);
    assert!(ran.bodies.smash(ran.id, 0.0) && !ran.bodies.rupture(ran.id, true) && !ran.bodies.rupture(9999, true));
}

/// However much comes down, a break is told once, as it is without a tear: sound and dust are made of that.
#[test]
fn a_break_with_a_tear_is_told_once() {
    let walls = [wall(FIRST, 2, PLASTER), wall(SECOND, 1, BRICK)].concat();
    let told = |tears: bool| {
        let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
        assert!(!tears || ran.bodies.rupture(ran.id, true));
        let mut told: Vec<Vec<u32>> = Vec::new();
        for _ in 0..240 {
            ran.on(0.0, 1);
            told.extend(records(&ran.bodies.out, STRUCK).iter().filter(|r| r[0] == ran.id && r[1] == 0).map(|r| r.to_vec()));
        }
        assert_eq!(ran.bodies.smashed(ran.id), 2);
        told
    };
    let (plain, torn) = (told(false), told(true));
    assert_eq!(plain.len(), 2, "{plain:?}");
    assert!(plain == torn, "{plain:?} {torn:?}");
}

/// What hung there on its own before the break, and not over the tear, hangs there after it: a table's top by a shopfront fell
/// when as much was asked before the wall and behind it as the tear is wide.
#[test]
fn what_hung_before_a_torn_wall_still_hangs() {
    for (x, busy) in (0..7).flat_map(|k| [(FIRST + 32 * k, false), (FIRST + 32 * k, true)]) {
        let walls = wall(x, 2, PLASTER);
        let shelf = above(block(x - 13..x - 10, 14, LINE + 8..LINE + 12, WOOD), 12);
        let mut ran = sprint(&[walls.clone(), shelf.clone()].concat(), STRONG, 0.0, SPRINT, 1);
        assert!(ran.bodies.rupture(ran.id, true));
        // (Busy: the support of something else is still being asked as the wall breaks.)
        while ran.bodies.smashed(ran.id) == 0 && ran.way.len() < 400 {
            if busy && ran.bodies.support_jobs.is_empty() {
                ran.bodies.release_box_below([x + 400, FLOOR + 40, LINE], 0, [96, 96, 96], 48, 0);
            }
            ran.on(0.0, 1);
        }
        ran.on(0.0, 120);
        assert!(gone(&mut ran, &walls).len() > 250, "{x}: the wall is torn");
        assert_eq!(ran.stand(&shelf), 24, "{x}, busy {busy}");
    }
}

/// The road under a torn wall stays whole, also while the support of something else is still being asked. It is two cells thick
/// and lies on nothing: asked as far under the tear as round it, it was found to carry too little, and a hole fell into it.
#[test]
fn the_road_under_a_torn_wall_stays() {
    for (x, busy) in (0..7).flat_map(|k| [(FIRST + 32 * k, false), (FIRST + 32 * k, true)]) {
        let road: Vec<Run> = (FLOOR - 2..FLOOR).flat_map(|y| (LINE - 40..LINE + 40).map(move |z| Run { x0: x - 40, x1: x + 60, y, z, kind: 0 })).collect();
        let walls = wall(x, 2, PLASTER);
        let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
        assert!(ran.bodies.rupture(ran.id, true));
        while ran.bodies.smashed(ran.id) == 0 && ran.way.len() < 400 {
            if busy && ran.bodies.support_jobs.is_empty() {
                ran.bodies.release_box_below([x + 400, FLOOR + 40, LINE], 0, [96, 96, 96], 48, 0);
                assert!(!ran.bodies.support_jobs.is_empty(), "it waits");
            }
            ran.on(0.0, 1);
        }
        ran.on(0.0, 120);
        assert!(gone(&mut ran, &walls).len() > 250, "{x}: the wall is torn");
        assert_eq!(ran.stand(&road), 100 * 2 * 80, "{x}, busy {busy}");
        assert!(ran.end()[0] > x as f32 + 20.0 && ran.strays(1) < 1.0, "{x}, busy {busy}: {:?}", ran.end());
    }
}

/// A slab that flies into something does not break it, as a falling piece of a building would: it has been broken out itself.
/// (It is made heavier and faster here than any is thrown, or it would break nothing either way.)
#[test]
fn a_slab_breaks_nothing_it_flies_into() {
    let far = block(FIRST + 40..FIRST + 42, 30, LINE - 40..LINE + 40, PLASTER);
    let mut ran = ruptured(&[wall(FIRST, 2, PLASTER), far.clone()].concat(), true, 0);
    let breaks = ran.bodies.crushes;
    let by = ran.id;
    let slab = ran.bodies.list.iter_mut().filter(|b| b.id != by).max_by_key(|b| b.count).unwrap();
    assert!(slab.count >= 60, "{}", slab.count);
    (slab.pos[2], slab.vel, slab.spin, slab.inv_mass) = (slab.pos[2] + 8.0, [150.0, 0.0, 0.0], [0.0; 3], 1.0 / 300.0);
    ran.rest(60);
    assert_eq!(lost(&mut ran, &far), 0);
    assert_eq!(ran.bodies.crushes, breaks);
}

/// A slab they have just broken out is nothing to stand on, even one that lies under their feet and is heavier than they are.
#[test]
fn a_slab_of_their_own_lifts_nobody() {
    let walls = wall(FIRST, 2, PLASTER);
    let (mut plain, mut torn) = (ruptured(&walls, false, 20), ruptured(&walls, true, 20));
    let (me, by) = (the(&torn.bodies, torn.id).pos, torn.id);
    let slab = torn.bodies.list.iter_mut().filter(|b| b.id != by).max_by_key(|b| b.count).unwrap();
    (slab.pos, slab.vel, slab.spin, slab.inv_mass) = ([me[0] + 8.0, me[1] - 6.0, me[2]], [0.0; 3], [0.0; 3], 1.0 / 300.0);
    plain.on(0.0, 60);
    torn.on(0.0, 60);
    assert_eq!(torn.strays(1), plain.strays(1));
}

/// A piece of the wall that the tear leaves on nothing goes with it, in the same step: here the wall stands on a foot as wide as
/// they are, and the rest of it hangs on that.
/// (No wider: what reaches the edge of the box in which support is asked is taken for held, with a tear or without.)
#[test]
fn what_the_tear_leaves_on_nothing_goes_with_it() {
    for x in (0..7).map(|k| FIRST + 32 * k) {
        let walls: Vec<Run> = block(x..x + 2, 24, LINE - 12..LINE + 12, PLASTER).into_iter().filter(|r| r.y >= FLOOR + 3 || (LINE - 3..LINE + 3).contains(&r.z)).collect();
        let mut ran = ruptured(&walls, true, 0);
        assert_eq!(adrift(&mut ran, &walls).len(), 0, "{x}");
    }
}

/// Leaves that somebody put on a wall keep the wall behind them, though they stop nobody.
#[test]
fn the_tear_spares_a_wall_that_somebody_planted() {
    let walls = wall(FIRST, 2, PLASTER);
    let ivy: Vec<Run> = block(FIRST + 2..FIRST + 3, 20, LINE + 5..LINE + 8, LEAVES);
    let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
    ran.bodies.ground.push(sorted(&[&ivy]), false, None);
    assert!(ran.bodies.rupture(ran.id, true));
    ran.on(0.0, 120);
    let (all, behind) = (gone(&mut ran, &walls), |c: &[i32; 3]| c[1] < FLOOR + 20 && (LINE + 5..LINE + 8).contains(&c[2]));
    assert!(all.len() > 250, "torn all the same: {}", all.len());
    assert_eq!(all.iter().filter(|c| behind(c)).count(), 0);
}

/// And what it did hold comes down: a beam that lay on the wall over the tear.
#[test]
fn what_stood_on_the_torn_wall_falls() {
    let walls = block(FIRST..FIRST + 2, 22, LINE - 40..LINE + 40, PLASTER);
    let beam = above(block(FIRST..FIRST + 2, 23, LINE - 4..LINE + 1, STEEL), 22);
    let all = [walls, beam.clone()].concat();
    assert_eq!(ruptured(&all, false, 120).stand(&beam), 10, "it lies over the opening");
    let mut ran = ruptured(&all, true, 120);
    assert_eq!(ran.stand(&beam), 0);
    assert!(ran.end()[0] > FIRST as f32 + 20.0, "and they are through: {:?}", ran.end());
}

/// What hung by the torn wall alone falls, also what hung as low as they ran, over a shaft: the lowest cells that are asked about
/// were taken for held.
#[test]
fn what_hung_by_the_torn_wall_at_their_feet_falls() {
    let mut fell = 0;
    for (x, side) in (0..7).flat_map(|k| [(FIRST + 32 * k, 5), (FIRST + 32 * k, -7)]) {
        let storey = FLOOR + 20;
        let z = LINE + side;
        // (A floor on a solid block, with a shaft under a part of the wall, and a plate of steel in the wall over it.)
        let (shaft, plate) = (|r: &Run| (z - 1..z + 3).contains(&r.z), |r: &Run| r.y < FLOOR + 3 && (z..z + 2).contains(&r.z));
        let base: Vec<Run> = block(x - 60..x + 60, 20, LINE - 40..LINE + 40, CONCRETE).into_iter().flat_map(|r| if shaft(&r) { vec![Run { x1: x - 1, ..r }, Run { x0: x + 3, ..r }] } else { vec![r] }).collect();
        let up = |runs: Vec<Run>, by: i32| runs.into_iter().map(|r| Run { y: r.y + by, ..r }).collect::<Vec<_>>();
        let (walls, bin) = (up(wall(x, 2, PLASTER).into_iter().filter(|r| !plate(r)).collect(), 20), up(block(x..x + 2, 3, z..z + 2, STEEL), 20));
        let mut bodies = Bodies::new();
        level(&mut bodies);
        bodies.ground.push(sorted(&[&base, &walls, &bin]), false, None);
        bodies.ground.worlds_own = bodies.ground.edits.len();
        let id = person(&mut bodies, [x - 34, storey + 3, LINE - 1], SPRINT);
        assert!(bodies.smash(id, STRONG));
        run(&mut bodies, 1.0, id, [0.0; 3]);
        assert!(bodies.rupture(id, true));
        let from = spot(&bodies, id);
        let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
        ran.on(0.0, 130);
        assert!(ran.end()[0] > x as f32 + 10.0, "{x}: {:?}", ran.end());
        let round: Vec<Run> = up(block(x..x + 2, 4, z - 1..z + 3, 0), 20).into_iter().filter(|r| (z..z + 2).contains(&r.z) != (r.y < storey + 3)).collect();
        if ran.stand(&round) == 0 {
            fell += 1;
            assert_eq!(ran.stand(&bin), 0, "{x} {side}: it hangs on nothing");
        } else {
            eprintln!("{x} {side}: {} cells round it stand, and {} of it", ran.stand(&round), ran.stand(&bin));
        }
    }
    assert!(fell >= 2, "{fell}");
}

/// The fastest that anything of this stuff goes sideways, of what has just come loose.
fn flung(ran: &Ran, stuff: u8) -> f32 {
    ran.bodies.list.iter().filter(|b| b.id != ran.id && b.cells.iter().any(|&k| k != 0 && material(k) == stuff)).map(|b| b.vel[0].hypot(b.vel[2])).fold(0.0, f32::max)
}

/// What is too thick to be run through does not fly out of the wall with it because the wall round it went: it comes loose and
/// falls, as anything does that nothing holds.
#[test]
fn a_thick_block_in_a_torn_wall_only_falls() {
    let mut loose = 0;
    for (x, z) in (0..7).flat_map(|k| [(FIRST + 32 * k, LINE + 4), (FIRST + 32 * k, LINE - 7)]) {
        let hole = |r: &Run| (FLOOR + 6..FLOOR + 11).contains(&r.y) && (z..z + 4).contains(&r.z);
        let plaster: Vec<Run> = wall(x, 2, PLASTER).into_iter().filter(|r| !hole(r)).collect();
        let pier = above(block(x..x + 4, 11, z..z + 4, BRICK), 6);
        let mut ran = ruptured(&[&plaster[..], &pier].concat(), true, 0);
        let fast = flung(&ran, BRICK);
        assert!(fast < 3.0, "{x} {z}: it flies at {fast}");
        ran.on(0.0, 60);
        loose += usize::from(ran.stand(&pier) == 0);
    }
    assert!(loose >= 3, "{loose}");
}

/// Another wall a little farther on is not torn with theirs, though a slanting piece joins the two.
#[test]
fn the_tear_does_not_go_over_to_another_wall() {
    let mut torn = 0;
    for x in (0..7).map(|k| FIRST + 32 * k) {
        let here = [block(x..x + 2, 30, LINE - 40..LINE + 4, PLASTER), (0..5).flat_map(|k| block(x + k..x + k + 2, 30, LINE + 4 + k..LINE + 5 + k, PLASTER)).collect()].concat();
        let other = block(x + 5..x + 7, 30, LINE + 9..LINE + 40, PLASTER);
        let mut ran = ruptured(&[here.clone(), other.clone()].concat(), true, 0);
        torn += gone(&mut ran, &here).iter().filter(|c| c[2] < LINE - 5).count();
        assert_eq!(lost(&mut ran, &other), 0, "{x}");
    }
    assert!(torn > 100, "{torn}");
}

/// And a wall that they run through at a slant is one wall.
#[test]
fn a_slanting_wall_tears_to_both_sides() {
    for x in (0..7).map(|k| FIRST + 32 * k) {
        let walls: Vec<Run> = (-40..40).flat_map(|k: i32| block(x + k.div_euclid(2), 30, LINE + k..LINE + k + 1)).collect();
        fn block(x: i32, high: i32, z: std::ops::Range<i32>) -> Vec<Run> {
            super::runners::block(x..x + 2, high, z, PLASTER)
        }
        let (mut plain, mut ran) = (ruptured(&walls, false, 0), ruptured(&walls, true, 0));
        let (cut, all) = (gone(&mut plain, &walls), gone(&mut ran, &walls));
        let ((was_lo, was_hi), (lo, hi)) = (breach::bounds(cut.iter().copied()), breach::bounds(all.iter().copied()));
        assert!(lo[2] <= was_lo[2] - 2 && hi[2] >= was_hi[2] + 2, "{x}: {lo:?} {hi:?}, was {was_lo:?} {was_hi:?}");
    }
}

/// A car that only the page draws, as it is told: a box of so many cells from its middle on the road.
fn drawn_car(middle: [f32; 2], half: [f32; 2], high: usize) -> Vec<f32> {
    let mut words = vec![middle[0], FLOOR as f32, middle[1], 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, high as f32];
    words.extend([-half[0], half[0], -half[1], half[1]].repeat(high));
    words
}

/// No slab is put into what stands behind the wall, nor into who or what is there, whichever way they run.
#[test]
fn no_slab_starts_inside_anything() {
    let sides = |x: i32, long: i32, high: i32, stuff| [LINE - 30..LINE - 4, LINE + 5..LINE + 30].into_iter().flat_map(|z| block(x..x + long, high, z, stuff)).collect::<Vec<_>>();
    let mut flew = std::collections::BTreeMap::new();
    for (label, k, way) in ["a wall", "a step", "a crate", "someone", "a drawn car"].into_iter().flat_map(|label| (0..7).flat_map(move |k| WAYS.map(|w| (label, k, w)))) {
        // (At a slant they would come to what is beside the way.)
        if way.1 != 0.0 && label != "a step" {
            continue;
        }
        let x = FIRST + 32 * k;
        let behind = match label {
            "a wall" => sides(x + 4, 1, 30, STEEL),
            "a step" if way.1 == 0.0 => sides(x + 4, 20, 4, CONCRETE),
            "a step" => block(x + 4..x + 8, 4, LINE - 30..LINE - 4, CONCRETE),
            _ => Vec::new(),
        };
        // Where things are put, in the scene as it is for the first way.
        let bounds = |runs: &[Run]| breach::bounds(turned(runs, [x, LINE], way.0).iter().map(|r| [r.x0, r.y, r.z]));
        let size = if label == "a drawn car" { [40, 14, 18] } else { [4, 14, 4] };
        let places = [LINE - 5 - size[2], LINE + 6].map(|z| bounds(&block(x + 3..x + 3 + size[0], size[1], z..z + size[2], STEEL)));
        let mut there = Vec::new();
        let ran = torn_along(&[&wall(x, 2, PLASTER)[..], &behind].concat(), x, way, |ran| {
            let first = there.is_empty();
            let mut words = Vec::new();
            for (lo, hi) in places {
                match label {
                    "a crate" if first => there.push(ran.bodies.spawn(vec![kind(STEEL, OWN); 4 * 14 * 4], [4, 14, 4], lo, false)),
                    "someone" if first => there.push(person(&mut ran.bodies, [lo[0], lo[1] + 1, lo[2]], SPRINT)),
                    "a drawn car" => {
                        let of = |a: usize| ((lo[a] + hi[a] + 1) as f32 / 2.0, (hi[a] + 1 - lo[a]) as f32 / 2.0);
                        words.extend(drawn_car([of(0).0, of(2).0], [of(0).1, of(2).1], size[1] as usize));
                    }
                    _ => {}
                }
            }
            if !words.is_empty() {
                assert_eq!(ran.bodies.set_drawn_cars(&words), Some(2));
            }
        });
        let mut of: Vec<([f32; 3], [f32; 3])> = there.iter().map(|&id| the(&ran.bodies, id).aabb()).map(|b| (b.min, b.max)).collect();
        if label == "a drawn car" {
            of.extend(places.map(|(lo, hi)| (ran.bodies.origin.corner(lo), ran.bodies.origin.corner(hi.map(|v| v + 1)))));
        }
        let behind = turned(&behind, [x, LINE], way.0);
        // (By the middles of its cells: a step's travel is less than half a cell.)
        let found: Vec<&Body> = slabs(&ran).into_iter().filter(|b| !there.contains(&b.id)).collect();
        for b in &found {
            let [long, _, wide] = b.size;
            for k in (0..b.cells.len()).filter(|&k| b.cells[k] != 0) {
                let own = [(k % long) as f32 + 0.5, (k / long / wide) as f32 + 0.5, (k / long % wide) as f32 + 0.5];
                let at = add(b.pos, turn(b.rot, sub(own, b.com)));
                assert!(!of.iter().any(|o| (0..3).all(|a| at[a] > o.0[a] && at[a] < o.1[a])), "{label}, {x} {way:?}: a slab at {at:?} in who is there, {of:?}");
                let c = ran.bodies.origin.told(at).map(|v| v.floor() as i32);
                assert!(!behind.iter().any(|r| (r.x0, r.y, r.z) == (c[0], c[1], c[2])), "{label}, {x} {way:?}: a slab at {c:?}");
            }
        }
        *flew.entry(label).or_insert(0) += found.len();
    }
    eprintln!("slabs flown by what was there: {flew:?}");
    assert!(flew.values().all(|&n| n > 20), "{flew:?}");
}

/// Cars were drawn a moment ago and are not now: nothing asks for them any more.
#[test]
fn a_wall_tears_after_the_drawn_cars_have_gone() {
    let (walls, mut told) = (wall(FIRST, 2, PLASTER), 0);
    let mut ran = torn_along(&walls, FIRST, (0, 0.0), |ran| {
        let words = if told < 5 { drawn_car([FIRST as f32 - 100.0, LINE as f32 + 60.0], [20.0, 9.0], 14) } else { Vec::new() };
        assert_eq!(ran.bodies.set_drawn_cars(&words), Some(usize::from(told < 5)));
        told += 1;
    });
    assert!(told > 10 && gone(&mut ran, &walls).len() > 250, "{told}");
}

/// Two buildings of the town that touch: the tear stops at the line between their lots.
#[test]
fn a_tear_stops_at_the_next_lot() {
    use sim_scenarios::{SyntheticBaySpec, SyntheticBuilding, load_synthetic_bay};
    let (at, line) = ([600, 760], 600);
    let mut spec = SyntheticBaySpec::fine_128m(100);
    for z in [300, line] {
        spec.buildings.push(SyntheticBuilding { verts: vec![[at[0], z, 3], [at[0] + 300, z, 3], [at[0] + 300, z + 300, 3], [at[0], z + 300, 3 | 4]], roof: 220, wall: kind(PLASTER, OWN), trim: kind(PLASTER, OWN), style: 30 | (30 << 8), base: 100 });
    }
    let _bay = load_synthetic_bay(&spec).unwrap();
    assert!(crate::bay::building_at(at[1], line - 1).is_some() && crate::bay::building_at(at[1], line).is_some());
    assert_ne!(crate::bay::building_at(at[1], line - 1), crate::bay::building_at(at[1], line));
    // (A room through both, with a floor of its own, and a wall across it.)
    let fill = |x: std::ops::Range<i32>, y: std::ops::Range<i32>, stuff: Kind| y.flat_map(|y| (line - 60..line + 60).map(move |z| (y, z))).map(|(y, z)| Run { x0: x.start, x1: x.end, y, z, kind: stuff }).collect::<Vec<_>>();
    let wall = fill(at[1]..at[1] + 2, 120..150, kind(PLASTER, OWN));
    for off in [-5, 4] {
        let mut bodies = Bodies::new();
        for runs in [fill(640..860, 120..150, 0), fill(640..860, 117..120, kind(CONCRETE, OWN)), wall.clone()] {
            bodies.ground.push(Edit::Runs(runs), false, None);
        }
        bodies.ground.worlds_own = bodies.ground.edits.len();
        let id = person(&mut bodies, [at[1] - 34, 123, line + off - 1], SPRINT);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        assert!(bodies.smash(id, STRONG) && bodies.rupture(id, true));
        let from = spot(&bodies, id);
        let mut ran = Ran { bodies, id, from, way: Vec::new(), air: 0, jolt: 0.0 };
        while ran.bodies.smashed(id) == 0 && ran.way.len() < 200 {
            ran.on(0.0, 1);
        }
        let all = gone(&mut ran, &wall);
        let over = all.iter().filter(|c| (c[2] < line) != (off < 0)).count();
        eprintln!("{off} from the line: {} gone, {over} of them next door", all.len());
        assert!(all.len() > 200 && over == 0, "{off}: {} gone, {over} of them next door", all.len());
    }
}

/// A wall that turns back where they run through it at a slant is not torn on the side it does not go to.
#[test]
fn a_slant_widens_the_tear_to_one_side_only() {
    for x in (0..7).map(|k| FIRST + 32 * k) {
        let walls: Vec<Run> = (-40..40).flat_map(|k: i32| { let along = if k <= 3 { k.div_euclid(2) } else { 4 - k }; block(x + along..x + along + 2, 30, LINE + k..LINE + k + 1, PLASTER) }).collect();
        let (mut plain, mut ran) = (ruptured(&walls, false, 0), ruptured(&walls, true, 0));
        let (from, _) = breach::bounds(gone(&mut plain, &walls).into_iter());
        let wrong = gone(&mut ran, &walls).iter().filter(|c| c[2] > LINE + 5 && c[0] < from[0] - 2).count();
        assert_eq!(wrong, 0, "{x}");
    }
}

/// No cell is told twice in one change of the world: leaves between two skins of a wall are on a face of both.
#[test]
fn a_tear_tells_each_cell_once() {
    for x in (0..7).map(|k| FIRST + 32 * k) {
        let walls = [wall(x, 1, PLASTER), wall(x + 1, 1, LEAVES), wall(x + 2, 1, PLASTER)].concat();
        let ran = ruptured(&walls, true, 0);
        let mut told = 0;
        for edit in &ran.bodies.ground.edits[1..] {
            let (Edit::Runs(rows) | Edit::Rows(rows)) = edit else { continue };
            let mut cells: Vec<[i32; 3]> = rows.iter().filter(|r| r.kind == 0).flat_map(|r| (r.x0..r.x1).map(|x| [x, r.y, r.z])).collect();
            let all = cells.len();
            cells.sort_unstable();
            cells.dedup();
            assert_eq!(all, cells.len(), "{x}");
            told += all;
        }
        assert!(told > 250, "{x}: {told}");
    }
}

/// A wall that the world has put back tears like the first time.
#[test]
fn a_mended_wall_tears_again() {
    let walls = wall(FIRST, 2, PLASTER);
    let first = gone(&mut ruptured(&walls, true, 0), &walls);
    let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
    ran.bodies.ground.push_given_back(sorted(&[&walls]), None);
    assert!(ran.bodies.rupture(ran.id, true));
    while ran.bodies.smashed(ran.id) == 0 && ran.way.len() < 400 {
        ran.on(0.0, 1);
    }
    assert!(first.len() > 250 && gone(&mut ran, &walls) == first, "{} cells first", first.len());
}

/// The wish to tear ends with the strength it was told for.
#[test]
fn a_tear_ends_with_the_strength() {
    for how in ["put elsewhere", "limp"] {
        let mut ran = sprint(&wall(FIRST, 2, PLASTER), STRONG, 0.0, SPRINT, 1);
        let id = ran.id;
        assert!(ran.bodies.rupture(id, true));
        let i = ran.bodies.list.iter().position(|b| b.id == id).unwrap();
        assert!(ran.bodies.tears(i));
        if how == "limp" {
            assert!(ran.bodies.motor(id, &[0.0, 1.5, 300.0, SPRINT, 0.0, 0.0, 0.0, 30.0, 8.0, 38.0, 2000.0]));
            ran.bodies.advance(STEP);
        } else {
            assert!(ran.bodies.place(id, [FIRST as f32 - 32.0, FLOOR as f32 + 10.1, LINE as f32 + 0.5], [0.0, 0.0, 0.0, 1.0]));
        }
        assert!(!ran.bodies.tears(i), "{how}");
    }
}

/// Where no more bodies may be, each plate of the tear is told as dust, and once.
#[test]
fn a_slab_that_cannot_be_is_dust_once() {
    let walls = wall(FIRST, 2, PLASTER);
    let dust = |full: bool| {
        let mut ran = sprint(&walls, STRONG, 0.0, SPRINT, 1);
        assert!(ran.bodies.rupture(ran.id, true));
        let most = ran.bodies.body_limit();
        for k in 0..if full { most as i32 } else { 0 } {
            ran.bodies.spawn(vec![kind(STEEL, OWN); 8], [2; 3], [FIRST + 300 + 4 * (k % 30), FLOOR, LINE - 60 + 4 * (k / 30)], false);
        }
        while ran.bodies.smashed(ran.id) == 0 && ran.way.len() < 400 {
            ran.on(0.0, 1);
        }
        let mut told: Vec<Vec<u32>> = records(&ran.bodies.out, DUST).iter().filter(|r| r[4] > 1).map(|r| r.to_vec()).collect();
        told.sort_unstable();
        (told, slabs(&ran).len())
    };
    let ((_, flew), (told, none)) = (dust(false), dust(true));
    let cells: u32 = told.iter().map(|r| r[4]).sum();
    assert!(flew > 0 && none == 0, "{flew} {none}");
    let mut ran = ruptured(&walls, true, 0);
    let (all, cut) = (gone(&mut ran, &walls).len(), gone(&mut ruptured(&walls, false, 0), &walls).len());
    eprintln!("{} rows of dust for {cells} cells, {all} gone, {cut} of them the opening's", told.len());
    assert!(cells as usize <= all, "{cells} cells of dust out of {all}");
}

/// A tear asks for no more of the world than is round it: what goes on from there, a beam here, is not followed.
#[test]
fn a_tear_loads_little_of_the_world() {
    let beam = above(block(FIRST..FIRST + 1, 12, LINE + 10..LINE + 250, STEEL), 11);
    let mut ran = sprint(&[block(FIRST..FIRST + 2, 30, LINE - 40..LINE + 10, PLASTER), beam].concat(), STRONG, 0.0, SPRINT, 1);
    assert!(ran.bodies.rupture(ran.id, true));
    let mut was = ran.bodies.ground.sectors.len();
    while ran.bodies.smashed(ran.id) == 0 && ran.way.len() < 400 {
        was = ran.bodies.ground.sectors.len();
        ran.on(0.0, 1);
    }
    let now = ran.bodies.ground.sectors.len();
    eprintln!("{was} sectors before the break, {now} after it");
    let far = ran.bodies.ground.sectors.keys().map(|k| k[2] * 64).max().unwrap();
    assert!(now - was <= 8 && far < LINE + 64, "{was} {now}, as far as {far}");
}

/// A street of the town's own buildings along x 600, each so wide and with such a front (`detail`: 8 a door, 16 an awning), hollowed to
/// a front one cell thick. Someone has run through it at `line` from the street, with the feet at `foot`.
/// `more`: what else stands there, or does not.
fn through_a_front(from: i32, wide: &[i32], (home, detail, stuff): (bool, i32, u8), line: i32, [foot, top]: [i32; 2], more: &[Run]) -> (Ran, Vec<[i32; 3]>) {
    use sim_scenarios::{SyntheticBaySpec, SyntheticBuilding, load_synthetic_bay};
    let (mut spec, mut z, own) = (SyntheticBaySpec::fine_128m(100), from, kind(stuff, OWN));
    for w in wide {
        let verts = vec![[600, z, 3], [900, z, 3], [900, z + w, 3], [600, z + w, 3 | 4 | detail << 24]];
        spec.buildings.push(SyntheticBuilding { verts, roof: 220, wall: own, trim: own, style: 30 | (30 << 8) | u32::from(home) << 16 | 7 << 24, base: 100 });
        z += w;
    }
    // (The guard clears the map when the test's next one is laid, or at its end.)
    std::mem::forget(load_synthetic_bay(&spec).unwrap());
    let fill = |x: std::ops::Range<i32>, y: std::ops::Range<i32>, kind: Kind| y.flat_map(|y| (from - 20..z + 20).map(move |z| (y, z))).map(|(y, z)| Run { x0: x.start, x1: x.end, y, z, kind }).collect::<Vec<_>>();
    let mut bodies = Bodies::new();
    for runs in [fill(601..905, 104..235, 0), fill(600..601, top..235, 0), fill(570..600, top..235, 0), fill(540..600, 102..foot, kind(CONCRETE, OWN)), fill(601..700, 102..foot, kind(CONCRETE, OWN))] {
        bodies.ground.push(Edit::Runs(runs), false, None);
    }
    // (The front itself is of one stuff all over, without its windows: what it has outside is as the town makes it.)
    bodies.ground.push(Edit::Runs((foot..top).flat_map(|y| (from..z).map(move |z| Run { x0: 600, x1: 601, y, z, kind: own })).collect()), false, None);
    bodies.ground.push(sorted(&[more]), false, None);
    bodies.ground.worlds_own = bodies.ground.edits.len();
    let front: Vec<[i32; 3]> = (foot..top).flat_map(|y| (from..z).flat_map(move |z| (580..601).map(move |x| [x, y, z]))).filter(|c| bodies.ground.solid(c[0], c[1], c[2])).collect();
    let id = person(&mut bodies, [566, foot + 3, line - 1], SPRINT);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    assert!(bodies.smash(id, STRONG) && bodies.rupture(id, true));
    let at = spot(&bodies, id);
    let mut ran = Ran { bodies, id, from: at, way: Vec::new(), air: 0, jolt: 0.0 };
    while ran.bodies.smashed(id) == 0 && ran.way.len() < 200 {
        ran.on(0.0, 1);
    }
    assert_eq!(ran.bodies.smashed(id), 1, "{line}: {:?}", ran.end());
    (ran, front)
}

/// A front tears through its trim, which is over the pavement and in no lot, and not through the trim of the next one.
#[test]
fn a_front_tears_with_its_trim_and_not_with_the_neighbours() {
    let _clear = sim_scenarios::ClearBay;
    let mut own = 0;
    for line in (604..=618).step_by(2) {
        let (mut ran, front) = through_a_front(300, &[300, 300], (true, 8, WOOD), line, [107, 150], &[]);
        let gone: Vec<[i32; 3]> = front.iter().copied().filter(|c| !ran.bodies.ground.solid(c[0], c[1], c[2])).collect();
        let (trim, wall) = (gone.iter().filter(|c| c[0] < 600).count(), gone.iter().filter(|c| c[0] == 600).count());
        let over = gone.iter().filter(|c| c[2] < 600).count();
        eprintln!("trim at {line}: {wall} of the wall and {trim} of its trim gone, {over} next door");
        assert!(wall > 150 && over == 0, "{line}: {wall}, {over} next door");
        own += trim;
    }
    assert!(own > 20, "{own}");
}

/// A fence that ends 90 cm from a building, and is nobody's, tears along its length as it does with nothing near it, and the building
/// stands whole.
#[test]
fn a_fence_by_a_building_tears_as_any() {
    use sim_scenarios::{SyntheticBaySpec, SyntheticBuilding, load_synthetic_bay};
    let went = |from: i32| {
        let (mut spec, own) = (SyntheticBaySpec::fine_128m(100), kind(PLASTER, OWN));
        let verts = vec![[600, from, 3], [900, from, 3], [900, from + 300, 3], [600, from + 300, 3 | 4]];
        spec.buildings.push(SyntheticBuilding { verts, roof: 220, wall: own, trim: own, style: 30 | (30 << 8) | 1 << 16 | 7 << 24, base: 100 });
        let _clear = load_synthetic_bay(&spec).unwrap();
        let fill = |x: std::ops::Range<i32>, y: std::ops::Range<i32>, z: std::ops::Range<i32>, kind: Kind| Edit::Runs(y.flat_map(|y| z.clone().map(move |z| (y, z))).map(|(y, z)| Run { x0: x.start, x1: x.end, y, z, kind }).collect());
        let mut bodies = Bodies::new();
        for edit in [fill(590..720, 103..235, 230..300, 0), fill(590..720, 97..103, 230..300, kind(CONCRETE, OWN)), fill(650..652, 103..128, 250..291, own)] {
            bodies.ground.push(edit, false, None);
        }
        bodies.ground.worlds_own = bodies.ground.edits.len();
        let all = |bodies: &mut Bodies, z: std::ops::Range<i32>| (103..140).flat_map(|y| z.clone().flat_map(move |z| (630..672).map(move |x| [x, y, z]))).filter(|c| bodies.ground.solid(c[0], c[1], c[2])).collect::<Vec<_>>();
        let (fence, house) = (all(&mut bodies, 250..291), all(&mut bodies, 300..306));
        // (All of the opening is within the building's reach. And they keep a cell clear of the fence's end: who reaches past the
        // end of a wall only glances off it, and with their side just at it, it was the last bit of a place that said which.)
        let line = 288;
        assert!(from != 300 || (line - 3..291).all(|z| breakup::building_of(650, z).is_none() && breakup::building_out_to(650, z).is_some()));
        let id = person(&mut bodies, [616, 106, line - 1], SPRINT);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        assert!(bodies.smash(id, STRONG) && bodies.rupture(id, true));
        let at = spot(&bodies, id);
        let mut ran = Ran { bodies, id, from: at, way: Vec::new(), air: 0, jolt: 0.0 };
        while ran.bodies.smashed(id) == 0 && ran.way.len() < 200 {
            ran.on(0.0, 1);
        }
        assert_eq!(ran.bodies.smashed(id), 1, "{from}: they broke through: {:?}", ran.end());
        let mut left = |cells: Vec<[i32; 3]>| cells.into_iter().filter(|c| !ran.bodies.ground.solid(c[0], c[1], c[2])).collect::<Vec<_>>();
        (left(fence), house.len(), left(house).len())
    };
    let (by, alone) = (went(300), went(700));
    eprintln!("{} cells of the fence gone by a building, {} alone; {} of the building's {}", by.0.len(), alone.0.len(), by.2, by.1);
    assert!(by.1 > 100 && by.2 == 0, "{} of {}", by.2, by.1);
    assert!(alone.0.len() > 150 && by.0 == alone.0);
}

/// An awning whose wall went does not hang over the pavement, be it 1.6 m wide or 2.2. What hangs beside it on its own stays.
#[test]
fn an_awning_falls_with_its_wall() {
    let _clear = sim_scenarios::ClearBay;
    let mut fell = [0, 0];
    for (z, wide) in (0..8).flat_map(|k| [(400 + 5 * k, 16), (400 + 5 * k, 22)]) {
        // (Behind the wide one there is no more wall than behind the other.)
        let past = (wide - 16) / 2;
        let gaps = (102..134).flat_map(|y| (z..z + past).chain(z + wide - past..z + wide).map(move |z| Run { x0: 600, x1: 601, y, z, kind: 0 }));
        let cabinet: Vec<Run> = (118..121).flat_map(|y| (z - 5..z - 2).map(move |z| Run { x0: 587, x1: 589, y, z, kind: kind(WOOD, OWN) })).collect();
        let more: Vec<Run> = gaps.chain(cabinet.iter().copied()).collect();
        let (mut ran, front) = through_a_front(z, &[wide], (false, 16, PLASTER), z + wide / 2, [102, 134], &more);
        let mut left: std::collections::HashSet<[i32; 3]> = front.iter().copied().filter(|c| ran.bodies.ground.solid(c[0], c[1], c[2])).collect();
        let canopy = front.iter().filter(|c| c[0] < 590).count();
        let mut next: Vec<[i32; 3]> = left.iter().copied().filter(|c| c[1] == 102).collect();
        next.iter().for_each(|c| { left.remove(c); });
        while let Some(c) = next.pop() {
            for k in 0..6 {
                let mut to = c;
                to[k / 2] += if k % 2 == 0 { 1 } else { -1 };
                if left.remove(&to) {
                    next.push(to);
                }
            }
        }
        let gone = front.iter().filter(|c| c[0] < 590 && !ran.bodies.ground.solid(c[0], c[1], c[2])).count();
        eprintln!("awning {wide} wide at {z}: {} cells in the air, {gone} of the {canopy} farthest out gone", left.len());
        assert!(canopy > 50 && left.is_empty(), "{z}: {} cells in the air", left.len());
        assert_eq!(ran.stand(&cabinet), 18, "{z}, {wide} wide: what hung beside it");
        fell[usize::from(wide > 16)] += usize::from(gone == canopy);
    }
    assert!(fell[0] > 0 && fell[1] > 0, "{fell:?}");
}
