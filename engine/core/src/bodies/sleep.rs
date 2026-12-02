//! Who is held, and who may sleep (#370). The one owner of both.
//!
//! The rule: nothing sleeps without support, and anything that loses its support wakes.
//!
//! A body is **held** by the standing world under it, by a body under it that is itself held, or by a joint at
//! rest. (And a living thing that flies and is in the air holds itself up: a broom left hanging sleeps where it
//! hangs, as it always has. Nothing afloat is held: it does not sleep.) What says so is found afresh in every step it takes (`holds`): the touches of that step that push it up,
//! and the feet it stands on. Nothing is carried over from a step before, so a floor taken away is known of in the
//! next step whoever took it. A body that sleeps takes no steps: its hold is kept as it was when it slept, and is
//! only ever ended by waking it.
//!
//! Three things happen to what has come to rest, and `settle` alone decides which:
//!
//! - It **sleeps**, a body still, with everything it touches (its island), when every one of them is held and has
//!   been quiet long enough: living things, bodies that sleep in place (`persist_sleep`), what hangs on a joint,
//!   and loose pieces that lie on any of those.
//! - It is **put down** as cells of the world (`rest`), if it is a loose piece that lies on the world, and neither
//!   on nor against anything that may move off (`lies`). Never on a car's roof, a crate, a raft or someone's ghost,
//!   nor leaning up against one from the road: from whichever side it is touched, what goes takes its prop with it.
//! - It **goes** as dust, if it is a loose piece three times `OLD` that lies on nothing that stays.
//!
//! What wakes: a touch from something awake (`step`, which gives the woken their turn against the world and each
//! other in that same step), a change to the world's cells near it (`wake_in_aabb`), anything told to it (`rouse`),
//! and whatever it lay on being taken away or put somewhere else (`lets_go`, `take_out`, `moved`). Every path that
//! takes a body out of the list goes through `take_out`.
//!
//! `asleep_unsupported` is the check on all of this, and shares none of it: it looks at where each sleeper is and
//! what is under it, as the soaks' detector of the same name does.
use super::living::{QUIET, ray};
use super::*;

/// How much of a touch's push must be upward for it to hold a body up: within sixty degrees of straight up.
const UP: f32 = 0.5;
/// How many bodies under it a body keeps the names of. Of more, the rest are not counted as holding it.
const ON: usize = 4;
/// What hangs on a joint is at rest when it has been slower than this (cells and radians a second) for `HUNG_FOR`
/// seconds. At the end of a swing it is slow too, but not for long: a weight let go `a` radians off hanging
/// straight gathers `G sin a` a second, and is under `HUNG_SPEED` for `2 HUNG_SPEED / (G sin a)` seconds, a second
/// only when `a` is under 0.6 degrees. And one that never swings faster than `HUNG_SPEED` is at most
/// `HUNG_SPEED * sqrt(rope / G)` from where it comes to hang: a quarter of a cell on 20 cells of rope.
const HUNG_SPEED: f32 = 0.5;
const HUNG_SPIN: f32 = 0.05;
const HUNG_FOR: f32 = 1.0;
/// How far a ghost is moved (cells), or turned (the cosine of half the angle), before what sleeps against it is
/// woken: one that fidgets where it stands wakes nothing.
const GHOST_MOVED: f32 = 0.25;
const GHOST_TURNED: f32 = 0.9995;

/// What holds a body up, as its last step found it.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Hold {
    /// The standing world pushes it up, or a foot of its stands on it.
    ground: bool,
    /// It lives, and needs nothing under it (`Live::holds_itself_up`).
    aloft: bool,
    /// The bodies that push it up (ids; 0 is none).
    on: [u32; ON],
    /// The bodies it leans against that may move off (a touch from the side, which holds nothing up): while it
    /// does, a loose piece is not put down (`lies`), and when one of them goes it is woken as what lay on it is.
    beside: [u32; ON],
    /// How long it has been as slow as what hangs must be to be at rest.
    calm: f32,
    /// For a ghost: where it was, and how turned, when it last woke what slept against it.
    at: V,
    faced: Q,
}

