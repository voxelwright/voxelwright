//! What holds up the feet of somebody on foot and is no ground (#2498): the top of a car, one the page draws
//! (`drawn.rs`) or one that is stepped here, and any loose thing too heavy to be kicked aside. Whoever stands on it
//! goes where it goes: their legs push against how fast it is there, and not against the road.
//!
//! Nothing here pushes back on what is stood on: a person is a twentieth of a car.
use super::*;
use crate::bodies::{drawn::DrawnCars, FIGURE_REACH};

/// The top of something under a foot: how far under where the foot starts, how fast it goes there, and which body it is
/// (0: a car that is only drawn).
#[derive(Clone, Copy)]
pub(in crate::bodies) struct Deck {
    pub(super) far: f32,
    pub(super) vel: V,
    pub(super) id: u32,
}

/// How deep in a top a foot's start may be for the foot to be on it still (cells): what a fall goes through in a step.
/// Deeper, whoever it is stands in the side of the thing, and is put out of it sideways.
const INTO: f32 = 3.0;

/// How wide round a body on foot is to the side of a drawn car, how fast it is let out of one it is in, and the most a car
/// that comes at them on the road pushes (cells, cells a second). A quicker one runs them down, which is the page's to say.
const ROUND: f32 = 2.5;
const LETS_OUT: f32 = 12.0;
const PUSHES: f32 = 30.0;

impl Bodies {
    /// Where the drawn cars are for the step to come, and which of them are not in the solver as well.
    pub(in crate::bodies) fn step_drawn(&mut self, dt: f32) {
        if self.drawn.is_empty() {
            // (Those of the step before are none of them.)
            self.drawn_alone.clear();
        }
        if self.drawn.is_empty() || !dt.is_finite() || dt <= 0.0 {
            return;
        }
        self.drawn.step(dt.min(STEP * FEW_STEPS), self.origin);
        let mut alone = std::mem::take(&mut self.drawn_alone);
        self.drawn.alone(|same| self.list.iter().any(|b| b.count > 0 && b.live.as_ref().is_some_and(|l| l.rides() && !l.ghost) && same(b)), &mut alone);
        self.drawn_alone = alone;
    }

    /// Finds what each foot of the figure `i` has under it that is no ground, and stops its fall at it.
    pub(super) fn find_decks(&mut self, i: usize, live: &mut Live) {
        for foot in &mut live.feet {
            foot.deck = None;
        }
        // (Sideways on a wall it stands on what the wall is made of.)
        if live.upright <= 0.0 {
            return;
        }
        let b = &self.list[i];
        let (a, weight) = (b.aabb(), b.inv_mass);
        let near = |o: &Body| {
            let c = o.aabb();
            (0..3).all(|k| c.min[k] <= a.max[k] && c.max[k] >= a.min[k] - if k == 1 { FIGURE_REACH } else { 0.0 })
        };
        let drawn = !self.drawn.is_empty();
        let mut things = std::mem::take(&mut self.deck_things);
        things.clear();
        // (Of what is loose, only what is heavier than they are: the rest is in their way, and is kicked out of it. Nor what they have just
        // broken out of a wall: it flies by them, and a slab of it lifted them off their feet, #2969.)
        things.extend(self.list.iter().enumerate().filter(|&(j, o)| j != i && o.count > 0 && o.inv_mass < weight && !o.ghostly() && !o.live.as_ref().is_some_and(|l| l.figure) && near(o) && !self.own_piece(b.id, o.id)).map(|(j, _)| j));
        if things.is_empty() && !drawn {
            self.deck_things = things;
            return;
        }
        let mut sunk: Option<Deck> = None;
        for foot in &mut live.feet {
            let start = add(b.pos, turn(b.rot, sub(foot.at, b.com)));
            let mut best: Option<Deck> = None;
            let mut meet = |far: f32, vel: V, id: u32| {
                if far >= -INTO && far <= foot.reach && best.is_none_or(|d| far < d.far) {
                    best = Some(Deck { far, vel, id });
                }
            };
            if drawn {
                tops(&self.drawn, &self.drawn_alone, start, &mut meet);
            }
            for &j in &things {
                let o = &self.list[j];
                if let Some(far) = top_of(o, start, foot.reach) {
                    meet(far, o.speed_at(sub(add(start, [0.0, -far, 0.0]), o.pos)), o.id);
                }
            }
            if let Some(d) = best {
                if d.far < 0.0 && sunk.is_none_or(|s| d.far < s.far) {
                    sunk = Some(d);
                }
                foot.deck = Some(Deck { far: d.far.max(0.0), ..d });
            }
        }
        self.deck_things = things;
        // A leg is a spring, and gives way under a fall from a roof: the body is stopped by the top itself.
        if let Some(d) = sunk {
            let b = &mut self.list[i];
            b.pos[1] -= d.far;
            b.vel[1] = b.vel[1].max(d.vel[1]);
        }
    }

    /// Holds the figure `i` out of the sides of the drawn cars: whatever its legs did, it goes no further into one. (One that
    /// is stepped here meets their box in the solver.)
    pub(super) fn keep_out(&mut self, i: usize, live: &Live) {
        let most = if live.feet.iter().any(|f| f.deck.is_some()) { f32::MAX } else { PUSHES };
        let b = &mut self.list[i];
        // (From over what a step takes to the top of the head: what is lower is stood on.)
        let foot = [b.pos[0], b.pos[1] - b.com[1] + 1.0, b.pos[2]];
        let tall = b.size[1] as f32 - 1.0;
        for &k in &self.drawn_alone {
            if !self.drawn.car(k).near(foot, add(foot, [0.0, tall, 0.0]), ROUND) {
                continue;
            }
            if let Some((out, deep, goes)) = self.drawn.side_at(k, foot, tall, ROUND) {
                let least = dot(goes, out).min(most) + ((deep - 0.3) * 8.0).clamp(0.0, LETS_OUT);
                let more = least - dot(b.vel, out);
                if more > 0.0 {
                    b.vel = add(b.vel, scale(out, more));
                }
            }
        }
    }
}

fn tops(drawn: &DrawnCars, alone: &[usize], start: V, meet: &mut impl FnMut(f32, V, u32)) {
    for &k in alone {
        if drawn.car(k).near(start, start, 0.0) || drawn.car(k).near(sub(start, [0.0, FIGURE_REACH, 0.0]), start, 0.0) {
            if let Some((far, vel)) = drawn.top_under(k, start) {
                meet(far, vel, 0);
            }
        }
    }
}

/// How far straight down from `start` the top of a body is. A vehicle is solid all the way up under its roof, as it is to
/// whoever walks into it (`hull::meet_body`).
pub(in crate::bodies) fn top_of(o: &Body, start: V, reach: f32) -> Option<f32> {
    if let Some(hull) = o.live.as_ref().and_then(|l| l.hull.as_ref()) {
        let up = turn(o.rot, [0.0, 1.0, 0.0])[1];
        // (On its side or its roof it is met as it lies, by its cells.)
        if up > 0.7 {
            let (lo, hi) = hull.bounds();
            let [x, y, z] = back(o.rot, sub(start, o.pos));
            if x < lo[0] || x > hi[0] || z < lo[2] || z > hi[2] {
                return None;
            }
            return Some((y - hull.local_top_y(o, x, x, z, z)) / up);
        }
    }
    o.ray_cell(start, [0.0, -1.0, 0.0], 0.0, reach).map(|(far, ..)| far)
}
