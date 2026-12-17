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