impl Default for Hold {
    fn default() -> Self {
        Hold { ground: false, aloft: false, on: [0; ON], beside: [0; ON], calm: 0.0, at: [f32::MAX; 3], faced: [0.0, 0.0, 0.0, 1.0] }
    }
}

impl Hold {
    /// Whether the world or a body pushes it up.
    fn any(&self) -> bool {
        self.ground || self.on[0] != 0
    }

    /// Whether it lies on a body or leans against it: whether that body going takes anything from it.
    fn is_against(&self, id: u32) -> bool {
        id != 0 && (self.on.contains(&id) || self.beside.contains(&id))
    }

    fn rest_on(&mut self, id: u32) {
        keep(&mut self.on, id);
    }

    fn lean_on(&mut self, id: u32) {
        keep(&mut self.beside, id);
    }

    /// Nothing is known to hold it: asked afresh in its next step.
    fn let_go(&mut self) {
        (self.ground, self.aloft, self.on, self.beside, self.calm) = (false, false, [0; ON], [0; ON], 0.0);
    }
}

impl Body {
    /// Whether it stands for a body moved elsewhere (`Live::ghost`): it is where it is put, and counts as held.
    pub(crate) fn ghostly(&self) -> bool {
        self.live.as_ref().is_some_and(|live| live.ghost)
    }

    /// Awake, with nothing counted towards sleeping again and nothing known to hold it. The rest of its island is
    /// woken as the next step begins (`propagate_wakes`).
    pub(crate) fn rouse(&mut self) {
        self.asleep = false;
        self.still = 0.0;
        self.hold.let_go();
        if let Some(live) = &mut self.live {
            live.quiet = 0.0;
        }
    }

    /// A ghost is not stepped: it waits where it was put, as a sleeper does.
    pub(crate) fn lie_as_a_ghost(&mut self) {
        (self.vel, self.spin, self.asleep) = ([0.0; 3], [0.0; 3], true);
    }

    /// Whether it is a loose piece: one that is cells of the world again when it has come to rest on them. Not a
    /// living thing, not one that sleeps in place, and (`tied`) not one on a joint.
    fn loose(&self, tied: bool) -> bool {
        self.live.is_none() && !self.persist_sleep && !tied
    }

    /// What it has counted towards being at rest, after a step has moved it on: how long it has been slow where
    /// something holds it (`still`), slow enough to hang at rest (`calm`), and, alive, quiet with nothing told it.
    pub(super) fn tally(&mut self, h: f32) {
        let (speed, spin) = (dot(self.vel, self.vel), dot(self.spin, self.spin));
        self.hold.calm = if speed < HUNG_SPEED * HUNG_SPEED && spin < HUNG_SPIN * HUNG_SPIN { self.hold.calm + h } else { 0.0 };
        if let Some(live) = &mut self.live {
            live.quiet = if live.idle() && speed < 2.25 && spin < 0.01 { live.quiet + h } else { 0.0 };
            return;
        }
        // The longer a loose piece has been about, the less still it need be: something rocking in a corner is put
        // down. What sleeps in place keeps to the strict speeds.
        let ease = if self.persist_sleep { 1.0 } else { 1.0 + (self.age - 2.5).max(0.0) * 0.8 };
        let slow = speed < (STILL_SPEED * ease).powi(2) && spin < (STILL_SPIN * ease).powi(2);
        // And it is at rest only if its weight is over what it touches: a chimney starting to go over is slow, not
        // still. Asked only of big things: a lump lies as it lands, propped on whatever is under it.
        let f = self.footing;
        let over = self.count < 1500 || (f[0] <= 0.5 && f[1] >= -0.5 && f[2] <= 0.5 && f[3] >= -0.5);
        let touching = self.apart < 0.1 || self.hold.any();
        self.still = if slow && touching && (over || (!self.persist_sleep && self.age > OLD)) { self.still + h } else { 0.0 };
    }
}

impl Bodies {
    fn wake_island_id(&mut self, id: u32) {
        if id == 0 {
            return;
        }
        for b in &mut self.list {
            if b.island_id == id {
                b.rouse();
                b.island_id = 0;
            }
        }
    }

