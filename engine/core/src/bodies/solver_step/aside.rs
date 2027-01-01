//! Who walks or runs pushes light loose pieces out of the way (#3175).
//!
//! A piece that leans on the world passes on all it is pushed with: a splinter of 15 kg between a runner and a wall stopped
//! the runner as the wall would. So a light one is no obstacle to a body on its legs: it takes the body's own speed at most,
//! and the body pays for its weight once. Two are met as everything is: what is heavier, and what flies at the body by itself.
//! What is behind the piece is not asked: a wall stops the body itself, once the piece is in it as deep as it is thick.
use super::*;

/// The heaviest piece that is pushed aside (kg).
const LIGHT: f32 = 20.0;
/// A piece that flies at the body with more speed of its own than this (cells/s) strikes it, and is met as ever while it
/// does. All of its own speed counts and none of the body's: one that lies there and is run into brings nothing.
const STRIKES: f32 = 35.0;
/// The least share of that speed that has to go at the body, the way a touch pushes: what flies past it strikes nothing.
const AT_IT: f32 = 0.2;
/// A touch whose way is less upright than this is beside the body: what it stands on or has on its head still bears.
const BESIDE: f32 = 0.7;

#[cfg(test)]
thread_local! {
    /// For the tests that ask what it changes: nothing is pushed aside.
    pub(in crate::bodies) static OFF: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

impl Bodies {
    /// For two bodies that touch at `found` (each way pushes `i`): if one goes on its legs and the other is a light loose
    /// piece, moves the piece on and drops the touches beside the body.
    pub(super) fn push_aside(&mut self, i: usize, j: usize, met: Option<Meeting>, found: &mut Vec<(V, V, V, f32)>) {
        #[cfg(test)]
        if OFF.get() {
            return;
        }
        let walks = |b: &Body| b.live.as_ref().is_some_and(|live| live.strides());
        let light = |b: &Body| b.live.is_none() && b.felled.is_none() && b.inv_mass * LIGHT >= 1.0;
        let (body, piece, sign) = if walks(&self.list[i]) && light(&self.list[j]) {
            (i, j, -1.0)
        } else if walks(&self.list[j]) && light(&self.list[i]) {
            (j, i, 1.0)
        } else {
            return;
        };
        let beside = |n: V| n[1].abs() < BESIDE;
        let flies = self.list[piece].vel;
        let speed = dot(flies, flies).sqrt();
        // (One that the body pushes on goes as fast as the body does, and comes no nearer.)
        let nears = sub(flies, self.list[body].vel);
        let at_it = |f: &(V, V, V, f32)| beside(f.2) && [flies, nears].iter().all(|v| dot(*v, f.2) * sign < -AT_IT * speed);
        if speed > STRIKES && found.iter().any(at_it) {
            return;
        }
        // From the body to the piece, level.
        let way = found.iter().filter(|f| beside(f.2)).fold([0.0; 3], |sum, f| add(sum, [f.2[0] * sign, 0.0, f.2[2] * sign]));
        if dot(way, way) < 1e-4 {
            return;
        }
        let way = unit(way);
        let (goes, moves) = (dot(self.list[body].vel, way), dot(flies, way));
        found.retain(|f| !beside(f.2));
        if goes > 0.0 && goes > moves {
            let (heavy, light) = (1.0 / self.list[body].inv_mass, 1.0 / self.list[piece].inv_mass);
            let mut to = goes;
            if met.is_none() {
                to = (heavy * goes + light * moves) / (heavy + light);
                self.list[body].vel = add(self.list[body].vel, scale(way, to - goes));
            }
            self.list[piece].vel = add(flies, scale(way, to - moves));
        }
    }
}
