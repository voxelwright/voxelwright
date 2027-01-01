//! Who walks or runs pushes light loose pieces out of the way (#3175).
//!
//! A piece that leans on the world passes on all it is pushed with: a splinter of 15 kg between a runner and a wall stopped
//! the runner as the wall would. So a light one is no obstacle to a body on its legs: it takes the body's own speed at most,
//! and the body pays for its weight once. What is heavier, or comes at the body fast, is met as everything is.
use super::*;

/// The heaviest piece that is pushed aside (kg).
const LIGHT: f32 = 20.0;
/// A piece that comes at the body faster than this (cells/s) strikes it, and is met as ever until the two are apart.
const STRIKES: f32 = 40.0;
/// A touch whose way is less upright than this is beside the body: what it stands on or has on its head still bears.
const BESIDE: f32 = 0.7;

#[cfg(test)]
thread_local! {
    /// For the tests that ask what it changes: nothing is pushed aside.
    pub(in crate::bodies) static OFF: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

impl Bodies {
    /// For two bodies that touch at `found` (each way pushes `i`): if one goes on its legs and the other is a light loose
    /// piece, moves the piece on and drops the touches beside the body. Returns whether the piece struck it instead.
    pub(super) fn push_aside(&mut self, i: usize, j: usize, met: Option<Meeting>, found: &mut Vec<(V, V, V, f32)>) -> bool {
        #[cfg(test)]
        if OFF.get() {
            return false;
        }
        let walks = |b: &Body| b.live.as_ref().is_some_and(|live| live.strides());
        let light = |b: &Body| b.live.is_none() && b.felled.is_none() && b.inv_mass * LIGHT >= 1.0;
        let (body, piece, sign) = if walks(&self.list[i]) && light(&self.list[j]) {
            (i, j, -1.0)
        } else if walks(&self.list[j]) && light(&self.list[i]) {
            (j, i, 1.0)
        } else {
            return false;
        };
        if met.is_some_and(|m| m.struck) {
            return true;
        }
        let beside = |n: V| n[1].abs() < BESIDE;
        // From the body to the piece, level.
        let way = found.iter().filter(|f| beside(f.2)).fold([0.0; 3], |sum, f| add(sum, [f.2[0] * sign, 0.0, f.2[2] * sign]));
        if dot(way, way) < 1e-4 {
            return false;
        }
        let way = unit(way);
        let (goes, moves) = (dot(self.list[body].vel, way), dot(self.list[piece].vel, way));
        if moves < -STRIKES {
            return true;
        }
        found.retain(|f| !beside(f.2));
        if goes > 0.0 && goes > moves {
            let (heavy, light) = (1.0 / self.list[body].inv_mass, 1.0 / self.list[piece].inv_mass);
            let mut to = goes;
            if met.is_none() {
                to = (heavy * goes + light * moves) / (heavy + light);
                self.list[body].vel = add(self.list[body].vel, scale(way, to - goes));
            }
            self.list[piece].vel = add(self.list[piece].vel, scale(way, to - moves));
        }
        false
    }
}