    /// Wakes a body and everything that sleeps with it.
    pub(super) fn wake_body_and_island(&mut self, idx: usize) {
        let Some(b) = self.list.get_mut(idx) else { return };
        let id = b.island_id;
        b.rouse();
        b.island_id = 0;
        self.wake_island_id(id);
    }

    /// Wakes a body by id, and everything that sleeps with it.
    pub fn wake_body_id(&mut self, body_id: u32) {
        if body_id == 0 {
            return;
        }
        if let Some(idx) = self.list.iter().position(|b| b.id == body_id) {
            self.wake_body_and_island(idx);
        }
    }

    /// Whatever woke one of an island that sleeps (`rouse`: something told it, struck it, cut it) wakes the rest of
    /// it, before the step runs.
    pub(super) fn propagate_wakes(&mut self) {
        let mut woken: Vec<u32> = Vec::new();
        for b in &mut self.list {
            if !b.asleep && b.island_id != 0 {
                woken.push(b.island_id);
                b.island_id = 0;
                b.still = 0.0;
            }
        }
        for id in woken {
            self.wake_island_id(id);
        }
    }

    /// Wakes what sleeps within `pad` cells of a box of the world's cells (`lo` to `hi`, the high corner outside).
    pub fn wake_in_cells(&mut self, lo: [i32; 3], hi: [i32; 3], pad: i32) {
        let o = self.origin;
        self.wake_in_aabb(o.corner(lo.map(|v| v.saturating_sub(pad))), o.corner(hi.map(|v| v.saturating_add(pad))));
    }

    /// Wakes every sleeper that reaches into a box (places, counted as the bodies' are), and all that sleeps with
    /// each: what the world's cells changing there may have taken from under them.
    pub fn wake_in_aabb(&mut self, lo: [f32; 3], hi: [f32; 3]) {
        // And every ragdoll at rest there: what it lay on may be gone.
        for r in self.ragdolls.iter_mut().filter(|r| r.asleep) {
            let (rlo, rhi) = r.bounds();
            if (0..3).all(|a| rlo[a] <= hi[a] && rhi[a] >= lo[a]) {
                r.stir();
            }
        }
        if self.list.is_empty() || !self.list.iter().any(|b| b.asleep || b.island_id != 0) {
            return;
        }
        if self.broadphase_stale || self.broadphase.len() != self.list.len() {
            self.rebuild_broadphase();
        }
        let mut hits = std::mem::take(&mut self.query_buf);
        self.broadphase.query_aabb(Aabb::new(lo, hi), &mut hits);
        for &idx in &hits {
            if self.list.get(idx).is_some_and(|b| (b.asleep || b.island_id != 0) && !b.ghostly()) {
                self.wake_body_and_island(idx);
            }
        }
        self.query_buf = hits;
    }

    /// Before a body is taken out of the world or put somewhere else: all that sleeps with it wakes, and whatever
    /// sleeps on it or leaning against it. (Only on a sleeper or a ghost does anything sleep: what is awake keeps awake all it touches.)
    pub(super) fn lets_go(&mut self, idx: usize) {
        let Some(b) = self.list.get(idx) else { return };
        if !(b.asleep || b.island_id != 0 || b.ghostly()) {
            return;
        }
        let (id, ghost) = (b.id, b.ghostly());
        if !ghost {
            self.wake_body_and_island(idx);
        }
        let mut k = 0;
        while k < self.list.len() {
            if self.list[k].asleep && self.list[k].hold.is_against(id) {
                self.wake_body_and_island(k);
            }
            k += 1;
        }
    }

    /// Takes a body out of the list: the one way out of it. What slept with it or on it is woken first. `in_order`
    /// keeps the rest of the list in its order.
    pub(super) fn take_out(&mut self, idx: usize, in_order: bool) -> Body {
        self.lets_go(idx);
        self.broadphase_stale = true;
        if in_order { self.list.remove(idx) } else { self.list.swap_remove(idx) }
    }

