//! The step's counts (`stats.rs`, #1924): published by `advance` alone, and nothing it did at once left out.
use super::*;
use crate::kinds::{BRICK, OWN, kind};

const X: i32 = 700;
const Z: i32 = 4060;

/// A full support queue, its jobs far apart.
fn full_queue(b: &mut Bodies, y: i32) {
    for i in 0..b.support_job_limit() {
        b.enqueue_support_job([X + 500 + 200 * i as i32, y, Z], SETTLE, None);
    }
}

#[test]
fn a_job_finished_at_once_by_a_charge_in_the_step_is_counted() {
    let mut b = Bodies::new();
    let y = city::ground(X, Z) + 40;
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X, x1: X + 8, y0: y, y1: y + 8, z0: Z, z1: Z + 8, kind: kind(BRICK, OWN) }]), false, None);
    full_queue(&mut b, y);
    b.fuses.push(([X + 4, y, Z + 4], 6, 0.0));
    b.advance(1.0 / 30.0);
    let told = stats::told();
    assert_eq!(told.fuses_fired, 1);
    assert!(told.forced_jobs >= 1, "{told:?}");
    assert!(told.forced_cells > 0 && told.cold_sectors > 0 && told.sector_builds > 0, "{told:?}");
}

#[test]
fn what_is_counted_between_steps_is_not_told() {
    let mut b = Bodies::new();
    b.advance(1.0 / 30.0);
    let (told, builds) = (stats::told(), stats::sector_builds());
    b.release_box_below_sync([X, city::ground(X, Z) + 10, Z], 4, [32, 32, 32], 8, 4);
    assert!(stats::sector_builds() > builds);
    assert_eq!((stats::told().sync_releases, stats::told().sector_builds), (told.sync_releases, told.sector_builds));
    b.advance(1.0 / 30.0);
    assert_eq!(stats::told().sync_releases, 0);
}

/// The builds of all the askers together, which never come to more than the call's builds.
fn asked(t: &StepStats) -> u32 {
    t.contact_builds + t.support_builds + t.far_builds + t.tall_builds + t.break_builds + t.rest_builds
}

#[test]
fn a_steps_builds_are_told_by_what_asked_for_them() {
    let mut b = Bodies::new();
    let y = city::ground(X, Z) + 40;
    b.ground.push(Edit::Boxes(vec![BoxRun { x0: X, x1: X + 8, y0: y, y1: y + 8, z0: Z, z1: Z + 8, kind: kind(BRICK, OWN) }]), false, None);
    full_queue(&mut b, y);
    b.fuses.push(([X + 4, y, Z + 4], 6, 0.0));
    b.advance(1.0 / 30.0);
    let told = stats::told();
    // The queue was full, so the charge's job was gathered at once: its sectors were the support's.
    assert!(told.support_builds > 0, "{told:?}");
    assert!(asked(&told) <= told.sector_builds, "{told:?}");
    // A step that builds nothing tells none, whoever asked before.
    b.advance(0.0);
    assert_eq!(asked(&stats::told()), 0);
}

#[test]
fn what_a_motor_feels_for_is_asked_by_the_contacts() {
    let mut b = Bodies::new();
    // Off the ground, so that nothing touches: only its wheels reach down.
    let size = [40usize, 14, 18];
    let id = b.spawn(vec![kind(BRICK, OWN); size[0] * size[1] * size[2]], size, [X, city::ground(X, Z) + 12, Z], false);
    let mut motor = vec![0.0, 0.88, 70.0, 750.0, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 420.0];
    for (x, z, front) in [(32.0f32, 2.5f32, 1.0f32), (32.0, 15.5, 1.0), (8.0, 2.5, 0.0), (8.0, 15.5, 0.0)] {
        motor.extend([x, 3.5, z, 20.0, front, 1.0]);
    }
    assert!(b.motor(id, &motor));
    b.drive(id, 0.15, 0.0, 0.0, false, false);
    stats::begin();
    let builds = stats::sector_builds();
    b.step(1.0 / 120.0, &mut 1);
    let built = stats::sector_builds() - builds;
    stats::publish();
    let told = stats::told();
    assert!(built > 0, "the wheels built nothing: {told:?}");
    assert_eq!(told.contact_builds, built, "{told:?}");
}

#[test]
fn the_innermost_stage_asks_and_the_one_round_it_asks_again_after() {
    stats::begin();
    {
        let _far = stats::asking(stats::Asker::Far);
        crate::bodies::stats::built_a_sector();
        {
            let _support = stats::asking(stats::Asker::Support);
            crate::bodies::stats::built_a_sector();
            crate::bodies::stats::built_a_sector();
        }
        crate::bodies::stats::built_a_sector();
    }
    // Asked by none: an edit's.
    crate::bodies::stats::built_a_sector();
    stats::publish();
    let told = stats::told();
    assert_eq!((told.far_builds, told.support_builds, asked(&told)), (2, 2, 4));
}
