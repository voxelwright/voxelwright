/// The box of rows of finer cells that end at the last whole number: its high corner is past its low one.
#[test]
fn the_box_of_fine_rows_at_the_end_of_the_numbers() {
    let edits = crate::read_edits(&[3, 1, 2147483646, 2147483647, 0, 0, 0x0509, 4, 1, i32::MIN, i32::MIN + 9, i32::MAX, i32::MIN, 1]);
    assert_eq!(super::reach(&edits[0]), ([536870911, 0, 0], [536870912, 1, 1]));
    assert_eq!(super::reach(&edits[1]), ([-268435456, 268435455, -268435456], [-268435454, 268435456, -268435455]));
}

use super::*;
use crate::kinds::{BRICK, CONCRETE, OWN, kind};

/// A street: flat, hard, nothing over it.
const X: i32 = 700;
const Z: i32 = 4070;

fn block(size: [usize; 3], k: Kind) -> Vec<Kind> {
    vec![k; size[0] * size[1] * size[2]]
}

fn has_record(out: &[u32], tag: u32, id: u32) -> bool {
    let mut i = 0;
    while i < out.len() {
        if out[i] == tag && out[i + 2] == id { return true; }
        i += 2 + out[i + 1] as usize;
    }
    false
}

#[derive(Default, Clone, Debug)]
pub(super) struct SfProf {
    pub gather_ms: f64,
    pub gather_max_ms: f64,
    pub gather_cold_sectors: usize,
    pub gather_slices: usize,
    pub solve_ms: f64,
    pub solve_max_ms: f64,
    pub solve_max_phase: (&'static str, &'static str),
    pub solve_slices: usize,
    pub reval_ms: f64,
    pub reval_max_ms: f64,
    pub reval_fills: usize,
    pub take_ms: f64,
    pub take_max_ms: f64,
    pub jobs_done: usize,
    pub forced_flushes: usize,
    pub forced_flush_ms: f64,
}

thread_local! {
    pub(super) static SF_PROF: std::cell::RefCell<SfProf> = std::cell::RefCell::new(SfProf::default());
    pub(super) static SYNC_RELEASE_FOR_BENCH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

thread_local! {
    pub(super) static REGION_SPAN_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

fn run(bodies: &mut Bodies, seconds: f32) -> Vec<Run> {
    let mut put: Vec<Run> = Vec::new();
    let mut t = 0.0;
    let mut n = 0;
    while t < seconds && (!bodies.list.is_empty() || !bodies.support_jobs.is_empty() || !bodies.spilt.is_empty() || !bodies.pours.is_empty()) {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        t += 1.0 / 60.0;
        n += 1;
        if std::env::var("WATCH").is_ok() && n % 6 == 0 {
            eprintln!("{t:.2}: {:?}", bodies.list.iter().map(|b| (b.id, b.pos.map(|v| (v * 10.0).round() / 10.0), b.vel.map(|v| v.round()), b.apart, (b.still * 100.0).round())).collect::<Vec<_>>());
        }
        let (mut i, out) = (0, &bodies.out);
        while i < out.len() {
            let (tag, n) = (out[i], out[i + 1] as usize);
            if tag == EDIT {
                for r in out[i + 8..i + 2 + n].as_chunks::<5>().0 {
                    put.push(Run { x0: r[0] as i32, x1: r[1] as i32, y: r[2] as i32, z: r[3] as i32, kind: r[4] as Kind });
                }
            }
            i += 2 + n;
        }
    }
    put
}

/// A hollow masonry building `size` cells (walls two thick, a floor every 35 cells) with its low corner at
/// `low`: as runs of the world.
fn cleave_building(bodies: &mut Bodies, low: [i32; 3], size: [i32; 3]) {
    let [x0, y0, z0] = low;
    let [x1, y1, z1] = [x0 + size[0], y0 + size[1], z0 + size[2]];
    let wall = kind(BRICK, OWN);
    let mut rows: Vec<Run> = Vec::new();
    for y in y0..y1 {
        let floor = (y - y0) % 35 < 2 || y + 2 >= y1;
        for z in z0..z1 {
            if floor || z < z0 + 2 || z >= z1 - 2 {
                rows.push(Run { x0, x1, y, z, kind: wall });
            } else {
                rows.push(Run { x0, x1: x0 + 2, y, z, kind: wall });
                rows.push(Run { x0: x1 - 2, x1, y, z, kind: wall });
            }
        }
    }
    bodies.ground.push(Edit::Runs(rows), false, None);
}

mod crashes;
mod drawn_cars;
mod resting;
mod blasts;
mod frames;
mod pinned;
mod counts;
pub(crate) mod anomalies;
mod captured;
mod releases;
mod sculpture;
mod cleaving;
mod burning;
mod clocks;
pub(crate) mod streaming;
mod grazes;
mod knocks;
mod fences;
mod runners;
mod landings;
mod underbody;
mod sinking;
mod swimming;
mod foliage;
mod phase4b;
mod phase4c;
mod wedged;