    /// A ghost has been put somewhere (`place`), having been at `from`: if that is anywhere else than where it
    /// last woke anything, what slept on it there and what it is now put into are woken before the next step, or
    /// before anyone is told whether there is to be one (`stir_about_moved`). Nothing is looked for here: a world of people is so many of these a frame.
    pub(super) fn moved(&mut self, idx: usize, from: Aabb) {
        let b = &mut self.list[idx];
        let by = sub(b.pos, b.hold.at);
        let turned = (0..4).map(|k| b.rot[k] * b.hold.faced[k]).sum::<f32>().abs();
        if dot(by, by) < GHOST_MOVED * GHOST_MOVED && turned > GHOST_TURNED {
            return;
        }
        (b.hold.at, b.hold.faced) = (b.pos, b.rot);
        self.ghosts_moved.push((b.id, from));
    }

    /// Every place kept here of where a ghost was, for `recentre_on` to count from somewhere else: where each last
    /// woke anything (`Hold::at`; one that never has is nowhere, and stays there), and both corners of each box one
    /// left and is yet to be looked into.
    pub(super) fn each_place_a_ghost_was(&mut self, mut each: impl FnMut(&mut V)) {
        for b in self.list.iter_mut().filter(|b| b.hold.at[0] != f32::MAX) {
            each(&mut b.hold.at);
        }
        for (_, from) in &mut self.ghosts_moved {
            each(&mut from.min);
            each(&mut from.max);
        }
    }

    /// How many things move (`busy`), asked from outside to decide whether to step at all (`bodies_count`): what
    /// ghosts that were put somewhere else may have woken is woken first, and counted for itself. A ghost that woke
    /// nothing is not something that moves: counted, every move of every player had the world's process step and
    /// tell everyone where each sleeper lay (#370 review).
    pub fn busy_now(&mut self) -> usize {
        self.stir_about_moved();
        self.busy()
    }

    /// What `moved` left to be done, once before whoever steps is told whether anything moves (`busy_now`) and
    /// once for a call of `advance` before its steps: for each ghost put
    /// somewhere else, what slept on it where it was wakes, and what sleeps where it is now, if the two are in each
    /// other, wakes to meet it.
    pub(super) fn stir_about_moved(&mut self) {
        if self.ghosts_moved.is_empty() {
            return;
        }
        let moved = std::mem::take(&mut self.ghosts_moved);
        if self.list.iter().any(|b| b.asleep && !b.ghostly()) {
            if self.broadphase_stale || self.broadphase.len() != self.list.len() {
                self.rebuild_broadphase();
            }
            let mut hits = std::mem::take(&mut self.query_buf);
            let mut wake: Vec<u32> = Vec::new();
            for &(id, from) in &moved {
                let Some(g) = self.list.iter().position(|b| b.id == id) else { continue };
                self.broadphase.query_aabb(from.expand(1.0), &mut hits);
                wake.extend(hits.iter().filter(|&&k| self.list[k].asleep && self.list[k].hold.is_against(id)).map(|&k| self.list[k].id));
                self.broadphase.query_aabb(self.list[g].aabb(), &mut hits);
                wake.extend(hits.iter().filter(|&&k| k != g && self.list[k].asleep && !self.list[k].ghostly() && (in_each_other(&self.list[g], &self.list[k]) || in_each_other(&self.list[k], &self.list[g]))).map(|&k| self.list[k].id));
            }
            self.query_buf = hits;
            for id in wake {
                self.wake_body_id(id);
            }
        }
        self.ghosts_moved = moved;
        self.ghosts_moved.clear();
    }

