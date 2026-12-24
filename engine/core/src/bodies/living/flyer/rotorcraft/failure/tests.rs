use super::super::Rotorcraft;
use crate::bodies::living::tests::{shell, the, tipped};
use crate::bodies::*;
use crate::kinds::{BRICK, OWN, STEEL, kind};

const X: i32 = 20_000;
const Y: i32 = 2400;
const Z: i32 = 10_000;
const MOTOR: [f32; 11] = [0.0, 1.0, 120.0, 150.0, 0.0, 0.0, 40.0, 20.0, 1.5, 0.0, 150.0];

fn craft(strike: bool) -> (Bodies, u32) {
    let mut bodies = Bodies::new();
    let size = [18, 6, 8];
    let id = bodies.spawn(shell(size, kind(STEEL, OWN)), size, [X - 9, Y, Z - 4], false);
    assert!(bodies.motor(id, &MOTOR));
    assert!(bodies.enable_rotorcraft(id));
    if strike {
        // A sign in the first blade arc, well outside the cabin.
        bodies.change(vec![Run { x0: X + 40, x1: X + 41, y: Y + 6, z: Z + 6, kind: kind(BRICK, OWN) }]);
    }
    (bodies, id)
}

fn rotor(bodies: &Bodies, id: u32) -> Rotorcraft {
    the(bodies, id).live.as_ref().unwrap().flight().unwrap().rotorcraft.unwrap()
}

fn fly(bodies: &mut Bodies, id: u32, collective: f32, lateral: f32, steps: usize) {
    for _ in 0..steps {
        assert!(bodies.drive_rotorcraft(id, collective, 0.0, lateral, 0.0));
        bodies.out.clear();
        bodies.advance(STEP);
    }
}

#[test]
fn a_strike_during_climb_cuts_thrust_on_the_same_step() {
    let (mut bodies, id) = craft(false);
    fly(&mut bodies, id, 1.0, 0.0, 60);
    assert!(rotor(&bodies, id).thrust > G);
    // Three turns since takeoff. The next sweep spans the last and current hub height.
    let y = (the(&bodies, id).pos[1] + 3.5).floor() as i32;
    bodies.change((y - 1..=y).map(|y| Run {
        x0: X + 40, x1: X + 41, y, z: Z + 6, kind: kind(BRICK, OWN),
    }).collect());
    fly(&mut bodies, id, 1.0, 0.0, 1);
    let hit = rotor(&bodies, id);
    assert!(hit.strike.is_some());
    assert!(hit.thrust < 0.5 * G, "still lifting at {} cells/s²", hit.thrust);
}

#[test]
fn strike_cuts_hover_even_at_full_collective_after_retune() {
    let (mut intact, id) = craft(false);
    fly(&mut intact, id, 0.0, 0.0, 360);
    let hover = the(&intact, id).pos[1];
    assert!((hover - (Y + 3) as f32).abs() < 5.0);
    assert!(the(&intact, id).vel[1].abs() < 1.0);

    for collective in [0.0, 1.0] {
        let (mut bodies, id) = craft(true);
        fly(&mut bodies, id, collective, 0.0, 1);
        let hit = rotor(&bodies, id);
        assert_eq!(hit.strike, Some([X + 40, Y + 6, Z + 6]));
        let mut tuned = MOTOR;
        tuned[6] = 80.0;
        assert!(bodies.motor(id, &tuned));
        assert!(bodies.enable_rotorcraft(id));
        assert_eq!(rotor(&bodies, id).rpm, hit.rpm);
        // A second obstacle crosses the opposite blade. No new strike or second RPM cut.
        bodies.change(vec![Run { x0: X - 30, x1: X - 29, y: Y + 6, z: Z - 12, kind: kind(BRICK, OWN) }]);
        for _ in 1..360 {
            let before = rotor(&bodies, id);
            fly(&mut bodies, id, collective, 0.0, 1);
            let after = rotor(&bodies, id);
            assert_eq!(after.strike, hit.strike);
            assert!(after.rpm > 0.9 * before.rpm && after.rpm < 360.0);
            let b = the(&bodies, id);
            assert!(!b.asleep && !b.live.as_ref().unwrap().holds_itself_up());
        }
        let b = the(&bodies, id);
        eprintln!("collective {collective}, drop {:.1} cells, sink {:.1} cells/s, {:.1} RPM",
            hover - b.pos[1], -b.vel[1], rotor(&bodies, id).rpm);
        assert!(hover - b.pos[1] > 100.0 && b.vel[1] < -50.0);
    }
}

#[test]
fn unloaded_descent_builds_rpm_for_a_brief_flare() {
    let run = |pull| {
        let (mut bodies, id) = craft(true);
        fly(&mut bodies, id, -1.0, 0.0, 240);
        let reserve = rotor(&bodies, id).rpm;
        let sink = -the(&bodies, id).vel[1];
        assert!(reserve > 200.0 && sink > 60.0, "reserve {reserve}, sink {sink}");
        fly(&mut bodies, id, pull, 0.0, 40);
        let rpm = rotor(&bodies, id).rpm;
        let end = -the(&bodies, id).vel[1];
        eprintln!("pull {pull}, RPM {reserve:.1} -> {rpm:.1}, sink {sink:.1} -> {end:.1} cells/s");
        if pull > 0.0 {
            assert!(end < sink && end > 0.0 && rpm < reserve);
        }
        (rpm, end)
    };
    let (free, drop) = run(-1.0);
    let (loaded, flare) = run(1.0);
    assert!(free - loaded > 30.0 && drop - flare > 10.0);
}

#[test]
fn residual_spin_allows_limited_cyclic() {
    let (mut bodies, id) = craft(true);
    fly(&mut bodies, id, 0.0, 1.0, 150);
    let b = the(&bodies, id);
    assert!((3.0..20.0).contains(&tipped(b)), "tilt {}°", tipped(b));
    assert!(b.vel[2] > 1.0 && b.vel[1] < -30.0);
}

#[test]
fn hard_landing_crushes_a_one_cell_brick_roof() {
    let (mut bodies, id) = craft(true);
    const ROOF: i32 = Y - 90;
    bodies.change((Z - 20..Z + 20).map(|z| Run {
        x0: X - 20, x1: X + 20, y: ROOF, z, kind: kind(BRICK, OWN),
    }).collect());
    let holes = |bodies: &mut Bodies| {
        (Z - 20..Z + 20).flat_map(|z| (X - 20..X + 20).map(move |x| (x, z)))
            .filter(|&(x, z)| !bodies.ground.solid(x, ROOF, z)).count()
    };
    assert_eq!(holes(&mut bodies), 0);
    assert!(!bodies.ground.solid(X, ROOF - 1, Z));
    let mut sink = 0.0;
    for _ in 0..360 {
        sink = -the(&bodies, id).vel[1];
        fly(&mut bodies, id, 0.0, 0.0, 1);
        if bodies.crushes > 0 {
            break;
        }
    }
    let missing = holes(&mut bodies);
    eprintln!("roof impact at {sink:.1} cells/s, {} crushes, {missing} missing bricks", bodies.crushes);
    assert_eq!(bodies.crushes, 1);
    assert!(sink > 60.0 && missing > 0);
}
