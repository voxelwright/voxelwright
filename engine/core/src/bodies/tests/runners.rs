//! Someone who runs with the strength of a given mass goes through light walls and keeps running (#2969). What is thick,
//! or of concrete or steel, stops them as it stops anyone, and so does everything when they were given none.
use super::*;
use crate::kinds::{PLASTER, STEEL};
use living::tests::{level, person, run, spot, the};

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
    assert_eq!(the(&bodies, id).live.as_ref().unwrap().smashes(), Some(STRONG));
    assert!(bodies.smash(id, 0.0) && the(&bodies, id).live.as_ref().unwrap().smashes().is_none());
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