    /// What holds each body that is awake, from this step's touches and feet. Asked once the touches are found.
    pub(super) fn holds(&mut self) {
        for b in &mut self.list {
            if !b.asleep {
                (b.hold.ground, b.hold.aloft, b.hold.on, b.hold.beside) = (false, false, [0; ON], [0; ON]);
            }
        }
        let jointed = self.joints.active_count() > 0;
        for t in &self.touches {
            // (the first of a touch's two is pushed along `n`, the second back along it)
            let (under, over) = if t.n[1] > UP {
                (t.b, t.a)
            } else if t.n[1] < -UP {
                (t.a, t.b)
            } else {
                // From the side: neither holds the other up, and each leans against the other if that may move off.
                // (What lies on top of a body is not something the body leans against: someone standing on a block
                // does not keep it from being put down.)
                if t.a != NONE && t.b != NONE {
                    for (me, it) in [(t.a, t.b), (t.b, t.a)] {
                        let other = &self.list[it];
                        if !self.list[me].asleep && !other.loose(jointed && self.jointed(other.id)) {
                            let id = other.id;
                            self.list[me].hold.lean_on(id);
                        }
                    }
                }
                continue;
            };
            if over == NONE || self.list[over].asleep {
                continue;
            }
            if under == NONE {
                self.list[over].hold.ground = true;
            } else {
                let id = self.list[under].id;
                self.list[over].hold.rest_on(id);
            }
        }
        for b in &mut self.list {
            if let Some(live) = b.live.as_ref().filter(|live| !b.asleep && !live.ghost) {
                (b.hold.ground, b.hold.aloft) = (b.hold.ground || live.on > 0, live.holds_itself_up());
            }
        }
    }

    /// The joints that hold: the two bodies of each (0 is the world), and whether it is pulling (a winch running,
    /// a motor, a drive), which is not a joint at rest.
    fn ties(&self) -> Vec<(u32, u32, bool)> {
        if self.joints.active_count() == 0 {
            return Vec::new();
        }
        self.joints.joints().iter().filter(|j| !j.broken).map(|j| {
            let pulls = match j.kind {
                crate::joints::JointKind::Distance(d) => d.winch_speed != 0.0,
                crate::joints::JointKind::Hinge(h) => h.motor.max_effort > 0.0,
                crate::joints::JointKind::Slider(s) => s.motor.max_effort > 0.0,
                crate::joints::JointKind::Ball(b) => b.drive.is_some(),
                _ => false,
            };
            (j.body_a, j.body_b, pulls)
        }).collect()
    }

    fn index(&mut self) {
        self.id_to_idx.clear();
        for (i, b) in self.list.iter().enumerate() {
            self.id_to_idx.insert(b.id, i);
        }
    }

