//! A motor boat (#2542): a hull that floats at its draught, rises onto the water with speed, and carves its turns.
//!
//! All of it is forces, found at the hull samples of `float.rs` against the still sea and handed to the solver with every
//! other body's buoyancy. No pose is set, and gravity stays the solver's. Rates are per unit of the boat's mass, so one
//! set of numbers holds for a small boat and a large one.
use super::super::float::{SAMPLES, wet_points};
use super::super::*;
use super::{Archetype, FRONTS, HOLD, Live};
use crate::water::BuoyancyResult;

/// How far under the hull's bottom the propeller turns (cells). Its push there lifts the bow as the boat gathers way.
const LEG: f32 = 4.0;
/// Planing lift: the push square to the bottom, per unit mass, for each cell/s ahead and each cell/s the water meets the
/// bottom at (1/cells). All of the bottom is wet at 1; it falls with the length that is.
const PLANE: f32 = 0.1;
/// How steeply the bottom meets the water with the hull level (radians): a hull's bottom rises towards its bow.
const RAKE: f32 = 0.03;
/// How far the bottom slopes up to each side, as rise over the half width. A hull that slips sideways meets the water with
/// that side of its bottom, which lifts it: so it leans into its turn.
const DEADRISE: f32 = 0.46;
/// Drag along the hull at its draught and `top`, against `thrust`. On the plane about half of that hull is wet, so
/// at `top` the two are even.
const DRAG: f32 = 1.85;
/// Drag at low speed (1/s): along the hull, up and down, and across it.
const SLOW_DRAG: V = [0.3, 3.0, 1.0];
/// Drag across the hull for each cell/s ahead (1/cells): the keel, which makes the boat go where it points.
const KEEL: f32 = 0.05;
/// What the leg turns aside for each cell/s ahead, squared, against the angle it is turned by (1/cells).
const RUDDER: f32 = 0.0025;
/// The most any of the rates above grows with (cells/s): twice a fast boat. Past it a step of 1/120 s would overshoot.
const FASTEST: f32 = 400.0;

/// How close together its bow and its stern feel for what stands in the water (cells), so that no pile slips in between
/// two places, and at how many heights.
const FEELS: f32 = 2.0;
const ROWS: usize = 3;

/// What a boat is made to do.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoatTune {
    /// How deep its bottom lies at rest (cells).
    pub draught: f32,
    /// What its propeller gathers at full throttle (cells/s²).
    pub thrust: f32,
    /// About how fast it goes at full throttle, on the plane (cells/s).
    pub top: f32,
    /// How far the leg turns at full rudder (radians).
    pub rudder: f32,
}

impl Default for BoatTune {
    /// A 6 m runabout: about 65 km/h.
    fn default() -> Self {
        Self { draught: 4.0, thrust: 70.0, top: 180.0, rudder: 0.5 }
    }
}

impl BoatTune {
    fn clean(self) -> Option<Self> {
        let Self { draught, thrust, top, rudder } = self;
        [draught, thrust, top, rudder].iter().all(|v| v.is_finite()).then(|| Self {
            draught: draught.clamp(1.0, 40.0),
            thrust: thrust.clamp(0.0, 300.0),
            top: top.clamp(20.0, FASTEST),
            rudder: rudder.clamp(0.0, 0.8),
        })
    }
}

/// State unique to a boat.
#[derive(Clone, Copy, Debug)]
pub struct BoatState {
    pub tune: BoatTune,
    /// The last of the places its bow and stern feel at (`feel_bows`). A hull that was cut has its places worked out anew.
    felt: Option<V>,
}

impl Bodies {
    /// Makes a living thing without feet a boat, or tunes one that is. It stays one when its motor is told again
    /// (`Live::set`). What rolls, walks or is only drawn is none.
    pub fn set_boat(&mut self, id: u32, tune: BoatTune) -> bool {
        let Some(tune) = tune.clean() else { return false };
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_mut().unwrap();
        if live.figure || live.ghost || !live.feet.is_empty() {
            return false;
        }
        let felt = live.boat().and_then(|boat| boat.felt);
        live.archetype = Archetype::Boat(BoatState { tune, felt });
        b.rouse();
        true
    }

    /// Every boat meets things all across its bow and its stern. A body's own places are spread over all of it, some 5
    /// cells apart, and a pile 3 cells thick went in between them.
    pub(in crate::bodies) fn feel_bows(&mut self) {
        for b in &mut self.list {
            let Some(live) = b.live.as_mut() else { continue };
            let along = if FRONTS[live.front as usize][0] != 0.0 { 0 } else { 2 };
            let Archetype::Boat(boat) = &mut live.archetype else { continue };
            if boat.felt.is_some() && boat.felt == b.points.last().copied() {
                continue;
            }
            let size = b.size.map(|v| v as f32);
            let across = 2 - along;
            let steps = (size[across] / FEELS).ceil().max(1.0) as usize;
            for end in [0.0, size[along]] {
                for row in 1..=ROWS {
                    for k in 0..=steps {
                        let mut p = [0.0, size[1] * row as f32 / (ROWS + 1) as f32, 0.0];
                        p[along] = end;
                        p[across] = size[across] * k as f32 / steps as f32;
                        b.points.push(sub(p, b.com));
                    }
                }
            }
            boat.felt = b.points.last().copied();
        }
    }
}

