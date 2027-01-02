//! What a tear takes of a wall, asked before any of it is changed.
use super::*;
use crate::kinds::{OWN, PLASTER, kind};

const FLOOR: i32 = 2400;
const LINE: i32 = 4060;

fn block(x: std::ops::Range<i32>, y: std::ops::Range<i32>, z: std::ops::Range<i32>, stuff: Kind) -> Vec<Run> {
    y.flat_map(|y| z.clone().map(move |z| Run { x0: x.start, x1: x.end, y: FLOOR + y, z: LINE + z, kind: stuff })).collect()
}

/// The tear round an opening 5 wide and 19 high in a wall of plaster at `x` that hangs on what is left of it over the opening, with
/// more of the town (`own`) and what somebody put there since.
fn tear(x: i32, own: Vec<Run>, theirs: Vec<Run>) -> Tear {
    let mut bodies = Bodies::new();
    living::tests::level(&mut bodies);
    let plaster = kind(PLASTER, OWN);
    let wall = [block(x..x + 2, 0..3, -3..3, plaster), block(x..x + 2, 3..24, -12..12, plaster)].concat();
    for runs in [wall, own] {
        bodies.ground.push(Edit::Runs(runs), false, None);
    }
    bodies.ground.worlds_own = bodies.ground.edits.len();
    bodies.ground.push(Edit::Runs(theirs), false, None);
    let cells: Vec<[i32; 3]> = block(x..x + 2, 0..19, -2..3, plaster).iter().flat_map(|r| (r.x0..r.x1).map(|x| [x, r.y, r.z])).collect();
    let gap = Breach {
        car: 0, boat: false, runner: true, cells: cells.iter().map(|&c| (c, plaster, false)).collect(), drawn: Vec::new(), furniture: false, pieces: Vec::new(),
        energy: 0.0, weight: 0.0, middle: [0.0; 3], face: plaster, vel: [70.0, 0.0, 0.0], tree: false, wall: None,
    };
    bodies.tear(&gap, &Wall { thin: 0, cells })
}

/// What grows on a wall goes with every cell of it, be it in a plate of its own or in what was left between them.
#[test]
fn leaves_go_with_the_wall_they_are_on() {
    let mut all = 0;
    for x in (0..24).map(|k| 800 + 32 * k) {
        let torn = tear(x, block(x + 2..x + 3, 0..24, -12..12, kind(LEAVES, OWN)), Vec::new());
        let hang = torn.cells.iter().filter(|(c, _)| c[0] == x + 1 && !torn.drawn.contains(&[x + 2, c[1], c[2]])).count();
        assert_eq!(hang, 0, "{x}: of {}", torn.cells.len());
        all += torn.cells.len();
    }
    assert!(all > 24 * 100, "{all}");
}

/// A small thing that somebody put on a wall keeps what is behind it, also where all round that goes.
#[test]
fn what_somebody_hung_on_a_wall_keeps_its_wall() {
    for (x, z) in (0..24).flat_map(|k| [(800 + 32 * k, -7), (800 + 32 * k, 5)]) {
        let torn = tear(x, Vec::new(), block(x + 2..x + 3, 9..11, z..z + 2, kind(LEAVES, OWN)));
        let behind = torn.cells.iter().filter(|(c, _)| (z..z + 2).contains(&(c[2] - LINE)) && (9..11).contains(&(c[1] - FLOOR))).count();
        assert_eq!(behind, 0, "{x} {z}");
    }
}