    /// The end of a step: what has come to rest is put down, goes, or sleeps (see the top of this file).
    pub(super) fn settle(&mut self, rest_budget: &mut usize) {
        if self.list.is_empty() {
            self.recent_contacts.clear();
            return;
        }
        let ties = self.ties();
        let tied = |id: u32| ties.iter().any(|t| t.0 == id || t.1 == id);
        self.index();
        // Loose pieces first: put down where they lie on the world, or gone.
        let mut down: Vec<(u32, bool)> = Vec::new();
        for b in &self.list {
            if b.asleep || !b.loose(tied(b.id)) {
                continue;
            }
            // Old and still on its way (a chimney going over takes its time) is left to it, up to a point.
            let stuck = b.age >= OLD && dot(b.vel, b.vel) < 400.0 && dot(b.spin, b.spin) < 0.25;
            let (rested, old) = (b.still >= STILL_FOR || stuck, b.age >= OLD * 3.0);
            // (what passes leaves nothing where it stops, whatever it stops on)
            if b.passing || lies(&self.list, &self.id_to_idx, b, &ties) {
                if rested || old {
                    down.push((b.id, false));
                }
            } else if old {
                down.push((b.id, true));
            }
        }
        for (id, as_dust) in down {
            if *rest_budget == 0 {
                break;
            }
            let Some(idx) = self.list.iter().position(|b| b.id == id) else { continue };
            *rest_budget = rest_budget.saturating_sub(if self.list[idx].count >= BREAKS { 4 } else { 1 });
            let mut body = self.take_out(idx, false);
            body.passing |= as_dust;
            self.rested.push((body.age * 10.0) as u32);
            self.rest(body);
        }
        // Who touches whom, of late: those sleep and wake together.
        let n = self.list.len();
        self.index();
        let (list, id_to_idx) = (&self.list, &self.id_to_idx);
        self.recent_contacts.retain(|&(id_a, id_b), _| {
            let (Some(&ia), Some(&ib)) = (id_to_idx.get(&id_a), id_to_idx.get(&id_b)) else { return false };
            list[ia].aabb().expand(1.0).intersects(&list[ib].aabb())
        });
        self.islands.reset(n);
        for &(id_a, id_b) in self.recent_contacts.keys() {
            if let (Some(&ia), Some(&ib)) = (self.id_to_idx.get(&id_a), self.id_to_idx.get(&id_b)) {
                self.islands.union(ia, ib);
            }
        }
        for &(a, b, _) in &ties {
            if let (Some(&ia), Some(&ib)) = (self.id_to_idx.get(&a), self.id_to_idx.get(&b)) {
                self.islands.union(ia, ib);
            }
        }
        // Who is held: by the world; by a body under it that is held; by a joint at rest to the world or to a body
        // that is held. Found from the world up, until nothing more is.
        let mut held = std::mem::take(&mut self.held_buf);
        held.clear();
        held.extend(self.list.iter().map(|b| b.ghostly() || b.asleep || b.hold.ground || b.hold.aloft));
        loop {
            let mut more = false;
            for i in 0..n {
                if held[i] {
                    continue;
                }
                let b = &self.list[i];
                let by = |id: u32| id == 0 || self.id_to_idx.get(&id).is_some_and(|&k| held[k]);
                let on = b.hold.on.iter().any(|&id| id != 0 && by(id));
                let hung = b.hold.calm >= HUNG_FOR && ties.iter().any(|&(a, c, pulls)| !pulls && ((a == b.id && by(c)) || (c == b.id && by(a))));
                if on || hung {
                    (held[i], more) = (true, true);
                }
            }
            if !more {
                break;
            }
        }
        // An island sleeps when every one of it is held and has been quiet long enough. A loose piece that lies on
        // the world is waiting to be put down, and keeps the rest awake until it is.
        let mut next_island = self.next_island;
        let mut slept = false;
        for island in self.islands.build_islands(n) {
            let (mut any, mut all_asleep, mut all_ready) = (false, true, true);
            for &m in &island.members {
                let b = &self.list[m];
                if b.ghostly() {
                    continue;
                }
                any = true;
                let sleeps = b.asleep && b.island_id != 0;
                all_asleep &= sleeps;
                let jointed = tied(b.id);
                let quiet = match &b.live {
                    Some(live) => live.quiet >= QUIET,
                    None => b.still >= STILL_FOR || (jointed && b.hold.calm >= HUNG_FOR),
                };
                let waits = b.loose(jointed) && (b.passing || lies(&self.list, &self.id_to_idx, b, &ties));
                // (one that sleeps already is ready, whether or not it has been counted into an island yet)
                all_ready &= b.asleep || (held[m] && quiet && !waits);
            }
            if !any || all_asleep {
                continue;
            }
            if all_ready {
                let island_id = next_island;
                next_island = next_island.wrapping_add(1).max(1);
                for &m in &island.members {
                    let b = &mut self.list[m];
                    if b.ghostly() {
                        continue;
                    }
                    (b.asleep, b.vel, b.spin, b.still, b.island_id) = (true, [0.0; 3], [0.0; 3], 0.0, island_id);
                    if let Some(live) = &mut b.live {
                        live.quiet = 0.0;
                    }
                    slept = true;
                }
            } else {
                // One of them is not ready: all of them are awake.
                for &m in &island.members {
                    let b = &mut self.list[m];
                    if b.asleep && !b.ghostly() {
                        b.rouse();
                        b.island_id = 0;
                    }
                }
            }
        }
        self.next_island = next_island;
        self.held_buf = held;
        if slept {
            let (list, id_to_idx) = (&self.list, &self.id_to_idx);
            self.recent_contacts.retain(|&(a, b), _| {
                let asleep = |id: u32| id_to_idx.get(&id).is_some_and(|&i| list[i].asleep);
                !(asleep(a) && asleep(b))
            });
        }
    }