/// The motor's turn: what it was told runs out. The push is the water's to give (`forces`).
pub(super) fn step_boat(live: &mut Live, b: &Body, h: f32) {
    live.heard += h;
    live.hop = false;
    live.on = 0;
    let front = turn(b.rot, FRONTS[live.front as usize]);
    live.heading = front[2].atan2(front[0]);
}

/// The sea's hold on a boat's hull at this speed, and with `driven` its propeller's push.
pub(in crate::bodies) fn forces(b: &Body, live: &Live, boat: &BoatState, sea: f32, vel: V, spin: V, driven: bool) -> BuoyancyResult {
    let tune = boat.tune;
    // Its cells fill their box, as a carved body's always do.
    let size = b.size.map(|v| v as f32);
    let (lo, hi) = (scale(b.com, -1.0), sub(size, b.com));
    let front = FRONTS[live.front as usize];
    let right = cross(front, [0.0, 1.0, 0.0]);
    let [ahead_w, up_w, right_w] = [front, [0.0, 1.0, 0.0], right].map(|v| turn(b.rot, v));
    let mass = 1.0 / b.inv_mass;
    // At its draught, level, the shares of all samples add up to one.
    let share_of = size[1] / (tune.draught.min(size[1]) * SAMPLES);
    let bottom = 3.0 / SAMPLES;
    let drag = DRAG * tune.thrust / (tune.top * tune.top);
    let mut buoy = BuoyancyResult::default();
    let mut push = |force: V, r: V| {
        buoy.force = add(buoy.force, force);
        buoy.torque = add(buoy.torque, cross(r, force));
    };
    // What pushes sideways does so at the height of the middle of mass. The samples are a box with no chines to bite,
    // and pushed at its bottom, it tripped over its own keel.
    let level = |local: V| turn(b.rot, [local[0], 0.0, local[2]]);
    let mut wet_sum = 0.0;
    wet_points(b, sea, lo, hi, front, |u, local, wet| {
        wet_sum += wet;
        let share = mass * wet * share_of;
        let r = turn(b.rot, local);
        let v = add(vel, cross(spin, r));
        let [along, rise, aside] = [ahead_w, up_w, right_w].map(|way| dot(v, way));
        let fast = along.abs().min(FASTEST);
        push([0.0, G * share, 0.0], r);
        push(scale(ahead_w, -(SLOW_DRAG[0] + drag * fast) * along * share), r);
        push(scale(up_w, -SLOW_DRAG[1] * rise * share), r);
        push(scale(right_w, -(SLOW_DRAG[2] + KEEL * fast) * aside * share), level(local));
        if u[1] < 1.0 / 3.0 {
            // The bottom, a third of the samples. Water meets it first at its bow end, and pushes hardest there.
            let [to_bow, to_right] = [front, right].map(|way| dot(way, u.map(|v| 2.0 * v - 1.0)));
            let out = unit(sub(scale(right_w, DEADRISE * to_right), up_w));
            let meets = (dot(v, out) + RAKE * along.max(0.0)).max(0.0);
            push(scale(out, -PLANE * fast * meets * (1.0 + to_bow) * mass * wet * bottom), r);
        }
    });
    // The stern's bottom edge: with that out of the water, so is the propeller, wherever the leg's tip may be.
    let stern = [0, 1, 2].map(|a| match front[a] {
        _ if a == 1 => lo[1],
        f if f > 0.0 => lo[a],
        f if f < 0.0 => hi[a],
        _ => 0.5 * (lo[a] + hi[a]),
    });
    let in_water = (sea - b.pos[1] - turn(b.rot, stern)[1]).clamp(0.0, 1.0);
    if driven && live.heard < HOLD && in_water > 0.0 {
        let leg = sub(stern, [0.0, LEG, 0.0]);
        let along = dot(vel, ahead_w);
        let jet = live.go * tune.thrust;
        let aside = RUDDER * along * along.abs().min(FASTEST) + jet;
        push(scale(ahead_w, jet * in_water * mass), turn(b.rot, leg));
        push(scale(right_w, -live.turn * tune.rudder * aside * in_water * mass), level(leg));
    }
    if wet_sum > 0.0 {
        buoy.submerged_ratio = (wet_sum / SAMPLES).min(1.0);
        buoy.submerged_cells = ((buoy.submerged_ratio * b.count as f32).round() as usize).max(1);
    }
    buoy
}
