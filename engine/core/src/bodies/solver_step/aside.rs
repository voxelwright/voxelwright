//! Who walks or runs pushes light loose pieces out of the way (#3175).
//!
//! A piece that leans on the world passes on all it is pushed with: a splinter of 15 kg between a runner and a wall stopped
//! the runner as the wall would. So a light one is no obstacle to a body on its legs: it takes the body's own speed at most,
//! and the body pays for its weight once. Three are met as everything is: what is heavier, what flies at the body by itself,
//! and what stands before something that would stop the body anyway.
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
/// How far past a piece the body's way is looked at (cells): what a sprint goes in a step, and a little.
const BEHIND: f32 = 0.6;
/// What only grazes the sides of that way does not stop the body (cells).
const GRAZES: f32 = 0.25;

#[cfg(test)]
thread_local! {
    /// For the tests that ask what it changes: nothing is pushed aside.
    pub(in crate::bodies) static OFF: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

impl Bodies {
    /// For two bodies that touch at `found` (each way pushes `i`): if one goes on its legs and the other is a light loose
    /// piece, moves the piece on and drops the touches beside the body. Returns whether the piece is held by what is behind
    /// it instead: until the two are apart it is then met as ever.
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
        let flies = self.list[piece].vel;
        let speed = dot(flies, flies).sqrt();
        // (One that the body pushes on goes as fast as the body does, and comes no nearer.)
        let nears = sub(flies, self.list[body].vel);
        let at_it = |f: &(V, V, V, f32)| beside(f.2) && [flies, nears].iter().all(|v| dot(*v, f.2) * sign < -AT_IT * speed);
        if speed > STRIKES && found.iter().any(at_it) {
            return false;
        }
        // From the body to the piece, level.
        let way = found.iter().filter(|f| beside(f.2)).fold([0.0; 3], |sum, f| add(sum, [f.2[0] * sign, 0.0, f.2[2] * sign]));
        if dot(way, way) < 1e-4 {
            return false;
        }
        let way = unit(way);
        let (goes, moves) = (dot(self.list[body].vel, way), dot(flies, way));
        // One that keeps up has room before it.
        let follows = moves > 5.0 && moves > goes * 0.5;
        // Where the legs are told to go, and not the way of the touches: that turns about once the body is in the piece.
        let meant = self.list[body].live.as_ref().map_or(way, |live| {
            let (sin, cos) = live.heading.sin_cos();
            unit([live.go * cos - live.side * sin, 0.0, live.go * sin + live.side * cos])
        });
        if !follows && dot(meant, way) > 0.0 && self.stopped_behind(body, piece, meant) {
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
            self.list[piece].vel = add(flies, scale(way, to - moves));
        }
        false
    }

    /// Whether a body that goes along `way` would be stopped where the piece before it ends: by the world over half of its
    /// front or more, or by something no lighter than itself. A splinter's end or a brick in its way is no such thing.
    fn stopped_behind(&mut self, body: usize, piece: usize, way: V) -> bool {
        let (one, other) = (self.list[body].aabb(), self.list[piece].aabb());
        let end = |b: &Aabb| (0..3).map(|k| if way[k] > 0.0 { b.max[k] * way[k] } else { b.min[k] * way[k] }).sum::<f32>();
        let far = (end(&other) - end(&one)).max(0.0) + BEHIND;
        let (inv_mass, size) = (self.list[body].inv_mass, self.list[body].size);
        let half = size[1] * size[0].min(size[2]) / 2;
        let steps = far.ceil() as i32;
        for step in 1..=steps {
            let on = scale(way, far * step as f32 / steps as f32);
            let (min, max) = (add(one.min, add(on, [GRAZES; 3])), add(one.max, add(on, [-GRAZES; 3])));
            let heavy = |(k, b): (usize, &Body)| {
                k != body && k != piece && b.inv_mass <= inv_mass && !b.ghostly() && {
                    let b = b.aabb();
                    (0..3).all(|k| b.min[k] < max[k] && b.max[k] > min[k])
                }
            };
            if self.list.iter().enumerate().any(heavy) {
                return true;
            }
            let (low, high) = (self.origin.cell(min), self.origin.cell(max));
            let mut shut = 0;
            for y in low[1]..=high[1] {
                for z in low[2]..=high[2] {
                    for x in low[0]..=high[0] {
                        shut += self.ground.stops(x, y, z) as usize;
                    }
                }
            }
            if shut >= half {
                return true;
            }
        }
        false
    }
}