    /// How many bodies sleep with nothing under them. The check on everything above, and it shares none of it: for
    /// each sleeper it looks for the standing world under one of its points or its feet, another body's cells under
    /// or against it, or a joint that holds it. It is for the soaks and the tests (`asleep_unsupported` in the
    /// flight recorder), a few times a second at most: each sleeper is asked about against every other.
    pub fn asleep_unsupported(&mut self) -> usize {
        let origin = self.origin;
        let mut hanging = 0;
        self.unsupported_at = None;
        for i in 0..self.list.len() {
            let b = &self.list[i];
            if !b.asleep || b.ghostly() || b.live.as_ref().is_some_and(|live| live.holds_itself_up()) {
                continue;
            }
            if self.joints.active_count() > 0 && self.joints.joints().iter().any(|j| !j.broken && (j.body_a == b.id || j.body_b == b.id)) {
                continue;
            }
            // The standing world in a cell one of its points is in, or the one under that.
            let points: Vec<V> = b.points.iter().map(|&p| add(b.pos, turn(b.rot, p))).collect();
            let feet: Vec<(V, V, f32)> = b.live.as_ref().map(|live| live.foot_rays(b)).unwrap_or_default();
            let ground = &mut self.ground;
            let mut solid = |p: V| { let c = origin.cell(p); ground.solid(c[0], c[1], c[2]) };
            if points.iter().any(|&p| solid(p) || solid([p[0], p[1] - 0.75, p[2]])) {
                continue;
            }
            if feet.iter().any(|&(from, way, reach)| ray(ground, origin, from, way, reach + 0.5).is_some()) {
                continue;
            }
            // Another body's cells under one of its points, or one of another's points up in its own.
            let b = &self.list[i];
            let reach = b.aabb().expand(1.0);
            // (`over` has a point in `under`'s cells, or just over them: on its own underside, or `under`'s top)
            let lifted = |points_of: &Body, cells_of: &Body, over: &Body, under: &Body, by: f32| points_of.points.iter().any(|&p| {
                let p = add(points_of.pos, turn(points_of.rot, p));
                over.pos[1] > p[1] - 0.5 && under.pos[1] < p[1] + 0.5 && (cells_of.solid(cells_of.cell_at(p).0) || cells_of.solid(cells_of.cell_at([p[0], p[1] + by, p[2]]).0))
            });
            if self.list.iter().enumerate().any(|(k, c)| k != i && reach.intersects(&c.aabb()) && (lifted(b, c, b, c, -0.75) || lifted(c, b, b, c, 0.75))) {
                continue;
            }
            // In a streaming Bay world, a sleeper whose fine tile has been evicted (far from the player) has no
            // 10 cm ground pack in this core (`ground.solid` falls back to a coarse pack or `BED`), so we cannot
            // judge ground support there.
            if crate::bay::on() {
                let c = origin.cell(b.pos);
                if !crate::bay::has_fine_pack(c[0], c[2]) {
                    continue;
                }
            }
            hanging += 1;
            if self.unsupported_at.is_none() {
                self.unsupported_at = Some((self.list[i].id, self.place_of(&self.list[i])));
            }
        }
        hanging
    }
}

/// Whether a loose piece lies on the world and on nothing that may move off, and leans against nothing that may:
/// only then is it put down as cells. One end on the road and the other on a car's bonnet, or up against its side,
/// it is not.
fn lies(list: &[Body], id_to_idx: &Map<u32, usize>, b: &Body, ties: &[(u32, u32, bool)]) -> bool {
    b.hold.ground && !b.hold.on.iter().chain(&b.hold.beside).any(|&id| id != 0 && id_to_idx.get(&id).is_some_and(|&k| !list[k].loose(ties.iter().any(|t| t.0 == id || t.1 == id))))
}

/// Keeps a body's id among a few (`Hold::on`, `Hold::beside`), once; of more than there is room for, the rest are
/// not kept.
fn keep(of: &mut [u32; ON], id: u32) {
    if id == 0 || of.contains(&id) {
        return;
    }
    if let Some(free) = of.iter_mut().find(|k| **k == 0) {
        *free = id;
    }
}

/// Whether any of one body's points is in a cell of another's.
fn in_each_other(a: &Body, b: &Body) -> bool {
    a.points.iter().any(|&p| b.solid(b.cell_at(add(a.pos, turn(a.rot, p))).0))
}
