use crate::bodies::living::tests::{level, shell, spot, the, tipped};
use crate::bodies::*;
use crate::kinds::{OWN, STEEL, kind};

const MOTOR: [f32; 11] = [0.0, 1.0, 120.0, 150.0, 0.0, 0.0, 40.0, 20.0, 1.5, 0.0, 150.0];

fn craft() -> (Bodies, u32) {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let size = [18, 6, 8];
    let id = bodies.spawn(shell(size, kind(STEEL, OWN)), size, low, false);
    assert!(bodies.motor(id, &MOTOR));
    (bodies, id)
}

fn heading(b: &Body) -> f32 {
    let front = turn(b.rot, [1.0, 0.0, 0.0]);
    front[2].atan2(front[0]).to_degrees()
}

fn bank(b: &Body) -> f32 {
    let right = turn(b.rot, [0.0, 0.0, 1.0]);
    let up = turn(b.rot, [0.0, 1.0, 0.0]);
    (-right[1]).atan2(up[1]).to_degrees()
}

#[test]
fn cyclic_banks_without_yaw() {
    let fly = || {
        let (mut bodies, id) = craft();
        assert!(bodies.enable_rotorcraft(id));
        let mut poses = Vec::new();
        let mut step = |bodies: &mut Bodies, [collective, forward, lateral, yaw]: [f32; 4]| {
            assert!(bodies.drive_rotorcraft(id, collective, forward, lateral, yaw));
            bodies.out.clear();
            bodies.advance(STEP);
            let b = the(bodies, id);
            poses.push((b.pos.map(f32::to_bits), b.rot.map(f32::to_bits)));
        };

        let start = spot(&bodies, id);
        for _ in 0..90 {
            step(&mut bodies, [1.0, 0.0, 0.0, 0.0]);
        }
        let high = spot(&bodies, id);
        let climb = high[1] - start[1];
        assert!(climb > 0.0, "climb {climb}");
        let mut drift = 0.0_f32;
        for _ in 0..90 {
            step(&mut bodies, [0.0, 0.0, 1.0, 0.0]);
            drift = drift.max(heading(the(&bodies, id)).abs());
        }
        let b = the(&bodies, id);
        let lateral = spot(&bodies, id)[2] - high[2];
        eprintln!("climb {climb:.2}, lateral {lateral:.2} cells, bank {:.2}°, heading drift {drift:.2}°", bank(b));
        assert!(lateral > 2.0 && drift < 3.0);
        assert!(bank(b) > 5.0, "lateral cyclic must bank the craft");

        for _ in 0..240 {
            step(&mut bodies, [0.0; 4]);
        }
        let settled = the(&bodies, id);
        let hover = settled.pos[1];
        assert!(settled.vel[2].abs() < 1.0, "released cyclic should damp drift");
        let mut tilt = 0.0_f32;
        let mut height_change = 0.0_f32;
        for _ in 0..360 {
            step(&mut bodies, [0.0; 4]);
            let b = the(&bodies, id);
            tilt = tilt.max(tipped(b));
            height_change = height_change.max((b.pos[1] - hover).abs());
        }
        assert!(tilt < 3.0 && height_change < 5.0, "tilt {tilt}°, height change {height_change}");
        let before = heading(the(&bodies, id));
        for _ in 0..90 {
            step(&mut bodies, [0.0, 0.0, 0.0, 1.0]);
            assert!(bank(the(&bodies, id)).abs() < 3.0);
        }
        let yaw = heading(the(&bodies, id)) - before;
        eprintln!("hover tilt {tilt:.2}°, height change {height_change:.2} cells, yaw {yaw:.2}°");
        assert!(yaw > 15.0, "yaw {yaw}°");
        poses
    };
    assert_eq!(fly(), fly());
}

#[test]
fn only_opted_in_flyers_accept_axes_and_keep_rotor_thrust_across_retunes() {
    let (mut bodies, id) = craft();
    assert!(!bodies.enable_rotorcraft(0));
    assert!(!bodies.drive_rotorcraft(id, 1.0, 0.0, 0.0, 0.0));
    let mut with_foot = MOTOR.to_vec();
    with_foot.extend([9.0, 1.0, 4.0, 6.0, 0.0, 1.0]);
    assert!(bodies.motor(id, &with_foot));
    assert!(!bodies.enable_rotorcraft(id), "a flying walker has feet");
    with_foot[4] = 0.55;
    assert!(bodies.motor(id, &with_foot));
    assert!(!bodies.enable_rotorcraft(id), "a vehicle can also have lift");

    assert!(bodies.motor(id, &MOTOR));
    assert!(bodies.enable_rotorcraft(id));
    assert!(bodies.drive_rotorcraft(id, 1.0, 0.0, 0.0, 0.0));
    for _ in 0..60 {
        bodies.advance(STEP);
    }
    let thrust = |b: &Body| b.live.as_ref().unwrap().flight().unwrap().rotorcraft.unwrap().thrust;
    let before = thrust(the(&bodies, id));
    assert!(before > G);
    let mut tuned = MOTOR;
    tuned[6] = 60.0;
    assert!(bodies.motor(id, &tuned));
    assert_eq!(thrust(the(&bodies, id)), before);
    assert!(bodies.drive_rotorcraft(id, 0.0, 1.0, 0.0, 0.0));
    bodies.advance(STEP);
    let b = the(&bodies, id);
    assert_eq!(b.vel[0], 0.0, "a level rotor has no horizontal thrust yet");
    assert!(b.spin[2] < 0.0 && b.spin[2] >= -16.0 * STEP, "bounded nose-down acceleration");
    for _ in 0..89 {
        bodies.advance(STEP);
    }
    assert!(the(&bodies, id).vel[0] > 2.0);
}

#[test]
fn axes_are_cleaned_wake_on_lateral_alone_and_expire_together() {
    let (mut bodies, id) = craft();
    assert!(bodies.enable_rotorcraft(id));
    assert!(bodies.drive_rotorcraft(id, 1.0, 0.0, 0.0, 0.0));
    for _ in 0..600 {
        bodies.advance(STEP);
    }
    assert!(the(&bodies, id).asleep);
    assert!(bodies.drive_rotorcraft(id, f32::NAN, f32::INFINITY, -2.0, f32::NEG_INFINITY));
    let b = the(&bodies, id);
    let live = b.live.as_ref().unwrap();
    assert_eq!([live.rise, live.go, live.side, live.turn], [0.0, 0.0, -1.0, 0.0]);
    assert!(!b.asleep);
    bodies.advance(STEP);
    assert!(the(&bodies, id).spin[0] < 0.0);

    assert!(bodies.drive_rotorcraft(id, 2.0, 2.0, 2.0, -2.0));
    let live = the(&bodies, id).live.as_ref().unwrap();
    assert_eq!([live.rise, live.go, live.side, live.turn], [1.0, 1.0, 1.0, -1.0]);
    for _ in 0..90 {
        bodies.advance(STEP);
    }
    let b = the(&bodies, id);
    assert!(b.vel[1] > 1.0 && b.spin[1] > 0.1 && tipped(b) > 5.0);
    for _ in 0..480 {
        bodies.advance(STEP);
    }
    let b = the(&bodies, id);
    let live = b.live.as_ref().unwrap();
    assert_eq!([live.rise, live.go, live.side, live.turn], [0.0; 4]);
    assert!(tipped(b) < 3.0 && dot(b.vel, b.vel) < 1.0 && dot(b.spin, b.spin) < 0.01);
}
